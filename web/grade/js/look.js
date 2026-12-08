// look.js: the one description of a "look". Every number the picture depends on lives here, so the engine, the page,
// the look library, the project files and Save video all speak about the same thing. No DOM, no WebGL: it also loads in Node.
//
// The order the picture goes through (the engine follows it):
//   source frame
//   1 camera   exposure and white balance, as if set when the shot was taken
//   2 lens     glow, mist, softness, dark corners, colour fringes, streaks: things glass does to light
//   3 film     the crystal film simulation (negative, print, projection, grain, halation). Off = clean digital.
//   4 grade    what a colourist does on the finished picture: contrast, colour, wheels, colour bands, curves
//   5 things   the same kind of changes, but only inside a marked thing (skin, sky, greens, a mask from the AI)
//   amount     how much of all of the above is mixed over the untouched source (100 = all of it)

export const VERSION = 1;

export const STOCKS = [["50D", "50D"], ["250D", "250D"], ["200T", "200T"], ["500T", "500T"], ["500T_noremjet", "500T no rem-jet"]];
export const FORMATS = { s8: ["Super 8", 5.79], s16: ["Super 16", 12.52], s35: ["Super 35", 24.89], vv: ["VistaVision", 37.72], f65: ["65mm 5-perf", 52.48], imax: ["IMAX 15/70", 70.41] };

// The eight colour bands of the grade, with the hue (degrees in OKLCh) each one is centred on. "orange" is where skin sits.
export const BANDS = [["red", 29], ["orange", 58], ["yellow", 105], ["green", 142], ["aqua", 195], ["blue", 262], ["purple", 300], ["magenta", 335]];
export const WHEELS = ["shadows", "mids", "highs"];
export const CURVES = ["m", "r", "g", "b"];            // master, red, green, blue
export const MAX_THINGS = 4;                           // one matte per colour channel of one texture

// Every plain number / switch / choice of a look: [path, min, max, step, neutral value]. Booleans: [path, "bool", neutral].
// Choices: [path, "choice", neutral, [allowed...]]. The page builds its sliders from this; nothing else defines a range.
export const PARAMS = [
  ["amount", 0, 100, 1, 100],

  ["camera.exposure", -3, 3, 0.05, 0],                 // stops. Real brightness: more light in the shot
  ["camera.temp", -100, 100, 1, 0],                    // + warmer (orange), - cooler (blue)
  ["camera.tint", -100, 100, 1, 0],                    // + magenta, - green

  ["lens.glow", 0, 100, 1, 0],                         // soft light spilling around bright things
  ["lens.glowSize", 0, 100, 1, 50],
  ["lens.mist", 0, 100, 1, 0],                         // a diffusion filter: haze over everything, gentler contrast
  ["lens.soft", 0, 100, 1, 0],                         // takes the hard digital edge off fine detail
  ["lens.vignette", 0, 100, 1, 0],                     // darker corners
  ["lens.vignetteSize", 0, 100, 1, 50],
  ["lens.fringe", 0, 100, 1, 0],                       // colour fringes toward the edges of the frame
  ["lens.streak", 0, 100, 1, 0],                       // horizontal streaks from bright lights (anamorphic lenses)

  ["film.on", "bool", false],
  ["film.stock", "choice", "500T", STOCKS.map(s => s[0])],
  ["film.format", "choice", "s35", Object.keys(FORMATS)],
  ["film.stops", -5, 4, 0.25, 0],                      // how much light the NEGATIVE got (the lab corrects brightness when film.comp is on)
  ["film.comp", "bool", true],                         // lab prints mid-grey back to normal
  ["film.push", -1, 2, 1, 0],
  ["film.bleach", 0, 1, 0.05, 0],
  ["film.pR", -12, 12, 1, 0], ["film.pG", -12, 12, 1, 0], ["film.pB", -12, 12, 1, 0],
  ["film.dens", -12, 12, 1, 0],
  ["film.grain", 0, 3, 0.05, 1],
  ["film.hal", 0, 3, 0.05, 1],
  ["film.hi", 0, 5, 0.25, 3],                          // highlight recovery: how bright clipped lights really were, in stops
  ["film.weave", 0, 1, 0.05, 0],
  ["film.flicker", 0, 1, 0.05, 0],

  ["grade.contrast", -100, 100, 1, 0],
  ["grade.blacks", -100, 100, 1, 0],                   // the darkest point: - deeper, + lifted and milky
  ["grade.shadows", -100, 100, 1, 0],
  ["grade.highlights", -100, 100, 1, 0],
  ["grade.whites", -100, 100, 1, 0],
  ["grade.sat", -100, 100, 1, 0],                      // all colour
  ["grade.vibrance", -100, 100, 1, 0],                 // weak colours more than strong ones, skin protected
  ["grade.mono", 0, 100, 1, 0],                        // black and white amount
  ["grade.monoR", -100, 200, 1, 30], ["grade.monoG", -100, 200, 1, 59], ["grade.monoB", -100, 200, 1, 11],
  ["grade.wheelBalance", -100, 100, 1, 0],             // moves the border between shadows and highlights
  ["grade.twoStrip", 0, 100, 1, 0],                    // two-colour Technicolor: the picture rebuilt from a red and a green record only
  ["grade.noise", 0, 100, 1, 0],                       // video noise of an early digital camera (for looks with no film grain)

  ["lut.amount", 0, 100, 1, 100],                      // how much of the colour table (look.lut.id) is applied
  ["lut.where", "choice", "first", ["first", "last"]], // first = on the untouched source, before the camera stage; last = after the grade

  ["frame.bars", "choice", "none", ["none", "1.19", "1.33", "1.37", "1.66", "1.85", "2.00", "2.39", "2.55"]], // black bars for a narrower or wider picture
];
// A colour table (3D LUT): made by the page from a frame and its edited copy, or opened from a .cube file. The look only
// names it (lut.id); the numbers live in the project (project.luts[id] = {name, size, data}) and are handed to the engine.
// Structured parts and their ranges.
export const WHEEL_RANGE = { h: [0, 360, 1, 0], a: [0, 100, 1, 0], l: [-100, 100, 1, 0] };       // hue of the tint, how much, brighter / darker
export const BAND_RANGE = { h: [-100, 100, 1, 0], s: [-100, 100, 1, 0], l: [-100, 100, 1, 0] };  // shift the colour, its strength, its brightness
export const THING_ADJ = { exposure: [-2, 2, 0.05, 0], contrast: [-100, 100, 1, 0], temp: [-100, 100, 1, 0], tint: [-100, 100, 1, 0], sat: [-100, 100, 1, 0], hue: [-180, 180, 1, 0] };
export const THING_KEY = { h: [0, 360, 1, 0], hw: [1, 180, 1, 30], s0: [0, 1, 0.01, 0], s1: [0, 1, 0.01, 1], l0: [0, 1, 0.01, 0], l1: [0, 1, 0.01, 1], soft: [0, 1, 0.01, 0.3] };
// An optional oval drawn on the picture; the thing is then only what is inside it (a face = skin inside an oval).
// cx, cy, rx, ry are shares of the picture's width / height, rot in degrees, soft = how gently its edge fades.
export const THING_SHAPE = { cx: [0, 1, 0.001, 0.5], cy: [0, 1, 0.001, 0.5], rx: [0.01, 1, 0.001, 0.25], ry: [0.01, 1, 0.001, 0.25], rot: [-180, 180, 1, 0], soft: [0, 1, 0.01, 0.4] };
export const THING_KINDS = ["skin", "sky", "greens", "key", "area", "mask", "depth"];
// Starting points for the things the page can find by colour alone (no AI needed). h / hw in OKLCh degrees.
export const THING_PRESETS = {
  skin: { name: "Skin", key: { h: 55, hw: 24, s0: 0.10, s1: 0.75, l0: 0.20, l1: 0.95, soft: 0.35 } },
  sky: { name: "Sky", key: { h: 248, hw: 34, s0: 0.08, s1: 1, l0: 0.30, l1: 1, soft: 0.35 } },
  greens: { name: "Greens", key: { h: 135, hw: 38, s0: 0.10, s1: 1, l0: 0.05, l1: 0.95, soft: 0.35 } },
  key: { name: "Picked colour", key: { h: 0, hw: 20, s0: 0.10, s1: 1, l0: 0, l1: 1, soft: 0.3 } },
  area: { name: "Area", key: null },                   // only the oval (thing.shape), whatever colour is inside it
  mask: { name: "Marked thing", key: null },           // matte comes from a mask video made by the AI (ai.js)
  depth: { name: "Background", key: null },            // matte comes from a depth video made by the AI (ai.js)
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const snap = (v, r) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, r[0], r[1]) : r[3]; };
const get = (o, path) => path.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
const set = (o, path, v) => { const ks = path.split("."); let a = o; for (let i = 0; i < ks.length - 1; i++) a = a[ks[i]] = a[ks[i]] || {}; a[ks[ks.length - 1]] = v; };
const straight = () => [[0, 0], [1, 1]];

/** A look that changes nothing. */
export function neutral() {
  const L = { v: VERSION, name: "", grade: { wheels: {}, bands: {}, curves: {} }, lut: { id: "" }, things: [] };
  for (const p of PARAMS) set(L, p[0], p[1] === "bool" || p[1] === "choice" ? p[2] : p[4]);
  for (const w of WHEELS) L.grade.wheels[w] = { h: 0, a: 0, l: 0 };
  for (const [b] of BANDS) L.grade.bands[b] = { h: 0, s: 0, l: 0 };
  for (const c of CURVES) L.grade.curves[c] = straight();
  return L;
}

/** A thing (a marked part of the picture) with nothing changed inside it yet. */
export function newThing(kind, id) {
  const p = THING_PRESETS[kind] || THING_PRESETS.key, adj = {};
  for (const k in THING_ADJ) adj[k] = THING_ADJ[k][3];
  return { id: id || kind + "-" + Math.abs(hash(kind + JSON.stringify(p) + (id || ""))).toString(36), kind: THING_KINDS.includes(kind) ? kind : "key",
    name: p.name, on: true, invert: false, feather: 0.5, key: p.key ? Object.assign({}, p.key) : null, shape: kind === "area" ? newShape() : null, mask: null, adj };
}
export function newShape() { const s = {}; for (const k in THING_SHAPE) s[k] = THING_SHAPE[k][3]; return s; }
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }

function cleanCurve(pts) {
  if (!Array.isArray(pts)) return straight();
  const out = pts.filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]))
    .map(p => [clamp(+p[0], 0, 1), clamp(+p[1], 0, 1)]).sort((a, b) => a[0] - b[0]).filter((p, i, a) => i === 0 || p[0] - a[i - 1][0] > 1e-4).slice(0, 12);
  return out.length >= 2 ? out : straight();
}

/** Any object (an old file, a partial look from the library, user input) -> a complete, in-range look. Never throws. */
export function normalize(input) {
  const src = input && typeof input === "object" ? input : {}, L = neutral();
  if (typeof src.name === "string") L.name = src.name.slice(0, 120);
  for (const p of PARAMS) {
    const v = get(src, p[0]); if (v === undefined || v === null) continue;
    if (p[1] === "bool") set(L, p[0], !!v);
    else if (p[1] === "choice") { if (p[3].includes(v)) set(L, p[0], v); }
    else set(L, p[0], snap(v, p.slice(1)));
  }
  if (src.lut && typeof src.lut.id === "string") L.lut.id = src.lut.id.slice(0, 80);
  const g = src.grade || {};
  for (const w of WHEELS) { const s = g.wheels && g.wheels[w]; if (s) for (const k in WHEEL_RANGE) if (s[k] !== undefined) L.grade.wheels[w][k] = snap(s[k], WHEEL_RANGE[k]); }
  for (const [b] of BANDS) { const s = g.bands && g.bands[b]; if (s) for (const k in BAND_RANGE) if (s[k] !== undefined) L.grade.bands[b][k] = snap(s[k], BAND_RANGE[k]); }
  for (const c of CURVES) if (g.curves && g.curves[c]) L.grade.curves[c] = cleanCurve(g.curves[c]);
  if (Array.isArray(src.things)) L.things = src.things.slice(0, MAX_THINGS).map((t, i) => {
    const kind = THING_KINDS.includes(t && t.kind) ? t.kind : "key", T = newThing(kind, (t && t.id) || kind + "-" + i);
    if (t && typeof t.name === "string") T.name = t.name.slice(0, 60);
    T.on = !(t && t.on === false); T.invert = !!(t && t.invert); T.feather = snap(t && t.feather, [0, 1, 0.01, 0.5]);
    if (T.key && t && t.key) for (const k in THING_KEY) if (t.key[k] !== undefined) T.key[k] = snap(t.key[k], THING_KEY[k]);
    if (t && t.shape && typeof t.shape === "object") { T.shape = newShape(); for (const k in THING_SHAPE) if (t.shape[k] !== undefined) T.shape[k] = snap(t.shape[k], THING_SHAPE[k]); }
    else if (t && t.shape === null && kind !== "area") T.shape = null;
    if (t && t.mask && typeof t.mask === "object") T.mask = { type: String(t.mask.type || "video"), ref: String(t.mask.ref || "") };
    if (t && t.adj) for (const k in THING_ADJ) if (t.adj[k] !== undefined) T.adj[k] = snap(t.adj[k], THING_ADJ[k]);
    return T;
  });
  return L;
}

export const clone = L => normalize(JSON.parse(JSON.stringify(L)));
/** A partial look (as the library stores them: only what differs) laid over a neutral one. */
export const fromPartial = partial => normalize(partial);
/** Only what differs from neutral: small files, readable diffs, and the list the page shows as "what this look changed". */
export function diff(L) {
  const N = neutral(), X = normalize(L), out = {};
  for (const p of PARAMS) { const a = get(X, p[0]); if (a !== get(N, p[0])) set(out, p[0], a); }
  for (const w of WHEELS) if (X.grade.wheels[w].a !== 0 || X.grade.wheels[w].l !== 0) set(out, "grade.wheels." + w, X.grade.wheels[w]);
  for (const [b] of BANDS) { const s = X.grade.bands[b]; if (s.h || s.s || s.l) set(out, "grade.bands." + b, s); }
  for (const c of CURVES) if (JSON.stringify(X.grade.curves[c]) !== JSON.stringify(straight())) set(out, "grade.curves." + c, X.grade.curves[c]);
  if (X.things.length) out.things = X.things;
  if (X.lut.id) set(out, "lut.id", X.lut.id);
  if (X.name) out.name = X.name;
  return out;
}
/** True when a whole stage does nothing, so the engine can skip its passes. stage: lut | camera | lens | film | grade | things */
export function idle(L, stage) {
  if (stage === "film") return !L.film.on;
  if (stage === "lut") return !L.lut.id || L.lut.amount === 0;
  if (stage === "things") return !L.things.some(t => t.on && Object.keys(THING_ADJ).some(k => t.adj[k] !== 0));
  const N = neutral();
  if (stage === "lens") return ["glow", "mist", "soft", "vignette", "fringe", "streak"].every(k => L.lens[k] === 0);
  if (stage === "camera") return JSON.stringify(L.camera) === JSON.stringify(N.camera);
  if (stage === "grade") return JSON.stringify(L.grade) === JSON.stringify(N.grade);
  return false;
}
export { get as getPath, set as setPath };

/** Curve points -> n samples of a smooth curve that never overshoots (monotone cubic). Used by the engine and by the curve editor. */
export function bakeCurve(points, n = 256) {
  const P = cleanCurve(points), k = P.length, xs = P.map(p => p[0]), ys = P.map(p => p[1]), d = [], m = new Array(k).fill(0), out = new Float32Array(n);
  for (let i = 0; i < k - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]));
  m[0] = d[0]; m[k - 1] = d[k - 2];
  for (let i = 1; i < k - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < k - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  for (let j = 0, i = 0; j < n; j++) {
    const x = j / (n - 1);
    if (x <= xs[0]) { out[j] = ys[0]; continue; }
    if (x >= xs[k - 1]) { out[j] = ys[k - 1]; continue; }
    while (i < k - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
    out[j] = clamp((2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1], 0, 1);
  }
  return out;
}

// ---------- a project: one clip, cut into shots, one look for all of it or a look per shot
/** shots: [{start, end}] in frames, end exclusive, covering the clip in order. */
export function newProject(clip, shots) {
  const frames = Math.max(1, (clip && clip.frames) | 0);
  const list = (Array.isArray(shots) && shots.length ? shots : [{ start: 0, end: frames }]).map((s, i) => ({ id: "s" + (i + 1), start: s.start | 0, end: s.end | 0, look: null }));
  return { v: VERSION, kind: "crisalida-grade-project", clip: Object.assign({ name: "", frames, fps: 24, width: 0, height: 0, seconds: 0 }, clip || {}), look: neutral(), shots: list, luts: {} };
}
export function normalizeProject(input) {
  const src = input && typeof input === "object" ? input : {}, P = newProject(src.clip, src.shots);
  P.look = normalize(src.look);
  if (src.luts && typeof src.luts === "object") for (const id of Object.keys(src.luts).slice(0, 16)) { const t = src.luts[id];
    if (t && Number.isInteger(t.size) && t.size >= 2 && t.size <= 65 && typeof t.data === "string") P.luts[id.slice(0, 80)] = { name: String(t.name || "").slice(0, 120), size: t.size, data: t.data }; }
  if (Array.isArray(src.shots)) P.shots.forEach((s, i) => { const o = src.shots[i]; if (o && o.look) s.look = normalize(o.look); if (o && typeof o.name === "string") s.name = o.name.slice(0, 60); });
  return P;
}
/** The shot a frame belongs to (index), and the look that frame gets: the shot's own look, or the project's. */
export function shotAt(P, frame) { const i = P.shots.findIndex(s => frame >= s.start && frame < s.end); return i < 0 ? (frame < 0 ? 0 : P.shots.length - 1) : i; }
export function lookAt(P, frame) { const s = P.shots[shotAt(P, frame)]; return (s && s.look) || P.look; }
