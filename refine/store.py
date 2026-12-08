"""Where Morpho keeps things, the first-run copy from the old plugin, and which folders the page may read.

Nothing here imports WanGP, torch, cv2 or numpy."""
from __future__ import annotations

import json
import os
import shutil
import threading
import time
from pathlib import Path

from ..hub import paths

DATA = paths.data_dir("refine")              # ~/.crisalida/refine: config.json (+ notes), _areas, _reference, _shots, _stills
UPLOADS = DATA / "uploads"
CACHE = DATA / "_cache"
MARKER = DATA / ".copied_from_old.json"
server_config: dict = {}                     # WanGP's server_config, set by start(host)

_copy_lock = threading.Lock()
_copied = threading.Event()


def _rewrite(value, old_prefixes, new_prefix):
    """Every string that points into the old plugin folder now points into Morpho's own folder."""
    if isinstance(value, dict):
        return {key: _rewrite(item, old_prefixes, new_prefix) for key, item in value.items()}
    if isinstance(value, list):
        return [_rewrite(item, old_prefixes, new_prefix) for item in value]
    if isinstance(value, str):
        for prefix in old_prefixes:
            if value.lower().startswith(prefix.lower()):
                return new_prefix + value[len(prefix):]
    return value


def _copy_tree(source: Path, target: Path):
    for root, _dirs, files in os.walk(source):
        here = target / Path(root).relative_to(source)
        here.mkdir(parents=True, exist_ok=True)
        for name in files:
            if not (here / name).exists():
                shutil.copy2(os.path.join(root, name), here / name)


def ensure_data():
    """First run only: COPY (never move) the old plugin's settings, notes and working files. Safe to call often."""
    if _copied.is_set():
        return
    with _copy_lock:
        if _copied.is_set():
            return
        old = paths.OLD["refine"]
        try:
            if not MARKER.exists() and old.is_dir() and not (DATA / "config.json").exists():
                started = time.time()
                old_text = str(old.resolve())
                prefixes = [old_text.replace("\\", "/") + "/", old_text + "\\"]
                new_prefix = str(DATA).replace("\\", "/") + "/"
                if (old / "config.json").is_file():
                    config = json.loads((old / "config.json").read_text(encoding="utf-8"))
                    (DATA / "config.json").write_text(json.dumps(_rewrite(config, prefixes, new_prefix), indent=4), encoding="utf-8")
                for folder in ("_reference", "_stills", "_shots"):
                    if (old / folder).is_dir():
                        _copy_tree(old / folder, DATA / folder)
                if (old / "_areas" / "done.json").is_file():   # the cache of finished renders (they live in WanGP's outputs)
                    (DATA / "_areas").mkdir(exist_ok=True)
                    shutil.copy2(old / "_areas" / "done.json", DATA / "_areas" / "done.json")
                MARKER.write_text(json.dumps({"from": old_text, "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                                              "seconds": round(time.time() - started, 1)}), encoding="utf-8")
                print(f"[Morpho] copied the old LTX Tiled Refine settings and notes from {old_text}")
        except Exception as error:  # never block Morpho over the copy; the old folder is untouched either way
            print(f"[Morpho] first-run copy from the old plugin skipped: {error}")
        _copied.set()


def start_copy_in_background():
    threading.Thread(target=ensure_data, name="morpho-first-run-copy", daemon=True).start()


# ---- folders ----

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
        value = config.get(key) or "outputs"
        folder = Path(value)
        folder = folder if folder.is_absolute() else paths.APP_DIR / folder
        if folder.is_dir() and folder.resolve() not in found:
            found.append(folder.resolve())
    return found


def allowed_roots() -> list[Path]:
    return outputs_dirs() + [DATA.resolve(), paths.projects_dir("refine").resolve()]


def allowed(path) -> Path:
    """The real path of a file the page may read, or ValueError with a plain sentence."""
    if not path:
        raise ValueError("No file was given.")
    real = Path(str(path)).expanduser().resolve()
    for root in allowed_roots():
        if real == root or root in real.parents:
            if not real.is_file():
                raise FileNotFoundError(f"{real.name} is not there any more.")
            return real
    raise PermissionError("That file is outside the folders Morpho may read (WanGP's outputs, Morpho's own folder and the Refine projects folder).")
