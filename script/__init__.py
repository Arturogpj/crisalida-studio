"""Calliope (Script): the WanGP bridge of the Crisalida Studio hub. Replaces the old Holy Script plugin ("holy-script").

Same MCP server on 127.0.0.1:7866 and the same /holy/* routes as the old plugin, but no Gradio tab, no tunnel and no
public address: only the hub talks to it (its server-side proxy, Host 127.0.0.1:7866, no Origin header).

The hub plugin calls, in WanGP's order:
    start(host)                    from setup_ui: checks the old plugin, returns at once
    session(host, api_session)     from the hub tab's constructor: starts the MCP server (the moment the old plugin did)
    status()                       for the hub page

Importing this package needs neither WanGP nor uvicorn: everything heavy is imported inside functions.
"""

OLD_PLUGIN_ID = "holy-script"


def _paths():
    from ..hub import paths

    return paths


def start(host) -> None:
    """Note the setup. Does nothing while the old plugin is still on (two copies would fight over :7866)."""
    from . import bridge

    paths = _paths()
    server_config = getattr(host, "server_config", None)
    server_config = server_config if isinstance(server_config, dict) else None
    if paths.old_plugin_enabled("script", server_config):
        bridge.mark_old_plugin()
        return
    if paths.APP_DIR is None:
        bridge.mark_error("WanGP's app folder was not found")
        return
    bridge.configure(app_dir=paths.APP_DIR, data_dir=paths.data_dir("script"), server_config=server_config)
    bridge.start_soon()


def session(host, api_session) -> None:
    """WanGP's UI is built: start the MCP server now (it builds its own API session, like `wgp.py --mcp`)."""
    from . import bridge

    bridge.ensure_started()


def status() -> dict:
    """{"ok": bool, "detail": "one plain sentence", "version": "x.y.z", "port": int | None}"""
    from . import bridge

    return bridge.status()
