"""NVIDIA Canary-Qwen-2.5B (nvidia/canary-qwen-2.5b) GPU 推理引擎。

直接基于 PyTorch + Transformers Qwen3ForCausalLM + safetensors 实现 NeMo SALM
（FastConformer AudioPerceptionModule + LoRA-merged Qwen3-1.7B）前向推理，
无需在 Windows 上安装重型 nemo_toolkit，复用 qwen_gpu_engine 的流式 Silero VAD 分片。
"""

import gc
import json
import logging
import math
import os
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from qwen_gpu_engine import EngineError, SAMPLE_RATE, _iter_speech_segments

log = logging.getLogger("qwen-gpu.canary")

_MODEL_LOCK = threading.Lock()
_MODEL_CACHE: Dict[str, Any] = {
    "key": None,
    "bundle": None,
}

# NeMo normalize_batch CONSTANT = 1e-5, log_zero_guard_value = 2**-24
_NORM_CONSTANT = 1e-5
_LOG_ZERO_GUARD = 2.0 ** -24
_PREEMPH = 0.97
_N_FFT = 512
_WIN_LENGTH = 400
_HOP_LENGTH = 160
_N_MELS = 128
_SUBSAMPLING_FACTOR = 8


def warmup_imports():
    """后台预热重依赖，减少首次转写等待。"""
    import safetensors.torch  # noqa: F401
    import transformers  # noqa: F401


def _resolve_device_and_dtype(device_opt: str, dtype_opt: str):
    dev = (device_opt or "cuda").lower()
    if dev in ("auto", "cuda"):
        use_cuda = torch.cuda.is_available()
        device = "cuda:0" if use_cuda else "cpu"
    elif dev.startswith("cuda"):
        if not torch.cuda.is_available():
            raise EngineError("cuda_unavailable", "CUDA is not available in PyTorch runtime")
        device = dev
    else:
        device = "cpu"

    if device == "cpu":
        return device, torch.float32

    dt = (dtype_opt or "bfloat16").lower()
    if dt in ("float16", "fp16"):
        return device, torch.float16
    if dt in ("float32", "fp32"):
        return device, torch.float32
    # 在固定的 PyTorch 2.11 中，默认检查也包含只能模拟 BF16 的显卡。
    bf16_ok = torch.cuda.is_bf16_supported(including_emulation=False)
    return device, (torch.bfloat16 if bf16_ok else torch.float16)


class _FilterbankFeatures(nn.Module):
    def __init__(self):
        super().__init__()
        self.register_buffer("fb", torch.zeros(1, _N_MELS, _N_FFT // 2 + 1), persistent=True)
        self.register_buffer("window", torch.zeros(_WIN_LENGTH), persistent=True)

    @torch.no_grad()
    def forward(self, audio: torch.Tensor, lengths: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        # 在 float32 下做 STFT 与方差归一化，避免 fp16/bf16 溢出
        x = audio.to(torch.float32)
        if x.size(1) > 1:
            x = torch.cat((x[:, :1], x[:, 1:] - _PREEMPH * x[:, :-1]), dim=1)
        win = self.window.to(device=x.device, dtype=torch.float32)
        fb = self.fb.to(device=x.device, dtype=torch.float32)

        spec = torch.stft(
            x,
            n_fft=_N_FFT,
            hop_length=_HOP_LENGTH,
            win_length=_WIN_LENGTH,
            window=win,
            center=True,
            pad_mode="reflect",
            return_complex=True,
        )
        power = spec.real * spec.real + spec.imag * spec.imag
        mel = torch.matmul(fb, power)
        mel = torch.log(mel + _LOG_ZERO_GUARD)

        feat_len = torch.div(lengths.to(torch.int64), _HOP_LENGTH, rounding_mode="floor") + 1
        feat_len = feat_len.clamp(min=1, max=mel.size(-1))

        # per_feature 归一化，仅在有效长度内计算均值与无偏/样本标准差
        b, c, t = mel.shape
        out = torch.zeros_like(mel)
        for i in range(b):
            n = int(feat_len[i].item())
            valid = mel[i, :, :n]
            mean = valid.mean(dim=-1, keepdim=True)
            if n > 1:
                std = valid.std(dim=-1, unbiased=True, keepdim=True) + _NORM_CONSTANT
            else:
                std = torch.ones_like(mean)
            out[i, :, :n] = (valid - mean) / std
        return out, feat_len


class _DwStridingSubsampling(nn.Module):
    def __init__(self, feat_in: int = 128, conv_channels: int = 256, d_model: int = 1024):
        super().__init__()
        self.conv = nn.Sequential(
            nn.Conv2d(1, conv_channels, kernel_size=3, stride=2, padding=1),
            nn.ReLU(),
            nn.Conv2d(conv_channels, conv_channels, kernel_size=3, stride=2, padding=1, groups=conv_channels),
            nn.Conv2d(conv_channels, conv_channels, kernel_size=1, stride=1, padding=0),
            nn.ReLU(),
            nn.Conv2d(conv_channels, conv_channels, kernel_size=3, stride=2, padding=1, groups=conv_channels),
            nn.Conv2d(conv_channels, conv_channels, kernel_size=1, stride=1, padding=0),
            nn.ReLU(),
        )
        freq_out = feat_in
        for _ in range(3):
            freq_out = (freq_out - 1) // 2 + 1
        self.out = nn.Linear(conv_channels * freq_out, d_model)

    def forward(self, x: torch.Tensor, lengths: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        # x: (B, T, feat_in) -> (B, 1, T, feat_in)
        h = self.conv(x.unsqueeze(1))
        b, c, t, f = h.shape
        h = self.out(h.transpose(1, 2).reshape(b, t, c * f))
        out_len = lengths.to(torch.int64)
        for _ in range(3):
            out_len = torch.div(out_len - 1, 2, rounding_mode="floor") + 1
        return h, out_len.clamp(min=1, max=t)


class _RelPositionalEncoding(nn.Module):
    def __init__(self, d_model: int = 1024, max_len: int = 5000):
        super().__init__()
        self.d_model = d_model
        self.max_len = max_len
        self.register_buffer("pe", torch.empty(1, 0, d_model), persistent=False)

    def extend_pe(self, length: int, device: torch.device, dtype: torch.dtype):
        needed = 2 * length - 1
        if self.pe.size(1) >= needed and self.pe.device == device and self.pe.dtype == dtype:
            return
        positions = torch.arange(length - 1, -length, -1, dtype=torch.float32, device=device).unsqueeze(1)
        div_term = torch.exp(
            torch.arange(0, self.d_model, 2, dtype=torch.float32, device=device)
            * -(math.log(10000.0) / self.d_model)
        )
        pe = torch.zeros(needed, self.d_model, device=device, dtype=torch.float32)
        pe[:, 0::2] = torch.sin(positions * div_term)
        pe[:, 1::2] = torch.cos(positions * div_term)
        self.pe = pe.unsqueeze(0).to(dtype)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        self.extend_pe(max(self.max_len, x.size(1)), x.device, x.dtype)
        center = self.pe.size(1) // 2 + 1
        start = center - x.size(1)
        end = center + x.size(1) - 1
        return self.pe[:, start:end]


class _RelPositionMultiHeadAttention(nn.Module):
    def __init__(self, n_heads: int = 8, d_model: int = 1024):
        super().__init__()
        self.h = n_heads
        self.d_k = d_model // n_heads
        self.s_d_k = math.sqrt(self.d_k)
        self.linear_q = nn.Linear(d_model, d_model)
        self.linear_k = nn.Linear(d_model, d_model)
        self.linear_v = nn.Linear(d_model, d_model)
        self.linear_out = nn.Linear(d_model, d_model)
        self.linear_pos = nn.Linear(d_model, d_model, bias=False)
        self.pos_bias_u = nn.Parameter(torch.zeros(n_heads, self.d_k))
        self.pos_bias_v = nn.Parameter(torch.zeros(n_heads, self.d_k))

    @staticmethod
    def _rel_shift(x: torch.Tensor) -> torch.Tensor:
        b, h, qlen, pos_len = x.size()
        x = F.pad(x, (1, 0))
        x = x.view(b, h, -1, qlen)
        return x[:, :, 1:].view(b, h, qlen, pos_len)

    def forward(self, x: torch.Tensor, mask: Optional[torch.Tensor], pos_emb: torch.Tensor) -> torch.Tensor:
        b, t, _ = x.shape
        q = self.linear_q(x).view(b, t, self.h, self.d_k)
        k = self.linear_k(x).view(b, t, self.h, self.d_k).transpose(1, 2)
        v = self.linear_v(x).view(b, t, self.h, self.d_k).transpose(1, 2)

        p = self.linear_pos(pos_emb).view(pos_emb.size(0), -1, self.h, self.d_k).transpose(1, 2)
        q_u = (q + self.pos_bias_u.to(q.dtype)).transpose(1, 2)
        q_v = (q + self.pos_bias_v.to(q.dtype)).transpose(1, 2)

        matrix_ac = torch.matmul(q_u, k.transpose(-2, -1))
        matrix_bd = torch.matmul(q_v, p.transpose(-2, -1))
        matrix_bd = self._rel_shift(matrix_bd)[:, :, :, : matrix_ac.size(-1)]

        scores = (matrix_ac + matrix_bd) / self.s_d_k
        if mask is not None:
            m = mask.unsqueeze(1)
            scores = scores.masked_fill(m, torch.finfo(scores.dtype).min)
        attn = F.softmax(scores, dim=-1)
        if mask is not None:
            attn = attn.masked_fill(mask.unsqueeze(1), 0.0)
        out = torch.matmul(attn, v).transpose(1, 2).reshape(b, t, self.h * self.d_k)
        return self.linear_out(out)


class _ConformerFeedForward(nn.Module):
    def __init__(self, d_model: int = 1024, d_ff: int = 4096):
        super().__init__()
        self.linear1 = nn.Linear(d_model, d_ff)
        self.linear2 = nn.Linear(d_ff, d_model)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.linear2(F.silu(self.linear1(x)))


class _ConformerConvolution(nn.Module):
    def __init__(self, d_model: int = 1024, kernel_size: int = 9):
        super().__init__()
        pad = (kernel_size - 1) // 2
        self.pointwise_conv1 = nn.Conv1d(d_model, d_model * 2, kernel_size=1, stride=1, padding=0, bias=True)
        self.depthwise_conv = nn.Conv1d(
            d_model, d_model, kernel_size=kernel_size, stride=1, padding=pad, groups=d_model, bias=True
        )
        self.batch_norm = nn.BatchNorm1d(d_model)
        self.pointwise_conv2 = nn.Conv1d(d_model, d_model, kernel_size=1, stride=1, padding=0, bias=True)

    def forward(self, x: torch.Tensor, pad_mask: Optional[torch.Tensor]) -> torch.Tensor:
        h = x.transpose(1, 2)
        h = self.pointwise_conv1(h)
        h = F.glu(h, dim=1)
        if pad_mask is not None:
            h = h.masked_fill(pad_mask.unsqueeze(1), 0.0)
        h = self.depthwise_conv(h)
        h = self.batch_norm(h)
        h = F.silu(h)
        h = self.pointwise_conv2(h)
        return h.transpose(1, 2)


class _ConformerLayer(nn.Module):
    def __init__(self, d_model: int = 1024, d_ff: int = 4096, n_heads: int = 8, conv_kernel_size: int = 9):
        super().__init__()
        self.norm_feed_forward1 = nn.LayerNorm(d_model)
        self.feed_forward1 = _ConformerFeedForward(d_model, d_ff)
        self.norm_self_att = nn.LayerNorm(d_model)
        self.self_attn = _RelPositionMultiHeadAttention(n_heads, d_model)
        self.norm_conv = nn.LayerNorm(d_model)
        self.conv = _ConformerConvolution(d_model, conv_kernel_size)
        self.norm_feed_forward2 = nn.LayerNorm(d_model)
        self.feed_forward2 = _ConformerFeedForward(d_model, d_ff)
        self.norm_out = nn.LayerNorm(d_model)

    def forward(
        self,
        x: torch.Tensor,
        att_mask: Optional[torch.Tensor],
        pos_emb: torch.Tensor,
        pad_mask: Optional[torch.Tensor],
    ) -> torch.Tensor:
        res = x + 0.5 * self.feed_forward1(self.norm_feed_forward1(x))
        res = res + self.self_attn(self.norm_self_att(res), att_mask, pos_emb)
        res = res + self.conv(self.norm_conv(res), pad_mask)
        res = res + 0.5 * self.feed_forward2(self.norm_feed_forward2(res))
        return self.norm_out(res)


class _ConformerEncoder(nn.Module):
    def __init__(
        self,
        feat_in: int = 128,
        d_model: int = 1024,
        n_layers: int = 32,
        n_heads: int = 8,
        ff_expansion_factor: int = 4,
        conv_kernel_size: int = 9,
        subsampling_conv_channels: int = 256,
        pos_emb_max_len: int = 5000,
    ):
        super().__init__()
        self.pre_encode = _DwStridingSubsampling(feat_in, subsampling_conv_channels, d_model)
        self.pos_enc = _RelPositionalEncoding(d_model, pos_emb_max_len)
        self.layers = nn.ModuleList(
            [
                _ConformerLayer(d_model, d_model * ff_expansion_factor, n_heads, conv_kernel_size)
                for _ in range(n_layers)
            ]
        )

    def forward(self, features: torch.Tensor, lengths: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        # features: (B, feat_in, T)
        x, out_len = self.pre_encode(features.transpose(1, 2), lengths)
        b, t, _ = x.shape
        pos_emb = self.pos_enc(x)

        arange = torch.arange(t, device=x.device).unsqueeze(0)
        pad_mask = arange >= out_len.unsqueeze(1)  # True 代表 padding
        valid_2d = (~pad_mask).unsqueeze(1) & (~pad_mask).unsqueeze(2)
        att_mask = ~valid_2d  # True 代表需要屏蔽的注意力位置

        for layer in self.layers:
            x = layer(x, att_mask, pos_emb, pad_mask)
        return x, out_len


class _AudioPerception(nn.Module):
    def __init__(self, enc_cfg: Dict[str, Any], out_dim: int):
        super().__init__()
        self.preprocessor = _FilterbankFeatures()
        self.encoder = _ConformerEncoder(
            feat_in=int(enc_cfg.get("feat_in", 128)),
            d_model=int(enc_cfg.get("d_model", 1024)),
            n_layers=int(enc_cfg.get("n_layers", 32)),
            n_heads=int(enc_cfg.get("n_heads", 8)),
            ff_expansion_factor=int(enc_cfg.get("ff_expansion_factor", 4)),
            conv_kernel_size=int(enc_cfg.get("conv_kernel_size", 9)),
            subsampling_conv_channels=int(enc_cfg.get("subsampling_conv_channels", 256)),
            pos_emb_max_len=int(enc_cfg.get("pos_emb_max_len", 5000)),
        )
        self.proj = nn.Linear(int(enc_cfg.get("d_model", 1024)), out_dim)

    @torch.no_grad()
    def forward(self, audio: torch.Tensor, audio_len: torch.Tensor) -> Tuple[torch.Tensor, torch.Tensor]:
        feats, feat_len = self.preprocessor(audio, audio_len)
        # STFT 和归一化仍用 FP32，进入无 autocast 的首层卷积前再匹配精度。
        feats = feats.to(self.encoder.pre_encode.conv[0].weight.dtype)
        enc, enc_len = self.encoder(feats, feat_len)
        return self.proj(enc.to(self.proj.weight.dtype)), enc_len


def _load_canary_bundle(model_dir: str, tokenizer_dir: str, device_opt: str, dtype_opt: str):
    from safetensors.torch import load_file
    from transformers import AutoTokenizer, Qwen3Config, Qwen3ForCausalLM

    device, torch_dtype = _resolve_device_and_dtype(device_opt, dtype_opt)
    cache_key = f"{os.path.abspath(model_dir)}|{os.path.abspath(tokenizer_dir)}|{device}|{torch_dtype}"
    with _MODEL_LOCK:
        if _MODEL_CACHE["key"] == cache_key and _MODEL_CACHE["bundle"] is not None:
            return _MODEL_CACHE["bundle"]

    _clear_model_cache()
    t0 = time.time()

    cfg_path = os.path.join(model_dir, "config.json")
    with open(cfg_path, "r", encoding="utf-8") as f:
        salm_cfg = json.load(f)

    # 分词器目录兜底：若独立的 tokenizer_dir 缺失则尝试从 model_dir 读取
    tok_src = tokenizer_dir if os.path.isfile(os.path.join(tokenizer_dir, "tokenizer.json")) else model_dir
    if not os.path.isfile(os.path.join(tok_src, "tokenizer.json")):
        raise EngineError("model_not_found", f"Qwen3 tokenizer files missing in {tokenizer_dir}")

    tokenizer = AutoTokenizer.from_pretrained(tok_src, local_files_only=True)
    audio_tag = salm_cfg.get("audio_locator_tag", "<|audioplaceholder|>")
    if audio_tag not in tokenizer.get_vocab():
        tokenizer.add_special_tokens({"additional_special_tokens": [audio_tag]})
    audio_tag_id = tokenizer.convert_tokens_to_ids(audio_tag)
    im_end_id = tokenizer.convert_tokens_to_ids("<|im_end|>")
    pad_id = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else im_end_id

    qwen_cfg_path = os.path.join(tok_src, "config.json")
    qwen_cfg = Qwen3Config.from_json_file(qwen_cfg_path)
    qwen_cfg.tie_word_embeddings = True
    qwen_cfg.vocab_size = max(int(qwen_cfg.vocab_size), len(tokenizer))

    weights_path = os.path.join(model_dir, "model.safetensors")
    if not os.path.isfile(weights_path):
        raise EngineError("model_not_found", f"model.safetensors missing in {model_dir}")
    raw_sd = load_file(weights_path, device="cpu")

    # 1. 构建并加载声学感知模块
    perc_cfg = salm_cfg.get("perception") or {}
    enc_cfg = perc_cfg.get("encoder") or {}
    out_dim = int(perc_cfg.get("output_dim", qwen_cfg.hidden_size))
    perception = _AudioPerception(enc_cfg, out_dim)

    perc_sd: Dict[str, torch.Tensor] = {}
    for k, v in raw_sd.items():
        if k.startswith("perception.preprocessor.featurizer."):
            sub_k = "preprocessor." + k[len("perception.preprocessor.featurizer.") :]
            perc_sd[sub_k] = v
        elif k.startswith("perception.encoder."):
            perc_sd[k[len("perception.") :]] = v
        elif k.startswith("perception.proj."):
            perc_sd[k[len("perception.") :]] = v
    missing_p, unexpected_p = perception.load_state_dict(perc_sd, strict=False)
    if missing_p or unexpected_p:
        log.warning("Canary perception load notice: missing=%s unexpected=%s", missing_p, unexpected_p)

    # 2. 构建 Qwen3ForCausalLM 并合并 LoRA 权重
    lora_cfg = salm_cfg.get("lora") or {}
    lora_r = float(lora_cfg.get("r", 128))
    lora_alpha = float(lora_cfg.get("lora_alpha", 256))
    lora_scale = lora_alpha / max(1.0, lora_r)

    llm_sd: Dict[str, torch.Tensor] = {}
    lora_a_map: Dict[str, torch.Tensor] = {}
    lora_b_map: Dict[str, torch.Tensor] = {}

    for k, v in raw_sd.items():
        if k == "embed_tokens.weight":
            llm_sd["model.embed_tokens.weight"] = v
            llm_sd["lm_head.weight"] = v
            continue
        if not k.startswith("llm.base_model.model."):
            continue
        inner = k[len("llm.base_model.model.") :]
        if ".lora_A." in inner:
            base_name = inner.split(".lora_A.")[0] + ".weight"
            lora_a_map[base_name] = v
        elif ".lora_B." in inner:
            base_name = inner.split(".lora_B.")[0] + ".weight"
            lora_b_map[base_name] = v
        elif ".base_layer.weight" in inner:
            base_name = inner.replace(".base_layer.weight", ".weight")
            llm_sd[base_name] = v
        elif ".base_layer.bias" in inner:
            base_name = inner.replace(".base_layer.bias", ".bias")
            llm_sd[base_name] = v
        else:
            llm_sd[inner] = v

    for base_name, base_w in list(llm_sd.items()):
        if base_name in lora_a_map and base_name in lora_b_map:
            a_w = lora_a_map[base_name].to(torch.float32)
            b_w = lora_b_map[base_name].to(torch.float32)
            merged = base_w.to(torch.float32) + lora_scale * torch.matmul(b_w, a_w)
            llm_sd[base_name] = merged.to(base_w.dtype)

    del raw_sd, lora_a_map, lora_b_map
    gc.collect()

    llm = Qwen3ForCausalLM(qwen_cfg)
    missing_l, unexpected_l = llm.load_state_dict(llm_sd, strict=False)
    del llm_sd
    gc.collect()
    if missing_l or unexpected_l:
        log.warning("Canary LLM load notice: missing=%s unexpected=%s", missing_l, unexpected_l)
    llm.tie_weights()

    perception = perception.to(device=device, dtype=torch_dtype).eval()
    llm = llm.to(device=device, dtype=torch_dtype).eval()

    bundle = {
        "perception": perception,
        "llm": llm,
        "tokenizer": tokenizer,
        "audio_tag_id": audio_tag_id,
        "im_end_id": im_end_id,
        "pad_id": pad_id,
        "device": device,
        "dtype": torch_dtype,
    }
    with _MODEL_LOCK:
        _MODEL_CACHE["key"] = cache_key
        _MODEL_CACHE["bundle"] = bundle
    log.info("Canary-Qwen-2.5B loaded: device=%s dtype=%s (%dms)", device, torch_dtype, int((time.time() - t0) * 1000))
    return bundle


def _clear_model_cache():
    with _MODEL_LOCK:
        _MODEL_CACHE["key"] = None
        _MODEL_CACHE["bundle"] = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def preload(params: Dict[str, Any]) -> Dict[str, Any]:
    model_dir = params.get("model_dir")
    tokenizer_dir = params.get("tokenizer_dir") or model_dir
    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")
    _load_canary_bundle(model_dir, tokenizer_dir, device_opt, dtype_opt)
    return {"engine": "canary_gpu", "preloaded": True}


def transcribe(params: Dict[str, Any], emit_event, is_cancelled) -> Optional[Dict[str, Any]]:
    audio_file = params.get("audio_file")
    model_dir = params.get("model_dir")
    tokenizer_dir = params.get("tokenizer_dir") or model_dir
    vad_model_path = params.get("vad_model") or os.environ.get("QWEN_GPU_VAD_MODEL", "")

    if not audio_file or not os.path.isfile(audio_file):
        raise EngineError("invalid_params", f"audio_file missing: {audio_file}")
    if not model_dir or not os.path.isdir(model_dir):
        raise EngineError("model_not_found", f"model_dir missing: {model_dir}")

    device_opt = params.get("device", "cuda")
    dtype_opt = params.get("dtype", "bfloat16")
    batch_size = max(1, int(params.get("batch_size") or 4))
    max_new_tokens = int(params.get("max_new_tokens") or 512)
    temperature = float(params.get("temperature") if params.get("temperature") is not None else 0.0)
    top_p = float(params.get("top_p") if params.get("top_p") is not None else 1.0)
    repetition_penalty = float(
        params.get("repetition_penalty") if params.get("repetition_penalty") is not None else 1.0
    )

    emit_event("progress", {"percent": 0})
    bundle = _load_canary_bundle(model_dir, tokenizer_dir, device_opt, dtype_opt)
    perception: _AudioPerception = bundle["perception"]
    llm = bundle["llm"]
    tokenizer = bundle["tokenizer"]
    device = bundle["device"]
    torch_dtype = bundle["dtype"]
    im_end_id = bundle["im_end_id"]

    # 按 NeMo QwenPromptFormatter 格式构造前缀与后缀 token 序列
    prefix_ids = tokenizer.encode("<|im_start|>user\nTranscribe the following: ", add_special_tokens=False)
    suffix_ids = tokenizer.encode("<|im_end|>\n<|im_start|>assistant\n", add_special_tokens=False)
    embed_layer = llm.get_input_embeddings()
    with torch.no_grad():
        prefix_emb = embed_layer(torch.tensor(prefix_ids, dtype=torch.long, device=device))
        suffix_emb = embed_layer(torch.tensor(suffix_ids, dtype=torch.long, device=device))

    eos_ids = [x for x in {im_end_id, tokenizer.eos_token_id} if x is not None]
    gen_kwargs: Dict[str, Any] = {
        "max_new_tokens": max_new_tokens,
        "repetition_penalty": repetition_penalty,
        "eos_token_id": eos_ids,
        "pad_token_id": bundle["pad_id"],
    }
    if temperature > 0.0:
        gen_kwargs["do_sample"] = True
        gen_kwargs["temperature"] = temperature
        gen_kwargs["top_p"] = top_p
    else:
        gen_kwargs["do_sample"] = False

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
        max_samples = max(len(w) for (_, _, w, _) in items)
        audios = torch.zeros((len(items), max_samples), dtype=torch.float32, device=device)
        audio_lens = torch.zeros((len(items),), dtype=torch.long, device=device)
        for idx, (_, _, wav, _) in enumerate(items):
            n = len(wav)
            audios[idx, :n] = torch.from_numpy(wav).to(device)
            audio_lens[idx] = n

        with torch.no_grad():
            enc_embs, enc_lens = perception(audios, audio_lens)

            seqs: List[torch.Tensor] = []
            max_seq = 0
            for idx in range(len(items)):
                n_enc = int(enc_lens[idx].item())
                seq = torch.cat([prefix_emb, enc_embs[idx, :n_enc], suffix_emb], dim=0)
                seqs.append(seq)
                if seq.size(0) > max_seq:
                    max_seq = seq.size(0)

            dim = prefix_emb.size(-1)
            inputs_embeds = torch.zeros((len(items), max_seq, dim), dtype=torch_dtype, device=device)
            attention_mask = torch.zeros((len(items), max_seq), dtype=torch.long, device=device)
            # 生成阶段使用左侧 padding（与 NeMo SALM 一致）
            for idx, seq in enumerate(seqs):
                slen = seq.size(0)
                inputs_embeds[idx, max_seq - slen :] = seq.to(torch_dtype)
                attention_mask[idx, max_seq - slen :] = 1

            output_ids = llm.generate(
                inputs_embeds=inputs_embeds,
                attention_mask=attention_mask,
                **gen_kwargs,
            )

        texts = tokenizer.batch_decode(output_ids, skip_special_tokens=True)
        for (start_s, end_s, _wav, ratio), raw_text in zip(items, texts):
            text = (raw_text or "").strip()
            if text:
                seg_obj = {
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
        "engine": "canary_gpu",
        "language": "en",
        "segments": all_segments,
    }
