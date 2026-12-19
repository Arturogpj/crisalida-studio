"""Morpho's Fast HDR helper: NVIDIA TrueHDR on one normal-colour file, out as HDR10.

Run by a Python 3.12+ interpreter with NVIDIA's `nvidia-vfx` package and a CUDA array library (torch with
CUDA, or CuPy). WanGP's own Python is 3.11, where the wheel's compiled extension will not import, so Morpho
never imports it there. Morpho's runner starts this script only inside the hub GPU turn and kills it on Stop.

    python hdr_helper.py INPUT.mp4 OUTPUT.mp4 --contrast 100 --saturation 100 --middle-gray 50 --peak 1000

Frames stream: ffmpeg decodes to raw RGB24, TrueHDR converts each frame (packed R10G10B10A2 out, red in the
low bits), the words are widened to 16-bit RGB, and ffmpeg encodes HEVC Main 10 with BT.2020 primaries, the
PQ curve and HDR10 metadata (the same encode Iris uses for HDR), copying the sound untouched. Progress lines
("frame N") go to stdout for Morpho's progress bar; errors go to stderr and the exit code is not 0.

The four sliders are set explicitly every run (Peak Luminance to the slider, Morpho's default 1000 nits,
never NVIDIA's 650 default). Precision is 10-bit: TrueHDR has no other video output.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def fail(text):
    print(text, file=sys.stderr, flush=True)
    return 1


def ffmpeg_bin():
    return os.environ.get("CRISALIDA_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"


def ffprobe_bin():
    sibling = Path(ffmpeg_bin()).with_name("ffprobe.exe")
    if sibling.is_file():
        return str(sibling)
    return shutil.which("ffprobe") or "ffprobe"


def probe(path):
    out = subprocess.run([ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height,r_frame_rate,avg_frame_rate,color_transfer,color_space,color_range",
                          "-of", "json", str(path)],
                         capture_output=True, text=True, timeout=120, creationflags=NO_WINDOW)
    if out.returncode != 0:
        raise RuntimeError("Could not read that file's size and speed.")
    stream = (json.loads(out.stdout or "{}").get("streams") or [{}])[0]
    if str(stream.get("color_transfer") or "") in ("smpte2084", "arib-std-b67"):
        raise RuntimeError("already-hdr")
    rate = stream.get("r_frame_rate") or stream.get("avg_frame_rate") or "24/1"
    try:
        fps = float(Fraction(rate))
    except Exception:
        fps = 24.0
    if not 1 <= fps <= 240:
        rate, fps = "24/1", 24.0
    # A tagged clip is read with its own matrix; an untagged one the way the rest of Morpho reads it
    # (ffmpeg's default), so the colours match the clip Morpho made.
    space = str(stream.get("color_space") or "")
    matrix = {"bt709": "bt709", "bt470bg": "bt601", "smpte170m": "bt601", "bt2020nc": "bt2020"}.get(space, "")
    full = str(stream.get("color_range") or "") in ("pc", "jpeg")
    return int(stream["width"]), int(stream["height"]), rate, fps, matrix, full


def unpack_rgb10a2(packed):
    """Packed R10G10B10A2 words -> 16-bit RGB (H, W, 3), as ffmpeg's rgb48le wants.

    Red sits in bits 0-9, green in 10-19, blue in 20-29 (alpha in 30-31), the DXGI R10G10B10A2 layout.
    Each 10-bit value v becomes round(v * 65535 / 1023), so 1023 is full scale and nothing is lost."""
    import numpy as np
    words = packed.astype(np.uint32, copy=False)
    out = np.empty(words.shape + (3,), np.uint16)
    for channel, shift in enumerate((0, 10, 20)):
        value = (words >> shift) & 0x3FF
        out[..., channel] = ((value * 65535 + 511) // 1023).astype(np.uint16)
    return out


class Cuda:
    """The smallest bridge between numpy frames and the graphics card: torch with CUDA if present, else CuPy."""

    def __init__(self):
        self.torch = self.cupy = None
        try:
            import torch
            if torch.cuda.is_available():
                self.torch = torch
        except Exception:
            pass
        if self.torch is None:
            import cupy  # raises when neither is present: the caller says so plainly
            cupy.cuda.runtime.getDeviceCount()
            self.cupy = cupy

    def upload(self, chw):
        """(3, H, W) float32 numpy in 0..1 -> a CUDA array (a plain copy, no kernels)."""
        if self.torch is not None:
            return self.torch.from_numpy(chw).to(device="cuda", non_blocking=False)
        return self.cupy.asarray(chw)

    def download(self, capsule):
        """TrueHDR's DLPack capsule -> numpy uint32 (H, W). Copied at once: the capsule dies at the next run."""
        if self.torch is not None:
            return self.torch.from_dlpack(capsule).clone().cpu().numpy()
        return self.cupy.asnumpy(self.cupy.from_dlpack(capsule))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Morpho Fast HDR (NVIDIA TrueHDR, 10-bit, HDR10 out)")
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--contrast", type=int, default=100)
    parser.add_argument("--saturation", type=int, default=100)
    parser.add_argument("--middle-gray", type=int, default=50)
    parser.add_argument("--peak", type=int, default=1000)
    parser.add_argument("--frames", type=int, default=0, help="stop after this many frames (tests)")
    args = parser.parse_args(argv)
    if not (0 <= args.contrast <= 200 and 0 <= args.saturation <= 200 and 10 <= args.middle_gray <= 100
            and 400 <= args.peak <= 2000):
        return fail("A Fast HDR slider is out of its range (contrast/saturation 0-200, middle gray 10-100, peak 400-2000).")
    if sys.version_info < (3, 12):
        return fail("Fast HDR needs Python 3.12 or newer (NVIDIA's TrueHDR package will not import here).")
    try:
        import numpy as np
        from nvvfx import TrueHDR
    except Exception as error:
        return fail(f"NVIDIA TrueHDR is not available in this Python: {error}")
    try:
        cuda = Cuda()
    except Exception:
        return fail("Fast HDR needs an NVIDIA graphics card and its CUDA helper, which this Python does not have. "
                    "Press Download in Morpho's step 04 to set it up again.")
    try:
        width, height, rate, fps, matrix, full = probe(args.input)
    except RuntimeError as error:
        if str(error) == "already-hdr":
            return fail("This clip is already HDR, so Fast HDR cannot make it HDR again.")
        return fail(str(error))
    except Exception as error:
        return fail(f"Could not read that clip: {error}")

    ffmpeg = ffmpeg_bin()
    in_range = "full" if full else "limited"
    decode = subprocess.Popen([ffmpeg, "-v", "error", "-nostdin", "-i", args.input,
                               "-vf", f"scale=in_color_matrix={matrix}:in_range={in_range}" if matrix else "null",
                               "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
    peak = int(args.peak)
    x265 = ("hdr-opt=1:repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:"
            f"master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L({peak * 10000},1):"
            f"max-cll={peak},400:log-level=error")
    encode = subprocess.Popen([ffmpeg, "-y", "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", "rgb48le",
                               "-s", f"{width}x{height}", "-r", rate, "-i", "-",
                               "-i", args.input, "-map", "0:v", "-map", "1:a?",
                               "-vf", "scale=out_color_matrix=bt2020:out_range=limited,format=yuv420p10le",
                               "-c:v", "libx265", "-preset", "medium", "-crf", "16", "-x265-params", x265,
                               "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc",
                               "-color_range", "tv", "-tag:v", "hvc1", "-c:a", "copy", "-shortest",
                               "-movflags", "+faststart", args.output],
                              stdin=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=NO_WINDOW)
    frame_bytes = width * height * 3
    count = 0
    try:
        with TrueHDR(contrast=args.contrast, saturation=args.saturation, middle_gray=args.middle_gray,
                     luminance=peak) as effect:   # peak explicitly: Morpho's slider, never NVIDIA's 650 default
            while True:
                raw = decode.stdout.read(frame_bytes)
                while raw and len(raw) < frame_bytes:
                    piece = decode.stdout.read(frame_bytes - len(raw))
                    if not piece:
                        break
                    raw += piece
                if len(raw) < frame_bytes:
                    break
                picture = np.frombuffer(raw, np.uint8).reshape(height, width, 3)
                chw = np.ascontiguousarray(picture.transpose(2, 0, 1), dtype=np.float32) * (1.0 / 255.0)
                result = effect.run(cuda.upload(chw))
                rgb16 = unpack_rgb10a2(cuda.download(result.image))
                encode.stdin.write(np.ascontiguousarray(rgb16, dtype="<u2").tobytes())
                count += 1
                if count % 8 == 0:
                    print(f"frame {count}", flush=True)
                if args.frames and count >= args.frames:
                    break
    except BrokenPipeError:
        decode.kill()
        return fail("Fast HDR stopped: the encoder went away.")
    except Exception as error:
        decode.kill()
        try:
            encode.kill()
        except Exception:
            pass
        return fail(f"Fast HDR stopped: {error}")
    finally:
        try:
            decode.stdout.close()
        except Exception:
            pass
    decode.kill() if decode.poll() is None else None
    decode.wait()
    try:
        encode.stdin.close()
    except Exception:
        pass
    errors = encode.stderr.read().decode("utf-8", "replace").strip()
    encode.wait()
    if count == 0:
        return fail("Fast HDR read no frames from that clip.")
    if encode.returncode != 0 or not Path(args.output).is_file():
        return fail(f"Fast HDR could not write the HDR file: {errors.splitlines()[-1] if errors else 'no message'}")
    print(f"frame {count} done", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
