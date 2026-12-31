"""小红书 FireRedASR2 (FireRedTeam/FireRedASR2-AED & FireRedASR2-LLM) GPU 推理引擎。

复用 qwen_gpu_engine 的流式 Silero VAD 分片，在 PyTorch CUDA 上批量执行，
AED 模型原生支持词级时间戳。
"""

import gc
import hashlib
import logging
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from qwen_gpu_engine import EngineError, SAMPLE_RATE, _iter_speech_segments

log = logging.getLogger("qwen-gpu.firered2")

_FBANK_FRAME_SAMPLES = SAMPLE_RATE * 25 // 1000  # ASRFeatExtractor 25 ms 窗
# 固定版本 LLM Adapter 每 2 个编码帧生成 1 个语音 token。Conformer 四倍下采样
# 向上取整，至少需要 5 个 fbank 帧，即 25 ms 窗 + 4 个 10 ms 帧移（1040 点）。
_LLM_MIN_SAMPLES = _FBANK_FRAME_SAMPLES + 4 * (SAMPLE_RATE * 10 // 1000)
_MODEL_LOCK = threading.Lock()
_MODEL_CACHE: Dict[str, Any] = {
    "key": None,
    "model": None,
}


def warmup_imports():
    """后台预加载 FireRedAsr2 推理模块。"""
    from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config  # noqa: F401


def _clear_model_cache():
    import torch

    with _MODEL_LOCK:
        _MODEL_CACHE["key"] = None
        _MODEL_CACHE["model"] = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def _resolve_device_and_half(device_opt: str, dtype_opt: str) -> Tuple[bool, bool, str]:
    import torch

    dev = (device_opt or "cuda").lower()
    if dev == "cpu":
        return False, False, "float32"
    if dev == "auto":
        use_gpu = torch.cuda.is_available()
    else:
        if not torch.cuda.is_available():
            raise EngineError("cuda_unavailable", "CUDA is not available in PyTorch runtime")
        use_gpu = True

    if not use_gpu:
        return False, False, "float32"

    dt = (dtype_opt or "bfloat16").lower()
    if dt in ("float32", "fp32"):
        return True, False, "float32"
    if dt in ("float16", "fp16"):
        return True, True, "float16"
    return True, True, ("bfloat16" if getattr(torch.cuda, "is_bf16_supported", lambda: True)() else "float16")


# FireRedTeam/FireRedASR2-{AED,LLM}; keep in sync with fireRed2Integrity.ts.
# Upstream uses torch.load(weights_only=False). Check again at every cold load,
# including preload and installations that predate the download/import checks.
_CHECKPOINTS = {
    "aed": {
        "model.pth.tar": "4677cbd30988d63ed3e777f6a42a1e5260a3865317f6e15e488bef40954f7054",
    },
    "llm": {
        "asr_encoder.pth.tar": "6cfa83b4d692c0ac8b61a767fc4253a6350c11e1edcdf6418d040b41240b900e",
        "model.pth.tar": "6ebd76ce1799e72c3180cf73eca036fee338630a95c0069361ea91c894544bcd",
    },
}


def _verify_checkpoints(model_dir: str, asr_type: str):
    for name, expected in _CHECKPOINTS[asr_type].items():
        with open(os.path.join(model_dir, name), "rb") as checkpoint:
            actual = hashlib.file_digest(checkpoint, "sha256").hexdigest()
        if actual != expected:
            raise EngineError("model_integrity", f"Untrusted FireRed checkpoint: {name}. Reinstall the official model.")


def _get_firered2_model(
    model_dir: str,
    arch: str,
    device_opt: str,
    dtype_opt: str,
    repetition_penalty: float,
    max_new_tokens: int,
):
    from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config

    use_gpu, use_half, eff_dtype = _resolve_device_and_half(device_opt, dtype_opt)
    asr_type = "aed" if arch == "firered2-aed" else "llm"
    cache_key = f"{os.path.abspath(model_dir)}|{asr_type}|{use_gpu}|{eff_dtype}"

    with _MODEL_LOCK:
        model = _MODEL_CACHE["model"] if _MODEL_CACHE["key"] == cache_key else None

    if model is None:
        _verify_checkpoints(model_dir, asr_type)
        _clear_model_cache()
        t0 = time.time()
        # FireRedAsr2-LLM 上游采用 do_sample=False 束搜索，不支持采样 temperature/top_p，
        # 因此仅透传真实生效的 decode_max_len 与 repetition_penalty。
        cfg = FireRedAsr2Config(
            use_gpu=use_gpu,
            use_half=use_half,
            return_timestamp=(asr_type == "aed"),
            decode_max_len=max_new_tokens if asr_type == "llm" else 0,
            repetition_penalty=repetition_penalty,
        )
        model = FireRedAsr2.from_pretrained(asr_type, model_dir, cfg)
        if use_gpu and eff_dtype == "float16":
            model.model.half()
        with _MODEL_LOCK:
            _MODEL_CACHE["key"] = cache_key
            _MODEL_CACHE["model"] = model
        log.info(
            "FireRedASR2 (%s) loaded from %s (gpu=%s dtype=%s %dms)",
            asr_type,
            model_dir,
            use_gpu,
            eff_dtype,
            int((time.time() - t0) * 1000),
        )

    # 即便命中缓存，也要同步更新本次任务传入的有效解码参数
    model.config.return_timestamp = (asr_type == "aed")
    model.config.decode_max_len = max_new_tokens if asr_type == "llm" else 0
    model.config.repetition_penalty = repetition_penalty
    return model, eff_dtype


def preload(params: Dict[str, Any]) -> Dict[str, Any]:
    model_dir = params.get("model_dir")
    arch = str(params.get("arch") or "firered2-aed")
    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")
    _get_firered2_model(model_dir, arch, device_opt, dtype_opt, 1.0, 512)
    return {"engine": "firered2_gpu", "preloaded": True}


def transcribe(params: Dict[str, Any], emit_event, is_cancelled) -> Optional[Dict[str, Any]]:
    import torch

    audio_file = params.get("audio_file")
    model_dir = params.get("model_dir")
    arch = str(params.get("arch") or "firered2-aed")
    vad_model_path = params.get("vad_model") or os.environ.get("QWEN_GPU_VAD_MODEL", "")

    if not audio_file or not os.path.isfile(audio_file):
        raise EngineError("invalid_params", f"audio_file missing: {audio_file}")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")

    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    batch_size = max(1, int(params.get("batch_size") or 4))
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    repetition_penalty = float(
        params.get("repetition_penalty") if params.get("repetition_penalty") is not None else 1.0
    )

    emit_event("progress", {"percent": 0})
    model, eff_dtype = _get_firered2_model(
        model_dir, arch, device_opt, dtype_opt, repetition_penalty, max_new_tokens
    )

    min_samples = _FBANK_FRAME_SAMPLES if arch == "firered2-aed" else _LLM_MIN_SAMPLES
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
        min_tail_samples=min_samples,
    )

    all_segments: List[Dict[str, Any]] = []
    batch_items: List[Tuple[float, float, np.ndarray, float]] = []
    seg_seq = 0

    def process_batch(items: List[Tuple[float, float, np.ndarray, float]]):
        nonlocal seg_seq
        if not items or is_cancelled():
            return
        uttids: List[str] = []
        wav_tuples: List[Tuple[int, np.ndarray]] = []
        for (_, _, wav, _) in items:
            seg_seq += 1
            uttids.append(f"seg_{seg_seq}")
            # FireRedASR2 ASRFeatExtractor 接收 int16 波形
            wav_i16 = np.clip(wav * 32768.0, -32768, 32767).astype(np.int16)
            # 整个文件过短时仅补模型输入，字幕及词时间戳仍按原始 end_s 截断。
            if len(wav_i16) < min_samples:
                wav_i16 = np.pad(wav_i16, (0, min_samples - len(wav_i16)))
            wav_tuples.append((SAMPLE_RATE, wav_i16))

        # 若显式指定 float16，补丁对齐 feat 精度后再还原（防止 FireRedAsr2.transcribe 强转 bfloat16）
        if eff_dtype == "float16":
            orig_bf16 = torch.cuda.is_bf16_supported
            torch.cuda.is_bf16_supported = lambda: False
            try:
                results = model.transcribe(uttids, wav_tuples)
            finally:
                torch.cuda.is_bf16_supported = orig_bf16
        else:
            results = model.transcribe(uttids, wav_tuples)

        if is_cancelled():
            return
        # 上游解码异常可能直接返回 []，提取特征也可能丢弃部分切片。
        # 先验证整批，再按 uttid 取回结果，避免静默漏字幕或时间错位。
        if not isinstance(results, list) or len(results) != len(uttids):
            raise EngineError("inference_failed", f"Incomplete FireRed batch starting at {uttids[0]}")
        expected_ids = set(uttids)
        by_id = {}
        for res in results:
            uid = res.get("uttid") if isinstance(res, dict) else None
            if (not isinstance(uid, str) or uid not in expected_ids or uid in by_id
                    or not isinstance(res.get("text"), str)):
                raise EngineError("inference_failed", f"Invalid FireRed result for batch starting at {uttids[0]}")
            # 固定版本特征提取失败返回 {uttid, text:""}；正常解码的静音仍带 rtf。
            if not res["text"].strip() and "rtf" not in res:
                raise EngineError("inference_failed", f"FireRed feature extraction failed at {uid}")
            by_id[uid] = res

        for (start_s, end_s, _wav, ratio), uid in zip(items, uttids):
            res = by_id[uid]
            text = res["text"].strip()
            if text:
                seg_obj: Dict[str, Any] = {
                    "start": round(start_s, 3),
                    "end": round(end_s, 3),
                    "text": text,
                }
                raw_ts = res.get("timestamp")
                if isinstance(raw_ts, list) and raw_ts:
                    words = []
                    for entry in raw_ts:
                        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
                            continue
                        tok = str(entry[0] or "")
                        if not tok:
                            continue
                        ws = round(min(end_s, max(start_s, start_s + float(entry[1]))), 3)
                        we = round(min(end_s, max(ws, start_s + float(entry[2]))), 3)
                        words.append({"start": ws, "end": we, "word": tok})
                    if words:
                        seg_obj["words"] = words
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

    return {
        "engine": "firered2_gpu",
        "language": "auto",
        "segments": all_segments,
    }
