"""Refine a whole video and the things in it, from one screen.

The whole picture is refined in one pass. On top of it, every thing the user points at (a face, a telephone, a sign)
is cut out in its own box, enlarged to one full window, refined with its own words and photo, and laid back over the
picture with a soft edge. A box can stay still or follow its thing: clicks on different frames are joined by a
straight glide. Because a box holds one thing, its photo cannot land on anything else.

Squares (the windows of the whole-picture pass) are hidden unless asked for; a square takes words only.
A video with cuts in it is split into its shots first (shots.py): the cuts are found, the user corrects them, every
shot has its own things and squares, and the finished shots are joined back into one video.
Everything is kept in config.json (tile_notes). A second press only renders what changed.

Morpho: this file keeps the old screen's plain functions. The Gradio screen (create_tiles_tab) is gone: its
render closures refine / refine_clip now live in runner.py, and the page draws the boxes itself."""
import hashlib
import json
import os
import shutil
import time

import cv2
import numpy as np

from .area_refine import (AREAS_DIR, PREVIEW_W, REFINE_LORA, TILE_H, TILE_W, _file_stamp, _load_done, _remember_done, _slug,
                          area_box, area_settings, clip_info, cut_area, paste_back, place_reference, read_frame)
from .ltx_tiled import AREA_MARKER, CONFIG_PATH, LOG, _load_config, own_job, own_renders
from .shots import MIN_SHOT, cut_shots, cuts_for, join_shots, load_off, save_cuts, shots_of
from .tile_cells import CELLS_DIR, frame_layout

GENERAL = "sharp photographic detail, crisp natural texture, fine surface detail, clean edges, natural film grain, high resolution footage"
DETAIL = " Sharp photographic detail, natural texture, fine surface detail, natural film grain."
TILES_MODE = "quality"  # squares overlap by half: the cleanest joins
FAST_TILES = "balanced"  # fast: half the windows or less, still 128 px of overlap (no seams seen in the tests)
PHOTO_DIR = os.path.join(CELLS_DIR, "things")
REFERENCE_WIDTH = 380  # widest a photo is laid inside a box's window (it is never enlarged)
GOLD, WHITE, DARK = (40, 190, 255), (255, 255, 255), (20, 20, 20)  # BGR
SIZES = {"Full HD (1920 x 1088)": (1920, 1088), "2K (2048 x 1152)": (2048, 1152)}
DEFAULT_SIZE = "Full HD (1920 x 1088)"
ONE_VIDEO = "One whole video"
APART = "Only the ticked shots, each as its own file"

def render_size(clip_w, clip_h, choice=DEFAULT_SIZE):
    """The video's own shape at the chosen size: the same number of pixels as that size, sides rounded to 64 (LTX needs it).
    16:9 gives exactly 1920x1088 / 2048x1152; a wider, squarer or upright video keeps its shape instead of being cropped."""
    long_side, short_side = SIZES.get(choice, SIZES[DEFAULT_SIZE])
    aspect = max(min(clip_w / max(clip_h, 1), 4.0), 0.25)
    height = (long_side * short_side / aspect) ** 0.5
    return max(int(round(height * aspect / 64)) * 64, 576), max(int(round(height / 64)) * 64, 576)


def made_size(clip_w, clip_h, choice=DEFAULT_SIZE):
    """The size the finished video really has. WanGP lays the clip into the size we ask for by its own rule (its "fit_canvas" setting)
    and rounds each side to 64 again, in 1 Phase and in 2: a 1536x640 clip asked at 2368x960 comes out at 2304x960.
    Only for showing: renders still ask for render_size, and the squares' grid still comes from it, so nothing saved changes."""
    from . import store
    width, height = render_size(clip_w, clip_h, choice)
    fit = store.server_config.get("fit_canvas", 0)
    if fit is None or fit == 2:   # cropped to the size we ask for
        return width, height
    if fit == 1:
        scale = max(min(height / clip_h, width / clip_w), min(width / clip_h, height / clip_w))
    else:
        scale = (height * width / (clip_h * clip_w)) ** 0.5
    return round(clip_w * scale / 64) * 64, round(clip_h * scale / 64) * 64


def grid_of(clip_w, clip_h):
    layout = frame_layout(*render_size(clip_w, clip_h), TILES_MODE)
    return layout["cols"], layout["rows"]


def clip_stamp(path):
    return f"{os.path.basename(path)}|{os.path.getsize(path)}" if path and os.path.isfile(path) else ""


# ---- what the user set up (config.json: tile_notes) ----

def _by_clip(saved):
    """Every video's (every shot's) own set-up, oldest first. Older versions kept a single one."""
    if not isinstance(saved, dict):
        return {}
    if isinstance(saved.get("by_clip"), dict):
        return dict(saved["by_clip"])
    return {str(saved["clip"]): saved} if saved.get("clip") else {}


def load_notes(store="tile_notes", stamp=None):
    """What was set up for one video (stamp; None = the one used last):
    {"clip", "cols", "rows", "squares": {(col, row): text}, "things": [{"id", "name", "text", "photo", "size", "moves", "keys": {frame: (cx, cy)}}]}"""
    saved = _load_config().get(store)
    kept = _by_clip(saved)
    if stamp is None:
        stamp = (saved.get("last") if isinstance(saved, dict) else None) or (next(reversed(kept)) if kept else "")
    saved = kept.get(stamp)
    saved = dict(saved, clip=stamp) if isinstance(saved, dict) else {"clip": stamp}
    squares = {}
    for key, square in (saved.get("squares") or {}).items():
        try:
            col, row = (int(part) for part in str(key).split(","))
        except ValueError:
            continue
        text = str((square.get("text") if isinstance(square, dict) else square) or "")
        if text.strip():
            squares[(col, row)] = text
    things = []
    for thing in saved.get("things") or []:
        try:
            keys = {int(frame): (float(spot[0]), float(spot[1])) for frame, spot in (thing.get("keys") or {}).items()}
        except (TypeError, ValueError, IndexError):
            continue
        if keys:
            things.append({"id": str(thing.get("id") or len(things) + 1), "name": str(thing.get("name") or "Thing"), "text": str(thing.get("text") or ""),
                           "photo": str(thing.get("photo") or ""), "size": float(thing.get("size") or 0.2), "moves": bool(thing.get("moves")), "keys": keys,
                           "trust": min(max(float(thing.get("trust") or 1.0), 0.4), 1.0)})
    return {"clip": str(saved.get("clip") or ""), "cols": max(int(saved.get("cols") or 3), 1), "rows": max(int(saved.get("rows") or 3), 1),
            "squares": squares, "things": things}


def _write(change):
    config = _load_config()
    change(config)
    with open(CONFIG_PATH, "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=4)


def save_notes(notes, store="tile_notes"):
    packed = {"clip": notes["clip"], "cols": notes["cols"], "rows": notes["rows"],
              "squares": {f"{col},{row}": {"text": text} for (col, row), text in sorted(notes["squares"].items())},
              "things": [dict(thing, keys={str(frame): list(spot) for frame, spot in sorted(thing["keys"].items())}) for thing in notes["things"]]}

    def change(config):
        kept = _by_clip(config.get(store))
        kept.pop(notes["clip"], None)
        kept[notes["clip"]] = packed
        config[store] = {"last": notes["clip"], "by_clip": dict(list(kept.items())[-80:])}
    _write(change)


def known_things(stores=("tile_notes", "thing_notes")):
    """Every described thing from any video set up before, newest first, one per name: to use again without retyping."""
    config, found = _load_config(), {}
    for store in stores:
        for saved in reversed(list(_by_clip(config.get(store)).values())):
            for thing in reversed(saved.get("things") or []):
                name, text, photo = str(thing.get("name") or "").strip(), str(thing.get("text") or ""), str(thing.get("photo") or "")
                photo = photo if photo and os.path.isfile(photo) else ""
                if name and (text.strip() or photo) and name.lower() not in found:
                    found[name.lower()] = {"name": name, "text": text, "photo": photo}
    return sorted(found.values(), key=lambda thing: thing["name"].lower())


def tiles_for(notes, speed="fast"):
    """The windows of the whole-picture pass. Fast uses fewer, except when squares have words: then every square keeps its own window."""
    return TILES_MODE if speed == "full" or notes["squares"] else FAST_TILES


def cells_for_render(notes, speed="fast"):
    """The squares' words as the whole-picture render reads them (tile_cells)."""
    cells = {f"{col},{row}": {"prompt": text.strip().rstrip(".") + "." + DETAIL, "image": ""} for (col, row), text in sorted(notes["squares"].items())}
    return {"on": True, "mode": tiles_for(notes, speed), "cols": notes["cols"], "rows": notes["rows"], "cells": cells}


def switch_render_cells(notes, speed="fast"):
    """notes -> the whole-picture render uses the squares' words; None -> switched off again."""
    def change(config):
        if notes is None:
            if isinstance(config.get("tile_cells"), dict):
                config["tile_cells"]["on"] = False
        else:
            config["tile_cells"] = cells_for_render(notes, speed)
    _write(change)


def find_thing(notes, thing_id):
    return next((thing for thing in notes["things"] if thing["id"] == thing_id), None)


# ---- boxes ----

def thing_centre(thing, frame):
    """Where the thing is on a frame: its clicks, joined by straight glides (held before the first and after the last)."""
    frames = sorted(thing["keys"])
    if not thing["moves"] or len(frames) == 1 or frame <= frames[0]:
        return thing["keys"][frames[0]]
    if frame >= frames[-1]:
        return thing["keys"][frames[-1]]
    later = next(index for index, key in enumerate(frames) if key >= frame)
    a, b = frames[later - 1], frames[later]
    share = (frame - a) / (b - a)
    (ax, ay), (bx, by) = thing["keys"][a], thing["keys"][b]
    return ax + (bx - ax) * share, ay + (by - ay) * share


def thing_boxes(info, thing):
    """One box for a still thing, one per frame for one that moves."""
    if not thing["moves"] or len(thing["keys"]) == 1:
        return area_box(info["w"], info["h"], *thing_centre(thing, 0), thing["size"])
    return [area_box(info["w"], info["h"], *thing_centre(thing, frame), thing["size"]) for frame in range(info["n"])]


def thing_prompt(thing):
    text = thing["text"].strip()
    return (text.rstrip(".") + "." + DETAIL) if text else GENERAL


# ---- the picture ----

def _text(image, text, x, y, scale, color, thick=2):
    cv2.putText(image, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, scale, DARK, thick + 3, cv2.LINE_AA)
    cv2.putText(image, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, scale, color, thick, cv2.LINE_AA)


def draw_picture(frame, info, notes, frame_no, thing_id, picked, squares_on):
    """The frame with every thing's box (white = the one being edited) and, when asked for, the squares."""
    if frame is None:
        image = np.full((720, 1280, 3), 55, np.uint8)
        _text(image, "Put your video in step 1", 330, 370, 1.4, WHITE)
        return cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    height = int(round(frame.shape[0] * PREVIEW_W / frame.shape[1]))
    image = cv2.resize(frame, (PREVIEW_W, height), interpolation=cv2.INTER_AREA)
    scale = PREVIEW_W / frame.shape[1]
    if squares_on:
        cols, rows = notes["cols"], notes["rows"]
        xs = [round(col * PREVIEW_W / cols) for col in range(cols + 1)]
        ys = [round(row * height / rows) for row in range(rows + 1)]
        for x in xs[1:-1]:
            cv2.line(image, (x, 0), (x, height), DARK, 3)
            cv2.line(image, (x, 0), (x, height), WHITE, 1)
        for y in ys[1:-1]:
            cv2.line(image, (0, y), (PREVIEW_W, y), DARK, 3)
            cv2.line(image, (0, y), (PREVIEW_W, y), WHITE, 1)
        for row in range(rows):
            for col in range(cols):
                x0, x1, y0, y1 = xs[col], xs[col + 1], ys[row], ys[row + 1]
                words = notes["squares"].get((col, row), "").strip()
                if words:
                    image[y0 + 44:y0 + 70, x0 + 6:x1 - 6] = image[y0 + 44:y0 + 70, x0 + 6:x1 - 6] // 4
                    cv2.putText(image, words[:max((x1 - x0 - 20) // 10, 4)], (x0 + 10, y0 + 62), cv2.FONT_HERSHEY_SIMPLEX, 0.55, GOLD, 1, cv2.LINE_AA)
                _text(image, str(row * cols + col + 1), x0 + 12, y0 + 34, 1.0, GOLD if words else WHITE)
        if picked and picked[0] < cols and picked[1] < rows:
            col, row = picked
            cv2.rectangle(image, (xs[col] + 2, ys[row] + 2), (xs[col + 1] - 2, ys[row + 1] - 2), DARK, 8)
            cv2.rectangle(image, (xs[col] + 2, ys[row] + 2), (xs[col + 1] - 2, ys[row + 1] - 2), WHITE, 4)
    for thing in sorted(notes["things"], key=lambda item: item["id"] == thing_id):
        x0, y0, box_w, box_h = area_box(info["w"], info["h"], *thing_centre(thing, frame_no), thing["size"])
        a, b = (int(x0 * scale), int(y0 * scale)), (int((x0 + box_w) * scale), int((y0 + box_h) * scale))
        chosen = thing["id"] == thing_id and not squares_on
        cv2.rectangle(image, a, b, DARK, 7 if chosen else 5)
        cv2.rectangle(image, a, b, WHITE if chosen else GOLD, 3 if chosen else 2)
        _text(image, thing["name"][:24], a[0] + 6, max(a[1] - 8, 22), 0.7, WHITE if chosen else GOLD)
        if thing["moves"] and frame_no in thing["keys"]:
            cv2.circle(image, ((a[0] + b[0]) // 2, (a[1] + b[1]) // 2), 7, WHITE if chosen else GOLD, -1)
    return cv2.cvtColor(image, cv2.COLOR_BGR2RGB)


def keep_photo(path, thing_id):
    """Copy a thing's photo next to the plugin: Gradio's upload folder is temporary."""
    os.makedirs(PHOTO_DIR, exist_ok=True)
    if os.path.dirname(os.path.abspath(path)) == os.path.abspath(PHOTO_DIR):
        return path.replace("\\", "/")
    with open(path, "rb") as handle:  # named after what is in it: two shots' "thing 1" never share a file
        name = hashlib.sha1(handle.read()).hexdigest()[:14]
    target = os.path.join(PHOTO_DIR, f"photo_{name}{os.path.splitext(path)[1].lower() or '.png'}")
    if not os.path.isfile(target):
        shutil.copyfile(path, target)
    return target.replace("\\", "/")


# ---- renders ----

def room_settings(clip_path, frames, width, height, speed="fast"):
    """The whole picture: Refine Details on the Distilled model, fused windows, keeping the clip's sound.
    fast = 2 Phases (8 steps on a half-size draft, then the last 3 at full size); full = 1 Phase (all 8 steps at full size)."""
    return {
        "model_type": "ltx2_25_22B_distilled", "prompt": GENERAL, "negative_prompt": "", "image_mode": 0, "resolution": f"{width}x{height}",
        "video_length": (max(int(frames), 1) + 6) // 8 * 8 + 1, "seed": 78355457, "force_fps": "", "num_inference_steps": 8, "custom_sigmas": "",
        "guidance_phases": 1 if speed == "full" else 2, "audio_scale": 1, "repeat_generation": 1, "multi_prompts_gen_type": "FG", "multi_images_gen_type": 0,
        "activated_loras": [REFINE_LORA], "loras_multipliers": "1", "image_prompt_type": "", "input_video_strength": 1,
        "video_prompt_type": "|VG", "video_guide": clip_path, "keep_frames_video_guide": "", "denoising_strength": 1, "masking_strength": 0,
        "video_guide_outpainting": "#", "video_guide_outpainting_ratio": "", "replace_voice_method": "", "audio_prompt_type": "",
        "sliding_window_size": 481, "sliding_window_overlap": 17, "sliding_window_discard_last_frames": 0,
        "sliding_window_trim_first_frames": 0, "temporal_upsampling": "", "spatial_upsampling": "", "postprocess_audio": "control", "NAG_scale": 1,
        "config": "NAD Diffusion Decoder", "video_quality": "libx264_8",
    }


def _key(*parts):
    return hashlib.sha1(json.dumps(parts, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:12]


def room_key(clip, size_choice, notes, speed="full"):
    """full keeps the key it always had, so pictures finished before the fast way existed are still found."""
    size_choice += "" if speed == "full" else " fast"
    return "room_" + _key(os.path.basename(clip), _file_stamp(clip), size_choice, sorted((list(key), text.strip()) for key, text in notes["squares"].items()))


def thing_key(clip, thing):
    return "thing_" + _key(os.path.basename(clip), _file_stamp(clip), thing["size"], thing["moves"], sorted(thing["keys"].items()),
                           thing["text"].strip(), thing["photo"] and _file_stamp(thing["photo"]), thing.get("trust", 1.0))


def spots_for_compare(info, things):
    """Where each thing is over time, as shares of the picture, for the compare view's jump buttons."""
    spots = []
    for thing in things:
        frames = sorted(set(range(0, info["n"], max(info["n"] // 12, 1))) | {info["n"] - 1})
        _, _, box_w, _ = area_box(info["w"], info["h"], *thing_centre(thing, 0), thing["size"])
        points = []
        for frame in frames:
            x0, y0, w, h = area_box(info["w"], info["h"], *thing_centre(thing, frame), thing["size"])
            points.append([round(frame / max(info["n"] - 1, 1), 4), round((x0 + w / 2) / info["w"], 4), round((y0 + h / 2) / info["h"], 4)])
        spots.append({"name": thing["name"], "width": round(box_w / info["w"], 4), "points": points})
    return json.dumps(spots)


def strip_pictures(source, shots, fps, chosen):
    """One small picture per shot (its middle frame), the chosen one framed in white."""
    pictures = []
    for index, (start, end) in enumerate(shots):
        try:
            frame = read_frame(source, (start + end) // 2)
        except Exception:
            frame = np.full((180, 320, 3), 55, np.uint8)
        thumb = cv2.resize(frame, (320, max(int(round(frame.shape[0] * 320 / frame.shape[1])), 2)), interpolation=cv2.INTER_AREA)
        if index == chosen:
            cv2.rectangle(thumb, (0, 0), (thumb.shape[1] - 1, thumb.shape[0] - 1), DARK, 16)
            cv2.rectangle(thumb, (0, 0), (thumb.shape[1] - 1, thumb.shape[0] - 1), WHITE, 9)
        _text(thumb, str(index + 1), 14, 44, 1.2, WHITE if index == chosen else GOLD, 3)
        pictures.append((cv2.cvtColor(thumb, cv2.COLOR_BGR2RGB), f"Shot {index + 1} · {(end - start) / fps:.1f} s"))
    return pictures
