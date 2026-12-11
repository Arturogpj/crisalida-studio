"""Where the grade tool keeps things, its presets, and which files the page may name.

Nothing here imports WanGP, torch, cv2 or numpy."""
from __future__ import annotations

import json
import os
import re
import shutil
from pathlib import Path

from ..hub import paths

DATA = paths.data_dir("grade")          # ~/.crisalida/grade  (CRISALIDA_HOME overrides ~/.crisalida)
UPLOADS = DATA / "uploads"              # what the page sends: frames, edited stills, clips
JOBS = DATA / "jobs"                    # one folder per job: the frame, the guide clip, logs
RESULTS = DATA / "results"              # finished edits and re-rendered shots
MATTES = DATA / "mattes"                # mask and depth files, named by their sha256; never cleaned by the tool
CLICKS = DATA / "clicks"                # the picture of a selection while the person clicks (working copies, cleaned after 7 days)
PRESETS = Path(__file__).resolve().parent / "presets"

VIDEO_EXTENSIONS = (".mp4", ".mov", ".mkv", ".webm", ".m4v")
IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp")
server_config: dict = {}                # WanGP's server_config, set by start(host)


# ---- presets (every number of a job lives in grade/presets, so it can be corrected without code) ----

def preset(name: str) -> dict:
    """grade/presets/<name>.json, read fresh each time (a corrected preset counts at the next job)."""
    return json.loads((PRESETS / f"{name}.json").read_text(encoding="utf-8"))


def text(name: str) -> str:
    return (PRESETS / name).read_text(encoding="utf-8").strip("\r\n")


def light_rules() -> list:
    """[[pattern, glow], ...] from presets/light_words.json (empty if the file is missing or broken: the words then go as typed)."""
    try:
        return [[str(p), str(g)] for p, g in preset("light_words")["rules"]]
    except Exception:
        return []


def light_words(words: str) -> tuple[str, list]:
    """The word rule of the frame edit: a named light source (candle, lamp, torch, fire, neon, sun, window...) is turned into the
    glow it gives, because the image model paints any named source into the picture. -> (words, [[what was written, what
    is sent], ...]). ai.js's lightWords() does the same with the same rules."""
    text, changes = str(words or ""), []
    for pattern, glow in light_rules():
        try:
            rx = re.compile(pattern, re.IGNORECASE)
        except re.error:
            continue
        def swap(match, glow=glow):
            said = match.group(1) if match.re.groups and match.group(1) else ""
            out = re.sub(r"\{1\|([^}]*)\}", lambda m: said if said.strip() else m.group(1), glow)
            changes.append([match.group(0).strip(), re.sub(r"\s+", " ", out).strip()])
            return out
        text = rx.sub(swap, text)
    return re.sub(r"\s+", " ", text).strip(), changes


def _images(n: int) -> str:
    """'image 2', 'images 2 and 3', 'images 2, 3 and 4' for n reference pictures."""
    names = [str(i) for i in range(2, 2 + n)]
    return "image 2" if n == 1 else "images " + ", ".join(names[:-1]) + " and " + names[-1]


def caption_guide() -> str:
    """The [SYSTEM] part of Ideogram 4.6's own image-to-image magic prompt, as WanGP ships it."""
    folder = app_dir()
    source = folder / "models" / "ideogram4" / "magic_prompt_system_prompts" / "v4_6_image_to_image.txt" if folder else None
    if source is None or not source.is_file():
        raise FileNotFoundError("Ideogram's guide for writing prompts is not in this WanGP.")
    whole = source.read_text(encoding="utf-8")
    part = whole.split("[SYSTEM]", 1)[-1]
    return re.split(r"\n\[[A-Z]+\]\s*\n", part, maxsplit=1)[0].strip()


def edit_words(words: str, reference=False, major: bool = False) -> str:
    """The whole prompt of a frame edit: the person's words (after the light-source rule) inside frame_edit_prompt.txt,
    or, for a major edit (clothes, objects), the words as they are inside frame_edit_change_prompt.txt.
    ai.js's editWords() builds the same text from the templates and rules that /status hands it."""
    words = re.sub(r"\s+", " ", str(words or "")).strip()
    count = int(reference) if not isinstance(reference, bool) else (1 if reference else 0)
    if major:
        said = text("frame_edit_change_prompt.txt").replace("{words}", words.rstrip("."))
        if count:
            said += f" {_images(count)[0].upper()}{_images(count)[1:]} {'is a reference' if count == 1 else 'are references'}: take from {'it' if count == 1 else 'them'} only what the words ask for."
        return said
    words = light_words(words)[0].rstrip(".")
    template = text("frame_edit_prompt.txt")
    extra = text("frame_edit_reference.txt").replace("image 2", _images(count)).replace("its palette", "their palette" if count > 1 else "its palette") if count else ""
    return template.replace("{words}", words).replace("{reference}", extra)


# ---- WanGP's folders ----

def app_dir() -> Path | None:
    return paths.APP_DIR


def outputs_dirs() -> list[Path]:
    """WanGP's outputs folder(s): save_path and image_save_path from its config, relative to the app folder."""
    if paths.APP_DIR is None:
        return []
    config = server_config or {}
    if not config:
        try:
            config = json.loads((paths.APP_DIR / "wgp_config.json").read_text(encoding="utf-8"))
        except Exception:
            config = {}
    found = []
    for key in ("save_path", "image_save_path"):
        folder = Path(config.get(key) or "outputs")
        folder = folder if folder.is_absolute() else paths.APP_DIR / folder
        if folder.is_dir() and folder.resolve() not in found:
            found.append(folder.resolve())
    return found


def missing_files(names) -> list[str]:
    """Which of the model files a job needs are not on this PC (paths relative to WanGP's app folder)."""
    if paths.APP_DIR is None:
        return list(names or [])
    return [name for name in names or [] if not (paths.APP_DIR / name).is_file()]


def ffmpeg(tool: str = "ffmpeg") -> str:
    """ffmpeg / ffprobe: WanGP's own copy first, then the one on PATH."""
    try:
        from shared.utils.video_decode import resolve_media_binary  # inside WanGP
        found = resolve_media_binary(tool)
        if found:
            return found
    except Exception:
        pass
    for app in [paths.APP_DIR, Path("C:/pinokio/api/wan.git/app")]:
        if app is not None:
            exe = Path(app) / "ffmpeg_bins" / f"{tool}.exe"
            if exe.is_file():
                return str(exe)
    return shutil.which(tool) or tool


# ---- which files the page may name ----

def _inside(real: Path, roots) -> bool:
    return any(real == root or root in real.parents for root in roots)


def read_roots() -> list[Path]:
    """Folders a job may READ a source clip from: ours, WanGP's outputs, and Morpho's uploads (the hub's clip list shows them)."""
    roots = [DATA.resolve()] + outputs_dirs()
    morpho = paths.HOME / "refine"
    for folder in (morpho / "uploads", morpho / "_stills"):
        if folder.is_dir():
            roots.append(folder.resolve())
    return roots


def file_roots() -> list[Path]:
    """Folders GET /api/grade/file may serve: ours and WanGP's outputs."""
    return [DATA.resolve()] + outputs_dirs()


def _check(path, roots, what: str, kinds) -> Path:
    if not path or not isinstance(path, str):
        raise ValueError(f"No {what} was given.")
    if "\x00" in path or len(path) > 1024:
        raise ValueError(f"That {what} is not a file name.")
    real = Path(path).expanduser()
    if not real.is_absolute():
        raise PermissionError(f"That {what} is outside the folders this tool may read.")
    real = real.resolve()
    if not _inside(real, roots):
        raise PermissionError(f"That {what} is outside the folders this tool may read.")
    if kinds and real.suffix.lower() not in kinds:
        raise ValueError(f"That {what} is not a {'picture' if kinds == IMAGE_EXTENSIONS else 'video'} this tool takes.")
    if not real.is_file():
        raise FileNotFoundError(f"{real.name} is not there any more.")
    return real


def our_picture(path, what="picture") -> Path:
    """A picture the page uploaded (frames, edited stills, references): only from our own folder."""
    return _check(path, [DATA.resolve()], what, IMAGE_EXTENSIONS)


def source_clip(path) -> Path:
    return _check(path, read_roots(), "clip", VIDEO_EXTENSIONS)


def servable(path) -> Path:
    return _check(path, file_roots(), "file", None)


def matte_file(digest) -> Path:
    """The mask file with this name (64 small hex letters), only from the mattes folder."""
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("That is not the name of a mask file.")
    real = MATTES / digest
    if not real.is_file():
        raise FileNotFoundError("That mask file is not on this computer.")
    return real


def safe_name(name, fallback: str) -> tuple[str, str]:
    stem, ext = os.path.splitext(os.path.basename(str(name or "")))
    stem = re.sub(r"[^A-Za-z0-9 ._()-]+", "_", stem).strip(" ._")[:80] or fallback
    return stem, ext.lower()


def unique(folder: Path, stem: str, ext: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    target, index = folder / f"{stem}{ext}", 2
    while target.exists() or target.with_name(target.name + ".part").exists():
        target = folder / f"{stem}_{index}{ext}"
        index += 1
    return target
