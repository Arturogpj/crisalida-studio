"""The grade tool's REST, mounted by the hub at /api/grade. Imports FastAPI only: cv2, numpy and WanGP load inside the jobs.

    GET  status                                   {ok, detail, version, wangp, frame_edit, regrade, busy, job, template, light_words}
    POST upload?name=           raw body       -> {path, name}            kept in <data>/grade/uploads
    POST frame-edit  {image, words, reference?, seed?}       -> {id}      image / reference: paths returned by upload
    POST regrade     {source, start, frames, still, words?, height?}  -> {id}      source: an upload or a hub clip; still: an upload
    GET  job/{id}                              -> {id, kind, state, stage, progress, message, note, result, error, seconds}
    POST stop  {id}                            -> {stopping, job}
    GET  file?path=                            a file under <data>/grade or WanGP's outputs, with HTTP Range

Every error comes back as {"detail": "one plain sentence"} with a 4xx status."""
from __future__ import annotations

import functools
import os
import re

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse

from . import store

router = APIRouter()
MAX_UPLOAD = 8 * 1024 ** 3


def plain(function):
    """Turn every failure into a 4xx with a sentence a non-programmer can read."""
    @functools.wraps(function)
    def wrapper(*args, **kwargs):
        from .media import MediaError
        from .runner import GradeError
        try:
            return function(*args, **kwargs)
        except HTTPException:
            raise
        except PermissionError as error:
            raise HTTPException(403, str(error))
        except FileNotFoundError as error:
            raise HTTPException(404, str(error) if " " in str(error) else "That file is not there any more.")
        except GradeError as error:
            raise HTTPException(409, str(error))
        except (MediaError, ValueError, KeyError, TypeError) as error:
            raise HTTPException(400, str(error).strip("'\"") or "That request was not understood.")
        except Exception as error:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            raise HTTPException(500, f"Something went wrong: {error}")
    return wrapper


def _int(value, what, low=0, high=10 ** 7):
    if isinstance(value, bool):
        raise ValueError(f"{what} must be a whole number.")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"{what} must be a whole number.")
    if number != float(value) or not low <= number <= high:
        raise ValueError(f"{what} must be a whole number from {low} to {high}.")
    return number


def _words(value, limit, required=True):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError("The words must be text.")
    value = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", " ", value).strip()
    if required and not value:
        raise ValueError("Say in a few words how the picture should look.")
    if len(value) > limit:
        raise ValueError(f"That is too long: at most {limit} letters.")
    return value


# ---- status ----

@router.get("/status")
@plain
def get_status():
    from . import status
    from .runner import current
    running = current()
    return dict(status(), busy=running is not None, job=running["id"] if running else None,
                template=store.text("frame_edit_prompt.txt"), reference_template=store.text("frame_edit_reference.txt"),
                light_words=store.light_rules())


# ---- upload ----

@router.post("/upload")
async def upload(request: Request, name: str = "upload.png"):
    """Body = the file (a frame, an edited still, a reference picture or a clip). -> {path, name}."""
    stem, ext = store.safe_name(name, "upload")
    if ext not in store.IMAGE_EXTENSIONS + store.VIDEO_EXTENSIONS:
        raise HTTPException(400, "This takes a picture (png, jpg, webp) or a video (mp4, mov, mkv, webm).")
    length = request.headers.get("content-length")
    if length and length.isdigit() and int(length) > MAX_UPLOAD:
        raise HTTPException(413, "That file is too big (more than 8 GB).")
    target = store.unique(store.UPLOADS, stem, ext)
    partial = target.with_name(target.name + ".part")
    size = 0
    try:
        with open(partial, "wb") as handle:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise HTTPException(413, "That file is too big (more than 8 GB).")
                handle.write(chunk)
        if not size:
            raise HTTPException(400, "The file arrived empty.")
        os.replace(partial, target)
    finally:
        if partial.exists():
            partial.unlink()
    _tidy_uploads()
    return {"path": str(target).replace("\\", "/"), "name": target.name, "size": size}


def _tidy_uploads(keep_days=7):
    """Uploads are working copies: anything older than a week goes (results stay)."""
    import time
    limit = time.time() - keep_days * 86400
    for folder in (store.UPLOADS, store.JOBS):
        if not folder.is_dir():
            continue
        for entry in os.scandir(folder):
            try:
                if entry.stat().st_mtime < limit:
                    if entry.is_dir():
                        import shutil
                        shutil.rmtree(entry.path, ignore_errors=True)
                    else:
                        os.unlink(entry.path)
            except OSError:
                pass


# ---- jobs ----

@router.post("/frame-edit")
@plain
def frame_edit(body: dict = Body(...)):
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    preset = store.preset("frame_edit")
    request = {"image": str(store.our_picture(body.get("image"), "frame")),
               "words": _words(body.get("words"), int(preset["words_max"])),
               "reference": str(store.our_picture(body["reference"], "reference picture")) if body.get("reference") else None,
               "seed": _int(body["seed"], "The seed", 0, 2 ** 31 - 1) if body.get("seed") not in (None, "") else None}
    return {"id": start("frame-edit", request)["id"]}


@router.post("/regrade")
@plain
def regrade(body: dict = Body(...)):
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    preset = store.preset("regrade")
    request = {"source": str(store.source_clip(body.get("source"))),
               "start": _int(body.get("start", 0), "The first frame of the shot"),
               "frames": _int(body.get("frames"), "The length of the shot", 2, 10 ** 6),
               "still": str(store.our_picture(body.get("still"), "edited frame")),
               "words": _words(body.get("words"), 1200, required=False)}
    if body.get("height") not in (None, "", 0):
        request["height"] = _int(body.get("height"), "The size of the redo", 240, 1088)
    if request["frames"] > int(preset["frames"]["max"]):
        raise ValueError(f"This shot is {request['frames']} frames long; the AI can re-render at most {preset['frames']['max']} frames "
                         "at a time. Cut it into shorter shots first.")
    return {"id": start("regrade", request)["id"]}


@router.post("/hdr-finish")
@plain
def hdr_finish(body: dict = Body(...)):
    """An HDR clip graded in the page's normal-colour view: source (the HDR clip), base (that view, no look), graded (with the look)."""
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    request = {"source": str(store.source_clip(body.get("source"))), "base": str(store.source_clip(body.get("base"))),
               "graded": str(store.source_clip(body.get("graded"))), "name": _words(body.get("name"), 200, required=False),
               "transfer": "hlg" if body.get("transfer") == "hlg" else "pq"}
    return {"id": start("hdr-finish", request)["id"]}


@router.get("/job/{job_id}")
@plain
def one_job(job_id: str):
    from .runner import job
    record = job(job_id) if re.fullmatch(r"[0-9a-f]{10}", job_id or "") else None
    if record is None:
        raise FileNotFoundError("That job is not known (jobs are forgotten when WanGP restarts).")
    return record


@router.post("/stop")
@plain
def stop(body: dict = Body(default={})):
    from .runner import job, stop as stop_job
    job_id = (body or {}).get("id") if isinstance(body, dict) else None
    if job_id is not None and not re.fullmatch(r"[0-9a-f]{10}", str(job_id)):
        raise ValueError("That job is not known.")
    return {"stopping": stop_job(job_id), "job": job(job_id) if job_id else None}


# ---- files ----

_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
          ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}


@router.api_route("/file", methods=["GET", "HEAD"])
@plain
def file(path: str, request: Request):
    """A picture or video under the grade data folder or WanGP's outputs, with HTTP Range so the browser can seek."""
    real = store.servable(path)
    size = real.stat().st_size
    media = _TYPES.get(real.suffix.lower(), "application/octet-stream")
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600"}
    wanted = re.match(r"bytes=(\d*)-(\d*)$", request.headers.get("range", "").strip())
    if not wanted or (not wanted.group(1) and not wanted.group(2)):
        return FileResponse(real, media_type=media, headers=headers)
    if wanted.group(1):
        first = int(wanted.group(1))
        last = min(int(wanted.group(2)) if wanted.group(2) else size - 1, size - 1)
    else:
        first, last = max(size - int(wanted.group(2)), 0), size - 1
    if first >= size or first > last:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})

    def chunks():
        with open(real, "rb") as handle:
            handle.seek(first)
            left = last - first + 1
            while left > 0:
                data = handle.read(min(1 << 20, left))
                if not data:
                    break
                left -= len(data)
                yield data
    headers.update({"Content-Range": f"bytes {first}-{last}/{size}", "Content-Length": str(last - first + 1)})
    return StreamingResponse(chunks(), status_code=206, media_type=media, headers=headers)
