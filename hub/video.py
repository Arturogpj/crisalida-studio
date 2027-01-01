"""One small thing about ffmpeg that Morpho and Iris share."""
from __future__ import annotations

import subprocess
from functools import lru_cache


@lru_cache(maxsize=8)
def as_they_come(ffmpeg: str) -> tuple[str, str]:
    """The option that keeps a clip's pictures as they come, none dropped or repeated. It is called -fps_mode since FFmpeg 5.1; the FFmpeg 4
    of Ubuntu 22.04 (WanGP uses the system's FFmpeg on Linux) only knows -vsync. An unknown option fails at once."""
    try:
        tried = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-f", "lavfi", "-i", "nullsrc=s=16x16:d=0.04", "-fps_mode", "passthrough", "-f", "null", "-"],
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=30, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        old = tried.returncode != 0 and b"fps_mode" in tried.stderr
    except (OSError, subprocess.SubprocessError):
        old = False
    return ("-vsync" if old else "-fps_mode"), "passthrough"
