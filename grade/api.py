"""The grade tool's REST, mounted by the hub at /api/grade. Imports FastAPI only: cv2, numpy and WanGP load inside the jobs.

    GET  status                                   {ok, detail, version, wangp, frame_edit, regrade, busy, job, template, light_words}
    POST upload?name=           raw body       -> {path, name}            kept in <data>/grade/uploads
    POST frame-edit  {image, words, references?, caption?, seed?, major?}  -> {id}   image / references: paths returned by upload
                     (at most 3 references, image 2..4; "reference" alone still works). caption: a finished Ideogram
                     {"instruction_caption": ...} JSON text, sent as it is instead of the words inside the template.
    GET  caption-guide                         -> {text}   Ideogram's own guide for turning words into a caption
    POST regrade     {source, start, frames, still, words?, height?}  -> {id}      source: an upload or a hub clip; still: an upload
    GET  job/{id}                              -> {id, kind, state, stage, progress, message, note, result, error, seconds}
    POST stop  {id}                            -> {stopping, job}
    GET  file?path=                            a file under <data>/grade or WanGP's outputs, with HTTP Range

Masks and depth (grade/masks.py; models only inside WanGP, stand-ins in the test sandbox with CRISALIDA_GRADE_STANDIN=1):
    POST mask/click  {session?, source?, frame, frames, clicks:[{x,y,add}]}
                     -> {done:true, session, mask:"<png path>", width, height, box, frame, clicks}   (answered at once)
                     or {done:false, id, session}   (a job; its result is the same dict). Clicks: x, y as shares of the picture
                     (0..1); numbers above 1 are taken as pixels of the clip. frames = the page's frame count of the clip.
    POST mask/follow {session, start, end, merge?}  -> {id}; result {matte, kind, width, height, frames, covers, clip, made, session}
                     start / end: the shot, end not included. merge: the digest of a mask of the same part on other shots.
    POST depth       {source, frames, shots:[[s,e],...]}  -> {id}; result {matte, kind, width, height, frames, covers, clip, made}
    POST mask/close  {session}  -> {closed}
    GET  matte/{digest}         the bundle file (grade/mattes.py), digest = 64 small hex letters, cached for good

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
        from ..hub.gpu import GpuError
        from .masks import MaskError
        from .mattes import BundleError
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
        except (GradeError, MaskError, BundleError, GpuError) as error:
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
                change_template=store.text("frame_edit_change_prompt.txt"),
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
    for folder in (store.UPLOADS, store.JOBS, store.CLICKS):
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
               "references": _references(body),
               "caption": _caption(body.get("caption")),
               "seed": _int(body["seed"], "The seed", 0, 2 ** 31 - 1) if body.get("seed") not in (None, "") else None,
               "major": body.get("major") is True}
    return {"id": start("frame-edit", request)["id"]}


def _references(body: dict) -> list[str]:
    given = body.get("references")
    if given is None:
        given = [body["reference"]] if body.get("reference") else []
    if not isinstance(given, list) or len(given) > 3:
        raise ValueError("Give at most three reference pictures.")
    return [str(store.our_picture(r, "reference picture")) for r in given if r]


def _caption(text) -> str | None:
    """A finished caption from the words helper: a JSON object with an instruction_caption inside."""
    if text in (None, ""):
        return None
    import json
    try:
        data = json.loads(str(text))
    except ValueError:
        raise ValueError("The detailed version of the words is not readable. Make it again.")
    if not isinstance(data, dict) or not isinstance(data.get("instruction_caption"), dict) or len(str(text)) > 20000:
        raise ValueError("The detailed version of the words is not readable. Make it again.")
    return json.dumps(data, ensure_ascii=False)


@router.get("/caption-guide")
@plain
def caption_guide():
    return {"text": store.caption_guide()}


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
               "words": _words(body.get("words"), 1200, required=False),
               "major": body.get("major") is True}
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


# ---- masks and depth ----

def _matte_request_source(body):
    from . import masks
    source = str(store.source_clip(body.get("source")))
    return source, masks.clip_info(source)


@router.post("/mask/click")
@plain
def mask_click(body: dict = Body(...)):
    from . import masks, standin
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    masks.refuse_unless_ready("click")
    session = None
    if body.get("session"):
        try:
            session = masks.get_session(body["session"])
        except masks.MaskError:
            if not body.get("source"):
                raise
    if session is not None and body.get("source") and str(store.source_clip(body["source"])) != session["source"]:
        session = None                                   # another clip: a new selection
    if session is None:
        source, info = _matte_request_source(body)
        masks.check_frames(info, _int(body.get("frames"), "The page's frame count", 1))
        session = masks.open_session(source, info)
    elif body.get("frames") not in (None, ""):
        masks.check_frames(session["info"], _int(body.get("frames"), "The page's frame count", 1))
    info = session["info"]
    frame = _int(body.get("frame", 0), "The frame", 0, max(0, info["frames"] - 1))
    clicks = masks.clean_clicks(body.get("clicks"), info)
    if standin.active():
        return masks.click_now(session, frame, clicks)
    record = start("mask-click", {"session": session["id"], "frame": frame, "clicks": clicks})
    return {"done": False, "id": record["id"], "session": session["id"]}


@router.post("/mask/follow")
@plain
def mask_follow(body: dict = Body(...)):
    from . import masks
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    masks.refuse_unless_ready("follow")
    session = masks.get_session(body.get("session"))
    if session.get("mask") is None:
        raise ValueError(masks.NO_CLICK)
    frames = session["info"]["frames"]
    begin = _int(body.get("start", 0), "The first frame of the shot", 0, max(0, frames - 1))
    end = _int(body.get("end", frames), "The end of the shot", begin + 1, frames)
    merge = body.get("merge") or None
    if merge is not None:
        store.matte_file(merge)                          # checks the name and that the file is here
    return {"id": start("mask-follow", {"session": session["id"], "start": begin, "end": end, "merge": merge})["id"]}


@router.post("/depth")
@plain
def depth(body: dict = Body(...)):
    from . import masks
    from .runner import start
    if not isinstance(body, dict):
        raise ValueError("That request was not understood.")
    masks.refuse_unless_ready("depth")
    source, info = _matte_request_source(body)
    masks.check_frames(info, _int(body.get("frames"), "The page's frame count", 1))
    raw = body.get("shots")
    if raw in (None, []):
        raw = [[0, info["frames"]]]
    if not isinstance(raw, list) or len(raw) > 2000:
        raise ValueError("The shots were not understood.")
    shots = []
    for pair in raw:
        if not isinstance(pair, (list, tuple)) or len(pair) != 2:
            raise ValueError("Each shot must be [first frame, end].")
        s = _int(pair[0], "The first frame of a shot", 0, info["frames"] - 1)
        shots.append([s, _int(pair[1], "The end of a shot", s + 1, info["frames"])])
    shots.sort()
    if any(shots[i][0] < shots[i - 1][1] for i in range(1, len(shots))):
        raise ValueError("Two shots overlap. Each frame can be in one shot only.")
    return {"id": start("depth", {"source": source, "info": info, "shots": shots})["id"]}


@router.post("/mask/close")
@plain
def mask_close(body: dict = Body(default={})):
    from . import masks
    return {"closed": masks.close_session((body or {}).get("session") if isinstance(body, dict) else None)}


_checked_mattes: set = set()


@router.api_route("/matte/{digest}", methods=["GET", "HEAD"])
@plain
def matte(digest: str):
    """A mask or depth file. Its name is its sha256, so it never changes: cached for good."""
    from .mattes import check_digest
    real = store.matte_file(digest)
    if digest not in _checked_mattes:
        if not check_digest(real, digest):
            raise FileNotFoundError("That mask file is damaged. Make the mask again.")
        _checked_mattes.add(digest)
    return FileResponse(real, media_type="application/octet-stream",
                        headers={"Cache-Control": "public, max-age=31536000, immutable", "ETag": f'"{digest}"'})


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
