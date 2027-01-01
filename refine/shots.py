"""Shots: find the cuts in a video, keep the user's corrections, cut each shot to its own file and join the finished
shots back into one video. No model work: everything here is plain frame reading.

A shot file is padded with copies of its last frame up to a length the model accepts (8k + 1 frames); the join takes
only the shot's real frames back, so the finished video has exactly the frames, speed and sound of the original."""
import hashlib
import json
import os
import re
import subprocess

import cv2
import numpy as np

from .area_refine import _ffmpeg, clip_info
from ..hub import paths
from ..hub.video import as_they_come

SHOTS_DIR = os.path.join(str(paths.data_dir("refine")), "_shots")  # Morpho: ~/.crisalida/refine/_shots
CUTS_PATH = os.path.join(SHOTS_DIR, "cuts.json")
MIN_SHOT = 17  # frames: shorter than this is not a shot (a flash, a glitch) and the model needs a few frames anyway
SMALL = (48, 27)


def source_stamp(path):
    return f"{os.path.basename(path)}|{os.path.getsize(path)}" if path and os.path.isfile(path) else ""


def padded(frames):
    """The smallest length of the form 8k + 1 that holds the shot."""
    return (max(int(frames), 1) + 6) // 8 * 8 + 1


def clean_cuts(cuts, total):
    """Sorted first frames of every shot, starting with 0, none closer than MIN_SHOT to the next or to the end."""
    kept = [0]
    for cut in sorted({int(cut) for cut in cuts}):
        if cut - kept[-1] >= MIN_SHOT and total - cut >= MIN_SHOT:
            kept.append(cut)
    return kept


def shots_of(cuts, total):
    """[(first frame, frame after the last)] for every shot."""
    return [(start, (cuts[index + 1] if index + 1 < len(cuts) else total)) for index, start in enumerate(cuts)]


def find_cuts(path):
    """(cuts, number of frames really read). A cut is a frame that differs from the one before far more than its
    neighbours do: a hard cut. Slow fades are not found; the user adds those by hand."""
    cap = cv2.VideoCapture(path)
    jumps, before = [0.0], None
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            small = cv2.resize(frame, SMALL, interpolation=cv2.INTER_AREA).astype(np.float32)
            if before is not None:
                jumps.append(float(np.abs(small - before).mean()))
            before = small
    finally:
        cap.release()
    total = len(jumps) if before is not None else 0
    cuts = []
    for index in range(1, total):
        jump = jumps[index]
        if jump < 14:
            continue
        around = jumps[max(index - 6, 1):index] + jumps[index + 1:index + 7]
        if not around or (jump >= max(around) and jump > 2.5 * float(np.median(around)) + 4):
            cuts.append(index)
    return clean_cuts(cuts, total), total


def _all_cuts():
    try:
        with open(CUTS_PATH, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return {}


def load_cuts(path):
    """(cuts, frames) kept for this video, or None when it was never looked at."""
    saved = _all_cuts().get(source_stamp(path))
    if not isinstance(saved, dict) or not saved.get("total"):
        return None
    return clean_cuts(saved.get("cuts") or [0], int(saved["total"])), int(saved["total"])


def load_off(path):
    """First frames of the shots the user unticked (left as they are)."""
    saved = _all_cuts().get(source_stamp(path))
    return [int(start) for start in saved.get("off") or []] if isinstance(saved, dict) else []


def save_cuts(path, cuts, total, off=None):
    """off=None keeps the unticked shots that still exist after the cuts changed."""
    everything = _all_cuts()
    before = everything.pop(source_stamp(path), None)
    cuts = clean_cuts(cuts, total)
    if off is None:
        off = (before.get("off") or []) if isinstance(before, dict) else []
    everything[source_stamp(path)] = {"cuts": cuts, "total": int(total), "off": sorted({int(start) for start in off} & set(cuts))}
    os.makedirs(SHOTS_DIR, exist_ok=True)
    with open(CUTS_PATH, "w", encoding="utf-8") as handle:
        json.dump(dict(list(everything.items())[-60:]), handle, indent=1)


def cuts_for(path):
    """The kept cuts, or freshly found ones (then kept)."""
    known = load_cuts(path)
    if known is None:
        known = find_cuts(path)
        if known[1]:
            save_cuts(path, *known)
    return known


def shot_path(path, start, end):
    stem = re.sub(r"[^A-Za-z0-9]+", "_", os.path.splitext(os.path.basename(path))[0]).strip("_")[:40] or "video"
    folder = os.path.join(SHOTS_DIR, f"{stem}_{hashlib.sha1(source_stamp(path).encode('utf-8')).hexdigest()[:10]}")
    return os.path.join(folder, f"shot_{start:06d}_{end:06d}.mp4").replace("\\", "/")


# ffmpeg's quick colour conversion loses a little light every time (about 1 step in 255 on reading and 2 on writing), and a video with
# several shots is read and saved three times: it came out visibly darker and yellower. These settings lose nothing (28 Dec 2026).
_EXACT = "flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp"
_TO_YUV = f"scale=out_color_matrix=bt601:out_range=tv:{_EXACT}"


def _frames(path, info):
    """Every frame of a video as OpenCV gives it (bgr24, h x w x 3), with exact colours. OpenCV reads it when ffmpeg cannot."""
    size, seen = info["w"] * info["h"] * 3, 0
    reader = subprocess.Popen([_ffmpeg(), "-loglevel", "error", "-i", path, "-map", "0:v:0", *as_they_come(_ffmpeg()),
                               "-vf", f"scale={info['w']}:{info['h']}:in_color_matrix=bt601:out_range=pc:{_EXACT},format=bgr24", "-f", "rawvideo", "-"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=size)
    try:
        while True:
            data = reader.stdout.read(size)
            if len(data) < size:
                break
            seen += 1
            yield np.frombuffer(data, np.uint8).reshape(info["h"], info["w"], 3)
    finally:
        reader.stdout.close()
        reader.kill()
        reader.wait()
    if not seen:
        cap = cv2.VideoCapture(path)
        try:
            ok, frame = cap.read()
            while ok:
                yield frame
                ok, frame = cap.read()
        finally:
            cap.release()


def cut_shots(path, shots):
    """Write the file of every shot that has none yet, in one read of the video. Returns the files, in order."""
    files = [shot_path(path, start, end) for start, end in shots]
    todo = [(start, end, target) for (start, end), target in zip(shots, files) if not os.path.isfile(target)]
    if not todo:
        return files
    info = clip_info(path)
    os.makedirs(os.path.dirname(files[0]), exist_ok=True)

    def open_writer(target):
        return subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{info['w']}x{info['h']}",
                                 "-r", f"{info['fps']:.6f}", "-i", "-", "-c:v", "libx264", "-crf", "4", "-pix_fmt", "yuv420p",
                                 "-vf", f"pad=ceil(iw/2)*2:ceil(ih/2)*2,{_TO_YUV}", target], stdin=subprocess.PIPE)

    def close_writer(job, last, written):
        if job is None:
            return
        start, end, target, writer = job
        for _ in range(padded(end - start) - written if last is not None else 0):
            writer.stdin.write(last)
        writer.stdin.close()
        writer.wait()
        silent = target + ".silent.mp4"
        dub = subprocess.run([_ffmpeg(), "-y", "-loglevel", "error", "-i", silent, "-ss", f"{start / info['fps']:.6f}", "-t",
                              f"{(end - start) / info['fps']:.6f}", "-i", path, "-map", "0:v", "-map", "1:a?", "-c:v", "copy",
                              "-c:a", "aac", "-b:a", "256k", target], capture_output=True)
        if dub.returncode == 0 and os.path.isfile(target):
            os.remove(silent)
        else:
            os.replace(silent, target)

    source = _frames(path, info)
    waiting = sorted(todo)
    job, last, written, index = None, None, 0, 0
    try:
        while waiting or job is not None:
            frame = next(source, None)
            if frame is None:
                break
            if job is not None and index >= job[1]:
                close_writer(job, last, written)
                job = None
            if job is None and waiting and index >= waiting[0][0]:
                start, end, target = waiting.pop(0)
                job, written = (start, end, target, open_writer(target + ".silent.mp4")), 0
            if job is not None:
                last = np.ascontiguousarray(frame).tobytes()
                job[3].stdin.write(last)
                written += 1
            index += 1
    finally:
        source.close()
        close_writer(job, last, written)
    missing = [target for target in files if not os.path.isfile(target)]
    if missing:
        raise ValueError("Could not cut the video into its shots")
    return files


def join_shots(path, pieces, target, on_frame=None, size_of=None, sound_from=None):
    """pieces: [(finished shot file, its real number of frames)] in order -> one video at the size of the piece
    size_of (the first one when not given), with the speed and the sound of the original.
    sound_from: the frame of the original where these pieces start, when they are only a part of it."""
    info = clip_info(path)
    first = clip_info(size_of or pieces[0][0])
    width, height = first["w"] // 2 * 2, first["h"] // 2 * 2
    total = sum(frames for _, frames in pieces)
    silent = os.path.splitext(target)[0] + "_video_only.mp4"
    writer = subprocess.Popen([_ffmpeg(), "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
                               "-r", f"{info['fps']:.6f}", "-i", "-", "-vf", _TO_YUV, "-c:v", "libx264", "-crf", "10", "-preset", "medium",
                               "-pix_fmt", "yuv420p", silent], stdin=subprocess.PIPE)
    done = 0
    try:
        for piece, frames in pieces:
            read = _frames(piece, clip_info(piece))
            last = None
            try:
                for _ in range(frames):
                    frame = next(read, None)
                    if frame is not None:
                        if frame.shape[1] != width or frame.shape[0] != height:
                            grow = width > frame.shape[1]
                            frame = cv2.resize(frame, (width, height), interpolation=cv2.INTER_LANCZOS4 if grow else cv2.INTER_AREA)
                        last = np.ascontiguousarray(frame).tobytes()
                    if last is None:
                        raise ValueError(f"Could not read {os.path.basename(piece)}")
                    writer.stdin.write(last)  # a piece that came back short holds its last frame: the sound stays in place
                    done += 1
                    if on_frame is not None:
                        on_frame(done, total)
            finally:
                read.close()
    finally:
        writer.stdin.close()
        writer.wait()
    if not os.path.isfile(silent):
        raise ValueError("Could not write the finished video")
    part = [] if sound_from is None else ["-ss", f"{sound_from / info['fps']:.6f}", "-t", f"{total / info['fps']:.6f}"]
    for audio in ([["-c:a", "copy"]] if sound_from is None else []) + [["-c:a", "aac", "-b:a", "256k"]]:
        dub = subprocess.run([_ffmpeg(), "-y", "-loglevel", "error", "-i", silent, *part, "-i", path, "-map", "0:v", "-map", "1:a?",
                              "-c:v", "copy", *audio, target], capture_output=True)  # no -shortest: every frame stays
        if dub.returncode == 0 and os.path.isfile(target):
            os.remove(silent)
            return target
    os.replace(silent, target)
    return target
