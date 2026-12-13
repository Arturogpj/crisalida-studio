"""Prototype: split any song/audio into named instrument stems, editable per stem.

Chain (our rebuild of the Splitsies shape, music only):
  scout (which instruments are playing?) -> separate only those ->
  de-overlap families (family stem minus its member instruments) ->
  allocate the leftover pool spectrally to the named stems ->
  write full-length aligned WAVs + stems.json manifest + SUMMARY.md.
Remix reads the manifest gains/mute/solo and renders a new mix, so every
stem stays individually tunable (the same values Euterpe Layers will use).

Honesty note: a model can only return stems it was trained for, and dense
mixes always leave a residue. This prototype minimises the unnamed rest by
allocating the pool to named stems and reports exactly how much was allocated
(pool_db in the manifest). If nothing is found at all, the whole mix comes
back as one UNASSIGNED stem with a warning, never silently dropped.

No torch import here: the separator is duck-typed
(names, scout(x, sr), separate(x, sr, keep)), so the logic is testable with a
stand-in separator and no GPU. Real model: roformer_model.RoformerSeparator.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from scipy.signal import istft, stft

# family stem -> (display name, family label, member stems in the model)
FAMILIES = {
    "brass": ("BRASS", "brass", ["trumpet", "trombone", "tuba", "french-horn"]),
    "woodwind": ("WOODWINDS", "woodwind", ["flute", "oboe", "clarinet", "bassoon", "saxophone"]),
    "bowed_strings": ("STRINGS", "strings", ["violin", "viola", "cello", "double-bass"]),
    "guitar": ("GUITAR", "guitar", ["acoustic-guitar", "electric-guitar"]),
    "keys": ("KEYS", "keys", ["piano", "digital-piano", "organ", "harpsichord"]),
    "percussion": ("PERCUSSION", "percussion", ["congas", "tambourine", "triangle", "timpani"]),
}
SINGLES = {
    "drums": ("DRUMS", "percussion"), "bass": ("BASS", "bass"),
    "synth": ("SYNTHESIZER", "synth"), "harp": ("HARP", "strings"),
    "accordion": ("ACCORDION", "reed"), "harmonica": ("HARMONICA", "reed"),
    "banjo": ("BANJO", "plucked"), "dobro": ("DOBRO", "plucked"),
    "mandolin": ("MANDOLIN", "plucked"), "ukulele": ("UKULELE", "plucked"),
    "sitar": ("SITAR", "plucked"), "glockenspiel": ("GLOCKENSPIEL", "mallets"),
    "marimba": ("MARIMBA", "mallets"), "bells": ("BELLS", "mallets"),
    "wind-chimes": ("WIND CHIMES", "percussion"),
}
VOCAL_NAMES = {"lead-vocal": "LEAD VOCAL", "back-vocal": "BACKING VOCALS", "vocal": "VOCALS"}
# supersets / drum-kit pieces that must never be emitted on their own
IGNORED = {"strings", "wind", "kick", "snare", "toms", "hh"}
SLUG_RE = re.compile(r"[^a-z0-9]+")


def slugify(text: str) -> str:
    return SLUG_RE.sub("-", text.lower()).strip("-") or "stem"


def rms_db(x: np.ndarray) -> float:
    if x is None or len(x) == 0:
        return -120.0
    v = float(np.mean(np.asarray(x, dtype=np.float64) ** 2))
    return 10.0 * math.log10(v + 1e-12)


@dataclass
class Stem:
    slug: str
    name: str
    family: str
    audio: np.ndarray
    level_db: float = -120.0
    confidence: float = 0.5
    method: str = "model"
    separator_name: str = ""
    heard_as: list = field(default_factory=list)
    note: str = ""
    gate_regions: list = field(default_factory=list)
    gate_threshold_db: float | None = None


@dataclass
class Options:
    present_db: float = -22.0     # stem counts as playing within this of the loudest
    absolute_db: float = -58.0    # and at least this loud absolutely
    rest_floor_db: float = -45.0  # leftover quieter than mix+this is treated as silence
    distribute: bool = True       # allocate the leftover pool to named stems
    gate_db: float = 35.0         # per-stem noise gate depth below its loudest 0.5s (0 = off)
    gate_verify: bool = True      # listener re-hears each gate region, closes impostors
    grouping: str = "instruments"  # instruments | families | core | big
    max_stems: int = 0            # 0 = unlimited; loudest N kept, rest pooled back


@dataclass
class Result:
    stems: list[Stem] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    scout_levels: dict = field(default_factory=dict)
    mix_db: float = -120.0
    pool_db: float = -120.0
    pool_db_before_allocation: float = -120.0
    dropped: list = field(default_factory=list)
    glued_residual_db: float | None = None   # gated-sum residual after leftover glue (see _glue_gate_residual)
    grouping: str = "instruments"
    max_stems: int = 0


def _as_stereo(x: np.ndarray) -> np.ndarray:
    x = np.asarray(x, dtype=np.float32)
    if x.ndim == 1:
        return np.stack([x, x], axis=1)
    if x.shape[1] == 1:
        return np.repeat(x, 2, axis=1)
    return x[:, :2]


def _distribute_pool(x: np.ndarray, stems: list[Stem]) -> None:
    """Allocate the spectral leftover (mix - sum of stems) to the named stems.

    Per frequency bin and moment, the pool spectrum is shared in proportion to
    each stem's power there, then added to that stem. The stems therefore sum
    back to the mix (up to STFT edge effects) with no unnamed remainder.
    """
    nfft, hop = 4096, 1024
    frames = len(x)
    new_audio = [np.zeros_like(s.audio) for s in stems]
    for ch in range(2):
        _, _, mix_spec = stft(x[:, ch], nperseg=nfft, noverlap=nfft - hop,
                              boundary="zeros", padded=True)
        specs = []
        for s in stems:
            _, _, sp = stft(s.audio[:, ch], nperseg=nfft, noverlap=nfft - hop,
                            boundary="zeros", padded=True)
            specs.append(sp)
        pool_spec = mix_spec - sum(specs)
        powers = [np.abs(sp) ** 2 for sp in specs]
        total = sum(powers) + 1e-12
        for i, sp in enumerate(specs):
            share = powers[i] / total
            _, out = istft(sp + pool_spec * share, nperseg=nfft, noverlap=nfft - hop,
                           boundary="zeros", input_onesided=True)
            new_audio[i][:, ch] = np.pad(out, (0, max(0, frames - len(out))))[:frames]
    for s, audio in zip(stems, new_audio):
        s.audio = audio.astype(np.float32)


def _gate_envelope(regions: list, frames: int, sr: int) -> np.ndarray:
    """0/1 gate per sample from regions, edges softened over 30 ms like playback."""
    env = np.zeros(frames, dtype=np.float64)
    for r in regions:
        a, b = int(r["start"] * sr), min(frames, int(r["end"] * sr))
        if b > a:
            env[a:b] = 1.0
    fade = max(1, int(0.03 * sr))
    if fade > 1 and frames > fade:
        env = np.convolve(np.pad(env, (fade // 2, fade // 2), mode="edge"),
                          np.ones(fade) / fade, mode="valid")[:frames]
    return env[:, None]


def _merge_regions(regions: list, gap_s: float = 0.12) -> list:
    out = []
    for r in sorted(regions, key=lambda r: r["start"]):
        start, end = round(float(r["start"]), 3), round(float(r["end"]), 3)
        if out and start - out[-1]["end"] <= gap_s:
            out[-1]["end"] = max(out[-1]["end"], end)
        else:
            out.append({"start": start, "end": end})
    return out


def _glue_gate_residual(mix: np.ndarray, stems: list[Stem], sr: int) -> float:
    """Leave NO sound behind: whatever the gates take out of the picked stems is glued back onto the
    closest picked instrument (the stem playing loudest in that moment), and that stem's gate opens
    there. Returns the gated-sum residual (dB) after gluing. An UNASSIGNED stem, if present, is
    folded in the same way and removed."""
    recipients = [s for s in stems if s.slug != "unassigned"]
    if not recipients:
        return rms_db(mix - sum(s.audio for s in stems)) if stems else rms_db(mix)
    frames = len(mix)
    envs = {id(s): _gate_envelope(s.gate_regions, frames, sr) for s in recipients}
    gated_sum = sum(s.audio * envs[id(s)] for s in recipients)
    residual = mix - gated_sum
    seg = max(1, int(0.5 * sr))
    fade = max(1, int(0.03 * sr))
    taper = np.ones(seg)
    ramp = np.linspace(0.0, 1.0, fade)
    taper[:fade] = ramp
    taper[-fade:] = ramp[::-1]
    for a in range(0, frames, seg):
        b = min(frames, a + seg)
        piece = residual[a:b]
        if rms_db(piece) < -70.0 or rms_db(piece) < rms_db(mix[a:b]) - 45.0:
            continue
        # Closest instrument = the stem whose gated-OUT sound best explains this leftover piece.
        # Opening its gate here plays that sound again (no double-count); only the still-unexplained
        # remainder (dropped/UNASSIGNED energy) is added to its file.
        best, remaining = None, None
        for s in recipients:
            closed_out = s.audio[a:b] * (1.0 - envs[id(s)][a:b])
            rem = piece - closed_out
            if remaining is None or rms_db(rem) < rms_db(remaining):
                best, remaining = s, rem
        w = taper[: b - a][:, None] if b - a <= seg else taper[:, None]
        best.audio[a:b] = (best.audio[a:b] + remaining * w).astype(np.float32)
        best.gate_regions.append({"start": a / sr, "end": b / sr})
    for s in recipients:
        s.gate_regions = _merge_regions(s.gate_regions)
        s.level_db = rms_db(s.audio)
    if any(s.slug == "unassigned" for s in stems):
        stems[:] = recipients
    gated_sum = sum(s.audio * _gate_envelope(s.gate_regions, frames, sr) for s in stems)
    return rms_db(mix - gated_sum)


FAMILY_LABEL = {family: label for _, (label, family, _m) in FAMILIES.items()}


def compute_gate_regions(x: np.ndarray, sr: int, gate_db: float = 35.0,
                         pre_roll_s: float = 0.15, hold_s: float = 0.25,
                         merge_gap_s: float = 0.3, mix: np.ndarray | None = None,
                         protect_below_db: float = 20.0) -> tuple[list[dict], float | None]:
    """Open regions where a stem is really playing, per-stem relative gate.

    Threshold = loudest 0.5 s RMS of this stem minus gate_db (hysteresis
    6 dB on closing). Regions are pre-rolled so attacks are never clipped,
    held briefly after falling below threshold so tails survive, merged
    across short gaps, and micro-regions dropped unless they peak loudly.
    Returns (regions, threshold_db); regions are seconds {start, end}.
    The audio itself is untouched — playback applies these as an envelope.
    """
    if gate_db <= 0 or len(x) == 0:
        return [], None
    mono = _as_stereo(x).mean(axis=1).astype(np.float64)
    hop = max(1, int(0.01 * sr))
    win = max(1, int(0.02 * sr))
    starts = np.arange(0, max(1, len(mono) - win + 1), hop)
    if len(starts) == 0:
        starts = np.array([0])
    csum = np.concatenate([[0.0], np.cumsum(mono ** 2)])
    ends = np.minimum(starts + win, len(mono))
    env_db = 10.0 * np.log10((csum[ends] - csum[starts]) / np.maximum(1, ends - starts) + 1e-12)
    ref_win = max(1, int(0.5 * sr))
    ref_ends = np.minimum(starts + ref_win, len(mono))
    ref_rms = np.sqrt(np.maximum(0.0, csum[ref_ends] - csum[starts]) / np.maximum(1, ref_ends - starts))
    ref_db = 10.0 * np.log10(float(ref_rms.max()) ** 2 + 1e-12) if len(ref_rms) else -120.0
    if ref_db <= -110.0:
        return [], None
    open_db = ref_db - gate_db
    close_db = open_db - 6.0
    pre_frames = int(pre_roll_s * sr / hop)
    hold_frames = int(hold_s * sr / hop)
    raw: list[list[int]] = []
    open_start = None
    below_since = None
    for i, db in enumerate(env_db):
        if open_start is None:
            if db >= open_db:
                open_start = max(0, i - pre_frames)
                below_since = None
        elif db < close_db:
            if below_since is None:
                below_since = i
            elif i - below_since >= hold_frames:
                raw.append([open_start, below_since + hold_frames])
                open_start = None
                below_since = None
        else:
            below_since = None
    if open_start is not None:
        raw.append([open_start, len(env_db)])
    regions: list[list[int]] = []
    for s, e in raw:
        if regions and (s - regions[-1][1]) * hop / sr < merge_gap_s:
            regions[-1][1] = e
        else:
            regions.append([s, e])
    def _protected(s_idx, e_idx) -> bool:
        """True when this stem is a loud contributor to the mix at this moment.

        A part can be quiet against the stem's own peak yet important in the
        song (backing vocals under a loud chorus). Such regions are never
        gated or spike-dropped, whatever the stem-relative level says.
        """
        if mix is None:
            return False
        a = int(s_idx * hop)
        b = int(min(len(mono), e_idx * hop))
        if b - a < 10 or b > len(mix):
            return False
        stem_rms = float(np.sqrt(np.mean(mono[a:b] ** 2)) + 1e-12)
        mix_rms = float(np.sqrt(np.mean(_as_stereo(mix)[a:b].astype(np.float64) ** 2)) + 1e-12)
        return 10.0 * np.log10(stem_rms ** 2 + 1e-12) >= \
            10.0 * np.log10(mix_rms ** 2 + 1e-12) - protect_below_db

    out = []
    for s, e in regions:
        dur_s = (e - s) * hop / sr
        peak = float(env_db[s:e].max()) if e > s else -120.0
        if dur_s < 0.08 and peak < ref_db - 12.0 and not _protected(s, e):
            continue
        # Spike filter: a short region whose OVERALL level never reaches the
        # gate line is a bleed/noise spike that only crossed for a frame or
        # two (measured on Gold's guitar stem: real playing at -20 dB RMS vs
        # early spike regions at -51..-62 dB against a -53.7 dB threshold).
        if dur_s < 0.6 and e > s and not _protected(s, e):
            region_rms_db = 10.0 * np.log10(float(np.mean(10.0 ** (env_db[s:e] / 10.0))) + 1e-12)
            if region_rms_db < open_db:
                continue
        out.append({"start": round(float(s * hop / sr), 3),
                    "end": round(float(min(len(mono), e * hop) / sr), 3)})
    return out, round(float(open_db), 1)


def _group_target(stem: Stem, mode: str):
    """(slug, display name, family) a stem folds into under a grouping mode."""
    if mode == "instruments":
        return stem.slug, stem.name, stem.family
    if stem.family == "vocal":
        return "vocals", "VOCALS", "vocal"
    if mode == "big":
        if stem.slug == "drums":
            return "drums", "DRUMS", "percussion"
        if stem.slug == "bass":
            return "bass", "BASS", "bass"
        return "other-instruments", "OTHER INSTRUMENTS", "other"
    if mode == "core":
        if stem.slug == "drums":
            return "drums", "DRUMS", "percussion"
        if stem.slug == "bass":
            return "bass", "BASS", "bass"
        if stem.family == "guitar":
            return "guitar", "GUITAR", "guitar"
        if stem.family == "keys":
            return "keys", "KEYS", "keys"
        return "other-instruments", "OTHER INSTRUMENTS", "other"
    # families: member stems fold into their family; singles keep their name
    if stem.slug in SINGLES:
        return stem.slug, stem.name, stem.family
    if stem.family in FAMILY_LABEL:
        return slugify(FAMILY_LABEL[stem.family]), FAMILY_LABEL[stem.family], stem.family
    return stem.slug, stem.name, stem.family


def group_stems(stems: list[Stem], mode: str) -> list[Stem]:
    """Fold stems into fewer, bigger tracks (instant; no model rerun)."""
    if mode == "instruments":
        return stems
    joined: dict[str, Stem] = {}
    for stem in stems:
        slug, name, family = _group_target(stem, mode)
        if slug not in joined:
            merged = Stem(slug, name, family, stem.audio.copy(), stem.level_db,
                          stem.confidence, stem.method, stem.separator_name,
                          list(stem.heard_as), stem.note)
            joined[slug] = merged
            continue
        first = joined[slug]
        first.audio = first.audio + stem.audio
        first.level_db = rms_db(first.audio)
        first.confidence = max(first.confidence, stem.confidence)
        first.method = stem.method if "allocated" in stem.method else first.method
        first.separator_name = "+".join(
            p for p in (first.separator_name, stem.separator_name) if p)
        if not first.heard_as and stem.heard_as:
            first.heard_as = list(stem.heard_as)
        first.note = "; ".join([n for n in (first.note, stem.note) if n] + ["grouped"])
    return list(joined.values())


def split_song(x: np.ndarray, sr: int, separator, opts: Options | None = None,
               progress=None, listener=None) -> Result:
    opts = opts or Options()
    x = _as_stereo(x)
    result = Result(mix_db=rms_db(x), grouping=opts.grouping, max_stems=opts.max_stems)
    levels: dict[str, float] = dict(separator.scout(x, sr))
    result.scout_levels = levels
    if not levels:
        result.warnings.append("Separator reported no stems at all.")
        result.stems = [Stem("unassigned", "UNASSIGNED", "rest", x.copy(),
                             result.mix_db, 0.0, "whole mix (no model output)")]
        return result
    top = max(levels.values())
    present = {n for n, db in levels.items()
               if db >= top + opts.present_db and db >= opts.absolute_db and n not in IGNORED}

    # what to ask the model for: families with any member playing, those
    # members, singles, and vocal picks (specific voices beat the generic one)
    keep: list[str] = []
    for family, (_, _, members) in FAMILIES.items():
        if family in present or any(m in present for m in members):
            keep.append(family)
            keep.extend(m for m in members if m in present)
    keep.extend(n for n in SINGLES if n in present)
    vocal_picks = [n for n in ("lead-vocal", "back-vocal") if n in present]
    if vocal_picks:
        keep.extend(vocal_picks)
    elif "vocal" in present:
        keep.append("vocal")
    keep = [n for n in dict.fromkeys(keep) if n in levels]
    if progress:
        progress(f"Instruments playing: {', '.join(sorted(present)) or 'none above threshold'}")
    if not keep:
        result.warnings.append(
            "No instrument passed the loudness threshold; returning the whole mix "
            "as UNASSIGNED. Lower --present-db to keep fainter instruments.")
        result.stems = [Stem("unassigned", "UNASSIGNED", "rest", x.copy(),
                             result.mix_db, 0.0, "whole mix (nothing above threshold)")]
        return result

    separated = separator.separate(x, sr, keep)
    if progress:
        progress(f"Separated {len(kept_names(separated))} stems")

    def confidence(stem_name: str) -> float:
        return float(min(0.99, max(0.05, 1.0 + (levels.get(stem_name, top) - top) / 40.0)))

    stems: list[Stem] = []

    def emit(slug, name, family, audio, conf, method="model", sep_name=""):
        stems.append(Stem(slugify(slug), name, family, _as_stereo(audio),
                          rms_db(np.asarray(audio)), conf, method, sep_name))

    for family, (label, family_name, members) in FAMILIES.items():
        if family not in separated:
            continue
        playing = [m for m in members if m in separated]
        if not playing:
            emit(family, label, family_name, separated[family],
                 confidence(family), sep_name=family)
            continue
        for member in playing:
            emit(member, member.upper().replace("-", " "), family_name,
                 separated[member], confidence(member), sep_name=member)
    for single, (label, family_name) in SINGLES.items():
        if single in separated:
            emit(single, label, family_name, separated[single],
                 confidence(single), sep_name=single)
    for vocal in vocal_picks + (["vocal"] if not vocal_picks and "vocal" in separated else []):
        if vocal in separated:
            emit(vocal, VOCAL_NAMES[vocal], "vocal", separated[vocal],
                 confidence(vocal), sep_name=vocal)

    # join same-name stems (e.g. two picks of one instrument)
    joined: dict[str, Stem] = {}
    for s in stems:
        if s.slug in joined:
            joined[s.slug].audio = joined[s.slug].audio + s.audio
            joined[s.slug].level_db = rms_db(joined[s.slug].audio)
            joined[s.slug].confidence = max(joined[s.slug].confidence, s.confidence)
        else:
            joined[s.slug] = s
    stems = list(joined.values())

    if listener is not None and stems:
        if progress:
            progress("Listener checking every stem")
        stems, dropped = listener.check(stems, sr)
        result.dropped = dropped
        for d in dropped:
            result.warnings.append(
                f"Listener dropped {d.name} ({d.level_db:.1f} dB): {d.note or 'unconfirmed'}")

    stems = group_stems(stems, opts.grouping)
    if opts.max_stems and len(stems) > opts.max_stems:
        ranked = sorted(stems, key=lambda s: -s.level_db)
        kept, capped = ranked[:opts.max_stems], ranked[opts.max_stems:]
        for s in capped:
            s.note = "; ".join([n for n in (s.note, f"folded by max-tracks cap ({opts.max_stems})") if n])
            result.dropped.append(s)
        result.warnings.append(
            f"Max-tracks cap {opts.max_stems}: folded {len(capped)} quieter stems "
            f"into the kept tracks ({', '.join(s.name for s in capped)}).")
        stems = kept

    pool = x.copy()
    for s in stems:
        pool = pool - s.audio
    result.pool_db = rms_db(pool)
    result.pool_db_before_allocation = result.pool_db
    if stems and opts.distribute and result.pool_db > result.mix_db + opts.rest_floor_db:
        before = [s.audio.copy() for s in stems]
        _distribute_pool(x, stems)
        for s, old in zip(stems, before):
            if rms_db(s.audio - old) > -60.0:
                s.method = "model+allocated leftover"
            s.level_db = rms_db(s.audio)
        pool = x.copy()
        for s in stems:
            pool = pool - s.audio
        result.pool_db = rms_db(pool)

    residual_db = rms_db(pool)
    if stems and residual_db > result.mix_db - 35.0 and residual_db > -60.0:
        stems.append(Stem("unassigned", "UNASSIGNED", "rest", pool.astype(np.float32),
                          residual_db, 0.1, "leftover no stem claimed"))
        result.warnings.append(
            f"A loud unnamed leftover remains ({residual_db:.1f} dB). It is kept as "
            "UNASSIGNED instead of being hidden inside other stems.")
    if not stems:
        stems = [Stem("unassigned", "UNASSIGNED", "rest", x.copy(),
                      result.mix_db, 0.0, "whole mix (separator returned nothing usable)")]
        result.warnings.append("Separator returned no usable stems; whole mix kept as UNASSIGNED.")

    if opts.gate_db > 0:
        for s in stems:
            if s.slug == "unassigned":
                continue
            # Vocals get a gentler gate: soft backing under a loud lead is
            # important song content, not noise (owner ear-verdict on Gold).
            eff_gate = min(opts.gate_db, 20.0) if s.family == "vocal" else opts.gate_db
            s.gate_regions, s.gate_threshold_db = compute_gate_regions(
                s.audio, sr, gate_db=eff_gate, mix=x)
        if opts.gate_verify and listener is not None and hasattr(listener, "refine_gate_regions"):
            listener.refine_gate_regions(stems, sr, mix=x)
        # nothing may live outside the picked tracks: glue whatever the gates removed (and any
        # UNASSIGNED leftover) onto the closest picked instrument, moment by moment
        had_unassigned = any(s.slug == "unassigned" for s in stems)
        result.glued_residual_db = _glue_gate_residual(x, stems, sr)
        if had_unassigned:
            result.warnings.append(
                "The unnamed leftover was glued into the closest picked tracks instead of "
                "being kept as an extra UNASSIGNED track.")

    stems.sort(key=lambda s: -s.level_db)
    result.stems = stems
    return result


def kept_names(separated: dict) -> list[str]:
    return [k for k in separated.keys()]


def render_mix(stems: list[Stem], gains_db: dict | None = None,
               muted: set | None = None, solo: set | None = None) -> np.ndarray:
    """Sum stems with per-stem gains (dB), mute and solo — the Layer maths."""
    gains_db = gains_db or {}
    muted = muted or set()
    solo = solo or set()
    out = None
    for s in stems:
        if solo and s.slug not in solo:
            continue
        if s.slug in muted:
            continue
        factor = 10.0 ** (float(gains_db.get(s.slug, 0.0)) / 20.0)
        piece = s.audio * np.float32(factor)
        out = piece if out is None else out + piece
    if out is None:
        raise ValueError("Nothing to render: every stem is muted or solo excludes all stems.")
    return out


# --------------------------------------------------------------------- audio IO

def read_audio(path: str | Path):
    """Read WAV directly; other formats via ffmpeg (file in, stereo float WAV)."""
    import soundfile as sf

    path = Path(path)
    if path.suffix.lower() == ".wav":
        data, sr = sf.read(str(path), always_2d=True, dtype="float32")
        return _as_stereo(data), int(sr)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        try:
            import imageio_ffmpeg

            ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            ffmpeg = None
    if not ffmpeg:
        raise RuntimeError(f"Cannot decode {path.suffix}: no ffmpeg found. "
                           "Install ffmpeg or convert the file to WAV first.")
    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "decoded.wav"
        subprocess.run([ffmpeg, "-y", "-v", "error", "-i", str(path),
                        "-ac", "2", "-ar", "44100", wav.as_posix()],
                       check=True, capture_output=True, text=True)
        data, sr = sf.read(str(wav), always_2d=True, dtype="float32")
        return _as_stereo(data), int(sr)


def write_audio(path: str | Path, x: np.ndarray, sr: int) -> None:
    import soundfile as sf

    sf.write(str(path), _as_stereo(x), int(sr), subtype="FLOAT")


def save_split(result: Result, source: str, sr: int, out_dir: str | Path) -> dict:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    entries = []
    for s in result.stems:
        fname = f"{s.slug}.wav"
        write_audio(out_dir / fname, s.audio, sr)
        entries.append({
            "slug": s.slug, "name": s.name, "family": s.family, "file": fname,
            "level_db": round(float(s.level_db), 2),
            "confidence": round(float(s.confidence), 2),
            "method": s.method, "separator_name": s.separator_name,
            "heard_as": list(s.heard_as), "note": s.note,
            "gate_threshold_db": s.gate_threshold_db,
            "gate_regions": list(s.gate_regions),
            "gate_open_seconds": round(float(sum(r["end"] - r["start"] for r in s.gate_regions)), 2),
            "gain_db": 0.0, "muted": False, "solo": False,
        })
    manifest = {
        "source": str(source), "sample_rate": sr,
        "mix_db": round(float(result.mix_db), 2),
        "pool_db_before_allocation": round(float(result.pool_db_before_allocation), 2),
        "pool_db_after_allocation": round(float(result.pool_db), 2),
        "gated_residual_db_after_glue": (round(float(result.glued_residual_db), 2)
                                        if result.glued_residual_db is not None else None),
        "grouping": result.grouping, "max_stems": result.max_stems,
        "dropped": [
            {"slug": d.slug, "name": d.name, "family": d.family,
             "level_db": round(float(d.level_db), 2),
             "heard_as": list(d.heard_as), "note": d.note}
            for d in result.dropped],
        "warnings": result.warnings,
        "scout_levels_db": {k: round(float(v), 2) for k, v in result.scout_levels.items()},
        "stems": entries,
    }
    (out_dir / "stems.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    lines = [f"# Stems of {Path(source).name}", "",
             "Edit `gain_db`, `muted`, `solo` in stems.json, then run the remix command.",
             ""]
    for e in entries:
        extra = f", hears {', '.join(e['heard_as'][:2])}" if e["heard_as"] else ""
        lines.append(f"- **{e['name']}** — {e['level_db']:.1f} dB, confidence "
                     f"{e['confidence']:.2f}, {e['method']}{extra} (`{e['file']}`)")
    for d in result.dropped:
        lines.append(f"- DROPPED by listener: **{d.name}** — {d.level_db:.1f} dB, "
                     f"heard {', '.join(d.heard_as[:2]) or 'nothing clear'} ({d.note})")
    for w in result.warnings:
        lines += ["", f"Warning: {w}"]
    (out_dir / "SUMMARY.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return manifest


def remix_dir(stems_dir: str | Path, out_path: str | Path,
              gains_override: dict | None = None) -> float:
    """Render a mix from a stems folder honoring stems.json gain/mute/solo."""
    import soundfile as sf

    stems_dir = Path(stems_dir)
    manifest = json.loads((stems_dir / "stems.json").read_text(encoding="utf-8"))
    sr = int(manifest["sample_rate"])
    stems: list[Stem] = []
    gains: dict[str, float] = {}
    muted: set[str] = set()
    solo: set[str] = set()
    for e in manifest["stems"]:
        data, esr = sf.read(str(stems_dir / e["file"]), always_2d=True, dtype="float32")
        assert int(esr) == sr, f"{e['file']} rate {esr} != manifest {sr}"
        stems.append(Stem(e["slug"], e["name"], e.get("family", ""), _as_stereo(data)))
        gains[e["slug"]] = float(e.get("gain_db", 0.0))
        if e.get("muted"):
            muted.add(e["slug"])
        if e.get("solo"):
            solo.add(e["slug"])
    if gains_override:
        gains.update(gains_override)
    mix = render_mix(stems, gains, muted, solo)
    write_audio(out_path, mix, sr)
    return float(np.max(np.abs(mix))) if len(mix) else 0.0


def parse_gains(text: str | None) -> dict[str, float]:
    gains = {}
    if not text:
        return gains
    for part in text.split(","):
        part = part.strip()
        if not part:
            continue
        slug, _, value = part.partition("=")
        gains[slugify(slug.strip())] = float(value)
    return gains


# ------------------------------------------------------------------------- CLI

def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="stemsplit",
                                description="Split any song/audio into named instrument stems.")
    sub = p.add_subparsers(dest="cmd", required=True)

    ps = sub.add_parser("split", help="Separate a song/audio file into stems")
    ps.add_argument("input")
    ps.add_argument("--out", required=True, help="output folder for stems")
    ps.add_argument("--ckpt", required=True, help="Mega53 BS-RoFormer checkpoint (.ckpt)")
    ps.add_argument("--config", required=True, help="matching model YAML")
    ps.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    ps.add_argument("--present-db", type=float, default=-22.0)
    ps.add_argument("--gate-db", type=float, default=35.0,
                    help="per-stem noise gate depth below its loudest 0.5s (0 = off)")
    ps.add_argument("--gate-verify", action=argparse.BooleanOptionalAction, default=True,
                    help="listener re-hears each gate region and closes noise regions")
    ps.add_argument("--detail", choices=["simple", "normal", "full"], default="",
                    help="preset: simple=big groups max 4, normal=families max 10, full=every instrument")
    ps.add_argument("--grouping", choices=["instruments", "families", "core", "big"],
                    default="instruments")
    ps.add_argument("--max-stems", type=int, default=0,
                    help="cap the track count (0 = unlimited); quieter stems fold into the pool")
    ps.add_argument("--max-seconds", type=float, default=0.0,
                    help="trim input to this many seconds (0 = whole file)")
    ps.add_argument("--no-distribute", action="store_true",
                    help="keep the unnamed leftover separate instead of allocating it")
    ps.add_argument("--listen", action=argparse.BooleanOptionalAction, default=True,
                    help="run the CLAP listener check on every stem (default on)")
    ps.add_argument("--lite", action="store_true",
                    help="8GB mode: estimator swapping, 2s chunks, fp16 listener")
    ps.add_argument("--vram-gb", type=float, default=0.0,
                    help="cap this process's VRAM in GB (0 = no cap; --lite implies 8)")
    ps.add_argument("--chunk-seconds", type=float, default=0.0,
                    help="model chunk length (0 = auto: 2s in lite mode, else 10s)")
    ps.add_argument("--clap-dir",
                    default=os.environ.get("STEMSPLIT_CLAP_DIR",
                                           str(Path(__file__).parent / "models" / "laion--larger_clap_general")),
                    help="local LAION CLAP model folder (see download_models.py)")

    pr = sub.add_parser("remix", help="Render a mix from a stems folder (stems.json gains)")
    pr.add_argument("--dir", required=True)
    pr.add_argument("--out", required=True)
    pr.add_argument("--gains", default="", help='e.g. "piano=+3,drums=-6"')

    args = p.parse_args(argv)
    if args.cmd == "remix":
        peak = remix_dir(args.dir, args.out, parse_gains(args.gains))
        print(f"mix written: {args.out} (peak {peak:.2f})")
        return 0

    from roformer_model import RoformerSeparator

    audio, sr = read_audio(args.input)
    if args.max_seconds > 0:
        audio = audio[: int(args.max_seconds * sr)]
    chunk_seconds = args.chunk_seconds or (2.0 if args.lite else 10.0)
    vram_gb = args.vram_gb or (8.0 if args.lite else 0.0)
    if vram_gb > 0:
        try:
            import torch

            if torch.cuda.is_available():
                total = torch.cuda.get_device_properties(torch.cuda.current_device()).total_memory
                torch.cuda.set_per_process_memory_fraction(
                    min(1.0, float(vram_gb) * (1024 ** 3) / total))
                print(f"VRAM cap for this process: {vram_gb:g} GB")
        except Exception as error:  # cap is a proof aid; never block the split on it
            print(f"warning: could not set VRAM cap ({error})")
    listener = None
    if args.listen:
        clap_dir = Path(args.clap_dir)
        if not clap_dir.is_dir():
            print(f"CLAP model folder not found: {clap_dir}\n"
                  "Fetch it with: python download_models.py --out <models-folder> "
                  "(or pass --clap-dir / set STEMSPLIT_CLAP_DIR).")
            return 2
        from listener import ClapListener

        listener = ClapListener(clap_dir, device=args.device,
                                dtype="fp16" if args.lite else "fp32")
    separator = RoformerSeparator(args.ckpt, args.config, device=args.device,
                                  lite=args.lite, vram_gb=vram_gb,
                                  chunk_seconds=chunk_seconds)
    try:
        def progress(msg):
            print(msg, flush=True)

        grouping, max_stems = args.grouping, args.max_stems
        if args.detail == "simple":
            grouping, max_stems = "big", 4
        elif args.detail == "normal":
            grouping, max_stems = "families", 10
        elif args.detail == "full":
            grouping, max_stems = "instruments", 0
        result = split_song(audio, sr, separator,
                            Options(present_db=args.present_db,
                                    distribute=not args.no_distribute,
                                    gate_db=args.gate_db, gate_verify=args.gate_verify,
                                    grouping=grouping, max_stems=max_stems),
                            progress=progress, listener=listener)
        if separator.device == "cuda":
            torch = separator._torch
            print(f"peak VRAM: allocated {torch.cuda.max_memory_allocated() / 1048576:.0f} MB, "
                  f"reserved {torch.cuda.max_memory_reserved() / 1048576:.0f} MB")
    finally:
        separator.close()
        if listener is not None:
            listener.close()
    manifest = save_split(result, args.input, sr, args.out)
    for s in result.stems:
        print(f"{s.name:28s} {s.level_db:7.1f} dB  conf {s.confidence:.2f}  {s.method}")
    for w in result.warnings:
        print(f"WARNING: {w}")
    print(f"stems.json + {len(result.stems)} WAVs in {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
