// match.js: make this clip look like that picture, by numbers the user can then change.
//
//   analyse(rgba, width, height)                 -> statistics of an sRGB picture (RGBA bytes, first row = top)
//   matchLook(sourceStats, referenceStats, base) -> a new look (normalize()d): base with only these fields set:
//        camera.exposure, camera.temp, camera.tint, grade.contrast, grade.blacks, grade.whites, grade.sat, grade.wheels.*
//   describeMatch(before, after)                 -> [plain sentences] about what changed ("Warmer.", "Blue tint in the shadows.")
//
// How: both pictures are measured in OKLab (a perceptual space: L lightness, a/b colour), by tonal range. Tone = nine
// points of the lightness spread (1% .. 99%). Colour = the average colour cast (a, b) and strength (chroma) of the darkest,
// middle and brightest third of each picture's own pixels (ranked, so a dark picture's shadows are compared with the
// clip's shadows, not with its middle). analyse() also keeps a small even sample of the pixels. matchLook() runs that
// sample through a copy of the engine's camera and grade formulas (engine.js, header) and moves the allowed numbers by
// damped least squares until the sample's statistics agree with the reference's. A gentle pull toward the starting look
// keeps numbers small when they do not help, and a single cast goes to warmth / tint before the three colour wheels.
// Not modelled (they stay as they are in base): lens, film, colour bands, curves, black and white, things, colour table.
// With film on the answer is still a good start, but less exact (the film moves tone and colour on its own).
import { normalize, clone, WHEELS } from "./look.js";

const PCT = [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99];
const SAMPLE = 2400;          // pixels kept for the fit
const Y709 = [0.2126, 0.7152, 0.0722];

// ------------------------------------------------------------------ colour maths (the engine's, on the CPU)
const lin = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const enc = c => { c = Math.min(1, Math.max(0, c)); return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; };
const LIN8 = new Float32Array(256); for (let i = 0; i < 256; i++) LIN8[i] = lin(i / 255);
export function toLab(r, g, b, out) {
  let l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b, m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b, s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  l = Math.cbrt(l); m = Math.cbrt(m); s = Math.cbrt(s);
  out[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s; out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s; out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return out;
}
export function fromLab(L, a, b, out) {
  let l = L + 0.3963377774 * a + 0.2158037573 * b, m = L - 0.1055613458 * a - 0.0638541728 * b, s = L - 0.0894841775 * a - 1.2914855480 * b;
  l = l * l * l; m = m * m * m; s = s * s * s;
  out[0] = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s; out[1] = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s; out[2] = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  return out;
}
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const conF = (l, k) => { const p = 0.565; if (l <= 0 || l >= 1) return l; return l < p ? p * Math.pow(l / p, k) : 1 - (1 - p) * Math.pow((1 - l) / (1 - p), k); };
function wbGain(t, g) { const w = [Math.pow(2, 0.32 * t + 0.10 * g), Math.pow(2, -0.18 * g), Math.pow(2, -0.42 * t + 0.10 * g)]; const y = w[0] * Y709[0] + w[1] * Y709[1] + w[2] * Y709[2]; return w.map(v => v / y); }
function gamut(x, L) {
  if (Math.min(x[0], x[1], x[2]) >= 0) return x;
  const y = L * L * L; let t = 1;
  for (let i = 0; i < 3; i++) if (x[i] < 0) t = Math.min(t, y / Math.max(y - x[i], 1e-6));
  for (let i = 0; i < 3; i++) x[i] = y + (x[i] - y) * t;
  return x;
}

// ------------------------------------------------------------------ statistics
/** Lab triplets (Float32Array n*3) -> the numbers that are matched. */
function statsOfLab(lab, n) {
  const Ls = new Float32Array(n); for (let i = 0; i < n; i++) Ls[i] = lab[i * 3];
  const order = Array.from({ length: n }, (_, i) => i).sort((p, q) => Ls[p] - Ls[q]);
  const pct = PCT.map(p => { const x = p * (n - 1), i = Math.floor(x), f = x - i; return Ls[order[i]] * (1 - f) + Ls[order[Math.min(n - 1, i + 1)]] * f; });
  const groups = parts => Array.from({ length: parts }, (_, k) => {
    const a0 = Math.floor(k * n / parts), a1 = Math.floor((k + 1) * n / parts); let A = 0, B = 0, C = 0, L = 0;
    for (let j = a0; j < a1; j++) { const i = order[j], a = lab[i * 3 + 1], b = lab[i * 3 + 2]; A += a; B += b; C += Math.hypot(a, b); L += Ls[i]; }
    const m = Math.max(1, a1 - a0); return { a: A / m, b: B / m, C: C / m, L: L / m };
  });
  const thirds = groups(3), fifths = groups(5);
  let mean = 0, A = 0, B = 0, C = 0; const Cs = new Float32Array(n);
  for (let i = 0; i < n; i++) { mean += Ls[i]; A += lab[i * 3 + 1]; B += lab[i * 3 + 2]; Cs[i] = Math.hypot(lab[i * 3 + 1], lab[i * 3 + 2]); C += Cs[i]; }
  mean /= n; let v = 0; for (let i = 0; i < n; i++) v += (Ls[i] - mean) ** 2;
  Cs.sort();
  const cpct = [0.25, 0.5, 0.75, 0.95].map(p => Cs[Math.round(p * (n - 1))]);   // how strong the colours are: weak, typical, strong
  return { pct, thirds, fifths, cpct, mean, sd: Math.sqrt(v / n), a: A / n, b: B / n, C: C / n };
}

/** Statistics of an sRGB picture: tone (lightness spread) and colour per tonal range, plus a small pixel sample for the fit. */
export function analyse(rgba, width, height) {
  const total = width * height;
  if (!rgba || !total || rgba.length < total * 4) throw new Error("There is no picture to look at.");
  // an even grid of about SAMPLE pixels, each the average of a small block (so noise and grain do not count)
  const step = Math.max(1, Math.sqrt(total / SAMPLE)), cols = Math.max(1, Math.floor(width / step)), rows = Math.max(1, Math.floor(height / step));
  const n = cols * rows, px = new Float32Array(n * 3), lab = new Float32Array(n * 3), t = [0, 0, 0];
  const bw = Math.max(1, Math.floor(width / cols)), bh = Math.max(1, Math.floor(height / rows)), sub = Math.max(1, Math.floor(Math.min(bw, bh) / 3));
  let k = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++, k++) {
    const x0 = Math.floor(c * width / cols), y0 = Math.floor(r * height / rows); let R = 0, G = 0, B = 0, m = 0;
    for (let y = y0; y < y0 + bh && y < height; y += sub) for (let x = x0; x < x0 + bw && x < width; x += sub) {
      const p = (y * width + x) * 4; R += LIN8[rgba[p]]; G += LIN8[rgba[p + 1]]; B += LIN8[rgba[p + 2]]; m++;
    }
    R /= m; G /= m; B /= m;
    px[k * 3] = R; px[k * 3 + 1] = G; px[k * 3 + 2] = B;      // linear light
    toLab(R, G, B, t); lab[k * 3] = t[0]; lab[k * 3 + 1] = t[1]; lab[k * 3 + 2] = t[2];
  }
  return Object.assign({ v: 1, width, height, n, px }, statsOfLab(lab, n));
}

// ------------------------------------------------------------------ the engine's camera + grade on the sample
const P_KEYS = ["exposure", "temp", "tint", "contrast", "blacks", "whites", "sat", "sx", "sy", "mx", "my", "hx", "hy"];
const P_SCALE = [1, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
const P_MIN = [-3, -100, -100, -100, -100, -100, -100, -100, -100, -100, -100, -100, -100];
const P_MAX = [3, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100];
// pull toward the start (in scaled units): wheels a little more than the global numbers, so one cast becomes warmth / tint.
// Warmth and tint are pulled very lightly (0.003): at 0.01 the pull won over the data on dark, low-colour pictures and the
// warmth came back short (pigeon frame: engine-made truth temp +96 came back +80; a warm, dark, flat copy +59). At 0.003:
// +94 and +80, with self-match still exact and the wheels still small (round 2 test, R2-MATCH/warm.mjs).
const P_PULL = [0.02, 0.003, 0.003, 0.02, 0.03, 0.03, 0.02, 0.08, 0.08, 0.08, 0.08, 0.08, 0.08];

function paramsOf(L) {
  const w = L.grade.wheels, cart = x => [x.a * Math.cos(x.h * Math.PI / 180), x.a * Math.sin(x.h * Math.PI / 180)];
  return [L.camera.exposure, L.camera.temp, L.camera.tint, L.grade.contrast, L.grade.blacks, L.grade.whites, L.grade.sat, ...cart(w.shadows), ...cart(w.mids), ...cart(w.highs)];
}
function writeParams(L, p) {
  const r = (v, s) => Math.round(v / s) * s;
  L.camera.exposure = Math.round(r(p[0], 0.05) * 100) / 100; L.camera.temp = r(p[1], 1); L.camera.tint = r(p[2], 1);
  L.grade.contrast = r(p[3], 1); L.grade.blacks = r(p[4], 1); L.grade.whites = r(p[5], 1); L.grade.sat = r(p[6], 1);
  WHEELS.forEach((w, i) => {
    const x = p[7 + i * 2], y = p[8 + i * 2], a = Math.min(100, Math.round(Math.hypot(x, y)));
    L.grade.wheels[w].a = a;
    if (a > 0) L.grade.wheels[w].h = Math.round(((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360) % 360;
  });
  return L;
}

/** The sample through camera + grade with parameters p (other grade numbers from the base look). -> Lab triplets. */
function simulate(px, n, p, L) {
  const out = new Float32Array(n * 3), t = [0, 0, 0], x = [0, 0, 0];
  const gain = Math.pow(2, p[0]), wb = wbGain(p[1] / 100, p[2] / 100);
  const lensHead = 1 + 0.6 * L.lens.glow / 100 + 0.3 * L.lens.mist / 100 + 0.5 * L.lens.streak / 100;
  const kSh = L.film.on ? 0 : Math.min(1, Math.max(0, Math.log2(Math.pow(2, Math.max(0, p[0])) * lensHead)));
  const G = L.grade, K = Math.pow(2, p[3] / 100), bl = p[4] / 100, wh = p[5] / 100, sh = G.shadows / 100, hi = G.highlights / 100, sat = p[6] / 100, vib = G.vibrance / 100;
  const q = 0.565 + 0.2 * G.wheelBalance / 100;
  const W = [[p[7], p[8], G.wheels.shadows.l], [p[9], p[10], G.wheels.mids.l], [p[11], p[12], G.wheels.highs.l]];
  for (let i = 0; i < n; i++) {
    let r = px[i * 3] * gain * wb[0], g = px[i * 3 + 1] * gain * wb[1], b = px[i * 3 + 2] * gain * wb[2];
    if (kSh > 0) { const m = Math.max(r, g, b); if (m > 0.8) { const s = (m - 0.8) / 0.2, m2 = 0.8 + 0.2 * s / (1 + kSh * s), f = m2 / m; r *= f; g *= f; b *= f; } }
    toLab(Math.max(r, 0), Math.max(g, 0), Math.max(b, 0), t);
    const L0 = t[0]; let Lv = L0;
    if (K !== 1) Lv = conF(Lv, K);
    if (bl) Lv += bl * (bl > 0 ? 0.20 : 0.15) * Math.pow(Math.min(1, Math.max(0, 1 - Lv)), 3);
    if (wh) { const c = Math.min(1, Math.max(0, Lv)); Lv += wh * 0.15 * c * c * c; }
    if (sh) { const c = Math.min(1, Math.max(0, Lv)); Lv += sh * 0.14 * 6.75 * c * (1 - c) * (1 - c); }
    if (hi) { const c = Math.min(1, Math.max(0, Lv)); Lv += hi * 0.14 * 6.75 * c * c * (1 - c); }
    Lv = Math.max(Lv, 0);
    const f = L0 > 1e-5 ? Math.min(Lv / L0, 1) : 0; let A = t[1] * f, B = t[2] * f;
    const ws = 1 - smooth(0, q, Lv), whh = smooth(q, 1, Lv), wm = Math.max(0, 1 - ws - whh), wss = ws * smooth(0, 0.15, Lv);
    A += 0.0007 * (W[0][0] * wss + W[1][0] * wm + W[2][0] * whh); B += 0.0007 * (W[0][1] * wss + W[1][1] * wm + W[2][1] * whh);
    Lv += 0.0012 * (W[0][2] * ws + W[1][2] * wm + W[2][2] * whh);
    let C = Math.hypot(A, B); const hh = Math.atan2(B, A);
    C *= 1 + sat;
    if (vib) { let hd = Math.abs(((hh * 180 / Math.PI - 58) % 360 + 540) % 360 - 180); C *= Math.max(0, 1 + vib * (1 - Math.min(1, Math.max(0, C / 0.2))) * (1 - 0.7 * Math.exp(-((hd / 22) ** 2)))); }
    Lv = Math.max(Lv, 0);
    fromLab(Lv, C * Math.cos(hh), C * Math.sin(hh), x); gamut(x, Lv);
    toLab(Math.min(1, Math.max(0, x[0])), Math.min(1, Math.max(0, x[1])), Math.min(1, Math.max(0, x[2])), t);
    out[i * 3] = t[0]; out[i * 3 + 1] = t[1]; out[i * 3 + 2] = t[2];
  }
  return out;
}
// what is compared, with weights that put lightness (0..1) and colour (a, b ~ +-0.1) on a similar footing
function features(S) {
  const f = S.pct.slice();
  for (const t of S.fifths) f.push(t.a * 4, t.b * 4, t.C * 2);
  for (const c of S.cpct) f.push(c * 2);
  return f;
}

/** A new look: base with camera / grade numbers set so the clip's statistics move to the reference's. */
export function matchLook(sourceStats, referenceStats, base) {
  const L = normalize(base);
  if (!sourceStats || !sourceStats.px || !referenceStats || !referenceStats.pct) return L;
  const px = sourceStats.px, n = sourceStats.n, target = features(referenceStats);
  const p0 = paramsOf(L), np = p0.length;
  const resid = p => { const f = features(statsOfLab(simulate(px, n, p, L), n)); return f.map((v, i) => target[i] - v); };
  const cost = (r, p) => { let s = 0; for (const v of r) s += v * v; for (let j = 0; j < np; j++) s += P_PULL[j] ** 2 * ((p[j] - p0[j]) / P_SCALE[j]) ** 2; return s; };
  const clampP = p => p.map((v, j) => Math.min(P_MAX[j], Math.max(P_MIN[j], v)));
  let p = p0.slice(), r = resid(p), c = cost(r, p), mu = 1e-3;
  for (let it = 0; it < 40; it++) {
    // Jacobian by central differences on the scaled parameters
    const J = [];
    for (let j = 0; j < np; j++) {
      const h = (j === 0 ? 0.05 : 2), a = p.slice(), b = p.slice(); a[j] += h; b[j] -= h;
      const ra = resid(clampP(a)), rb = resid(clampP(b)), span = (clampP(a)[j] - clampP(b)[j]) / P_SCALE[j] || 1e-9;
      J.push(ra.map((v, i) => -(v - rb[i]) / span));          // d(sim feature)/d(scaled param)
    }
    // (JtJ + mu diag + pull) d = Jt r - pull (p - p0)
    const A = Array.from({ length: np }, () => new Float64Array(np)), g = new Float64Array(np);
    for (let a = 0; a < np; a++) {
      for (let b = 0; b < np; b++) { let s = 0; for (let i = 0; i < r.length; i++) s += J[a][i] * J[b][i]; A[a][b] = s; }
      let s = 0; for (let i = 0; i < r.length; i++) s += J[a][i] * r[i]; g[a] = s - P_PULL[a] ** 2 * (p[a] - p0[a]) / P_SCALE[a];
      A[a][a] += P_PULL[a] ** 2;
    }
    let improved = false;
    for (let tries = 0; tries < 6 && !improved; tries++) {
      const M = A.map((row, i) => { const x = Float64Array.from(row); x[i] += mu * (row[i] + 1e-6); return x; });
      const d = solve(M, Float64Array.from(g));
      if (!d) { mu *= 10; continue; }
      const q = clampP(p.map((v, j) => v + d[j] * P_SCALE[j])), rq = resid(q), cq = cost(rq, q);
      if (cq < c) { const gain = c - cq; p = q; r = rq; c = cq; mu = Math.max(1e-6, mu / 3); improved = true; if (gain < 1e-7) it = 99; }
      else mu *= 5;
    }
    if (!improved) break;
  }
  return writeParams(L, p);
}
function solve(M, b) {   // Gaussian elimination with partial pivoting
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let piv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]]; [b[c], b[piv]] = [b[piv], b[c]];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; if (!f) continue; for (let k = c; k < n; k++) M[r][k] -= f * M[c][k]; b[r] -= f * b[c]; }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
  return x.every(Number.isFinite) ? x : null;
}

// ------------------------------------------------------------------ plain words
const HUES = [[29, "red"], [58, "orange"], [105, "yellow"], [142, "green"], [195, "teal"], [262, "blue"], [300, "purple"], [335, "pink"]];
export function hueName(h) { let best = HUES[0], d = 999; for (const x of HUES) { const e = Math.abs(((h - x[0]) % 360 + 540) % 360 - 180); if (e < d) { d = e; best = x; } } return best[1]; }

/** Plain sentences about what the match changed between two looks. */
export function describeMatch(before, after) {
  const A = normalize(before), B = normalize(after), out = [];
  const d = (x, y) => y - x;
  const ex = d(A.camera.exposure, B.camera.exposure);
  if (Math.abs(ex) >= 0.15) out.push(ex > 0 ? (ex >= 0.6 ? "Much brighter." : "Brighter.") : (ex <= -0.6 ? "Much darker." : "Darker."));
  const te = d(A.camera.temp, B.camera.temp);
  if (Math.abs(te) >= 6) out.push(te > 0 ? (te >= 30 ? "Much warmer, more orange." : "Warmer.") : (te <= -30 ? "Much cooler, bluer." : "Cooler."));
  const ti = d(A.camera.tint, B.camera.tint);
  if (Math.abs(ti) >= 6) out.push(ti > 0 ? "A touch more magenta." : "A touch greener.");
  const co = d(A.grade.contrast, B.grade.contrast);
  if (Math.abs(co) >= 6) out.push(co > 0 ? "More contrast: darks darker, brights brighter." : "Softer contrast: a flatter, gentler picture.");
  const bl = d(A.grade.blacks, B.grade.blacks);
  if (Math.abs(bl) >= 6) out.push(bl > 0 ? "Lifted blacks: the darkest parts turn milky grey." : "Deeper blacks.");
  const wh = d(A.grade.whites, B.grade.whites);
  if (Math.abs(wh) >= 6) out.push(wh > 0 ? "Brighter whites." : "Duller, softer whites.");
  const sa = d(A.grade.sat, B.grade.sat);
  if (Math.abs(sa) >= 6) out.push(sa > 0 ? (sa >= 35 ? "Much richer colour." : "Richer colour.") : (sa <= -35 ? "Much less colour, close to faded." : "Less colour."));
  const where = { shadows: "the shadows", mids: "the middle tones", highs: "the bright parts" };
  for (const w of WHEELS) {
    const a0 = A.grade.wheels[w], a1 = B.grade.wheels[w];
    const x0 = a0.a * Math.cos(a0.h * Math.PI / 180), y0 = a0.a * Math.sin(a0.h * Math.PI / 180), x1 = a1.a * Math.cos(a1.h * Math.PI / 180), y1 = a1.a * Math.sin(a1.h * Math.PI / 180);
    const dx = x1 - x0, dy = y1 - y0, m = Math.hypot(dx, dy);
    if (m >= 8) { const name = hueName((Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360); out.push((m >= 30 ? "A strong " : "A slight ") + name + " tint in " + where[w] + "."); }
  }
  if (!out.length) out.push("The two pictures were already close, so very little changed.");
  return out;
}
export { clone };
/** For tests: the statistics the sample of `stats` would have after `look` (camera + grade model above). */
export function _simStats(stats, look) { const L = normalize(look); return Object.assign({ n: stats.n }, statsOfLab(simulate(stats.px, stats.n, paramsOf(L), L), stats.n)); }
