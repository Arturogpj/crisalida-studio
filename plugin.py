"""Crisálida Studio: one WanGP plugin for the three tools (Calliope, Euterpe, Morpho) and the hub that holds them.

What WanGP sees: ONE tab and ONE web app, mounted on WanGP's own address under /crisalida/. Because the pages live on the same
address as WanGP, there is no address to copy and nothing to pair: start WanGP and the studio is there.

This file only wires things together. Each tool's own code lives in its package (script/, score/, refine/) and is called at the
moments WanGP calls a plugin:

    init(host)                    while the plugin object is made   (ask WanGP for components / globals)
    start(host)                   in setup_ui                       (start bridges, apply patches)
    session(host, api_session)    when the tab is built             (WanGP's live session)
    post_ui_setup(host, comps)    after WanGP's form exists         (extra controls in the main form)
    status()                      any time                          ({"ok", "detail", "version", "port"})

A tool that fails to load never takes the others down: its error is shown on the hub page instead.
"""
from __future__ import annotations

import importlib
import json
import sys
import traceback

import gradio as gr

from shared.utils.plugins import WAN2GPPlugin

from .hub import paths, serve, sidecar
from .hub.app import TOOLS, VERSION, create_app

WEB_PATH = "/crisalida"
TAB_ID = "crisalida_studio"


def _brand() -> dict:
    for folder in (paths.WEB_DIR / "shared", paths.PLUGIN_DIR.parent.parent / "shared"):
        try:
            return json.loads((folder / "brand.json").read_text(encoding="utf-8"))
        except Exception:
            continue
    return {}


def _server_config() -> dict | None:
    """WanGP's live settings. Plugins are made before WanGP hands its globals out, so read it where it already is."""
    for name in ("__main__", "wgp"):
        config = getattr(sys.modules.get(name), "server_config", None)
        if isinstance(config, dict):
            return config
    try:
        return json.loads((paths.APP_DIR / "wgp_config.json").read_text(encoding="utf-8"))
    except Exception:
        return None


class _Failed:
    """Stands in for a tool whose code did not load, so the hub can say why."""

    def __init__(self, tool: str, error: BaseException):
        self.detail = f"{tool} did not load: {type(error).__name__}: {error}"

    def status(self) -> dict:
        return {"ok": False, "detail": self.detail, "version": "", "port": None}


class CrisalidaStudioPlugin(WAN2GPPlugin):
    def __init__(self):
        super().__init__()
        suite = _brand().get("suite", {})
        self.name = suite.get("name") or "Crisálida Studio"
        self.version = VERSION
        self.description = "Calliope (script), Euterpe (score) and Morpho (refine) by Crisálida Pictures, in one place on WanGP's own address."
        self.server_config = _server_config()
        self.backends: dict = {}
        for tool in TOOLS:
            try:
                self.backends[tool] = importlib.import_module(f"{__package__}.{tool}")
            except Exception as error:
                traceback.print_exc()
                self.backends[tool] = _Failed(tool, error)
        self._each("init")

    def _each(self, hook: str, *args) -> None:
        for tool, module in self.backends.items():
            call = getattr(module, hook, None)
            if not callable(call):
                continue
            try:
                call(self, *args)
            except Exception:
                print(f"[Crisalida Studio] {tool}.{hook} failed:")
                traceback.print_exc()

    def setup_ui(self):
        self._each("start")
        # Neither helper may stop the tab and the pages from being registered: each failure is printed and shown on the hub page.
        for what, begin in (("the AI helper", sidecar.start),
                            ("the command line's door", lambda: serve.start_local(self.backends))):  # the same hub on 127.0.0.1:7868
            try:
                begin()
            except Exception:
                print(f"[Crisalida Studio] {what} did not start:")
                traceback.print_exc()
        self.add_tab(tab_id=TAB_ID, label=self.name, component_constructor=self.create_tab)
        self.register_web_app(WEB_PATH, self.create_web_app)

    def create_web_app(self):
        return create_app(self.backends)

    def create_tab(self, api_session):
        self._each("session", api_session)
        # data-src: WanGP's navigation loads the page when its tab is first shown and tells it when the tab is hidden.
        gr.HTML(f"""<div class="wangp-addon-web-view">
  <iframe data-src=".{WEB_PATH}/?embedded=1" title="{self.name}" allow="fullscreen; clipboard-read; clipboard-write; autoplay"
          style="width:100%;height:calc(100vh - 150px);min-height:640px;border:0;background:#000"></iframe>
</div>
""", padding=False)

    def post_ui_setup(self, components: dict) -> dict:
        self._each("post_ui_setup", components)
        return {}

    def on_tab_select(self, state):
        pass

    def on_tab_deselect(self, state):
        pass

    def on_model_change(self, state, model_type):
        self._each("on_model_change", state, model_type)
