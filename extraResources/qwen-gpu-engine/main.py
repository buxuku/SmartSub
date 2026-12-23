#!/usr/bin/env python3
"""SmartSub Qwen3-ASR GPU 推理引擎 sidecar。

采用与 SmartSub PythonRuntimeManager 一致的 stdin/stdout JSON-lines 协议：
  请求: {"id": "req-1", "method": "transcribe", "params": {...}}
  通知: {"method": "cancel", "params": {"id": "req-1"}}
  响应: {"id": "req-1", "result": {...}} / {"id": "req-1", "error": {"code": "...", "message": "..."}}
  事件: {"method": "progress"|"segment", "params": {...}}
"""

import gc
import importlib.util
import json
import logging
import os
import sys
import threading
import traceback

ENGINE_VERSION = "1.0.0"
PROTOCOL_VERSION = 1

logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="[qwen-gpu] %(asctime)s %(levelname)s %(message)s",
)
log = logging.getLogger(__name__)


def _make_protocol_stream():
    """将真正的 stdout (fd 1) 隔离专供 JSON 协议，原 fd 1 重定向到 stderr。"""
    try:
        protocol_fd = os.dup(1)
        os.dup2(2, 1)
        return os.fdopen(protocol_fd, "w", encoding="utf-8", newline="\n")
    except (OSError, ValueError):
        return sys.stdout


_protocol_out = _make_protocol_stream()
log.info("protocol stream isolated (fd1->protocol, stdout->stderr)")

_stdout_lock = threading.Lock()
_cancel_events = {}
_cancel_lock = threading.Lock()
_shutdown = threading.Event()
_warmed = False


def emit(message):
    line = json.dumps(message, ensure_ascii=False)
    with _stdout_lock:
        _protocol_out.write(line + "\n")
        _protocol_out.flush()


def emit_event(method, params):
    emit({"method": method, "params": params})


def emit_result(req_id, result):
    emit({"id": req_id, "result": result})


def emit_error(req_id, code, message):
    emit({"id": req_id, "error": {"code": code, "message": message}})


def _select_engine_module(engine_name: str):
    if engine_name == "omniasr_gpu":
        import omniasr_gpu_engine

        return omniasr_gpu_engine
    if engine_name == "canary_gpu":
        import canary_gpu_engine

        return canary_gpu_engine
    if engine_name == "firered2_gpu":
        import firered2_gpu_engine

        return firered2_gpu_engine
    import qwen_gpu_engine

    return qwen_gpu_engine


def _clear_all_caches():
    for mod_name in ("qwen_gpu_engine", "omniasr_gpu_engine", "canary_gpu_engine", "firered2_gpu_engine"):
        mod = sys.modules.get(mod_name)
        clear_fn = getattr(mod, "_clear_model_cache", None) if mod is not None else None
        if callable(clear_fn):
            try:
                clear_fn()
            except Exception as exc:  # noqa: BLE001
                log.warning("cache clear failed for %s: %r", mod_name, exc)
    gc.collect()


def _ensure_engine_warmed(engine_name: str = "qwen_gpu"):
    global _warmed
    if _warmed == engine_name:
        return
    mod = _select_engine_module(engine_name)
    mod.warmup_imports()
    _warmed = engine_name


def handle_ping(req_id, _params):
    has_torch = importlib.util.find_spec("torch") is not None
    has_qwen_asr = importlib.util.find_spec("qwen_asr") is not None
    has_transformers = importlib.util.find_spec("transformers") is not None
    has_firered2 = importlib.util.find_spec("fireredasr2s") is not None
    has_hf5_omni = False
    try:
        import transformers

        major = int(str(getattr(transformers, "__version__", "0")).split(".")[0])
        has_hf5_omni = major >= 5 and hasattr(transformers, "AutoModelForMultimodalLM")
    except Exception:
        has_hf5_omni = False

    mode = os.environ.get("GPU_SIDECAR_MODE", "").lower()
    emit_result(
        req_id,
        {
            "version": ENGINE_VERSION,
            "engineVersion": ENGINE_VERSION,
            "protocolVersion": PROTOCOL_VERSION,
            "python": sys.version.split()[0],
            "frozen": bool(getattr(sys, "frozen", False)),
            "mode": mode or "qwen",
            "engines": {
                "qwen_gpu": bool(has_torch and has_qwen_asr),
                "omniasr_gpu": bool(has_torch and has_hf5_omni),
                "canary_gpu": bool(has_torch and has_transformers),
                "firered2_gpu": bool(has_torch and has_firered2),
            },
        },
    )


def handle_preload(req_id, params):
    engine_name = str(params.get("engine") or "qwen_gpu")
    _ensure_engine_warmed(engine_name)

    def worker():
        try:
            mod = _select_engine_module(engine_name)
            result = mod.preload(params)
            emit_result(req_id, result)
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "engine_error_code", "internal_error")
            log.error("preload failed: %s\n%s", exc, traceback.format_exc())
            emit_error(req_id, code, str(exc))

    threading.Thread(target=worker, name=f"preload-{req_id}", daemon=True).start()


def handle_transcribe(req_id, params):
    cancel_event = threading.Event()
    with _cancel_lock:
        _cancel_events[req_id] = cancel_event

    engine_name = str(params.get("engine") or "qwen_gpu")
    _ensure_engine_warmed(engine_name)

    def worker():
        try:
            mod = _select_engine_module(engine_name)
            result = mod.transcribe(
                params,
                emit_event=lambda method, p: emit_event(method, dict(p, id=req_id)),
                is_cancelled=cancel_event.is_set,
            )
            if cancel_event.is_set():
                emit_error(req_id, "cancelled", "transcription cancelled by client")
            else:
                emit_result(req_id, result)
        except Exception as exc:  # noqa: BLE001
            code = getattr(exc, "engine_error_code", "internal_error")
            log.error("transcribe failed: %s\n%s", exc, traceback.format_exc())
            emit_error(req_id, code, str(exc))
        finally:
            with _cancel_lock:
                _cancel_events.pop(req_id, None)

    threading.Thread(target=worker, name=f"transcribe-{req_id}", daemon=True).start()


def handle_cancel(params):
    target_id = params.get("id")
    with _cancel_lock:
        event = _cancel_events.get(target_id)
    if event:
        event.set()
        log.info("cancel requested for %s", target_id)


def handle_shutdown():
    log.info("shutdown requested; clearing model caches")
    with _cancel_lock:
        for ev in _cancel_events.values():
            ev.set()
    _shutdown.set()
    _clear_all_caches()


def dispatch(line):
    line = line.strip()
    if not line:
        return
    try:
        msg = json.loads(line)
    except json.JSONDecodeError as exc:
        log.warning("invalid json line: %s (%s)", line[:200], exc)
        return

    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "cancel":
        handle_cancel(params)
        return
    if method == "shutdown":
        handle_shutdown()
        return

    if method == "ping":
        handle_ping(req_id, params)
    elif method == "preload":
        handle_preload(req_id, params)
    elif method == "transcribe":
        handle_transcribe(req_id, params)
    else:
        if req_id is not None:
            emit_error(req_id, "method_not_found", f"unknown method: {method}")


def main():
    log.info("qwen-gpu sidecar started (version=%s, python=%s)", ENGINE_VERSION, sys.version.split()[0])
    try:
        while not _shutdown.is_set():
            line = sys.stdin.readline()
            if not line:
                break
            dispatch(line)
    except KeyboardInterrupt:
        pass
    _clear_all_caches()
    log.info("qwen-gpu sidecar exiting")


if __name__ == "__main__":
    main()
