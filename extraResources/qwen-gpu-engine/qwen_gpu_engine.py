"""Qwen3-ASR-1.7B + Qwen3-ForcedAligner-0.6B GPU 推理引擎（流式 Silero VAD 分片）。"""

from collections import Counter, deque
import gc
import logging
import os
import re
import threading
import time
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

log = logging.getLogger(__name__)

SAMPLE_RATE = 16000
VAD_WINDOW = 512
DEFAULT_MAX_SPEECH_SEC = 25.0

_model_lock = threading.Lock()
_asr_cache: Dict[Tuple[Any, ...], Any] = {}
_aligner_cache: Dict[Tuple[Any, ...], Any] = {}
_vad_cache: Dict[str, Any] = {}

# SmartSub / Whisper 语言代码 -> Qwen3-ASR 规范语种名
_LANG_MAP = {
    "zh": "Chinese",
    "zh-cn": "Chinese",
    "zh-tw": "Chinese",
    "cmn": "Chinese",
    "yue": "Cantonese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "fr": "French",
    "de": "German",
    "es": "Spanish",
    "pt": "Portuguese",
    "it": "Italian",
    "ru": "Russian",
    "ar": "Arabic",
    "th": "Thai",
    "vi": "Vietnamese",
    "id": "Indonesian",
    "tr": "Turkish",
    "hi": "Hindi",
    "ms": "Malay",
    "nl": "Dutch",
    "sv": "Swedish",
    "da": "Danish",
    "fi": "Finnish",
    "pl": "Polish",
    "cs": "Czech",
    "tl": "Filipino",
    "fa": "Persian",
    "el": "Greek",
    "ro": "Romanian",
    "hu": "Hungarian",
    "mk": "Macedonian",
}


class EngineError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.engine_error_code = code


def warmup_imports():
    """在主线程预热原生扩展，避免 Windows worker 线程加载 DLL 锁竞争。"""
    t0 = time.time()
    for mod in ("numpy", "soundfile", "onnxruntime", "torch", "transformers", "qwen_asr"):
        try:
            __import__(mod)
        except Exception as exc:  # noqa: BLE001
            log.warning("warmup import %s failed: %r", mod, exc)
    log.info("qwen-gpu warmup finished in %dms", int((time.time() - t0) * 1000))


def _resolve_device_and_dtype(device_opt: str, dtype_opt: str):
    import torch

    req_dev = (device_opt or "cuda").lower()
    if req_dev == "auto":
        use_cuda = torch.cuda.is_available()
    elif req_dev == "cuda":
        if not torch.cuda.is_available():
            raise EngineError("cuda_unavailable", "CUDA is not available in PyTorch runtime")
        use_cuda = True
    else:
        use_cuda = False

    if use_cuda:
        device_map = "cuda:0"
        dt = (dtype_opt or "bfloat16").lower()
        if dt in ("float16", "fp16"):
            torch_dtype = torch.float16
        elif dt in ("float32", "fp32"):
            torch_dtype = torch.float32
        else:
            torch_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    else:
        device_map = "cpu"
        torch_dtype = torch.float32
    return device_map, torch_dtype


def _get_asr_model(asr_model_dir: str, device_opt: str, dtype_opt: str, batch_size: int, max_new_tokens: int):
    from qwen_asr import Qwen3ASRModel

    device_map, torch_dtype = _resolve_device_and_dtype(device_opt, dtype_opt)
    key = (asr_model_dir, device_map, str(torch_dtype))
    with _model_lock:
        model = _asr_cache.get(key)
        if model is None:
            t0 = time.time()
            model = Qwen3ASRModel.from_pretrained(
                asr_model_dir,
                dtype=torch_dtype,
                device_map=device_map,
                max_inference_batch_size=batch_size,
                max_new_tokens=max_new_tokens,
            )
            _asr_cache[key] = model
            log.info(
                "Qwen3ASRModel loaded: dir=%s device=%s dtype=%s (%dms)",
                asr_model_dir,
                device_map,
                torch_dtype,
                int((time.time() - t0) * 1000),
            )
        return model


def _get_aligner_model(aligner_model_dir: str, device_opt: str, dtype_opt: str):
    from qwen_asr import Qwen3ForcedAligner

    if not aligner_model_dir or not os.path.isdir(aligner_model_dir):
        return None
    device_map, torch_dtype = _resolve_device_and_dtype(device_opt, dtype_opt)
    key = (aligner_model_dir, device_map, str(torch_dtype))
    with _model_lock:
        aligner = _aligner_cache.get(key)
        if aligner is None:
            t0 = time.time()
            aligner = Qwen3ForcedAligner.from_pretrained(
                aligner_model_dir,
                dtype=torch_dtype,
                device_map=device_map,
            )
            _aligner_cache[key] = aligner
            log.info(
                "Qwen3ForcedAligner loaded: dir=%s device=%s dtype=%s (%dms)",
                aligner_model_dir,
                device_map,
                torch_dtype,
                int((time.time() - t0) * 1000),
            )
        return aligner


def _get_vad_session(vad_model_path: str):
    import onnxruntime as ort

    with _model_lock:
        sess = _vad_cache.get(vad_model_path)
        if sess is None:
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1
            opts.inter_op_num_threads = 1
            sess = ort.InferenceSession(
                vad_model_path,
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            _vad_cache[vad_model_path] = sess
        return sess


def _clear_model_cache():
    with _model_lock:
        _asr_cache.clear()
        _aligner_cache.clear()
        _vad_cache.clear()
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


class StreamingSileroVad:
    """支持 Silero v4 (h/c) 与 v5 (state) 的轻量 ONNX VAD 状态机。"""

    def __init__(self, model_path: str):
        self.sess = _get_vad_session(model_path)
        input_names = {i.name for i in self.sess.get_inputs()}
        self.is_v5 = "state" in input_names
        self.sr = np.array(SAMPLE_RATE, dtype=np.int64)
        self.reset()

    def reset(self):
        if self.is_v5:
            self.state = np.zeros((2, 1, 128), dtype=np.float32)
            self.context = np.zeros((1, 64), dtype=np.float32)
        else:
            self.h = np.zeros((2, 1, 64), dtype=np.float32)
            self.c = np.zeros((2, 1, 64), dtype=np.float32)

    def prob(self, chunk_512: np.ndarray) -> float:
        x = np.asarray(chunk_512, dtype=np.float32).reshape(1, -1)
        if self.is_v5:
            x_ctx = np.concatenate([self.context, x], axis=1)
            out, self.state = self.sess.run(
                None,
                {"input": x_ctx, "state": self.state, "sr": self.sr},
            )
            self.context = x_ctx[:, -64:]
            return float(out[0][0])
        out, self.h, self.c = self.sess.run(
            None,
            {"input": x, "sr": self.sr, "h": self.h, "c": self.c},
        )
        return float(out[0][0])


def _resample_chunk_to_16k(chunk: np.ndarray, src_sr: int) -> np.ndarray:
    if chunk.ndim == 2:
        chunk = np.mean(chunk, axis=1, dtype=np.float32)
    else:
        chunk = chunk.astype(np.float32, copy=False)
    if src_sr == SAMPLE_RATE or len(chunk) == 0:
        return chunk
    target_len = max(1, int(round(len(chunk) * SAMPLE_RATE / float(src_sr))))
    old_idx = np.linspace(0.0, len(chunk) - 1, num=len(chunk), dtype=np.float64)
    new_idx = np.linspace(0.0, len(chunk) - 1, num=target_len, dtype=np.float64)
    return np.interp(new_idx, old_idx, chunk).astype(np.float32)


def _iter_audio_chunks_16k(audio_file: str, block_sec: float = 10.0):
    """流式读取 16kHz mono float32 块，同时返回总采样数估算（16kHz）。"""
    import soundfile as sf

    info = sf.info(audio_file)
    src_sr = info.samplerate
    total_16k = int(round(info.frames * SAMPLE_RATE / float(src_sr)))
    block_frames = max(VAD_WINDOW, int(round(src_sr * block_sec)))

    def gen():
        with sf.SoundFile(audio_file, mode="r") as f:
            while True:
                data = f.read(frames=block_frames, dtype="float32", always_2d=False)
                if data is None or len(data) == 0:
                    break
                yield _resample_chunk_to_16k(data, f.samplerate)

    return total_16k, gen()


def _iter_speech_segments(
    audio_file: str,
    vad_model_path: str,
    use_vad: bool,
    threshold: float,
    min_speech_ms: int,
    min_silence_ms: int,
    max_speech_s: float,
    speech_pad_ms: int,
    is_cancelled: Callable[[], bool],
    min_tail_samples: int = 0,
):
    """按流式 Silero VAD 实时产出 (start_sec, end_sec, wav_16k, progress_ratio) 片段。"""
    total_16k, chunk_gen = _iter_audio_chunks_16k(audio_file)
    effective_max_s = float(max_speech_s) if max_speech_s and max_speech_s > 0 else DEFAULT_MAX_SPEECH_SEC
    max_samples = max(VAD_WINDOW * 4, int(round(effective_max_s * SAMPLE_RATE)))

    if not use_vad or not vad_model_path or not os.path.isfile(vad_model_path):
        buf = np.zeros((0,), dtype=np.float32)
        cursor = 0
        for blk in chunk_gen:
            if is_cancelled():
                return
            buf = np.concatenate([buf, blk]) if len(buf) else blk
            # 可选前瞻：尾段过短时随上一段一起交付，即使它正好处于批次边界。
            while len(buf) >= max_samples + min_tail_samples:
                seg = buf[:max_samples]
                buf = buf[max_samples:]
                start_s = cursor / float(SAMPLE_RATE)
                cursor += len(seg)
                end_s = cursor / float(SAMPLE_RATE)
                yield start_s, end_s, seg, (cursor / float(total_16k) if total_16k > 0 else 0.0)
        if len(buf) > 0 and not is_cancelled():
            start_s = cursor / float(SAMPLE_RATE)
            cursor += len(buf)
            end_s = cursor / float(SAMPLE_RATE)
            yield start_s, end_s, buf, 1.0
        return

    vad = StreamingSileroVad(vad_model_path)
    min_speech_samples = max(VAD_WINDOW, int(round(max(0, min_speech_ms) * SAMPLE_RATE / 1000.0)))
    min_silence_windows = max(1, int(round(max(1, min_silence_ms) * SAMPLE_RATE / 1000.0 / VAD_WINDOW)))
    pad_windows = max(0, int(round(max(0, speech_pad_ms) * SAMPLE_RATE / 1000.0 / VAD_WINDOW)))

    pre_pad: deque = deque(maxlen=max(1, pad_windows)) if pad_windows > 0 else deque(maxlen=1)
    active_chunks: List[np.ndarray] = []
    active_samples = 0
    active_start_sample = 0
    in_speech = False
    silence_windows = 0

    remainder = np.zeros((0,), dtype=np.float32)
    sample_cursor = 0

    def flush_segment(extra_tail_windows: int = 0):
        nonlocal active_chunks, active_samples, in_speech, silence_windows
        if not active_chunks:
            in_speech = False
            silence_windows = 0
            return None
        wav = np.concatenate(active_chunks)
        start_sample = active_start_sample
        active_chunks = []
        active_samples = 0
        in_speech = False
        silence_windows = 0
        if len(wav) < min_speech_samples and extra_tail_windows == 0:
            return None
        if len(wav) < int(0.35 * SAMPLE_RATE):
            return None
        start_s = max(0.0, start_sample / float(SAMPLE_RATE))
        end_s = (start_sample + len(wav)) / float(SAMPLE_RATE)
        ratio = min(1.0, (start_sample + len(wav)) / float(total_16k)) if total_16k > 0 else 0.0
        return (start_s, end_s, wav, ratio)

    for blk in chunk_gen:
        if is_cancelled():
            return
        if len(remainder) > 0:
            blk = np.concatenate([remainder, blk])
        n_full = (len(blk) // VAD_WINDOW) * VAD_WINDOW
        remainder = blk[n_full:]

        for off in range(0, n_full, VAD_WINDOW):
            if is_cancelled():
                return
            win = blk[off : off + VAD_WINDOW]
            p = vad.prob(win)
            is_voiced = p >= float(threshold)

            if not in_speech:
                if is_voiced:
                    in_speech = True
                    silence_windows = 0
                    if pad_windows > 0 and len(pre_pad) > 0:
                        pad_arr = list(pre_pad)
                        pad_len = sum(len(x) for x in pad_arr)
                        active_start_sample = max(0, sample_cursor - pad_len)
                        active_chunks = pad_arr + [win]
                        active_samples = pad_len + VAD_WINDOW
                        pre_pad.clear()
                    else:
                        active_start_sample = sample_cursor
                        active_chunks = [win]
                        active_samples = VAD_WINDOW
                else:
                    if pad_windows > 0:
                        pre_pad.append(win)
            else:
                active_chunks.append(win)
                active_samples += VAD_WINDOW
                if is_voiced:
                    silence_windows = 0
                else:
                    silence_windows += 1

                if active_samples >= max_samples:
                    seg = flush_segment(extra_tail_windows=1)
                    if seg is not None:
                        yield seg
                elif silence_windows >= min_silence_windows:
                    # 保留适量尾部 padding，裁掉多余的尾随静音
                    keep_tail = min(silence_windows, pad_windows)
                    trim_win = silence_windows - keep_tail
                    if trim_win > 0 and trim_win < len(active_chunks):
                        active_chunks = active_chunks[:-trim_win]
                    seg = flush_segment()
                    if seg is not None:
                        yield seg

            sample_cursor += VAD_WINDOW

    if not is_cancelled():
        if len(remainder) > 0 and in_speech:
            active_chunks.append(remainder)
        seg = flush_segment()
        if seg is not None:
            yield seg


def _map_language(lang: Optional[str]) -> Optional[str]:
    if not lang:
        return None
    s = str(lang).strip().lower()
    if not s or s == "auto":
        return None
    return _LANG_MAP.get(s)


def _apply_generation_params(asr_model: Any, params: Dict[str, Any]) -> None:
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    batch_size = int(params.get("batch_size") or 4)
    temperature = float(params.get("temperature") if params.get("temperature") is not None else 0.0)
    top_p = float(params.get("top_p") if params.get("top_p") is not None else 1.0)
    repetition_penalty = float(
        params.get("repetition_penalty") if params.get("repetition_penalty") is not None else 1.0
    )

    asr_model.max_new_tokens = max_new_tokens
    asr_model.max_inference_batch_size = batch_size

    gen_cfg = getattr(getattr(asr_model, "model", None), "generation_config", None)
    if gen_cfg is not None:
        gen_cfg.max_new_tokens = max_new_tokens
        gen_cfg.repetition_penalty = repetition_penalty
        if temperature > 0.0:
            gen_cfg.do_sample = True
            gen_cfg.temperature = temperature
            gen_cfg.top_p = top_p
        else:
            gen_cfg.do_sample = False
            gen_cfg.temperature = 1.0
            gen_cfg.top_p = 1.0


def _is_cjk_or_punct(text: str) -> bool:
    if not text:
        return False
    ch = text[0]
    code = ord(ch)
    return (
        0x4E00 <= code <= 0x9FFF
        or 0x3400 <= code <= 0x4DBF
        or 0x3040 <= code <= 0x30FF
        or 0xAC00 <= code <= 0xD7AF
    )


def _compile_context_matchers(context: str) -> List[Tuple[int, str, re.Pattern]]:
    """提取词库/上下文中的独立词条，预编译用于检测 Context Echo 幻觉。"""
    if not context:
        return []
    matchers: List[Tuple[int, str, re.Pattern]] = []
    seen = set()
    for raw in re.split(r"[\r\n,;，；、|]+", context):
        term = re.sub(r"\s+", " ", raw.strip().lower())
        if len(term) < 4 or term in seen:
            continue
        seen.add(term)
        left_b = r"(?<![a-z0-9])" if re.match(r"[a-z0-9]", term[0]) else ""
        right_b = r"(?![a-z0-9])" if re.match(r"[a-z0-9]", term[-1]) else ""
        pat = re.compile(f"{left_b}{re.escape(term)}{right_b}")
        matchers.append((len(matchers), term, pat))
    return matchers


def _detect_context_hallucination(
    text: str,
    ctx_matchers: List[Tuple[int, str, re.Pattern]],
    duration_sec: float,
) -> Optional[str]:
    """检测自回归模型是否陷入背诵 context 清单、循环复读或极高语速幻觉。"""
    if not text:
        return None
    text_lower = re.sub(r"\s+", " ", text.lower()).strip()
    dur = max(1.0, float(duration_sec or 0.0))

    latin_words = re.findall(r"[a-z0-9]+(?:'[a-z0-9]+)?", text_lower)
    cjk_chars = re.findall(r"[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]", text_lower)

    if (len(latin_words) >= 30 and len(latin_words) / dur > 6.5) or (
        len(cjk_chars) >= 60 and len(cjk_chars) / dur > 12.0
    ):
        return "burst_rate"

    chunks = [
        c.strip()
        for c in re.split(r"[,，.。!！?？;\n]+", text_lower)
        if len(c.strip()) >= 8
    ]
    if chunks and max(Counter(chunks).values()) >= 4:
        return "repeat_loop"
    if len(latin_words) >= 20:
        ngrams = [tuple(latin_words[i : i + 4]) for i in range(len(latin_words) - 3)]
        if ngrams and max(Counter(ngrams).values()) >= 4:
            return "repeat_loop"

    if ctx_matchers:
        raw_hits: List[Tuple[int, int, int, int]] = []
        for ctx_idx, term, pat in ctx_matchers:
            m = pat.search(text_lower)
            if m:
                raw_hits.append((m.start(), m.end(), ctx_idx, len(re.sub(r"\s+", "", term))))
        if len(raw_hits) >= 5:
            # 贪心挑选互不重叠的命中词条（长词优先），避免同人名的多别名重复计分
            raw_hits.sort(key=lambda item: (-(item[1] - item[0]), item[0]))
            occupied: List[Tuple[int, int]] = []
            selected: List[Tuple[int, int, int]] = []
            for start_p, end_p, ctx_idx, compact_len in raw_hits:
                if any(not (end_p <= os_p or start_p >= oe_p) for os_p, oe_p in occupied):
                    continue
                occupied.append((start_p, end_p))
                selected.append((start_p, ctx_idx, compact_len))
            selected.sort(key=lambda item: item[0])
            distinct_hits = len(selected)
            if distinct_hits >= 5:
                seq_links = sum(
                    1
                    for i in range(distinct_hits - 1)
                    if 0 < selected[i + 1][1] - selected[i][1] <= 4
                )
                matched_chars = sum(item[2] for item in selected)
                text_chars = max(1, len(re.sub(r"\s+", "", text_lower)))
                coverage = matched_chars / float(text_chars)
                if seq_links >= 3 and (coverage >= 0.45 or distinct_hits >= 8):
                    return "context_echo"

    return None


def _apply_context_hallucination_guard(
    items: List[Tuple[float, float, np.ndarray, float]],
    asr_results: List[Any],
    ctx_matchers: List[Tuple[int, str, re.Pattern]],
    retry_fn: Callable[[List[Tuple[int, Any]]], List[Any]],
    is_cancelled: Callable[[], bool],
) -> List[Any]:
    """对命中热词背诵/复读幻觉的切片自动去 context 重跑；若重跑仍为空或复读，彻底丢弃原幻觉文本。"""
    if not ctx_matchers or not items or not asr_results:
        return asr_results
    retry_indices: List[int] = []
    retry_reasons: Dict[int, str] = {}
    for idx, ((start_s, end_s, _wav, _ratio), res) in enumerate(zip(items, asr_results)):
        txt = (getattr(res, "text", "") or "").strip()
        reason = _detect_context_hallucination(txt, ctx_matchers, end_s - start_s)
        if reason:
            retry_indices.append(idx)
            retry_reasons[idx] = reason
    if not retry_indices or is_cancelled():
        return asr_results

    retry_payload = [(i, items[i]) for i in retry_indices]
    fallback_results = list(retry_fn(retry_payload))
    guarded = list(asr_results)
    for i, fb_res in zip(retry_indices, fallback_results):
        orig_res = guarded[i]
        orig_txt = (getattr(orig_res, "text", "") or "").strip()
        orig_lang = getattr(orig_res, "language", "") or ""
        fb_txt = (getattr(fb_res, "text", "") or "").strip()
        s_s, e_s = items[i][0], items[i][1]
        fb_reason = _detect_context_hallucination(fb_txt, [], e_s - s_s)
        if fb_txt and not fb_reason:
            log.warning(
                "Qwen3-ASR hallucination guard (%s, %.2fs-%.2fs): retried without context (chars %d -> %d)",
                retry_reasons[i],
                s_s,
                e_s,
                len(orig_txt),
                len(fb_txt),
            )
            guarded[i] = fb_res
        else:
            log.warning(
                "Qwen3-ASR hallucination guard (%s, %.2fs-%.2fs): dropped hallucinated segment after retry (empty=%s, retry_reason=%s)",
                retry_reasons[i],
                s_s,
                e_s,
                not bool(fb_txt),
                fb_reason or "none",
            )
            guarded[i] = SimpleNamespace(
                text="",
                language=(getattr(fb_res, "language", "") or orig_lang),
            )
    return guarded


def _format_aligned_words(items: List[Any], offset_sec: float, seg_start: float, seg_end: float) -> List[Dict[str, Any]]:
    words: List[Dict[str, Any]] = []
    for idx, item in enumerate(items):
        tok = str(getattr(item, "text", "") or "").strip()
        if not tok:
            continue
        s = round(min(seg_end, max(seg_start, offset_sec + float(getattr(item, "start_time", 0.0)))), 3)
        e = round(min(seg_end, max(s, offset_sec + float(getattr(item, "end_time", s)))), 3)
        # 对非 CJK 拉丁单词补前导空格，保证 SmartSub composeWordCues 拼接英文字幕不粘连
        if idx > 0 and not _is_cjk_or_punct(tok) and words and not _is_cjk_or_punct(words[-1]["word"].strip()):
            tok = " " + tok
        words.append({"start": s, "end": e, "word": tok})
    return words


def preload(params: Dict[str, Any]) -> Dict[str, Any]:
    asr_dir = params.get("asr_model_dir")
    aligner_dir = params.get("aligner_model_dir")
    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    batch_size = int(params.get("batch_size") or 4)
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    use_aligner = bool(params.get("use_forced_aligner", True))

    if not asr_dir or not os.path.isdir(asr_dir):
        raise EngineError("model_not_found", f"asr_model_dir missing: {asr_dir}")

    _get_asr_model(asr_dir, device_opt, dtype_opt, batch_size, max_new_tokens)
    if use_aligner and aligner_dir and os.path.isdir(aligner_dir):
        _get_aligner_model(aligner_dir, device_opt, dtype_opt)
    return {"engine": "qwen_gpu", "preloaded": True}


def transcribe(params: Dict[str, Any], emit_event, is_cancelled) -> Optional[Dict[str, Any]]:
    audio_file = params.get("audio_file")
    asr_dir = params.get("asr_model_dir")
    aligner_dir = params.get("aligner_model_dir")
    vad_model_path = params.get("vad_model") or os.environ.get("QWEN_GPU_VAD_MODEL", "")

    if not audio_file or not os.path.isfile(audio_file):
        raise EngineError("invalid_params", f"audio_file missing: {audio_file}")
    if not asr_dir or not os.path.isdir(asr_dir):
        raise EngineError("model_not_found", f"asr_model_dir missing: {asr_dir}")

    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    batch_size = max(1, int(params.get("batch_size") or 4))
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    use_aligner = bool(params.get("use_forced_aligner", True))

    emit_event("progress", {"percent": 0})

    asr_model = _get_asr_model(asr_dir, device_opt, dtype_opt, batch_size, max_new_tokens)
    _apply_generation_params(asr_model, params)

    aligner = None
    if use_aligner and aligner_dir and os.path.isdir(aligner_dir):
        aligner = _get_aligner_model(aligner_dir, device_opt, dtype_opt)

    ctx_parts = []
    if params.get("context"):
        ctx_parts.append(str(params["context"]).strip())
    if params.get("initial_prompt"):
        p_txt = str(params["initial_prompt"]).strip()
        if p_txt and p_txt not in ctx_parts:
            ctx_parts.append(p_txt)
    merged_context = "\n".join(ctx_parts)
    ctx_matchers = _compile_context_matchers(merged_context)
    mapped_lang = _map_language(params.get("language"))

    seg_iter = _iter_speech_segments(
        audio_file=audio_file,
        vad_model_path=vad_model_path,
        use_vad=bool(params.get("vad", True)),
        threshold=float(params.get("vad_threshold", 0.5)),
        min_speech_ms=int(params.get("vad_min_speech_duration_ms", 250)),
        min_silence_ms=int(params.get("vad_min_silence_duration_ms", 100)),
        max_speech_s=float(params.get("vad_max_speech_duration_s", 0)),
        speech_pad_ms=int(params.get("vad_speech_pad_ms", 200)),
        is_cancelled=is_cancelled,
    )

    all_segments: List[Dict[str, Any]] = []
    lang_counts: Dict[str, int] = {}
    batch_items: List[Tuple[float, float, np.ndarray, float]] = []

    def process_batch(items: List[Tuple[float, float, np.ndarray, float]]):
        if not items or is_cancelled():
            return
        audio_inputs = [(wav, SAMPLE_RATE) for (_, _, wav, _) in items]
        asr_results = list(
            asr_model.transcribe(
                audio=audio_inputs,
                context=merged_context,
                language=mapped_lang,
                return_time_stamps=False,
            )
        )

        # 检测热词上下文背诵 / 自回归循环幻觉，对受影响切片自动去掉 context 重跑兜底；
        # 若重跑为空或仍复读，彻底丢弃原幻觉文本，严禁写入字幕。
        if merged_context:
            asr_results = _apply_context_hallucination_guard(
                items=items,
                asr_results=asr_results,
                ctx_matchers=ctx_matchers,
                retry_fn=lambda payload: asr_model.transcribe(
                    audio=[(it[2], SAMPLE_RATE) for (_, it) in payload],
                    context="",
                    language=mapped_lang,
                    return_time_stamps=False,
                ),
                is_cancelled=is_cancelled,
            )

        # 收集非空片段做批式 ForcedAligner 对齐
        align_indices = []
        align_audios = []
        align_texts = []
        align_langs = []

        parsed = []
        for idx, ((start_s, end_s, wav, ratio), res) in enumerate(zip(items, asr_results)):
            text = (getattr(res, "text", "") or "").strip()
            lang = (getattr(res, "language", "") or "").strip()
            if lang:
                first_lang = lang.split(",")[0].strip()
                lang_counts[first_lang] = lang_counts.get(first_lang, 0) + 1
            else:
                first_lang = mapped_lang or ""
            parsed.append([start_s, end_s, wav, ratio, text, first_lang])
            if aligner is not None and text and first_lang:
                align_indices.append(idx)
                align_audios.append((wav, SAMPLE_RATE))
                align_texts.append(text)
                align_langs.append(first_lang)

        aligned_map: Dict[int, List[Dict[str, Any]]] = {}
        if aligner is not None and align_indices:
            try:
                align_res_list = aligner.align(
                    audio=align_audios,
                    text=align_texts,
                    language=align_langs,
                )
                for idx, ares in zip(align_indices, align_res_list):
                    s_s, e_s = parsed[idx][0], parsed[idx][1]
                    words = _format_aligned_words(getattr(ares, "items", []), s_s, s_s, e_s)
                    if words:
                        aligned_map[idx] = words
            except Exception as exc:  # noqa: BLE001 - 对齐不支持某些语种时自动回退段级
                log.warning("ForcedAligner batch skipped (fallback to segment timing): %s", exc)

        for idx, (start_s, end_s, _wav, ratio, text, _lang) in enumerate(parsed):
            if text:
                seg_obj: Dict[str, Any] = {
                    "start": round(start_s, 3),
                    "end": round(end_s, 3),
                    "text": text,
                }
                if idx in aligned_map:
                    seg_obj["words"] = aligned_map[idx]
                all_segments.append(seg_obj)
                emit_event("segment", seg_obj)
            emit_event("progress", {"percent": round(min(ratio * 100.0, 99.0), 2)})

    for item in seg_iter:
        if is_cancelled():
            return None
        batch_items.append(item)
        if len(batch_items) >= batch_size:
            process_batch(batch_items)
            batch_items = []

    if batch_items and not is_cancelled():
        process_batch(batch_items)

    if is_cancelled():
        return None

    dominant_lang = (
        max(lang_counts.items(), key=lambda kv: kv[1])[0]
        if lang_counts
        else (mapped_lang or "auto")
    )
    return {
        "engine": "qwen_gpu",
        "language": dominant_lang,
        "segments": all_segments,
    }
