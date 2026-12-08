"""Where things live. Import this instead of building paths by hand.

    from ..hub import paths            # inside the plugin package
    paths.data_dir("score")            # ~/.crisalida/score/   (created)
    paths.OLD["score"]                 # the old holy-music plugin folder (may not exist)
    paths.APP_DIR                      # WanGP's app folder (None when previewing without WanGP)
"""
from __future__ import annotations

import os
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent          # .../crisalida-studio
WEB_DIR = PLUGIN_DIR / "web"
SIDECAR_DIR = PLUGIN_DIR / "sidecar"

# State that must survive plugin updates. CRISALIDA_HOME overrides it (used by the preview and by tests).
HOME = Path(os.environ.get("CRISALIDA_HOME") or (Path.home() / ".crisalida"))


def _find_app_dir() -> Path | None:
    """WanGP's app folder: the plugin sits in <app>/plugins/<id>/ when installed; CRISALIDA_WANGP_APP points at it otherwise."""
    env = os.environ.get("CRISALIDA_WANGP_APP")
    if env and Path(env, "wgp.py").is_file():
        return Path(env).resolve()
    candidate = PLUGIN_DIR.parent.parent
    return candidate if (candidate / "wgp.py").is_file() else None


APP_DIR = _find_app_dir()
INSIDE_WANGP = APP_DIR is not None and PLUGIN_DIR.parent == (APP_DIR / "plugins")

# The three plugins this one replaces: read-only sources for the first-run copy of keys, config and notes.
# (grade replaces no old plugin: never call OLD["grade"] or old_plugin_enabled("grade").)
_OLD_IDS = {"script": "holy-script", "score": "holy-music", "refine": "wan2gp-ltx-tiled-refine"}
OLD = {tool: ((APP_DIR / "plugins" / pid) if APP_DIR else Path("__no_wangp__") / pid) for tool, pid in _OLD_IDS.items()}


def data_dir(*parts: str) -> Path:
    """A folder under ~/.crisalida/, created on demand."""
    path = HOME.joinpath(*parts)
    path.mkdir(parents=True, exist_ok=True)
    return path


def projects_dir(tool: str | None = None) -> Path:
    """Where project files are saved: Documents/Crisalida Studio/Projects[/Script|Score|Refine|Grade]. Changeable in ~/.crisalida/hub.json."""
    import json
    root = None
    try:
        root = json.loads((HOME / "hub.json").read_text(encoding="utf-8")).get("projects_dir")
    except Exception:
        pass
    base = Path(root).expanduser() if root else Path.home() / "Documents" / "Crisalida Studio" / "Projects"
    path = base / {"script": "Script", "score": "Score", "refine": "Refine", "grade": "Grade"}[tool] if tool else base
    path.mkdir(parents=True, exist_ok=True)
    return path


def old_plugin_enabled(tool: str, server_config: dict | None) -> bool:
    """True when the plugin this tool replaces is still switched on in WanGP."""
    return _OLD_IDS[tool] in ((server_config or {}).get("enabled_plugins") or [])
