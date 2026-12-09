"""One turn on the graphics card for the studio's own models (masks, depth), inside WanGP's process.

    with gpu.turn("crisalida_masks", "Crisalida masks", cancelled=lambda: stop_asked, resident=free_my_model, need_gb=4):
        ...  the model runs here

In order:
  1. Deepy's turn (DeepyClient.turn): waits for WanGP's renders, its queue and Deepy's jobs, and takes Deepy's model out of the card.
  2. WanGP's generation lock (shared.api._GENERATION_LOCK): waits for renders started by the studio's own tools.
  3. acquire_GPU_ressources: the card is ours. If less than need_gb GB is free, WanGP's loaded models are unloaded (only then).
  4. the body runs.
  5. release_GPU_ressources in a finally, always. With resident (a function that frees our model), our model may stay in the card
     (keep_resident) and WanGP calls resident() when it needs the card back.
Stop while waiting (cancelled() turns true): Stopped is raised before the body runs.

Same pattern as ai.py's _run_on_wangp. WanGP and torch are imported inside the functions only."""
from __future__ import annotations

import contextlib
import sys

NOT_READY = "WanGP's queue is not ready yet. Wait until WanGP has finished starting."


class GpuError(Exception):
    """A plain sentence for the person using the page."""


class Stopped(Exception):
    """The person pressed Stop before the model ran."""


def _wgp():
    for name in ("__main__", "wgp"):
        module = sys.modules.get(name)
        if module is not None and hasattr(module, "offload_registry"):
            return module
    return None


def free_gb() -> float:
    """Free memory on the graphics card, in GB (a large number when there is no card to ask)."""
    import torch
    if not torch.cuda.is_available():
        return 1e9
    free, _total = torch.cuda.mem_get_info()
    return free / 1024 ** 3


def unload_all() -> None:
    """WanGP's loaded models out of the card (what ai.py does before WanGP's own model looks at pictures)."""
    wgp = _wgp()
    if wgp is None:
        return
    if getattr(wgp, "offloadobj", None) is not None:
        wgp.offloadobj.unload_all()
    wgp.offload_registry.unload_vram()
    try:
        import gc

        import torch
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def make_room(need_gb: float) -> None:
    if need_gb and need_gb > 0 and free_gb() < float(need_gb):
        unload_all()


@contextlib.contextmanager
def turn(process_id: str, name: str, cancelled=lambda: False, resident=None, need_gb: float = 0.0):
    try:
        import shared.api as wangp_api
        from shared.deepy.plugin_jobs import DeepyClient
        from shared.utils.process_locks import acquire_GPU_ressources, release_GPU_ressources
        deepy = DeepyClient("crisalida-studio")
    except Exception as error:
        raise GpuError(NOT_READY) from error
    with deepy.turn(cancelled=cancelled):
        # DeepyClient.turn runs its body at once, WITHOUT the turn, when cancelled() is true: so the check comes first.
        if cancelled():
            raise Stopped()
        lock = wangp_api._GENERATION_LOCK
        while not lock.acquire(timeout=0.5):
            if cancelled():
                raise Stopped()
        try:
            if cancelled():
                raise Stopped()
            state = deepy._service._state
            acquire_GPU_ressources(state, process_id, name)
            try:
                make_room(need_gb)
                yield
            finally:
                release_GPU_ressources(state, process_id, keep_resident=resident is not None, process_name=name,
                                       release_vram_callback=resident)
        finally:
            lock.release()
