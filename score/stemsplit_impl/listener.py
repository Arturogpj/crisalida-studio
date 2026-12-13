"""Listener check: CLAP hears each separated stem and verifies its label.

Professional pass modelled on the Splitsies design (verified in their
music.py `_check_names`), with three improvements of our own:
  1. Dropped stems are *reported* (manifest dropped[] + heard_as evidence),
     never silently swallowed into an "other" bucket.
  2. Dropped sound returns to the leftover pool and is shared out to the
     named stems, instead of becoming a generic OTHER track.
  3. Vocal stems are cross-checked with BOTH rankings (voice labels and
     instrument labels), so a "backing vocals" stem full of piano gets
     renamed even if some singing is also present.

Pure verdict logic lives in apply_heard_verdicts() (no torch, unit-tested).
ClapListener only computes the rankings with LAION CLAP (Apache-2.0),
loaded lazily; importing this module never touches the GPU.
"""
from __future__ import annotations

from math import gcd

import numpy as np
from scipy.signal import resample_poly

from stemsplit import FAMILIES, SINGLES, VOCAL_NAMES, Stem, slugify

INSTRUMENT_LABELS = [
    "drums", "kick drum", "snare drum", "cymbals", "hand percussion",
    "bass guitar", "double bass", "synth bass", "electric guitar",
    "acoustic guitar", "piano", "electric piano", "organ", "harpsichord",
    "synthesizer pad", "synthesizer lead", "synth arpeggio", "violin",
    "viola", "cello", "string section", "harp", "trumpet", "trombone",
    "tuba", "french horn", "brass section", "saxophone", "flute", "oboe",
    "clarinet", "bassoon", "harmonica", "accordion", "banjo", "mandolin",
    "ukulele", "sitar", "glockenspiel", "marimba", "bells", "timpani",
    "tambourine", "singing voice", "choir",
]
VOICE_LABELS = [
    "singing", "a man speaking", "a woman speaking", "a child speaking",
    "a robot voice, synthesized computer speech", "a voice through a radio or telephone",
    "whispering", "shouting", "laughing", "crying", "a crowd of people talking",
]
HEARD_MAP = {
    "kick drum": "DRUMS", "snare drum": "DRUMS", "cymbals": "DRUMS", "drums": "DRUMS",
    "hand percussion": "PERCUSSION", "bass guitar": "BASS", "synth bass": "SYNTH BASS",
    "double bass": "DOUBLE BASS", "electric guitar": "ELECTRIC GUITAR",
    "acoustic guitar": "ACOUSTIC GUITAR", "piano": "PIANO",
    "electric piano": "DIGITAL PIANO", "organ": "ORGAN", "harpsichord": "HARPSICHORD",
    "synthesizer pad": "SYNTH PAD", "synthesizer lead": "SYNTH LEAD",
    "synth arpeggio": "SYNTH ARPEGGIO", "synthesizer": "SYNTHESIZER",
    "violin": "VIOLIN", "viola": "VIOLA", "cello": "CELLO",
    "string section": "STRINGS", "harp": "HARP", "trumpet": "TRUMPET",
    "trombone": "TROMBONE", "tuba": "TUBA", "french horn": "FRENCH HORN",
    "brass section": "BRASS", "saxophone": "SAXOPHONE", "flute": "FLUTE",
    "oboe": "OBOE", "clarinet": "CLARINET", "bassoon": "BASSOON",
    "harmonica": "HARMONICA", "accordion": "ACCORDION", "banjo": "BANJO",
    "mandolin": "MANDOLIN", "ukulele": "UKULELE", "sitar": "SITAR",
    "glockenspiel": "GLOCKENSPIEL", "marimba": "MARIMBA", "bells": "BELLS",
    "timpani": "TIMPANI", "tambourine": "TAMBOURINE",
    "singing voice": "VOCALS", "choir": "CHOIR",
}
VOCAL_DISPLAY = {"VOCALS", "CHOIR", "LEAD VOCAL", "BACKING VOCALS", "SPOKEN VOICE"}
SUNG_LABELS = {"singing", "a crowd of people talking", "laughing", "crying"}


def _family_of(display_name: str) -> str:
    if display_name in VOCAL_DISPLAY:
        return "vocal"
    for _, (label, family, members) in FAMILIES.items():
        names = {label} | {m.upper().replace("-", " ") for m in members}
        if display_name in names:
            return family
    for slug, (label, family) in SINGLES.items():
        if display_name == label:
            return family
    extra = {"DRUMS": "percussion", "PERCUSSION": "percussion", "BASS": "bass",
             "SYNTH BASS": "bass", "DOUBLE BASS": "bass", "SYNTHESIZER": "synth",
             "SYNTH PAD": "synth", "SYNTH LEAD": "synth", "SYNTH ARPEGGIO": "synth",
             "STRINGS": "strings", "HARP": "strings", "BRASS": "brass",
             "ELECTRIC GUITAR": "guitar", "ACOUSTIC GUITAR": "guitar",
             "DIGITAL PIANO": "keys", "PIANO": "keys", "ORGAN": "keys",
             "HARPSICHORD": "keys"}
    return extra.get(display_name, "")


def _rename(stem: Stem, new_name: str, why: str) -> None:
    stem.note = f"listener renamed {stem.name} -> {new_name} ({why})"
    stem.name = new_name
    stem.slug = slugify(new_name)
    stem.family = _family_of(new_name) or stem.family


def apply_heard_verdicts(stems: list[Stem], heard: dict, *,
                         sure: float = 0.55, quiet_db: float = 15.0,
                         faint_db: float = 22.0, confirm_share: float = 0.3):
    """Pure keep/rename/drop/merge logic. heard: slug -> {instruments, voices}.

    Returns (kept_stems, dropped_stems). Dropped stems keep their audio and
    heard_as evidence so the caller can report them and return their sound
    to the leftover pool.
    """
    if not stems:
        return [], []
    loudest = max(s.level_db for s in stems)
    kept: list[Stem] = []
    dropped: list[Stem] = []
    for stem in stems:
        entry = heard.get(stem.slug) or {}
        inst = entry.get("instruments", [])
        voices = entry.get("voices", [])
        stem.heard_as = [f"{label} {share:.2f}" for label, share in inst[:4]]
        top_label, top_share = inst[0] if inst else ("", 0.0)
        mapped_top = HEARD_MAP.get(top_label, top_label.upper())
        confirmed = any(share >= confirm_share and
                        (HEARD_MAP.get(label, label.upper()) == stem.name or
                         _family_of(HEARD_MAP.get(label, label.upper())) == stem.family)
                        for label, share in inst[:2])
        if stem.family == "vocal":
            sung = any(label in SUNG_LABELS and share >= confirm_share
                       for label, share in voices[:2]) or \
                   (mapped_top in VOCAL_DISPLAY and top_share >= confirm_share)
            spoken_label, spoken_share = voices[0] if voices else ("", 0.0)
            if mapped_top not in VOCAL_DISPLAY and top_share >= sure and not sung:
                _rename(stem, mapped_top, f"heard {top_label} {top_share:.2f}")
                stem.confidence = round(float(top_share), 2)
            elif spoken_label and spoken_label not in SUNG_LABELS \
                    and spoken_share >= 0.5 and not sung:
                _rename(stem, "SPOKEN VOICE", f"heard {spoken_label} {spoken_share:.2f}")
            kept.append(stem)
            continue
        if stem.level_db < loudest - faint_db:
            stem.note = f"dropped by listener: fainter than loudest-{faint_db:.0f} dB"
            dropped.append(stem)
            continue
        if top_share >= sure and mapped_top != stem.name:
            _rename(stem, mapped_top, f"heard {top_label} {top_share:.2f}")
            stem.confidence = round(float(top_share), 2)
            kept.append(stem)
            continue
        if stem.level_db < loudest - quiet_db and not confirmed:
            stem.note = "dropped by listener: quiet and unconfirmed (heard " \
                        + (", ".join(stem.heard_as[:2]) or "nothing clear") + ")"
            dropped.append(stem)
            continue
        kept.append(stem)
    # merge stems that ended up with the same proper name
    joined: dict[str, Stem] = {}
    for stem in kept:
        if stem.slug in joined:
            first = joined[stem.slug]
            first.audio = first.audio + stem.audio
            first.confidence = max(first.confidence, stem.confidence)
            first.note = "; ".join([n for n in (first.note, stem.note) if n] + ["merged duplicate"])
        else:
            joined[stem.slug] = stem
    return list(joined.values()), dropped


def refine_regions_by_heard(stems, heard_regions, protected=None) -> None:
    """Close gate regions that do not sound like their stem's instrument.

    heard_regions: slug -> list aligned with stem.gate_regions of
    (instrument_ranking, voice_ranking). A region survives when its stem's
    name (or family) appears in the instrument top-3 at >= 0.20 share, or,
    for vocal stems, when a singing voice label is in the voice top-2.
    If every region would close, the single most stem-like region is kept.
    """
    for stem in stems:
        regions = getattr(stem, "gate_regions", []) or []
        entries = heard_regions.get(stem.slug) or []
        if not regions or len(entries) != len(regions):
            continue
        kept = []
        scores = []
        prot = (protected or {}).get(stem.slug) or []
        for pos, (region, (inst_rank, voice_rank)) in enumerate(zip(regions, entries)):
            if pos < len(prot) and prot[pos]:
                kept.append(region)
                scores.append(1.0)
                continue
            mapped = [(HEARD_MAP.get(label, label.upper()), share) for label, share in inst_rank]
            name_rank = [share for name, share in mapped if name == stem.name]
            fam_rank = [share for name, share in mapped
                        if _family_of(name) == stem.family and stem.family]
            best = max([0.0] + name_rank + fam_rank)
            scores.append(best)
            sung = stem.family == "vocal" and any(
                label in SUNG_LABELS and share >= 0.3 for label, share in voice_rank[:2])
            top3_ok = any((name == stem.name or _family_of(name) == stem.family)
                          and share >= 0.20 for name, share in mapped[:3])
            if sung or top3_ok:
                kept.append(region)
        if not kept and regions:
            best_i = int(np.argmax(scores)) if scores else 0
            kept = [regions[best_i]]
        closed = len(regions) - len(kept)
        if closed:
            stem.gate_regions = kept
            stem.note = "; ".join(
                [n for n in (stem.note, f"listener closed {closed} noise region(s)") if n])


def _loudest_clip(x: np.ndarray, sr: int, target_sr: int, seconds: float = 10.0) -> np.ndarray:
    mono = np.asarray(x, dtype=np.float32)
    if mono.ndim == 2:
        mono = mono.mean(axis=1)
    if len(mono) == 0:
        return np.zeros(int(seconds * target_sr), dtype=np.float32)
    hop = max(1, sr // 2)
    win = int(seconds * sr)
    starts = range(0, max(1, len(mono) - win + 1), hop) if len(mono) > win else [0]
    best_start, best_val = 0, -1.0
    sq = mono.astype(np.float64) ** 2
    csum = np.concatenate([[0.0], np.cumsum(sq)])
    for s in starts:
        e = min(len(mono), s + win)
        v = float(csum[e] - csum[s])
        if v > best_val:
            best_val, best_start = v, s
    clip = mono[best_start:best_start + win]
    if sr != target_sr:
        g = gcd(int(sr), int(target_sr))
        clip = resample_poly(clip, target_sr // g, sr // g).astype(np.float32)
    want = int(seconds * target_sr)
    if len(clip) < want:
        clip = np.pad(clip, (0, want - len(clip)))
    return clip[:want]


class ClapListener:
    """LAION CLAP rankings for every stem. Loads lazily, frees on close()."""

    def __init__(self, model_dir, device: str = "auto", dtype: str = "fp32"):
        import torch
        from transformers import ClapModel, ClapProcessor

        self._torch = torch
        self.dtype = torch.float16 if dtype == "fp16" else torch.float32
        self.model = ClapModel.from_pretrained(str(model_dir))
        self.proc = ClapProcessor.from_pretrained(str(model_dir))
        extractor = getattr(self.proc, "feature_extractor", None) or \
            getattr(self.proc, "audio_feature_extractor")
        self.extractor = extractor
        self.sr = int(getattr(extractor, "sampling_rate", 48000) or 48000)
        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        self.device = device
        self.model = self.model.to(device=device, dtype=self.dtype).eval()
        self._text_cache: dict = {}

    def _to_device(self, inputs):
        torch = self._torch
        out = {}
        for k, v in inputs.items():
            if torch.is_tensor(v) and v.is_floating_point():
                out[k] = v.to(device=self.device, dtype=self.dtype)
            elif torch.is_tensor(v):
                out[k] = v.to(self.device)
            else:
                out[k] = v
        return out

    def _unit(self, out):
        torch = self._torch
        tensor = out if torch.is_tensor(out) else out.pooler_output
        v = tensor.float().cpu().numpy()
        return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-9)

    def hear(self, waves: list[np.ndarray]) -> np.ndarray:
        torch = self._torch
        rows = []
        with torch.inference_mode():
            for i in range(0, len(waves), 8):
                inputs = self.extractor(waves[i:i + 8], sampling_rate=self.sr,
                                        return_tensors="pt")
                inputs = self._to_device(inputs)
                rows.append(self._unit(self.model.get_audio_features(**inputs)))
        if not rows:
            return np.zeros((0, 512), dtype=np.float32)
        return np.concatenate(rows)

    def words(self, texts, template: str) -> np.ndarray:
        key = (template, tuple(texts))
        if key not in self._text_cache:
            torch = self._torch
            rows = []
            with torch.inference_mode():
                for i in range(0, len(texts), 64):
                    batch = [template.format(t) for t in texts[i:i + 64]]
                    inputs = self.proc.tokenizer(batch, padding=True, truncation=True,
                                                 max_length=77, return_tensors="pt")
                    inputs = self._to_device(inputs)
                    rows.append(self._unit(self.model.get_text_features(**inputs)))
            self._text_cache[key] = np.concatenate(rows)
        return self._text_cache[key]

    def _belief(self, vector: np.ndarray, texts, templates) -> list[tuple[str, float]]:
        total = np.zeros(len(texts))
        for template in templates:
            scores = self.words(texts, template) @ vector
            soft = np.exp((scores - scores.max()) * 60.0)
            total += soft / soft.sum()
        belief = total / len(templates)
        order = np.argsort(belief)[::-1][:4]
        return [(texts[int(i)], round(float(belief[i]), 3)) for i in order]

    def check(self, stems: list[Stem], sr: int):
        clips = [_loudest_clip(s.audio, sr, self.sr) for s in stems]
        vectors = self.hear(clips) if clips else np.zeros((0, 512), dtype=np.float32)
        heard = {}
        for stem, vec in zip(stems, vectors):
            heard[stem.slug] = {
                "instruments": self._belief(vec, INSTRUMENT_LABELS,
                                            ("the sound of {}", "{}", "a recording of {}")),
                "voices": self._belief(vec, VOICE_LABELS, ("{}",)),
            }
        return apply_heard_verdicts(stems, heard)

    def refine_gate_regions(self, stems, sr: int, mix=None) -> None:
        clips = []
        index = []          # (stem slug, region position)
        for stem in stems:
            for pos, region in enumerate(getattr(stem, "gate_regions", []) or []):
                a = max(0.0, region["start"] - 0.2)
                b = min(len(stem.audio) / sr, region["end"] + 0.2, a + 10.0)
                clips.append(_loudest_clip(stem.audio[int(a * sr):int(b * sr)], sr, self.sr,
                                           seconds=max(0.5, min(10.0, b - a))))
                index.append((stem.slug, pos))
        if not clips:
            return
        vectors = self.hear(clips)
        heard: dict[str, list] = {}
        for (slug, pos), vec in zip(index, vectors):
            inst = self._belief(vec, INSTRUMENT_LABELS,
                                ("the sound of {}", "{}", "a recording of {}"))
            voices = self._belief(vec, VOICE_LABELS, ("{}",))
            heard.setdefault(slug, []).append((inst, voices))
        protected = None
        if mix is not None:
            # Never close a region where this stem is a loud contributor to
            # the song moment itself (within 20 dB of the mix there), even
            # if CLAP cannot hear its label under the other instruments.
            protected = {}
            mix_arr = np.asarray(mix)
            for stem in stems:
                flags = []
                for region in getattr(stem, "gate_regions", []) or []:
                    a, b = int(region["start"] * sr), int(region["end"] * sr)
                    seg_s = np.asarray(stem.audio[a:b], dtype=np.float64)
                    seg_m = np.asarray(mix_arr[a:b], dtype=np.float64)
                    if len(seg_s) < 10 or len(seg_m) < 10:
                        flags.append(False)
                        continue
                    s_db = 10.0 * np.log10(float(np.mean(seg_s ** 2)) + 1e-12)
                    m_db = 10.0 * np.log10(float(np.mean(seg_m ** 2)) + 1e-12)
                    flags.append(s_db >= m_db - 20.0)
                protected[stem.slug] = flags
        refine_regions_by_heard(stems, heard, protected=protected)

    def close(self) -> None:
        self.model = None
        self.proc = None
        if self._torch.cuda.is_available():
            self._torch.cuda.empty_cache()
