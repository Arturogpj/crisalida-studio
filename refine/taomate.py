"""TaoMate-RefVSR in Morpho: the whole moving video made bigger, with real detail copied from the person's photos.

WanGP has TaoMate as an "upsampler" since 24.10 (models/minimax_h3/refvsr_bridge.py). Morpho sends it a normal WanGP
postprocessing job, so the queue, the sound and the saved file are WanGP's own. While such a job of ours runs
(own_job["kind"] == "taomate"), four of TaoMate's functions are wrapped, once, and stay WanGP's own for everybody else:

    download / load_upsampler / supports_loaded_model   use the H3 model the person picked (fine-tunes too), not only the stock one
    upscale                                             - the clip is brightened first when it is dark (TaoMate draws little in the dark)
                                                          and darkened back after,
                                                        - the picked LoRA stays on (WanGP switches every other LoRA off),
                                                        - the colours and the light of the original come back, frame by frame,
                                                        - "Extra detail on faces": each face is followed, drawn big, and laid back.

Notes (photos and words) are kept per video in ~/.crisalida/refine/taomate.json; the settings are in config.json ("taomate").
Importing this file needs no WanGP, torch, cv2 or numpy."""
from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import sys
import threading
from pathlib import Path

from ..hub import paths
from . import own_files, store

METHOD = "taomaterefvsr"
LORA_KEY = "minimax_h3_refvsr_lora"                 # WanGP puts it on every model TaoMate fits
STOCK = "minimax_h3_ref2va_pruned"                  # what WanGP itself would use
STOCK_TEXT = "gguf_q4_k_m"
BASES = ("minimax_h3_ref2va_pruned", "minimax_h3_ref2va")
TEXT_ORDER = ("int8", "nvfp4_awq", "gguf_q4_k_m", "bf16", "distilled_4b", "gguf_q2_k")
SLIDER = "MMH3-RealismSlider-V1.safetensors"        # used at 2 when it is on that PC: the best skin in our tests
ADAPTER = "taomate_refvsr_1550_adapter_bf16.safetensors"
RESIZER = "minimax_h3/taomate_refvsr_1550_upsampler_bf16.safetensors"
FACE_MB = {"face_yolov8m.pt": 52, "person_yolov8m-seg.safetensors": 55, "arcface_w600k_r50_bf16.safetensors": 87}   # the others are under 10 MB
SIZE_TAOMATE, SIZE_STOCK = 1.9, 39.0                # GB, rounded: the two TaoMate files; the stock model with its text reader and decoders
SIZE_OWN = 20.0                                     # GB: what the big file of an own H3 model takes at least, when its text reader is here already
MAX_PHOTOS, MAX_FACES = 6, 3
LONGEST, MEET = 362, 22                             # one shot is one piece; only a shot longer than this (15 seconds) needs two, and those share 22 frames
STEPS, SEED, RECIPE = 2, 0, 6                       # RECIPE goes up when the same settings would give another picture
DEFAULTS = {"model": "", "lora": None, "lora_strength": 2.0, "repaint": 0.65, "faces": False}
NOTES = store.DATA / "taomate.json"
OLD_WANGP = "TaoMate needs WanGP 24.10 or newer. Update WanGP, restart it, and it shows up here."

DETAIL = ("Crisp, finely detailed photographic footage. Where people are seen: real skin with clearly visible pores, fine lines, small moles and "
          "uneven natural colour, separate hairs, no makeup look, no smoothing, no plastic or waxy skin. Everywhere else: the real grain, weave, "
          "stitching, print and edges of every material. Restore the fine detail of everything the pictures show. "
          "Preserve the subject, motion, framing, lighting, colours and timing of the original video.")
FACE = ("Photographic skin seen up close: visible pores on the nose and cheeks, fine lines around the eyes and mouth, small moles and tiny "
        "irregularities, faint peach fuzz, uneven natural colour, no makeup look and no smoothing. Restore this skin texture, the eyelashes, "
        "the eyebrow hairs and the strands of hair. Preserve the identity, expression, motion, framing, lighting, colours and timing of the "
        "original video.")
BRIGHT = " The scene is bright and softly lit."

_lock = threading.RLock()


# ---- is it there, and with what ----

def why_not() -> str:
    """'' when TaoMate can be used here, or the plain sentence why it cannot. The preview simulates it."""
    if not paths.INSIDE_WANGP:
        return ""
    if paths.APP_DIR is None or not (Path(paths.APP_DIR) / "models" / "minimax_h3" / "refvsr_bridge.py").is_file():
        return OLD_WANGP
    return ""


_wgp = own_files.wgp


def _located(name) -> str:
    try:
        from shared.utils import files_locator as fl
        return fl.locate_file(name, error_if_none=False) or ""
    except Exception:
        return ""


def _text_file_here(wgp, definition, urls) -> bool:
    folder = definition.get("text_encoder_folder")
    for url in urls or ():
        name = os.path.basename(str(url))
        if _located(f"{folder}/{name}" if folder else name) or _located(name):
            return True
    return False


def text_choice(wgp, model):
    """Which of the model's text readers to load: None = the model's own choice when its file is here, else one that is here."""
    definition = wgp.get_model_def(model) or {}
    choices = definition.get("system_configs") or {}
    if _text_file_here(wgp, definition, definition.get("text_encoder_URLs")):
        # A stock model lists several files at once: name the one that is here, so WanGP does not go for another.
        if len(definition.get("text_encoder_URLs") or ()) <= 1:
            return None
    for name in TEXT_ORDER:
        choice = choices.get(name)
        if isinstance(choice, dict) and _text_file_here(wgp, dict(definition, **choice), choice.get("text_encoder_URLs")):
            return name
    return STOCK_TEXT if model == STOCK or STOCK_TEXT in choices else None


def _model_here(wgp, model, states) -> bool:
    if states.get(model) == "available":
        return True
    if states.get(model) != "partial":
        return False
    definition = wgp.get_model_def(model) or {}         # the model is here with another text reader than the one WanGP would pick
    choice = text_choice(wgp, model)
    named = (definition.get("system_configs") or {}).get(choice) or {}
    return bool(named) and _text_file_here(wgp, dict(definition, **named), named.get("text_encoder_URLs"))


def all_models() -> tuple[list[dict], list[dict]]:
    """(the H3 models TaoMate fits, the person's own H3 models it does not fit). The first list has the ones on this PC, the usual one first,
    then the person's own ones WanGP still has to download, and the stock one. [{"id", "name", "here", "own"}]"""
    wgp = _wgp()
    if wgp is None:
        return ([{"id": STOCK, "name": "MiniMax H3 Ref2VA Pruned", "here": True, "own": False}] if not paths.INSIDE_WANGP else []), []
    from ..hub.presets import model_states, usual_model

    def here(names):
        states = model_states(names)
        return {name: _model_here(wgp, name, states) for name in names}
    return own_files.models(lambda base, definition: LORA_KEY in definition and base in BASES, "minimax_h3", STOCK, here, usual_model(),
                            lambda base, definition: "It is made from another H3 model. TaoMate needs one made from MiniMax H3 Ref2VA.")


def models() -> list[dict]:
    return all_models()[0]


def lora_folder() -> Path | None:
    return own_files.lora_folder(STOCK)


def loras() -> list[str]:
    """The LoRA files next to WanGP's other H3 LoRAs (TaoMate's own one is always on, so it is not listed)."""
    return own_files.loras(lora_folder(), lambda name: name == ADAPTER) if paths.INSIDE_WANGP else [SLIDER]


def clean(raw, base=None) -> dict:
    """The settings, checked. "lora": None = the realism slider when it is here, "" = none, else a file in the LoRA folder."""
    out = dict(DEFAULTS, **{key: value for key, value in (base or {}).items() if key in DEFAULTS})
    for key, value in (raw or {}).items():
        if key not in DEFAULTS:
            continue
        if key in ("repaint", "lora_strength"):
            try:
                value = float(value)
            except (TypeError, ValueError):
                raise ValueError("That TaoMate setting must be a number.")
            low, high = (0.2, 0.9) if key == "repaint" else (0.0, 4.0)
            if not low <= value <= high:
                raise ValueError(f"{'How much it repaints' if key == 'repaint' else 'The LoRA strength'} goes from {low:g} to {high:g}.")
            value = round(value, 2)
        elif key == "faces":
            value = bool(value)
        elif key == "lora":
            value = None if value is None else own_files.lora_name(value)
        else:
            value = str(value or "")
        out[key] = value
    return out


def saved() -> dict:
    from .ltx_tiled import _load_config
    kept = _load_config().get("taomate")
    try:
        return clean(kept if isinstance(kept, dict) else None)
    except ValueError:
        return dict(DEFAULTS)


def resolved(settings, listed=None, files=None) -> dict:
    """The settings with a real model and a real LoRA in them, from what is on this PC."""
    listed = models() if listed is None else listed
    files = loras() if files is None else files
    out = dict(settings)
    ids = {item["id"] for item in listed}
    if out["model"] not in ids:
        out["model"] = listed[0]["id"] if listed else STOCK
    if out["lora"] is None:
        out["lora"] = next((name for name in files if os.path.basename(name) == SLIDER), "")
    elif out["lora"] and out["lora"] not in files:
        out["lora"] = ""
    return out


def to_download(settings, listed=None) -> list[dict]:
    """What has to be fetched before this can run: [{"what", "gb"}]. WanGP downloads it itself when the job starts."""
    if not paths.INSIDE_WANGP:
        return []
    listed = models() if listed is None else listed
    need, folder = [], lora_folder()
    if not _located(RESIZER) or folder is None or not (folder / ADAPTER).is_file():
        need.append({"what": "TaoMate", "gb": SIZE_TAOMATE})
    missing = [name for name in _face_files() if not _located(name)] if settings.get("faces") else []
    if missing:
        need.append({"what": "the face finder", "gb": sum(FACE_MB.get(os.path.basename(name), 9) for name in missing) / 1000})
    picked = next((item for item in listed if item["id"] == settings["model"]), {"here": False})
    if not picked["here"] and picked.get("own"):            # its file is the person's own, so nobody but its maker knows how big it is
        wgp, choice = _wgp(), text_choice(_wgp(), picked["id"])
        definition = wgp.get_model_def(picked["id"]) or {}
        definition = dict(definition, **((definition.get("system_configs") or {}).get(choice) or {}))
        reader = _text_file_here(wgp, definition, definition.get("text_encoder_URLs"))
        need.append({"what": f"your model {picked['name']}", "gb": SIZE_OWN if reader else SIZE_STOCK, "more": True})
    elif not picked["here"]:
        need.append({"what": "the MiniMax H3 model", "gb": SIZE_STOCK})
    return need


def _face_files() -> list[str]:
    """What WanGP's own face finder is made of (the list is WanGP's: it changed between versions)."""
    from postprocessing.face_refiner.bridge import ASSET_DOWNLOAD_DEFS
    return [f"{folder}/{name}" for files in ASSET_DOWNLOAD_DEFS for folder, names in zip(files["sourceFolderList"], files["fileList"]) for name in names]


def size_words(gb) -> str:
    return f"{gb:.0f} GB" if gb >= 10 else f"{gb:.1f} GB" if gb >= 0.95 else f"{max(round(gb * 100) * 10, 10):.0f} MB"


def download_words(need) -> str:
    total = sum(item["gb"] for item in need)
    names = [item["what"] for item in need]
    listed = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
    return f"The first time, WanGP downloads {listed}: about {size_words(total)}{' or more' if any(item.get('more') for item in need) else ''}."


# ---- the photos and words of one video ----

def _all_notes() -> dict:
    try:
        kept = json.loads(NOTES.read_text(encoding="utf-8"))
        return kept if isinstance(kept, dict) and isinstance(kept.get("by_clip"), dict) else {"by_clip": {}}
    except Exception:
        return {"by_clip": {}}


def load_notes(stamp) -> dict:
    """{"photos": [{"id", "photo", "text", "only"}], "text"}: only = the first frame of the one shot it is for, None = every shot."""
    kept = _all_notes()["by_clip"].get(stamp) or {}
    photos = [{"id": str(item.get("id") or index + 1), "photo": item["photo"], "text": str(item.get("text") or ""), "only": item.get("only")}
              for index, item in enumerate(kept.get("photos") or []) if item.get("photo") and os.path.isfile(item["photo"])]
    return {"photos": photos, "text": str(kept.get("text") or "")}


def save_notes(stamp, photos, text) -> dict:
    if len(photos) > MAX_PHOTOS:
        raise ValueError(f"TaoMate takes {MAX_PHOTOS} photos at most. Remove one first.")
    packed, used = [], set()
    for index, item in enumerate(photos):
        name = str(item.get("id") or index + 1)
        while name in used:
            name += "b"
        used.add(name)
        only = item.get("only")
        packed.append({"id": name, "photo": item["photo"], "text": " ".join(str(item.get("text") or "").split())[:300], "only": None if only is None else int(only)})
    with _lock:
        kept = _all_notes()
        kept["by_clip"].pop(stamp, None)
        kept["by_clip"][stamp] = {"photos": packed, "text": str(text or "").strip()[:4000]}
        kept["by_clip"] = dict(list(kept["by_clip"].items())[-120:])
        NOTES.parent.mkdir(parents=True, exist_ok=True)
        part = NOTES.with_suffix(".part")
        part.write_text(json.dumps(kept, indent=1), encoding="utf-8")
        os.replace(part, NOTES)
    return load_notes(stamp)


def photos_for(notes, start, starts=()) -> list[dict]:
    """The photos of the shot that begins at frame start. A photo tied to a shot that is not there any more counts for every shot."""
    return [item for item in notes["photos"] if item["only"] is None or item["only"] == start or (starts and item["only"] not in starts)]


def sentence(photos, own="") -> str:
    """What TaoMate is told. photos = their words, in order. own = the person's own sentence, used as it is."""
    if str(own or "").strip():
        return str(own).strip()
    shown = [f"{' '.join(str(words or '').split()).rstrip('.') or 'the subject'}, exactly as in <Picture {number}>" for number, words in enumerate(photos, 1)]
    return (f"The video shows {'; '.join(shown)}. " if shown else "") + DETAIL


def face_sentence(words, has_photo) -> str:
    words = " ".join(str(words or "").split()).rstrip(".")
    if not has_photo:
        return "A close shot of a person's face. " + FACE
    return f"A close shot of a face{f' ({words})' if words else ''}: exactly the face of <Picture 1>. " + FACE


# ---- sizes ----

def sizes(width, height, choice) -> dict:
    """TaoMate enlarges 2, 3 or 4 times. The clip is laid at the size that ends exactly on the chosen one, never by a second enlargement."""
    from .tile_prompts_ui import DEFAULT_SIZE, SIZES
    long_side, short_side = SIZES.get(choice, SIZES[DEFAULT_SIZE])
    grow = math.sqrt(long_side * short_side / max(width * height, 1))
    scale = min(4, max(2, math.ceil(grow - 0.15)))
    even = lambda value: max(int(round(value / 2)) * 2, 64)
    inside = even(width * grow / scale), even(height * grow / scale)
    return {"scale": scale, "inside": inside, "size": (inside[0] * scale, inside[1] * scale)}


def key_of(clip, size, photos, words, settings) -> str:
    """Same clip, photos, words and settings -> the same key, so a finished picture is not made again."""
    from .area_refine import _file_stamp
    parts = [RECIPE, os.path.basename(clip), _file_stamp(clip), list(size), [_file_stamp(item["photo"]) for item in photos], words,
             settings["model"], settings["lora"], settings["lora_strength"] if settings["lora"] else 0, settings["repaint"]]
    return "taomate_" + hashlib.sha1(json.dumps(parts, sort_keys=True, default=str).encode("utf-8")).hexdigest()[:12]


# ---- light and colour (numpy, on the processor) ----

def curves(lift):
    """Two look-up tables: brighten by lift (1 = as it is) and its exact way back."""
    import numpy as np
    x = np.arange(256) / 255.0
    light = np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
    back = lambda c: np.where(c <= 0.0031308, c * 12.92, 1.055 * np.maximum(c, 0) ** (1 / 2.4) - 0.055)
    table = lambda c: np.clip(np.rint(back(c) * 255), 0, 255).astype(np.uint8)
    return table(lift * light / (1 + (lift - 1) * light)), table(light / (lift - (lift - 1) * light))


def lift_for(pixels) -> float:
    """How much to brighten: 1 for a normally lit picture, up to 3 for a dark one (the middle of its light goes to a fifth of white)."""
    import numpy as np
    x = np.asarray(pixels, np.float32) / 255.0
    light = np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)
    middle = float(np.clip(np.median(light.reshape(-1, 3).mean(axis=1)), 1e-4, 0.999))
    return float(np.clip(0.2 * (1 - middle) / (middle * 0.8), 1.0, 3.0))


def original_colours(made, original, sigma):
    """The made picture with the light and colour of the original: only what is finer than sigma is new. Both float32 (h, w, 3)."""
    import cv2
    return made + cv2.GaussianBlur(original - made, (0, 0), sigma)


def face_path(boxes, width, height):
    """One followed face -> its square window and its oval, per frame. boxes: (x0, y0, x1, y1) in the clip, or None where it is not seen."""
    import numpy as np
    seen = np.array([box is not None for box in boxes])
    if not seen.any():
        return None
    frames = np.arange(len(boxes))
    raw = np.array([box if box is not None else (0, 0, 0, 0) for box in boxes], np.float64)
    raw = np.stack([np.interp(frames, frames[seen], raw[seen, side]) for side in range(4)], 1)

    def smooth(values, sigma):
        reach = int(sigma * 3) + 1
        kernel = np.exp(-0.5 * (np.arange(-reach, reach + 1) / sigma) ** 2)
        padded = np.pad(values, ((reach, reach), (0, 0)), mode="edge")
        return np.stack([np.convolve(padded[:, side], kernel / kernel.sum(), mode="valid") for side in range(values.shape[1])], 1)

    near = smooth(raw, 1.5)
    slow = smooth(raw, 4.0)
    tall = near[:, 3] - near[:, 1]
    side = int(min(math.ceil(1.35 * float(tall[seen].max()) / 2) * 2, width // 2 * 2, height // 2 * 2))
    left = np.clip(np.rint((slow[:, 0] + slow[:, 2]) / 2 - side / 2), 0, width - side).astype(int)
    top = np.clip(np.rint((slow[:, 1] + slow[:, 3]) / 2 - side / 2), 0, height - side).astype(int)
    # Seen again within a third of a second = it never left. At a real start or end the face fades in or out over a few frames.
    there, gap = seen.copy(), 0
    for index in range(len(there)):
        if seen[index]:
            if 0 < gap <= 8 and index - gap > 0:
                there[index - gap:index] = True
            gap = 0
        else:
            gap += 1
    weight = np.zeros(len(there))
    for index in np.flatnonzero(there):
        away = [abs(index - other) for other in np.flatnonzero(~there)]
        weight[index] = min(1.0, min(away) / 6) if away else 1.0
    return {"side": side, "x": left, "y": top, "weight": weight, "cx": (near[:, 0] + near[:, 2]) / 2, "cy": (near[:, 1] + near[:, 3]) / 2,
            "rx": (near[:, 2] - near[:, 0]) / 2 * 1.12, "ry": tall / 2 * 1.10}


def lay_face(base, face, original, path, index, grow, sigma):
    """The big face over the finished frame, in a soft oval. base (H, W, 3) float32 is changed in place; original = the clip at the same size."""
    import cv2
    import numpy as np
    strength = float(path["weight"][index])
    if strength <= 0:
        return base
    height, width = base.shape[:2]
    gx, gy = grow
    x0, y0 = int(round(path["x"][index] * gx)), int(round(path["y"][index] * gy))
    x1, y1 = min(int(round((path["x"][index] + path["side"]) * gx)), width), min(int(round((path["y"][index] + path["side"]) * gy)), height)
    small = cv2.resize(face, (x1 - x0, y1 - y0), interpolation=cv2.INTER_AREA if face.shape[1] >= x1 - x0 else cv2.INTER_CUBIC).astype(np.float32)
    small = original_colours(small, original[y0:y1, x0:x1], sigma)
    ys, xs = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    far = np.sqrt(((xs - path["cx"][index] * gx) / max(path["rx"][index] * gx, 1)) ** 2 + ((ys - path["cy"][index] * gy) / max(path["ry"][index] * gy, 1)) ** 2)
    mask = np.clip((1.12 - far) / 0.30, 0, 1)
    mask = mask * mask * (3 - 2 * mask)
    edge = np.full_like(xs, 1e6)                       # no hard line where the oval meets the window's side (the picture's own side is fine)
    for free, away in ((x0 > 0, xs - x0), (x1 < width, x1 - 1 - xs), (y0 > 0, ys - y0), (y1 < height, y1 - 1 - ys)):
        if free:
            edge = np.minimum(edge, away)
    mask = (mask * np.clip(edge / max(20 * gx, 1), 0, 1) * strength)[..., None]
    base[y0:y1, x0:x1] = base[y0:y1, x0:x1] * (1 - mask) + small * mask
    return base


# ---- inside WanGP: our own jobs ----

def _job():
    from .ltx_tiled import own_job
    return own_job if own_job.get("kind") == "taomate" else None


def _make_room_in_ram(wgp):
    """H3 with its text reader takes most of 40 GB of ordinary memory: WanGP's loaded model goes out first when there is not that much left."""
    try:
        import psutil
        if psutil.virtual_memory().available < 45e9 and getattr(wgp, "offloadobj", None) is not None:
            wgp.release_model()
    except Exception as error:
        print(f"[Morpho] could not make room for TaoMate: {error}")


def _forget(handler):
    if getattr(handler, "runtime", None) is not None:
        handler.release_private_runtime()
    handler._morpho_model = None


def let_go():
    """After a run that stopped half way: free the model Morpho loaded, in its turn on the card."""
    bridge = sys.modules.get("models.minimax_h3.refvsr_bridge")
    if bridge is None or not getattr(bridge.TaoMateRefVSR, "_morpho_held", None):
        return

    def run():
        from ..hub import gpu
        try:
            with gpu.turn("crisalida_refine_taomate", "Crisalida Morpho"):
                handler = getattr(bridge.TaoMateRefVSR, "_morpho_held", None)
                if handler is not None and _job() is None:
                    _forget(handler)
                    bridge.TaoMateRefVSR._morpho_held = None
        except Exception as error:
            print(f"[Morpho] TaoMate's model stays loaded for now: {error}")
    threading.Thread(target=run, name="morpho-taomate-free", daemon=True).start()


def patch():
    """Wrap TaoMate once. Everything falls through to WanGP's own code when the job is not Morpho's."""
    from models.minimax_h3 import refvsr_bridge as bridge
    handler_class = bridge.TaoMateRefVSR
    if getattr(handler_class, "_morpho", False):
        return
    normalize = handler_class.__dict__["normalize_config_section"].__func__
    download, load, supports, upscale = (handler_class.download, handler_class.load_upsampler, handler_class.supports_loaded_model, handler_class.upscale)

    def our_supports(value, context, **kwargs):
        job = _job()
        return bool(supports(value, context, **kwargs)) and (job is None or context.model_type == job["settings"]["model"])

    def our_config(cls, config):                          # how long one part is: WanGP asks this before it cuts the video
        job = _job()
        return normalize(cls, config) if job is None else dict(job["part"])

    def our_download(self, process_files, send_cmd=None, status_text=None, spatial_upsampling=None):
        job = _job()
        if job is None:
            return download(self, process_files, send_cmd=send_cmd, status_text=status_text, spatial_upsampling=spatial_upsampling)
        import wgp
        from shared.utils.download import resolve_download_gen, send_download_status
        send_download_status(send_cmd, status_text)
        process_files(**bridge.resizer_files())          # the chosen model fetches its own files, when some are missing, as it loads
        adapter = self._adapter_path(wgp)
        if not os.path.isfile(adapter):
            os.makedirs(os.path.dirname(adapter), exist_ok=True)
            wgp.download_file(wgp.get_model_def(STOCK)[LORA_KEY], adapter, gen=resolve_download_gen())
        if job["settings"]["faces"]:
            from postprocessing.face_refiner.bridge import ASSET_DOWNLOAD_DEFS
            for files in ASSET_DOWNLOAD_DEFS:
                process_files(**files)
        return True

    def our_load(self, spatial_upsampling, *, process_files, **kwargs):
        job = _job()
        held = getattr(self, "_morpho_model", None)
        if job is None:
            if held:                                      # WanGP's own TaoMate wants its own model back
                _forget(self)
                handler_class._morpho_held = None
            return load(self, spatial_upsampling, process_files=process_files, **kwargs)
        import wgp
        from postprocessing.face_refiner.bridge import PrivateRuntime
        from shared.utils.download import resolve_download_gen
        model = job["settings"]["model"]
        if self.runtime is not None and self.runtime.model is not None:
            if (held or STOCK) == model:
                return None
            _forget(self)
        _make_room_in_ram(wgp)
        if self.runtime is None:
            self.runtime = PrivateRuntime(bridge.NAME)
        self.runtime.adopt(*wgp.load_models(model, override_profile=0, output_type="video", config_id=text_choice(wgp, model), track_as_main=False,
                                            extension=True, disable_pinning=True, refvsr_postprocessing=True, gen=resolve_download_gen()))
        self._morpho_model = model
        handler_class._morpho_held = self
        return None

    def our_upscale(self, sample, spatial_upsampling, **kwargs):
        job = _job()
        if job is None:
            return upscale(self, sample, spatial_upsampling, **kwargs)
        try:
            made = _draw(self, upscale, sample, job, kwargs)
        except Exception as error:                        # WanGP goes on without the picture and then reports something else, so Morpho notes it here
            job["full"] = "out of memory" in str(error).lower() or type(error).__name__ == "OutOfMemoryError"
            raise
        if job.get("last") and int(kwargs.get("frame_offset") or 0) + sample.shape[1] >= job["frames"] and getattr(self, "_morpho_model", None):
            _forget(self)                                 # the last piece of the last shot: the memory goes back to the PC
            handler_class._morpho_held = None
        return made, None

    handler_class.normalize_config_section = classmethod(our_config)
    handler_class.download = our_download
    handler_class.load_upsampler = our_load
    handler_class.supports_loaded_model = staticmethod(our_supports)
    handler_class.upscale = our_upscale
    handler_class._morpho = True


@contextlib.contextmanager
def _with_lora(settings):
    """WanGP runs TaoMate with every other LoRA off. The person's LoRA is put beside TaoMate's own, for this call only."""
    import postprocessing.h3_face_refiner.runtime as runtime
    import wgp
    if not settings["lora"] or not settings["lora_strength"]:
        yield
        return
    extra = str(lora_folder() / settings["lora"])
    base = wgp.get_base_model_type(settings["model"])
    kept = runtime.turbo_lora

    @contextlib.contextmanager
    def both(pipeline, path, model_type, multiplier=1.0):
        transformer, _ = pipeline.get_trans_lora()
        before, cache = runtime._snapshot_loras(transformer), transformer.cache
        try:
            runtime._load_loras(transformer, [path, extra], [float(multiplier), float(settings["lora_strength"])], base)
            transformer.cache = None
            yield
        finally:
            transformer.cache = cache
            runtime._restore_loras(transformer, before, base)
    runtime.turbo_lora = both
    try:
        yield
    finally:
        runtime.turbo_lora = kept


@contextlib.contextmanager
def _going_on_from(before):
    """A long shot is drawn in parts that share some frames. Drawn on its own, each part gives an eye or a claw another look, and that shows
    where two parts meet. So the shared frames of the next part do not start from the small video but from the finished frames of the part
    before, and the rest of the part follows them. (WanGP's own way, starting from a finished picture as "HD Opening Frame", keeps the look too
    but makes everything after it a third softer: tested on 28 Dec 2026.) before: uint8 (5 or 22 frames, h, w, 3), or None for a first part."""
    if before is None:
        yield
        return
    import models.minimax_h3.refvsr as refvsr
    import torch
    restore, resize = refvsr.restore, refvsr._resize
    seen = {}

    def with_size(*args, **options):
        seen.update(visible=options["visible"], seed=options["seed"])
        return restore(*args, **options)

    def from_finished(pipe, model, latent, target):
        video = resize(pipe, model, latent, target)
        (h, w), (vh, vw) = target, seen["visible"]
        frames = torch.from_numpy(before).permute(3, 0, 1, 2).float().div(127.5).sub(1)
        y, x = (h - vh) // 2, (w - vw) // 2
        frames = torch.nn.functional.pad(frames, (x, w - x - vw, y, h - y - vh), mode="replicate")
        done = pipe.vae.encode_condition(frames.unsqueeze(0), pipe.device, seed=seen["seed"]).to(video)
        video[:, :, :done.shape[2]] = done
        return video
    refvsr.restore, refvsr._resize = with_size, from_finished
    try:
        yield
    finally:
        refvsr.restore, refvsr._resize = restore, resize


def close_photo(picture, finder, detector):
    """The photo cut close around its biggest face, never wider than the photo itself. TaoMate sees every photo at the same small size, so
    a face that fills it shows twice as much skin."""
    import numpy as np
    import torch
    boxes = finder._detect(torch.from_numpy(np.array(picture)).unsqueeze(0), detector, 0.25)[0]
    if not boxes:
        return picture
    left, top, right, bottom = max(boxes, key=lambda box: box[3] - box[1])
    reach, x, y = (bottom - top) * 1.35 / 2, (left + right) / 2, (top + bottom) / 2
    return picture.crop((max(round(x - reach), 0), max(round(y - reach), 0), min(round(x + reach), picture.width), min(round(y + reach), picture.height)))


def _look(job, tell, stopped):
    """Once per clip, before anything is drawn: how dark it is, and where its faces are."""
    import cv2
    import numpy as np
    from PIL import Image, ImageOps
    clip, settings = job["clip"], job["settings"]
    for item in job["photos"]:                            # upright, as the person sees it: phone photos carry their turn as a note
        item["picture"] = ImageOps.exif_transpose(Image.open(item["photo"])).convert("RGB")
    reader = cv2.VideoCapture(clip)
    width, height = int(reader.get(cv2.CAP_PROP_FRAME_WIDTH)), int(reader.get(cv2.CAP_PROP_FRAME_HEIGHT))
    small = min(1.0, (960 if job["frames"] <= 600 else 640) / max(width, height))   # finding faces needs no more, and a long clip fits in memory
    kept = []
    while True:
        ok, frame = reader.read()
        if not ok:
            break
        if settings["faces"] or len(kept) == 0 or reader.get(cv2.CAP_PROP_POS_FRAMES) % 12 == 0:
            frame = cv2.resize(frame, (round(width * small), round(height * small)), interpolation=cv2.INTER_AREA) if small < 1 else frame
            kept.append(frame[..., ::-1].copy())
    reader.release()
    look = {"lift": lift_for(np.stack([frame[::4, ::4] for frame in kept[::max(len(kept) // 24, 1)]])) if kept else 1.0, "faces": []}
    if not settings["faces"] or not kept:
        return look
    import torch
    from postprocessing.face_refiner import face as finder
    from postprocessing.face_refiner.bridge import DETECTOR_PATH
    job["label"] = "Finding the faces"
    tell("Finding the faces")
    frames = torch.from_numpy(np.stack(kept))
    pictures = [item["picture"] for item in job["photos"]]
    detector = _located(DETECTOR_PATH)
    tracks = finder.track_faces(frames, detector, face_count=0, reference_images=pictures, size_mode="max_of_clip", auto_min_face_height=32,
                                abort_callback=stopped)
    for transform, _strengths, picture in tracks or []:
        boxes = [None if box is None else tuple(value / small for value in box) for box in transform["raw_face_boxes"]]
        path = face_path(boxes, width, height)
        if path is None:
            continue
        number = next((index for index, item in enumerate(pictures) if item is picture), None)
        close, words = None, ""
        if number is not None:                            # the photo, cut close around its face
            close = close_photo(picture, finder, detector)
            words = job["photos"][number]["text"]
        skin = []                                         # the middle of the face, for how dark it is
        for index in np.flatnonzero(path["weight"] > 0):
            x, y, reach = int(path["cx"][index] * small), int(path["cy"][index] * small), max(int(path["rx"][index] * small / 2), 2)
            part = kept[index][max(y - reach, 0):y + reach, max(x - reach, 0):x + reach]
            if part.size:
                skin.append(part.reshape(-1, 3)[::7])
        look["faces"].append({"path": path, "photo": close, "words": words, "lift": lift_for(np.concatenate(skin)) if skin else look["lift"]})
    look["faces"].sort(key=lambda item: (item["photo"] is None, -item["path"]["side"]))
    look["faces"] = look["faces"][:MAX_FACES]
    return look


def _draw(handler, upscale, sample, job, kwargs):
    """One piece of the clip (73 frames at most, WanGP's window) -> the finished frames, or None when stopped."""
    from concurrent.futures import ThreadPoolExecutor

    import cv2
    import numpy as np
    import torch
    settings, progress, stopped = job["settings"], kwargs.pop("progress_callback", None), kwargs.get("abort_callback")
    for name in ("prompt", "reference_images", "strength", "steps", "opening", "tiling"):
        kwargs.pop(name, None)
    start, audio = int(kwargs.pop("frame_offset", 0) or 0), kwargs.pop("audio_frame_offset", None)
    audio = start if audio is None else audio

    def tell(phase, *args, **options):
        if progress is not None:
            progress(phase, *args, **options)
    if job.get("look") is None:
        job["look"] = _look(job, tell, stopped)
    look = job["look"]
    if callable(stopped) and stopped():
        return None
    if sample.dtype != torch.uint8:
        sample = sample.float().add(1).mul(127.5).round().clamp(0, 255).byte()
    clip = sample.permute(1, 2, 3, 0).contiguous().cpu().numpy()          # (frames, h, w, 3)
    count, height, width = clip.shape[:3]
    (out_w, out_h), inside, scale = job["size"], job["inside"], job["scale"]
    sigma = 30 * math.sqrt(out_w * out_h / (1088 * 1920))

    def redraw(who, frames, times, pictures, words, strength, lift, first):
        up, down = curves(lift)
        tail, here = job["tails"].get(who) or {}, start + first
        shared = next((n for n in (22, 5) if n <= len(frames) and all(here + index in tail for index in range(n))), 0)   # H3 takes 5 + 17 x n frames
        before = np.stack([tail[here + index] for index in range(shared)]) if shared else None
        clip_in = torch.from_numpy(np.ascontiguousarray(up[frames])).permute(3, 0, 1, 2).contiguous()
        with _with_lora(settings), _going_on_from(before):
            made, _ = upscale(handler, clip_in, f"{METHOD}*{times}", prompt=words + (BRIGHT if lift > 1.4 else ""), reference_images=pictures,
                              strength=strength, steps=STEPS, opening="Off", tiling=job["tiling"], frame_offset=start + first,
                              audio_frame_offset=audio + first, progress_callback=tell if progress is not None else None, **kwargs)
        if made is None:
            return None
        if made.dtype != torch.uint8:
            made = made.float().add(1).mul(127.5).round().clamp(0, 255).byte()
        made = made.permute(1, 2, 3, 0).contiguous().cpu().numpy()
        job["tails"][who] = {start + first + index: made[index].copy() for index in range(max(len(made) - MEET, 0), len(made))}   # the frames the next part shares
        return down[made]

    def each(function, amount):
        with ThreadPoolExecutor(min(8, os.cpu_count() or 4)) as pool:
            return list(pool.map(function, range(amount)))

    fit = lambda frame, size: frame if (frame.shape[1], frame.shape[0]) == tuple(size) else cv2.resize(
        frame, tuple(size), interpolation=cv2.INTER_AREA if frame.shape[1] > size[0] else cv2.INTER_CUBIC)
    job["label"] = "The whole picture"
    made = _finished_frames(job, start, count)
    if made is None:
        made = redraw("all", np.stack(each(lambda index: fit(clip[index], inside), count)), scale, [item["picture"] for item in job["photos"]], job["words"],
                      settings["repaint"], look["lift"], 0)
        if made is None:
            return None
    # A finished picture read back from disk needs this too: saving a video makes it a touch darker, and here it would be saved twice.
    done = np.stack(each(lambda index: np.clip(np.rint(original_colours(
        fit(made[index], (out_w, out_h)).astype(np.float32), fit(clip[index], (out_w, out_h)).astype(np.float32), sigma)), 0, 255).astype(np.uint8), count))
    del made
    for number, face in enumerate(look["faces"], 1):
        path = face["path"]
        shown = np.flatnonzero(path["weight"][start:start + count] > 0.01)
        if not len(shown):
            continue
        first, last = int(shown[0]), int(shown[-1]) + 1
        side = path["side"]
        times = 4 if side <= 520 else 3 if side <= 700 else 2   # the drawn square is 1408 wide whenever the face is big enough: that is where skin gets its room
        room = max(min(side, 1408 // times), 192) // 2 * 2
        job["label"] = "Extra detail on the face" if len(look["faces"]) == 1 else f"Extra detail on face {number} of {len(look['faces'])}"
        squares = np.stack(each(lambda index: fit(clip[first + index][path["y"][start + first + index]:path["y"][start + first + index] + side,
                                                                      path["x"][start + first + index]:path["x"][start + first + index] + side], (room, room)), last - first))
        big = redraw(number, squares, times, [face["photo"]] if face["photo"] is not None else [], face_sentence(face["words"], face["photo"] is not None),
                     settings["repaint"] if face["photo"] is not None else min(settings["repaint"], 0.5), face["lift"], first)
        if big is None:
            return None

        def lay(index):
            at = first + index
            base = lay_face(done[at].astype(np.float32), big[index], fit(clip[at], (out_w, out_h)).astype(np.float32), path, start + at,
                            (out_w / width, out_h / height), sigma)
            done[at] = np.clip(np.rint(base), 0, 255).astype(np.uint8)
        each(lay, last - first)
        del big, squares
    return torch.from_numpy(done).permute(3, 0, 1, 2).contiguous()


def _finished_frames(job, start, count):
    """The whole picture from a render that is already on disk (the same settings, before the faces were ticked), or None."""
    import cv2
    import numpy as np
    base = job.get("base")
    if not base or not os.path.isfile(base):
        return None
    reader = cv2.VideoCapture(base)
    try:
        if (int(reader.get(cv2.CAP_PROP_FRAME_WIDTH)), int(reader.get(cv2.CAP_PROP_FRAME_HEIGHT))) != tuple(job["size"]):
            return None
        if start:
            reader.set(cv2.CAP_PROP_POS_FRAMES, start)
        frames = []
        for _ in range(count):
            ok, frame = reader.read()
            if not ok:
                return None
            frames.append(frame[..., ::-1])
        return np.stack(frames)
    finally:
        reader.release()


def part_for(frames) -> dict:
    """How many frames TaoMate draws at once: the whole shot in one part, however long it is, so nothing can change in the middle of a shot
    (the owner's rule, 28 Dec 2026). WanGP takes 362 frames at once at most; only a longer shot gets parts, as few as possible.
    TaoMate wants 5 + 17 x n frames."""
    parts = 1
    while True:
        need = max(math.ceil((frames + (parts - 1) * MEET) / parts), 22)
        size = 5 + 17 * math.ceil((need - 5) / 17)
        if size <= LONGEST:
            return {"window_size": size, "window_overlap": min(MEET, size // 2)}
        parts += 1


def tiling_for_card() -> str:
    """A card with less than 15 GB draws the picture in four overlapping parts (WanGP's 2x2), so it fits."""
    try:
        import torch
        return "2x2" if torch.cuda.get_device_properties(0).total_memory < 14.5 * 1024 ** 3 else "Off"
    except Exception:
        return "Off"


def job_settings(job) -> dict:
    """The WanGP job. What is in it is also what WanGP writes into the finished file as its settings."""
    from shared.api import build_media_postprocessing_settings
    return build_media_postprocessing_settings(
        job["clip"], spatial_upsampling=f"{METHOD}*{job['scale']}", seed=SEED,
        spatial_postprocessing_parameters={"prompt": job["words"], "refvsr_strength": job["settings"]["repaint"], "refvsr_steps": STEPS, "refvsr_tiling": job["tiling"]},
        postprocessing_reference_images=[item["photo"] for item in job["photos"]])


def prepare(clip, info, size_choice, photos, own_words, settings) -> dict:
    """Everything one clip needs, as own_job reads it (without the pictures themselves until the job starts)."""
    plan = sizes(info["w"], info["h"], size_choice)
    return dict(plan, kind="taomate", clip=clip, frames=info["n"], photos=[dict(item) for item in photos],
                words=sentence([item["text"] for item in photos], own_words), settings=settings, tiling="Off", part=part_for(info["n"]), look=None, tails={}, base=None, last=True, label="")
