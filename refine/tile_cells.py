"""Prompts and reference photos per tile for a whole-frame Refine Details render.

The frame is shown as a grid of cells, one per fused window (each cell is the part of the frame its window is
mostly responsible for: the borders run through the middle of the overlaps). A cell can carry its own prompt and
its own reference photo. At render time every window takes the prompt of its cell, and the photos are laid on the
reference image (the picture at the -1 token), each inside its cell, so a window sees the photo of its own cell.

Saved in config.json as ``tile_cells``: {"on": bool, "cols": int, "rows": int, "size": "WxH", "cells": {"col,row": {"prompt", "image"}}}.
No torch here: the panel imports this without loading a model.
"""
import math
import os

from ..hub import paths

SPATIAL_SCALE = 32
TILE_MODES = {"quality": None, "balanced": 4, "fast": 1}  # minimum overlap in latent cells; None = half a window
CELLS_DIR = os.path.join(str(paths.data_dir("refine")), "_reference")  # Morpho: ~/.crisalida/refine/_reference


def axis_tiles(length, size, min_overlap=None):
    """Same windows as ltx_tiled._axis_tiles: (start, size) in latent cells along one axis."""
    if length <= size:
        return [(0, length)]
    min_overlap = size // 2 if min_overlap is None else max(1, min(int(min_overlap), size // 2))
    step = size - min_overlap
    count = math.ceil((length - size) / step) + 1
    return [(round(index * (length - size) / (count - 1)), size) for index in range(count)]


def axis_cores(tiles, length):
    """The stretch each window is mostly responsible for, as (start, end) shares of the axis (0..1)."""
    bounds = [0.0]
    for (start, size), (next_start, _) in zip(tiles, tiles[1:]):
        bounds.append((start + size + next_start) / 2.0)
    bounds.append(float(length))
    return [(bounds[index] / length, bounds[index + 1] / length) for index in range(len(tiles))]


def frame_layout(width, height, mode="quality", window=(1024, 576)):
    """Windows of a width x height render, as shares of the frame.
    Returns {"cols", "rows", "col_cores", "row_cores", "col_tiles", "row_tiles"}; *_tiles are (start, end) of the full windows."""
    portrait = height > width
    tile_w = (window[1] if portrait else window[0]) // SPATIAL_SCALE
    tile_h = (window[0] if portrait else window[1]) // SPATIAL_SCALE
    cells_w, cells_h = max(int(width) // SPATIAL_SCALE, 1), max(int(height) // SPATIAL_SCALE, 1)
    cols, rows = axis_tiles(cells_w, tile_w, TILE_MODES.get(mode)), axis_tiles(cells_h, tile_h, TILE_MODES.get(mode))
    return {"cols": len(cols), "rows": len(rows),
            "col_cores": axis_cores(cols, cells_w), "row_cores": axis_cores(rows, cells_h),
            "col_tiles": [(start / cells_w, (start + size) / cells_w) for start, size in cols],
            "row_tiles": [(start / cells_h, (start + size) / cells_h) for start, size in rows]}


def clean_cells(settings):
    """config.json's tile_cells -> {"on", "cols", "rows", "cells": {(col, row): {"prompt", "image"}}}, empty cells dropped."""
    settings = settings if isinstance(settings, dict) else {}
    cells = {}
    for key, cell in (settings.get("cells") or {}).items():
        try:
            col, row = (int(part) for part in str(key).split(","))
        except ValueError:
            continue
        cell = cell if isinstance(cell, dict) else {}
        prompt = str(cell.get("prompt") or "").strip()
        image = str(cell.get("image") or "").strip()
        if prompt or image:
            cells[(col, row)] = {"prompt": prompt, "image": image}
    return {"on": bool(settings.get("on", False)), "cols": max(int(settings.get("cols") or 1), 1),
            "rows": max(int(settings.get("rows") or 1), 1), "size": str(settings.get("size") or ""),
            "mode": settings.get("mode") if settings.get("mode") in TILE_MODES else None, "cells": cells}


def pack_cells(settings):
    return {"on": bool(settings["on"]), "cols": int(settings["cols"]), "rows": int(settings["rows"]), "size": settings.get("size", ""),
            "cells": {f"{col},{row}": dict(cell) for (col, row), cell in sorted(settings["cells"].items())}}


def _overlap(a, b):
    return max(0.0, min(a[1], b[1]) - max(a[0], b[0]))


def _axis_match(cores, count):
    """For each window along an axis: its saved cell index and how much of each saved cell it covers."""
    cells = [(index / count, (index + 1) / count) for index in range(count)]
    return [[_overlap(core, cell) for cell in cells] for core in cores]


def tile_prompts(settings, col_cores, row_cores):
    """Prompt of each window, rows first then columns (the order ltx_tiled builds its windows in); None = the main prompt.
    Same grid as saved: window (col, row) takes cell (col, row). Another grid (other size or tiles setting): a window
    takes the cell it covers most, and a cell with a prompt that no window took goes to the free window that covers it most."""
    cells = {key: cell["prompt"] for key, cell in settings["cells"].items() if cell["prompt"]}
    windows = [(col, row) for row in range(len(row_cores)) for col in range(len(col_cores))]
    if not cells:
        return [None] * len(windows)
    if len(col_cores) == settings["cols"] and len(row_cores) == settings["rows"]:
        return [cells.get(window) for window in windows]
    col_match, row_match = _axis_match(col_cores, settings["cols"]), _axis_match(row_cores, settings["rows"])
    share = lambda window, cell: col_match[window[0]][cell[0]] * row_match[window[1]][cell[1]]
    chosen = {}
    for window in windows:
        best = max(((col, row) for row in range(settings["rows"]) for col in range(settings["cols"])), key=lambda cell: share(window, cell))
        chosen[window] = best if best in cells else None
    for cell in cells:
        if cell in chosen.values():
            continue
        free = [window for window in windows if chosen[window] is None and share(window, cell) > 0]
        if free:
            chosen[max(free, key=lambda window: share(window, cell))] = cell
    return [cells.get(chosen[window]) for window in windows]


def cell_images(settings):
    return {key: cell["image"] for key, cell in settings["cells"].items() if cell["image"] and os.path.isfile(cell["image"])}


def reference_canvas(settings, width, height, base_path=None):
    """Reference image for a width x height render: the panel's reference (or plain grey), with each cell's photo laid
    inside its cell. A photo is only ever made smaller: the reference has to carry real detail. Returns a PIL image, or None."""
    images = cell_images(settings)
    if not images:
        return None
    from PIL import Image

    canvas = None
    if base_path and os.path.isfile(base_path):
        canvas = Image.open(base_path).convert("RGB").resize((width, height), Image.LANCZOS)
    if canvas is None:
        canvas = Image.new("RGB", (width, height), (128, 128, 128))
    for (col, row), path in sorted(images.items()):
        if col >= settings["cols"] or row >= settings["rows"]:
            continue
        x0, x1 = round(col * width / settings["cols"]), round((col + 1) * width / settings["cols"])
        y0, y1 = round(row * height / settings["rows"]), round((row + 1) * height / settings["rows"])
        photo = Image.open(path).convert("RGB")
        scale = min(1.0, (x1 - x0) / photo.width, (y1 - y0) / photo.height)
        if scale < 1:
            photo = photo.resize((max(int(photo.width * scale), 2), max(int(photo.height * scale), 2)), Image.LANCZOS)
        canvas.paste(photo, (x0 + (x1 - x0 - photo.width) // 2, y0 + (y1 - y0 - photo.height) // 2))
    return canvas


def save_reference_canvas(settings, width, height, base_path=None):
    canvas = reference_canvas(settings, width, height, base_path)
    if canvas is None:
        return None
    os.makedirs(CELLS_DIR, exist_ok=True)
    target = os.path.join(CELLS_DIR, f"_cells_{width}x{height}.png")
    canvas.save(target)
    return target
