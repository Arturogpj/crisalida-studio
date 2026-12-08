"""Refine a still: a picture becomes a 17-frame 24 fps clip (+ silent audio) that WanGP accepts as a Control Video.
Same command as the old plugin's _image_to_still_clip; the clip name carries STILL_MARKER, so the render also saves
the refined middle frame as a PNG in WanGP's outputs folder (ltx_tiled._save_still)."""
import os
import subprocess

from .area_refine import _ffmpeg
from .ltx_tiled import DATA_DIR, STILL_MARKER

STILLS_DIR = os.path.join(DATA_DIR, "_stills")
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff")


def still_clip(image_path):
    os.makedirs(STILLS_DIR, exist_ok=True)
    name = os.path.splitext(os.path.basename(image_path))[0][:60] or "image"
    target = os.path.join(STILLS_DIR, f"{name}{STILL_MARKER}.mp4")
    command = [_ffmpeg(), "-y", "-v", "error", "-loop", "1", "-framerate", "24", "-i", image_path,
               "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-frames:v", "17", "-t", f"{17 / 24:.6f}",
               "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-crf", "4", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-shortest", target]
    completed = subprocess.run(command, capture_output=True, text=True)
    if completed.returncode != 0 or not os.path.isfile(target):
        raise ValueError(completed.stderr.strip()[-200:] or "ffmpeg made no clip")
    return target.replace("\\", "/")
