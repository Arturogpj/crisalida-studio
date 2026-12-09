// layers.js: the two layers of a look. The BASE is the look exactly as it was picked (a recipe from the library, a saved
// look, or the untouched picture). YOUR CHANGES are everything on screen that differs from the base. No DOM: it also loads
// in Node. state.js keeps the base next to each look and uses these to carry the changes onto another base.
//
//   rebase(oldBase, look, newBase) -> the look on the new base, with the person's changes carried over:
//       a number:            new base + (value - old base), kept inside its range
//       a switch or choice:  the person's value, when they set one
//       wheels, bands:       the same, per number (a wheel's tint colour is a choice)
//       a curve, a colour table: the person's, when they changed it
//       parts (things):      the ones the person added or edited stay; the old look's own parts leave with it
//       frame.bars:          always the person's value (a look never changes the shape of the picture)
//   changes(base, look) -> [{ key, kind, path?, ... }]   one entry per thing a person can undo on its own
//   revert(base, look, key) -> the look with that one change set back to the base
import { normalize, clone, PARAMS, WHEELS, BANDS, CURVES, WHEEL_RANGE, BAND_RANGE, MAX_THINGS, getPath, setPath } from './look.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const tidy = (v) => Math.round(v * 1e6) / 1e6;                       // no 0.30000000000000004 in the files
const clampTo = (v, r) => Math.min(r[1], Math.max(r[0], v));

/** The look on newBase, with every change made on top of oldBase carried over. */
export function rebase(oldBase, look, newBase) {
  const O = normalize(oldBase), C = normalize(look), N = normalize(newBase), out = clone(N);
  for (const p of PARAMS) {
    const path = p[0], o = getPath(O, path), c = getPath(C, path), n = getPath(N, path);
    if (path === 'frame.bars') { setPath(out, path, c); continue; }
    if (c === o) continue;
    if (p[1] === 'bool' || p[1] === 'choice') setPath(out, path, c);
    else setPath(out, path, tidy(clampTo(n + (c - o), [p[1], p[2]])));
  }
  for (const w of WHEELS) for (const k in WHEEL_RANGE) {
    const o = O.grade.wheels[w][k], c = C.grade.wheels[w][k], n = N.grade.wheels[w][k];
    if (c === o) continue;
    out.grade.wheels[w][k] = k === 'h' ? c : tidy(clampTo(n + (c - o), WHEEL_RANGE[k]));
  }
  for (const [b] of BANDS) for (const k in BAND_RANGE) {
    const o = O.grade.bands[b][k], c = C.grade.bands[b][k], n = N.grade.bands[b][k];
    if (c !== o) out.grade.bands[b][k] = tidy(clampTo(n + (c - o), BAND_RANGE[k]));
  }
  for (const k of CURVES) if (!same(C.grade.curves[k], O.grade.curves[k])) out.grade.curves[k] = C.grade.curves[k];
  if (C.lut.id !== O.lut.id) out.lut.id = C.lut.id;
  // parts: the person's own (added, or a part of the old look they edited) stay; the old look's untouched parts leave
  const oldParts = new Map(O.things.map((t) => [t.id, t]));
  const mine = C.things.filter((t) => !oldParts.has(t.id) || !same(t, oldParts.get(t.id)));
  const things = N.things.map((t) => mine.find((m) => m.id === t.id) || t);
  for (const m of mine) if (!things.includes(m)) things.push(m);
  while (things.length > MAX_THINGS) {                                   // too many: the new look's own parts give way first
    const i = things.map((t) => mine.includes(t)).lastIndexOf(false);
    things.splice(i < 0 ? things.length - 1 : i, 1);
  }
  out.things = things;
  if (!same(C.fx, O.fx)) out.fx = C.fx;                                  // the person's effect cards and their order
  if (C.blur.protect !== O.blur.protect) out.blur.protect = C.blur.protect;  // the layer the lens blur keeps sharp
  if (C.air.rimLayer !== O.air.rimLayer) out.air.rimLayer = C.air.rimLayer;  // the layer the backlight goes round
  out.name = N.name;
  return normalize(out);
}

/** Every change between the base and the look, one entry per thing that can be undone on its own. */
export function changes(base, look) {
  const O = normalize(base), C = normalize(look), out = [];
  for (const p of PARAMS) {
    const path = p[0], o = getPath(O, path), c = getPath(C, path);
    if (o !== c) out.push({ key: path, kind: 'param', path, type: p[1] === 'bool' || p[1] === 'choice' ? p[1] : 'number', from: o, to: c });
  }
  for (const w of WHEELS) if (!same(O.grade.wheels[w], C.grade.wheels[w])) out.push({ key: 'wheel.' + w, kind: 'wheel', which: w, from: O.grade.wheels[w], to: C.grade.wheels[w] });
  for (const [b] of BANDS) if (!same(O.grade.bands[b], C.grade.bands[b])) out.push({ key: 'band.' + b, kind: 'band', which: b, from: O.grade.bands[b], to: C.grade.bands[b] });
  for (const k of CURVES) if (!same(O.grade.curves[k], C.grade.curves[k])) out.push({ key: 'curve.' + k, kind: 'curve', which: k });
  if (O.lut.id !== C.lut.id) out.push({ key: 'lut', kind: 'lut', from: O.lut.id, to: C.lut.id });
  const baseParts = new Map(O.things.map((t) => [t.id, t])), lookParts = new Set(C.things.map((t) => t.id));
  for (const t of C.things) {
    const b = baseParts.get(t.id);
    if (!b) out.push({ key: 'thing.' + t.id, kind: 'thing-added', id: t.id, name: t.name });
    else if (!same(b, t)) out.push({ key: 'thing.' + t.id, kind: 'thing-edited', id: t.id, name: t.name });
  }
  O.things.forEach((t, i) => { if (!lookParts.has(t.id)) out.push({ key: 'thing.' + t.id, kind: 'thing-removed', id: t.id, name: t.name, index: i }); });
  return out;
}

/** The look with one change (by key) set back to what the base has. */
export function revert(base, look, key) {
  const O = normalize(base), L = clone(look);
  const ch = changes(O, L).find((c) => c.key === key);
  if (!ch) return L;
  if (ch.kind === 'param') setPath(L, ch.path, getPath(O, ch.path));
  else if (ch.kind === 'wheel') L.grade.wheels[ch.which] = O.grade.wheels[ch.which];
  else if (ch.kind === 'band') L.grade.bands[ch.which] = O.grade.bands[ch.which];
  else if (ch.kind === 'curve') L.grade.curves[ch.which] = O.grade.curves[ch.which];
  else if (ch.kind === 'lut') L.lut.id = O.lut.id;
  else if (ch.kind === 'thing-added') L.things = L.things.filter((t) => t.id !== ch.id);
  else if (ch.kind === 'thing-edited') L.things = L.things.map((t) => (t.id === ch.id ? O.things.find((b) => b.id === ch.id) : t));
  else if (ch.kind === 'thing-removed' && L.things.length < MAX_THINGS) L.things.splice(Math.min(ch.index, L.things.length), 0, O.things[ch.index]);
  return normalize(L);
}
