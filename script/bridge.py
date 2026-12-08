"""Calliope's bridge to WanGP, vendored from the Holy Script plugin (holy-script 1.3.2).

Runs INSIDE the WanGP process:
  * WanGP's own MCP server on 127.0.0.1:7866 in a background thread (same code path as `wgp.py --mcp`, but the Gradio
    UI stays alive because we never sys.exit);
  * the same extra tool and routes as before: holy_resolution_choices, GET /holy/file, GET /holy/meta,
    PUT /holy/upload, GET /holy/preview.

What changed from the old plugin, on purpose:
  * no cloudflared tunnel, no public address, no Gradio tab: the Crisalida hub is the only door;
  * callers are the hub's server-side proxy (Host 127.0.0.1:7866, no Origin header) or a page on this PC, so the
    origin check accepts "no Origin" and loopback origins only, and the MCP host/origin allowlists are loopback only;
  * the upload log lives in ~/.crisalida/script/ (survives plugin updates).

Only the standard library is imported at module level.
"""
from __future__ import annotations

import inspect
import os
import re
import socket
import subprocess
import sys
import threading
import time

VERSION = "1.4.0"
API_HOST = "127.0.0.1"
API_PORT = 7866

# The page talks to WanGP's MCP API v2. WanGP added these arguments to build_server_for_session on 2026-09-07
# (v12.73); an older WanGP fails with a bare "unexpected keyword argument", so we check up front.
MIN_WANGP = "v12.73"
_V2_ARGS = ("api_version", "allow_async")

# How long start() waits for the hub tab to hand over the session before starting on its own.
_FALLBACK_START_S = 150

_state = {
    "mcp": "idle",  # idle | starting | ok | outdated | old-plugin | error: ...
}
_cfg: dict = {"app_dir": None, "data_dir": None, "server_config": None}
_lock = threading.Lock()
_started = False


def _log(msg):
    print(f"[crisalida/script] {msg}", flush=True)


# ── lifecycle ────────────────────────────────────────────────────────────────────────────────────────────────────────────


def configure(app_dir, data_dir, server_config=None):
    _cfg["app_dir"] = str(app_dir)
    _cfg["data_dir"] = str(data_dir)
    _cfg["server_config"] = server_config if isinstance(server_config, dict) else None


def mark_old_plugin():
    _state["mcp"] = "old-plugin"


def mark_error(why):
    _state["mcp"] = f"error: {why}"


def start_soon():
    """Safety net: if the hub tab never hands over the session, start anyway after a while."""

    def _later():
        time.sleep(_FALLBACK_START_S)
        if not _started:
            _log("no session from the hub tab yet - starting the API on its own")
            ensure_started()

    threading.Thread(target=_later, name="crisalida-script-fallback", daemon=True).start()


def ensure_started():
    """Start the MCP server once (daemon thread). Safe to call many times."""
    global _started
    with _lock:
        if _started or _cfg["app_dir"] is None or _state["mcp"] in ("old-plugin",) or _state["mcp"].startswith("error"):
            return
        _started = True
    if _port_open(API_HOST, API_PORT):
        _state["mcp"] = f"error: port {API_PORT} is already in use (is another copy of the bridge running?)"
        _log(_state["mcp"])
        return
    _state["mcp"] = "starting"
    threading.Thread(target=_run, name="crisalida-script-mcp", daemon=True).start()


def status() -> dict:
    state = _state["mcp"]
    base = {"version": VERSION, "port": API_PORT}
    if state == "old-plugin":
        return {**base, "ok": False, "port": None,
                "detail": "The old Holy Script plugin is still on in WanGP. Switch it off in WanGP's Plugins tab, then restart WanGP."}
    if state == "outdated":
        ver = _wangp_version()
        return {**base, "ok": False,
                "detail": f"This WanGP is too old for Calliope ({'it is ' + ver + ', ' if ver else ''}it needs {MIN_WANGP} or newer). Update WanGP."}
    if state.startswith("error"):
        return {**base, "ok": False, "detail": f"The bridge to WanGP stopped: {state[len('error: '):] or 'unknown error'}."}
    if state == "ok" and _port_open(API_HOST, API_PORT):
        return {**base, "ok": True, "detail": "Calliope is connected to the WanGP on this computer."}
    if state in ("ok", "starting"):
        return {**base, "ok": False, "detail": "The bridge to WanGP is starting."}
    return {**base, "ok": False, "detail": "Waiting for WanGP to finish loading."}


# ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────────


def _app_dir():
    return _cfg["app_dir"] or ""


def _outputs_dir():
    return os.path.join(_app_dir(), "outputs")


def _port_open(host, port):
    try:
        s = socket.create_connection((host, port), timeout=2)
        s.close()
        return True
    except OSError:
        return False


def _wangp_version():
    """This box's WanGP version as 'v12.73' (None when it can't be read)."""
    for name in ("wgp", "__main__"):
        version = getattr(sys.modules.get(name), "WanGP_version", None)
        if version:
            return f"v{version}"
    return None


def _mcp_internals():
    """WanGP's MCP server module (private helpers live there).

    WanGP v18 (2026-10-10) moved the MCP code into the `shared.mcp` package; `shared.mcp_server` is now a thin
    re-export WITHOUT the private names (`_MAX_UPLOAD_BYTES`, `_register_gallery_media`, `_JobStore`). Try the new
    home first, the old one for older boxes.
    """
    try:
        from shared.mcp import server as mod

        return mod
    except Exception:
        from shared import mcp_server as mod

        return mod


def _api_v2_ready(build_server):
    """True when this WanGP's MCP server builder speaks API v2."""
    try:
        params = inspect.signature(build_server).parameters
    except (TypeError, ValueError):
        return True  # can't tell - try anyway, the real error will show
    return all(name in params for name in _V2_ARGS)


# Loopback only: the hub's proxy sends no Origin; a page on this PC sends a loopback one.
_LOOPBACK_HOSTS = ["127.0.0.1:*", "localhost:*", "[::1]:*"]
_LOOPBACK_ORIGINS = ["http://127.0.0.1:*", "http://localhost:*", "http://[::1]:*",
                     "https://127.0.0.1:*", "https://localhost:*", "https://[::1]:*"]


def _origin_allowed(origin):
    """No Origin (a server-side caller on this PC, i.e. the hub) or a loopback page. Nothing from the internet."""
    if not origin:
        return True
    try:
        from urllib.parse import urlsplit

        parts = urlsplit(origin)
        if parts.scheme not in {"http", "https"}:
            return False
        return (parts.hostname or "").lower() in {"localhost", "127.0.0.1", "::1"}
    except Exception:
        return False


def _cors(request, extra=None):
    """CORS headers only for a loopback page that sent an Origin (the hub's proxy needs none)."""
    origin = request.headers.get("origin", "")
    headers = dict(extra or {})
    if origin and _origin_allowed(origin):
        headers["Access-Control-Allow-Origin"] = origin
        headers["Vary"] = "Origin"
    return headers


# ── the MCP server ───────────────────────────────────────────────────────────────────────────────────────────────────────


def _run():
    try:
        from mcp.server.transport_security import TransportSecuritySettings
        from shared.api import init as _api_init

        try:
            from shared.mcp_server import build_server_for_session
        except Exception:
            from shared.mcp.server import build_server_for_session

        if not _api_v2_ready(build_server_for_session):
            _state["mcp"] = "outdated"
            _log(f"this WanGP ({_wangp_version() or 'unknown version'}) is too old for Calliope - needs {MIN_WANGP} or newer")
            return

        # Its own shared.api session (exactly like `wgp.py --mcp`): the Gradio webui session lacks live state access
        # for session-backed tools.
        session = _api_init(root=_app_dir(), console_output=False, console_isatty=False)
        settings = {
            "host": API_HOST,
            "port": API_PORT,
            "json_response": True,
            "stateless_http": True,
            "transport_security": TransportSecuritySettings(
                enable_dns_rebinding_protection=True,
                allowed_hosts=list(_LOOPBACK_HOSTS),
                allowed_origins=list(_LOOPBACK_ORIGINS),
            ),
        }
        server = build_server_for_session(
            session,
            settings,
            api_version=2,
            allow_async=True,
            http_media_transfer=True,
        )
        _register_resolution_tool(server, session)
        _register_upload_route(server, session)
        _register_preview_route(server, session)
        import uvicorn

        _log(f"MCP server starting on {API_HOST}:{API_PORT}")
        _state["mcp"] = "ok"
        uvicorn.run(server.streamable_http_app(), host=API_HOST, port=API_PORT, log_level="warning")
        if _state["mcp"] == "ok":
            _state["mcp"] = "error: the API server stopped"
    except Exception as exc:  # never take WanGP down with us
        _state["mcp"] = f"error: {exc}"
        _log(f"MCP server failed: {exc}")


def _enable_4k():
    config = _cfg.get("server_config")
    if isinstance(config, dict) and "enable_4k_resolutions" in config:
        return bool(config.get("enable_4k_resolutions", 0))
    try:
        import json as _json

        with open(os.path.join(_app_dir(), "wgp_config.json"), encoding="utf-8") as f:
            return bool(_json.load(f).get("enable_4k_resolutions", 0))
    except Exception:
        return False


def _register_resolution_tool(server, session):
    """WanGP's own computed resolution groups for a model (per-model lists, categories, block alignment AND this
    box's custom resolutions.json - things the stock MCP tools don't return), plus the file and meta routes."""
    try:
        from shared import resolutions as resolution_utils
    except Exception as exc:
        _log(f"resolution tool unavailable: {exc}")
        resolution_utils = None

    if resolution_utils is not None:
        def holy_resolution_choices(model_type: str = "") -> dict:
            try:
                model_def = session.get_model_def(model_type) if model_type else {}
                choices, current = resolution_utils.resolve_resolution_choices(
                    None, model_def or {}, enable_4k_resolutions=_enable_4k())
                groups, _, _ = resolution_utils.group_resolution_choices(choices, current)
                out = {"groups": [], "current": current}
                for g in groups:
                    items = resolution_utils.group_choices(choices, g)
                    out["groups"].append({
                        "group": g,
                        "items": [{"label": label, "value": value} for label, value in items],
                    })
                return out
            except Exception as exc:
                return {"error": str(exc)}

        server.add_tool(
            holy_resolution_choices,
            name="holy_resolution_choices",
            description="WanGP-computed resolution groups and choices for one model_type (includes custom resolutions.json).",
        )
        _log("resolution tool registered")

    # Stable file serving for finished clips. WanGP's own download tickets are single-use and expire; outputs files
    # live on disk, so serve them directly by filename - permanent, seekable, replayable. Basename-only, outputs only.
    def holy_file(request):
        import mimetypes

        from starlette.responses import FileResponse, JSONResponse

        headers = _cors(request)  # reading needs no pairing; only loopback pages get CORS (as before)
        name = request.query_params.get("name") or ""
        safe = os.path.basename(name)
        if not safe or safe != name or ".." in name:
            return JSONResponse({"error": "bad filename"}, status_code=400, headers=headers)
        path = os.path.join(_outputs_dir(), safe)
        if os.path.isfile(path):
            return FileResponse(path, filename=safe, media_type=mimetypes.guess_type(path)[0] or "video/mp4", headers=headers)
        return JSONResponse({"error": "not found in outputs"}, status_code=404, headers=headers)

    server.custom_route("/holy/file", methods=["GET"], include_in_schema=False)(holy_file)

    # What a finished clip was made with: WanGP writes the settings it ACTUALLY used (random seed resolved) into the
    # file's metadata, so the page can show the seed of clips that went out as "random".
    def holy_meta(request):
        from starlette.responses import JSONResponse

        headers = _cors(request)  # reading needs no pairing; only loopback pages get CORS (as before)
        name = request.query_params.get("name") or ""
        safe = os.path.basename(name)
        if not safe or safe != name or ".." in name:
            return JSONResponse({"error": "bad filename"}, status_code=400, headers=headers)
        path = os.path.join(_outputs_dir(), safe)
        if not os.path.isfile(path):
            return JSONResponse({"error": "not found in outputs"}, status_code=404, headers=headers)
        try:
            from shared.utils.video_metadata import read_metadata_from_video

            meta = read_metadata_from_video(path) or {}
        except Exception as exc:
            return JSONResponse({"error": f"metadata unreadable: {exc}"}, status_code=500, headers=headers)
        keep = ("seed", "model_type", "resolution", "video_length", "num_inference_steps", "guidance_phases", "generation_time")
        return JSONResponse({k: meta.get(k) for k in keep if k in meta}, headers=headers)

    server.custom_route("/holy/meta", methods=["GET"], include_in_schema=False)(holy_meta)
    _log("file and meta routes registered")


def _ulog(line):
    """Append to the upload log - failures must never be invisible."""
    try:
        folder = _cfg["data_dir"] or os.path.join(os.path.expanduser("~"), ".crisalida", "script")
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, "uploads.log"), "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {line}\n")
    except OSError:
        pass


_EXT_BY_MIME = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
    "image/bmp": ".bmp", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/wave": ".wav", "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3", "audio/mp4": ".m4a", "audio/aac": ".aac", "audio/ogg": ".ogg", "audio/flac": ".flac",
    "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "video/x-matroska": ".mkv",
}
_KNOWN_EXT_RE = re.compile(r"\.(png|jpe?g|webp|gif|bmp|tiff?|wav|mp3|m4a|aac|ogg|flac|mp4|mov|webm|mkv|avi)$", re.I)
_VIDEO_UPLOAD_EXT = {".webm", ".mp4", ".mov", ".mkv", ".avi", ".m4v"}


def _remux_uploaded_video(src_path):
    """Rewrite an uploaded video into a duration-bearing .mp4.

    WanGP's has_video_file_extension is {mp4, mkv, avi, mov} - not webm. MediaRecorder webm/fMP4 also ship with no
    Duration, so ffprobe reads 0.00s and MiniMax rejects "Reference Video must be at least 2 seconds long". ffmpeg on
    this box reads the packets and writes a real moov. Failure returns the original path (upload still registered).
    """
    ext = os.path.splitext(src_path)[1].lower()
    if ext not in _VIDEO_UPLOAD_EXT:
        return src_path
    try:
        from shared.utils.video_decode import probe_video_stream_metadata, resolve_media_binary
    except Exception as exc:
        _ulog(f"remux skip (no video_decode): {exc}")
        return src_path
    ffmpeg = resolve_media_binary("ffmpeg")
    if not ffmpeg:
        _ulog("remux skip (no ffmpeg)")
        return src_path
    tmp = src_path + ".tmp.mp4"
    final = os.path.splitext(src_path)[0] + ".mp4"
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-fflags", "+genpts",
        "-i", src_path,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ac", "2", "-movflags", "+faststart",
        tmp,
    ]

    def _drop(path):
        try:
            os.remove(path)
        except OSError:
            pass

    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=180)
        if proc.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) < 4096:
            err = (proc.stderr or b"").decode("utf-8", "replace")[:300]
            _ulog(f"remux failed rc={proc.returncode} err={err}")
            _drop(tmp)
            return src_path
        meta = probe_video_stream_metadata(tmp)
        dur = float((meta or {}).get("duration") or 0)
        if dur <= 0.05:
            _ulog("remux produced 0s duration, keeping original")
            _drop(tmp)
            return src_path
        os.replace(tmp, final)
        if os.path.normcase(src_path) != os.path.normcase(final):
            _drop(src_path)
        _ulog(f"remux ok {os.path.basename(src_path)} -> {os.path.basename(final)} dur={dur:.2f}s")
        return final
    except Exception as exc:
        _ulog(f"remux exception: {exc}")
        _drop(tmp)
        return src_path


def _safe_upload_name(name, content_type):
    """A gallery-safe filename: canvas nodes are titled "IMAGE" / "AUDIO" with no extension, and the gallery rejects
    files whose extension it does not recognise. Fall back to the request's Content-Type."""
    base = os.path.basename(str(name or "").strip()) or "reference"
    if _KNOWN_EXT_RE.search(base):
        return base
    mime = str(content_type or "").split(";")[0].strip().lower()
    return base + _EXT_BY_MIME.get(mime, "")


def _register_upload_route(server, session):
    """Direct upload for reference media: the bytes are PUT to this box (through the hub), never through the relay.
    Same storage and gallery registration WanGP's own upload route uses (outputs/mcp_uploads/)."""
    import uuid as _uuid

    def _headers(request):
        return _cors(request, {
            "Access-Control-Allow-Methods": "PUT, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "600",
        })

    async def holy_upload(request):
        from starlette.responses import JSONResponse, Response

        headers = _headers(request)
        origin = request.headers.get("origin", "")
        if request.method == "OPTIONS":
            return Response(status_code=204, headers=headers)
        if not _origin_allowed(origin):
            _ulog(f"REFUSED origin={origin}")
            return JSONResponse({"error": "origin not allowed"}, status_code=403, headers=headers)
        try:
            _mcp = _mcp_internals()
            max_bytes = getattr(_mcp, "_MAX_UPLOAD_BYTES", 8 * 1024**3)
            register = _mcp._register_gallery_media
        except Exception as exc:
            _ulog(f"FAILED (WanGP internals moved) error={exc}")
            return JSONResponse({"error": f"this WanGP's upload helpers were not found ({exc})"}, status_code=500, headers=headers)

        name = _safe_upload_name(request.query_params.get("name"), request.headers.get("content-type"))
        if not name or name in {".", ".."}:
            return JSONResponse({"error": "bad filename"}, status_code=400, headers=headers)

        target_dir = os.path.join(_outputs_dir(), "mcp_uploads", _uuid.uuid4().hex)
        os.makedirs(target_dir, exist_ok=True)
        target = os.path.join(target_dir, name)
        size = 0
        try:
            with open(target, "xb") as writer:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > max_bytes:
                        raise ValueError(f"upload too large (over {max_bytes} bytes)")
                    writer.write(chunk)
            target = _remux_uploaded_video(target)
            name = os.path.basename(target)
            size = os.path.getsize(target)
            record = register(session, target)
        except Exception as exc:
            try:
                os.remove(target)
            except OSError:
                pass
            _ulog(f"FAILED name={name} size={size} error={exc}")
            return JSONResponse({"error": str(exc)}, status_code=400, headers=headers)

        media_id = str(record.get("media_id") or record.get("id") or "")
        _ulog(f"ok name={name} size={size} media_id={media_id}")
        return JSONResponse({"status": "uploaded", "media_id": media_id, "filename": name, "size": size}, headers=headers)

    server.custom_route("/holy/upload", methods=["PUT", "OPTIONS"], include_in_schema=False)(holy_upload)
    _log("upload route registered")


# Live preview. WanGP builds a preview picture during every render (headless included), but its MCP layer only
# forwards `has_image_preview: true`. Keep the newest picture per job and serve it at GET /holy/preview?job=<id>.
_preview_lock = threading.Lock()
_jobs_by_id = {}  # mcp job_id -> SessionJob (newest last, bounded)
_previews = {}  # id(SessionJob) -> {"image", "seq", "jpeg", "jpeg_seq"}
_MAX_PREVIEW_JOBS = 12


def _register_preview_route(server, session):
    try:
        _mcp = _mcp_internals()
    except Exception as exc:
        _log(f"preview route unavailable: {exc}")
        return

    # 1) Remember which SessionJob each MCP job id belongs to.
    store_cls = getattr(_mcp, "_JobStore", None)
    if store_cls is not None and not getattr(store_cls, "_holy_preview_patched", False):
        original_submit = store_cls.submit

        def submit(self, source):
            record = original_submit(self, source)
            with _preview_lock:
                _jobs_by_id[record.job_id] = record.job
                while len(_jobs_by_id) > _MAX_PREVIEW_JOBS:
                    old_id = next(iter(_jobs_by_id))
                    old_job = _jobs_by_id.pop(old_id)
                    _previews.pop(id(old_job), None)
            return record

        store_cls.submit = submit
        store_cls._holy_preview_patched = True

    # 2) Keep the newest preview picture each job emits. Cheap on the render thread: store the reference, encode
    #    only when asked.
    original_emit = session._emit_callback

    def emit(method_name, payload, *, job=None):
        if method_name == "on_preview" and job is not None:
            image = getattr(payload, "image", None)
            if image is not None:
                with _preview_lock:
                    slot = _previews.setdefault(id(job), {"seq": 0, "jpeg": None, "jpeg_seq": -1})
                    slot["image"] = image
                    slot["seq"] += 1
        return original_emit(method_name, payload, job=job)

    session._emit_callback = emit

    def holy_preview(request):
        import io

        from starlette.responses import JSONResponse, Response

        job_id = (request.query_params.get("job") or "").strip()
        with _preview_lock:
            job = _jobs_by_id.get(job_id)
            slot = _previews.get(id(job)) if job is not None else None
            if not slot or slot.get("image") is None:
                return JSONResponse({"error": "no preview yet"}, status_code=404)
            if slot["jpeg_seq"] != slot["seq"]:
                try:
                    image = slot["image"].convert("RGB")
                    if image.width > 1280:
                        image = image.resize((1280, max(1, round(image.height * 1280 / image.width))))
                    buf = io.BytesIO()
                    image.save(buf, format="JPEG", quality=82)
                    slot["jpeg"] = buf.getvalue()
                    slot["jpeg_seq"] = slot["seq"]
                except Exception as exc:
                    return JSONResponse({"error": f"preview encode failed: {exc}"}, status_code=500)
            body = slot["jpeg"]
        return Response(body, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=30"})

    server.custom_route("/holy/preview", methods=["GET"], include_in_schema=False)(holy_preview)
    _log("preview route registered")
