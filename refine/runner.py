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

from ..hub import paths
from . import store

SIZE_CHOICES = {"fullhd": "Full HD (1920 x 1088)", "2k": "2K (2048 x 1152)"}
MODES = ("upscale", "objects", "hdr")
HOW = {"one": "One whole video", "apart": "Only the ticked shots, each as its own file"}
RESULTS = store.DATA / "results.json"

_lock = threading.RLock()
_jobs: dict[str, dict] = {}
_live = {"api_session": None}   # WanGP's own session, handed over by refine.session(host, api_session)


class RefineError(Exception):
    """A plain sentence for the person using the page."""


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
    if active is not None and not getattr(active, "done", True):
        try:
            active.cancel()
        except Exception as error:
            print(f"[Morpho] stop: {error}")
    return True


def start(source, mode="upscale", size="fullhd", how="one"):
    """Check the request, then render in a thread. -> the job record (public part)."""
    if mode not in MODES:
        raise RefineError("Pick what to do first: Upscale and enhance, Refine objects or Convert to HDR.")
    if size not in SIZE_CHOICES:
        raise RefineError("Pick a size: Full HD or 2K.")
    if how not in HOW:
        raise RefineError("Pick what you get: one whole video, or each shot as its own file.")
    if not source or not os.path.isfile(source):
        raise RefineError("Put your video in step 1 first.")
    fake = not paths.INSIDE_WANGP
    if not fake and paths.old_plugin_enabled("refine", store.server_config):
        raise RefineError("The old LTX Tiled Refine plugin is still switched on in WanGP. Switch it off in WanGP's plugins, restart WanGP, then render here.")
    with _lock:
        if current() is not None:
            raise RefineError("Morpho is already rendering. Wait for it to finish, or press Stop.")
        record = {"id": uuid.uuid4().hex[:10], "state": "queued", "mode": mode, "size": size, "how": how, "source": source,
                  "stage": "Starting", "progress": 0.0, "shot": None, "files": [], "result": None, "error": None, "message": None,
                  "started": time.time(), "finished": None, "fake": fake, "_stop": False, "_job": None}
        _jobs[record["id"]] = record
        while len(_jobs) > 20:
            _jobs.pop(next(iter(_jobs)))
    threading.Thread(target=_run, args=(record,), name=f"morpho-{record['id']}", daemon=True).start()
    return _public(record)


def _run(record):
    record["state"] = "running"
    try:
        out = (_fake_refine if record["fake"] else refine)(record, record["source"], record["mode"], SIZE_CHOICES[record["size"]], HOW[record["how"]])
        if out is None:
            record.update(state="stopped", stage="Stopped", message=record.get("message") or "Stopped.")
        else:
            final, spots, before = out[:3]
            files = out[3] if len(out) > 3 else [final]
            record.update(state="done", stage="Done", progress=1.0, files=files,
                          result={"file": final, "before": before, "spots": json.loads(spots) if isinstance(spots, str) else spots})
            _remember_result({"id": record["id"], "mode": record["mode"], "size": record["size"], "file": final, "files": files, "before": before,
                              "spots": record["result"]["spots"], "source": record["source"], "fake": record["fake"],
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


def refine_clip(record, clip, size_choice, whole, store_name, prefix="", must=True, hdr=False, shot=None):
    """One shot, start to finish. -> (finished file, its info, its things), or None when stopped.
    must=False: a shot with nothing to do comes back as it is instead of being an error."""
    import cv2
    from .area_refine import (AREAS_DIR, REFINE_LORA, TILE_H, TILE_W, _load_done, _remember_done, _slug,  # noqa: F401
                              area_settings, clip_info, cut_area, paste_back, place_reference)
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

    key = room_key(clip, size_choice + (" HDR" if hdr else ""), notes)  # HDR keeps its own finished file
    room = done.get(key, "") if whole else None  # None: the things go back over the clip as it is
    if whole and not os.path.isfile(room):
        switch_render_cells(notes)
        own_job.clear()
        own_job.update(kind="room")
        try:
            settings = room_settings(clip, info["n"], width, height)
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
        key = thing_key(clip, thing)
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
                recipe = area_settings(cut, thing_prompt(thing), frames)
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


def refine(record, source, mode, size_choice, how):
    """-> (result file, spots JSON, the "before" file[, all files]) or None when stopped."""
    from .area_refine import _slug
    from .ltx_tiled import LOG
    from .shots import cut_shots, join_shots
    from .tile_prompts_ui import APART, spots_for_compare

    whole, store_name, hdr = mode != "objects", store_for(mode), mode == "hdr"
    if not source:
        raise RefineError("Put your video in step 1 first.")
    progress = lambda ratio, desc: _progress(record, ratio, desc)
    shots, total, ticked = _shots_and_ticks(source)
    stem = _slug(os.path.splitext(os.path.basename(source))[0][:60])

    def joining(index, count):
        if index % 8 == 0:
            progress(min(index / max(count, 1), 1.0), "Joining the shots back into one video")

    if len(shots) <= 1 or hdr:  # the whole video is one shot (HDR always renders the whole video in one go)
        clip = source
        out = refine_clip(record, clip, size_choice, whole, store_name, hdr=hdr)
        if out is None:
            record["message"] = "Stopped."
            return None
        final, info, things = out
        record["message"] = "Done. Your refined video is saved in WanGP's outputs folder."
        return final, spots_for_compare(info, things), clip

    if not ticked:
        raise RefineError("No shot is ticked. Tick the shots to do, under the shot pictures.")
    files = cut_shots(source, shots)
    pieces, spots, changed, folder, biggest = [], [], 0, None, None
    if how == APART:  # no join: every ticked shot is saved alone, with its own piece of the sound
        stamp, saved, shown = time.strftime('%Y-%m-%d-%Hh%Mm%Ss'), [], None
        for index, ((start, end), shot_file) in enumerate(zip(shots, files)):
            if index not in ticked:
                continue
            out = refine_clip(record, shot_file, size_choice, whole, store_name, f"Shot {index + 1} of {len(shots)}: ", must=False,
                              shot=[index + 1, len(shots)])
            if out is None:
                record["message"] = "Stopped. The shots already finished are kept: pressing again goes on from here."
                return None
            final, info, things = out
            if final == shot_file:
                continue
            target = os.path.join(os.path.dirname(final), f"{stamp}_{stem}_shot{index + 1:02d}.mp4")
            saved.append(join_shots(source, [(final, end - start)], target, sound_from=start))
            shown = shown or (saved[-1], spots_for_compare(dict(info, n=end - start), things), shot_file)
        if not saved:
            raise RefineError("Nothing to refine yet: click a face or an object in at least one ticked shot first.")
        print(f"{LOG} saved {len(saved)} shots apart -> {', '.join(os.path.basename(path) for path in saved)}")
        record["message"] = f"Done. {len(saved)} shot file{'s' if len(saved) > 1 else ''} saved in WanGP's outputs folder. The first one is shown."
        return shown + (saved,)
    for index, ((start, end), shot_file) in enumerate(zip(shots, files)):
        if index not in ticked:  # left as it is; the join only makes it the size of the others
            pieces.append((shot_file, end - start))
            continue
        out = refine_clip(record, shot_file, size_choice, whole, store_name, f"Shot {index + 1} of {len(shots)}: ", must=False,
                          shot=[index + 1, len(shots)])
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
        raise RefineError("Nothing to refine yet: click a face or an object in at least one ticked shot first.")
    record["shot"] = None
    final = join_shots(source, pieces, os.path.join(folder, f"{time.strftime('%Y-%m-%d-%Hh%Mm%Ss')}_{stem}_refined.mp4"), joining, size_of=biggest)
    print(f"{LOG} joined {len(pieces)} shots ({changed} refined, {len(shots) - len(ticked)} left as they are) -> {final}")
    record["message"] = "Done. Your whole video is saved in WanGP's outputs folder."
    return final, json.dumps(spots), source


# ---- the preview's fake runner (no WanGP, no GPU, writes nothing) ----

FAKE_STEP_SECONDS = 2.4


def _fake_refine(record, source, mode, size_choice, how):
    """PREVIEW ONLY. Walks the same stages as refine() on a timer; the "result" is the source itself."""
    from .area_refine import clip_info
    from .shots import shot_path
    from .tile_prompts_ui import APART, clip_stamp, load_notes, spots_for_compare

    whole, store_name, hdr = mode != "objects", store_for(mode), mode == "hdr"
    shots, total, ticked = _shots_and_ticks(source)

    def walk(prefix, label, step, steps, shot=None):
        for tick in range(13):
            if record["_stop"]:
                return False
            _progress(record, tick / 12, f"{prefix}{label} ({step} of {steps}): {'starting' if tick == 0 else 'Refining'} [preview: no GPU]", shot)
            time.sleep(FAKE_STEP_SECONDS / 12)
        return True

    def one(clip, prefix="", must=True, shot=None):
        info = clip_info(source)
        notes = load_notes(store_name, clip_stamp(clip)) if os.path.isfile(clip) else {"things": []}
        things = [] if hdr else notes["things"]
        if not whole and not things:
            if must:
                raise RefineError("Nothing to refine yet: click a face or an object in the picture first.")
            return False, info, []
        steps = (1 if whole else 0) + len(things)
        if whole and not walk(prefix, "The whole picture in HDR" if hdr else "The whole picture", 1, steps, shot):
            return None
        for number, thing in enumerate(things, 2 if whole else 1):
            if not walk(prefix, thing["name"], number, steps, shot):
                return None
        if things:
            for tick in range(7):
                _progress(record, tick / 6, f"{prefix}Putting everything together [preview]", shot)
                time.sleep(0.15)
        return True, info, things

    if len(shots) <= 1 or hdr:
        out = one(source)
        if out is None:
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
    record["message"] = "Preview finished. Nothing was rendered: the result shown is your own video."
    return source, json.dumps(spots), source
