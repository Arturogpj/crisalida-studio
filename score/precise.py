"""Exact instrument timing: Record, section by section ("ACE plans each part, YuE2 plays the whole song").

The normal Record plays the whole sketch in one go from one description, so the model decides when instruments come in.
Here each section of the sketch is recorded by ACE Music on its own, with that section's own words, from up to 4 bars
before it (so the take is already playing when the section starts) to 1 bar after it (so it has not ended yet). The bars
are found in every take, ACE's audio codes (25 per second) are cut where the section's notes are and joined on the bar
lines, and YuE2 plays the joined codes as one song. Nothing is bent or crossfaded afterwards: YuE2's playing is the result.

Tested by hand on 17 Dec 2026 (docs/STATE.md, "Dark pulse song 2"): joins within 12 ms of the beat as YuE2 played them.
About 4 times slower than the normal Record (one ACE recording of about 40 s per section, plus YuE2).

Needs the WanGP local patches of 17 Dec 2026 (ACE saves its codes, YuE2 plays given codes). Pure functions first (they are
tested without WanGP), the job runner last."""
import json
import os
import secrets
import time

RATE = 25            # audio codes per second (ACE Music and YuE2 share them)
RUN_UP, RUN_OUT = 4, 1
LONGEST = 60.0       # seconds: ACE stopped early on longer scores (about 71 s of 88), so a longer section is split
SR, HOP = 22050, 256
FPS = SR / HOP
NO_CHORD = ("N", "NC", "N.C.", "")


# ------------------------------------------------------------------ the score: bars, slices, the takes to record
def bar_starts(song):
    """Where every bar starts, in quarters (bars may differ in length), plus the end of the score."""
    from .holy_music_score import _bar_layout

    layout = _bar_layout(song)
    return [float(b[0]) for b in layout] + [float(layout[-1][0] + layout[-1][1])]


def slice_song(song, b0, b1):
    """Bars b0..b1-1 (0-based) as a song of their own; quarters start again at 0. The chord sounding at the start is kept."""
    from .holy_music_score import _bar_layout

    layout = _bar_layout(song)
    q0, q1 = float(layout[b0][0]), float(layout[b1 - 1][0] + layout[b1 - 1][1])
    meter = lambda b: f"{layout[b][2]}/{layout[b][3]}"
    changes = [{"bar": i - b0, "meter": meter(i)} for i in range(b0 + 1, b1) if meter(i) != meter(i - 1)]
    chords = sorted(song.get("chords") or [], key=lambda c: c["start"])
    held = [c for c in chords if c["start"] <= q0 + 1e-6]
    out = {k: v for k, v in song.items() if k not in ("sections", "chords", "lead", "vocal", "meterChanges")}
    out.update(meter=meter(b0), meterChanges=changes, vocal=[], sections=[{"label": "part", "bars": b1 - b0}])
    out["chords"] = ([{"start": 0, "symbol": held[-1]["symbol"]}] if held else []) + \
        [{"start": c["start"] - q0, "symbol": c["symbol"]} for c in chords if q0 + 1e-6 < c["start"] < q1 - 1e-6]
    out["lead"] = [{**n, "start": n["start"] - q0, "length": min(n["length"], q1 - n["start"])}
                   for n in song.get("lead") or [] if q0 - 1e-6 <= n["start"] < q1 - 1e-6]
    return out


def plan_takes(song, sections, longest=LONGEST):
    """sections: [{"q0": quarters from the score's start, "style": words, "silent": bool}] in order.
    Returns the takes to record: each with its words, the bars it is used for and the bars it plays."""
    starts = bar_starts(song)
    nb = len(starts) - 1
    spq = 60.0 / float(song["bpm"])
    snap = lambda q: min(range(nb + 1), key=lambda b: abs(starts[b] - q))
    marks = sorted(((snap(float(s.get("q0", 0))), s) for s in sections), key=lambda x: x[0])
    spans = []
    for i, (b, s) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else nb
        if i == 0:
            b = 0
        if end > b:
            spans.append([b, end, str(s.get("style") or "").strip(), bool(s.get("silent"))])
    if not spans:
        spans = [[0, nb, "", False]]
    merged = []
    for sp in spans:
        if merged and (sp[3] or sp[2] == merged[-1][2]):          # silent, or the same words: one take
            merged[-1][1] = sp[1]
        elif not merged and sp[3] and len(spans) > 1:              # a silent first section joins the next one
            nxt = spans[1]
            nxt[0] = sp[0]
        else:
            merged.append(list(sp))
    pieces = []
    for b0, b1, style, _ in merged:                               # long sections: several takes, joined on bar lines too
        while b0 < b1:
            e = b0 + 1
            while e < b1 and (starts[e + 1] - starts[b0]) * spq <= longest:
                e += 1
            pieces.append((b0, e, style))
            b0 = e
    takes = []
    for i, (b0, b1, style) in enumerate(pieces):
        t0, t1 = max(0, b0 - RUN_UP), min(nb, b1 + RUN_OUT)
        takes.append({"style": style, "bars": [b0, b1], "take_bars": [t0, t1], "song": slice_song(song, t0, t1),
                      "sq0": starts[b0] - starts[t0], "sq1": starts[b1] - starts[t0],
                      "seconds": (starts[t1] - starts[t0]) * spq, "first": i == 0, "last": i == len(pieces) - 1})
    return takes


# ------------------------------------------------------------------ the bars in a recording
def _score_onsets(song):
    q = 60.0 / song["bpm"]
    starts = bar_starts(song)
    onsets = [n["start"] for n in song["lead"]]
    for c in song["chords"]:
        if c["symbol"] not in NO_CHORD:
            onsets.append(c["start"])
    return sorted(set(onsets)), q, starts


def _peak(env, times, reach=0.02):
    import numpy as np

    times = np.asarray(times, dtype=float)
    best = np.zeros(len(times))
    for d in np.arange(-reach, reach + 1e-9, 1 / FPS):
        f = np.clip((times + d) * FPS, 0, len(env) - 2)
        i = f.astype(int)
        w = f - i
        best = np.maximum(best, env[i] * (1 - w) + env[i + 1] * w)
    return best


def _follow(env, line_t, has_note, sigma=0.02, lam=0.5, reach=0.25):
    import numpy as np

    ds = np.arange(-reach, reach + 1e-9, 0.005)
    n = len(line_t)
    E = np.array([_peak(env, line_t[i] + ds) * (1.0 if has_note[i] else 0.35) for i in range(n)])
    trans = lam * ((ds[:, None] - ds[None, :]) / sigma) ** 2
    score = E[0].copy()
    back = np.zeros((n, len(ds)), int)
    for i in range(1, n):
        total = score[:, None] - trans
        back[i] = total.argmax(axis=0)
        score = total.max(axis=0) + E[i]
    k = int(score.argmax())
    path = [k]
    for i in range(n - 1, 0, -1):
        k = back[i, k]
        path.append(k)
    return ds[np.array(path[::-1])]


def find_beats(y, song):
    """The audio time of every quarter of the score in a recording (y: mono at 22050 Hz): the note starts give the speed
    and the start, the pitches pick the right beat, the harmony picks the bar line (an ostinato looks the same on any beat)."""
    import librosa
    import numpy as np

    onsets_q, q, starts = _score_onsets(song)
    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=HOP)
    env = env / (env.max() + 1e-9)
    onsets_t = np.array(onsets_q) * q
    best = (-1, 0, 1)
    for b in np.arange(0.96, 1.0401, 0.002):
        for a in np.arange(-0.4, 1.0, 0.01):
            v = _peak(env, a + b * onsets_t).sum()
            if v > best[0]:
                best = (v, a, b)
    _, a0, b0 = best
    for b in np.arange(b0 - 0.002, b0 + 0.0021, 0.0002):
        for a in np.arange(a0 - 0.012, a0 + 0.0121, 0.002):
            v = _peak(env, a + b * onsets_t).sum()
            if v > best[0]:
                best = (v, a, b)
    _, a, b = best
    C = librosa.feature.chroma_cqt(y=y, sr=SR, hop_length=HOP) + 1e-3
    C /= np.linalg.norm(C, axis=0, keepdims=True)
    notes = [(n["start"] * q, n["length"] * q, n["pitch"] % 12) for n in song["lead"]]

    def pitch_score(a_, b_):
        vals = []
        for t, length, pc in notes:
            fa, fb = int((a_ + b_ * t) * FPS), int((a_ + b_ * (t + min(length, 2 * q) * 0.8)) * FPS)
            if 0 <= fa < fb <= C.shape[1]:
                vals.append(C[pc, fa:fb].mean())
        return float(np.mean(vals)) if len(vals) > 0.9 * len(notes) else -1.0

    tried = {k: pitch_score(a + k * q * b, b) for k in range(-3, 4)}
    a = a + max(tried, key=tried.get) * q * b
    beats_q = np.arange(0, int(round(starts[-1])) + 1)
    note_beats = {round(o) for o in onsets_q if abs(o - round(o)) < 1e-6}
    has_note = np.array([int(x) in note_beats for x in beats_q])
    for _ in range(2):
        line_t = a + b * beats_q * q
        beat_times = line_t + _follow(env, line_t, has_note)
        b, a = np.polyfit(beats_q * q, beat_times, 1)
    return _fix_bar_line(y, song, list(beat_times))


_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}


def _root(symbol):
    r = _PC[symbol[0]]
    return (r + (1 if symbol[1:2] == "#" else -1 if symbol[1:2] == "b" else 0)) % 12


def _fix_bar_line(y, song, beat_times, margin=0.05, offsets=(-4, -3, -2, -1, 0, 1, 2, 3, 4)):
    """The new chord's root should sound in the beat right after the bar line, not in the beat before it. When the harmony
    clearly puts the bar line on another beat, every beat moves by that many beats."""
    import librosa
    import numpy as np

    Q = np.abs(librosa.cqt(y, sr=SR, hop_length=HOP, fmin=librosa.note_to_hz("C1"), n_bins=36, bins_per_octave=12))
    chroma = np.zeros((12, Q.shape[1]))
    for k in range(36):
        chroma[k % 12] += Q[k]
    chroma /= chroma.sum(axis=0, keepdims=True) + 1e-9
    t = librosa.times_like(Q, sr=SR, hop_length=HOP)
    bt = np.asarray(beat_times)
    step = float(np.median(np.diff(bt)))
    chords = [c for c in sorted(song["chords"], key=lambda c: c["start"]) if c["symbol"] not in NO_CHORD]
    res = {}
    for d in offsets:
        vals = []
        for prev, c in zip(chords[:-1], chords[1:]):
            r = _root(c["symbol"])
            if _root(prev["symbol"]) == r:
                continue
            x = c["start"] + d
            if not 0 <= x <= len(bt) - 1:
                continue
            at = float(np.interp(x, np.arange(len(bt)), bt))
            after, before = (t >= at) & (t < at + step), (t >= at - step) & (t < at)
            if after.sum() >= 3 and before.sum() >= 3:
                vals.append(chroma[r, after].mean() - chroma[r, before].mean())
        res[d] = float(np.mean(vals)) if vals else -9.0
    d = max(res, key=res.get)
    if d == 0 or res[d] - res.get(0, -9.0) <= margin:
        return beat_times
    whole = (bt[-1] - bt[0]) / (len(bt) - 1)
    return [float(bt[q + d]) if 0 <= q + d < len(bt) else float(bt[0] + (q + d) * whole) for q in range(len(bt))]


def section_edges(y, song, beat_times, q0, q1, window=0.08):
    """Where quarter q0 and quarter q1 of the score sit in the recording, from the section's own note starts (a robust
    straight line through the first and the last 8 quarters), so a join lands where the notes really are."""
    import librosa
    import numpy as np

    env = librosa.onset.onset_strength(y=y, sr=SR, hop_length=128)
    env = env / (env.max() + 1e-9)
    times = librosa.times_like(env, sr=SR, hop_length=128)
    fb = np.asarray(beat_times)
    guess = lambda q: float(np.interp(q, np.arange(len(fb)), fb))
    found = {float(n["start"]) for n in song["lead"]} | {float(c["start"]) for c in song["chords"] if c["symbol"] not in NO_CHORD}

    def line(a_q, b_q):
        qs, ts, ws = [], [], []
        for q in sorted(x for x in found if a_q <= x < b_q):
            g = guess(q)
            m = (times > g - window) & (times < g + window)
            if m.any():
                k = int(np.argmax(np.where(m, env, -1)))
                qs.append(q); ts.append(times[k]); ws.append(env[k])
        slope0 = (guess(b_q) - guess(a_q)) / max(b_q - a_q, 1e-9)
        if len(qs) < 3:
            return guess(a_q) - slope0 * a_q, slope0
        qs, ts, ws = np.array(qs), np.array(ts), np.array(ws)
        w = ws.copy()
        fit_slope = len(qs) >= 5 and np.ptp(qs) >= 6
        for _ in range(5):
            if fit_slope:
                W = np.sqrt(w)
                A = np.stack([np.ones_like(qs), qs], 1) * W[:, None]
                a, b = np.linalg.lstsq(A, ts * W, rcond=None)[0]
            else:
                b = slope0
                a = np.sum(w * (ts - b * qs)) / np.sum(w)
            res = ts - (a + b * qs)
            w = ws * np.minimum(1.0, 0.015 / np.maximum(np.abs(res), 1e-6))
        if abs(b / slope0 - 1) > 0.03:
            b = slope0
            a = np.sum(ws * (ts - b * qs)) / np.sum(ws)
        return float(a), float(b)

    a_in, b_in = line(q0, min(q0 + 8, q1))
    a_out, b_out = line(max(q1 - 8, q0), q1)
    return a_in + b_in * q0, a_out + b_out * q1


def cut_codes(cuts):
    """cuts: per take, in order: {"codes": [...], "t_in": s, "t_out": s, "first": bool, "last": bool}. Returns the joined
    codes and where each piece was cut. The rounding error of each cut is carried into the next one, so the beat never drifts."""
    joined, out, carry = [], [], 0.0
    for c in cuts:
        lo = max(0, int(round((c["t_in"] - 0.2) * RATE))) if c["first"] else max(0, int(round((c["t_in"] + carry) * RATE)))
        hi = len(c["codes"]) if c["last"] else min(len(c["codes"]), int(round(c["t_out"] * RATE)))
        carry = hi / RATE - c["t_out"]
        joined += c["codes"][lo:hi]
        out.append({"lo": lo, "hi": hi})
    return joined, out


# ------------------------------------------------------------------ the job (runs in the bridge, one thread)
def run(record, body, submit, outputs_dir, log=print):
    """record: the bridge's job record (status, statusText, progress, files, errors are filled in). submit(body) starts a
    normal render and returns its record. Cancelling the job cancels the render it is waiting for."""
    import librosa

    p = body["precise"]
    song = body["song"]
    seed = int(body.get("seed", -1))
    rng = secrets.randbelow
    takes = plan_takes(song, p.get("sections") or [])
    n = len(takes)
    record["precise"] = {"takes": [{"bars": t["take_bars"], "used": t["bars"], "style": t["style"]} for t in takes]}

    def show(text, percent):
        record["statusText"] = text
        record["progress"] = {"phase": "precise", "status": text, "percent": round(percent, 1), "step": None, "total": None}

    def wait(sub, text, lo, hi):
        while sub.get("status") == "running":
            if record.get("cancel"):
                sub["cancel"] = True
                if sub.get("job") is not None:
                    try:
                        sub["job"].cancel()
                    except Exception:
                        pass
            pr = sub.get("progress") or {}
            show(text, lo + (hi - lo) * min(1.0, max(0.0, float(pr.get("percent") or 0) / 100)))
            time.sleep(0.5)
        if record.get("cancel"):
            raise InterruptedError
        if sub.get("status") != "done" or not sub.get("files"):
            raise RuntimeError("; ".join(sub.get("errors") or []) or f"{text} failed")
        return sub

    try:
        made = []
        for i, tk in enumerate(takes):
            text = f"Recording section {i + 1} of {n} (ACE Music)"
            show(text, 70 * i / n)
            sub = submit({"engine": "ace", "song": tk["song"], "useScore": True, "keepStyle": True, "saveCodes": True,
                          "style": tk["style"] or p.get("fallbackStyle") or "instrumental", "lyrics": "[Instrumental]",
                          "bpm": song["bpm"], "key": body.get("key") or song.get("key"), "meter": tk["song"]["meter"],
                          "maxSeconds": int(tk["seconds"]) + 3, "seed": (seed + 1000 * i) if seed >= 0 else rng(2**31 - 1)})
            sub = wait(sub, text, 70 * i / n, 70 * (i + 1) / n)
            f = sub["files"][0]
            if not f.get("codes"):
                raise RuntimeError("ACE Music did not save its audio codes. Update the Crisálida Studio plugin and WanGP's local patches.")
            made.append({"audio": f["audio"], "codes": f["codes"], "seed": sub.get("settings", {}).get("seed")})
        cuts = []
        for i, (tk, m) in enumerate(zip(takes, made)):
            show(f"Finding the bars in section {i + 1} of {n}", 70 + 10 * i / n)
            y, _ = librosa.load(os.path.join(outputs_dir, m["audio"]), sr=SR, mono=True)
            beats = find_beats(y, tk["song"])
            t_in, t_out = section_edges(y, tk["song"], beats, tk["sq0"], tk["sq1"])
            with open(os.path.join(outputs_dir, m["codes"]), encoding="utf-8") as fh:
                codes = json.load(fh)["codes"]
            cuts.append({"codes": codes, "t_in": t_in, "t_out": t_out, "first": tk["first"], "last": tk["last"]})
            if record.get("cancel"):
                raise InterruptedError
        joined, where = cut_codes(cuts)
        for info, m, w in zip(record["precise"]["takes"], made, where):
            info.update(audio=m["audio"], codes=m["codes"], seed=m["seed"], cut=w)
        folder = os.path.join(outputs_dir, "holy-music", "scores")
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, f"precise-{time.strftime('%Y%m%d-%H%M%S')}_codes.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"model": "ace_music_v1_flash", "frame_rate": RATE, "codebook_size": 32768,
                       "seconds": len(joined) / RATE, "codes": joined}, fh)
        rel = os.path.relpath(path, outputs_dir).replace("\\", "/")
        text = "YuE2 is playing the whole song"
        show(text, 80)
        sub = wait(submit({"audioCodes": rel, "style": p.get("yueStyle") or "instrumental", "lyrics": "[Instrumental]",
                           "seed": seed if seed >= 0 else rng(2**31 - 1), "maxSeconds": int(len(joined) / RATE) + 2}),
                   text, 80, 100)
        record["files"] = [{**sub["files"][0], "codes": rel}]
        record.update(status="done", statusText="Done", finishedAt=time.time())
        show("Done", 100)
    except InterruptedError:
        record.update(status="cancelled", statusText="Cancelled", errors=[], finishedAt=time.time())
    except Exception as exc:  # report, never crash WanGP
        log(f"precise record failed: {exc}")
        record.update(status="error", errors=[str(exc) or exc.__class__.__name__], finishedAt=time.time())
