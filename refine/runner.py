"""The render, lifted out of the old Gradio screen (tile_prompts_ui.create_tiles_tab: refine_clip and refine), plus a
small job table so the page can start, watch and stop it. One job at a time.

What changed from the closures, and nothing else:
- gr.Error -> RefineError (same sentences), gr.Info -> the job's message, WangpProgress -> the job's stage / progress;
- the Gradio states (source, clip, ticks, how, size) are arguments; the ticks are read from the saved cuts (shots.load_off);
- "whole" is the mode: "upscale" = Upscale and enhance (whole=True, tile_notes), "objects" = Refine objects (whole=False,
  thing_notes), "hdr" = the whole picture with Convert to HDR in 2 Phases (experimental, never tested from this screen).
own_renders / own_job / switch_render_cells are handled exactly as the closures did.

Outside WanGP (the preview) a clearly marked fake runner walks the same stages on a timer and returns the source as the
"result", so the page can be exercised without a GPU. It writes nothing."""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid
from pathlib import Path

from ..hub import paths
from . import store

SIZE_CHOICES = {"fullhd": "Full HD (1920 x 1088)", "2k": "2K (2048 x 1152)"}
MODES = ("upscale", "objects", "hdr")
SPEEDS = ("fast", "full")   # fast: 2 Phases and fewer windows; full: 1 Phase and every window (what Morpho always did before 1.10)
ENGINES = ("ltx", "taomate")   # what makes the whole picture bigger: LTX for calm shots, TaoMate for shots that move (WanGP 24.10 or newer)
HOW = {"one": "One whole video", "apart": "Only the ticked shots, each as its own file"}
RESULTS = store.DATA / "results.json"

_lock = threading.RLock()
_jobs: dict[str, dict] = {}
_live = {"api_session": None}   # WanGP's own session, handed over by refine.session(host, api_session)


class RefineError(Exception):
    """A plain sentence for the person using the page."""


def saved_speed():
    from .ltx_tiled import _load_config
    speed = _load_config().get("speed")
    return speed if speed in SPEEDS else "fast"


def saved_engine():
    from .ltx_tiled import _load_config
    engine = _load_config().get("engine")
    return engine if engine in ENGINES else "ltx"


def store_for(mode):
    return "thing_notes" if mode == "objects" else "tile_notes"


# ---- the job table ----

def _public(record):
    return {key: value for key, value in record.items() if not key.startswith("_")}


def current():
    with _lock:
        for record in reversed(list(_jobs.values())):
            if record["state"] in ("queued", "running"):
                return record
    return None


def job(job_id=None):
    with _lock:
        if job_id is None:
            record = current() or (list(_jobs.values())[-1] if _jobs else None)
        else:
            record = _jobs.get(job_id)
        return _public(record) if record else None


def results():
    try:
        return json.loads(RESULTS.read_text(encoding="utf-8"))
    except Exception:
        return []


def _remember_result(entry):
    kept = [item for item in results() if item.get("file") != entry["file"]]
    kept.insert(0, entry)
    RESULTS.write_text(json.dumps(kept[:40], indent=1), encoding="utf-8")


def stop(job_id=None):
    with _lock:
        record = _jobs.get(job_id) if job_id else current()
        if record is None or record["state"] not in ("queued", "running"):
            return False
        record["_stop"] = True
        record["stage"] = "Stopping"
        active = record.get("_job")
        worker = record.get("_worker")
    if worker is not None and worker.poll() is None:
        try:
            worker.kill()
        except Exception as error:
            print(f"[Morpho] stop worker: {error}")
    if active is not None and not getattr(active, "done", True):
        try:
            active.cancel()
        except Exception as error:
            print(f"[Morpho] stop: {error}")
    return True


def start(source, mode="upscale", size="fullhd", how="one", ve=None, speed=None, engine=None, taomate=None, agree=False, ltx=None):
    """Check the request, then render in a thread. -> the job record (public part)."""
    if mode not in MODES:
        raise RefineError("Pick what to do first: Upscale and enhance, Refine objects or Convert to HDR.")
    if size not in SIZE_CHOICES:
        raise RefineError("Pick a size: Full HD or 2K.")
    speed = speed or saved_speed()
    if speed not in SPEEDS:
        raise RefineError("Pick a speed: Fast or Full.")
    engine = engine or saved_engine()
    if engine not in ENGINES:
        raise RefineError("Pick LTX or TaoMate.")
    if mode != "upscale":   # boxes and HDR are LTX's
        engine = "ltx"
    if how not in HOW:
        raise RefineError("Pick what you get: one whole video, or each shot as its own file.")
    if not source or not os.path.isfile(source):
        raise RefineError("Put your video in step 1 first.")
    fake = not paths.INSIDE_WANGP
    from . import skin
    from .ve import clean_ve, is_hdr, missing_sentence
    ve = clean_ve(ve)
    missing = missing_sentence(ve, mode)
    if missing and not fake:
        raise RefineError(missing)
    if _finish_ticks(ve, mode)["skin"] and is_hdr(source):
        raise RefineError(skin.HDR_WORDS)
    if not fake and paths.old_plugin_enabled("refine", store.server_config):
        raise RefineError("The old LTX Tiled Refine plugin is still switched on in WanGP. Switch it off in WanGP's plugins, restart WanGP, then render here.")
    tao = own = None
    if engine == "taomate":
        tao = _check_taomate(source, ve, taomate, agree)
    else:
        from . import ltx_own
        own = ltx_own.resolved(ltx_own.clean(ltx, base=ltx_own.saved()))
    with _lock:
        if current() is not None:
            raise RefineError("Morpho is already rendering. Wait for it to finish, or press Stop.")
        record = {"id": uuid.uuid4().hex[:10], "state": "queued", "mode": mode, "size": size, "how": how, "speed": speed, "engine": engine, "taomate": tao, "ltx": own, "source": source, "ve": ve,
                  "stage": "Starting", "progress": 0.0, "shot": None, "files": [], "result": None, "error": None, "message": None,
                  "started": time.time(), "finished": None, "fake": fake, "_stop": False, "_job": None, "_worker": None}
        _jobs[record["id"]] = record
        while len(_jobs) > 20:
            _jobs.pop(next(iter(_jobs)))
    threading.Thread(target=_run, args=(record,), name=f"morpho-{record['id']}", daemon=True).start()
    return _public(record)


def _check_taomate(source, ve, change, agree):
    """The settings this render uses, or a plain sentence why it cannot start. Nothing is downloaded without the person's yes."""
    from . import taomate
    from .tile_prompts_ui import clip_stamp
    from .ve import fast_hdr_on, is_hdr
    why = taomate.why_not()
    if why:
        raise RefineError(why)
    skipped = bool(ve.get("fast_finish")) and (ve.get("neural") or ve.get("dlss") or ve.get("skin") or fast_hdr_on(ve, "upscale"))
    settings = taomate.clean(change, base=taomate.saved())
    listed = taomate.models()
    settings = taomate.resolved(settings, listed)
    if skipped:
        return settings
    if is_hdr(source):
        raise RefineError("TaoMate works on normal videos, and this one is HDR. Use LTX for it.")
    need = taomate.to_download(settings, listed)
    if need and not agree:
        raise RefineError(taomate.download_words(need) + " Press Download and start to say yes.")
    if not taomate.load_notes(clip_stamp(source))["photos"] and settings["faces"]:
        print("[Morpho] TaoMate runs without photos: the faces are only sharpened a little, with nothing to copy from")
    return settings


def _run(record):
    record["state"] = "running"
    try:
        out = (_fake_refine if record["fake"] else refine)(record, record["source"], record["mode"], SIZE_CHOICES[record["size"]], HOW[record["how"]])
        if out is None:
            record.update(state="stopped", stage="Stopped", message=record.get("message") or "Stopped.")
        else:
            final, spots, before = out[:3]
            if _finish_ticks(_ve_of(record), record["mode"])["skin"] and not record.get("_faces"):
                record["message"] = (record.get("message") or "Done.") + " Real skin found no face that is big enough, so it changed nothing."
            files = out[3] if len(out) > 3 else [final]
            record.update(state="done", stage="Done", progress=1.0, files=files,
                          result={"file": final, "before": before, "spots": json.loads(spots) if isinstance(spots, str) else spots})
            _remember_result({"id": record["id"], "mode": record["mode"], "size": record["size"], "speed": record["speed"], "engine": record["engine"], "file": final, "files": files, "before": before,
                              "spots": record["result"]["spots"], "source": record["source"], "fake": record["fake"], "ve": record.get("ve"),
                              "created": time.time(), "message": record.get("message")})
    except RefineError as error:
        record.update(state="error", error=str(error), stage="Stopped by a problem")
    except Exception as error:  # a plain sentence for the page, the details for the console
        import traceback
        traceback.print_exc()
        record.update(state="error", error=f"Something went wrong: {error}", stage="Stopped by a problem")
    finally:
        record["finished"] = time.time()
        record["_job"] = None


def _progress(record, ratio, desc, shot=None):
    record["progress"] = max(0.0, min(1.0, float(ratio or 0)))
    record["stage"] = desc
    if shot is not None:
        record["shot"] = shot


def _shots_and_ticks(source):
    from .shots import cuts_for, load_off, shots_of
    cuts, total = cuts_for(source)
    shots = shots_of(cuts, total) if total else []
    off = set(load_off(source)) if len(shots) > 1 else set()
    return shots, total, {number for number, (start, _) in enumerate(shots) if start not in off}


# ---- the real render (the closures of tile_prompts_ui.create_tiles_tab) ----

def _session():
    if _live["api_session"] is not None:
        return _live["api_session"]
    wgp = sys.modules.get("wgp")
    hybrid = getattr(wgp, "_deepy_hybrid", None)
    if hybrid is None:
        raise RefineError("WanGP's queue is not ready yet. Wait until WanGP has finished starting, then press Render again.")
    from shared.api import WanGPSession  # the holy-music pattern: renders join WanGP's own queue
    session = WanGPSession(webui_state=hybrid._state, console_output=False, console_isatty=False, webui_append=True)
    session._gradio_webui_context = {"load_queue": hybrid.load_inline_queue}
    _live["api_session"] = session
    return session


def _wait_for_calliope(record, say):
    """Calliope's renders do not stand in WanGP's own queue (they use WanGP's API line), so WanGP would start ours in the middle of one
    and both would fail. -> False when Stop was pressed while waiting."""
    from shared.api import _GENERATION_LOCK
    while not _GENERATION_LOCK.acquire(timeout=0.5):
        if record["_stop"]:
            return False
        say("waiting for the render that is running now")
    _GENERATION_LOCK.release()
    return not record["_stop"]


def refine_clip(record, clip, size_choice, whole, store_name, prefix="", must=True, hdr=False, shot=None):
    """One shot, start to finish. -> (finished file, its info, its things), or None when stopped.
    must=False: a shot with nothing to do comes back as it is instead of being an error."""
    import cv2
    from .area_refine import (AREAS_DIR, REFINE_LORA, TILE_H, TILE_W, _load_done, _remember_done, _slug,  # noqa: F401
                              area_settings, clip_info, cut_area, paste_back, place_reference)
    from . import ltx_own
    from .ltx_tiled import AREA_MARKER, LOG, own_job, own_renders
    from .tile_prompts_ui import (REFERENCE_WIDTH, clip_stamp, load_notes, render_size, room_key, room_settings,
                                  switch_render_cells, thing_boxes, thing_key, thing_prompt)

    progress = lambda ratio, desc: _progress(record, ratio, desc, shot)
    info = clip_info(clip)
    width, height = render_size(info["w"], info["h"], size_choice)
    notes = load_notes(store_name, clip_stamp(clip))
    things = [] if hdr else notes["things"]  # HDR: the whole picture only (OpenCV would flatten an HDR10 file)
    if not whole and not things:
        if must:
            raise RefineError("Nothing to refine yet: click a face or an object in the picture first.")
        return clip, info, []
    steps = (1 if whole else 0) + len(things)
    os.makedirs(AREAS_DIR, exist_ok=True)
    done = _load_done()

    def run(settings, label, step):
        class Callbacks:
            ratio = 0.0

            def on_status(self, text):
                text = str(text or "").strip()
                if text:
                    progress(self.ratio, f"{prefix}{label} ({step} of {steps}): {text}")

            def on_progress(self, update):
                self.ratio = max(0.0, min(1.0, float(getattr(update, "progress", 0)) / 100.0))
                progress(self.ratio, f"{prefix}{label} ({step} of {steps}): {getattr(update, 'status', '') or 'Refining'}")

        progress(0, f"{prefix}{label} ({step} of {steps}): starting")
        if not _wait_for_calliope(record, lambda text: progress(0, f"{prefix}{label} ({step} of {steps}): {text}")):
            return None
        own_renders["count"] += 1
        try:
            job = _session().submit_task(settings, callbacks=Callbacks())
            record["_job"] = job
            result = job.result()
        finally:
            record["_job"] = None
            own_renders["count"] -= 1
        if record["_stop"] or result.cancelled:
            return None
        if not (result.success and result.generated_files):
            errors = list(result.errors or [])
            raise RefineError(str(getattr(errors[0], "message", errors[0]) if errors else f"WanGP returned no video for {label}."))
        return result.generated_files[0]

    own = None if hdr else record.get("ltx")     # the person's own model and LoRA; LTX's HDR keeps its own recipe
    speed = "full" if hdr else record.get("speed") or "fast"  # LTX's HDR has its own two phases, set below
    key = room_key(clip, size_choice + (" HDR" if hdr else ""), notes, speed) + ltx_own.key_part(own)  # HDR keeps its own finished file
    room = done.get(key, "") if whole else None  # None: the things go back over the clip as it is
    if whole and not os.path.isfile(room):
        switch_render_cells(notes, speed)
        own_job.clear()
        own_job.update(kind="room")
        try:
            settings = ltx_own.dress(room_settings(clip, info["n"], width, height, speed), own)
            if hdr:  # Convert SDR to HDR (IC-LoRA) with 2 Phases: ltx_tiled hands it to hdr_two_phase (experimental)
                settings.update(video_prompt_type="VG&", guidance_phases=2)
            room = run(settings, "The whole picture in HDR" if hdr else "The whole picture", 1)
        finally:
            own_job.clear()
            switch_render_cells(None)
        if room is None:
            return None
        _remember_done(key, room)

    refined = []
    for number, thing in enumerate(things, 2 if whole else 1):
        if record["_stop"]:
            return None
        boxes = thing_boxes(info, thing)
        key = thing_key(clip, thing) + ltx_own.key_part(own)
        piece = _load_done().get(key, "")
        if not os.path.isfile(piece):
            progress(0, f"{prefix}{thing['name']} ({number} of {steps}): cutting it out")
            cut = os.path.join(AREAS_DIR, f"{_slug(thing['name'])}_{key}{AREA_MARKER}.mp4")
            frames = cut_area(clip, boxes, cut)
            reference = None
            if thing["photo"] and os.path.isfile(thing["photo"]):
                canvas, _ = place_reference(thing["photo"], TILE_W / 2, TILE_H / 2, REFERENCE_WIDTH)
                reference = os.path.splitext(cut)[0] + ".png"
                cv2.imencode(".png", canvas)[1].tofile(reference)
            own_job.clear()
            own_job.update(kind="area", reference=reference)
            try:
                recipe = ltx_own.dress(area_settings(cut, thing_prompt(thing), frames), own)
                recipe["denoising_strength"] = thing.get("trust", 1.0)  # WanGP's Control Video Strength: lower = freer from the video
                piece = run(recipe, thing["name"], number)  # same model as the picture pass: no reload
            finally:
                own_job.clear()
            if piece is None:
                return None
            _remember_done(key, piece)
        refined.append((boxes, piece))

    final = room
    if refined:
        stem = os.path.splitext(os.path.basename(clip))[0][:60]
        final = os.path.join(os.path.dirname(room or refined[-1][1]), f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{_slug(stem)}_refined.mp4")
        paste_back(clip, room, refined, final,
                   on_frame=lambda index, total: progress(min(index / max(total, 1), 1.0), f"{prefix}Putting everything together") if index % 8 == 0 else None)
    print(f"{LOG} {prefix}refined {'the whole picture and ' if whole else ''}{len(refined)} thing(s) -> {final}")
    return final, info, things


def taomate_clip(record, clip, size_choice, start=0, prefix="", shot=None, last=True, tiling=""):
    """One shot made bigger by TaoMate, with the person's photos. -> (finished file, its info, no things), or None when stopped."""
    from . import taomate
    from .area_refine import _load_done, _remember_done, clip_info
    from .ltx_tiled import LOG, own_job, own_renders
    from .shots import load_cuts
    from .tile_prompts_ui import clip_stamp
    progress = lambda ratio, desc: _progress(record, ratio, desc, shot)
    info = clip_info(clip)
    notes = taomate.load_notes(clip_stamp(record["source"]))
    photos = taomate.photos_for(notes, start, {0, *(load_cuts(record["source"]) or ([], 0))[0]})
    settings = record["taomate"]
    job = taomate.prepare(clip, info, size_choice, photos, notes["text"], settings)
    plain = taomate.key_of(clip, job["size"], photos, job["words"], settings)
    key = plain + ("_faces" if settings["faces"] else "")
    done = _load_done()
    if os.path.isfile(done.get(key, "")):
        if last:
            taomate.let_go()
        return done[key], info, []
    tiling = tiling or taomate.tiling_for_card()
    job.update(base=done.get(plain) if settings["faces"] else None, tiling=tiling, part=taomate.part_for(info["n"]), last=last, label="The whole picture")
    taomate.patch()

    class Callbacks:
        ratio = 0.0

        def say(self, text):
            progress(self.ratio, f"{prefix}{own_job.get('label') or 'TaoMate'}: {text}")

        def on_status(self, text):
            text = str(text or "").strip()
            if text:
                self.say(text)

        def on_progress(self, update):
            self.ratio = max(0.0, min(1.0, float(getattr(update, "progress", 0)) / 100.0))
            self.say(getattr(update, "status", "") or "Working")

    progress(0, f"{prefix}TaoMate: starting")
    if not _wait_for_calliope(record, lambda text: progress(0, f"{prefix}TaoMate: {text}")):
        return None
    own_job.clear()
    own_job.update(job)
    own_renders["count"] += 1
    file = None
    try:
        running = _session().submit_task(taomate.job_settings(job), callbacks=Callbacks())
        record["_job"] = running
        result = running.result()
        if record["_stop"] or result.cancelled:
            return None
        if not (result.success and result.generated_files):
            errors = list(result.errors or [])
            said = str(getattr(errors[0], "message", errors[0]) if errors else "WanGP returned no video from TaoMate.")
            full = own_job.get("full") or "out of memory" in said.lower()
            if full and tiling != "Off":
                raise RefineError("This shot is too long for your graphics card at this size. Choose a smaller size in step 04, or cut the shot in two with Cut here.")
            if not full:
                raise RefineError(said)
        else:
            file = result.generated_files[0]
            looked = own_job.get("look") or {}
    finally:
        record["_job"] = None
        own_renders["count"] -= 1
        own_job.clear()
        if file is None or last:
            taomate.let_go()   # only when something is still loaded: a finished run has freed it already
    if file is None:   # the shot did not fit on the card: once more, drawn in four overlapping parts of the picture, still never cut in time
        print(f"{LOG} {prefix}TaoMate: not enough graphics memory, trying again in four parts of the picture")
        return taomate_clip(record, clip, size_choice, start, prefix, shot, last, tiling="2x2")
    _remember_done(key, file)
    if settings["faces"] and not looked.get("faces"):
        record["_note"] = " No face was found in it, so only the whole picture was done."
    print(f"{LOG} {prefix}TaoMate made {job['size'][0]}x{job['size'][1]}, {len(photos)} photo(s), {len(looked.get('faces') or [])} face(s) -> {file}")
    return file, info, []


# ---- the finish steps (Neural DLSS, then DLSS upscale, then Fast HDR) ----
# They run OUTSIDE refine_clip, on its output, so the LTX render cache (_areas/done.json, keyed by clip +
# size + notes) is never poisoned by finish settings: changing a Neural slider never forces an LTX re-render.

def _ve_of(record):
    from .ve import clean_ve
    return clean_ve(record.get("ve"))


def _finish_ticks(ve, mode):
    from .ve import fast_hdr_on
    fast = fast_hdr_on(ve, mode)
    skin = bool(ve.get("skin")) and (mode != "hdr" or fast)   # LTX's own HDR draws the whole picture again after this, so the skin would be lost
    return {"neural": bool(ve.get("neural")), "dlss": bool(ve.get("dlss")), "skin": skin, "fast_hdr": fast,
            "any": bool(ve.get("neural") or ve.get("dlss") or skin or fast)}


def _plain_stem(clip):
    """The clip's name without the date stamps earlier steps put in front, so a finished file reads
    2026-12-19-07h49m41s_myshot_dlss_hdr.mp4, not one stamp per step."""
    import re
    stem = os.path.splitext(os.path.basename(clip))[0]
    while True:
        shorter = re.sub(r"^\d{4}-\d{2}-\d{2}-\d{2}h\d{2}m\d{2}s_", "", stem)
        if shorter == stem or not shorter:
            return stem[:60]
        stem = shorter


def _ngx(record, clip, job_name, ve, prefix=""):
    """One shot through our NGX worker: decode to a raw pipe, the worker streams frames, encode back.
    -> the finished file, or None when stopped. Runs only inside the hub GPU turn."""
    import subprocess
    import threading
    from .area_refine import _ffmpeg, clip_info
    from .ve import download_status, dlss_out_size, mask_pictures, motion_file, depth_file, worker_path
    progress = lambda ratio, desc: _progress(record, ratio, desc)
    label = "Neural DLSS" if job_name == "neural" else "Making it bigger with DLSS"
    status = download_status()
    ready = status["neural"] if job_name == "neural" else status["dlss"]
    if not ready or worker_path() is None:
        why = status["why"]["neural" if job_name == "neural" else "dlss"]
        raise RefineError(why or f"{label} needs its one-time download (button in step 04 Quality).")
    info = clip_info(clip)
    width, height, frames = info["w"], info["h"], info["n"]
    out_w, out_h = (width, height) if job_name == "neural" else dlss_out_size(width, height, ve["dlss_mode"])
    args = [str(worker_path()), "--job", job_name, "--w", str(width), "--h", str(height),
            "--out-w", str(out_w), "--out-h", str(out_h), "--ve-dir", status["dir"]]
    temp_files = []
    if job_name == "neural":
        args += ["--style", str(ve["nr_style"]),
                 "--intensity", str(ve["nr_intensity"]), "--passes", str(ve["nr_passes"]),
                 "--tone", str(ve["nr_tone"]), "--structure", str(ve["nr_structure"]), "--skin", str(ve["nr_skin"])]
        mask_path = str(ve.get("nr_mask") or "")
        if mask_path:
            if not os.path.isfile(mask_path):
                raise RefineError("The custom mask picture is not there any more. Choose it again in step 04 Quality.")
            data, mask_w, mask_h = mask_pictures(mask_path, width, height)
            target = store.DATA / "_cache" / f"nr_mask_{os.getpid()}.f32"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            temp_files.append(target)
            args += ["--automask", "0", "--mask", str(target), "--mask-w", str(mask_w), "--mask-h", str(mask_h)]
        else:
            args += ["--automask", "1" if ve["nr_automask"] else "0"]
        motion, _mw, _mh, _mf = motion_file(clip, ve["nr_flow"], tell=lambda text: progress(0, f"{prefix}{label}: {text}"))
        temp_files.append(Path(str(motion)))
        args += ["--motion", str(motion)]
        if ve["nr_depth"]:
            depth, depth_w, depth_h, inverted = depth_file(record, clip, ve["nr_depth_res"],
                                                           tell=lambda text: progress(0, f"{prefix}{label}: {text}"))
            if record["_stop"]:
                return None
            temp_files.append(Path(str(depth)))
            args += ["--depth", str(depth), "--depth-w", str(depth_w), "--depth-h", str(depth_h),
                     "--depth-inverted", str(inverted)]
    else:
        motion, _mw, _mh, _mf = motion_file(clip, "high", tell=lambda text: progress(0, f"{prefix}{label}: {text}"))
        temp_files.append(Path(str(motion)))
        args += ["--motion", str(motion), "--dlss-mode", ve["dlss_mode"], "--dlss-preset", ve["dlss_preset"]]
    from ..hub import gpu
    stem = _plain_stem(clip)
    silent = os.path.join(os.path.dirname(os.path.abspath(clip)),
                          f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_{job_name}.mp4")
    twin = silent + ".silent.mp4"
    frame_in, frame_out = width * height * 3, out_w * out_h * 3

    def pump_in(source, sink):
        try:
            while True:
                chunk = source.read(frame_in)
                if not chunk:
                    break
                sink.write(chunk)
        except (BrokenPipeError, OSError, ValueError):
            pass
        finally:
            try:
                sink.close()
            except Exception:
                pass

    def pump_out(source, sink, counter):
        try:
            while True:
                chunk = b""
                while len(chunk) < frame_out:
                    piece = source.read(frame_out - len(chunk))
                    if not piece:
                        break
                    chunk += piece
                if len(chunk) < frame_out:
                    break
                sink.write(chunk)
                counter[0] += 1
                if frames and counter[0] % 4 == 0:
                    progress(min(counter[0] / max(frames, 1), 1.0), f"{prefix}{label}: frame {counter[0]} of {frames}")
        except (BrokenPipeError, OSError, ValueError):
            pass

    try:
        with gpu.turn("crisalida_refine_ve", "Crisalida Morpho finish steps", cancelled=lambda: bool(record.get("_stop"))):
            if record["_stop"]:
                return None
            progress(0, f"{prefix}{label}: starting")
            decode = subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-i", clip, "-f", "rawvideo",
                                       "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            worker = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            record["_worker"] = worker
            encode = subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                                       "-s", f"{out_w}x{out_h}", "-r", f"{info['fps']:.6f}", "-i", "-",
                                       "-c:v", "libx264", "-crf", "10", "-preset", "medium", "-pix_fmt", "yuv420p", twin],
                                      stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
            counter = [0]
            err_lines = []

            def drain_err():
                try:
                    for chunk in iter(lambda: worker.stderr.read(4096), b""):
                        err_lines.append(chunk)
                except Exception:
                    pass

            t_in = threading.Thread(target=pump_in, args=(decode.stdout, worker.stdin), daemon=True)
            t_out = threading.Thread(target=pump_out, args=(worker.stdout, encode.stdin, counter), daemon=True)
            t_err = threading.Thread(target=drain_err, daemon=True)
            t_in.start(); t_out.start(); t_err.start()
            worker.wait()
            record["_worker"] = None
            t_in.join(timeout=10); t_out.join(timeout=10); t_err.join(timeout=10)
            try:
                encode.stdin.close()
            except Exception:
                pass
            encode.wait(timeout=600)
            decode.kill()
            if record["_stop"]:
                return None
            if worker.returncode != 0 or not os.path.isfile(twin):
                tail = ""
                try:
                    lines = b"".join(err_lines).decode("utf-8", "replace").strip().splitlines()
                    tail = lines[-1] if lines else ""
                except Exception:
                    pass
                tail = tail.replace("Morpho NGX worker: ", "").strip().rstrip(".")
                raise RefineError(f"{label} stopped: {tail or 'the worker reported a problem'}. WanGP is untouched; press Render to try again.")
    except RefineError:
        raise
    except Exception as error:
        from ..hub.gpu import GpuError, Stopped
        if isinstance(error, Stopped):
            return None
        if isinstance(error, GpuError):
            raise RefineError(str(error))
        raise RefineError(f"{label} could not start: {error}")
    finally:
        record["_worker"] = None
        for temp in temp_files:
            try:
                Path(temp).unlink(missing_ok=True)
            except Exception:
                pass
    # the sound comes from the shot file untouched (one output file, as today)
    dub = subprocess.run([_ffmpeg(), "-y", "-loglevel", "error", "-i", twin, "-i", clip, "-map", "0:v", "-map", "1:a?",
                          "-c:v", "copy", "-c:a", "copy", silent], capture_output=True)
    if dub.returncode == 0 and os.path.isfile(silent):
        os.remove(twin)
    else:
        os.replace(twin, silent)
    return silent


def _fast_hdr(record, clip, ve, prefix=""):
    """Fast HDR on one finished file: our Python 3.12 helper (TrueHDR, packed 10-bit) + ffmpeg HDR10 encode.
    -> the HDR file, or None when stopped."""
    import subprocess
    from .ve import download_status, hdr_python, is_hdr
    if is_hdr(clip):
        raise RefineError("This clip is already HDR, so Fast HDR cannot make it HDR again.")
    python = hdr_python()
    if python is None:
        raise RefineError("Fast HDR needs its one-time download (button in step 04 Quality).")
    helper = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hdr_helper.py")
    stem = _plain_stem(clip)
    target = os.path.join(os.path.dirname(os.path.abspath(clip)),
                          f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_hdr.mp4")
    args = [str(python), helper, clip, target, "--contrast", str(ve["hdr_contrast"]), "--saturation", str(ve["hdr_saturation"]),
            "--middle-gray", str(ve["hdr_middle_gray"]), "--peak", str(ve["hdr_peak"])]
    from ..hub import gpu
    try:
        with gpu.turn("crisalida_refine_hdr", "Crisalida Morpho Fast HDR", cancelled=lambda: bool(record.get("_stop"))):
            if record["_stop"]:
                return None
            _progress(record, 0, f"{prefix}Fast HDR: starting")
            from .area_refine import _ffmpeg
            env = dict(os.environ, CRISALIDA_FFMPEG=str(_ffmpeg()), PYTHONIOENCODING="utf-8")
            process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env,
                                       encoding="utf-8", errors="replace",
                                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            record["_worker"] = process
            from .area_refine import clip_info
            try:
                total = int(clip_info(clip).get("n") or 0)
            except Exception:
                total = 0
            said = ""
            for line in process.stdout:
                if record["_stop"]:
                    process.kill()
                    break
                line = line.strip()
                if line.startswith("frame "):
                    number = line.split()[1]
                    count = int(number) if number.isdigit() else 0
                    ratio = min(count / total, 1.0) if total else 0.5
                    _progress(record, ratio, f"{prefix}Fast HDR: frame {count}{f' of {total}' if total else ''}")
                elif line:
                    said = line
            process.wait()
            record["_worker"] = None
            if record["_stop"]:
                return None
            if process.returncode != 0 or not os.path.isfile(target):
                raise RefineError(f"Fast HDR stopped: {said.rstrip('.') or 'the TrueHDR helper reported a problem'}. "
                                  "WanGP is untouched; press Render to try again.")
    except RefineError:
        raise
    except Exception as error:
        from ..hub.gpu import GpuError, Stopped
        if isinstance(error, Stopped):
            return None
        if isinstance(error, GpuError):
            raise RefineError(str(error))
        raise RefineError(f"Fast HDR could not start: {error}")
    finally:
        record["_worker"] = None
    return target


NO_FACE = "Real skin found no face that is big enough in this video, so nothing changed."


def _finish_shot(record, clip, ve, prefix="", start=0):
    """Neural DLSS, then DLSS upscale, then Real skin, on one shot file (steps 2-4). start = where the shot begins in the whole video. -> file or None when stopped."""
    current = clip
    if ve.get("neural"):
        current = _ngx(record, current, "neural", ve, prefix)
        if current is None:
            return None
    if ve.get("dlss"):
        current = _ngx(record, current, "dlss", ve, prefix)
        if current is None:
            return None
    if _finish_ticks(ve, record.get("mode"))["skin"]:
        from . import skin
        current = skin.lay(record, current, ve, prefix, start, record.get("source"))
    return current


def refine(record, source, mode, size_choice, how):
    """-> (result file, spots JSON, the "before" file[, all files]) or None when stopped.

    Order (the plan, section 1): LTX refine (or TaoMate) -> Neural DLSS -> DLSS upscale -> Real skin -> join -> Fast HDR.
    With the LTX HDR engine, Neural DLSS and DLSS upscale run first on the normal-colour clip and
    LTX HDR runs last on that result (the owner's decision: every combination is allowed).
    "Fast finish only" skips the LTX refine: the ticked steps run on the source clip directly."""
    from .area_refine import _slug, clip_info
    from .ltx_tiled import LOG
    from .shots import cut_shots, join_shots
    from .tile_prompts_ui import APART, spots_for_compare
    from .ve import is_hdr

    ve = _ve_of(record)
    ticks = _finish_ticks(ve, mode)
    whole, store_name = mode != "objects", store_for(mode)
    ltx_hdr = mode == "hdr" and ve.get("hdr_engine") == "ltx"
    fast_hdr = ticks["fast_hdr"] and not ltx_hdr
    skip_refine = bool(ve.get("fast_finish")) and not ltx_hdr and (ticks["neural"] or ticks["dlss"] or ticks["skin"] or fast_hdr)
    with_taomate = record.get("engine") == "taomate"
    if not source:
        raise RefineError("Put your video in step 1 first.")
    if fast_hdr and is_hdr(source):
        raise RefineError("This clip is already HDR, so Fast HDR cannot make it HDR again.")
    progress = lambda ratio, desc: _progress(record, ratio, desc)
    shots, total, ticked = _shots_and_ticks(source)
    stem = _slug(os.path.splitext(os.path.basename(source))[0][:60])

    def joining(index, count):
        if index % 8 == 0:
            progress(min(index / max(count, 1), 1.0), "Joining the shots back into one video")

    def stopped():
        record["message"] = "Stopped."
        return None

    # ---- LTX HDR engine: finish steps first (when ticked), then the legacy whole-video LTX HDR ----
    if ltx_hdr:
        clip = source
        if ticks["neural"] or ticks["dlss"]:
            if len(shots) > 1 and ticked:
                files = cut_shots(source, shots)
                pieces, folder, biggest = [], None, None
                for index, ((start, end), shot_file) in enumerate(zip(shots, files)):
                    if index not in ticked:
                        pieces.append((shot_file, end - start))
                        continue
                    finished = _finish_shot(record, shot_file, ve, f"Shot {index + 1} of {len(shots)}: ")
                    if finished is None:
                        record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
                        return None
                    pieces.append((finished, end - start))
                    folder, biggest = folder or os.path.dirname(finished), biggest or finished
                record["shot"] = None
                clip = join_shots(source, pieces, os.path.join(folder, f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_finish.mp4"), joining, size_of=biggest)
            elif len(shots) > 1:
                pass  # no shot ticked: LTX HDR runs on the source as before
            else:
                finished = _finish_shot(record, source, ve)
                if finished is None:
                    return stopped()
                clip = finished
        out = refine_clip(record, clip, size_choice, True, store_name, hdr=True)
        if out is None:
            record["message"] = "Stopped."
            return None
        final, info, things = out
        record["message"] = "Done. Your refined video is saved in WanGP's outputs folder."
        return final, spots_for_compare(info, things), source

    # ---- one shot ----
    if len(shots) <= 1:
        info = clip_info(source)
        things = []
        if skip_refine:
            final = _finish_shot(record, source, ve)
            if final is None:
                return stopped()
        else:
            out = taomate_clip(record, source, size_choice) if with_taomate else refine_clip(record, source, size_choice, whole, store_name, hdr=False)
            if out is None:
                record["message"] = "Stopped."
                return None
            final, info, things = out
            finished = _finish_shot(record, final, ve)
            if finished is None:
                return stopped()
            final = finished
        if final == source and not fast_hdr:
            raise RefineError(NO_FACE)
        if fast_hdr:
            made = _fast_hdr(record, final, ve)
            if made is None:
                return stopped()
            final = made
        record["message"] = "Done. Your refined video is saved in WanGP's outputs folder." + record.get("_note", "")
        return final, spots_for_compare(info, things), source

    if not ticked:
        raise RefineError("No shot is ticked. Tick the shots to do, under the shot pictures.")
    files = cut_shots(source, shots)
    nothing = NO_FACE if skip_refine else "Nothing to refine yet: click a face or an object in at least one ticked shot first."

    def one_shot(index, shot_file):
        """-> (finished file, info, things) or None when stopped. Refine (unless fast-finish), then the finish steps."""
        prefix = f"Shot {index + 1} of {len(shots)}: "
        if skip_refine:
            finished = _finish_shot(record, shot_file, ve, prefix, shots[index][0])
            if finished is None:
                return None
            return finished, clip_info(shot_file), []
        out = (taomate_clip(record, shot_file, size_choice, shots[index][0], prefix, [index + 1, len(shots)], last=index == max(ticked)) if with_taomate
               else refine_clip(record, shot_file, size_choice, whole, store_name, prefix, must=False, shot=[index + 1, len(shots)]))
        if out is None:
            return None
        final, info, things = out
        if final != shot_file or ticks["neural"] or ticks["dlss"] or ticks["skin"]:
            finished = _finish_shot(record, final, ve, prefix, shots[index][0])
            if finished is None:
                return None
            final = finished
        return final, info, things

    if how == APART:  # no join: every ticked shot is saved alone, with its own piece of the sound
        stamp, saved, shown = time.strftime('%Y-%m-%d-%Hh%Mm%Ss'), [], None
        for index, ((start, end), shot_file) in enumerate(zip(shots, files)):
            if index not in ticked:
                continue
            out = one_shot(index, shot_file)
            if out is None:
                record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
                return None
            final, info, things = out
            if final == shot_file:
                continue
            if fast_hdr:
                made = _fast_hdr(record, final, ve, f"Shot {index + 1} of {len(shots)}: ")
                if made is None:
                    record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
                    return None
                final = made
            target = os.path.join(os.path.dirname(final), f"{stamp}_{stem}_shot{index + 1:02d}.mp4")
            saved.append(join_shots(source, [(final, end - start)], target, sound_from=start))
            shown = shown or (saved[-1], spots_for_compare(dict(info, n=end - start), things), shot_file)
        if not saved:
            raise RefineError(nothing)
        print(f"{LOG} saved {len(saved)} shots apart -> {', '.join(os.path.basename(path) for path in saved)}")
        record["message"] = f"Done. {len(saved)} shot file{'s' if len(saved) > 1 else ''} saved in WanGP's outputs folder. The first one is shown."
        return shown + (saved,)

    pieces, spots, changed, folder, biggest = [], [], 0, None, None
    for index, ((start, end), shot_file) in enumerate(zip(shots, files)):
        if index not in ticked:  # left as it is; the join only makes it the size of the others
            pieces.append((shot_file, end - start))
            continue
        out = one_shot(index, shot_file)
        if out is None:
            record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
            return None
        final, info, things = out
        pieces.append((final, end - start))
        if final != shot_file:
            changed, folder, biggest = changed + 1, folder or os.path.dirname(final), biggest or final
        for spot in json.loads(spots_for_compare(dict(info, n=end - start), things)):
            points = [[round((start + share * (end - start - 1)) / max(total - 1, 1), 4), x, y] for share, x, y in spot["points"]]
            spots.append({"name": f"Shot {index + 1}: {spot['name']}", "width": spot["width"], "points": points})
    if not changed:
        raise RefineError(nothing)
    record["shot"] = None
    final = join_shots(source, pieces, os.path.join(folder, f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_refined.mp4"), joining, size_of=biggest)
    print(f"{LOG} joined {len(pieces)} shots ({changed} refined, {len(shots) - len(ticked)} left as they are) -> {final}")
    if fast_hdr:
        made = _fast_hdr(record, final, ve)
        if made is None:
            record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
            return None
        final = made
    record["message"] = "Done. Your whole video is saved in WanGP's outputs folder."
    return final, json.dumps(spots), source


# ---- the preview's fake runner (no WanGP, no GPU, writes nothing) ----

FAKE_STEP_SECONDS = 2.4


def _fake_refine(record, source, mode, size_choice, how):
    """PREVIEW ONLY. Walks the same stages as refine() on a timer; the "result" is the source itself.
    Real skin needs no WanGP, so it is really put on, here too: the result is your own video with the skin."""
    from .area_refine import clip_info
    from .shots import shot_path
    from .tile_prompts_ui import APART, clip_stamp, load_notes, spots_for_compare
    from .ve import is_hdr

    ve = _ve_of(record)
    ticks = _finish_ticks(ve, mode)
    if ticks["skin"]:
        rest = dict(record["ve"], skin=False)
        alone = ve["fast_finish"] and not _finish_ticks(rest, mode)["any"]
        if not alone:   # the other steps are only walked through
            record["ve"] = rest
            try:
                if _fake_refine(record, source, mode, size_choice, how) is None:
                    return None
            finally:
                record["ve"] = ve
            record["ve"] = dict(ve, neural=False, dlss=False, fast_hdr=False, fast_finish=True)
        try:
            out = refine(record, source, "upscale", size_choice, how)
        finally:
            record["ve"] = ve
        if out is not None:
            record["message"] = "Done. The skin is on your video." if alone else "Preview finished: your own video with Real skin. The other steps need WanGP."
        return out
    whole, store_name = mode != "objects", store_for(mode)
    ltx_hdr = mode == "hdr" and ve.get("hdr_engine") == "ltx"
    fast_hdr = ticks["fast_hdr"] and not ltx_hdr
    skip_refine = bool(ve.get("fast_finish")) and not ltx_hdr and (ticks["neural"] or ticks["dlss"] or ticks["skin"] or fast_hdr)
    shots, total, ticked = _shots_and_ticks(source)
    if fast_hdr and is_hdr(source):
        raise RefineError("This clip is already HDR, so Fast HDR cannot make it HDR again.")

    def walk(prefix, label, step, steps, shot=None):
        for tick in range(13):
            if record["_stop"]:
                return False
            _progress(record, tick / 12, f"{prefix}{label} ({step} of {steps}): {'starting' if tick == 0 else 'Refining'} [preview: no GPU]", shot)
            time.sleep(FAKE_STEP_SECONDS / 12)
        return True

    def stage(label, prefix="", shot=None):
        for tick in range(9):
            if record["_stop"]:
                return False
            _progress(record, tick / 8, f"{prefix}{label} [preview: no GPU]", shot)
            time.sleep(0.18)
        return True

    def finish(prefix="", shot=None):
        if ticks["neural"] and not stage("Neural DLSS", prefix, shot):
            return False
        if ticks["dlss"] and not stage("Making it bigger with DLSS", prefix, shot):
            return False
        return True

    def one(clip, prefix="", must=True, shot=None):
        info = clip_info(source)
        notes = load_notes(store_name, clip_stamp(clip)) if os.path.isfile(clip) else {"things": []}
        things = [] if ltx_hdr else notes["things"]
        if skip_refine:
            return (True, info, []) if finish(prefix, shot) else None
        if not whole and not things:
            if must:
                raise RefineError("Nothing to refine yet: click a face or an object in the picture first.")
            return False, info, []
        if ltx_hdr and not finish(prefix, shot):   # LTX engine: finish steps first, LTX HDR last (as in refine())
            return None
        steps = (1 if whole else 0) + len(things)
        if record.get("engine") == "taomate":
            faces = bool((record.get("taomate") or {}).get("faces"))
            if not walk(prefix, "TaoMate, the whole picture", 1, 1 + faces, shot) or (faces and not walk(prefix, "TaoMate, extra detail on the faces", 2, 2, shot)):
                return None
            return (True, info, []) if finish(prefix, shot) else None
        if whole and not walk(prefix, "The whole picture in HDR" if ltx_hdr else "The whole picture", 1, steps, shot):
            return None
        for number, thing in enumerate(things, 2 if whole else 1):
            if not walk(prefix, thing["name"], number, steps, shot):
                return None
        if things:
            for tick in range(7):
                _progress(record, tick / 6, f"{prefix}Putting everything together [preview]", shot)
                time.sleep(0.15)
        if not ltx_hdr and not finish(prefix, shot):
            return None
        return True, info, things

    if len(shots) <= 1 or ltx_hdr:
        out = one(source)
        if out is None:
            record["message"] = "Stopped."
            return None
        if fast_hdr and not stage("Fast HDR"):
            record["message"] = "Stopped."
            return None
        record["message"] = "Preview finished. Nothing was rendered: the result shown is your own video."
        return source, spots_for_compare(out[1], out[2]), source
    if not ticked:
        raise RefineError("No shot is ticked. Tick the shots to do, under the shot pictures.")
    changed, spots = 0, []
    for index, (start, end) in enumerate(shots):
        if index not in ticked:
            continue
        out = one(shot_path(source, start, end), f"Shot {index + 1} of {len(shots)}: ", must=False, shot=[index + 1, len(shots)])
        if out is None:
            record["message"] = "Stopped."
            return None
        did, info, things = out
        changed += bool(did)
        if how == APART and fast_hdr and not stage("Fast HDR", f"Shot {index + 1} of {len(shots)}: ", [index + 1, len(shots)]):
            record["message"] = "Stopped."
            return None
        for spot in json.loads(spots_for_compare(dict(info, n=end - start), things)):
            points = [[round((start + share * (end - start - 1)) / max(total - 1, 1), 4), x, y] for share, x, y in spot["points"]]
            spots.append({"name": f"Shot {index + 1}: {spot['name']}", "width": spot["width"], "points": points})
    if not changed:
        raise RefineError("Nothing to refine yet: click a face or an object in at least one ticked shot first.")
    if how != APART:
        record["shot"] = None
        for tick in range(9):
            _progress(record, tick / 8, "Joining the shots back into one video [preview]")
            time.sleep(0.2)
        if fast_hdr and not stage("Fast HDR"):
            record["message"] = "Stopped."
            return None
    record["message"] = "Preview finished. Nothing was rendered: the result shown is your own video."
    return source, json.dumps(spots), source
