// The engine's box rules, in the browser, so boxes follow the pointer with no round trip.
// Same arithmetic as area_refine.area_box and tile_prompts_ui.thing_centre (Python rounds halves to even).

export function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

const clip = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

/** 16:9 box inside a w x h frame: size = its width as a share of the frame width, (cx, cy) = its centre. */
export function areaBox(w, h, cx, cy, size) {
  let boxW = Math.trunc(clip(pyRound(w * Number(size) / 2) * 2, 32, Math.floor(w / 2) * 2));
  let boxH = Math.trunc(pyRound(boxW * 9 / 16 / 2) * 2);
  if (boxH > h) {
    boxH = Math.floor(h / 2) * 2;
    boxW = Math.floor(Math.trunc(boxH * 16 / 9) / 2) * 2;
  }
  const x0 = Math.trunc(clip(pyRound(cx - boxW / 2), 0, w - boxW));
  const y0 = Math.trunc(clip(pyRound(cy - boxH / 2), 0, h - boxH));
  return [x0, y0, boxW, boxH];
}

/** Where a thing is on a frame: its clicks joined by straight glides (held before the first and after the last). */
export function thingCentre(thing, frame) {
  const frames = Object.keys(thing.keys).map(Number).sort((a, b) => a - b);
  const at = (f) => thing.keys[String(f)];
  if (!thing.moves || frames.length === 1 || frame <= frames[0]) return at(frames[0]);
  if (frame >= frames[frames.length - 1]) return at(frames[frames.length - 1]);
  const later = frames.findIndex((key) => key >= frame);
  const a = frames[later - 1], b = frames[later];
  const share = (frame - a) / (b - a);
  const [ax, ay] = at(a), [bx, by] = at(b);
  return [ax + (bx - ax) * share, ay + (by - ay) * share];
}

export function timecode(frame, fps) {
  const rate = Math.max(1, Math.round(fps || 24));
  const total = Math.max(0, Math.round(frame));
  const ff = total % rate, secs = Math.floor(total / rate);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(secs / 60))}:${pad(secs % 60)}:${pad(ff)}`;
}

export function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
