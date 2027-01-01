"""Morpho's three Visual Enhancer tools (Fast HDR, Neural DLSS, DLSS upscale), with our own code, and the settings of the whole finish block (Real skin too: skin.py).

Nothing NVIDIA is ever bundled in the plugin: NVIDIA's files live in Morpho's data folder (`ve/` next to
the notes, outside the plugin) and are downloaded from NVIDIA's own sources only when the person presses
Download in step 04, after one plain consent sentence. The two workers are ours: the C++ NGX worker in
`native/` (built from NVIDIA's public DLSS SDK, see native/README) and the Python 3.12 TrueHDR helper
(`hdr_helper.py`).

Neural DLSS goes through NVIDIA's graphics driver only (the public NGX route): Morpho never ships, copies or
calls NVIDIA's Neural Rendering file itself. It lights up on a card whose driver offers it.

This module must import without WanGP, torch or cv2. Heavy imports stay inside the functions."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import skin, store

VE_DIR = store.DATA / "ve"                      # ~/.crisalida/refine/ve — NVIDIA files live here, never in the plugin
WORKER_NAME = "morpho-ngx-worker.exe"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# DLSS upscale: NVIDIA's own nvngx_dlss.dll 310.9.16 from NVIDIA's public DLSS SDK on GitHub, signed by
# NVIDIA and pinned by hash.
DLSS_DLL_URL = "https://raw.githubusercontent.com/NVIDIA/DLSS/v310.9.16/lib/Windows_x86_64/rel/nvngx_dlss.dll"
DLSS_DLL_SHA256 = "D00B5B0AB29C3CA101B70C3A5ECB3A01B7EF33766A3383A28A18623083E6123E"
DLSS_DLL_SIZE = 58_956_912
# Fast HDR: NVIDIA's TrueHDR Python package from NVIDIA's own package server, plus CuPy to hand it frames.
HDR_PACKAGES = ["nvidia-vfx==0.2.0.0", "cupy-cuda12x", "numpy"]
NVIDIA_INDEX = "https://pypi.nvidia.com"

CONSENT = ("Morpho downloads NVIDIA's own files straight from NVIDIA into its folder on this PC: DLSS (about 60 MB, "
           "from NVIDIA's DLSS kit on GitHub) and TrueHDR for Fast HDR (about 870 MB, from NVIDIA's package server). "
           "They stay under NVIDIA's licences, and nothing is uploaded.")

DLSS_MODES = ("DLAA", "Quality", "Balanced", "Performance", "Ultra Performance")
DLSS_FACTORS = {"DLAA": 1.0, "Quality": 1.5, "Balanced": 1.724, "Performance": 2.0, "Ultra Performance": 3.0}
DLSS_PRESETS = ("Default", "J", "K", "L", "M")

DEFAULT_VE = {
    "neural": False, "dlss": False, "fast_hdr": False, "fast_finish": False, "hdr_engine": "ltx",
    "nr_style": 0, "nr_intensity": 1.0, "nr_passes": 1,
    "nr_tone": 1.0, "nr_structure": 1.0, "nr_skin": 1.0, "nr_automask": False,
    "nr_mask": "", "nr_flow": "high", "nr_depth": False, "nr_depth_res": "full",
    "dlss_mode": "Quality", "dlss_preset": "Default",
    "hdr_contrast": 100, "hdr_saturation": 100, "hdr_middle_gray": 50, "hdr_peak": 1000,
    **skin.DEFAULTS,
}


def _num(value, low, high, what):
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"{what} needs a number from {low} to {high}.")
    if not low <= number <= high:
        raise ValueError(f"{what} goes from {low} to {high}.")
    return number


def clean_ve(raw, base=None):
    """One clean VE block: the defaults under `raw`/`base`, every value in range, enums named plainly."""
    out = dict(DEFAULT_VE)
    for source in (base or {}, raw or {}):
        if isinstance(source, dict):
            source = skin.older(source)
            out.update({key: source[key] for key in DEFAULT_VE if key in source})
    for key in ("neural", "dlss", "fast_hdr", "fast_finish", "nr_automask", "nr_depth"):
        out[key] = bool(out[key])
    if out["hdr_engine"] not in ("ltx", "fast"):
        raise ValueError("HDR by must be LTX or Fast.")
    out["nr_style"] = int(_num(out["nr_style"], 0, 2, "Neural style"))
    out["nr_intensity"] = round(_num(out["nr_intensity"], 0, 2, "Intensity"), 3)
    out["nr_passes"] = int(_num(out["nr_passes"], 1, 4, "Passes"))
    for key, what in (("nr_tone", "Local Tone Strength"), ("nr_structure", "Local Structure Strength"),
                      ("nr_skin", "Skin Structure Strength")):
        out[key] = round(_num(out[key], 0, 1, what), 3)
    out["nr_mask"] = str(out["nr_mask"] or "")
    out["nr_flow"] = str(out["nr_flow"]).lower()
    if out["nr_flow"] not in ("high", "medium", "low"):
        raise ValueError("Optical Flow Quality must be High, Medium or Low.")
    if out["nr_depth_res"] not in ("full", "half", "quarter"):
        raise ValueError("Depth guide resolution must be Full, Half or Quarter.")
    if out["dlss_mode"] not in DLSS_MODES:
        raise ValueError("DLSS mode must be DLAA, Quality, Balanced, Performance or Ultra Performance.")
    if str(out["dlss_preset"]).capitalize() not in DLSS_PRESETS and str(out["dlss_preset"]).upper() not in DLSS_PRESETS:
        raise ValueError("The DLSS preset must be Default, J, K, L or M.")
    out["dlss_preset"] = "Default" if str(out["dlss_preset"]).lower() == "default" else str(out["dlss_preset"]).upper()
    out["hdr_contrast"] = int(_num(out["hdr_contrast"], 0, 200, "HDR Contrast"))
    out["hdr_saturation"] = int(_num(out["hdr_saturation"], 0, 200, "HDR Saturation"))
    out["hdr_middle_gray"] = int(_num(out["hdr_middle_gray"], 10, 100, "Middle Gray"))
    peak = int(_num(out["hdr_peak"], 400, 2000, "Peak Luminance"))
    out["hdr_peak"] = int(round(peak / 50.0)) * 50
    out.update(skin.clean(out))
    return out


def dlss_out_size(width, height, mode):
    """The size DLSS upscale makes of a picture (VE's factors), even numbers."""
    factor = DLSS_FACTORS[mode]
    return max(int(round(width * factor)) // 2 * 2, 2), max(int(round(height * factor)) // 2 * 2, 2)


def fast_hdr_on(ve, mode):
    """Is Fast HDR doing the conversion for this render? (the tick, or the engine choice in HDR mode)"""
    return bool(ve.get("fast_hdr")) if mode != "hdr" else ve.get("hdr_engine") == "fast"


_sha_cache = {}


def sha256_of(path):
    path = Path(path)
    key = (str(path), path.stat().st_size, path.stat().st_mtime_ns)
    if key in _sha_cache:
        return _sha_cache[key]
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    value = digest.hexdigest().upper()
    _sha_cache.clear()
    _sha_cache[key] = value
    return value


# ---- which files are on this PC (no GPU, no imports) ----

def _native_dir():
    return Path(__file__).resolve().parent / "native"


def worker_path():
    """Our built NGX worker: Morpho's data folder first, then the built copy shipped with the source."""
    for folder in (_native_dir(), _native_dir() / "build", VE_DIR):
        candidate = folder / WORKER_NAME
        if candidate.is_file():
            return candidate
    return None


def hdr_python():
    """Morpho's own Python 3.12 with NVIDIA TrueHDR (made by Download), or this process when it is new enough
    and already has the package."""
    own = VE_DIR / "hdr-env" / "Scripts" / "python.exe"
    if own.is_file():
        return own
    if sys.version_info >= (3, 12):
        site = next((Path(p) for p in sys.path if (Path(p) / "nvvfx").is_dir()), None)
        if site is not None:
            return Path(sys.executable)
    return None


_driver_cache = {}


def driver_support(refresh=False):
    """What the NVIDIA driver offers on this card, from our worker's --check (a driver question only: no
    frames, no work on the card). -> {"card": name, "dlss": word, "neural": word}; word is yes, driver
    (needs a newer NVIDIA driver), card (this card cannot), os, no, or unknown (no worker / no answer)."""
    worker = worker_path()
    key = str(worker)
    if not refresh and key in _driver_cache:
        return _driver_cache[key]
    answer = {"card": "", "dlss": "unknown", "neural": "unknown"}
    if worker is not None:
        try:
            VE_DIR.mkdir(parents=True, exist_ok=True)
            out = subprocess.run([str(worker), "--check", "--ve-dir", str(VE_DIR)], capture_output=True, text=True,
                                 timeout=60, creationflags=NO_WINDOW)
            for line in out.stdout.splitlines():
                name, _, value = line.partition("=")
                if name in answer and value:
                    answer[name] = value.strip()
        except Exception:
            pass
    _driver_cache.clear()
    _driver_cache[key] = answer
    return answer


NEURAL_WHY = {
    "driver": "Your NVIDIA driver does not offer Neural DLSS yet. It lights up here when NVIDIA's driver brings it.",
    "card": "NVIDIA's driver does not offer Neural DLSS on this graphics card.",
    "os": "Neural DLSS needs a newer Windows.",
    "no": "NVIDIA's driver does not offer Neural DLSS on this PC.",
    "unknown": "Morpho could not ask the NVIDIA driver about Neural DLSS on this PC.",
}
DLSS_WHY = {
    "driver": "DLSS needs a newer NVIDIA driver on this PC.",
    "card": "DLSS needs an NVIDIA RTX graphics card.",
    "os": "DLSS needs a newer Windows.",
    "no": "NVIDIA's driver does not offer DLSS on this PC.",
    "unknown": "Morpho could not ask the NVIDIA driver about DLSS on this PC.",
}


def download_status(refresh=False):
    """What the three steps need and what is missing: file checks plus one driver question (no frames)."""
    dlss = VE_DIR / "nvngx_dlss.dll"
    worker = worker_path()
    dlss_file = dlss.is_file() and dlss.stat().st_size == DLSS_DLL_SIZE and sha256_of(dlss) == DLSS_DLL_SHA256
    driver = driver_support(refresh)
    python = hdr_python()
    files = {
        "worker": {"name": WORKER_NAME, "ready": worker is not None, "path": str(worker) if worker else None},
        "dlss": {"name": "nvngx_dlss.dll", "ready": dlss_file, "path": str(dlss) if dlss.is_file() else None},
        "hdr_python": {"name": "Python 3.12 with NVIDIA TrueHDR", "ready": python is not None,
                       "path": str(python) if python else None},
    }
    neural = worker is not None and driver["neural"] == "yes"
    dlss_ready = worker is not None and dlss_file and driver["dlss"] == "yes"
    hdr_ready = python is not None
    why = {
        "neural": "" if neural else (NEURAL_WHY["unknown"] if worker is None else NEURAL_WHY.get(driver["neural"], NEURAL_WHY["no"])),
        # Without NVIDIA's DLSS file the driver cannot answer for DLSS, so only the download is missing then.
        "dlss": "" if dlss_ready or not dlss_file else (DLSS_WHY["unknown"] if worker is None else DLSS_WHY.get(driver["dlss"], DLSS_WHY["no"])),
        "fast_hdr": "",
    }
    # Only what a download can fix counts as missing; Neural DLSS comes with the driver, never with Download.
    needs_download = (not dlss_file) or (not hdr_ready)
    return {"dir": str(VE_DIR).replace("\\", "/"), "files": files, "driver": driver, "why": why,
            "neural": neural, "dlss": dlss_ready, "fast_hdr": hdr_ready, "needs_download": needs_download,
            "ready": not needs_download, "consent": CONSENT}


def missing_sentence(ve, mode):
    """One plain sentence when a ticked step cannot run here, else ''."""
    status = download_status()
    if ve.get("neural") and not status["neural"]:
        return "Neural DLSS: " + (status["why"]["neural"] or NEURAL_WHY["no"])
    if ve.get("dlss") and not status["dlss"]:
        return status["why"]["dlss"] or "Bigger with DLSS needs its one-time download (button in step 04 Quality)."
    if fast_hdr_on(ve, mode) and not status["fast_hdr"]:
        return "Fast HDR needs its one-time download (button in step 04 Quality)."
    return ""


# ---- already HDR? (the same probe idea as Iris's grade/media.py, without counting every frame) ----

def _ffprobe():
    """WanGP's own ffprobe first (it is not on everybody's PATH), then the one beside ffmpeg, then PATH."""
    try:
        from shared.utils.video_decode import resolve_media_binary
        found = resolve_media_binary("ffprobe")
        if found:
            return str(found)
    except Exception:
        pass
    try:
        from .area_refine import _ffmpeg
        for name in ("ffprobe.exe", "ffprobe"):
            sibling = Path(_ffmpeg()).with_name(name)
            if sibling.is_file():
                return str(sibling)
    except Exception:
        pass
    return shutil.which("ffprobe") or "ffprobe"


def is_hdr(path):
    try:
        out = subprocess.run([_ffprobe(), "-v", "error", "-select_streams", "v:0", "-show_entries",
                              "stream=color_transfer", "-of", "json", str(path)],
                             capture_output=True, text=True, timeout=30, creationflags=NO_WINDOW)
        data = json.loads(out.stdout or "{}")
        transfer = str((data.get("streams") or [{}])[0].get("color_transfer") or "")
        return transfer in ("smpte2084", "arib-std-b67")
    except Exception:
        return False


# ---- download (only ever called after the person presses Download and agrees) ----

class VeDownloadError(Exception):
    pass


def _fetch(url, target, tell, cancelled):
    import urllib.request
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_suffix(target.suffix + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "Crisalida-Morpho"})
    with urllib.request.urlopen(request, timeout=120) as response, open(partial, "wb") as handle:
        total = int(response.headers.get("Content-Length") or 0)
        done = 0
        while True:
            if cancelled():
                raise VeDownloadError("Download stopped.")
            chunk = response.read(1 << 20)
            if not chunk:
                break
            handle.write(chunk)
            done += len(chunk)
            if total:
                tell(done / total, f"Downloading: {target.name}")
    os.replace(partial, target)
    return target


def _python312(tell):
    """A Python 3.12 on this PC, as a command list, or None."""
    candidates = []
    launcher = shutil.which("py")
    if launcher:
        candidates.append([launcher, "-3.12"])
    for exe in ("python3.12", "python"):
        found = shutil.which(exe)
        if found:
            candidates.append([found])
    for candidate in candidates:
        try:
            probe = subprocess.run(candidate + ["-c", "import sys; print(sys.version_info[:2])"],
                                   capture_output=True, text=True, timeout=60, creationflags=NO_WINDOW)
        except Exception:
            continue
        if probe.returncode == 0 and "(3, 12)" in probe.stdout:
            return candidate
    return None


def download_all(tell=lambda share, text: None, cancelled=lambda: False):
    """Fetch every missing NVIDIA file into VE_DIR from NVIDIA's own sources, verifying the DLSS file's hash.
    -> a plain report dict. Called only from the Download button, after consent. Never touches the plugin."""
    VE_DIR.mkdir(parents=True, exist_ok=True)
    done, notes = [], []

    dlss = VE_DIR / "nvngx_dlss.dll"
    if not (dlss.is_file() and sha256_of(dlss) == DLSS_DLL_SHA256):
        part = VE_DIR / "nvngx_dlss.download"
        try:
            tell(0.02, "Downloading DLSS from NVIDIA (about 60 MB)")
            _fetch(DLSS_DLL_URL, part, lambda share, text: tell(0.02 + 0.2 * share, "Downloading DLSS from NVIDIA (about 60 MB)"),
                   cancelled)
            if part.stat().st_size != DLSS_DLL_SIZE or sha256_of(part) != DLSS_DLL_SHA256:
                raise VeDownloadError("The DLSS file did not match NVIDIA's published file, so it was not used.")
            os.replace(part, dlss)
            done.append("DLSS (NVIDIA's DLSS kit 310.9.16)")
        except Exception as error:
            notes.append(f"DLSS: {error}")
        finally:
            part.unlink(missing_ok=True)
            part.with_suffix(part.suffix + ".part").unlink(missing_ok=True)

    if hdr_python() is None:
        env = VE_DIR / "hdr-env"
        try:
            base = _python312(tell)
            if base is None:
                raise VeDownloadError("Fast HDR needs Python 3.12 on this PC (NVIDIA's TrueHDR only runs there). "
                                      "Install Python 3.12 from python.org, then press Download again.")
            tell(0.25, "Making Morpho's own Python for Fast HDR")
            made = subprocess.run(base + ["-m", "venv", str(env)], capture_output=True, text=True, timeout=600,
                                  creationflags=NO_WINDOW)
            if made.returncode != 0:
                raise VeDownloadError("Morpho's own Python folder for Fast HDR could not be made.")
            python = env / "Scripts" / "python.exe"
            tell(0.35, "Downloading NVIDIA TrueHDR (about 870 MB, a few minutes)")
            installed = subprocess.run([str(python), "-m", "pip", "install", "--disable-pip-version-check",
                                        "--only-binary", ":all:", "--extra-index-url", NVIDIA_INDEX] + HDR_PACKAGES,
                                       capture_output=True, text=True, timeout=3600, creationflags=NO_WINDOW)
            if installed.returncode != 0:
                raise VeDownloadError("NVIDIA TrueHDR could not be installed into Morpho's folder. "
                                      "Check the internet connection and press Download again.")
            tell(0.9, "Checking that TrueHDR reaches the graphics card")
            tested = subprocess.run([str(python), "-c", "import nvvfx, cupy; cupy.cuda.runtime.getDeviceCount()"],
                                    capture_output=True, text=True, timeout=300, creationflags=NO_WINDOW)
            if tested.returncode != 0:
                raise VeDownloadError("NVIDIA TrueHDR was installed but could not reach the graphics card.")
            done.append("Fast HDR (NVIDIA TrueHDR)")
        except Exception as error:
            if env.is_dir() and not (env / "Scripts" / "python.exe").is_file():
                shutil.rmtree(env, ignore_errors=True)
            if isinstance(error, VeDownloadError) and env.is_dir():
                shutil.rmtree(env, ignore_errors=True)
            notes.append(f"Fast HDR: {error}")
    return {"done": done, "notes": notes, "status": download_status(refresh=True)}


# ---- the custom mask: VE's channel meaning, as float RGBA rows for the worker ----

def mask_pictures(path, width, height):
    """The custom mask picture -> (float32 RGBA bytes, width, height) at the frame size.
    R drives intensity, G tone, B structure; a grey picture drives all three (VE's meaning)."""
    import cv2
    import numpy as np
    image = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if image is None:
        raise ValueError("That mask picture could not be read.")
    if image.ndim == 2:
        image = cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    if image.shape[2] == 4:
        image = cv2.cvtColor(image, cv2.COLOR_BGRA2BGR)
    image = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
    if image.dtype == np.uint16:
        picture = image.astype(np.float32) / 65535.0
    else:
        picture = image.astype(np.float32) / 255.0
    grey = np.allclose(picture[:, :, 0], picture[:, :, 1]) and np.allclose(picture[:, :, 1], picture[:, :, 2])
    if grey:
        picture = np.repeat(picture[:, :, :1], 3, axis=2)
    if (picture.shape[1], picture.shape[0]) != (width, height):
        picture = cv2.resize(picture, (width, height), interpolation=cv2.INTER_LINEAR)
    rgba = np.dstack([picture, np.ones((height, width), np.float32)])
    return np.ascontiguousarray(rgba, dtype=np.float32).tobytes(), width, height


# ---- motion and depth, prepared by the runner and handed to the worker as files ----

FLOW_PRESETS = {"high": "MEDIUM", "medium": "FAST", "low": "ULTRAFAST"}


def motion_file(clip, quality, tell=lambda text: None):
    """Per-frame motion vectors at the clip's size, as a raw float32 file the worker reads (x, y per pixel).

    Each vector points from where a pixel is now to where it was in the previous frame, in pixels (the
    direction DLSS reads). OpenCV's DIS optical flow; Optical Flow Quality picks its preset like VE's knob.
    The first frame has no previous frame, so its vectors are zero."""
    import cv2
    import numpy as np
    info_path = Path(clip)
    cap = cv2.VideoCapture(str(info_path))
    width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    tag = hashlib.sha1(f"{info_path}|{info_path.stat().st_mtime_ns}|{quality}".encode()).hexdigest()[:10]
    target = VE_DIR / "work" / f"{info_path.stem[:40]}_{tag}_motion.f32"
    target.parent.mkdir(parents=True, exist_ok=True)
    preset = getattr(cv2, "DISOPTICAL_FLOW_PRESET_" + FLOW_PRESETS.get(quality, "MEDIUM"))
    estimator = cv2.DISOpticalFlow_create(preset)
    previous, written = None, 0
    with open(target, "wb") as handle:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            grey = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            # calc(now, before): now(x) matches before(x + flow), so flow points from now to before.
            flow = np.zeros((height, width, 2), np.float32) if previous is None else estimator.calc(grey, previous, None)
            handle.write(np.ascontiguousarray(flow, dtype=np.float32).tobytes())
            previous, written = grey, written + 1
            if written % 24 == 0:
                tell(f"working out motion, frame {written}")
    cap.release()
    if not written:
        raise ValueError("That clip has no frames to work on.")
    return target, width, height, written


def depth_file(record, clip, resolution, tell):
    """Depth pictures for one shot, from WanGP's Depth Anything v2 vitl model (the same one Iris uses),
    run inside WanGP's process under the hub GPU turn. -> (path, width, height, inverted)
    The file holds float32 far-ness per frame (0 near .. 1 far), so DepthInverted stays 0."""
    from ..grade import masks as grade_masks
    from ..hub import gpu
    import cv2
    import numpy as np
    if grade_masks.model_file("depth_anything_v2_vitl.pth") is None and not any(
            grade_masks.model_file(name) for name in grade_masks.rules()["depth"]["files"]):
        from .runner import RefineError
        raise RefineError("Neural DLSS's depth guide needs WanGP's depth model, which is not on this PC. "
                          "Download it in WanGP (its depth model), then render again.")
    cap = cv2.VideoCapture(str(clip))
    width, height = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    scale = {"full": 1.0, "half": 0.5, "quarter": 0.25}[resolution]
    depth_w, depth_h = max(int(width * scale) // 2 * 2, 2), max(int(height * scale) // 2 * 2, 2)
    frames = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        frames.append(frame)
    cap.release()
    if not frames:
        raise ValueError("That clip has no frames to work on.")
    with gpu.turn("crisalida_refine_depth", "Crisalida Morpho depth", cancelled=lambda: bool(record.get("_stop"))):
        annotator = grade_masks._hold("depth", grade_masks._build_depth)
        raws = []
        with grade_masks._depth_inference():
            for index, frame in enumerate(frames):
                tell(f"Working out distances for Neural DLSS: frame {index + 1} of {len(frames)}")
                raw = annotator.model.infer_image(frame, 518)
                raws.append(cv2.resize(np.asarray(raw, dtype=np.float32), (depth_w, depth_h), interpolation=cv2.INTER_AREA))
    far, _norm = grade_masks.finish_depth(raws, grade_masks.rules()["depth"])
    target = VE_DIR / "work" / f"{Path(clip).stem}_{hashlib.sha1(str(clip).encode()).hexdigest()[:8]}_depth.f32"
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target, "wb") as handle:
        for picture in far:
            handle.write(np.ascontiguousarray(picture, dtype=np.float32).tobytes())
    return target, depth_w, depth_h, 0
