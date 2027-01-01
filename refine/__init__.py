"""Morpho (Refine): the LTX Tiled Refine engine, its job runner and its REST, inside the Crisálida hub plugin.

Contract with the hub (see the suite README):
    init(host)                    hub plugin __init__: the old plugin's request_component / request_global calls
    start(host)                   hub setup_ui: applies the LTX patches (unless the old plugin is still switched on)
    session(host, api_session)    hub tab constructor: WanGP's live session, used by the runner
    post_ui_setup(host, comps)    hub post_ui_setup: the old main-form accordion + preset install
    status()                      {"ok", "detail", "version", "port"}
    router                        FastAPI APIRouter, mounted at /api/refine

Importing this package needs no WanGP, torch, cv2 or gradio."""
from __future__ import annotations

from ..hub import paths

OLD_PLUGIN_ID = "wan2gp-ltx-tiled-refine"
VERSION = "1.17.1"   # the engine is LTX Tiled Refine 1.7.2; 1.8.0 = Morpho's page; 1.9.0 = the finish steps (DLSS, Fast HDR, Neural DLSS); 1.10.0 = Speed (Fast in 2 Phases, or Full); 1.11.0 = TaoMate (moving shots, detail from photos); 1.12.0 = Real skin; 1.13.0 = Real skin you see at normal size, with fine lines and freckles; 1.14.0 = every skin slider moves only its own thing, and Sharpness makes the skin of the video itself crisper; 1.15.0 = ten skins, and the face net; 1.16.0 = Real skin starts soft; 1.17.0 = Real skin needs no onnxruntime (WanGP stopped bringing it), and a person's own models and LoRAs for LTX and TaoMate; 1.17.1 = Morpho says why an own model does not work

_state = {"started": False, "patched": False, "old_on": False, "error": None}


def _old_on(host) -> bool:
    return paths.old_plugin_enabled("refine", getattr(host, "server_config", None))


def init(host) -> None:
    if _old_on(host):
        return
    from .main_form import init as request
    request(host)


def start(host) -> None:
    """Called once from the hub's setup_ui. Returns fast: the first-run copy runs in the background."""
    from . import store
    store.server_config = dict(getattr(host, "server_config", None) or {})
    _state["started"] = True
    if _old_on(host):
        _state["old_on"] = True
        print("[Morpho] the old LTX Tiled Refine plugin is still switched on: Morpho does not patch LTX and does not render")
        return
    store.start_copy_in_background()
    try:
        from .ltx_tiled import apply_patches
        apply_patches()   # idempotent, and it stands aside if another copy already wrapped LTX2.generate
        _state["patched"] = True
    except Exception as error:
        import traceback
        traceback.print_exc()
        _state["error"] = str(error)


def session(host, api_session) -> None:
    if _old_on(host):
        return
    from . import runner
    runner._live["api_session"] = api_session


def post_ui_setup(host, components: dict) -> dict:
    if _old_on(host):
        return {}
    from .main_form import post_ui_setup as setup
    return setup(host, components)


def status() -> dict:
    if _state["old_on"]:
        return {"ok": False, "detail": "The old LTX Tiled Refine plugin is still switched on in WanGP, so Morpho stays off.",
                "version": VERSION, "port": None}
    if _state["error"]:
        return {"ok": False, "detail": f"Morpho could not prepare LTX: {_state['error']}", "version": VERSION, "port": None}
    if not paths.INSIDE_WANGP:
        return {"ok": True, "detail": "Preview without WanGP: renders are simulated and nothing is written.", "version": VERSION, "port": None}
    if not _state["patched"]:
        return {"ok": False, "detail": "Morpho has not started yet.", "version": VERSION, "port": None}
    return {"ok": True, "detail": "Ready to refine.", "version": VERSION, "port": None}


from .api import router  # noqa: E402  (light: FastAPI only)
