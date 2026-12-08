"""A minimum length for YuE2's takes, added from the plugin (WanGP's YuE2 code is not modified).

WanGP lets YuE2 end its take after 8 seconds (min_tokens=200), so with low guidance it often stops long before the score
does. Here the take can't end before `min_seconds` (the studio sends 90% of its score's length).

A render asks for it with `request(seed, ...)` before it's queued; the patched pipeline picks it up by seed.
"""
from dataclasses import replace

_extras = {}  # seed -> {"min_seconds": float}
_installed = False


def request(seed, min_seconds=None):
    """What the next render with this seed should get (forgotten after it starts)."""
    extra = {"min_seconds": float(min_seconds)} if min_seconds else {}
    if extra:
        _extras[int(seed)] = extra
    return extra


def install():
    global _installed
    if _installed:
        return
    from models.TTS.yue2 import pipeline as P

    original_generate = P.YuE2Pipeline.generate
    original_tokens = P.YuE2Pipeline._tokens

    def generate(self, input_prompt, alt_prompt, seed, *args, **kwargs):
        self._holy_music = _extras.pop(int(seed), None)
        try:
            return original_generate(self, input_prompt, alt_prompt, seed, *args, **kwargs)
        finally:
            self._holy_music = None

    def _tokens(self, prefix, sampling, seed, phase, callback, negative=None, cfg_scale=1.0, direct=False):
        extra = getattr(self, "_holy_music", None)
        if phase == "semantic" and extra and extra.get("min_seconds"):
            rate = self.frame_rate
            wanted = min(sampling.max_tokens - 1, int(extra["min_seconds"] * rate))
            if wanted > sampling.min_tokens:
                sampling = replace(sampling, min_tokens=wanted)
                print(f"[Holy Music] YuE2 plays at least {wanted / rate:.1f}s.")
        return original_tokens(self, prefix, sampling, seed, phase, callback, negative, cfg_scale, direct)

    P.YuE2Pipeline.generate = generate
    P.YuE2Pipeline._tokens = _tokens
    _installed = True
    print("[Holy Music] YuE2 minimum take length installed.")
