"""LTX Refine Details with the person's own model and one LoRA of their own (step 4, "More settings").

Nothing changes until something is picked: the stock Distilled model with only the Refine Details LoRA, and the same names for finished
pictures. Refine Details was trained for LTX 2.5 and Morpho uses its 8 quick steps, so an own model must be made from LTX 2.5 Distilled.
LTX's own HDR keeps its own recipe. The settings are in config.json ("ltx"). Importing this file needs no WanGP."""
from __future__ import annotations

import hashlib
import json

from ..hub import paths
from . import own_files

STOCK = "ltx2_25_22B_distilled"
BASE = "ltx2_25_22B"
DEFAULTS = {"model": "", "lora": "", "lora_strength": 1.0}
DEMO_LORA = "ltx2.5-CQ-enhancer-lora-V2.safetensors"      # what the preview shows


def _helper(name) -> bool:
    """WanGP's own helper LoRAs in the same folder: each has its own job (Refine Details itself, HDR, the speed LoRA), so they are no look to add."""
    name = name.lower()
    return name.startswith("ltx-2") and ("-ic-lora-" in name or "-distilled-lora-" in name)


def _here(models) -> dict:
    from ..hub.presets import model_states
    return {model: state == "available" for model, state in model_states(models).items()}


def _why(base, definition) -> str:
    if base == BASE:
        return 'WanGP reads it as the full LTX 2.5 model. Was it made from Distilled? Then write "ltx2_pipeline": "distilled" under "model" in its file, and restart WanGP.'
    return "It is made from another LTX. Morpho needs one made from LTX 2.5 Distilled."


def models() -> tuple[list[dict], list[dict]]:
    """(usable, own ones that do not fit): [{"id", "name", "here", "own"}], the stock one first."""
    if own_files.wgp() is None:
        return ([{"id": STOCK, "name": "LTX-2 2.5 Distilled 22B", "here": True, "own": False}] if not paths.INSIDE_WANGP else []), []
    good, other = own_files.models(lambda base, definition: base == BASE and definition.get("ltx2_pipeline") == "distilled", "ltx2", STOCK, _here, why=_why)
    return sorted(good, key=lambda item: item["id"] != STOCK), other


def loras() -> list[str]:
    if not paths.INSIDE_WANGP:
        return [DEMO_LORA]
    return own_files.loras(own_files.lora_folder(STOCK), _helper)


def clean(raw, base=None) -> dict:
    out = dict(DEFAULTS, **{key: value for key, value in (base or {}).items() if key in DEFAULTS})
    for key, value in (raw or {}).items():
        if key == "lora_strength":
            try:
                value = round(float(value), 2)
            except (TypeError, ValueError):
                raise ValueError("The LoRA strength must be a number.")
            if not 0 <= value <= 2:
                raise ValueError("The LoRA strength goes from 0 to 2.")
        elif key == "lora":
            value = own_files.lora_name(value)
        elif key == "model":
            value = str(value or "")
        else:
            continue
        out[key] = value
    return out


def saved() -> dict:
    from .ltx_tiled import _load_config
    kept = _load_config().get("ltx")
    try:
        return clean(kept if isinstance(kept, dict) else None)
    except ValueError:
        return dict(DEFAULTS)


def resolved(settings, listed=None, files=None) -> dict:
    """The settings with what is really there: a model or a LoRA that is gone is left out."""
    listed = models()[0] if listed is None else listed
    files = loras() if files is None else files
    return dict(settings, model=settings["model"] if settings["model"] in {item["id"] for item in listed} else STOCK,
                lora=settings["lora"] if settings["lora"] in files else "")


def dress(job, use) -> dict:
    """Puts the picked model and LoRA into a Refine Details job."""
    if use:
        job["model_type"] = use["model"]
        if use["lora"] and use["lora_strength"]:
            job["activated_loras"] = [*job["activated_loras"], use["lora"]]
            job["loras_multipliers"] = f"{job['loras_multipliers']} {use['lora_strength']:g}"
    return job


def key_part(use) -> str:
    """Added to the name of a finished picture. '' for the usual recipe, so what was finished before is still found."""
    lora = use and use["lora"] and use["lora_strength"]
    if not use or (use["model"] == STOCK and not lora):
        return ""
    return "_" + hashlib.sha1(json.dumps([use["model"], use["lora"] if lora else "", use["lora_strength"] if lora else 0]).encode("utf-8")).hexdigest()[:8]
