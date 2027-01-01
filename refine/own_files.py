"""The person's own models and LoRAs, listed the way WanGP lists them. TaoMate (taomate.py) and LTX Refine Details (ltx_own.py) share this.

An own model is a definition in WanGP's finetunes folder (made by hand or with its Finetune Creator, often from a link). Its big file is
only fetched when it is used for the first time, so a model that is not on this PC yet belongs in the list too.
When such a definition has a mistake, WanGP leaves it out and only says so in its own window; trouble() says it on Morpho's page.
A LoRA is any .safetensors or .sft file in the LoRA folder of that model family, also inside folders and linked folders.
Importing this file needs no WanGP."""
from __future__ import annotations

import glob
import json
import os
from pathlib import Path

from ..hub import paths


def wgp():
    from ..hub.presets import _wangp_runtime
    return _wangp_runtime()


def _folder(definition) -> str:
    return Path(str((definition or {}).get("path") or "").replace("\\", "/")).parent.name.casefold()


def _links(definition) -> list[str]:
    """The model files a definition names. One bare name there means "the same files as that other model": nothing to look for."""
    links = (definition or {}).get("URLs")
    return [str(link) for link in links if str(link or "").strip()] if isinstance(links, list) else []


def _on_disk(link) -> bool:
    return "://" not in link


def is_own(definition) -> bool:
    """In WanGP's finetunes folder, or put between WanGP's own ones in defaults: those all come from WanGP's maker."""
    place = _folder(definition)
    return place == "finetunes" or (place == "defaults" and any("deepbeepmeep/" not in link.lower() for link in _links(definition)))


def lost(definition) -> str:
    """The first file a definition names when all of them should be on this PC and none is. '' when all is well."""
    links = _links(definition)
    if not links or not all(map(_on_disk, links)):
        return ""
    try:
        from shared.utils.files_locator import get_local_model_filename as find      # WanGP's own search, in every models folder the person has set
    except ImportError:
        def find(link):
            return link if any((root / link).is_file() for root in (Path(paths.APP_DIR or ".") / "ckpts", Path(paths.APP_DIR or "."))) else None
    return "" if any(find(link) for link in links) else links[0]


def models(fits, family, stock, here, usual=None, why=lambda base, definition: "") -> tuple[list[dict], list[dict]]:
    """-> (the models that can be used, the person's own ones of the same family that cannot).
    fits(base, definition), here(models) -> {model: bool}, why(base, definition) -> why it does not fit. Of WanGP's own models only the stock one is listed when it is not on this PC."""
    app = wgp()
    good, other = [], []
    for model in list(getattr(app, "displayed_model_types", None) or []):
        try:
            definition, base = app.get_model_def(model) or {}, str(app.get_base_model_type(model) or "")
            own = is_own(definition)
            try:
                name = str(app.get_model_name(model))
            except Exception:
                name = model
            if fits(base, definition):
                if not (own and lost(definition)):             # trouble() says that its file is not there
                    good.append({"id": model, "name": name, "own": own})
            elif base.startswith(family) and (_folder(definition) == "finetunes" or own and all(map(_on_disk, _links(definition)))):
                other.append({"id": model, "name": name, "why": why(base, definition)})
        except Exception:
            continue
    there = here([item["id"] for item in good])
    good = [dict(item, here=bool(there.get(item["id"]))) for item in good]
    good = [item for item in good if item["here"] or item["own"] or item["id"] == stock]
    return sorted(good, key=lambda item: (not item["here"], item["id"] != usual)), other


SLASHES = "In the path to your model, write / instead of \\. Then restart WanGP."
AGAIN = "Restart WanGP, because it has not read this file yet."


def model_folder() -> Path | None:
    return Path(paths.APP_DIR) / "finetunes" if paths.INSIDE_WANGP and paths.APP_DIR is not None else None


def _mistake(text) -> tuple[dict, str]:
    try:
        model = json.loads(text)
    except json.JSONDecodeError as error:
        if "\\" in error.msg:
            return {}, SLASHES
        if "BOM" in error.msg:
            return {}, "Save it again as plain UTF-8 (Notepad: Save as, Encoding, UTF-8). Then restart WanGP."
        return {}, f"There is a typing mistake in line {error.lineno} or just before it. Often it is a comma or a quotation mark."
    model = model.get("model") if isinstance(model, dict) else None
    if not isinstance(model, dict):
        return {}, "It is not written the way WanGP needs it. In WanGP, make it with the Finetune Creator, next to the list of models."
    return model, ""


def _unknown(model, name, known, handlers) -> str:
    """WanGP hides a model when it does not know its architecture."""
    kind = model.get("architecture") or name
    if handlers is None or handlers.get(kind) is not None:
        return ""
    real = (known.get(kind) or {}).get("architecture")
    if real and handlers.get(real) is not None:                 # the name of a model, and not of an architecture: an easy mistake, the files in defaults are named like that
        extra = (known.get(kind) or {}).get("ltx2_pipeline")
        return f'Write "architecture": "{real}"' + (f' and "ltx2_pipeline": "{extra}"' if extra and model.get("ltx2_pipeline") != extra else "") + ". Then restart WanGP."
    return f'WanGP does not know the architecture "{kind}". For LTX 2.5 it is ltx2_25_22B, and for MiniMax H3 it is minimax_h3_ref2va_pruned.'


def _why(path, known, handlers) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return "Save it again as plain UTF-8 (Notepad: Save as, Encoding, UTF-8). Then restart WanGP."
    model, wrong = _mistake(text)
    if wrong:
        return wrong
    name = path.name[:-5]
    wrong = _unknown(model, name, known, handlers)
    if wrong:
        return wrong
    missing = lost(model)
    if missing:
        return SLASHES if any(ord(sign) < 32 for sign in missing) else f"The model file is not there: {missing}"
    read = known.get(name)
    if read is None or any(key in model and model[key] != read.get(key) for key in ("URLs", "architecture", "ltx2_pipeline")):
        return AGAIN
    return ""


def trouble() -> list[dict]:
    """The person's own definitions that do not show up, and why: [{"file", "why"}]."""
    app, folder = wgp(), model_folder()
    if app is None or folder is None:
        return []
    known, handlers, out = getattr(app, "models_def", None) or {}, getattr(app, "model_types_handlers", None), []

    def add(path, why):
        if why:
            out.append({"file": path.name, "why": why})
    for path in sorted(folder.glob("*")) if folder.is_dir() else []:
        try:
            if path.name.lower().endswith(".json.txt"):
                add(path, "Its real name ends in .json.txt, because Windows hides the last part. Take the .txt away, then restart WanGP.")
            elif path.name.endswith(".json"):
                add(path, _why(path, known, handlers))
        except OSError:
            continue
    for path in sorted((folder.parent / "defaults").glob("*.json")):      # people put theirs there too; WanGP's own ones are left alone
        read = known.get(path.name[:-5])
        try:
            if read is None or (is_own(read) and _folder(read) == "defaults" and any(map(_on_disk, _links(read)))):
                add(path, _why(path, known, handlers))
        except OSError:
            continue
    for place_ in (folder.parent / "defaults" / "finetunes", folder.parent / "ckpts" / "finetunes", folder.parent / "models" / "finetunes", folder.parent.parent / "finetunes"):
        for path in sorted(place_.glob("*.json")) if place_.is_dir() else []:
            add(path, "It is in the wrong folder. Move it to the folder you see here, then restart WanGP.")
    return out


def lora_folder(model) -> Path | None:
    """WanGP's LoRA folder for this model, wherever the person has put it (the LoRAs root in WanGP's settings)."""
    app = wgp()
    try:
        return Path(app.get_lora_dir(model)) if app is not None else None
    except Exception:
        return None


def place(folder) -> str:
    """The folder as the page shows it, so people see where a LoRA has to be."""
    return os.path.abspath(folder).replace("\\", "/") if folder is not None else ""


def loras(folder, hidden=lambda name: False) -> list[str]:
    """Like WanGP's own list: names relative to the folder, with / between folders."""
    if folder is None or not Path(folder).is_dir():
        return []
    found = set()
    for end in ("*.safetensors", "*.sft"):
        for path in glob.iglob(os.path.join(glob.escape(str(folder)), "**", end), recursive=True):
            if os.path.isfile(path) and not hidden(os.path.basename(path)):
                found.add(os.path.relpath(path, folder).replace("\\", "/"))
    return sorted(found, key=str.casefold)


def lora_name(value) -> str:
    """A name from the page: never a way out of the LoRA folder."""
    name = str(value or "").strip().replace("\\", "/")
    return name.rpartition("/")[2] if name.startswith("/") or ":" in name or ".." in name.split("/") else name
