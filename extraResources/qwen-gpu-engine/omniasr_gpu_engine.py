"""Meta Omnilingual ASR (hf-audio/omniasr-*) GPU 推理引擎。

复用 qwen_gpu_engine 的流式 Silero VAD 分段逻辑，使用 transformers>=5.27.0 的
OmniASRForCTC / OmniASRForConditionalGeneration 在 CUDA 上分片批式推理，
支持 1,600+ 语种与超长音视频流式防爆显存处理。
"""

import gc
import logging
import os
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from qwen_gpu_engine import EngineError, SAMPLE_RATE, _iter_speech_segments

log = logging.getLogger("qwen-gpu.omniasr")

_MODEL_CACHE: Dict[str, Any] = {
    "key": None,
    "processor": None,
    "model": None,
}

# ISO 639-1 / SmartSub 语种码到 OmniASR 支持的传参映射（OmniASR 原生接受大部分 ISO 639-1 码；
# 对中文细分成简体/粤语等常用 3 字母标签以提升精度）
_OMNI_LANG_OVERRIDES = {
    "zh": "cmn_Hans",
    "zh-cn": "cmn_Hans",
    "zh-tw": "cmn_Hant",
    "yue": "yue_Hant",
    "jw": "jav_Latn",
    "tl": "tgl_Latn",
    "fil": "fil_Latn",
}


def warmup_imports():
    """后台预加载 torch + transformers>=5，加速首次推理。"""
    import torch  # noqa: F401
    from transformers import AutoModelForCTC, AutoModelForMultimodalLM, AutoProcessor  # noqa: F401


def _resolve_device_and_dtype(device_opt: str, dtype_opt: str):
    import torch

    dev = (device_opt or "cuda").lower()
    if dev in ("auto", "cuda"):
        use_cuda = torch.cuda.is_available()
        device = "cuda:0" if use_cuda else "cpu"
    elif dev.startswith("cuda"):
        device = dev if torch.cuda.is_available() else "cpu"
    else:
        device = "cpu"

    is_cpu = device == "cpu"
    if is_cpu:
        return device, torch.float32

    dt = (dtype_opt or "bfloat16").lower()
    if dt in ("float16", "fp16"):
        return device, torch.float16
    if dt in ("float32", "fp32"):
        return device, torch.float32
    bf16_ok = getattr(torch.cuda, "is_bf16_supported", lambda: True)()
    return device, (torch.bfloat16 if bf16_ok else torch.float16)


def _clear_model_cache():
    import torch

    if _MODEL_CACHE["model"] is not None or _MODEL_CACHE["processor"] is not None:
        _MODEL_CACHE["processor"] = None
        _MODEL_CACHE["model"] = None
        _MODEL_CACHE["key"] = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


def _get_omniasr_model(model_dir: str, arch: str, device_opt: str, dtype_opt: str):
    from transformers import AutoModelForCTC, AutoModelForMultimodalLM, AutoProcessor

    device, torch_dtype = _resolve_device_and_dtype(device_opt, dtype_opt)
    cache_key = (os.path.abspath(model_dir), arch, device, str(torch_dtype))
    if _MODEL_CACHE["key"] == cache_key and _MODEL_CACHE["model"] is not None:
        return _MODEL_CACHE["processor"], _MODEL_CACHE["model"], device, torch_dtype

    _clear_model_cache()
    log.info("loading OmniASR (%s) from %s (device=%s, dtype=%s)", arch, model_dir, device, torch_dtype)
    processor = AutoProcessor.from_pretrained(model_dir)
    if arch == "omniasr-ctc":
        model = AutoModelForCTC.from_pretrained(model_dir, dtype=torch_dtype)
    else:
        model = AutoModelForMultimodalLM.from_pretrained(model_dir, dtype=torch_dtype)
    model = model.to(device)
    model.eval()

    _MODEL_CACHE["key"] = cache_key
    _MODEL_CACHE["processor"] = processor
    _MODEL_CACHE["model"] = model
    return processor, model, device, torch_dtype


def _map_omni_language(lang: Optional[str]) -> Optional[str]:
    if not lang:
        return None
    s = str(lang).strip()
    if not s or s.lower() == "auto":
        return None
    low = s.lower()
    if low in _OMNI_LANG_OVERRIDES:
        return _OMNI_LANG_OVERRIDES[low]
    return s


def _build_llm_generate_kwargs(params: Dict[str, Any]) -> Dict[str, Any]:
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    temperature = float(params.get("temperature") if params.get("temperature") is not None else 0.0)
    top_p = float(params.get("top_p") if params.get("top_p") is not None else 1.0)
    repetition_penalty = float(
        params.get("repetition_penalty") if params.get("repetition_penalty") is not None else 1.0
    )

    kwargs: Dict[str, Any] = {
        "max_new_tokens": max_new_tokens,
        "repetition_penalty": repetition_penalty,
    }
    if temperature > 0.0:
        kwargs["do_sample"] = True
        kwargs["temperature"] = temperature
        kwargs["top_p"] = top_p
    else:
        kwargs["do_sample"] = False
    return kwargs


def preload(params: Dict[str, Any]) -> Dict[str, Any]:
    model_dir = params.get("model_dir")
    arch = str(params.get("arch") or "omniasr-llm")
    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")

    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")

    _get_omniasr_model(model_dir, arch, device_opt, dtype_opt)
    return {"engine": "omniasr_gpu", "preloaded": True}


def transcribe(params: Dict[str, Any], emit_event, is_cancelled) -> Optional[Dict[str, Any]]:
    import torch

    audio_file = params.get("audio_file")
    model_dir = params.get("model_dir")
    arch = str(params.get("arch") or "omniasr-llm")
    vad_model_path = params.get("vad_model") or os.environ.get("QWEN_GPU_VAD_MODEL", "")

    if not audio_file or not os.path.isfile(audio_file):
        raise EngineError("invalid_params", f"audio_file missing: {audio_file}")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")

    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    batch_size = max(1, int(params.get("batch_size") or 4))

    emit_event("progress", {"percent": 0})
    processor, model, _device, _torch_dtype = _get_omniasr_model(
        model_dir, arch, device_opt, dtype_opt
    )

    lang_hint = _map_omni_language(params.get("language"))
    gen_kwargs = _build_llm_generate_kwargs(params) if arch != "omniasr-ctc" else {}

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

    def process_batch(items: List[Tuple[float, float, np.ndarray, float]]):
        if not items or is_cancelled():
            return
        wavs = [wav for (_, _, wav, _) in items]

        with torch.no_grad():
            if arch == "omniasr-ctc":
                inputs = processor(
                    audio=wavs,
                    sampling_rate=SAMPLE_RATE,
                    return_tensors="pt",
                    padding=True,
                )
                inputs = inputs.to(model.device, dtype=model.dtype)
                outputs = model.generate(**inputs)
                # CTC 解码必须开启 group_tokens=True（decode 方法默认开启）以合并连续重复 token
                texts = [
                    (processor.decode(outputs[i], skip_special_tokens=True) or "").strip()
                    for i in range(len(items))
                ]
            else:
                inputs = processor.apply_transcription_request(
                    audio=wavs,
                    language=lang_hint,
                )
                inputs = inputs.to(model.device, dtype=model.dtype)
                output_ids = model.generate(**inputs, **gen_kwargs)
                prompt_len = inputs["input_ids"].shape[1]
                generated_ids = output_ids[:, prompt_len:]
                texts = [
                    (t or "").strip()
                    for t in processor.batch_decode(generated_ids, skip_special_tokens=True)
                ]

        for (start_s, end_s, _wav, ratio), text in zip(items, texts):
            if text:
                seg_obj: Dict[str, Any] = {
                    "start": round(start_s, 3),
                    "end": round(end_s, 3),
                    "text": text,
                }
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
        "engine": "omniasr_gpu",
        "language": lang_hint or "auto",
        "segments": all_segments,
    }
