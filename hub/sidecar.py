"""The Node side-process: Marty (the script assistant), the WanGP relay, Euterpe's AI and the command-line relay.

It is the apps' own, already proven server code (holy-script2/dev-api.mjs + api/*.mjs, holy-music/api/llm.js, the helper inside
scripts/holy-cli.mjs) packed into ONE file, sidecar/server.mjs, by sidecar/build.mjs. Nothing is ported or rewritten, so the answers
are the same as on the old sites. It listens on this PC only, on three free ports this module picks, and it stops when WanGP stops.

Keys for the AI services are read from ~/.crisalida/secrets.env (KEY=value lines). They never reach a page.
"""
from __future__ import annotations

import atexit
import os
import secrets as _secrets
import shutil
import socket
import subprocess
import threading
import time

from . import ai, paths

ORIGIN = "http://crisalida.hub"   # what the hub presents to the command-line relay in the name of its own pages
_KEYS = ("OPENROUTER_API_KEY", "NVIDIA_API_KEY", "GEMINI_API_KEY", "JINA_API_KEY")
_lock = threading.Lock()
_state: dict = {"proc": None, "ports": {}, "token": "", "detail": "Not started.", "node": ""}


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def _find_node() -> str:
    found = os.environ.get("CRISALIDA_NODE") or shutil.which("node")
    if found:
        return found
    for guess in (r"C:\pinokio\bin\miniconda\node.exe", r"C:\Program Files\nodejs\node.exe", "/usr/local/bin/node", "/opt/homebrew/bin/node"):
        if os.path.isfile(guess):
            return guess
    try:  # the copy that comes with the plugin's requirements.txt, for PCs that have no Node of their own
        import nodejs_wheel
        folder = os.path.dirname(nodejs_wheel.__file__)
        for guess in (os.path.join(folder, "node.exe"), os.path.join(folder, "bin", "node")):
            if os.path.isfile(guess):
                return guess
    except ImportError:
        pass
    return ""


def read_secrets() -> dict:
    """KEY=value lines of ~/.crisalida/secrets.env; only the names the side-process knows are passed on."""
    found = {}
    try:
        for line in (paths.HOME / "secrets.env").read_text(encoding="utf-8").splitlines():
            key, sep, value = line.strip().partition("=")
            if sep and key.strip() in _KEYS and value.strip():
                found[key.strip()] = value.strip().strip('"').strip("'")
    except OSError:
        pass
    return found


def start() -> None:
    """Start it once; safe to call again. Never raises: the studio works without it, minus the AI helpers and the command line."""
    with _lock:
        if _state["proc"] is not None and _state["proc"].poll() is None:
            return
        script = paths.SIDECAR_DIR / "server.mjs"
        node = _find_node()
        if not script.is_file():
            _state["detail"] = "The helper process is not built (sidecar/server.mjs is missing)."
            return
        if not node:
            _state["detail"] = "Node.js was not found, so the AI helpers and the command line are off."
            return
        ports = {name: _free_port() for name in ("chat", "llm", "cli")}
        token = _secrets.token_hex(24)
        keys = read_secrets()
        env = {**os.environ, **keys, "API_PORT": str(ports["chat"]), "CRISALIDA_LLM_PORT": str(ports["llm"]), "CRISALIDA_CLI_PORT": str(ports["cli"]),
               "CRISALIDA_AI_URL": ai.gateway_base(), "CRISALIDA_CLI_TOKEN": token, "CRISALIDA_CLI_ORIGIN": ORIGIN, "CRISALIDA_PARENT_PID": str(os.getpid())}
        log = (paths.data_dir("logs") / "sidecar.log").open("ab")
        try:
            proc = subprocess.Popen([node, str(script)], cwd=str(paths.SIDECAR_DIR), env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except OSError as error:
            _state["detail"] = f"The helper process could not start: {error}"
            return
        _state.update(proc=proc, ports=ports, token=token, node=node,
                      detail="Running." if keys else "Running, but no AI keys are set (see ~/.crisalida/secrets.env), so the built-in AI will not answer.")
        atexit.register(stop)


def stop() -> None:
    proc = _state.get("proc")
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            proc.kill()
    _state["proc"] = None


def running() -> bool:
    proc = _state.get("proc")
    return proc is not None and proc.poll() is None


def port(name: str) -> int | None:
    return _state["ports"].get(name) if running() else None


def token() -> str:
    return _state["token"]


def status() -> dict:
    if _state.get("proc") is not None and not running():
        return {"ok": False, "detail": "The helper process stopped. See ~/.crisalida/logs/sidecar.log; restart WanGP to start it again."}
    return {"ok": running(), "detail": _state["detail"]}


def wait_ready(seconds: float = 8.0) -> bool:
    """True once all three ports answer (used by the preview and by tests)."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        if not running():
            return False
        try:
            for number in _state["ports"].values():
                socket.create_connection(("127.0.0.1", number), timeout=0.3).close()
            return True
        except OSError:
            time.sleep(0.15)
    return False
