"""The grade tool's backend: the AI half of the colour page (one frame repainted in words by Ideogram 4.6, one shot re-rendered
from its edited first frame by LTX with the Ripple LoRA), its job runner and its REST, inside the Crisalida hub plugin.

The grading itself runs in the browser (web/grade/); this package only does what needs the models inside WanGP.

Contract with the hub (see the suite README):
    start(host)                   hub setup_ui: remembers WanGP's settings (where its outputs are)
    session(host, api_session)    hub tab constructor: WanGP's live session, used by the runner
    status()                      {"ok", "detail", "version", "port", "wangp", "frame_edit", "regrade",
                                   "masks": {"click", "follow", "depth", "detail"}}
    router                        FastAPI APIRouter, mounted at /api/grade

Importing this package needs no WanGP, torch, cv2, numpy or gradio."""
from __future__ import annotations

from ..hub import paths

VERSION = "0.1.0"


def start(host) -> None:
    from . import store
    store.server_config = dict(getattr(host, "server_config", None) or {})


def session(host, api_session) -> None:
    from . import runner
    runner._live["api_session"] = api_session


def status() -> dict:
    """What the AI half can do here, in one plain sentence. Never raises, never touches a GPU."""
    base = {"version": VERSION, "port": None, "wangp": paths.INSIDE_WANGP, "frame_edit": False, "regrade": False,
            "masks": {"click": False, "follow": False, "depth": False, "detail": ""}}
    try:
        from . import masks
        base["masks"] = masks.availability()
    except Exception as error:  # a broken preset must not take the page down
        base["masks"] = {"click": False, "follow": False, "depth": False, "detail": f"The mask tools could not read their settings: {error}"}
    try:
        from . import runner, store
        if not paths.INSIDE_WANGP:
            return dict(base, ok=True, detail="WanGP is not running here, so the AI cannot repaint a frame or re-render a shot. "
                                              "Grading works as usual.")
        ready, why = runner.wangp_ready()
        image_missing = store.missing_files(store.preset("frame_edit").get("needs_files"))
        ripple_missing = store.missing_files(store.preset("regrade").get("needs_files"))
        frame_edit, regrade = ready and not image_missing, ready and not ripple_missing
        if not ready:
            detail = why
        elif frame_edit and regrade:
            detail = "Ready: the AI can repaint a frame and re-render a shot."
        elif frame_edit:
            detail = "The AI can repaint a frame. Re-rendering a shot needs the Ripple LoRA, which is not on this PC."
        elif regrade:
            detail = "The AI can re-render a shot. Repainting a frame needs the Ideogram 4.6 image model, which is not on this PC."
        else:
            detail = "The AI models this needs (Ideogram 4.6, Ripple) are not on this PC."
        return dict(base, ok=True, detail=detail, frame_edit=frame_edit, regrade=regrade)
    except Exception as error:  # a broken preset must not take the page down
        return dict(base, ok=False, detail=f"The AI half could not read its settings: {error}")


from .api import router  # noqa: E402  (light: FastAPI only)
