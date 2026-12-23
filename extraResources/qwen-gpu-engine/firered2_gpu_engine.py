"""小红书 FireRedASR2 (FireRedTeam/FireRedASR2-AED & FireRedASR2-LLM) GPU 推理引擎。

复用 qwen_gpu_engine 的流式 Silero VAD 分片，在 PyTorch CUDA 上批量执行，
AED 模型原生支持词级时间戳。
"""

import gc
import logging
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from qwen_gpu_engine import EngineError, SAMPLE_RATE, _iter_speech_segments

log = logging.getLogger("qwen-gpu.firered2")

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


def _get_firered2_model(
    model_dir: str,
    arch: str,
    device_opt: str,
    dtype_opt: str,
    temperature: float,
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
        _clear_model_cache()
        t0 = time.time()
        # FireRedAsr2Config.use_half=True 在内部会自动优先 bfloat16；当用户显式要 float16
        # 时先加载再转换到对应精度（仅 AED 或统一按内部逻辑加载后转换 LLM/AED）。
        cfg = FireRedAsr2Config(
            use_gpu=use_gpu,
            use_half=use_half,
            return_timestamp=(asr_type == "aed"),
            decode_max_len=max_new_tokens if asr_type == "llm" else 0,
            repetition_penalty=repetition_penalty,
            temperature=temperature if temperature > 0 else 1.0,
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

    # 即便命中缓存，也要同步更新本次任务传入的解码参数
    model.config.return_timestamp = (asr_type == "aed")
    model.config.decode_max_len = max_new_tokens if asr_type == "llm" else 0
    model.config.repetition_penalty = repetition_penalty
    model.config.temperature = temperature if temperature > 0 else 1.0
    return model, eff_dtype


def preload(params: Dict[str, Any]) -> Dict[str, Any]:
    model_dir = params.get("model_dir")
    arch = str(params.get("arch") or "firered2-aed")
    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")
    _get_firered2_model(model_dir, arch, device_opt, dtype_opt, 1.0, 1.0, 512)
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
    temperature = float(params.get("temperature") if params.get("temperature") is not None else 1.0)
    repetition_penalty = float(
        params.get("repetition_penalty") if params.get("repetition_penalty") is not None else 1.0
    )

    emit_event("progress", {"percent": 0})
    model, eff_dtype = _get_firered2_model(
        model_dir, arch, device_opt, dtype_opt, temperature, repetition_penalty, max_new_tokens
    )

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

        for (start_s, end_s, _wav, ratio), res in zip(items, results):
            text = (res.get("text") or "").strip() if isinstance(res, dict) else ""
            if text:
                seg_obj: Dict[str, Any] = {
                    "start": round(start_s, 3),
                    "end": round(end_s, 3),
                    "text": text,
                }
                raw_ts = res.get("timestamp") if isinstance(res, dict) else None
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
