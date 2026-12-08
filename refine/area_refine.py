"""Morpho: the helpers of the old Refine Area tab (its Gradio screen is gone; the tiles screen's runner uses these).

Refine Area tab: cut one part of a clip so it fills a single Refine Details tile (1024x576), refine it with its
own prompt and reference photo, and paste it back into the clip with a soft edge."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import time

import cv2
import numpy as np

from .ltx_tiled import AREA_MARKER, DATA_DIR, LOG

TILE_W, TILE_H = 1024, 576
PREVIEW_W = 1280  # widest frame preview sent to the browser
AREAS_DIR = os.path.join(DATA_DIR, "_areas")  # Morpho: ~/.crisalida/refine/_areas
CACHE_PATH = os.path.join(AREAS_DIR, "done.json")
REFINE_LORA = "https://huggingface.co/DeepBeepMeep/LTX-2/resolve/main/ltx-2.5-22b-ic-lora-refine-details-1.0.safetensors"
FINAL_CHOICES = [("Same as the clip it is pasted into", 0), ("1080p", 1080), ("2K (2048 x 1152)", 1152), ("1440p", 1440), ("4K", 2160)]


def _ffmpeg():
    try:
        from shared.utils.video_decode import resolve_media_binary
        return resolve_media_binary("ffmpeg") or "ffmpeg"
    except Exception:
        try:
            import imageio_ffmpeg
            return imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            return "ffmpeg"


def clip_info(path):
    cap = cv2.VideoCapture(path)
    try:
        if not cap.isOpened():
            raise ValueError(f"Could not open {os.path.basename(str(path))}")
        fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
        return {"w": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), "h": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
                "n": max(int(cap.get(cv2.CAP_PROP_FRAME_COUNT)), 1), "fps": fps if 1 <= fps <= 240 else 24.0}
    finally:
        cap.release()


def read_frame(path, index):
    cap = cv2.VideoCapture(path)
    try:
        cap.set(cv2.CAP_PROP_POS_FRAMES, max(int(index), 0))
        ok, frame = cap.read()
        if not ok:
            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
            ok, frame = cap.read()
        if not ok:
            raise ValueError("Could not read a frame from the clip")
        return frame
    finally:
        cap.release()


def area_box(w, h, cx, cy, size):
    """16:9 box inside a w x h frame: size = its width as a share of the frame width, (cx, cy) = its centre."""
    box_w = int(np.clip(round(w * float(size) / 2) * 2, 32, w // 2 * 2))
    box_h = int(round(box_w * 9 / 16 / 2) * 2)
    if box_h > h:
        box_h = h // 2 * 2
        box_w = int(box_h * 16 / 9) // 2 * 2
    x0 = int(np.clip(round(cx - box_w / 2), 0, w - box_w))
    y0 = int(np.clip(round(cy - box_h / 2), 0, h - box_h))
    return x0, y0, box_w, box_h


def enlarge(crop):
    shrink = crop.shape[1] > TILE_W
    return cv2.resize(crop, (TILE_W, TILE_H), interpolation=cv2.INTER_AREA if shrink else cv2.INTER_LANCZOS4)


def _photo_image(photo):
    """Reference photo (file path, array, or the crop box's value) -> BGR array, or None."""
    if isinstance(photo, dict):
        photo = photo.get("composite") if photo.get("composite") is not None else photo.get("background")
    if photo is None:
        return None
    if isinstance(photo, str):
        if not os.path.isfile(photo):
            return None
        image = cv2.imdecode(np.fromfile(photo, np.uint8), cv2.IMREAD_COLOR)
        return image
    image = np.asarray(photo)
    if image.ndim != 3 or image.size == 0:
        return None
    if image.shape[2] == 4:
        alpha = image[..., 3]
        if not alpha.any():
            return None
        ys, xs = np.nonzero(alpha)
        image = image[ys.min():ys.max() + 1, xs.min():xs.max() + 1, :3]
    return cv2.cvtColor(np.ascontiguousarray(image[..., :3]), cv2.COLOR_RGB2BGR)


def place_reference(photo, ref_x, ref_y, ref_w, canvas=None):
    """Lay the photo on a tile-sized canvas (grey when none is given), centred at (ref_x, ref_y), ref_w pixels wide.
    A photo is never enlarged: the reference has to carry real detail."""
    image = _photo_image(photo)
    out = np.full((TILE_H, TILE_W, 3), 128, np.uint8) if canvas is None else canvas.copy()
    if image is None:
        return out, None
    scale = min(1.0, float(ref_w) / image.shape[1], TILE_H / image.shape[0], TILE_W / image.shape[1])
    if scale < 1:
        image = cv2.resize(image, (max(int(image.shape[1] * scale), 2), max(int(image.shape[0] * scale), 2)), interpolation=cv2.INTER_AREA)
    h, w = image.shape[:2]
    x = int(np.clip(round(ref_x - w / 2), 0, TILE_W - w))
    y = int(np.clip(round(ref_y - h / 2), 0, TILE_H - h))
    out[y:y + h, x:x + w] = image
    return out, (x, y, w, h)


def box_at(box, index):
    """A box is (x0, y0, w, h), or one such box per frame of the clip when it follows something (same w and h throughout)."""
    if box and isinstance(box[0], (list, tuple)):
        return tuple(box[min(max(int(index), 0), len(box) - 1)])
    return tuple(box)


def cut_area(clip_path, box, target):
    """The boxed part of every frame, enlarged to one tile, as a near-lossless clip."""
    info = clip_info(clip_path)
    writer = subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{TILE_W}x{TILE_H}",
                               "-r", f"{info['fps']:.6f}", "-i", "-", "-c:v", "libx264", "-crf", "4", "-pix_fmt", "yuv420p", target],
                              stdin=subprocess.PIPE)
    cap = cv2.VideoCapture(clip_path)
    count = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            x0, y0, box_w, box_h = box_at(box, count)
            writer.stdin.write(np.ascontiguousarray(enlarge(frame[y0:y0 + box_h, x0:x0 + box_w])).tobytes())
            count += 1
    finally:
        cap.release()
        writer.stdin.close()
        writer.wait()
    if not count or not os.path.isfile(target):
        raise ValueError("Could not cut the area out of the clip")
    return count


def area_settings(area_clip, prompt, frames):
    """One Refine Details run on one tile: the recipe the LoRA was trained with."""
    return {
        "model_type": "ltx2_25_22B_distilled", "prompt": prompt, "negative_prompt": "", "image_mode": 0, "resolution": f"{TILE_W}x{TILE_H}",
        "video_length": (max(int(frames), 1) + 6) // 8 * 8 + 1, "seed": 78355457, "force_fps": "", "num_inference_steps": 8, "custom_sigmas": "",
        "guidance_phases": 1, "audio_scale": 1, "repeat_generation": 1, "multi_prompts_gen_type": "FG", "multi_images_gen_type": 0,
        "activated_loras": [REFINE_LORA], "loras_multipliers": "1", "image_prompt_type": "", "input_video_strength": 1,
        "video_prompt_type": "|VG", "video_guide": area_clip, "keep_frames_video_guide": "", "denoising_strength": 1, "masking_strength": 0,
        "video_guide_outpainting": "#", "video_guide_outpainting_ratio": "", "replace_voice_method": "", "audio_prompt_type": "",
        "sliding_window_size": 481, "sliding_window_overlap": 17, "sliding_window_discard_last_frames": 0,
        "sliding_window_trim_first_frames": 0, "temporal_upsampling": "", "spatial_upsampling": "", "postprocess_audio": "", "NAG_scale": 1,
        "config": "NAD Diffusion Decoder", "video_quality": "libx264_8",
    }


class _Frames:
    """Frames of a clip read in order; at(i) may only move forward and holds the last frame past the end."""

    def __init__(self, path):
        self.cap = cv2.VideoCapture(path)
        self.index = -1
        self.frame = None

    def at(self, index):
        while self.index < index:
            ok, frame = self.cap.read()
            if not ok:
                break
            self.frame, self.index = frame, self.index + 1
        return self.frame

    def close(self):
        self.cap.release()


def _soft_mask(h, w, touches):
    """1 in the middle, fading to 0 at the box edge; a side lying on the frame border stays solid."""
    edge = max(int(round(min(h, w) * 0.115)), 2)
    left, top, right, bottom = [0 if touch else edge for touch in touches]
    mask = np.zeros((h, w), np.float32)
    mask[top:h - bottom, left:w - right] = 1
    return cv2.GaussianBlur(mask, (0, 0), edge / 2, borderType=cv2.BORDER_REPLICATE)[..., None]


def paste_back(clip_path, base_path, refined, target, final_height=0, on_frame=None):
    """refined: [(box in the clip's pixels, refined area clip)]. Each area goes back over its place in the base clip
    (the clip itself, or a finished version of it at any size) with a soft edge. Sound comes from the base clip."""
    source, base_path = clip_info(clip_path), base_path or clip_path
    base = clip_info(base_path)
    height = int(final_height) or base["h"]
    height = height // 2 * 2
    width = base["w"] // 2 * 2 if height == base["h"] // 2 * 2 else int(round(height * base["w"] / base["h"] / 2) * 2)
    areas = []
    for box, path in refined:
        _, _, box_w, box_h = box_at(box, 0)
        w, h = int(round(box_w * width / source["w"])), int(round(box_h * height / source["h"]))
        areas.append((box, w, h, {}, _Frames(path), clip_info(path)["fps"]))

    def placed(box, w, h, masks, index):
        """Where the box sits on this frame of the finished clip, and its soft-edged mask."""
        x0, y0, box_w, box_h = box_at(box, int(round(index / base["fps"] * source["fps"])))
        left = min(max(int(round(x0 * width / source["w"])), 0), width - w)
        top = min(max(int(round(y0 * height / source["h"])), 0), height - h)
        touches = (x0 <= 0, y0 <= 0, x0 + box_w >= source["w"], y0 + box_h >= source["h"])
        if touches not in masks:
            masks[touches] = _soft_mask(h, w, touches)
        return left, top, masks[touches]
    silent = os.path.splitext(target)[0] + "_video_only.mp4"
    writer = subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
                               "-r", f"{base['fps']:.6f}", "-i", "-", "-c:v", "libx264", "-crf", "10", "-preset", "medium",
                               "-pix_fmt", "yuv420p", silent], stdin=subprocess.PIPE)
    cap = cv2.VideoCapture(base_path)
    index = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if frame.shape[1] != width or frame.shape[0] != height:
                grow = width > frame.shape[1]
                frame = cv2.resize(frame, (width, height), interpolation=cv2.INTER_LANCZOS4 if grow else cv2.INTER_AREA)
            out = frame.astype(np.float32)
            for box, w, h, masks, frames, fps in areas:
                piece = frames.at(int(round(index / base["fps"] * fps)))
                if piece is None:
                    continue
                left, top, mask = placed(box, w, h, masks, index)
                right, bottom = left + w, top + h
                piece = cv2.resize(piece, (w, h), interpolation=cv2.INTER_AREA if w < piece.shape[1] else cv2.INTER_LANCZOS4)
                out[top:bottom, left:right] = piece.astype(np.float32) * mask + out[top:bottom, left:right] * (1 - mask)
            writer.stdin.write(np.ascontiguousarray(out.round().clip(0, 255).astype(np.uint8)).tobytes())
            index += 1
            if on_frame is not None:
                on_frame(index, base["n"])
    finally:
        cap.release()
        for area in areas:
            area[4].close()
        writer.stdin.close()
        writer.wait()
    if not index or not os.path.isfile(silent):
        raise ValueError("Could not write the finished clip")
    for audio in (["-c:a", "copy"], ["-c:a", "aac", "-b:a", "256k"]):
        done = subprocess.run([_ffmpeg(), "-y", "-loglevel", "error", "-i", silent, "-i", base_path, "-map", "0:v", "-map", "1:a?",
                               "-c:v", "copy", *audio, "-shortest", target], capture_output=True)
        if done.returncode == 0 and os.path.isfile(target):
            os.remove(silent)
            return target
    os.replace(silent, target)
    return target


def _load_done():
    try:
        with open(CACHE_PATH, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return {}


def _remember_done(key, path):
    done = {k: v for k, v in _load_done().items() if os.path.isfile(v)}
    done[key] = path
    os.makedirs(AREAS_DIR, exist_ok=True)
    with open(CACHE_PATH, "w", encoding="utf-8") as handle:
        json.dump(done, handle, indent=1)


def _file_stamp(path):
    try:
        return [os.path.getsize(path), int(os.path.getmtime(path))]
    except OSError:
        return None


def _area_key(clip_path, area):
    """Same clip, box, prompt and reference -> same key, so an area that did not change is not rendered again."""
    parts = [os.path.basename(clip_path), _file_stamp(clip_path), area["box"], area["prompt"].strip(),
             area.get("photo") and [_file_stamp(area["photo"]), area["ref_x"], area["ref_y"], area["ref_w"]]]
    return hashlib.sha1(json.dumps(parts, sort_keys=True).encode("utf-8")).hexdigest()[:12]


def _slug(text):
    return re.sub(r"[^A-Za-z0-9]+", "_", str(text or "")).strip("_")[:40] or "area"
