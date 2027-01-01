"""The person's own models and LoRAs, listed the way WanGP lists them. TaoMate (taomate.py) and LTX Refine Details (ltx_own.py) share this.

An own model is a definition in WanGP's finetunes folder (made by hand or with its Finetune Creator, often from a link). Its big file is
only fetched when it is used for the first time, so a model that is not on this PC yet belongs in the list too.
A LoRA is any .safetensors or .sft file in the LoRA folder of that model family, also inside folders and linked folders.
Importing this file needs no WanGP."""
from __future__ import annotations

import glob
import os
from pathlib import Path


def wgp():
    from ..hub.presets import _wangp_runtime
    return _wangp_runtime()


def is_own(definition) -> bool:
    return Path(str((definition or {}).get("path") or "").replace("\\", "/")).parent.name.casefold() == "finetunes"


def models(fits, family, stock, here, usual=None) -> tuple[list[dict], list[dict]]:
    """-> (the models that can be used, the person's own ones of the same family that cannot).
    fits(base, definition), here(models) -> {model: bool}. Of WanGP's own models only the stock one is listed when it is not on this PC."""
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
                good.append({"id": model, "name": name, "own": own})
            elif own and base.startswith(family):
                other.append({"id": model, "name": name})
        except Exception:
            continue
    there = here([item["id"] for item in good])
    good = [dict(item, here=bool(there.get(item["id"]))) for item in good]
    good = [item for item in good if item["here"] or item["own"] or item["id"] == stock]
    return sorted(good, key=lambda item: (not item["here"], item["id"] != usual)), other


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
