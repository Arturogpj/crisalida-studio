"""Calliope's render presets and WanGP's saved settings are the same files.

WanGP keeps what a person saves in its "Settings" list as <name>.json inside the LoRA folder of that model family
(loras/minimax_h3/My look.json). These routes list, write and remove those files, so a preset made in one place is in the other.

    GET    /api/hub/wangp-presets?models=a,b        the saved settings of those models' families
    POST   /api/hub/wangp-presets                   {name, settings, from?: {model, file}}   make, change, rename or move one
    DELETE /api/hub/wangp-presets?model=a&file=x.json

Rules: only the settings Calliope shows are read or written (FIELDS), everything else in a file stays as WanGP wrote it (its prompt
too, which is never sent to the page). A new preset never takes the place of a file that is there. Before a file is changed or
removed, the old one is copied to ~/.crisalida/backups/wangp-presets/.
LoRA-only presets (.lset) and bundles with media (.zip) are WanGP's own and are left alone: they are not a whole recipe.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from . import paths

FIELDS = ("model_type", "resolution", "video_length", "num_inference_steps", "sample_solver", "guidance_scale", "flow_shift", "seed",
          "guidance_phases", "image_refs_relative_size", "sliding_window_size", "sliding_window_overlap", "spatial_upsampling",
          "skip_steps_cache_type", "skip_steps_multiplier", "skip_steps_start_step_perc", "activated_loras", "loras_multipliers")
SUFFIXES = (".json", ".lset", ".zip")          # the kinds WanGP shows in one list: a name is used once across them
_H3 = "minimax_h3_ref2va_pruned"
_RESERVED = re.compile(r"^(con|prn|aux|nul|com\d|lpt\d)$", re.IGNORECASE)
_BACKUPS_KEPT = 200
_lock = threading.Lock()


def _wangp(name: str):
    """Something from WanGP's main module, read where it already is. None when the hub runs alone."""
    if not paths.INSIDE_WANGP:
        return None
    for module in ("__main__", "wgp"):
        found = getattr(sys.modules.get(module), name, None)
        if found is not None:
            return found
    return None


def folder_of(model: str) -> Path | None:
    """The LoRA folder of a model's family, or None for a model nobody knows."""
    model = str(model or "").strip()
    if not model:
        return None
    ask = _wangp("get_lora_dir")
    if ask is None:
        if paths.INSIDE_WANGP or not model.startswith("minimax_h3"):
            return None
        folder = paths.data_dir("loras", "minimax_h3")      # the preview and the tests: a sandbox, never WanGP's folder
        return folder
    for name in (model, _H3 if model.startswith("minimax_h3") else None):      # a finetune this WanGP no longer has: its family
        if name:
            try:
                return Path(ask(name)).resolve()
            except Exception:
                continue
    return None


def clean_name(name: str) -> str:
    """The name as a file name: what WanGP's own sanitize_file_name and its Settings list remove, and what Windows refuses."""
    name = "".join(" " if ord(c) < 32 or c in '/\\*:|?<>"' else c for c in str(name or "")).replace("─", "")
    for suffix in SUFFIXES:
        if name.lower().endswith(suffix):
            name = name[: -len(suffix)]
    name = re.sub(r"\s+", " ", name).strip(" .")[:100].strip(" .")
    return f"{name} preset" if _RESERVED.match(name) else name


def _file_in(folder: Path, file: str) -> Path:
    """A preset file directly inside the folder, by its exact name. Nothing else can be reached."""
    file = str(file or "")
    if not file.lower().endswith(".json") or Path(file).name != file or re.search(r'[<>:"/\\|?*\x00-\x1f]', file):
        raise HTTPException(400, "That is not a preset file.")
    return folder / file


def _read(path: Path) -> dict | None:
    """The settings in a file; None when it is not a saved-settings file (other JSON can sit in the same folder)."""
    try:
        if path.stat().st_size > 4_000_000:
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) and isinstance(data.get("model_type"), str) and data["model_type"] else None


def _item(path: Path, data: dict) -> dict:
    return {"folder": path.parent.name, "file": path.name, "name": path.stem, "settings": {k: data[k] for k in FIELDS if k in data}}


def _backup(path: Path) -> None:
    folder = paths.data_dir("backups", "wangp-presets")
    shutil.copy2(path, folder / f"{path.stem}.{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(2)}.json")
    copies = sorted(folder.glob("*.json"), key=lambda p: p.stat().st_mtime)
    for stale in copies[:-_BACKUPS_KEPT]:
        stale.unlink(missing_ok=True)


def _same(a: Path, b: Path) -> bool:
    return os.path.normcase(a) == os.path.normcase(b)


def _free(folder: Path, name: str, mine: Path | None) -> Path:
    """<name>.json, numbered when WanGP's list already has that name (mine = the file being renamed, which is no clash)."""
    used = {p.stem.casefold() for p in folder.iterdir()
            if p.suffix.lower() in SUFFIXES and not (mine is not None and _same(p, mine))}
    for n in range(1, 1000):
        stem = name if n == 1 else f"{name} {n}"
        if stem.casefold() not in used:
            return folder / f"{stem}.json"
    raise HTTPException(409, "That name is used too many times.")


_STATUS_NAMES = {0: "missing", 1: "partial", 2: "available"}


def _wangp_runtime():
    """WanGP's live module (it holds the model definitions and the dropdown folder checks). None outside WanGP."""
    if not paths.INSIDE_WANGP:
        return None
    for name in ("__main__", "wgp"):
        mod = sys.modules.get(name)
        if mod is not None and hasattr(mod, "_get_dropdown_deps"):
            return mod
    return None


def model_states(models: list[str]) -> dict[str, str]:
    """Is each model on this PC? 'available', 'partial', 'missing', or 'unknown' (WanGP not running here / old WanGP).
    Uses WanGP's own folder check, the same one its model list colours (shared.model_downloads)."""
    out = {m: "unknown" for m in dict.fromkeys(m for m in models if m)}
    if not out:
        return out
    try:
        mod = _wangp_runtime()
        if mod is None:
            return out
        dropdowns = sys.modules.get("shared.model_dropdowns")
        if dropdowns is None:
            import importlib
            dropdowns = importlib.import_module("shared.model_dropdowns")
        deps = mod._get_dropdown_deps()
        for model in out:
            try:
                out[model] = _STATUS_NAMES.get(int(dropdowns.get_model_download_status(deps, model)), "unknown")
            except Exception:
                pass
    except Exception:
        pass
    return out


def usual_model() -> str | None:
    """The model the person used last in WanGP (or the last minimax model it remembers), so the two built-in
    Calliope presets can carry it instead of a hard-coded model nobody has."""
    if not paths.INSIDE_WANGP:
        return None
    config = None
    try:
        config = _wangp("server_config")
    except Exception:
        config = None
    if not isinstance(config, dict):
        config = None
        try:
            if paths.APP_DIR is not None:
                config = json.loads((Path(paths.APP_DIR) / "wgp_config.json").read_text(encoding="utf-8"))
        except Exception:
            config = None
    if not isinstance(config, dict):
        return None
    seen = []
    if isinstance(config.get("last_model_type"), str):
        seen.append(config["last_model_type"])
    for key in ("last_model_per_type", "last_model_per_family", "last_model_per_output_filter"):
        value = config.get(key)
        if isinstance(value, dict):
            seen.extend(v for v in value.values() if isinstance(v, str))
    for model in dict.fromkeys(seen):
        if model.startswith("minimax") and folder_of(model) is not None:
            return model
    return None


def listing(models: list[str]) -> dict:
    families, folders = {}, {}
    for model in dict.fromkeys(models):
        folder = folder_of(model)
        if folder is not None and folder.is_dir():
            families[model] = folder.name
            folders[folder.name] = folder
    found = []
    for folder in folders.values():
        for path in sorted(folder.glob("*.json"), key=lambda p: p.name.casefold()):
            data = _read(path)
            if data is not None:
                found.append(_item(path, data))
    wanted = [m for m in models if m]
    return {"families": families, "presets": found, "model_states": model_states(wanted), "usual_model": usual_model()}


def save(name: str, settings: dict, source: dict | None) -> dict:
    changes = {k: v for k, v in settings.items() if k in FIELDS}
    model = changes.get("model_type")
    if not isinstance(model, str) or not model:
        raise HTTPException(400, "The preset has no model.")
    folder = folder_of(model)
    if folder is None:
        raise HTTPException(422, f"WanGP does not know the model {model}.")
    stem = clean_name(name)
    if not stem:
        raise HTTPException(400, "The preset needs a name.")
    with _lock:
        old, data = None, None
        if source:
            home = folder_of(source.get("model"))
            if home is not None:
                old = _file_in(home, source.get("file"))
                data = _read(old)
                if data is None:
                    if old.exists():
                        raise HTTPException(409, "WanGP's copy of that preset cannot be read, so it was left as it is.")
                    old = None
        if data is None:
            data = {"type": "WanGP settings, saved by Calliope"}
            version = _wangp("settings_version")
            if isinstance(version, (int, float)):
                data["settings_version"] = version
        elif data.get("model_type") != model:      # these describe the model the file had before
            data.pop("base_model_type", None)
            data.pop("model_filename", None)
        for key, value in changes.items():
            if value is None:                      # "the model's own default"
                data.pop(key, None)
            else:
                data[key] = value
        target = _free(folder, stem, old)
        if old is not None:
            _backup(old)
        part = target.with_name(f"{target.name}.{secrets.token_hex(4)}.part")
        try:
            part.write_text(json.dumps(data, indent=4), encoding="utf-8")
            if old is not None and _same(old, target) and old.name != target.name:
                os.rename(old, target)             # only capitals changed: Windows keeps the old spelling otherwise
            os.replace(part, target)
        finally:
            part.unlink(missing_ok=True)
        if old is not None and not _same(old, target):
            old.unlink(missing_ok=True)
        return _item(target, data)


def remove(model: str, file: str) -> None:
    folder = folder_of(model)
    if folder is None:
        raise HTTPException(422, f"WanGP does not know the model {model}.")
    with _lock:
        path = _file_in(folder, file)
        if not path.is_file():
            return
        if _read(path) is None:
            raise HTTPException(400, "That is not a preset file.")
        _backup(path)
        path.unlink()


def mount(app: FastAPI) -> None:
    @app.get("/api/hub/wangp-presets")
    def presets_list(models: str = ""):
        wanted = [m.strip() for m in models.split(",") if m.strip()][:50]
        return JSONResponse(listing(wanted or [_H3]), headers={"Cache-Control": "no-store"})

    @app.get("/api/hub/wangp-models")
    def wangp_models(models: str = ""):
        """Whether each model is on this PC (available / partial / missing / unknown) and the person's usual model."""
        wanted = [m.strip() for m in models.split(",") if m.strip()][:80]
        return JSONResponse({"usual_model": usual_model(), "model_states": model_states(wanted)},
                            headers={"Cache-Control": "no-store"})

    @app.post("/api/hub/wangp-presets")
    async def presets_save(request: Request):
        raw = await request.body()
        if len(raw) > 262_144:
            raise HTTPException(413, "Too large for a preset.")
        try:
            body = json.loads(raw)
        except ValueError:
            raise HTTPException(400, "Not JSON.")
        if not isinstance(body, dict) or not isinstance(body.get("settings"), dict) or not isinstance(body.get("from"), (dict, type(None))):
            raise HTTPException(400, "Not a preset.")
        return await run_in_threadpool(save, body.get("name"), body["settings"], body.get("from"))

    @app.delete("/api/hub/wangp-presets")
    def presets_remove(model: str, file: str):
        remove(model, file)
        return {"ok": True}
