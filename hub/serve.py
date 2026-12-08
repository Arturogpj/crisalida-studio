"""The hub on its own loopback port (127.0.0.1:7868): a fixed address for the command line, whatever port WanGP got today.

Also the preview: the same hub with no WanGP at all, for looking at the pages (see tools/preview.py in the working folder).
"""
from __future__ import annotations

import os
import socket
import threading

PORT = int(os.environ.get("CRISALIDA_PORT") or 7868)
_local: dict = {"server": None, "detail": "Not started."}


def _busy(port: int) -> bool:
    with socket.socket() as probe:
        probe.settimeout(0.3)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def start_local(backends: dict | None = None, port: int = PORT) -> None:
    """Serve the hub on 127.0.0.1:<port> in a background thread. Never raises: without it only the command line is missing."""
    if _local["server"] is not None:
        return
    if _busy(port):
        _local["detail"] = f"Port {port} is taken, so the command line cannot reach the studio."
        print(f"[Crisalida Studio] {_local['detail']}")
        return
    try:
        import uvicorn

        from .app import HOSTED, create_app
        app = create_app(backends, hosts=(f"127.0.0.1:{port}", f"localhost:{port}"), sites=HOSTED)
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False, lifespan="off"))
        threading.Thread(target=server.run, name="crisalida-hub", daemon=True).start()
        _local.update(server=server, detail=f"http://127.0.0.1:{port}/")
    except Exception as error:
        _local["detail"] = f"The command-line address could not start: {error}"
        print(f"[Crisalida Studio] {_local['detail']}")


def status() -> dict:
    return {"ok": _local["server"] is not None, "detail": _local["detail"]}


def preview(port: int = 7870, backends: dict | None = None) -> None:
    """Run the hub alone, in the foreground. WanGP is not touched; the bridges are off unless CRISALIDA_SCRIPT_BRIDGE /
    CRISALIDA_SCORE_BRIDGE name stand-ins."""
    import uvicorn

    from . import sidecar
    from .app import create_app
    os.environ["CRISALIDA_AI_URL"] = f"http://127.0.0.1:{port}/api/hub/ai/v1/"
    sidecar.start()
    print(f"[Crisalida Studio] preview on http://127.0.0.1:{port}/  (helper: {sidecar.status()['detail']})")
    uvicorn.run(create_app(backends, hosts=(f"127.0.0.1:{port}", f"localhost:{port}")), host="127.0.0.1", port=port, log_level="warning")
