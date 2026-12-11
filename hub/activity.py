"""What WanGP is doing right now, for the one activity line every studio page shows (owner, 11 Dec: "the user should never
feel stuck, in whatever app it happens, at whatever moment").

Two sources, read together by snapshot():
  1. WanGP's own queue: every render, whoever started it (the studio's tools, Calliope, WanGP's own screen). The tools share
     WanGP's web UI state (its "gen" record: in_progress, queue, progress_phase), and every job a WanGPSession runs also
     sends ProgressUpdates (phase, step, total, percent): watch() tees those here, so the line has the same detail WanGP's
     own progress bar has.
  2. The studio's AI (the prompt enhancer model behind Improve prompt, Calliope's assistant, Euterpe's AI): it runs beside
     the queue, so hub/ai.py reports its phases here itself (waiting, loading the model, looking at pictures, writing).

Time left is estimated from how fast the current phase has moved so far (never from a guess made in advance), and only once
it has moved enough to say. Nothing here changes WanGP; it only reads, and listens to events WanGP already sends."""
from __future__ import annotations

import sys
import threading
import time

_lock = threading.Lock()
_ai: dict = {}                    # the studio AI call now running (see ai_*), or {}
_ai_waiting = [0]                 # how many more studio AI calls wait behind it
_last = {"t": 0.0, "u": None}     # the newest ProgressUpdate of a WanGPSession job
_phase = {"key": None, "t0": 0.0, "f0": 0.0}   # where the current phase started, for the time left


# ── the studio AI (called from hub/ai.py) ────────────────────────────────────────────────────────────────────────────────
def ai_queued(delta: int) -> None:
    with _lock:
        _ai_waiting[0] = max(0, _ai_waiting[0] + delta)


def ai_begin(what: str) -> None:
    with _lock:
        _ai.clear()
        _ai.update(what=what, text="Waiting for WanGP to finish what it is doing", done=None, total=None, unit=None, since=time.time())


def ai_step(value=0, desc=None, total=None, unit=None, *_more, **_ignored) -> None:
    """WanGP's own progress call, as its loaders and its EnhancementProgress make it: value is (done, total) or a number;
    desc the phase in WanGP's words."""
    done = None
    if isinstance(value, (tuple, list)) and len(value) == 2:
        done, total = value
    with _lock:
        if not _ai:
            return
        if desc:
            _ai["text"] = _plain_phase(str(desc))
        _ai["done"] = int(done) if done is not None else None
        _ai["total"] = int(total) if total else None
        _ai["unit"] = unit


def ai_say(text: str) -> None:
    with _lock:
        if _ai:
            _ai.update(text=text, done=None, total=None, unit=None)


def ai_end() -> None:
    with _lock:
        _ai.clear()


# ── WanGP's queue ────────────────────────────────────────────────────────────────────────────────────────────────────────
def watch() -> None:
    """Tee every WanGPSession job's progress here. Once; safe to call many times. WanGP keeps working if this fails."""
    try:
        from shared.api import WanGPSession
    except Exception:
        return
    if getattr(WanGPSession._emit_callback, "_crisalida", False):
        return
    original = WanGPSession._emit_callback

    def emit(self, method_name, payload, *, job=None):
        if method_name == "on_progress" and payload is not None:
            _last.update(t=time.time(), u=payload)
        return original(self, method_name, payload, job=job)

    emit._crisalida = True
    WanGPSession._emit_callback = emit


def _wgp():
    for name in ("wgp", "__main__"):
        module = sys.modules.get(name)
        if module is not None and hasattr(module, "_deepy_hybrid"):
            return module
    return None


def _model_name(wgp, gen) -> str:
    queue = gen.get("queue") or []
    if not queue or not isinstance(queue[0], dict):
        return ""
    settings = queue[0].get("params") or queue[0].get("settings") or {}
    model_type = settings.get("model_type") if isinstance(settings, dict) else None
    if not model_type:
        return ""
    try:
        return str(wgp.get_model_name(model_type)).split("(")[0].strip() or str(model_type)
    except Exception:
        return str(model_type)


_PHASES = (("loading", "Loading the model"), ("download", "Downloading model files"), ("encoding prompt", "Reading the prompt"),
           ("enhanc", "Writing the prompt"), ("caption", "Looking at the pictures"), ("encoding image", "Looking at the pictures"),
           ("denois", "Drawing"), ("vae", "Turning it into frames"), ("decod", "Turning it into frames"), ("saving", "Saving"),
           ("upsampl", "Making it bigger"), ("film grain", "Finishing"))


def _plain_phase(text: str) -> str:
    """WanGP's phase words, made plain ("Denoising" means drawing the picture, step by step)."""
    low = text.lower()
    for key, plain in _PHASES:
        if key in low:
            count = ""
            parts = text.split()
            if parts and "/" in parts[-1] and parts[-1].replace("/", "").isdigit():
                count = " " + parts[-1].replace("/", " of ")   # "Enhancing Prompt 2/3"
            return plain + count
    return text.strip().rstrip(".") or "Working"


def _wangp() -> dict | None:
    wgp = _wgp()
    hybrid = getattr(wgp, "_deepy_hybrid", None) if wgp else None
    gen = (getattr(hybrid, "_state", None) or {}).get("gen") if hybrid else None
    if not isinstance(gen, dict) or "in_progress" not in gen:
        return None
    queue = gen.get("queue") or []
    model = _model_name(wgp, gen)
    pp = gen.get("progress_phase")
    phase, step = (pp[0], pp[1] if len(pp) > 1 else -1) if isinstance(pp, tuple) and pp else ("", -1)
    text, done, total, unit = _plain_phase(str(phase or gen.get("progress_status") or "Working")), None, None, None
    u, fresh = _last["u"], time.time() - _last["t"] < 20
    if u is not None and fresh:            # a session job: WanGP's own detailed update
        text = _plain_phase(str(u.raw_phase or u.phase or u.status or text))
        if u.current_step is not None and u.total_steps:
            done, total, unit = int(u.current_step), int(u.total_steps), u.unit or "steps"
    elif "denois" in str(phase).lower() and isinstance(step, int) and step >= 0 and gen.get("num_inference_steps"):
        done, total, unit = step, int(gen["num_inference_steps"]), "steps"
    window = gen.get("window_no") or 0
    windows = (gen.get("total_windows") or 0) + (gen.get("extra_windows") or 0)
    return {"source": "wangp", "what": model or "WanGP", "text": text, "done": done, "total": total, "unit": unit,
            "part": f"part {window} of {windows}" if windows and windows > 1 and window else "",
            "waiting": max(0, len(queue) - 1)}


def _with_time(item: dict, key: str) -> dict:
    """Add the share done and the time left, from how fast this phase has moved since it started."""
    now = time.time()
    done, total = item.get("done"), item.get("total")
    share = max(0.0, min(1.0, done / total)) if done is not None and total else None
    item["share"] = share
    item["left"] = None
    phase_key = (key, item.get("what"), item.get("text"), item.get("part"))
    if _phase["key"] != phase_key or (share is not None and share < _phase["f0"]):
        _phase.update(key=phase_key, t0=now, f0=share or 0.0)
    elapsed = now - _phase["t0"]
    item["phaseSeconds"] = round(elapsed)
    if share is not None and elapsed > 3 and share - _phase["f0"] > 0.03:
        rate = (share - _phase["f0"]) / elapsed
        item["left"] = round((1 - share) / rate) if rate > 0 else None
        if item.get("unit") == "tokens":
            item["perSecond"] = round((done - _phase["f0"] * total) / elapsed, 1)
    return item


def snapshot() -> dict:
    """{"busy": bool, "items": [...]}: each item says what runs (model), what it is doing in plain words, how far
    (done of total, share), the time left when it can be told, and how many jobs wait behind it."""
    items = []
    with _lock:
        ai = dict(_ai)
        ai_waiting = _ai_waiting[0]
    if ai:
        ai["source"], ai["waiting"] = "ai", ai_waiting
        ai["seconds"] = round(time.time() - ai.pop("since"))
        items.append(_with_time(ai, "ai"))
    try:
        render = _wangp()
    except Exception:
        render = None
    if render:
        items.append(_with_time(render, "wangp") if not ai else render)
    return {"busy": bool(items), "items": items}
