# Morpho's NGX worker (ours)

`morpho-ngx-worker.cpp` is Morpho's own small C++ program. It drives NVIDIA's DLSS through the public
NGX interface of NVIDIA's DLSS SDK (310.9.16), on Direct3D 12. One program, two jobs:

- **DLSS upscale** (`--job dlss`): NVIDIA's DLSS Super Resolution (`nvngx_dlss.dll`, downloaded by Morpho
  from NVIDIA's DLSS kit on GitHub and checked by its hash). The mode sets the perf-quality value, the preset
  sets `DLSS.Hint.Render.Preset.<Mode>` for every mode.
- **Neural DLSS** (`--job neural`): NVIDIA's neural rendering pass, NGX feature 18, with Visual Enhancer's
  settings (`DLSSNR.Style`, `DLSSNR.Intensity` up to 1, `DLSSNR.LocalToneStrength`,
  `DLSSNR.LocalStructureStrength`, `DLSSNR.SkinStructureStrength`, `DLSSNR.UseAutoMask`, the control mask).
  Intensity above 1 is ours: the worker pushes the same change further (out = in + k x (neural - in)).
  Passes is our loop, one feature per pass, ping-ponging two pictures.

## Only NVIDIA's public route

Neural DLSS is created through the **graphics driver** (`NVSDK_NGX_D3D12_Init_with_ProjectID` +
`CreateFeature`), the way NVIDIA's SDK documents it. Morpho never ships, copies, loads or unlocks NVIDIA's
Neural Rendering file (`nvngx_dlssnr.dll`) itself: NVIDIA's file only answers its own driver, and getting
around that would break NVIDIA's DLSS SDK licence (section 2: no bypassing technical limits, no reverse
engineering). So Neural DLSS lights up on a PC whose NVIDIA driver offers it. On the owner's PC
(RTX 4080 SUPER, driver 610.88, 19 Dec 2026) the driver answers "needs a newer driver"; DLSS upscale works.

`--check` asks the driver, with no frames and no work on the card, and prints three lines that Morpho
reads for step 04: `card=<name>`, `dlss=<yes|driver|card|os|no>`, `neural=<yes|driver|card|os|no>`
(`driver` = needs a newer NVIDIA driver). `--probe` runs one grey frame through the chosen job.

## How the runner talks to it

Raw RGB24 frames in on stdin, raw RGB24 frames out on stdout (`--out-format rgba8` gives RGBA), `frame N`
lines on stderr, and one plain sentence on stderr when it stops. Exit codes: 2 options, 3 no NVIDIA card,
4 NGX, 5 memory, 6 feature, 7 frame, 8 the encoder went away.

Options: `--job dlss|neural`, `--w --h` (input size), `--out-w --out-h`, `--ve-dir` (Morpho's NVIDIA folder,
`~/.crisalida/refine/ve`), `--motion <file>` (float32 x,y per pixel per frame), `--depth <file> --depth-w
--depth-h --depth-inverted`, `--mask <file> --mask-w --mask-h` (float32 RGBA), `--dlss-mode`, `--dlss-preset`,
`--style --intensity --passes --tone --structure --skin --automask`, `--verbose`.

**Motion** comes from the runner (`ve.motion_file`, OpenCV DIS): each vector points from where a pixel is
now to where it was in the previous frame, in pixels, at the input size, which is what DLSS reads (NVIDIA's
programming guide, section 3.6; `MVLowRes` is set and the scale is 1). Optical flow quality picks DIS's
preset. The first frame has no previous frame, so it resets DLSS's history.

## Building

    build-worker.bat [the DLSS SDK folder]

The SDK folder defaults to `%USERPROFILE%\.crisalida\refine\ve\sdk` (NVIDIA's DLSS SDK 310.9.16 from
github.com/NVIDIA/DLSS: `include\` and `lib\nvsdk_ngx_s.lib`). It needs Visual Studio 2022 Build Tools; the
script finds `vcvars64.bat` itself, links NVIDIA's static NGX library, and writes `morpho-ngx-worker.exe` next
to this README. Run it from PowerShell or cmd (`cmd /c build-worker.bat`). The built `.exe` is ours and ships
with the plugin; NVIDIA's DLLs never do (`tools/publish.py` refuses them).

Tested on 19 Dec 2026 (RTX 4080 SUPER): `--probe` DLSS 640x360 to 960x540; a 288-frame clip 1280x738 to
1920x1106 in 16 s; Morpho's own runner code (DLSS then Fast HDR) on a 72-frame clip in 5 s + 6 s; a panning
test to check the motion direction. Not tested: Neural DLSS with a driver that offers it.
