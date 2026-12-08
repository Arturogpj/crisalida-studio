"""Euterpe (Score): the WanGP bridge of the Crisalida Studio hub. Replaces the old Holy Score plugin ("holy-music").

The hub plugin calls start(host) once from WanGP's setup_ui, asks status() for the hub page and key() for the pairing
key its proxy adds to every request to the bridge (127.0.0.1:7867, the /music/* routes the Euterpe page uses).

Importing this package needs neither WanGP nor uvicorn: everything heavy is imported inside functions.
"""

OLD_PLUGIN_ID = "holy-music"


def _paths():
    from ..hub import paths

    return paths


def start(host) -> None:
    """Start the bridge in a background thread. Returns at once. Does nothing while the old plugin is still on."""
    from . import bridge

    paths = _paths()
    server_config = getattr(host, "server_config", None)
    if paths.old_plugin_enabled("score", server_config if isinstance(server_config, dict) else None):
        bridge._state["old_plugin"] = True  # two copies would fight over the same port and patch WanGP twice
        return
    if paths.APP_DIR is None:
        bridge._state["api"] = "error: WanGP's app folder was not found"
        return
    bridge.start(paths.APP_DIR, paths.OLD["score"])


def status() -> dict:
    """{"ok": bool, "detail": "one plain sentence", "version": "x.y.z", "port": int | None}"""
    from . import bridge

    return bridge.status()


def key() -> str:
    """The pairing key the bridge expects (X-Holy-Music-Key). Copied once from the old plugin's key file, so it stays the same."""
    from . import bridge

    if bridge._key_file is None:  # asked before start(): the key lives in ~/.crisalida/score/ and needs no WanGP
        paths = _paths()
        bridge.configure(app_dir=paths.APP_DIR, first_run_copy_from=paths.OLD["score"])
    return bridge._pairing_key()
