"""The hub: ONE web app for the four tools.

WanGP mounts it on its own address under /crisalida/ (so nothing is ever pasted), and the same app is also served on
127.0.0.1:7868 for the command line. Every page uses relative addresses, so the mount point never matters.

    /                         the hub page                 /shared/...            the brand kit
    /script/ /score/ /refine/ /grade/   the four tools (static)
    /script/api/chat|wangp    Marty and the WanGP relay    (Node side-process)
    /score/api/llm            Euterpe's AI                 (Node side-process)
    /api/hub/ai               the studio's one AI choice   (ai.py)
    /api/hub/marty            Marty's panel in Euterpe, Morpho and Iris (one answer from that choice)
    /bridge/script/...        -> Calliope's bridge on 127.0.0.1:7866
    /bridge/score/...         -> Euterpe's bridge on 127.0.0.1:7867 (the pairing key is added here)
    /api/hub/state|files|media|kv|cli|reveal
    /api/hub/wangp-presets    Calliope's presets, kept as WanGP's own saved settings (presets.py)
    /api/refine/...           Morpho's own routes
    /api/grade/...            the grade tool's AI routes (frame edit, regrade)

Nothing in this file imports WanGP, torch or gradio: it also runs alone, as the preview.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from . import activity, ai, paths, presets, sidecar

VERSION = "0.1.0"
TOOLS = ("script", "score", "refine", "grade")
# The studio's own public sites. Only these exact addresses, and only on this PC's loopback listener, may call the hub from outside.
HOSTED = tuple(f"https://{name}.crisalida.pictures" for name in ("studio", "calliope", "euterpe", "morpho", "iris"))

_MIME = {  # never trust the Windows registry for these: a wrong type on .js stops every page from loading
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".gif": "image/gif", ".ico": "image/x-icon", ".avif": "image/avif", ".woff2": "font/woff2", ".woff": "font/woff",
    ".ttf": "font/ttf", ".otf": "font/otf", ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg",
    ".wav": "audio/wav", ".ogg": "audio/ogg", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8",
}
_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade", "host"}
_BAD_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_HASH = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
_VERSION_EVERY_S = 600   # keep one older copy per 10 minutes of saving, not one per autosave
_VERSIONS_KEPT = 20
_lock = threading.Lock()


def _bridge(tool: str) -> str | None:
    """Where a tool's bridge listens. Alone (preview), there is none unless the preview names a stand-in: the real ones are never a default."""
    override = os.environ.get(f"CRISALIDA_{tool.upper()}_BRIDGE")
    if override:
        return override.rstrip("/")
    if not paths.INSIDE_WANGP:
        return None
    return {"script": "http://127.0.0.1:7866", "score": "http://127.0.0.1:7867"}[tool]


def _brand() -> dict:
    for folder in (paths.WEB_DIR / "shared", paths.PLUGIN_DIR.parent.parent / "shared"):
        try:
            return json.loads((folder / "brand.json").read_text(encoding="utf-8"))
        except Exception:
            continue
    return {"tools": {}}


def _shared_dir() -> Path:
    """The brand kit: the deployed copy, or the source folder when running from the working tree."""
    deployed = paths.WEB_DIR / "shared"
    return deployed if (deployed / "crisalida.css").is_file() else paths.PLUGIN_DIR.parent.parent / "shared"


def _inside(root: Path, relative: str) -> Path:
    target = (root / relative).resolve()
    if root.resolve() not in (target, *target.parents):
        raise HTTPException(404)
    return target


def _static(root: Path, relative: str) -> Response:
    target = _inside(root, relative or "index.html")
    if target.is_dir():
        target = target / "index.html"
    if not target.is_file():
        raise HTTPException(404)
    # Always ask again (the answer is a quick "not changed" on this PC). Never "immutable": a rebuilt page can keep the
    # same hashed file name while its content changed, and a browser must not keep showing the old one.
    if target.name == "index.html":   # every page gets the studio's activity line (shared/activity.js), built pages too
        page = target.read_text(encoding="utf-8")
        if "shared/activity.js" not in page and "</body>" in page:
            src = "shared/activity.js" if target.parent.resolve() == paths.WEB_DIR.resolve() else "../shared/activity.js"
            page = page.replace("</body>", f'<script type="module" src="{src}"></script>\n</body>', 1)
        return Response(page, media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})
    return FileResponse(target, media_type=_MIME.get(target.suffix.lower()), headers={"Cache-Control": "no-cache"})


def _file_name(name: str, tool: str) -> str:
    name = (name or "").strip()
    allowed = set(_brand().get("tools", {}).get(tool, {}).get("opens") or []) | {".json"}
    lower = name.lower()
    if (not name or len(name) > 180 or _BAD_NAME.search(name) or name.startswith((".", "_")) or name.endswith((" ", "."))
            or not any(lower.endswith(ext) for ext in allowed)):
        raise HTTPException(400, "That file name cannot be used here.")
    return name


def _ms(path: Path) -> int:
    return int(path.stat().st_mtime * 1000)


def _keep_version(target: Path) -> None:
    """Before a file is replaced: keep the old one in _versions/, at most one per ten minutes, the last twenty."""
    folder = target.parent / "_versions"
    folder.mkdir(exist_ok=True)
    older = sorted(folder.glob(f"{target.name}.*"), key=lambda p: p.stat().st_mtime)
    if older and time.time() - older[-1].stat().st_mtime < _VERSION_EVERY_S:
        return
    shutil.copy2(target, folder / f"{target.name}.{time.strftime('%Y%m%d-%H%M%S')}")
    for stale in older[: max(0, len(older) + 1 - _VERSIONS_KEPT)]:
        stale.unlink(missing_ok=True)


async def _receive(request: Request, target: Path, limit: int) -> int:
    """Stream a request body to disk next to its destination, then swap it in whole: a half-written file never replaces a good one."""
    part = target.with_name(f"{target.name}.{secrets.token_hex(4)}.part")
    size = 0
    try:
        with part.open("wb") as out:
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(413, "That file is too large.")
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "Nothing was sent.")
        os.replace(part, target)
    finally:
        part.unlink(missing_ok=True)
    return size


class _Guard:
    """Only pages of this same address may use the hub. Other sites, sandboxed frames and (on the loopback listener) other host names
    are refused; plain links to a page and non-browser callers (the command line) pass.

    The one exception: the addresses in `sites` (the studio's own public sites), and only where `hosts` is set (the loopback listener)."""

    def __init__(self, app, hosts: tuple[str, ...] = (), sites: tuple[str, ...] = ()):
        self.app, self.hosts, self.sites = app, hosts, sites if hosts else ()

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            headers = {key.decode("latin-1"): value.decode("latin-1") for key, value in scope["headers"]}
            host, origin, site = headers.get("host", ""), headers.get("origin", ""), headers.get("sec-fetch-site", "")
            navigation = scope["method"] in ("GET", "HEAD") and headers.get("sec-fetch-mode") == "navigate"
            refused = bool(self.hosts) and host not in self.hosts
            hosted = origin in self.sites
            if not hosted:
                refused = refused or (bool(origin) and (origin == "null" or urlsplit(origin).netloc != host))
                refused = refused or (site in ("cross-site", "same-site") and not navigation)
            if refused:
                return await JSONResponse({"detail": "Refused: only the studio's own pages can use this address."}, status_code=403)(scope, receive, send)
            scope.setdefault("state", {}).update(browser=bool(site or origin), hosted=hosted)
            if hosted:
                allow = {"Access-Control-Allow-Origin": origin, "Vary": "Origin"}
                if scope["method"] == "OPTIONS" and "access-control-request-method" in headers:  # the browser asking first
                    allow.update({"Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, DELETE",
                                  "Access-Control-Allow-Headers": headers.get("access-control-request-headers", ""),
                                  "Access-Control-Allow-Private-Network": "true", "Access-Control-Max-Age": "600"})
                    return await Response(status_code=204, headers=allow)(scope, receive, send)
                allow["Access-Control-Expose-Headers"] = "*"
                extra = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in allow.items()]

                async def send_allowed(message):
                    if message["type"] == "http.response.start":
                        message = {**message, "headers": [*message.get("headers", []), *extra]}
                    await send(message)

                return await self.app(scope, receive, send_allowed)
        return await self.app(scope, receive, send)


def create_app(backends: dict | None = None, *, hosts: tuple[str, ...] = (), sites: tuple[str, ...] = ()) -> FastAPI:
    """backends: {"script": module, "score": module, "refine": module, "grade": module} as loaded by the plugin (missing ones are simply not running)."""
    backends = backends or {}
    app = FastAPI(title="Crisalida Studio", docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(_Guard, hosts=hosts, sites=sites)
    clients: dict[str, httpx.AsyncClient] = {}

    def client() -> httpx.AsyncClient:
        if "http" not in clients:  # made on first use, inside the event loop that serves this app
            clients["http"] = httpx.AsyncClient(timeout=httpx.Timeout(connect=5, read=None, write=None, pool=10), follow_redirects=False,
                                                limits=httpx.Limits(max_connections=64, max_keepalive_connections=16))
        return clients["http"]

    async def relay(request: Request, url: str, *, headers: dict | None = None, body: bytes | None = None, drop: tuple[str, ...] = ()):
        """Pass a request through to a local server and stream its answer back (Range, long polls and event streams included)."""
        sent = {k: v for k, v in request.headers.items() if k.lower() not in _HOP | {"origin", "referer", "cookie", "accept-encoding", *drop}}
        sent.update(headers or {})
        if body is not None:
            sent["content-length"] = str(len(body))
        has_body = request.method not in ("GET", "HEAD", "OPTIONS")
        content = body if body is not None else (request.stream() if has_body else None)
        if request.url.query:
            url = f"{url}?{request.url.query}"
        try:
            answer = await client().send(client().build_request(request.method, url, headers=sent, content=content), stream=True)
        except httpx.HTTPError as error:
            raise HTTPException(502, f"That part of the studio is not answering ({type(error).__name__}).")
        kept = {k: v for k, v in answer.headers.items() if k.lower() not in _HOP and not k.lower().startswith("access-control-")}
        return StreamingResponse(answer.aiter_raw(), status_code=answer.status_code, headers=kept, background=BackgroundTask(answer.aclose))

    def side(name: str) -> str:
        port = sidecar.port(name)
        if not port:
            raise HTTPException(503, sidecar.status()["detail"])
        return f"http://127.0.0.1:{port}"

    # ── state ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
    def tool_state(tool: str) -> dict:
        module = backends.get(tool)
        if module is None:
            return {"ok": False, "detail": "Not running here." if paths.INSIDE_WANGP else "Preview: WanGP is not attached.", "version": "", "port": None}
        try:
            return {"version": "", "port": None, **module.status()}
        except Exception as error:  # a broken tool must not take the hub page down with it
            return {"ok": False, "detail": f"Could not read its state: {error}", "version": "", "port": None}

    @app.get("/api/hub/state")
    def state(request: Request):
        seen = request.scope.get("state", {})
        if seen.get("browser") and not seen.get("hosted"):
            _remember_address(request)
        return JSONResponse({"version": VERSION, "wangp": paths.INSIDE_WANGP, "sidecar": sidecar.status(), "projects": str(paths.projects_dir()),
                             "tools": {tool: tool_state(tool) for tool in TOOLS}}, headers={"Cache-Control": "no-store"})

    def _remember_address(request: Request) -> None:
        """The address the user's browser really uses (WanGP's port can change): the command line opens pages there."""
        address = f"{request.url.scheme}://{request.headers.get('host', '')}{request.scope.get('root_path', '')}/"
        target = paths.data_dir() / "address.json"
        with _lock:
            try:
                if json.loads(target.read_text(encoding="utf-8")).get("address") == address:
                    return
            except Exception:
                pass
            target.write_text(json.dumps({"address": address, "seen": int(time.time())}), encoding="utf-8")

    @app.post("/api/hub/reveal/{tool}")
    def reveal(tool: str):
        """Open the projects folder of a tool in the file explorer of this PC."""
        if tool not in (*TOOLS, "all"):
            raise HTTPException(404)
        folder = paths.projects_dir(None if tool == "all" else tool)
        if hasattr(os, "startfile") and paths.INSIDE_WANGP:
            os.startfile(folder)  # noqa: S606 - a folder we created, opened for its owner
        return {"dir": str(folder)}

    # ── small settings that survive a change of address ──────────────────────────────────────────────────────────────────────
    def kv_file(tool: str) -> Path:
        if tool not in (*TOOLS, "hub"):
            raise HTTPException(404)
        return paths.data_dir("kv") / f"{tool}.json"

    def kv_read(tool: str) -> dict:
        try:
            data = json.loads(kv_file(tool).read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    @app.get("/api/hub/kv/{tool}")
    def kv_get(tool: str):
        return JSONResponse(kv_read(tool), headers={"Cache-Control": "no-store"})

    @app.put("/api/hub/kv/{tool}/{key}")
    async def kv_put(tool: str, key: str, request: Request):
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", key):
            raise HTTPException(400, "Bad key.")
        raw = await request.body()
        if len(raw) > 262_144:
            raise HTTPException(413, "Too large for a setting.")
        try:
            value = json.loads(raw or b"null")
        except ValueError:
            raise HTTPException(400, "Not JSON.")
        with _lock:
            data = kv_read(tool)
            data[key] = value
            target = kv_file(tool)
            part = target.with_suffix(".part")
            part.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
            os.replace(part, target)
        return {"ok": True}

    presets.mount(app)      # Calliope's presets = WanGP's saved settings (presets.py)

    # ── project files on this PC's disk ──────────────────────────────────────────────────────────────────────────────────────
    def project_dir(tool: str) -> Path:
        if tool not in TOOLS:
            raise HTTPException(404)
        return paths.projects_dir(tool)

    @app.get("/api/hub/files/{tool}")
    def files_list(tool: str):
        folder = project_dir(tool)
        found = [{"name": p.name, "size": p.stat().st_size, "modified": _ms(p)} for p in folder.iterdir() if p.is_file() and not p.name.startswith((".", "_")) and not p.name.endswith(".part")]
        return JSONResponse({"dir": str(folder), "files": sorted(found, key=lambda f: -f["modified"])}, headers={"Cache-Control": "no-store"})

    @app.get("/api/hub/files/{tool}/{name}")
    def files_get(tool: str, name: str):
        target = project_dir(tool) / _file_name(name, tool)
        if not target.is_file():
            raise HTTPException(404, "No such file.")
        return FileResponse(target, media_type="application/octet-stream", headers={"Cache-Control": "no-store", "X-Modified-Ms": str(_ms(target))})

    @app.put("/api/hub/files/{tool}/{name}")
    async def files_put(tool: str, name: str, request: Request):
        target = project_dir(tool) / _file_name(name, tool)
        expected = request.headers.get("if-unmodified-since-ms")
        if target.is_file():
            if expected is not None and expected.strip().lstrip("-").isdigit() and _ms(target) > int(expected) + 1:
                return JSONResponse({"conflict": True, "modified": _ms(target)}, status_code=409)
            with _lock:
                _keep_version(target)
        await _receive(request, target, 1 << 30)
        return {"name": target.name, "modified": _ms(target)}

    @app.post("/api/hub/files/{tool}/{name}/rename")
    async def files_rename(tool: str, name: str, request: Request):
        source = project_dir(tool) / _file_name(name, tool)
        target = project_dir(tool) / _file_name(str((await request.json()).get("to", "")), tool)
        if not source.is_file():
            raise HTTPException(404, "No such file.")
        if target.exists():
            raise HTTPException(409, "A file with that name already exists.")
        source.rename(target)
        return {"name": target.name, "modified": _ms(target)}

    @app.delete("/api/hub/files/{tool}/{name}")
    def files_delete(tool: str, name: str):
        source = project_dir(tool) / _file_name(name, tool)
        if not source.is_file():
            raise HTTPException(404, "No such file.")
        trash = source.parent / "_trash"
        trash.mkdir(exist_ok=True)
        source.rename(trash / f"{source.name}.{time.strftime('%Y%m%d-%H%M%S')}")  # nothing is ever really deleted
        return {"ok": True}

    # ── media: the pictures and clips a project points at, stored once under their hash ──────────────────────────────────────
    def media_path(digest: str) -> Path:
        if not _HASH.fullmatch(digest):
            raise HTTPException(400, "Bad media name.")
        folder = paths.projects_dir() / "_media"
        folder.mkdir(exist_ok=True)
        return folder / digest

    @app.api_route("/api/hub/media/{digest}", methods=["GET", "HEAD"])
    def media_get(digest: str):
        target = media_path(digest)
        if not target.is_file():
            raise HTTPException(404)
        kind = target.with_name(target.name + ".type")
        media_type = kind.read_text(encoding="utf-8").strip() if kind.is_file() else "application/octet-stream"
        return FileResponse(target, media_type=media_type, headers={"Cache-Control": "private, max-age=31536000, immutable"})

    @app.put("/api/hub/media/{digest}")
    async def media_put(digest: str, request: Request):
        target = media_path(digest)
        if not target.is_file():  # the same hash is the same bytes: nothing to write twice
            await _receive(request, target, 8 << 30)
            target.with_name(target.name + ".type").write_text(request.headers.get("content-type", "application/octet-stream"), encoding="utf-8")
        return {"ok": True, "size": target.stat().st_size}

    # ── the studio's one AI choice ───────────────────────────────────────────────────────────────────────────────────────────
    # ── what WanGP is doing now: the activity line on every page (hub/activity.py) ─────────────────────────────────────────
    @app.get("/api/hub/activity")
    def activity_get():
        activity.watch()
        return JSONResponse(activity.snapshot(), headers={"Cache-Control": "no-store"})

    @app.get("/api/hub/ai")
    def ai_get():
        return JSONResponse(ai.public(), headers={"Cache-Control": "no-store"})

    @app.put("/api/hub/ai")
    async def ai_put(request: Request):
        raw = await request.body()
        try:
            change = json.loads(raw)
            if len(raw) > 8192 or not isinstance(change, dict):
                raise ValueError
        except ValueError:
            raise HTTPException(400, "Not a setting.")
        try:
            await run_in_threadpool(ai.save, change)
        except ai.AIError as error:
            raise HTTPException(400, str(error))
        return JSONResponse(await run_in_threadpool(ai.public), headers={"Cache-Control": "no-store"})

    @app.get("/api/hub/ai/models/{provider}")
    def ai_models(provider: str):
        if provider not in ai.PROVIDERS:
            raise HTTPException(404)
        try:
            return {"models": ai.models(provider)}
        except ai.AIError as error:
            raise HTTPException(502, str(error))

    @app.post("/api/hub/ai/v1/{role}/chat/completions")
    async def ai_gateway(role: str, request: Request):
        """LM Studio, WanGP's own model, Claude Code and the opencode app, in the shape every tool already speaks. Only the studio's own server code has the key."""
        if request.headers.get("authorization") != f"Bearer {ai.TOKEN}" or role not in ai.ROLES:
            raise HTTPException(403, "Not for pages.")
        body = await request.json()
        choice = ai.load().get(role) or {}
        if choice.get("provider") == "lmstudio":
            async def ask(payload):
                return await client().send(client().build_request("POST", ai.lmstudio_base() + "/v1/chat/completions", json=payload), stream=True)

            try:
                answer = await ask(body)
                pictures = any(isinstance(m.get("content"), list) for m in body.get("messages") or [])
                if answer.status_code == 400 and pictures and not body.get("stream"):   # a model that cannot see: send the words alone
                    await answer.aclose()
                    answer = await ask({**body, "messages": [{**m, "content": ai._plain(m.get("content"))} for m in body["messages"]]})
            except httpx.HTTPError:
                return JSONResponse({"error": {"message": "LM Studio is not answering. Open it and switch its server on."}}, status_code=503)
            return StreamingResponse(answer.aiter_raw(), status_code=answer.status_code, media_type=answer.headers.get("content-type"),
                                     background=BackgroundTask(answer.aclose))
        if choice.get("provider") != "wangp" and choice.get("provider") not in ai.APPS:
            raise HTTPException(409, "That choice does not go through here.")
        try:
            if choice["provider"] in ai.APPS:
                job = ai.app_job(body.get("messages") or [], choice)
            else:
                job = await run_in_threadpool(ai.wangp_job, body.get("messages") or [], body.get("max_tokens") or 2048)
        except ai.CannotRead as error:
            return JSONResponse({"error": {"message": str(error)}}, status_code=415)
        except ai.AIError as error:
            return JSONResponse({"error": {"message": str(error)}}, status_code=503)
        if not body.get("stream"):
            await run_in_threadpool(job["done"].wait)
            if "error" in job:
                return JSONResponse({"error": {"message": job["error"]}}, status_code=500)
            return {"model": body.get("model"), "choices": [{"index": 0, "message": {"role": "assistant", "content": job["answer"]}, "finish_reason": "stop"}]}

        async def events():
            while not job["done"].is_set():   # keeps the line open while it waits its turn
                yield b": waiting for the answer\n\n"
                await run_in_threadpool(job["done"].wait, 10)
            words = job.get("answer") if "error" not in job else job["error"]
            yield f"data: {json.dumps({'choices': [{'index': 0, 'delta': {'content': words}}]})}\n\n".encode()
            yield b"data: [DONE]\n\n"

        return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    # ── an AI app paired through the connector takes Marty's turns (hub/ai.py, "your own AI app") ──
    async def _pair_body(request: Request) -> dict:
        if getattr(request.state, "browser", True):
            raise HTTPException(403, "Not for pages.")
        raw = await request.body()
        try:
            body = json.loads(raw or b"{}")
            if len(raw) > 2_000_000 or not isinstance(body, dict):
                raise ValueError
        except ValueError:
            raise HTTPException(400, "Not a request.")
        return body

    @app.post("/api/hub/pair/claim")
    async def pair_claim(request: Request):
        body = await _pair_body(request)
        try:
            return {"token": ai.pair_claim(body.get("code"), body.get("name")), "name": ai.pair_state()["name"]}
        except ai.AIError as error:
            raise HTTPException(400, str(error))

    @app.post("/api/hub/pair/next")
    async def pair_next(request: Request):
        body = await _pair_body(request)
        try:
            turn = await run_in_threadpool(ai.pair_next, body.get("token"), max(1.0, min(float(body.get("wait") or 40), 45.0)))
        except ai.AIError as error:
            raise HTTPException(401, str(error))
        return {"turn": turn}

    @app.post("/api/hub/pair/answer")
    async def pair_answer(request: Request):
        body = await _pair_body(request)
        try:
            ai.pair_answer(body.get("token"), body.get("id"), body.get("text"))
        except ai.AIError as error:
            raise HTTPException(400, str(error))
        return {"ok": True}

    @app.post("/api/hub/marty")
    async def marty(request: Request):
        """Marty's panel in Euterpe, Morpho and Iris (shared/marty.js): one chat answer from the studio's one AI choice.
        The page sends words only; the model, the key and the address are filled in here and never reach the page."""
        raw = await request.body()
        try:
            body = json.loads(raw)
            messages = body.get("messages") if isinstance(body, dict) else None
            if len(raw) > 400_000 or not isinstance(messages, list) or not messages:
                raise ValueError
            messages = [{"role": m.get("role") if m.get("role") in ("system", "user", "assistant") else "user", "content": ai._plain(m.get("content"))}
                        for m in messages[-40:] if isinstance(m, dict)]
        except ValueError:
            raise HTTPException(400, "Not a request.")
        try:
            route = await run_in_threadpool(ai.route, "main")
        except ai.AIError as error:
            return JSONResponse({"error": str(error)}, status_code=409)
        url = route["userApiUrl"]
        headers = {"Authorization": f"Bearer {route['userApiKey']}", "Content-Type": "application/json"}
        if "/zen/go/" in url:   # OpenCode Go wants a session id; Zen must not get one
            headers["x-opencode-session"] = "ses_" + secrets.token_hex(16)
        if url.startswith("https://openrouter.ai/"):
            headers.update({"HTTP-Referer": "https://crisalida.pictures", "X-Title": "Crisalida Studio"})
        payload = {"model": route["model"], "messages": messages, "temperature": 0.4, "max_tokens": 1500}
        try:
            answer = await client().post(url, json=payload, headers=headers, timeout=httpx.Timeout(connect=10, read=900, write=60, pool=10))
        except httpx.HTTPError:
            return JSONResponse({"error": "The AI is not answering. Check it on the studio's start page (AI)."}, status_code=502)
        try:
            data = answer.json()
        except ValueError:
            data = {}
        if answer.status_code >= 400:
            why = data.get("error") if isinstance(data, dict) else None
            why = why.get("message") if isinstance(why, dict) else why
            return JSONResponse({"error": str(why or f"The AI answered {answer.status_code}.")[:400]}, status_code=502)
        try:
            text = data["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            return JSONResponse({"error": "The AI sent an answer this page cannot read."}, status_code=502)
        return JSONResponse({"text": ai._plain(text), "model": ai.label(ai.load().get("main"))}, headers={"Cache-Control": "no-store"})

    async def with_choice(request: Request, role_of) -> bytes:
        """The page's request with the studio's model filled in. Whatever AI settings the page sent are thrown away."""
        try:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise ValueError
        except ValueError:
            raise HTTPException(400, "Not a request.")
        for field in ("userApiKey", "userApiUrl", "model", "localPrepare", "localAnswers", "localMedia"):
            payload.pop(field, None)
        payload.update(await run_in_threadpool(ai.route, role_of(payload)))
        return json.dumps(payload).encode()

    # ── the Node side-process: Marty, the WanGP relay, Euterpe's AI, the command-line relay ──────────────────────────────────
    @app.post("/script/api/chat")
    async def chat(request: Request):
        try:
            body = await with_choice(request, lambda p: "prompts" if p.get("mode") in ai.PROMPT_MODES else "main")
        except ai.AIError as error:
            return JSONResponse({"error": str(error)}, status_code=409)
        return await relay(request, side("chat") + "/api/chat", body=body)

    @app.post("/script/api/wangp")
    async def wangp(request: Request):
        """The relay speaks to WanGP's MCP for the page. The address is never the page's to choose: it is always this PC's own bridge,
        and file addresses in the answer are turned back into addresses of this hub, so the page stays on one address."""
        local = _bridge("script")
        if not local:
            raise HTTPException(503, "WanGP is not attached (preview).")
        try:
            payload = await request.json()
        except ValueError:
            raise HTTPException(400, "Not JSON.")
        if not isinstance(payload, dict):
            raise HTTPException(400, "Not a request.")
        seen = str(payload.get("endpoint") or "")
        public = seen[: -len("mcp")] if seen.endswith("/bridge/script/mcp") else f"{str(request.base_url).rstrip('/')}/bridge/script/"
        payload["endpoint"] = f"{local}/mcp"
        try:
            answer = await client().post(side("chat") + "/api/wangp", json=payload, timeout=httpx.Timeout(connect=5, read=600, write=60, pool=10))
        except httpx.HTTPError as error:
            raise HTTPException(502, f"The WanGP relay is not answering ({type(error).__name__}).")
        text = answer.text.replace(local + "/", public).replace(local.replace("/", "\\/") + "\\/", public.replace("/", "\\/"))
        return Response(text, status_code=answer.status_code, media_type="application/json", headers={"Cache-Control": "no-store"})

    @app.api_route("/score/api/llm", methods=["POST", "OPTIONS"])
    async def llm(request: Request):
        if request.method == "OPTIONS":
            return await relay(request, side("llm") + "/score/api/llm")
        try:
            body = await with_choice(request, lambda p: "main")
        except ai.AIError as error:
            return JSONResponse({"error": str(error)}, status_code=409)
        return await relay(request, side("llm") + "/score/api/llm", body=body)

    @app.api_route("/api/hub/cli/{path:path}", methods=["GET", "POST"])
    async def cli(path: str, request: Request):
        """The same wire protocol as the old helper. Pages (tab/…, file/…) reach it through here with no pairing; the cli/… half is
        for the command line only, never for a browser."""
        if path.startswith("cli/") and request.scope.get("state", {}).get("browser"):
            raise HTTPException(403, "Not for browsers.")
        if not path.startswith(("tab/", "file/", "cli/")):
            raise HTTPException(404)
        extra = {"authorization": f"Bearer {sidecar.token()}"}
        if not path.startswith("cli/"):
            extra["origin"] = sidecar.ORIGIN
        return await relay(request, f"{side('cli')}/{path}", headers=extra, drop=("authorization",))

    # ── the two bridges ──────────────────────────────────────────────────────────────────────────────────────────────────────
    @app.api_route("/bridge/{tool}/{path:path}", methods=["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"])
    async def bridge(tool: str, path: str, request: Request):
        if tool not in ("script", "score"):
            raise HTTPException(404)
        base = _bridge(tool)
        if not base:
            raise HTTPException(503, "WanGP is not attached (preview).")
        extra = {}
        if tool == "score":
            key = os.environ.get("CRISALIDA_SCORE_KEY", "")
            module = backends.get("score")
            if module is not None and hasattr(module, "key"):
                key = module.key() or key
            if key:
                extra["x-holy-music-key"] = key
        return await relay(request, f"{base}/{path}", headers=extra, drop=("x-holy-music-key",))

    # ── Morpho ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
    refine = backends.get("refine")
    if refine is not None and getattr(refine, "router", None) is not None:
        app.include_router(refine.router, prefix="/api/refine")

    # ── the grade tool's AI half ─────────────────────────────────────────────────────────────────────────────────────────────
    grade = backends.get("grade")
    if grade is not None and getattr(grade, "router", None) is not None:
        app.include_router(grade.router, prefix="/api/grade")

    # ── pages ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
    @app.api_route("/", methods=["GET", "HEAD"])
    @app.api_route("/index.html", methods=["GET", "HEAD"])
    def home():
        return _static(paths.WEB_DIR, "index.html")

    @app.api_route("/shared/{path:path}", methods=["GET", "HEAD"])
    def shared(path: str):
        return _static(_shared_dir(), path)

    @app.get("/{tool}")
    def tool_without_slash(tool: str, request: Request):
        if tool not in TOOLS:
            raise HTTPException(404)
        return Response(status_code=307, headers={"Location": f"{request.scope.get('root_path', '')}/{tool}/"})

    @app.api_route("/{tool}/{path:path}", methods=["GET", "HEAD"])
    def tool_page(tool: str, path: str):
        if tool == "hub":  # the hub page's own css / js
            return _static(paths.WEB_DIR / "hub", path)
        if tool not in TOOLS:
            raise HTTPException(404)
        root = paths.WEB_DIR / tool
        if not (root / "index.html").is_file():
            raise HTTPException(404, "This tool has not been built yet.")
        return _static(root, path)

    return app
