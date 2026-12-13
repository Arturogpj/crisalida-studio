"""Real separator adapter: MVSep Mega 53-stem BS-RoFormer via audio-separator.

Lazy torch import (importing this module never touches the GPU). The model is
loaded once, run in overlapping 10 s chunks, and only the requested stems are
kept in memory. Scout = loudest 10 s chunk level per stem over up to 24 evenly
spaced sample chunks. This is our own implementation of the standard chunked
inference pattern; weights are fetched upstream under their own licence (see
README), never copied from any app bundle.
"""
from __future__ import annotations

import inspect
from pathlib import Path

import numpy as np


def _yaml_load(path):
    import yaml

    class Loader(yaml.SafeLoader):
        pass

    Loader.add_constructor("tag:yaml.org,2002:python/tuple",
                           lambda loader, node: tuple(loader.construct_sequence(node)))
    with open(path) as handle:
        return yaml.load(handle, Loader=Loader)


def _resample(x: np.ndarray, sr: int, target: int) -> np.ndarray:
    if sr == target:
        return x
    from math import gcd

    from scipy.signal import resample_poly

    g = gcd(int(sr), int(target))
    return resample_poly(x, target // g, sr // g, axis=0).astype(np.float32)


def _rms_db(x: np.ndarray) -> float:
    v = float(np.mean(np.asarray(x, dtype=np.float64) ** 2)) if len(x) else 0.0
    return 10.0 * np.log10(v + 1e-12)


class RoformerSeparator:
    """Duck-typed separator for stemsplit.split_song (names/scout/separate)."""

    def __init__(self, ckpt: str | Path, config: str | Path, device: str = "auto",
                 lite: bool = False, vram_gb: float = 0.0, chunk_seconds: float = 10.0):
        self.lite = lite
        self.chunk_seconds = float(chunk_seconds)
        self._swap_handles = []
        import torch
        from audio_separator.separator.uvr_lib_v5.roformer.bs_roformer import BSRoformer

        self._torch = torch
        cfg = _yaml_load(Path(config))
        self.names: list[str] = list(cfg["training"]["instruments"])
        self.sr = int(cfg["audio"].get("sample_rate", 44100))
        accepted = set(inspect.signature(BSRoformer.__init__).parameters)
        model_kwargs = {k: v for k, v in dict(cfg["model"]).items() if k in accepted}
        # Compatibility shim: audio-separator < 0.48 has no mlp_expansion_factor
        # parameter (the Mega53 YAML sets it to 2; the old MaskEstimator hard-
        # defaults to 4, building every mask estimator at double width and
        # failing the checkpoint load). The old __init__ is beartype-wrapped,
        # so patching __defaults__ does nothing (verified); wrap the method
        # to force the YAML value while building, then restore it.
        mask_cls = None
        orig_init = None
        if "mlp_expansion_factor" not in accepted and "mlp_expansion_factor" in cfg["model"]:
            from audio_separator.separator.uvr_lib_v5.roformer.bs_roformer import MaskEstimator

            mask_cls = MaskEstimator
            orig_init = MaskEstimator.__init__
            forced = int(cfg["model"]["mlp_expansion_factor"])
            MaskEstimator.__init__ = lambda self, dim, dim_inputs, depth, \
                mlp_expansion_factor=forced: orig_init(self, dim, dim_inputs, depth, forced)
        try:
            model = BSRoformer(**model_kwargs)
        finally:
            if mask_cls is not None:
                mask_cls.__init__ = orig_init
        state = torch.load(str(ckpt), map_location="cpu", weights_only=True)
        for key in ("state_dict", "state", "model"):
            if isinstance(state, dict) and isinstance(state.get(key), dict):
                state = state[key]
        model.load_state_dict(state, strict=False)
        if device == "auto":
            device = "cuda" if torch.cuda.is_available() else "cpu"
        self.device = device
        if device == "cuda" and vram_gb > 0:
            total = torch.cuda.get_device_properties(torch.cuda.current_device()).total_memory
            torch.cuda.set_per_process_memory_fraction(
                min(1.0, float(vram_gb) * (1024 ** 3) / total))
        self.model = model.to(device).eval()
        if lite and device == "cuda":
            self._install_estimator_swap(device)

    def _install_estimator_swap(self, device: str) -> None:
        """WanGP-style layer swapping for the 53 mask estimators.

        The estimators run one after another inside forward(), so keep them
        on CPU and swap each one onto the GPU just before its turn and back
        afterwards. Peak VRAM becomes core + one estimator + activations of
        one chunk, instead of every weight resident at once.
        """
        def make_pre():
            def pre(mod, inputs):
                mod.to(device)
                return None
            return pre

        def make_post():
            def post(mod, inputs, output):
                mod.to("cpu")
                return None
            return post

        for est in self.model.mask_estimators:
            est.to("cpu")
            self._swap_handles.append(est.register_forward_pre_hook(make_pre()))
            self._swap_handles.append(est.register_forward_hook(make_post()))

    def _run_chunk(self, chunk_stereo: np.ndarray) -> np.ndarray:
        """chunk_stereo (frames, 2) at model rate -> (stems, frames, 2)."""
        torch = self._torch
        piece = torch.from_numpy(np.ascontiguousarray(chunk_stereo.T))[None]
        with torch.inference_mode():
            out = self.model(piece.to(self.device))
        arr = out.float().cpu().numpy()[0]           # (stems, 2, frames)
        return np.transpose(arr, (0, 2, 1)).astype(np.float32)

    def scout(self, x: np.ndarray, sr: int, max_chunks: int = 24,
              chunk_seconds: float | None = None) -> dict[str, float]:
        chunk_seconds = self.chunk_seconds if chunk_seconds is None else chunk_seconds
        frames = len(x)
        size = int(chunk_seconds * sr)
        count = max(1, min(max_chunks, int(np.ceil(frames / max(size, 1)))))
        starts = np.linspace(0, max(0, frames - size), count).astype(int) if frames > size \
            else np.array([0])
        best = np.full(len(self.names), -120.0)
        for start in starts:
            part = _resample(np.asarray(x[start:start + size], dtype=np.float32), sr, self.sr)
            want = int(chunk_seconds * self.sr)
            if len(part) < want:
                part = np.pad(part, ((0, want - len(part)), (0, 0)))
            out = self._run_chunk(part)
            levels = np.array([_rms_db(out[i]) for i in range(len(self.names))])
            best = np.maximum(best, levels)
        return {n: float(v) for n, v in zip(self.names, best)}

    def separate(self, x: np.ndarray, sr: int, keep: list[str],
                 chunk_seconds: float | None = None, overlap: int = 2) -> dict[str, np.ndarray]:
        chunk_seconds = self.chunk_seconds if chunk_seconds is None else chunk_seconds
        frames = len(x)
        indexes = [self.names.index(n) for n in keep]
        outs = {n: np.zeros((frames, 2), dtype=np.float32) for n in keep}
        weight = np.zeros(frames, dtype=np.float32)
        size = int(chunk_seconds * sr)
        step = max(1, size // overlap)
        fade = max(1, size // 10)
        window = np.ones(size, dtype=np.float32)
        window[:fade] = np.linspace(0, 1, fade, dtype=np.float32)
        window[-fade:] = np.linspace(1, 0, fade, dtype=np.float32)
        want = int(chunk_seconds * self.sr)
        start = 0
        while start < frames:
            block = np.asarray(x[start:start + size], dtype=np.float32)
            got = len(block)
            part = _resample(block, sr, self.sr)
            if len(part) < want:
                part = np.pad(part, ((0, want - len(part)), (0, 0)))
            out = self._run_chunk(part[:want])
            win = window.copy()
            if start == 0:
                win[:fade] = 1.0
            if start + size >= frames:
                win[-fade:] = 1.0
            for name, idx in zip(keep, indexes):
                piece = _resample(out[idx], self.sr, sr)
                if len(piece) < got:      # resampling can round a few frames short
                    piece = np.pad(piece, ((0, got - len(piece)), (0, 0)))
                outs[name][start:start + got] += piece[:got] * win[:got, None]
            weight[start:start + got] += win[:got]
            start += step
        weight = np.maximum(weight, 1e-6)[:, None]
        return {n: (a / weight).astype(np.float32) for n, a in outs.items()}

    def close(self) -> None:
        for handle in self._swap_handles:
            handle.remove()
        self._swap_handles = []
        self.model = None
        torch = self._torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
