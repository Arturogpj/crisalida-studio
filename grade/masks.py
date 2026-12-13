"""Masks and depth for the grade page: a click on a person or thing (SAM), that selection followed through the shot (MatAnyone),
and how far every pixel is (Depth Anything V2). The answers are bundles (grade/mattes.py) in ~/.crisalida/grade/mattes.

The models run only inside WanGP's process, one at a time, each on its own GPU turn (hub/gpu.py). torch and WanGP are imported
inside the functions that need them. Outside WanGP, with CRISALIDA_GRADE_STANDIN=1, the stand-ins of grade/standin.py answer
instead (tests); otherwise every route refuses with runner.NO_WANGP.

Traps in WanGP's code that this file keeps away from:
  - every model file is checked BEFORE a model is built: BaseSegmenter downloads SAM when it is missing;
  - load_selected_matanyone_model / ensure_selected_matanyone_assets are never called (they can download and write wgp_config.json):
    MatAnyone is built here from mask/config.json and mask/matanyone.safetensors with mmgp.offload.load_model_data;
  - tools.interact_tools is never imported (it switches matplotlib to TkAgg): first_frame_click's logic is copied below;
  - depth uses DepthV2Annotator(...).model.infer_image (the raw answer), never .forward() (it normalises every frame on its own: flicker).
Every number is in grade/presets/masks.json.

Clicks: [{x, y, add}] with x, y as shares of the picture (0..1, from the left and from the top); add false = take away.
Frames and spans: frame numbers from 0; spans are [start, end) with end not included (the page's shots count the same way)."""
from __future__ import annotations

import os
import threading
import time
import uuid
from collections import OrderedDict

from ..hub import paths
from . import mattes, media, standin, store

WAITING = "Waiting for WanGP to finish what it is doing"
SESSION_GONE = "That selection is no longer open. Click the person or thing again."
NO_CLICK = "Click the person or thing first."


class MaskError(Exception):
    """A plain sentence for the person using the page."""


def rules() -> dict:
    return store.preset("masks")


# ---- facts about a clip (frames are counted once per file version) ----

_probes: dict = {}


def clip_info(path) -> dict:
    stat = os.stat(path)
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    if key not in _probes:
        if len(_probes) > 32:
            _probes.clear()
        _probes[key] = media.probe(path)
    return _probes[key]


def check_frames(info, page_frames) -> None:
    if int(page_frames) != int(info["frames"]):
        raise MaskError(f"The studio counts {info['frames']} frames in this clip and the page counts {int(page_frames)}, so a mask would slip.")


def clip_facts(path, info) -> dict:
    return {"name": os.path.basename(str(path)), "frames": int(info["frames"]), "width": int(info["width"]), "height": int(info["height"])}


# ---- selections being clicked (one per part the person is marking) ----

_sessions: "OrderedDict[str, dict]" = OrderedDict()
_sessions_lock = threading.Lock()


def open_session(source, info) -> dict:
    r = rules()
    width, height = mattes.fit(info["width"], info["height"], int(r["mask_long_side"]))
    session = {"id": uuid.uuid4().hex[:12], "source": str(source), "info": info, "width": width, "height": height,
               "frame": None, "clicks": [], "mask": None, "pngs": [], "made": None, "seconds": 0.0}
    with _sessions_lock:
        _sessions[session["id"]] = session
        while len(_sessions) > int(r.get("max_sessions", 8)):
            _drop(_sessions.popitem(last=False)[1])
    return session


def get_session(session_id) -> dict:
    with _sessions_lock:
        session = _sessions.get(str(session_id or ""))
        if session is None:
            raise MaskError(SESSION_GONE)
        _sessions.move_to_end(session["id"])
        return session


def _drop(session) -> None:
    for png in session.get("pngs") or []:
        try:
            os.unlink(png)
        except OSError:
            pass


def close_session(session_id) -> bool:
    with _sessions_lock:
        session = _sessions.pop(str(session_id or ""), None)
    if session is None:
        return False
    _drop(session)
    return True


def clean_clicks(raw, info) -> list:
    """[{x, y, add}] as shares of the picture. Numbers above 1 are taken as pixels of the clip."""
    if not isinstance(raw, list) or not raw:
        raise ValueError(NO_CLICK)
    if len(raw) > 64:
        raise ValueError("That is too many clicks for one selection (at most 64).")
    out = []
    pixels = any(isinstance(c, dict) and isinstance(c.get("x"), (int, float)) and isinstance(c.get("y"), (int, float))
                 and (c["x"] > 1 or c["y"] > 1) for c in raw)
    for c in raw:
        if not isinstance(c, dict) or isinstance(c.get("x"), bool) or isinstance(c.get("y"), bool):
            raise ValueError("A click was not understood.")
        try:
            x, y = float(c["x"]), float(c["y"])
        except (KeyError, TypeError, ValueError):
            raise ValueError("A click was not understood.")
        if pixels:
            x, y = x / info["width"], y / info["height"]
        if not (0 <= x <= 1 and 0 <= y <= 1):
            raise ValueError("A click is outside the picture.")
        out.append({"x": round(x, 5), "y": round(y, 5), "add": c.get("add", True) is not False})
    return out


# ---- what can run here ----

def model_file(name: str):
    """A model file (relative to WanGP's ckpts folder) when it is on this PC, else None. Never downloads."""
    if paths.INSIDE_WANGP:
        try:
            from shared.utils import files_locator as fl
            found = fl.locate_file(name, error_if_none=False)
            if found and os.path.isfile(found):
                return found
        except Exception:
            pass
    if paths.APP_DIR is not None and (paths.APP_DIR / "ckpts" / name).is_file():
        return str(paths.APP_DIR / "ckpts" / name)
    return None


def missing(kind: str) -> list:
    r = rules()
    names = {"click": r["sam"]["files"], "follow": r["matanyone"]["files"], "depth": r["depth"]["files"]}[kind]
    return [name for name in names if model_file(name) is None]


def availability() -> dict:
    """{click, follow, depth, detail} for GET status. Never raises, never touches the graphics card."""
    from . import runner
    if standin.active():
        return {"click": True, "follow": True, "depth": True, "standin": True,
                "detail": "Stand-in masks for tests: no AI model runs, the masks are made from the clicks alone."}
    if not paths.INSIDE_WANGP:
        return {"click": False, "follow": False, "depth": False, "detail": runner.NO_WANGP}
    ok, why = runner.wangp_ready()
    if not ok:
        return {"click": False, "follow": False, "depth": False, "detail": why}
    from ..hub import downloads
    detail = "Ready: click a person or thing, follow it through the shot, or work out distances."
    to_fetch = sum(entry[2] for kind in ("click", "follow", "depth") for entry in downloads.missing(kind))
    if to_fetch:
        detail += f" The first time you use each one, its model is downloaded ({downloads.size_words(to_fetch)} for all of them)."
    depth_size = sum(entry[2] for entry in downloads.missing("depth"))   # the page then waits to be asked before it works out distances
    return {"click": True, "follow": True, "depth": True, "depth_first": downloads.size_words(depth_size) if depth_size else "", "detail": detail}


def fetch(kind: str, record) -> None:
    """The model files of this kind, downloaded the first time it is used (before the graphics card is asked for)."""
    from ..hub import downloads, gpu
    if standin.active():
        return
    try:
        downloads.ensure(kind, tell=lambda share, text: _tell(record, share, text), cancelled=lambda: _stopped(record))
    except downloads.Stopped:
        raise gpu.Stopped()
    except downloads.DownloadError as error:
        raise MaskError(str(error))
    if missing(kind):
        raise MaskError("The model for this is not on this PC (" + ", ".join(os.path.basename(f) for f in missing(kind)) + ").")
    _tell(record, 0.0, WAITING)


def refuse_unless_ready(kind: str) -> None:
    """Raise a plain sentence when this kind of mask cannot be made here."""
    from . import runner
    if standin.active():
        return
    if not paths.INSIDE_WANGP:
        raise MaskError(runner.NO_WANGP)
    ok, why = runner.wangp_ready()
    if not ok:
        raise MaskError(why)


# ---- progress and stop (record = the runner's job record, or None for a click answered at once) ----

def _stopped(record) -> bool:
    return bool(record is not None and record.get("_stop"))


def _tell(record, ratio, stage) -> None:
    if record is not None:
        record["progress"] = round(max(0.0, min(1.0, float(ratio))), 4)
        record["stage"] = stage


class _Stop(Exception):
    pass


# ---- one model in the card at a time ----

_model = {"name": None, "obj": None, "used": 0.0, "image": None}
_model_lock = threading.RLock()
_idle_timer: list = [None]


def free_model() -> None:
    """Our model out of the card (also called by WanGP when it needs the card back: keep_resident's callback)."""
    with _model_lock:
        obj, name = _model["obj"], _model["name"]
        _model.update(name=None, obj=None, image=None)
    if obj is None:
        return
    try:
        import gc

        import torch
        module = getattr(obj, "model", obj)
        try:
            module.to("cpu")
        except Exception:
            pass
        del module, obj
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception as error:
        print(f"[grade] freeing {name}: {error}")


def _hold(name, build):
    """The model called name, built when it is not the one in the card (the other one is freed first)."""
    with _model_lock:
        if _model["name"] != name:
            free_model()
            _model.update(name=name, obj=build(), image=None)
        _model["used"] = time.time()
        return _model["obj"]


def _free_when_idle(seconds) -> None:
    """SAM stays in the card while the person clicks; after `seconds` without a click it goes."""
    def check():
        with _model_lock:
            if _model["name"] == "sam" and time.time() - _model["used"] >= seconds - 1:
                free_model()
    if _idle_timer[0] is not None:
        _idle_timer[0].cancel()
    timer = threading.Timer(float(seconds), check)
    timer.daemon = True
    timer.start()
    _idle_timer[0] = timer


def _gpu(record, need_gb):
    """One GPU turn for a mask job (hub/gpu.py); Stop while waiting ends the job before the model runs."""
    from ..hub import gpu
    r = rules()
    if record is not None:
        _tell(record, record["progress"], WAITING)
    return gpu.turn(r["process_id"], r["process_name"], cancelled=lambda: _stopped(record), resident=free_model, need_gb=float(need_gb))


def _device():
    import torch
    return "cuda" if torch.cuda.is_available() else "cpu"


# ---- 1. click: SAM ----

def _build_sam():
    import torch
    from preprocessing.matanyone.tools.base_segmenter import BaseSegmenter   # NOT tools.interact_tools (TkAgg)
    for name in rules()["sam"]["files"]:
        if model_file(name) is None:   # BaseSegmenter would download it
            raise MaskError(f"The click model is not on this PC ({os.path.basename(name)}).")
    # The real device matters: BaseSegmenter only turns its half-precision wrapper on for "cuda" (the first real run failed with "cpu").
    segmenter = BaseSegmenter(None, rules()["sam"]["model_type"], _device())
    segmenter.model.to("cpu").to(torch.bfloat16).to(_device())   # as WanGP's own mask tab does
    return segmenter


def _sam_mask(rgb, clicks, key, multimask=True):
    """first_frame_click's logic (preprocessing/matanyone/tools/interact_tools.py), without its painting. -> uint8 0/255."""
    import numpy as np
    height, width = rgb.shape[:2]
    if not any(c["add"] for c in clicks):
        return np.zeros((height, width), dtype=np.uint8)
    segmenter = _hold("sam", _build_sam)
    if _model["image"] != key:
        segmenter.reset_image()
        segmenter.set_image(rgb)
        _model["image"] = key
    points = np.array([[c["x"] * width, c["y"] * height] for c in clicks], dtype=np.float32)
    labels = np.array([1 if c["add"] else 0 for c in clicks], dtype=np.int32)
    prompts = {"point_coords": points, "point_labels": labels}
    found, scores, logits = segmenter.predict(prompts, "point", multimask)
    mask, logit = found[np.argmax(scores)], logits[np.argmax(scores), :, :]
    if labels[-1] == 1:
        prompts = {"point_coords": points, "point_labels": labels, "mask_input": logit[None, :, :]}
        found, scores, logits = segmenter.predict(prompts, "both", multimask)
        mask = found[np.argmax(scores)]
    return np.where(np.asarray(mask) > 0, 255, 0).astype(np.uint8)


def _frame(session, index, record=None):
    """One frame of the session's clip at the mask size, BGR uint8."""
    frames = media.read_frames_for_ai(session["source"], index, 1, session["width"], session["height"], info=session["info"], keep=record)
    for picture in frames:
        frames.close()
        return picture
    raise MaskError(f"Frame {index + 1} could not be read from the clip.")


def _publish_click(session, mask) -> dict:
    session["mask"] = mask
    target = store.unique(store.CLICKS, f"{session['id']}-{len(session['pngs']) + 1}", ".png")
    media.write_png(mask, target)
    session["pngs"].append(str(target))
    for old in session["pngs"][:-2]:      # keep the last two (the page may still be loading the one before)
        try:
            os.unlink(old)
        except OSError:
            pass
    session["pngs"] = session["pngs"][-2:]
    return {"done": True, "session": session["id"], "mask": str(target).replace("\\", "/"), "width": session["width"],
            "height": session["height"], "box": mattes.box_of(mask, int(rules().get("box_threshold", 8))),
            "frame": session["frame"], "clicks": session["clicks"]}


def click_now(session, frame, clicks) -> dict:
    """Stand-in click, answered at once."""
    if not standin.active():
        raise MaskError("Internal: the stand-in click runs only in the test sandbox.")
    session.update(frame=int(frame), clicks=clicks)
    _frame(session, int(frame))                      # the frame must exist (and the reading path is exercised)
    mask = standin.click(session["width"], session["height"], clicks, rules()["standin"])
    session["made"] = mattes.made("stand-in", 0)
    return _publish_click(session, mask)


def click_job(record, request) -> dict | None:
    """The runner's mask-click job. The clicks may change while it waits (a newer click coalesces into it): it answers the newest."""
    import cv2

    from . import runner
    session = get_session(request["session"])
    r = rules()["sam"]
    fetch("click", record)
    started = time.time()
    with _gpu(record, r["need_gb"]):
        _tell(record, 0.3, "Finding what you clicked")
        while True:
            with runner._lock:
                version = record.get("_version", 0)
                frame, clicks = int(request["frame"]), list(request["clicks"])
            picture = _frame(session, frame, record)
            rgb = cv2.cvtColor(picture, cv2.COLOR_BGR2RGB)
            with _model_lock:
                mask = _sam_mask(rgb, clicks, (session["source"], frame, session["width"], session["height"]), bool(r.get("multimask", True)))
            with runner._lock:   # no newer click came in meanwhile: close the door (a later click starts a new job)
                if record.get("_version", 0) == version or _stopped(record):
                    record["_taking"] = False
                    break
    if _stopped(record):
        return None
    session.update(frame=frame, clicks=clicks, made=mattes.made("SAM vit_h", time.time() - started))
    _free_when_idle(float(r.get("idle_seconds", 300)))
    return _publish_click(session, mask)


# ---- 2. follow: MatAnyone ----

def _build_matanyone():
    import json

    from mmgp import offload
    from omegaconf import OmegaConf
    from preprocessing.matanyone.matanyone.model.matanyone import MatAnyone
    r = rules()["matanyone"]
    config_path, weights = model_file(r["config"]), model_file(r["weights"])
    if config_path is None or weights is None:
        raise MaskError("The model that follows a selection is not on this PC (" + os.path.basename(r["weights"]) + ").")
    with open(config_path, "r", encoding="utf-8-sig") as reader:
        config = json.load(reader)
    model = MatAnyone(OmegaConf.create(config["cfg"]), single_object=config.get("single_object", True)).eval()
    offload.load_model_data(model, weights, writable_tensors=False, default_dtype=None)
    return model.to(_device())


def _matanyone_piece(model, frames_bgr, start_mask, warmup, record, each):
    """matanyone_wrapper.matanyone, as a stream: frames_bgr = this piece's frames in the order to follow them (the first one is the
    frame start_mask belongs to). each(j, mask_u8) is called for every frame j of the piece."""
    import cv2
    import numpy as np
    import torch
    from preprocessing.matanyone.matanyone.inference.inference_core import InferenceCore
    from torchvision.transforms.functional import to_tensor
    processor = InferenceCore(model, cfg=model.cfg)
    device = next(model.parameters()).device
    start_mask = np.where(np.asarray(start_mask) > 127, 255, 0).astype(np.uint8)
    if not start_mask.any():                                                    # WanGP's own guard: MatAnyone needs one marked pixel
        start_mask[0, 0] = 255
    given = torch.from_numpy(np.ascontiguousarray(start_mask)).to(device)          # 0 / 255, as the wrapper passes it
    with torch.inference_mode(), torch.amp.autocast("cuda", enabled=device.type == "cuda"):
        first = None
        j = 0
        for frame in frames_bgr:
            if _stopped(record):
                raise _Stop()
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            image = to_tensor(rgb).to(device).float()
            if first is None:
                first = image
                processor.step(first, given, objects=[1])                       # encode the given mask
                for _ in range(warmup):                                         # warm-up on the first frame, memory cleared
                    processor.step(first, first_frame_pred=True)
                prob = processor.step(first, first_frame_pred=True)
            else:
                prob = processor.step(image)
            alpha = processor.output_prob_to_mask(prob)
            each(j, (alpha.float().clamp(0, 1) * 255.0 + 0.5).to(torch.uint8).cpu().numpy())
            j += 1


def _pieces(first, last, size, step):
    """Frames first .. last (step +1 or -1, both included) in pieces of at most size frames; each piece after the first starts on the
    frame the one before ended on (its mask is the new piece's start). -> [[frame, ...], ...]"""
    order = list(range(first, last + step, step))
    out, at = [], 0
    while True:
        piece = order[at:at + size]
        out.append(piece)
        if at + size >= len(order):
            break
        at += size - 1
    return out


def follow_job(record, request) -> dict | None:
    """The runner's mask-follow job: the session's mask, from its frame forward to end-1 and back to start. -> result or None (stopped)."""
    import numpy as np
    session = get_session(request["session"])
    if session.get("mask") is None or session.get("frame") is None:
        raise MaskError(NO_CLICK)
    info, r = session["info"], rules()
    start, end, frame = int(request["start"]), int(request["end"]), int(session["frame"])
    if not (0 <= start <= frame < end <= info["frames"]):
        raise MaskError(f"The click is on frame {frame + 1}, which is not inside the shot (frames {start + 1} to {end}).")
    width, height = session["width"], session["height"]
    chunks, boxes = {}, {}
    total, done = end - start, [0]
    threshold = int(r.get("box_threshold", 8))

    def keep(index, mask):
        if index not in chunks:
            done[0] += 1
        chunks[index] = mattes.encode_frame(mask, "u8")
        boxes[index] = mattes.box_of(mask, threshold)
        _tell(record, 0.02 + 0.93 * done[0] / total, f"Following it: frame {done[0]} of {total}")

    started = time.time()
    size = max(2, int(r["piece_frames"]))
    forward, backward = _pieces(frame, end - 1, size, 1), (_pieces(frame, start, size, -1) if frame > start else [])
    if standin.active():
        model_name = "stand-in"
        pace = float(r["standin"].get("seconds_per_frame", 0))
        for piece in forward + backward:
            for index in piece:
                if _stopped(record):
                    return None
                if index == frame and index in chunks:
                    continue
                keep(index, standin.follow_frame(session["mask"], frame, index, r["standin"]))
                if pace:
                    time.sleep(pace)
    else:
        refuse_unless_ready("follow")
        fetch("follow", record)
        model_name = "MatAnyone"
        warmup = int(r["matanyone"].get("warmup", 10))
        last = {}
        try:
            for direction, pieces in ((1, forward), (-1, backward)):
                mask = session["mask"]
                for piece in pieces:
                    if len(piece) < 2 and piece[0] in chunks:
                        continue
                    lo, hi = min(piece), max(piece)
                    reader = media.read_frames_for_ai(session["source"], lo, hi - lo + 1, width, height, info=info, keep=record)
                    if direction == 1:
                        frames = reader
                    else:
                        frames = list(reader)[::-1]                               # a reversed piece is read whole (<= piece_frames)
                    def each(j, alpha, piece=piece):
                        index = piece[j]
                        last["mask"] = alpha
                        if direction == -1 and index == frame:                     # the click frame comes from the forward pass
                            return
                        keep(index, alpha)
                    with _gpu(record, r["matanyone"]["need_gb"]):
                        _tell(record, record["progress"], f"Following it: frame {done[0]} of {total}")
                        with _model_lock:
                            model = _hold("matanyone", _build_matanyone)
                            _matanyone_piece(model, frames, mask, warmup, record, each)
                    mask = last["mask"]
        except _Stop:
            return None
    if _stopped(record):
        return None
    _tell(record, 0.96, "Writing the mask")
    empty = mattes.EMPTY
    header = {"kind": "mask", "width": width, "height": height, "frames": int(info["frames"]), "fps": float(info["fps"]), "format": "u8",
              "clip": clip_facts(session["source"], info), "covers": [[start, end]],
              "boxes": [boxes.get(i) for i in range(info["frames"])], "made": mattes.made(model_name, time.time() - started)}
    if any(i not in chunks for i in range(start, end)):
        raise MaskError("Some frames of the shot could not be read, so the mask is not complete.")
    digest, path = mattes.write_chunks(store.MATTES, header, [chunks.get(i, empty) for i in range(info["frames"])])
    if request.get("merge"):
        base = store.matte_file(request["merge"])
        merged, merged_path = mattes.merge(store.MATTES, base, path)
        if merged != digest:
            try:
                os.unlink(path)                    # the piece on its own was never handed to the page
            except OSError:
                pass
        digest, path = merged, merged_path
    header = mattes.read_header(path)
    record["message"] = "Done. The selection is followed through the shot."
    return {"matte": digest, "kind": "mask", "width": width, "height": height, "frames": header["frames"], "covers": header["covers"],
            "clip": header["clip"], "made": header["made"], "session": session["id"]}


# ---- 3. depth: Depth Anything V2 ----

def _build_depth():
    from preprocessing.depth_anything_v2.depth import DepthV2Annotator
    r = rules()["depth"]
    weights = model_file(r["weights"])
    if weights is None:
        raise MaskError("The depth model is not on this PC (" + os.path.basename(r["weights"]) + ").")
    return DepthV2Annotator({"PRETRAINED_MODEL": weights, "MODEL_VARIANT": r.get("variant", "vitl")}, device=_device())


def _depth_inference():
    """No gradients, full precision (as DepthV2Annotator.forward runs the model)."""
    import contextlib

    import torch
    stack = contextlib.ExitStack()
    stack.enter_context(torch.inference_mode())
    stack.enter_context(torch.autocast("cuda", enabled=False))
    return stack


def finish_depth(raws, r) -> tuple:
    """Raw nearness of one shot (bigger = nearer, as the model answers) -> (farness frames as float16, 0 near .. 1 far, norm).
    Zero-lag smoothing: the average of an EMA run forward and one run backward (factor r["ema"]), so nothing lags behind the picture.
    Then one normalisation for the whole shot: percentiles low_percent .. high_percent of the smoothed nearness (sampled every
    sample_every frames) become 1 .. 0."""
    import numpy as np
    count = len(raws)
    a = float(r.get("ema", 0.5))
    forward, value = [], None
    for raw in raws:
        value = raw.astype(np.float32) if value is None else a * raw + (1 - a) * value
        forward.append(value.astype(np.float16))
    smooth, value = [None] * count, None
    for i in range(count - 1, -1, -1):
        value = raws[i].astype(np.float32) if value is None else a * raws[i] + (1 - a) * value
        smooth[i] = (0.5 * (forward[i].astype(np.float32) + value)).astype(np.float32)
    every = max(1, int(r.get("sample_every", 4)))
    sample = np.concatenate([smooth[i][::2, ::2].ravel() for i in range(0, count, every)])
    low, high = np.percentile(sample, [float(r.get("low_percent", 2)), float(r.get("high_percent", 98))])
    span = max(float(high - low), 1e-6)
    out = [(1.0 - np.clip((s - low) / span, 0.0, 1.0)).astype(np.float16) for s in smooth]
    return out, {"low": round(float(low), 5), "high": round(float(high), 5)}


def depth_job(record, request) -> dict | None:
    """The runner's depth job: every frame of the given shots. -> result or None (stopped)."""
    import cv2
    import numpy as np
    source, info, shots = request["source"], request["info"], request["shots"]
    r = rules()
    d = r["depth"]
    width, height = mattes.fit(info["width"], info["height"], int(r["depth_long_side"]))
    scale = min(1.0, float(d.get("input_size", 518)) / min(info["width"], info["height"]))
    read_w, read_h = mattes.fit(info["width"], info["height"], int(round(max(info["width"], info["height"]) * scale)))
    total, done = sum(e - s for s, e in shots), [0]
    chunks, norms = {}, []
    started = time.time()
    standin_on = standin.active()
    if not standin_on:
        refuse_unless_ready("depth")
        fetch("depth", record)
    size = max(2, int(r["piece_frames"]))
    try:
        for s, e in shots:
            raws = []
            if standin_on:
                pace = float(r["standin"].get("seconds_per_frame", 0))
                still = standin.depth_raw(width, height, r["standin"])
                for _ in range(s, e):
                    if _stopped(record):
                        return None
                    raws.append(still)
                    done[0] += 1
                    _tell(record, 0.02 + 0.9 * done[0] / total, f"Working out distances: frame {done[0]} of {total}")
                    if pace:
                        time.sleep(pace)
            else:
                for lo in range(s, e, size):
                    hi = min(e, lo + size)
                    frames = media.read_frames_for_ai(source, lo, hi - lo, read_w, read_h, info=info, keep=record)
                    with _gpu(record, d["need_gb"]):
                        with _model_lock:
                            annotator = _hold("depth", _build_depth)
                            with _depth_inference():
                                for frame in frames:
                                    if _stopped(record):
                                        raise _Stop()
                                    raw = annotator.model.infer_image(frame, int(d.get("input_size", 518)))   # BGR in, raw nearness out
                                    raws.append(cv2.resize(np.asarray(raw, dtype=np.float32), (width, height), interpolation=cv2.INTER_AREA))
                                    done[0] += 1
                                    _tell(record, 0.02 + 0.9 * done[0] / total, f"Working out distances: frame {done[0]} of {total}")
            if len(raws) != e - s:
                raise MaskError("Some frames of the shot could not be read, so the distances are not complete.")
            far, norm = finish_depth(raws, d)
            norms.append(dict(norm, shot=[s, e]))
            for k, picture in enumerate(far):
                chunks[s + k] = mattes.encode_frame(picture, "f16")
    except _Stop:
        return None
    if _stopped(record):
        return None
    _tell(record, 0.95, "Writing the distances")
    header = {"kind": "depth", "width": width, "height": height, "frames": int(info["frames"]), "fps": float(info["fps"]), "format": "f16",
              "clip": clip_facts(source, info), "covers": mattes.join_covers(shots), "boxes": [None] * int(info["frames"]),
              "made": mattes.made("stand-in" if standin_on else "Depth Anything V2 vitl", time.time() - started), "norm": norms}
    digest, path = mattes.write_chunks(store.MATTES, header, [chunks.get(i, mattes.EMPTY) for i in range(info["frames"])])
    if not standin_on:
        free_model()                          # depth is done for this clip: give the card back
    record["message"] = "Done. The distances in this shot are worked out."
    return {"matte": digest, "kind": "depth", "width": width, "height": height, "frames": int(info["frames"]), "covers": header["covers"],
            "clip": header["clip"], "made": header["made"]}
