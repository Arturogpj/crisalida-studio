"""The grade tool's AI jobs: one frame edit (Ideogram 4.6) or one shot re-rendered from its edited first frame (LTX + Ripple).

Jobs run in a thread and join WanGP's own queue in-process, exactly as Morpho's refine/runner.py does: the same WanGPSession
object (Morpho's, when Morpho is loaded), the same own_renders counter around each submit, the same progress callbacks and the
same cancel. One grade job at a time, and none while Morpho is rendering.

Outside WanGP (the preview) every step that does not need the AI really runs (the frame is read, the guide clip is built), then
the job ends with one plain sentence: nothing is faked and nothing is sent anywhere."""
from __future__ import annotations

import os
import shutil
import sys
import threading
import time
import uuid

from ..hub import gpu, paths
from . import masks, mattes, media, store

KINDS = ("frame-edit", "regrade", "hdr-finish", "mask-click", "mask-follow", "depth")
_lock = threading.RLock()
_jobs: dict[str, dict] = {}
_turn = threading.Lock()   # the graphics card does one AI job at a time: a new job waits its turn instead of being refused
_WHAT = {"frame-edit": "the preview", "regrade": "the redo of a shot", "hdr-finish": "the HDR finish", "mask-click": "finding a part",
         "mask-follow": "following a part through the shot", "depth": "working out distances"}
_live = {"api_session": None}   # WanGP's own session, handed over by grade.session(host, api_session)

NO_WANGP = "The AI models run inside WanGP, and WanGP is not running here, so nothing was rendered."


class GradeError(Exception):
    """A plain sentence for the person using the page."""


# ---- the job table ----

def _public(record):
    return {key: value for key, value in record.items() if not key.startswith("_")}


def current():
    with _lock:
        for record in reversed(list(_jobs.values())):
            if record["state"] in ("queued", "running"):
                return record
    return None


def job(job_id):
    with _lock:
        record = _jobs.get(job_id)
        return _public(record) if record else None


def morpho_busy() -> bool:
    try:
        from ..refine import runner as morpho
        return morpho.current() is not None
    except Exception:
        return False


def stop(job_id=None):
    with _lock:
        record = _jobs.get(job_id) if job_id else current()
        if record is None or record["state"] not in ("queued", "running"):
            return False
        record["_stop"] = True
        record["stage"] = "Stopping"
        if record["state"] == "queued" and record.get("_job") is None and record.get("_proc") is None:   # still waiting its turn: gone at once
            record.update(state="cancelled", stage="Stopped", message="Stopped. Nothing was changed.", finished=time.time(), seconds=0.0)
            return True
        active, process = record.get("_job"), record.get("_proc")
    if active is not None and not getattr(active, "done", True):
        try:
            active.cancel()
        except Exception as error:
            print(f"[grade] stop: {error}")
    if process is not None:
        try:
            process.kill()
        except Exception:
            pass
    return True


def start(kind: str, request: dict) -> dict:
    """request is already checked by api.py (real paths, clean numbers). -> the job (public part)."""
    if kind not in KINDS:
        raise GradeError("Unknown kind of job.")
    with _lock:
        running = current()
        if kind == "mask-click" and running is not None and running["kind"] == "mask-click"                 and running["_request"].get("session") == request.get("session"):
            if running.get("_taking", True):   # a newer click on the same selection: the waiting job answers it instead
                running["_request"].update(frame=request["frame"], clicks=request["clicks"])
                running["_version"] = running.get("_version", 0) + 1
                return _public(running)
            running = None                     # that one is just finishing: this click gets its own job, which waits its turn
        waiting_for = _WHAT.get(running["kind"], "another job") if running is not None else ""
        if morpho_busy():
            raise GradeError("Morpho is rendering right now, and the graphics card does one thing at a time. Try again when it has finished.")
        record = {"id": uuid.uuid4().hex[:10], "kind": kind, "state": "queued", "stage": "Waiting", "progress": 0.0, "message": "",
                  "note": "", "result": None, "error": None, "started": time.time(), "finished": None, "seconds": None,
                  "_stop": False, "_job": None, "_proc": None, "_request": request, "_version": 0, "_taking": True}
        if waiting_for:   # owner, 11 Dec: "no button to stop" -> it waits its turn and says for what
            record["stage"] = record["message"] = f"Waiting for the AI to finish {waiting_for} first"
        _jobs[record["id"]] = record
        while len(_jobs) > 30:
            _jobs.pop(next(iter(_jobs)))
    threading.Thread(target=_run, args=(record,), name=f"grade-{record['id']}", daemon=True).start()
    return _public(record)


def _run(record):
    with _turn:
        if record["_stop"]:
            record.update(state="cancelled", stage="Stopped", message="Stopped. Nothing was changed.", finished=time.time(), seconds=0.0)
            return
        _run_now(record)


def _run_now(record):
    record["state"] = "running"
    folder = store.JOBS / record["id"]
    try:
        folder.mkdir(parents=True, exist_ok=True)
        work = {"frame-edit": _frame_edit, "regrade": _regrade, "hdr-finish": _hdr_finish,
                "mask-click": _mask_click, "mask-follow": _mask_follow, "depth": _depth}[record["kind"]]
        result = work(record, record["_request"], folder)
        if result is None:
            record.update(state="cancelled", stage="Stopped", message="Stopped. Nothing was changed.")
        else:
            record.update(state="done", stage="Done", progress=1.0, result=result)
    except gpu.Stopped:
        record.update(state="cancelled", stage="Stopped", message="Stopped. Nothing was changed.")
    except (GradeError, media.MediaError, masks.MaskError, mattes.BundleError, gpu.GpuError, ValueError, FileNotFoundError, PermissionError) as error:
        if record["_stop"]:
            record.update(state="cancelled", stage="Stopped", message="Stopped. Nothing was changed.")
        else:
            record.update(state="error", stage="Stopped by a problem", error=str(error))
    except Exception as error:  # a plain sentence for the page, the details for the console
        import traceback
        traceback.print_exc()
        record.update(state="cancelled" if record["_stop"] else "error", stage="Stopped by a problem",
                      error=None if record["_stop"] else f"Something went wrong: {error}")
    finally:
        record["finished"] = time.time()
        record["seconds"] = round(record["finished"] - record["started"], 1)
        record["_job"] = record["_proc"] = None
        if record["state"] == "done":   # keep only the finished file; the working folder (guide clip, frame) goes
            shutil.rmtree(folder, ignore_errors=True)


def _progress(record, ratio, stage):
    record["progress"] = round(max(0.0, min(1.0, float(ratio or 0))), 4)
    record["stage"] = stage


def _stopped(record):
    return record["_stop"]


# ---- WanGP, in-process (refine/runner.py's pattern) ----

def wangp_ready() -> tuple[bool, str]:
    """Can a job be handed to WanGP now? -> (yes, plain reason when not)."""
    if not paths.INSIDE_WANGP:
        return False, NO_WANGP
    if _live["api_session"] is not None:
        return True, ""
    try:
        from ..refine import runner as morpho
        if morpho._live.get("api_session") is not None:
            return True, ""
    except Exception:
        pass
    wgp = sys.modules.get("wgp")
    if getattr(wgp, "_deepy_hybrid", None) is None:
        return False, "WanGP's queue is not ready yet. Wait until WanGP has finished starting."
    return True, ""


def _session():
    """The same session object Morpho uses (so both tools join one queue the same way); our own copy of its code otherwise."""
    try:
        from ..refine import runner as morpho
        return morpho._session()
    except ImportError:
        pass
    except Exception as error:
        if type(error).__name__ == "RefineError":
            raise GradeError(str(error).replace("Render", "the button"))
        raise
    if _live["api_session"] is not None:
        return _live["api_session"]
    wgp = sys.modules.get("wgp")
    hybrid = getattr(wgp, "_deepy_hybrid", None)
    if hybrid is None:
        raise GradeError("WanGP's queue is not ready yet. Wait until WanGP has finished starting, then try again.")
    from shared.api import WanGPSession
    session = WanGPSession(webui_state=hybrid._state, console_output=False, console_isatty=False, webui_append=True)
    session._gradio_webui_context = {"load_queue": hybrid.load_inline_queue}
    _live["api_session"] = session
    return session


def _own_renders():
    try:
        from ..refine.ltx_tiled import own_renders
        return own_renders
    except Exception:
        return {"count": 0}


def _submit(record, settings, label, low, high):
    """One WanGP task. Progress is mapped into low..high of the job. -> the first generated file, or None when stopped."""
    ok, why = wangp_ready()
    if not ok:
        raise GradeError(why)
    if _stopped(record):
        return None

    class Callbacks:
        ratio = 0.0

        def on_status(self, text):
            text = str(text or "").strip()
            if text:
                _progress(record, low + (high - low) * self.ratio, f"{label}: {text}")

        def on_progress(self, update):
            self.ratio = max(0.0, min(1.0, float(getattr(update, "progress", 0) or 0) / 100.0))
            _progress(record, low + (high - low) * self.ratio, f"{label}: {getattr(update, 'status', '') or 'working'}")

    _progress(record, low, f"{label}: waiting for WanGP's queue")
    own_renders = _own_renders()
    own_renders["count"] += 1
    try:
        task = _session().submit_task(settings, callbacks=Callbacks())
        record["_job"] = task
        result = task.result()
    finally:
        record["_job"] = None
        own_renders["count"] -= 1
    if record["_stop"] or result.cancelled:
        return None
    if not (result.success and result.generated_files):
        errors = list(result.errors or [])
        raise GradeError(str(getattr(errors[0], "message", errors[0])) if errors else f"WanGP returned nothing for {label.lower()}.")
    return result.generated_files[0]


# ---- 1. one frame, edited in words ----

def _frame_edit(record, request, folder):
    preset = store.preset("frame_edit")
    _progress(record, 0.02, "Reading the frame")
    frame = media.read_picture(request["image"])
    height, width = frame.shape[:2]
    if frame.shape[1] < 64 or frame.shape[0] < 64:
        raise GradeError("That frame is too small for the AI (at least 64 pixels each way).")
    still = folder / "frame.png"
    media.write_png(frame, still)                     # a clean PNG copy: the page may have sent any picture type
    refs = [str(still).replace("\\", "/")]
    given = request.get("references") or ([request["reference"]] if request.get("reference") else [])
    for n, path in enumerate(given[:3], start=2):
        reference = folder / f"reference{n}.png"
        media.write_png(media.read_picture(path), reference)
        refs.append(str(reference).replace("\\", "/"))
    settings = dict(preset["settings"])
    major = bool(request.get("major"))
    snap = (preset.get("snapback") or {}).get("change" if major else "colour")
    if snap is not None and isinstance(settings.get("custom_settings"), dict):
        settings["custom_settings"] = dict(settings["custom_settings"], ideogram_snapback=str(snap))
    settings.update(prompt=request.get("caption") or store.edit_words(request["words"], reference=len(refs) - 1, major=major), image_refs=refs,
                    resolution=media.nearest_resolution(width, height, preset["resolutions"]))
    if request.get("seed") is not None:
        settings["seed"] = int(request["seed"])
    missing = store.missing_files(preset.get("needs_files"))
    if paths.INSIDE_WANGP and missing:
        raise GradeError("The image model is not on this PC (" + ", ".join(os.path.basename(m) for m in missing) + ").")
    answer = _submit(record, settings, "The AI is repainting the frame", 0.05, 0.92)
    if answer is None:
        return None
    _progress(record, 0.94, "Laying the new picture exactly over your frame")
    aligned, facts = media.align_edit(media.read_picture(answer), frame, preset["align"])
    stem = store.safe_name(os.path.basename(str(request["image"])), "frame")[0][:40]
    target = store.unique(store.RESULTS, f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_edit", ".png")
    media.write_png(aligned, target)
    record["message"] = "Done. The new picture is laid exactly over your frame."
    return {"file": str(target).replace("\\", "/"), "width": width, "height": height, "frames": 1,
            "seconds": None, "align": facts, "raw": str(answer).replace("\\", "/")}


# ---- 3. an HDR clip: the look made in normal colour, saved as HDR again (no AI, no WanGP) ----

def _hdr_finish(record, request, folder):
    rules = store.preset("hdr_finish")
    _progress(record, 0.02, "Reading your HDR clip")
    stem = store.safe_name(os.path.basename(str(request.get("name") or request["source"])), "clip")[0][:60]
    target = store.unique(store.RESULTS, f"{stem}_graded_HDR", ".mp4")
    done = media.hdr_finish(request["source"], request["graded"], request["base"], target, rules, transfer=request.get("transfer") or "pq",
                            keep=record, tell=lambda share: _progress(record, 0.03 + 0.95 * share, "Putting the HDR brightness back, frame by frame"))
    if _stopped(record):
        return None
    record["message"] = "Done. The look is on your clip, in HDR."
    done["file"] = done["file"].replace("\\", "/")
    return done


# ---- 2. one shot, re-rendered from its edited first frame ----

def _regrade(record, request, folder):
    preset = store.preset("regrade")
    source, start, frames = request["source"], int(request["start"]), int(request["frames"])
    _progress(record, 0.01, "Reading the shot")
    info = media.probe(source)
    if start < 0 or start >= info["frames"]:
        raise GradeError(f"The shot starts at frame {start + 1}, but the clip has {info['frames']} frames.")
    frames = min(frames, info["frames"] - start)
    plan = media.frame_plan(frames, preset["frames"])
    record["note"] = plan["note"]
    rules = dict(preset["render"])
    if request.get("height"):  # the person picked a smaller size (480, 720, 1080): fewer pixels, the same shape
        tall = min(int(request["height"]), int(info["height"]))
        wide = tall * info["width"] / float(info["height"])
        rules["max_pixels"] = min(int(rules["max_pixels"]), int(wide * tall * 1.06))
    size = media.render_size(info["width"], info["height"], rules)
    settings = dict(preset["settings"])
    loras = [str(name) for name in settings.get("activated_loras") or []]
    if any(word in name.lower() for name in loras for word in preset["forbidden_lora_words"]):
        raise GradeError("The regrade preset names a detail LoRA. That is not allowed here (it can paste other faces into the shot).")
    missing = store.missing_files(preset.get("needs_files"))
    if paths.INSIDE_WANGP and missing:
        raise GradeError("Ripple is not on this PC (" + ", ".join(os.path.basename(m) for m in missing) + ").")
    if _stopped(record):
        return None
    _progress(record, 0.03, "Building the guide clip: your edited frame, then the shot")
    guide = folder / f"grade_{record['id']}{preset['guide']['name_marker']}.mp4"
    built = media.build_guide(source, start, plan, request["still"], size, guide, preset["guide"], keep=record)
    if _stopped(record):
        return None
    settings.update(resolution=f"{size[0]}x{size[1]}", video_length=plan["render"], video_guide=str(guide).replace("\\", "/"))
    if abs(info["fps"] - float(preset["fps_model"])) > 0.01:
        settings["force_fps"] = preset["force_fps_other"]
    major = preset.get("major") if request.get("major") else None
    if major:  # clothes or objects changed in the first frame: Ripple needs more strength and the words (regrade.json major)
        settings["loras_multipliers"] = str(major.get("loras_multipliers") or settings.get("loras_multipliers"))
    if (preset.get("prompt_add_words") or (major and major.get("add_words"))) and str(request.get("words") or "").strip():
        settings["prompt"] = f"{settings['prompt']} {str(request['words']).strip()}"
    if not paths.INSIDE_WANGP:
        record["guide"] = built["path"].replace("\\", "/")
        raise GradeError(NO_WANGP + " The guide clip was built.")
    answer = _submit(record, settings, "The AI is re-rendering the shot", 0.08, 0.9)
    if answer is None:
        return None
    _progress(record, 0.92, "Putting the frames back in step with the sound")
    stem = store.safe_name(os.path.basename(str(source)), "shot")[0][:40]
    target = store.unique(store.RESULTS, f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_shot{start}", ".mp4")
    hold = preset["post"].get("colour_hold") or {}
    if hold.get("on"):
        _progress(record, 0.92, "Putting the frames back in step with the sound, and holding the colours steady")
    fixed = media.fix_delay(answer, source, start, plan, target, preset["post"], keep=record, still=request["still"], hold_rules=hold)
    record["message"] = "Done. " + (plan["note"] if plan["hold"] or plan["pad"] else "The new shot has the same frames and sound as yours.")
    return {"file": fixed["file"].replace("\\", "/"), "width": fixed["width"], "height": fixed["height"], "frames": fixed["frames"],
            "seconds": fixed["seconds"], "rendered": str(answer).replace("\\", "/"), "render_size": list(size),
            "rendered_frames": fixed["rendered_frames"], "held": fixed["held"], "audio": fixed["audio"], "colour_hold": fixed.get("colour_hold")}


# ---- 4. masks and depth (grade/masks.py does the work; stand-ins in the test sandbox) ----

def _mask_click(record, request, folder):
    return masks.click_job(record, request)


def _mask_follow(record, request, folder):
    return masks.follow_job(record, request)


def _depth(record, request, folder):
    return masks.depth_job(record, request)
