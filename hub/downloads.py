"""Model files the studio needs beyond WanGP's own: fetched the first time a function is used, never before (as WanGP does).

    downloads.missing("split")                                   # the files of that pack that are not on this PC
    downloads.ensure("split", tell=lambda share, text: ..., cancelled=lambda: stop_asked)

Each file is written as <name>.part, continues where it stopped after a lost connection or Stop, and is only kept when its size and
sha256 are right. Standard library only: no WanGP, torch or huggingface_hub at import."""
from __future__ import annotations

import hashlib
import os
import shutil
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from . import paths

_WAN = "https://huggingface.co/DeepBeepMeep/Wan2.1/resolve/548b081b382991e758257d6c5c3b1e4e19cf7b76/"
_CLAP = "https://huggingface.co/laion/larger_clap_general/resolve/ada0c23a36c4e8582805bb38fec3905903f18b41/"
_MEGA = "https://github.com/ZFTurbo/Music-Source-Separation-Training/releases/download/v1.0.21/"
_RIPPLE = "https://huggingface.co/WepeNerd/LTX-Ripple/resolve/76abac5ede8a3415b9d1cd803843a38ecb351600/"

# pack: what the person reads, where its files go, and (path in that place, address, size, sha256)
PACKS = {
    "split": {"label": "the instrument splitter", "place": "score", "files": [
        ("mvsep_mega_model_bs_roformer_53_stems.yaml", _MEGA + "mvsep_mega_model_bs_roformer_53_stems.yaml", 4184,
         "7e198062a251587088adb91215a4f44ab59e67bd62fcc805cf54d6e7dfc51103"),
        ("mvsep_mega_model_bs_roformer_53_stems_v1.ckpt", _MEGA + "mvsep_mega_model_bs_roformer_53_stems_v1.ckpt", 1368919887,
         "c62820893bbf86d4e734f966bd142d9157cfc8bb8e79e9d8f9ea553f3ff3519f"),
        ("laion--larger_clap_general/config.json", _CLAP + "config.json", 643,
         "6268f76a067e3104bf9001e97d7dcc0fcfb16f3086cfb478ee72d95900d7fc1d"),
        ("laion--larger_clap_general/merges.txt", _CLAP + "merges.txt", 456318,
         "1ce1664773c50f3e0cc8842619a93edc4624525b728b188a9e0be33b7726adc5"),
        ("laion--larger_clap_general/preprocessor_config.json", _CLAP + "preprocessor_config.json", 541,
         "9739f58296aa6f9ac18008fd0150fb2649bc554985fbde86d0a4041c882ac753"),
        ("laion--larger_clap_general/pytorch_model.bin", _CLAP + "pytorch_model.bin", 776444665,
         "314eb00cce6ad68d25237b8446b659ccdb136ed4672c1bca470f142f72455026"),
        ("laion--larger_clap_general/special_tokens_map.json", _CLAP + "special_tokens_map.json", 280,
         "06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f"),
        ("laion--larger_clap_general/tokenizer.json", _CLAP + "tokenizer.json", 2108774,
         "dc239041d98de27ffc3975473a1a23e3db4c937b23c138c38bbc66588bd247e5"),
        ("laion--larger_clap_general/tokenizer_config.json", _CLAP + "tokenizer_config.json", 1362,
         "e2eb445cfdbf4711de620cbdf10478b0423950799e85652d9f28da47066ab86d"),
        ("laion--larger_clap_general/vocab.json", _CLAP + "vocab.json", 798293,
         "ed19656ea1707df69134c4af35c8ceda2cc9860bf2c3495026153a133670ab5e"),
    ]},
    "click": {"label": "the tool that finds what you click", "place": "ckpts", "files": [
        ("mask/sam_vit_h_4b8939_fp16.safetensors", _WAN + "mask/sam_vit_h_4b8939_fp16.safetensors", 1282254462,
         "eadf6d51440ee970e4d28cf8c26deae3089461e9cfb8eca668e3db53247a3fa9"),
    ]},
    "follow": {"label": "the tool that follows a selection", "place": "ckpts", "files": [
        ("mask/config.json", _WAN + "mask/config.json", 2898,
         "99160532e1f9ce3ca41b89d59949aebaa902ffbb67f30b23caff642201e6f32b"),
        ("mask/matanyone.safetensors", _WAN + "mask/matanyone.safetensors", 141199924,
         "07f2a00683e6aec3d62f1cb0b13b7bbe45622d06355443f2861767074a6ec7b1"),
    ]},
    "depth": {"label": "the tool that works out distances", "place": "ckpts", "files": [
        ("depth/depth_anything_v2_vitl.pth", _WAN + "depth/depth_anything_v2_vitl.pth", 1341395338,
         "a7ea19fa0ed99244e67b624c72b8580b7e9553043245905be58796a608eb9345"),
    ]},
    "ripple": {"label": "Ripple", "place": "app", "files": [
        ("loras/ltx2/LTX25_Ripple_v11.safetensors", _RIPPLE + "LTX25_Ripple_v11.safetensors", 654443392,
         "bde543610144e5bba78782fb0ac18daa663fc087c2212244b8116deb1925ee2a"),
    ]},
}
TRIES = 4
BLOCK = 1 << 20
_locks = {name: threading.Lock() for name in PACKS}


class DownloadError(Exception):
    """A plain sentence for the person using the page."""


class Stopped(Exception):
    """The person pressed Stop during a download (what was fetched is kept, the next try continues it)."""


def folder(pack: str) -> Path:
    place = PACKS[pack]["place"]
    if place == "score":
        return paths.data_dir("score", "models")
    if paths.APP_DIR is None:
        raise DownloadError("WanGP is not running here.")
    if place == "app":
        return paths.APP_DIR
    try:  # the first models folder set in WanGP
        from shared.utils import files_locator as fl
        return Path(paths.APP_DIR, fl.get_download_location())
    except Exception:
        return paths.APP_DIR / "ckpts"


def _here(pack: str, name: str) -> Path | None:
    if PACKS[pack]["place"] == "ckpts":  # any of the models folders WanGP looks in
        try:
            from shared.utils import files_locator as fl
            found = fl.locate_file(name, error_if_none=False)
            if found and os.path.isfile(found):
                return Path(found)
        except Exception:
            pass
    path = folder(pack) / name
    return path if path.is_file() else None


def missing(pack: str) -> list:
    return [entry for entry in PACKS[pack]["files"] if _here(pack, entry[0]) is None]


def size_words(count: float) -> str:
    return f"{count / 1e9:.1f} GB" if count >= 1e9 else f"{round(count / 1e6)} MB"


def ensure(pack: str, tell=None, cancelled=None) -> None:
    """Every file of the pack on this PC when this returns. Raises Stopped or DownloadError."""
    tell, cancelled = tell or (lambda share, text: None), cancelled or (lambda: False)
    if not missing(pack):
        return
    lock = _locks[pack]
    while not lock.acquire(timeout=0.5):  # another job is fetching the same files
        if cancelled():
            raise Stopped()
        tell(0.0, f"Waiting for the download of {PACKS[pack]['label']}")
    try:
        todo = missing(pack)
        if not todo:
            return
        root, total = folder(pack), sum(entry[2] for entry in todo)
        parts = {entry[0]: _part(root / entry[0]) for entry in todo}
        left = total - sum(min(p.stat().st_size, entry[2]) for entry in todo if (p := parts[entry[0]]).is_file())
        root.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(root).free < left + 500_000_000:
            raise DownloadError(f"There is not enough free space to download {PACKS[pack]['label']} ({size_words(left)} needed).")
        before = 0

        def say(done):
            share = min(1.0, (before + done) / total)
            tell(share, f"First time only: downloading {PACKS[pack]['label']}, {size_words(before + done)} of {size_words(total)}")

        say(0)
        for name, url, size, digest in todo:
            _fetch(url, root / name, size, digest, say, cancelled, PACKS[pack]["label"])
            before += size
    finally:
        lock.release()


def _part(target: Path) -> Path:
    return target.with_name(target.name + ".part")


def _fetch(url, target: Path, size, digest, say, cancelled, label) -> None:
    part = _part(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    trouble = ""
    for attempt in range(TRIES):
        if attempt:
            for _ in range(attempt * 4):  # a short wait, with Stop still answering
                if cancelled():
                    raise Stopped()
                time.sleep(0.5)
        have = part.stat().st_size if part.is_file() else 0
        if have > size:
            part.unlink()
            have = 0
        try:
            if have < size:
                headers = {"User-Agent": "model-downloader/1.0"}
                if have:
                    headers["Range"] = f"bytes={have}-"
                with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as answer:
                    if have and answer.status != 206:  # it starts over
                        have = 0
                    said = 0.0
                    with open(part, "ab" if have else "wb") as out:
                        while block := answer.read(BLOCK):
                            if cancelled():
                                raise Stopped()
                            out.write(block)
                            have += len(block)
                            if time.time() - said > 0.5:
                                said = time.time()
                                say(min(have, size))
            if have != size:
                trouble = "the file did not arrive whole"
                continue
            seen = hashlib.sha256()
            with open(part, "rb") as reader:
                while block := reader.read(BLOCK * 8):
                    if cancelled():
                        raise Stopped()
                    seen.update(block)
            if seen.hexdigest() != digest:
                part.unlink()
                trouble = "the file was not the right one"
                continue
            os.replace(part, target)
            say(size)
            return
        except (urllib.error.URLError, OSError, TimeoutError) as error:
            trouble = str(getattr(error, "reason", error))
    raise DownloadError(f"The download of {label} did not finish ({trouble}). Check your internet connection and try again: it continues where it stopped.")


def wangp_files(run) -> None:
    """Files WanGP itself knows how to fetch (its own list and folders): run(process_files) with WanGP's downloader.
    It fetches only what is missing. Its progress bar is in WanGP's window."""
    import sys
    try:
        from shared.utils.download import process_files_def
    except ImportError:  # an older WanGP keeps it in wgp.py
        process_files_def = (sys.modules.get("wgp") or sys.modules.get("__main__")).process_files_def
    try:
        run(process_files_def)
    except Exception as error:
        raise DownloadError(f"The download did not finish ({error}). Check your internet connection and try again.")
