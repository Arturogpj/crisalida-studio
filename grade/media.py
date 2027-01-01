"""The CPU half of the grade jobs: read a shot frame for frame, build Ripple's guide clip, fix the one-frame delay and put the
sound back, and lay an AI-edited still exactly over the frame it came from.

numpy and cv2 are imported inside the functions (the package must import without them). Every number comes from the presets
(passed in as dicts); nothing here talks to WanGP."""
from __future__ import annotations

import json
import os
import subprocess
from fractions import Fraction

from . import store
from ..hub.video import as_they_come

_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)   # never flash a console window on the owner's screen
_MATRICES = {"bt709": "bt709", "smpte170m": "smpte170m", "bt470bg": "bt470bg", "fcc": "fcc"}


class MediaError(Exception):
    """A plain sentence for the person using the page."""


def _run(command, *, stdin=None, timeout=600, keep=None):
    if keep is not None and keep.get("_stop"):
        raise MediaError("Stopped.")
    process = subprocess.Popen(command, stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_NO_WINDOW)
    if keep is not None:
        keep["_proc"] = process
    try:
        out, err = process.communicate(stdin, timeout=timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        raise MediaError("The video tool took too long and was stopped.")
    finally:
        if keep is not None:
            keep["_proc"] = None
    if process.returncode != 0:
        raise MediaError(f"The video tool failed: {err.decode('utf-8', 'replace').strip().splitlines()[-1:] or ['no message']}")
    return out


# ---- facts about a clip ----

def probe(path) -> dict:
    """{width, height, frames, fps (float), rate ('24/1'), seconds, audio (bool), matrix ('' = not tagged)}. Frames are COUNTED."""
    out = _run([store.ffmpeg("ffprobe"), "-v", "error", "-count_frames", "-show_entries",
                "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,color_space,color_transfer:format=duration",
                "-of", "json", str(path)], timeout=300)
    data = json.loads(out.decode("utf-8", "replace") or "{}")
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), None)
    if not video:
        raise MediaError(f"{os.path.basename(str(path))} has no picture this tool can read.")
    rate = video.get("r_frame_rate") or video.get("avg_frame_rate") or "24/1"
    try:
        fps = float(Fraction(rate))
    except (ValueError, ZeroDivisionError):
        rate, fps = "24/1", 24.0
    if not 1 <= fps <= 240:
        rate, fps = "24/1", 24.0
    frames = int(video.get("nb_read_frames") or 0)
    return {"width": int(video["width"]), "height": int(video["height"]), "frames": frames, "fps": fps, "rate": rate,
            "seconds": round(frames / fps, 3) if frames else float((data.get("format") or {}).get("duration") or 0),
            "audio": any(s.get("codec_type") == "audio" for s in data.get("streams", [])),
            "matrix": _MATRICES.get(str(video.get("color_space") or ""), ""),
            "transfer": str(video.get("color_transfer") or "")}


HDR_TRANSFERS = ("smpte2084", "arib-std-b67")   # PQ, HLG
# HDR to normal colour for the mask and depth models only (the person's picture is never changed by this): linear light,
# BT.709 colours, Hable tone curve, then BT.709 again. Needs ffmpeg's zscale (WanGP's ffmpeg has it).
_TONEMAP = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"


def read_frames_for_ai(path, start: int, count: int, width: int, height: int, info=None, keep=None):
    """Frames start .. start+count-1, one at a time, as BGR uint8 (height, width, 3) at width x height, for the mask and depth
    models. An HDR clip (PQ or HLG) is tone-mapped to 8 bits first, so the models see a normal picture. A generator: frames are
    decoded as they are asked for (a long shot is never held whole); stopping early stops ffmpeg.
    keep: a job record; its "_stop" ends the reading with MediaError("Stopped.")."""
    import numpy as np
    info = info or probe(path)
    start, count = int(start), int(count)
    if count < 1:
        return
    chain = [f"select=between(n\\,{start}\\,{start + count - 1})"]
    if info.get("transfer") in HDR_TRANSFERS:
        chain.append(_TONEMAP)
    if (info["width"], info["height"]) != (width, height) or info.get("transfer") in HDR_TRANSFERS:
        chain.append(f"scale={width}:{height}:flags=area" + (f":in_color_matrix={info['matrix']}" if info.get("matrix") else ""))
    command = [store.ffmpeg(), "-v", "error", "-nostdin", "-i", str(path), "-map", "0:v:0", "-vf", ",".join(chain), *as_they_come(store.ffmpeg()),
               "-frames:v", str(count), "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    if keep is not None and keep.get("_stop"):
        raise MediaError("Stopped.")
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_NO_WINDOW)
    if keep is not None:
        keep["_proc"] = process
    size = width * height * 3
    got = 0
    try:
        while got < count:
            if keep is not None and keep.get("_stop"):
                raise MediaError("Stopped.")
            raw = _read_exact(process.stdout, size)
            if raw is None:
                break
            got += 1
            yield np.frombuffer(raw, dtype=np.uint8).reshape(height, width, 3)
    finally:
        try:
            process.kill()
        except Exception:
            pass
        err = b""
        try:
            err = process.stderr.read() or b""
        except Exception:
            pass
        process.wait()
        if keep is not None and keep.get("_proc") is process:
            keep["_proc"] = None
    if got == 0:
        why = err.decode("utf-8", "replace").strip().splitlines()[-1:] or ["no frame came out"]
        raise MediaError(f"No frame could be read from that part of the clip ({why[0]}).")


def read_frames(path, start: int, count: int, width: int, height: int, info=None, keep=None):
    """Frames start .. start+count-1 of a clip, exactly as decoded (no frame dropped or doubled), as BGR uint8
    (count, height, width, 3), scaled to width x height when that is not the clip's own size."""
    import numpy as np
    info = info or probe(path)
    chain = [f"select=between(n\\,{int(start)}\\,{int(start) + int(count) - 1})"]
    if (info["width"], info["height"]) != (width, height):
        chain.append(f"scale={width}:{height}:flags=lanczos")
    raw = _run([store.ffmpeg(), "-v", "error", "-nostdin", "-i", str(path), "-vf", ",".join(chain), *as_they_come(store.ffmpeg()),
                "-f", "rawvideo", "-pix_fmt", "bgr24", "-"], timeout=1800, keep=keep)
    size = width * height * 3
    got = len(raw) // size
    if got == 0:
        raise MediaError("No frame could be read from that part of the clip.")
    return np.frombuffer(raw[: got * size], dtype=np.uint8).reshape(got, height, width, 3)


def _encoder_args(settings: dict, matrix: str) -> list[str]:
    args = ["-c:v", "libx264", "-crf", str(settings["crf"]), "-preset", str(settings["preset"]), "-pix_fmt", str(settings["pix_fmt"])]
    if matrix:  # the source was tagged: write the same matrix and say so, so players show the same colours
        args = ["-vf", f"scale=out_color_matrix={matrix}"] + args + ["-colorspace", matrix]
    return args


def write_video(frames, out_path, rate: str, settings: dict, *, sound=None, sound_start=0.0, sound_seconds=None, matrix="", keep=None):
    """BGR frames -> H.264 mp4 at the given rate. sound: a clip whose audio from sound_start (s) is laid under it."""
    count, height, width = frames.shape[:3]
    command = [store.ffmpeg(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
               "-r", rate, "-i", "-"]
    codec = str(settings.get("audio_codec", "aac"))
    if sound:
        command += ["-ss", f"{sound_start:.6f}"]
        if sound_seconds:
            command += ["-t", f"{sound_seconds:.6f}"]
        command += ["-i", str(sound), "-map", "0:v", "-map", "1:a?", "-c:a", codec]
        if codec != "copy":
            command += ["-b:a", str(settings.get("audio_bitrate", "192k"))]
    command += _encoder_args(settings, matrix) + ["-movflags", "+faststart", str(out_path)]
    import numpy as np
    data = np.ascontiguousarray(frames).tobytes()
    try:
        _run(command, stdin=data, timeout=3600, keep=keep)
    except MediaError:
        if not (sound and codec == "copy") or (keep is not None and keep.get("_stop")):
            raise
        # the source's sound cannot be copied into an mp4 as it is (pcm in a .mov, for example): encode it instead
        fallback = dict(settings, audio_codec=str(settings.get("audio_fallback", "aac")))
        return write_video(frames, out_path, rate, fallback, sound=sound, sound_start=sound_start, sound_seconds=sound_seconds,
                           matrix=matrix, keep=keep)
    return str(out_path)


# ---- the shot plan: how many frames LTX renders and how the answer is cut back ----

def frame_plan(frames: int, rules: dict) -> dict:
    """frames = the shot's own length. -> {render: N (8n+1), shot, pad (source frames repeated in the guide), hold (output
    frames held at the end), note (one plain sentence, '' when nothing special happens)}."""
    step, low, high = int(rules["step"]), int(rules["min"]), int(rules["max"])
    frames = int(frames)
    if frames < 2:
        raise MediaError("This shot is too short to re-render: it needs at least two frames.")
    render = max(low, frames)
    render = render + (-(render - 1)) % step       # the next 8n+1 at or above
    if render > high:
        raise MediaError(f"This shot is {frames} frames long; the AI can re-render at most {high} frames at a time. Cut it into shorter shots first.")
    # The guide is [edited still] + source frames 0 .. render-2, and the answer runs one frame late: dropping its first frame
    # leaves render-1 frames that line up with the source.
    usable = render - 1
    pad = max(0, (render - 1) - frames)            # guide frames past the shot's end: its last frame repeated
    hold = max(0, frames - usable)                 # answer frames missing at the end: its last frame held
    if render == frames:
        note = (f"This shot has {frames} frames, a length the AI can render as it is; because its answer runs one frame late, "
                f"the last frame is shown twice.")
    else:
        note = (f"This shot has {frames} frames; the AI renders in steps of 8 frames plus one, so it renders {render} "
                f"(the shot's last frame repeated to fill) and keeps your {frames}.")
    return {"render": render, "shot": frames, "pad": pad, "hold": hold, "note": note}


def render_size(width: int, height: int, rules: dict) -> tuple[int, int]:
    """The shot's own size on a multiple of 32, shrunk to the pixel budget (the shape kept as near as the grid allows)."""
    multiple, budget = int(rules["multiple"]), int(rules["max_pixels"])
    scale = min(1.0, (budget / float(width * height)) ** 0.5)
    w = max(multiple, int(round(width * scale / multiple)) * multiple)
    h = max(multiple, int(round(height * scale / multiple)) * multiple)
    while w * h > budget:
        if w / width >= h / height:
            w -= multiple
        else:
            h -= multiple
    return w, h


def build_guide(source, start: int, plan: dict, still_path, size: tuple[int, int], out_path, guide_rules: dict, keep=None) -> dict:
    """Ripple's guide clip: [edited still] + source frames start .. start+N-2 at the render size, crf 4, the source's sound of the
    same span. The file name must carry the area marker so the tiling hook stands aside."""
    import cv2
    import numpy as np
    if guide_rules["name_marker"] not in os.path.basename(str(out_path)):
        raise MediaError("Internal: the guide clip's name must carry the area marker.")
    info = probe(source)
    width, height = size
    wanted = plan["render"] - 1 - plan["pad"]
    frames = read_frames(source, start, wanted, width, height, info=info, keep=keep)
    if len(frames) < wanted:
        raise MediaError(f"Only {len(frames)} of the {wanted} frames of this shot could be read from the clip.")
    still = cv2.imdecode(np.fromfile(str(still_path), dtype=np.uint8), cv2.IMREAD_COLOR)
    if still is None:
        raise MediaError("The edited frame could not be read.")
    if still.shape[:2] != (height, width):
        still = cv2.resize(still, (width, height), interpolation=cv2.INTER_LANCZOS4 if still.shape[1] < width else cv2.INTER_AREA)
    parts = [still[None], frames]
    if plan["pad"]:
        parts.append(np.repeat(frames[-1:], plan["pad"], axis=0))
    sequence = np.concatenate(parts, axis=0)
    assert len(sequence) == plan["render"], (len(sequence), plan)
    write_video(sequence, out_path, info["rate"], guide_rules, sound=source if info["audio"] else None,
                sound_start=start / info["fps"], sound_seconds=plan["render"] / info["fps"], matrix=info["matrix"], keep=keep)
    return {"path": str(out_path), "frames": len(sequence), "width": width, "height": height, "rate": info["rate"]}


def fix_delay(rendered, source, start: int, plan: dict, out_path, post_rules: dict, keep=None, still=None, hold_rules=None) -> dict:
    """The answer runs one frame late: drop its first frame(s), keep the shot's length (holding the last frame if short), scale back
    to the source's own size, and lay the source's own sound of the shot under it.
    still + hold_rules (with "on": true): also hold the edited still's colour strength and brightness over the shot (colour_hold)."""
    import numpy as np
    src = probe(source)
    got = probe(rendered)
    drop = int(post_rules["drop_first"])
    frames = read_frames(rendered, drop, max(1, min(got["frames"] - drop, plan["shot"])), src["width"], src["height"], info=got, keep=keep)
    held = plan["shot"] - len(frames)
    if held > 0:
        frames = np.concatenate([frames, np.repeat(frames[-1:], held, axis=0)], axis=0)
    hold = None
    if still is not None and hold_rules and hold_rules.get("on"):
        frames, hold = colour_hold(frames, still, source, start, src, hold_rules, keep=keep)
    write_video(frames, out_path, src["rate"], post_rules, sound=source if src["audio"] else None, sound_start=start / src["fps"],
                sound_seconds=plan["shot"] / src["fps"], matrix=src["matrix"], keep=keep)
    return {"file": str(out_path), "width": src["width"], "height": src["height"], "frames": int(len(frames)), "held": max(0, held),
            "rendered_frames": got["frames"], "seconds": round(plan["shot"] / src["fps"], 3), "audio": src["audio"], "colour_hold": hold}


# ---- colour hold: the re-render keeps the still's colour strength and brightness from start to end ----

def _lab_stats(bgr):
    """(L mean, chroma mean, L spread) of BGR uint8 frames in cv2's Lab (L 0..100, a/b around 0)."""
    import cv2
    import numpy as np
    lab = cv2.cvtColor(bgr.astype(np.float32) / 255.0, cv2.COLOR_BGR2Lab)
    return float(lab[..., 0].mean()), float(np.hypot(lab[..., 1], lab[..., 2]).mean()), float(lab[..., 0].std())


def colour_hold(frames, still, source, start: int, src_info: dict, rules: dict, keep=None):
    """Ripple carries a regrade through the shot, but its colour slowly drifts (on a relight, saturation climbed 10 to 15% over
    3 s). Per frame k, the colour strength (Lab chroma) is scaled and the brightness (Lab L mean) shifted toward
        expected chroma = still chroma x (source chroma at k / source chroma at frame 0) ^ follow
        expected L      = still L + (source L at k - source L at frame 0) x (still L spread / source L spread at frame 0) x follow
    (source numbers smoothed over smooth_frames; follow 0.5 by default: a regrade usually narrows how much colour moves)
    so changes that are really in the shot (a light coming on, a face turning) stay, and only the drift goes.
    Nothing spatial is touched. Every limit is in rules (grade/presets/regrade.json, post.colour_hold).
    frames: BGR uint8 (count, h, w, 3), already in step with the source from frame `start`. still: path or BGR picture.
    -> (frames, facts)"""
    import cv2
    import numpy as np
    count, height, width = frames.shape[:3]
    still_bgr = read_picture(still) if isinstance(still, (str, os.PathLike)) else still
    work_w = int(rules.get("work_width", 320))
    small = (work_w, max(8, int(round(height * work_w / float(width)))))
    shrink = lambda picture: cv2.resize(picture, small, interpolation=cv2.INTER_AREA)
    s_L, s_C, s_sd = _lab_stats(shrink(still_bgr))
    source_small = read_frames(source, start, count, small[0], small[1], info=src_info, keep=keep)
    if len(source_small) < count:
        source_small = np.concatenate([source_small, np.repeat(source_small[-1:], count - len(source_small), axis=0)], axis=0)
    src_stats = np.array([_lab_stats(f) for f in source_small], dtype=np.float64)
    radius = max(0, int(rules.get("smooth_frames", 9)) // 2)       # the source's own changes, smoothed over time (no flicker)
    if radius:
        padded = np.concatenate([np.repeat(src_stats[:1], radius, 0), src_stats, np.repeat(src_stats[-1:], radius, 0)])
        kernel = np.ones(2 * radius + 1) / (2 * radius + 1)
        src_stats = np.stack([np.convolve(padded[:, i], kernel, mode="valid") for i in range(3)], axis=1)
    follow = float(rules.get("follow_source", 0.5))
    r_L0, r_C0, r_sd0 = (float(v) for v in src_stats[0])
    slope = min(float(rules.get("max_slope", 2.0)), max(float(rules.get("min_slope", 0.5)), s_sd / max(r_sd0, 1e-3)))
    lo_c, hi_c = float(rules.get("min_scale", 0.7)), float(rules.get("max_scale", 1.4))
    max_shift, strength = float(rules.get("max_shift_L", 10.0)), float(rules.get("strength", 1.0))
    out = np.empty_like(frames)
    before, after = [], []
    for k in range(count):
        if keep is not None and keep.get("_stop"):
            raise MediaError("Stopped.")
        r_L, r_C = float(src_stats[k][0]), float(src_stats[k][1])
        want_C = s_C * (r_C / max(r_C0, 1e-3)) ** follow
        want_L = s_L + (r_L - r_L0) * slope * follow
        lab = cv2.cvtColor(frames[k].astype(np.float32) / 255.0, cv2.COLOR_BGR2Lab)
        o_L, o_C, _ = _lab_stats(shrink(frames[k]))
        scale = 1.0 + strength * (min(hi_c, max(lo_c, want_C / max(o_C, 1e-3))) - 1.0)
        shift = strength * min(max_shift, max(-max_shift, want_L - o_L))
        lab[..., 1:] *= scale
        lab[..., 0] += shift
        out[k] = np.clip(cv2.cvtColor(lab, cv2.COLOR_Lab2BGR) * 255.0 + 0.5, 0, 255).astype(np.uint8)
        before.append(o_C)
        after.append(o_C * scale)
    spread = lambda values: round(float(max(values) - min(values)) / max(1e-3, float(np.mean(values))), 3)
    return out, {"on": True, "chroma_spread_before": spread(before), "chroma_spread_after": spread(after), "slope": round(slope, 3)}


# ---- an AI-edited still back onto its frame ----

def _edges(grey):
    """Log gradient magnitude: the shapes of a picture, nearly blind to its colours (an edit may change every colour)."""
    import cv2
    import numpy as np
    g = cv2.GaussianBlur(grey.astype(np.float32), (0, 0), 1.0)
    gx, gy = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3)
    return np.log1p(cv2.magnitude(gx, gy))


def align_edit(edit_bgr, frame_bgr, rules: dict) -> tuple:
    """-> (the edit at exactly the frame's size, laid over it, {how, score, scale_x, scale_y, shift_x, shift_y, residual}).
    Stretch the whole answer to the frame's size, then find the small affine move that best lays its shapes on the frame's
    (ECC on edge pictures at work_width); a move beyond the limits is not trusted and the measured fallback is used instead."""
    import cv2
    import numpy as np
    height, width = frame_bgr.shape[:2]
    stretched = cv2.resize(edit_bgr, (width, height), interpolation=cv2.INTER_AREA if edit_bgr.shape[1] > width else cv2.INTER_LANCZOS4)
    k = min(1.0, float(rules["work_width"]) / width)
    small = (max(16, int(round(width * k))), max(16, int(round(height * k))))
    a = _edges(cv2.cvtColor(cv2.resize(frame_bgr, small, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY))
    b = _edges(cv2.cvtColor(cv2.resize(stretched, small, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY))
    criteria = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, int(rules["ecc_iterations"]), float(rules["ecc_epsilon"]))
    limit_s, limit_t = float(rules["max_scale_change"]), float(rules["max_shift_share"])

    def ecc(x, y, start):
        try:
            return cv2.findTransformECC(x, y, start.astype(np.float32), cv2.MOTION_AFFINE, criteria, None, 5)
        except cv2.error:
            return -1.0, None

    def trusted(score, M):
        sx, sy = float(np.hypot(M[0, 0], M[1, 0])), float(np.hypot(M[0, 1], M[1, 1]))
        shear = abs(float(M[0, 1])) + abs(float(M[1, 0]))
        return (score >= float(rules["ecc_min_score"]) and abs(sx - 1) <= limit_s and abs(sy - 1) <= limit_s
                and shear <= float(rules["max_shear"]) and abs(M[0, 2]) <= limit_t * width and abs(M[1, 2]) <= limit_t * height)

    # Coarse to fine: a quarter-size pass first (from no move, and from the plain shift that phase correlation finds), then
    # the work size. The best trusted answer wins.
    a4, b4 = cv2.pyrDown(cv2.pyrDown(a)), cv2.pyrDown(cv2.pyrDown(b))
    (dx, dy), _ = cv2.phaseCorrelate(a4, b4, cv2.createHanningWindow((a4.shape[1], a4.shape[0]), cv2.CV_32F))
    best, how, score, M = None, "fallback", 0.0, None
    for tx, ty in ((0.0, 0.0), (dx, dy), (-dx, -dy)):
        coarse_score, coarse = ecc(a4, b4, np.array([[1, 0, tx], [0, 1, ty]], np.float64))
        if coarse is None:
            continue
        start = coarse.astype(np.float64).copy()
        start[:, 2] *= a.shape[1] / float(a4.shape[1])
        fine_score, fine = ecc(a, b, start)
        if fine is None:
            continue
        full = fine.astype(np.float64).copy()
        full[:, 2] /= k                                 # shift in pixels of the full frame
        if trusted(fine_score, full) and (best is None or fine_score > best[0]):
            best = (fine_score, full)
    if best is not None:
        how, score, M = "ecc", best[0], best[1]
    else:
        how = "fallback"
        F = np.array(rules["fallback_affine"], dtype=np.float64)
        fw, fh = rules["fallback_affine_for_size"]
        M = F.copy()
        M[0, 2] *= width / float(fw)
        M[1, 2] *= height / float(fh)
    # M maps frame pixels to stretched-edit pixels (ECC's convention), so it is applied as an inverse map.
    aligned = cv2.warpAffine(stretched, M, (width, height), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
    check = _edges(cv2.cvtColor(cv2.resize(aligned, small, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY))
    window = cv2.createHanningWindow((a.shape[1], a.shape[0]), cv2.CV_32F)
    (rx, ry), _ = cv2.phaseCorrelate(a, check, window)
    facts = {"how": how, "score": round(float(score), 3), "scale_x": round(float(M[0, 0]), 4), "scale_y": round(float(M[1, 1]), 4),
             "shift_x": round(float(M[0, 2]), 2), "shift_y": round(float(M[1, 2]), 2),
             "residual_px": round(float(np.hypot(rx, ry)) / k, 2), "edit_size": [int(edit_bgr.shape[1]), int(edit_bgr.shape[0])]}
    return aligned, facts


def read_picture(path):
    import cv2
    import numpy as np
    picture = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
    if picture is None:
        raise MediaError(f"{os.path.basename(str(path))} could not be read as a picture.")
    return picture


def write_png(picture, path) -> str:
    import cv2
    ok, data = cv2.imencode(".png", picture)
    if not ok:
        raise MediaError("The picture could not be saved.")
    data.tofile(str(path))
    return str(path)


def nearest_resolution(width: int, height: int, choices) -> str:
    """The size to ask the image model for: the choice whose shape is closest to the frame's."""
    import math
    want = math.log(width / float(height))
    return min(choices, key=lambda c: abs(math.log(int(c.split("x")[0]) / float(int(c.split("x")[1]))) - want))


# ---- HDR: put the clip's own HDR brightness back onto the graded picture ----

def _pq_to_nits_table():
    import numpy as np
    code = np.arange(65536, dtype=np.float64) / 65535.0
    m1, m2, c1, c2, c3 = 2610 / 16384, 2523 / 4096 * 128, 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
    p = np.power(code, 1 / m2)
    return (10000.0 * np.power(np.maximum(p - c1, 0) / (c2 - c3 * p), 1 / m1)).astype(np.float32)


def _hlg_to_nits_table(peak=1000.0):
    import numpy as np
    code = np.arange(65536, dtype=np.float64) / 65535.0
    a, b, c = 0.17883277, 0.28466892, 0.55991073
    scene = np.where(code <= 0.5, code * code / 3.0, (np.exp((code - c) / a) + b) / 12.0)
    return (peak * np.power(scene, 1.2)).astype(np.float32)      # a per-channel reading of HLG's display light; close enough for a gain


def _nits_to_pq(nits):
    import numpy as np
    m1, m2, c1, c2, c3 = 2610 / 16384, 2523 / 4096 * 128, 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
    y = np.power(np.clip(nits, 0, 10000) / 10000.0, m1)
    return np.power((c1 + c2 * y) / (1 + c3 * y), m2)


def _pipe_in(path, width, height, pix_fmt, extra=""):
    chain = f"scale={width}:{height}:flags=bicubic" + (":" + extra if extra else "") + f",format={pix_fmt}"
    return subprocess.Popen([store.ffmpeg(), "-v", "error", "-nostdin", "-i", str(path), "-map", "0:v:0", "-vf", chain, *as_they_come(store.ffmpeg()),
                             "-f", "rawvideo", "-pix_fmt", pix_fmt, "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=_NO_WINDOW)


def _read_exact(pipe, size):
    data = pipe.read(size)
    while data and len(data) < size:
        more = pipe.read(size - len(data))
        if not more:
            break
        data += more
    return data if data and len(data) == size else None


def hdr_finish(source, graded, base, out_path, rules: dict, transfer="pq", keep=None, tell=None) -> dict:
    """source: the person's HDR clip. base: the same clip as the page saw it (normal colour, no look). graded: the same with the look.
    Every pixel of the graded picture gets the brightness the HDR clip had over the page's view of it (a gain, like a gain map),
    then goes out as HDR10 (HEVC 10 bit, BT.2020, PQ) with the clip's own sound."""
    import cv2
    import numpy as np
    info = probe(source)
    width, height, total = info["width"], info["height"], max(1, info["frames"])
    white, floor, peak = float(rules.get("sdr_white_nits", 203)), float(rules.get("floor_nits", 1.0)), float(rules.get("peak_nits", 1000))
    low, high, blur = float(rules.get("min_gain", 0.05)), float(rules.get("max_gain", 60)), float(rules.get("gain_blur", 1.2))
    knee = float(rules.get("highlight_colour_from", 0.75))
    to_nits = _hlg_to_nits_table(peak) if transfer == "hlg" else _pq_to_nits_table()
    sdr = (np.power(np.arange(256, dtype=np.float32) / 255.0, float(rules.get("sdr_gamma", 2.2))) * white).astype(np.float32)   # code -> nits
    w2020 = np.array([0.2627, 0.6780, 0.0593], np.float32)
    w709 = np.array([0.2126, 0.7152, 0.0722], np.float32)
    to2020 = np.array([[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0114], [0.0164, 0.0880, 0.8956]], np.float32)
    readers = [_pipe_in(source, width, height, "rgb48le", "in_color_matrix=bt2020:in_range=limited"),
               _pipe_in(base, width, height, "rgb24"), _pipe_in(graded, width, height, "rgb24")]
    x265 = "hdr-opt=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:" \
           "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L({0},1):max-cll={1},{2}".format(int(peak * 10000), int(peak), int(rules.get("max_fall", 400)))
    command = [store.ffmpeg(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", f"{width}x{height}", "-r", info["rate"], "-i", "-"]
    if info["audio"]:
        command += ["-i", str(source), "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
    command += ["-vf", "scale=out_color_matrix=bt2020:out_range=limited,format=yuv420p10le", "-c:v", "libx265", "-preset", str(rules.get("preset", "medium")),
                "-crf", str(rules.get("crf", 16)), "-x265-params", x265, "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc",
                "-color_range", "tv", "-tag:v", "hvc1", "-movflags", "+faststart", str(out_path)]
    writer = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=_NO_WINDOW)
    if keep is not None:
        keep["_proc"] = writer
    done, top = 0, 0.0
    try:
        while True:
            if keep is not None and keep.get("_stop"):
                raise MediaError("Stopped.")
            raw = [_read_exact(readers[0].stdout, width * height * 6), _read_exact(readers[1].stdout, width * height * 3), _read_exact(readers[2].stdout, width * height * 3)]
            if any(part is None for part in raw):
                break
            hdr = to_nits[np.frombuffer(raw[0], np.uint16).reshape(height, width, 3)]
            seen = sdr[np.frombuffer(raw[1], np.uint8).reshape(height, width, 3)]
            look = sdr[np.frombuffer(raw[2], np.uint8).reshape(height, width, 3)]
            gain = (hdr @ w2020 + floor) / (seen @ w709 + floor)
            if blur > 0:
                gain = cv2.GaussianBlur(gain, (0, 0), blur)
            np.clip(gain, low, high, out=gain)
            out = (look * gain[..., None]) @ to2020.T
            if knee < 1:   # where the page's view had burned to white, the colour of the light comes from the HDR clip itself
                share = np.clip((seen.max(axis=2) / white - knee) / (1 - knee), 0, 1) ** 2
                light = hdr @ w2020
                own = hdr / (light[..., None] + 1e-3) * (out @ w2020)[..., None]
                out = out + (own - out) * share[..., None]
            out = np.clip(out, 0, peak)
            top = max(top, float(out.max()))
            writer.stdin.write((_nits_to_pq(out) * 65535.0 + 0.5).astype(np.uint16).tobytes())
            done += 1
            if tell is not None and done % 4 == 0:
                tell(done / total)
    except BrokenPipeError:
        pass
    finally:
        for reader in readers:
            try:
                reader.kill()
            except Exception:
                pass
        try:
            writer.stdin.close()
        except Exception:
            pass
        err = writer.stderr.read().decode("utf-8", "replace").strip()
        code = writer.wait()
        if keep is not None:
            keep["_proc"] = None
    if keep is not None and keep.get("_stop"):
        raise MediaError("Stopped.")
    if code != 0 or not done:
        raise MediaError("The HDR file could not be written: " + (err.splitlines()[-1] if err else "no frames came through."))
    return {"file": str(out_path), "width": width, "height": height, "frames": done, "seconds": round(done / info["fps"], 3),
            "audio": info["audio"], "peak_nits": round(top, 1)}
