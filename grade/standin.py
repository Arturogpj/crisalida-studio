"""Stand-in masks for tests: no model, no graphics card, made from the clicks alone, written as real bundles.

Active ONLY when the studio is not inside WanGP AND the environment has CRISALIDA_GRADE_STANDIN=1 (the sandbox hub of the tests).
Inside WanGP it is never used, whatever the environment says.

    click   a disc around each "add" click, minus a disc around each "take away" click (255 inside, 0 outside, hard edge)
    follow  the click frame's mask moved sideways by move_px pixels per frame (right after the click frame, left before it),
            so a mask that is one frame late or early shows as a 2 pixel slip in the tests
    depth   raw nearness like the depth model gives (bigger = nearer): a vertical ramp (top far, bottom near) plus a near
            ellipse in the middle; it then goes through the same per-shot steps as the real depth (masks.finish_depth)

numpy only."""
from __future__ import annotations

import os

from ..hub import paths


def active() -> bool:
    return (not paths.INSIDE_WANGP) and os.environ.get("CRISALIDA_GRADE_STANDIN") == "1"


def click(width, height, clicks, rules):
    """clicks: [{x, y, add}] with x, y as shares of the picture (0..1). -> uint8 (height, width)."""
    import numpy as np
    radius = float(rules.get("disc_share", 0.12)) * min(width, height)
    yy, xx = np.mgrid[0:height, 0:width]
    keep = np.zeros((height, width), dtype=bool)
    away = np.zeros((height, width), dtype=bool)
    for c in clicks:
        cx, cy = float(c["x"]) * width, float(c["y"]) * height
        inside = (xx + 0.5 - cx) ** 2 + (yy + 0.5 - cy) ** 2 <= radius * radius
        if c.get("add", True):
            keep |= inside
        else:
            away |= inside
    return np.where(keep & ~away, 255, 0).astype(np.uint8)


def shifted(mask, dx):
    """The mask moved dx pixels sideways (positive = right), the new edge filled with 0."""
    import numpy as np
    dx = int(dx)
    out = np.zeros_like(mask)
    w = mask.shape[1]
    if dx >= w or -dx >= w:
        return out
    if dx >= 0:
        out[:, dx:] = mask[:, :w - dx]
    else:
        out[:, :w + dx] = mask[:, -dx:]
    return out


def follow_frame(mask, click_frame, index, rules):
    return shifted(mask, int(rules.get("move_px", 2)) * (int(index) - int(click_frame)))


def depth_raw(width, height, rules):
    """Raw nearness (float32, bigger = nearer), the same for every frame."""
    import numpy as np
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    ramp = 1.0 + 9.0 * (yy + 0.5) / height                          # top 1 (far) .. bottom 10 (near)
    cx, cy = width * 0.5, height * float(rules.get("ellipse_y", 0.55))
    rx, ry = width * float(rules.get("ellipse_w", 0.18)), height * float(rules.get("ellipse_h", 0.3))
    inside = ((xx + 0.5 - cx) / rx) ** 2 + ((yy + 0.5 - cy) / ry) ** 2 <= 1.0
    return np.where(inside, np.float32(rules.get("ellipse_near", 10.0)), ramp).astype(np.float32)
