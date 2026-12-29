"""The face net: the points Morpho follows a face with, for every picture of a clip, so the page can draw them on the playing video.

Only to look at (owner, 29 Dec 2026: "how the model detects the face actually running"). It changes nothing in the skin and is never in a finished video.
    lines()        which points are joined by a line
    of(track, i)   the points of one followed picture, for the still one
    ask(path)      starts finding them in the whole clip, or says how far it is
    points(name)   the result: for every face, every picture, 468 points of three small whole numbers (across, down, how much it looks at the camera), each 1/20000"""
from __future__ import annotations

import hashlib
import threading
from collections import OrderedDict

ONE = 20000
KEEP = 6
_jobs, _lock, _busy = OrderedDict(), threading.Lock(), threading.Lock()


def lines():
    import numpy as np
    from .skin_follow import F
    f = F[(F < 468).all(1)]
    pairs = np.unique(np.sort(np.vstack([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]), 1), axis=0)
    return [int(a) for a in pairs.ravel()]


def _toward(p):
    """p = pictures x 468 x 3 -> how much each point looks at the camera, -1..1"""
    import numpy as np
    from .skin_follow import F
    f = F[(F < 468).all(1)]
    q = np.cross(p[:, f[:, 1]] - p[:, f[:, 0]], p[:, f[:, 2]] - p[:, f[:, 0]])
    out = np.zeros_like(p)
    for i in range(len(p)):
        for k in range(3):
            out[i, :, k] = np.bincount(f.ravel(), np.repeat(q[i, :, k], 3), 468)
    z = out[..., 2] / (np.linalg.norm(out, axis=2) + 1e-9)
    return z * np.sign(np.median(z, axis=1, keepdims=True))


def of(track, i, up, left, top, wide, high):
    """The points of one followed picture inside a cut-out of it: [across, down, toward] for each, 0..1. up = how much bigger the picture was made."""
    import numpy as np
    p = track.P[i][:468].astype(np.float64)
    xy = ((p[:, :2] + .5) * track.win[i, 0] + track.win[i, 1:]) * up
    return np.round(np.c_[(xy - [left, top]) / [wide, high], _toward(p[None])[0]], 4).tolist()


def _find(job, path):
    import numpy as np
    from . import skin_follow
    from .area_refine import _ffmpeg, clip_info
    try:
        with _busy:                                                             # one clip at a time
            if job["stop"]:
                return
            info = clip_info(path)
            w, h, n = info["w"], info["h"], info["n"]
            k = min(1., 960 / max(w, h))
            sw, sh = max(int(w * k) // 2 * 2, 2), max(int(h * k) // 2 * 2, 2)
            with skin_follow.few_threads():
                runs = skin_follow.find_faces(skin_follow.frames_of(_ffmpeg(), path, sw, sh, 0, n, float(info["fps"] or 24)), lambda s: job.update(share=round(s, 3)), n, lambda: job["stop"])
            if runs is None:
                return
            faces, data = [], []
            for run in runs:
                p = run["points"][:, :468].astype(np.float64)
                if len(p) < min(4, n):
                    continue                                                    # seen for a moment only: a wrong find
                calm = p.copy()
                calm[1:-1] = p[1:-1] * .5 + (p[:-2] + p[2:]) * .25              # the points tremble a little from picture to picture
                z = _toward(calm)
                faces.append({"start": int(run["start"]), "n": len(p)})
                data.append(np.clip(np.round(np.dstack([calm[..., :2] / [sw, sh], z]) * ONE), -32767, 32767).astype("<i2").tobytes())
            job.update(faces=faces, data=b"".join(data), share=1., ready=True)
    except Exception as error:
        job["error"] = str(error) or type(error).__name__


def ask(path):
    from .skin import _stamp
    name = hashlib.sha1(f"net|{_stamp(path)}".encode("utf-8")).hexdigest()[:16]
    with _lock:
        job = _jobs.get(name)
        if job is None or job["error"] or job["stop"]:
            for other in _jobs.values():
                if not other["ready"]:
                    other["stop"] = True                                        # another clip is on screen now
            job = _jobs[name] = {"share": 0., "ready": False, "error": "", "stop": False, "faces": [], "data": b""}
            threading.Thread(target=_find, args=(job, path), daemon=True, name="morpho-face-net").start()
        _jobs.move_to_end(name)
        while len(_jobs) > KEEP:
            _jobs.popitem(last=False)
    return {"id": name, "ready": job["ready"], "share": job["share"], "error": job["error"], "faces": job["faces"]}


def points(name):
    job = _jobs.get(str(name))
    if job is None or not job["ready"]:
        raise FileNotFoundError("This face net is not kept any more. Switch it off and on again.")
    return job["data"]
