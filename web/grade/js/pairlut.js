// pairlut.js: a frame and its EDITED copy (same picture, new colours) -> one colour table (3D LUT) that carries the edit
// to every frame of the clip. Also reads and writes .cube files and packs tables for the project file.
//
//   fitPairLut(beforeRGBA, afterRGBA, width, height, { size = 25 })
//     -> { table: {size, data: Float32Array(size^3*3)}, fit: 0..1, changedShape: 0..1, note, shift: {dx, dy, scale, scaleX, scaleY},
//          leftover (mean colour difference the table cannot give, OKLab x 100), leftoverArea (share of the picture off by
//          more than 10), editSize (mean size of the edit, same units), explained (0..1 of the edit the table gives),
//          follows (true = the table carries this edit to the clip), quality ("good" | "fair" | "poor") }
//   applyTable(table, rgba[, out])  -> RGBA through the table (trilinear, as the engine samples it). For tests and previews.
//   parseCube(text) -> {size, data, title}   (throws an Error with a plain .message)
//   toCube(table, title) -> text
//   tableToBase64(table), tableFromBase64(size, b64)   16-bit, red fastest (the same bytes state.js wrote before)
//
// How the fit works (all on small copies, so it is fast and a few pixels of shift do not matter):
//  1 both pictures are shrunk to 256 px wide by area average.
//  2 the edited copy is lined up with the frame: shift (+-6% of the width) and size (+-5%) are searched by comparing
//    where the edges are (edge strength, normalised correlation), so a colour change cannot fool it. The edited copy is
//    then resampled onto the frame.
//  3 both are blurred a little; every pixel gives a colour pair (frame colour -> edited colour). Pixels on strong edges
//    count less (that is where a leftover shift would give wrong pairs).
//  4 the table is the change (edited - frame) at each of size^3 points, found by least squares: the pairs, read through
//    the table exactly as the engine reads it (trilinear), must come out right; neighbouring points must change alike
//    (smooth, so no banding); and points far from any colour the frame shows drift slowly back to "no change". So a colour
//    the frame never had gets the change of the nearest colour it had, fading out with distance.
//  5 pairs that one table cannot explain (an object added, moved, repainted) are found by their large error and the fit is
//    redone without them (three rounds of reweighting). Their share of the picture is changedShape.
//  6 every output channel is made to never go down as its own input goes up (no flipped tones), and kept in 0..1.

const WORK_W = 256;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lin = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
/** sRGB code values 0..1 -> OKLab (L 0..1). */
function okLab(r, g, b, out) {
  r = lin(clamp(r, 0, 1)); g = lin(clamp(g, 0, 1)); b = lin(clamp(b, 0, 1));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s; out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s; out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return out;
}

// ------------------------------------------------------------------ small pictures
function shrink(rgba, w, h, W) {      // area average to W wide -> Float32Array W*H*3 (code values 0..1)
  W = Math.max(8, Math.min(W, w)); const H = Math.max(4, Math.round(h * W / w)), out = new Float32Array(W * H * 3), cnt = new Float32Array(W * H);
  const sx = W / w, sy = H / h;
  for (let y = 0; y < h; y++) {
    const Y = Math.min(H - 1, Math.floor(y * sy));
    for (let x = 0; x < w; x++) {
      const X = Math.min(W - 1, Math.floor(x * sx)), p = (y * w + x) * 4, q = Y * W + X;
      out[q * 3] += rgba[p]; out[q * 3 + 1] += rgba[p + 1]; out[q * 3 + 2] += rgba[p + 2]; cnt[q]++;
    }
  }
  for (let q = 0; q < W * H; q++) { const c = cnt[q] ? 1 / (255 * cnt[q]) : 0; out[q * 3] *= c; out[q * 3 + 1] *= c; out[q * 3 + 2] *= c; }
  return { d: out, w: W, h: H, ch: 3 };
}
function blur(img, sigma) {        // separable gaussian, any number of channels, edges clamped
  if (sigma <= 0) return img;
  const { w, h, ch } = img, r = Math.ceil(sigma * 2.5), k = []; let s = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-i * i / (2 * sigma * sigma)); k.push(v); s += v; }
  for (let i = 0; i < k.length; i++) k[i] /= s;
  const tmp = new Float32Array(img.d.length), out = new Float32Array(img.d.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) {
    let a = 0; for (let i = -r; i <= r; i++) a += k[i + r] * img.d[(y * w + clamp(x + i, 0, w - 1)) * ch + c]; tmp[(y * w + x) * ch + c] = a;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < ch; c++) {
    let a = 0; for (let i = -r; i <= r; i++) a += k[i + r] * tmp[(clamp(y + i, 0, h - 1) * w + x) * ch + c]; out[(y * w + x) * ch + c] = a;
  }
  return { d: out, w, h, ch };
}
function luma(img) { const n = img.w * img.h, d = new Float32Array(n); for (let i = 0; i < n; i++) d[i] = 0.2126 * img.d[i * 3] + 0.7152 * img.d[i * 3 + 1] + 0.0722 * img.d[i * 3 + 2]; return { d, w: img.w, h: img.h, ch: 1 }; }
// brightness replaced by its rank in the picture (0..1): any tone curve that keeps dark below bright (exposure, contrast,
// an S-curve) gives the same result, so edges can be compared between a frame and a regraded copy.
function equalize(L, mask) {
  const B = 2048, hist = new Float64Array(B + 1), n = L.d.length, out = new Float32Array(n); let tot = 0;
  for (let i = 0; i < n; i++) if (!mask || mask[i]) { hist[Math.min(B, Math.max(0, Math.round(L.d[i] * B)))]++; tot++; }
  let acc = 0; for (let b = 0; b <= B; b++) { const c = hist[b]; hist[b] = (acc + c / 2) / Math.max(1, tot); acc += c; }
  for (let i = 0; i < n; i++) out[i] = !mask || mask[i] ? hist[Math.min(B, Math.max(0, Math.round(L.d[i] * B)))] : 0;
  return { d: out, w: L.w, h: L.h, ch: 1 };
}
function gradMag(L) {             // edge strength of a one-channel picture
  const { w, h } = L, d = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = L.d[y * w + Math.min(w - 1, x + 1)] - L.d[y * w + Math.max(0, x - 1)], gy = L.d[Math.min(h - 1, y + 1) * w + x] - L.d[Math.max(0, y - 1) * w + x];
    d[y * w + x] = Math.sqrt(gx * gx + gy * gy) * 0.5;
  }
  return { d, w, h, ch: 1 };
}
function sample(img, x, y, c) {    // bilinear, -1 outside
  const { w, h, ch } = img;
  if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return -1;
  const x0 = Math.min(w - 2, Math.floor(x)), y0 = Math.min(h - 2, Math.floor(y)), fx = x - x0, fy = y - y0, p = (y0 * w + x0) * ch + c;
  return (img.d[p] * (1 - fx) + img.d[p + ch] * fx) * (1 - fy) + (img.d[p + w * ch] * (1 - fx) + img.d[p + w * ch + ch] * fx) * fy;
}
// after-picture point that lands on frame pixel (x, y): scaled about the centre, then shifted
const mapX = (x, cx, s, dx) => (x - cx) * s + cx + dx;

/** Line the edited copy up with the frame: the shift and size where their edges agree best. */
function align(gA, gB) {
  const { w, h } = gA, cx = (w - 1) / 2, cy = (h - 1) / 2, step = 2;
  // the frame's edge map, centred, on a sparse grid (enough to compare, much faster)
  const pts = []; let mA = 0;
  for (let y = 4; y < h - 4; y += step) for (let x = 4; x < w - 4; x += step) { pts.push(x, y); mA += gA.d[y * w + x]; }
  const n = pts.length / 2; mA /= n; let vA = 0; const a = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = gA.d[pts[i * 2 + 1] * w + pts[i * 2]] - mA; vA += a[i] * a[i]; }
  const score = (dx, dy, s, sy = s) => {
    let sb = 0, sbb = 0, sab = 0, m = 0;
    for (let i = 0; i < n; i++) {
      const v = sample(gB, mapX(pts[i * 2], cx, s, dx), mapX(pts[i * 2 + 1], cy, sy, dy), 0); if (v < 0) continue;
      sb += v; sbb += v * v; sab += a[i] * v; m++;
    }
    if (m < n * 0.6) return -1;
    const vb = sbb - sb * sb / m; return vb > 1e-12 && vA > 1e-12 ? sab / Math.sqrt(vA * vb) : 0;
  };
  let best = { dx: 0, dy: 0, s: 1, sy: 1, z: score(0, 0, 1) };
  const R = Math.max(3, Math.round(w * 0.06));
  for (const s of [0.95, 0.965, 0.98, 0.99, 1, 1.01, 1.02, 1.035, 1.05])
    for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) { const z = score(dx, dy, s); if (z > best.z + 1e-6) best = { dx, dy, s, sy: s, z }; }
  for (const [st, ss] of [[1, 0.005], [0.5, 0.0025], [0.25, 0.001]]) {
    let moved = true;
    for (let k = 0; k < 6 && moved; k++) {
      moved = false; const b = best;
      // the height may be stretched apart from the width (an image model answers at its own shape: measured x 0.997, y 1.010)
      for (const [ddx, ddy, dds, ddy2] of [[st, 0, 0, 0], [-st, 0, 0, 0], [0, st, 0, 0], [0, -st, 0, 0], [0, 0, ss, ss], [0, 0, -ss, -ss], [0, 0, 0, ss], [0, 0, 0, -ss]]) {
        const sy = clamp(b.sy + ddy2, 0.94, 1.06), z = score(b.dx + ddx, b.dy + ddy, b.s + dds, sy);
        if (z > best.z + 1e-6) { best = { dx: b.dx + ddx, dy: b.dy + ddy, s: b.s + dds, sy, z }; moved = true; }
      }
    }
  }
  best.z0 = score(0, 0, 1);
  return best;
}
function warp(img, al) {           // the edited copy resampled onto the frame; mask = 0 where it has no picture
  const { w, h, ch } = img, cx = (w - 1) / 2, cy = (h - 1) / 2, out = new Float32Array(w * h * ch), mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const X = mapX(x, cx, al.s, al.dx), Y = mapX(y, cy, al.sy, al.dy), q = y * w + x;
    if (X < 0 || Y < 0 || X > w - 1 || Y > h - 1) continue;
    mask[q] = 1; for (let c = 0; c < ch; c++) out[q * ch + c] = sample(img, X, Y, c);
  }
  return { img: { d: out, w, h, ch }, mask };
}

// ------------------------------------------------------------------ the table
/** Trilinear corners of a colour in a size^3 table: [index, weight] x 8 written into idx / wt. */
function corners(N, r, g, b, idx, wt) {
  const u = clamp(r, 0, 1) * (N - 1), v = clamp(g, 0, 1) * (N - 1), t = clamp(b, 0, 1) * (N - 1);
  const i = Math.min(N - 2, Math.floor(u)), j = Math.min(N - 2, Math.floor(v)), k = Math.min(N - 2, Math.floor(t)), fu = u - i, fv = v - j, ft = t - k;
  let n = 0;
  for (let c = 0; c < 8; c++) {
    const di = c & 1, dj = (c >> 1) & 1, dk = (c >> 2) & 1;
    idx[n] = (i + di) + (j + dj) * N + (k + dk) * N * N;
    wt[n++] = (di ? fu : 1 - fu) * (dj ? fv : 1 - fv) * (dk ? ft : 1 - ft);
  }
}
export function identityTable(size = 25) {
  const N = size, data = new Float32Array(N * N * N * 3);
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) { const q = (r + g * N + b * N * N) * 3; data[q] = r / (N - 1); data[q + 1] = g / (N - 1); data[q + 2] = b / (N - 1); }
  return { size: N, data };
}
/** One colour through the table (trilinear). */
export function lookup(table, r, g, b, out = [0, 0, 0]) {
  const idx = new Int32Array(8), wt = new Float32Array(8); corners(table.size, r, g, b, idx, wt);
  out[0] = out[1] = out[2] = 0;
  for (let c = 0; c < 8; c++) { const q = idx[c] * 3; out[0] += wt[c] * table.data[q]; out[1] += wt[c] * table.data[q + 1]; out[2] += wt[c] * table.data[q + 2]; }
  return out;
}
/** RGBA bytes through the table. */
export function applyTable(table, rgba, out) {
  out = out || new Uint8ClampedArray(rgba.length); const o = [0, 0, 0], N = table.size, idx = new Int32Array(8), wt = new Float32Array(8), D = table.data;
  for (let p = 0; p < rgba.length; p += 4) {
    corners(N, rgba[p] / 255, rgba[p + 1] / 255, rgba[p + 2] / 255, idx, wt); o[0] = o[1] = o[2] = 0;
    for (let c = 0; c < 8; c++) { const q = idx[c] * 3; o[0] += wt[c] * D[q]; o[1] += wt[c] * D[q + 1]; o[2] += wt[c] * D[q + 2]; }
    out[p] = Math.round(o[0] * 255); out[p + 1] = Math.round(o[1] * 255); out[p + 2] = Math.round(o[2] * 255); out[p + 3] = rgba[p + 3];
  }
  return out;
}

/** Least squares for the change at every table point. */
function solveTable(N, P, idx, wt, pw, delta, lambda, eps, x0) {
  // the three channels share the matrix, so they are solved side by side (one pass over the pairs per step).
  // Preconditioned conjugate gradients, Jacobi preconditioner (data weight differs hugely between table points).
  const M = N * N * N, N2 = N * N;
  const diag = new Float64Array(M);
  for (let p = 0; p < P; p++) { const o = p * 8, w = pw[p]; for (let c = 0; c < 8; c++) diag[idx[o + c]] += w * wt[o + c] * wt[o + c]; }
  for (let k = 0; k < N; k++) for (let j = 0; j < N; j++) for (let i = 0; i < N; i++)
    diag[i + j * N + k * N2] += eps + lambda * ((i > 0) + (i < N - 1) + (j > 0) + (j < N - 1) + (k > 0) + (k < N - 1));
  const Ax = (x, y) => {               // x, y: M*3 interleaved
    y.fill(0);
    for (let p = 0; p < P; p++) {
      const o = p * 8; let s0 = 0, s1 = 0, s2 = 0;
      for (let c = 0; c < 8; c++) { const q = idx[o + c] * 3, w = wt[o + c]; s0 += w * x[q]; s1 += w * x[q + 1]; s2 += w * x[q + 2]; }
      const w0 = pw[p]; s0 *= w0; s1 *= w0; s2 *= w0;
      for (let c = 0; c < 8; c++) { const q = idx[o + c] * 3, w = wt[o + c]; y[q] += w * s0; y[q + 1] += w * s1; y[q + 2] += w * s2; }
    }
    for (let k = 0; k < N; k++) for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const n = i + j * N + k * N2, q = n * 3;
      for (let ch = 0; ch < 3; ch++) {
        const v = x[q + ch]; let a = eps * v;
        if (i > 0) a += lambda * (v - x[q + ch - 3]); if (i < N - 1) a += lambda * (v - x[q + ch + 3]);
        if (j > 0) a += lambda * (v - x[q + ch - 3 * N]); if (j < N - 1) a += lambda * (v - x[q + ch + 3 * N]);
        if (k > 0) a += lambda * (v - x[q + ch - 3 * N2]); if (k < N - 1) a += lambda * (v - x[q + ch + 3 * N2]);
        y[q + ch] += a;
      }
    }
  };
  const L = M * 3, b = new Float64Array(L), x = new Float64Array(L), r = new Float64Array(L), z = new Float64Array(L), d = new Float64Array(L), q = new Float64Array(L);
  for (let p = 0; p < P; p++) { const o = p * 8; for (let c = 0; c < 8; c++) { const t = idx[o + c] * 3, w = wt[o + c] * pw[p]; b[t] += w * delta[p * 3]; b[t + 1] += w * delta[p * 3 + 1]; b[t + 2] += w * delta[p * 3 + 2]; } }
  if (x0) x.set(x0); else for (let n = 0; n < M; n++) for (let ch = 0; ch < 3; ch++) x[n * 3 + ch] = b[n * 3 + ch] / diag[n];   // start: the splatted average
  Ax(x, q);
  const rz = [0, 0, 0], bb = [0, 0, 0], rr = [0, 0, 0];
  for (let i = 0; i < L; i++) { const ch = i % 3; r[i] = b[i] - q[i]; z[i] = r[i] / diag[(i / 3) | 0]; d[i] = z[i]; rz[ch] += r[i] * z[i]; bb[ch] += b[i] * b[i]; }
  for (let it = 0; it < 250; it++) {
    rr[0] = rr[1] = rr[2] = 0; for (let i = 0; i < L; i++) rr[i % 3] += r[i] * r[i];
    if ([0, 1, 2].every(ch => rr[ch] <= 1e-10 * Math.max(bb[ch], 1e-12))) break;
    Ax(d, q);
    const dq = [0, 0, 0]; for (let i = 0; i < L; i++) dq[i % 3] += d[i] * q[i];
    const al = dq.map((v, ch) => (v > 0 ? rz[ch] / v : 0)), rzn = [0, 0, 0];
    for (let i = 0; i < L; i++) { const ch = i % 3; x[i] += al[ch] * d[i]; r[i] -= al[ch] * q[i]; z[i] = r[i] / diag[(i / 3) | 0]; rzn[ch] += r[i] * z[i]; }
    const be = rzn.map((v, ch) => (rz[ch] > 0 ? v / rz[ch] : 0)); rz[0] = rzn[0]; rz[1] = rzn[1]; rz[2] = rzn[2];
    for (let i = 0; i < L; i++) d[i] = z[i] + be[i % 3] * d[i];
  }
  return Float32Array.from(x);
}
/** Each output channel never goes down along its own input axis (cheap monotone projection), all values in 0..1. */
function makeMonotone(N, data) {
  const line = new Float32Array(N), up = new Float32Array(N), dn = new Float32Array(N);
  const strides = [1, N, N * N];
  for (let ch = 0; ch < 3; ch++) {
    const st = strides[ch], o1 = strides[(ch + 1) % 3], o2 = strides[(ch + 2) % 3];
    for (let a = 0; a < N; a++) for (let b = 0; b < N; b++) {
      const base = a * o1 + b * o2;
      for (let t = 0; t < N; t++) line[t] = data[(base + t * st) * 3 + ch];
      let bad = false; for (let t = 1; t < N; t++) if (line[t] < line[t - 1]) { bad = true; break; }
      if (!bad) continue;
      up[0] = line[0]; for (let t = 1; t < N; t++) up[t] = Math.max(up[t - 1], line[t]);
      dn[N - 1] = line[N - 1]; for (let t = N - 2; t >= 0; t--) dn[t] = Math.min(dn[t + 1], line[t]);
      for (let t = 0; t < N; t++) data[(base + t * st) * 3 + ch] = (up[t] + dn[t]) / 2;
    }
  }
  for (let i = 0; i < data.length; i++) data[i] = clamp(data[i], 0, 1);
  return data;
}

/** Where the picture itself changed: the edges of the frame and of the lined-up edit disagree in a neighbourhood.
 *  A colour change makes edges stronger or weaker but keeps them where they are, so their local correlation stays high. */
function structureChanged(gA, gB, valid, R = 4) {
  const { w, h } = gA, n = w * h, f = [gA.d, gB.d, new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0; i < n; i++) { f[2][i] = gA.d[i] * gA.d[i]; f[3][i] = gB.d[i] * gB.d[i]; f[4][i] = gA.d[i] * gB.d[i]; }
  const box = src => {          // mean over a (2R+1)^2 window, edges clamped
    const t = new Float32Array(n), o = new Float32Array(n), k = 2 * R + 1;
    for (let y = 0; y < h; y++) { let s = 0; for (let i = -R; i <= R; i++) s += src[y * w + clamp(i, 0, w - 1)];
      for (let x = 0; x < w; x++) { t[y * w + x] = s / k; s += src[y * w + Math.min(w - 1, x + R + 1)] - src[y * w + Math.max(0, x - R)]; } }
    for (let x = 0; x < w; x++) { let s = 0; for (let i = -R; i <= R; i++) s += t[clamp(i, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) { o[y * w + x] = s / k; s += t[Math.min(h - 1, y + R + 1) * w + x] - t[Math.max(0, y - R) * w + x]; } }
    return o;
  };
  const [mA, mB, sAA, sBB, sAB] = f.map(box), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const vA = Math.max(0, sAA[i] - mA[i] * mA[i]), vB = Math.max(0, sBB[i] - mB[i] * mB[i]), sA = Math.sqrt(vA), sB = Math.sqrt(vB);
    const tex = Math.max(sA, sB); if (tex < 0.012) continue;                 // flat in both: nothing to compare
    const rho = (sAB[i] - mA[i] * mB[i]) / (sA * sB + 1e-9), ratio = Math.min(sA, sB) / tex;
    if (rho < 0.4 || ratio < 0.1) out[i] = 1;
  }
  const grown = new Uint8Array(n), G = 3;                                    // grow it a little: the edge of a new thing is part of it
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (out[y * w + x])
    for (let j = Math.max(0, y - G); j <= Math.min(h - 1, y + G); j++) for (let i = Math.max(0, x - G); i <= Math.min(w - 1, x + G); i++) grown[j * w + i] = 1;
  return grown;
}

/** A frame and its edited copy -> one colour table that carries the edit, and how well it does. */
export function fitPairLut(beforeRGBA, afterRGBA, width, height, { size = 25, debug = null, _eps = 0.004, _lambda = 0.5 } = {}) {
  const N = Math.round(clamp(size | 0 || 25, 2, 65));
  if (!beforeRGBA || !afterRGBA || !width || !height || beforeRGBA.length < width * height * 4 || afterRGBA.length < width * height * 4)
    throw new Error("The two pictures could not be read.");
  // 1 small copies
  const A0 = shrink(beforeRGBA, width, height, WORK_W), B0 = shrink(afterRGBA, width, height, WORK_W), w = A0.w, h = A0.h;
  // 2 line up the edited copy (edges of a lightly blurred brightness)
  const gA = gradMag(equalize(blur(luma(A0), 1))), gB = gradMag(equalize(blur(luma(B0), 1)));
  const al = align(gA, gB);
  const { img: B1, mask } = warp(B0, al);
  // a pixel is used only when its whole blur footprint lies inside the lined-up picture
  const border = 3, valid = new Uint8Array(w * h);
  for (let y = border; y < h - border; y++) for (let x = border; x < w - border; x++) { const q = y * w + x; valid[q] = mask[q] && mask[q - 2] && mask[q + 2] && mask[q - 2 * w] && mask[q + 2 * w] ? 1 : 0; }
  const moved = structureChanged(gA, gradMag(equalize(blur(luma(B1), 1), mask)), valid);
  if (debug) Object.assign(debug, { w, h, moved, valid });
  // 3 colour pairs from blurred copies; strong edges count less; places where the picture itself changed do not count
  const A = blur(A0, 1.2), B = blur(B1, 1.2), gE = gradMag(blur(luma(A0), 1.2));
  const n = w * h, idx = new Int32Array(n * 8), wt = new Float32Array(n * 8), pw0 = new Float32Array(n), delta = new Float32Array(n * 3), src = new Float32Array(n * 3), struct = new Uint8Array(n), inner = new Uint8Array(n);
  const mx = Math.round(w * 0.06 + Math.abs(al.dx) + Math.abs(al.s - 1) * w / 2), my = Math.round(h * 0.06 + Math.abs(al.dy) + Math.abs(al.sy - 1) * h / 2);   // a thin frame round the edge, where a shifted edit shows new or smeared picture, is not counted as changed
  let P = 0, wsum = 0;
  for (let q = 0; q < n; q++) {
    if (!valid[q]) continue;
    const g = gE.d[q], ew = moved[q] ? 0 : 0.08 + 0.92 * Math.exp(-(g * g) / (0.03 * 0.03));
    const r = A.d[q * 3], gg = A.d[q * 3 + 1], b = A.d[q * 3 + 2];
    corners(N, r, gg, b, idx.subarray(P * 8, P * 8 + 8), wt.subarray(P * 8, P * 8 + 8));
    src[P * 3] = r; src[P * 3 + 1] = gg; src[P * 3 + 2] = b;
    delta[P * 3] = B.d[q * 3] - r; delta[P * 3 + 1] = B.d[q * 3 + 1] - gg; delta[P * 3 + 2] = B.d[q * 3 + 2] - b;
    struct[P] = moved[q]; inner[P] = (q % w) >= mx && (q % w) < w - mx && q >= my * w && q < (h - my) * w ? 1 : 0; pw0[P] = ew; wsum += ew; P++;
  }
  if (P < 64 || wsum < 16) throw new Error("The edited picture does not line up with the frame, so its colours could not be read.");
  // weights scaled so the table's smoothness means the same at any picture size
  const scale = (N * N * N) / wsum * 4; for (let p = 0; p < P; p++) pw0[p] *= scale;
  const lambda = _lambda, eps = _eps;
  // 4 + 5: fit, then refit with less say for the pairs one table cannot explain (Tukey weights, robust spread)
  const pw = Float32Array.from(pw0); let D = null; const res = new Float32Array(P), tmp = [];
  const predict = () => {
    for (let p = 0; p < P; p++) {
      const o = p * 8; let e = 0;
      for (let ch = 0; ch < 3; ch++) { let s = 0; for (let c = 0; c < 8; c++) s += wt[o + c] * D[idx[o + c] * 3 + ch]; const d = s - delta[p * 3 + ch]; e += d * d; }
      res[p] = Math.sqrt(e);
    }
  };
  let sigma = 0.02;
  for (let round = 0; round < 4; round++) {
    D = solveTable(N, P, idx, wt, pw, delta, lambda, eps, D);
    predict();
    if (round === 3) break;
    tmp.length = 0; for (let p = 0; p < P; p++) if (pw0[p] > 0) tmp.push(res[p]);
    tmp.sort((a, b) => a - b); sigma = Math.max(0.012, 1.4826 * tmp[tmp.length >> 1]);
    const c = 4.685 * sigma * 1.5;
    for (let p = 0; p < P; p++) { const u = res[p] / c; pw[p] = u < 1 ? pw0[p] * (1 - u * u) * (1 - u * u) : 0; }
  }
  // 6 the table itself, made safe
  const table = identityTable(N);
  for (let i = 0; i < table.data.length; i++) table.data[i] += D[i];
  makeMonotone(N, table.data);
  // how good: the share of the change that the table explains (where the picture kept its shape), and how much of the
  // picture changed in shape (edges that moved, or colours one table cannot give)
  let change = 0, miss = 0, used = 0, shape = 0, counted = 0; const o3 = [0, 0, 0];
  const thr = Math.max(0.08, 4 * sigma);
  for (let p = 0; p < P; p++) {
    lookup(table, src[p * 3], src[p * 3 + 1], src[p * 3 + 2], o3);
    const e = Math.hypot(o3[0] - src[p * 3] - delta[p * 3], o3[1] - src[p * 3 + 1] - delta[p * 3 + 1], o3[2] - src[p * 3 + 2] - delta[p * 3 + 2]);
    if (inner[p]) { counted++; if (struct[p] || e > thr) shape++; }
    if (!struct[p]) { miss += e; change += Math.hypot(delta[p * 3], delta[p * 3 + 1], delta[p * 3 + 2]); used++; }
  }
  const fit = used ? clamp(1 - (miss / used) / Math.max(change / used, 0.03), 0, 1) : 0;
  const changedArea = shape / Math.max(1, counted);
  // The leftover: what the table cannot give, over the WHOLE picture (places that changed shape included, since a relight
  // shows there), measured as a person sees colour (OKLab x 100, about the size of the usual "delta E": 1 is barely seen,
  // 10 is plainly another colour). On the slightly blurred copies, so texture an AI adds to flat walls does not count.
  let lSum = 0, lBig = 0, eSum = 0, lN = 0; const la = [0, 0, 0], lb = [0, 0, 0];
  for (let p = 0; p < P; p++) {
    if (!inner[p]) continue;
    lookup(table, src[p * 3], src[p * 3 + 1], src[p * 3 + 2], o3);
    okLab(o3[0], o3[1], o3[2], la); okLab(src[p * 3] + delta[p * 3], src[p * 3 + 1] + delta[p * 3 + 1], src[p * 3 + 2] + delta[p * 3 + 2], lb);
    const e = 100 * Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
    okLab(src[p * 3], src[p * 3 + 1], src[p * 3 + 2], la);
    eSum += 100 * Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
    lSum += e; if (e > 10) lBig++; lN++;
  }
  const leftover = lN ? lSum / lN : 0, leftoverArea = lN ? lBig / lN : 0, editSize = lN ? eSum / lN : 0;
  const explained = editSize > 0.5 ? clamp(1 - leftover / editSize, 0, 1) : 1;
  // follows: the table carries the edit to the clip. Tuned on three real MiniMax H3 edits of the same frame (pigeon clip,
  // 2026-12-07, both the lined-up PNGs and the raw 2752x1504 answers): cross-process (leftover area 0.1%, explained 0.84)
  // and a drained war look (2%, 0.67) follow; a relight with warm light on the figure only does not (26..32%, 0.21..0.41).
  // Synthetic edits (MEDIA tests: tint, S-curve, greens, desaturation, shifted 7,4 px + 2% + softened) all read "good";
  // a pasted object over 21..28% of the picture reads "poor". The line (10% of the area, half the change explained) sits between them with room each side. changedShape is NOT
  // used: it reads high on real AI edits that only changed colour, because the AI adds texture to flat walls.
  const follows = leftoverArea < 0.1 && (explained >= 0.5 || leftover < 3);
  const quality = !follows ? "poor" : leftoverArea < 0.05 && (explained >= 0.6 || leftover < 3) ? "good" : "fair";
  const changedShape = clamp(changedArea / 0.16, 0, 1);       // 4% of the picture = 0.25, 16% or more = 1
  const notes = [];
  const px = Math.hypot(al.dx, al.dy) * width / w, grew = Math.max(Math.abs(al.s - 1), Math.abs(al.sy - 1));
  if (px >= 1.5 || grew >= 0.004) notes.push("The edited picture was " + (px >= 1.5 ? "shifted by about " + Math.round(px) + " pixels" : "") + (px >= 1.5 && grew >= 0.004 ? " and " : "") + (grew >= 0.004 ? (al.s + al.sy > 2 ? "a little smaller" : "a little bigger") : "") + ", so it was lined up with the frame first.");
  if (changedShape > 0.25) notes.push("About " + Math.max(1, Math.round(changedArea * 100)) + "% of the picture changed in a way colour alone does not explain; that part was left out of the colours.");
  const r3 = v => Math.round(v * 1000) / 1000;
  return { table, fit: r3(fit), changedShape: r3(changedShape), changedArea: r3(changedArea), note: notes.join(" "),
    leftover: Math.round(leftover * 10) / 10, leftoverArea: r3(leftoverArea), editSize: Math.round(editSize * 10) / 10, explained: r3(explained), follows, quality,
    shift: { dx: al.dx * width / w, dy: al.dy * width / w, scale: (al.s + al.sy) / 2, scaleX: al.s, scaleY: al.sy, edges: r3(al.z) } };
}

// ------------------------------------------------------------------ .cube files
/** Text of a .cube file -> {size, data, title}. Reads Resolve / Adobe style files (TITLE, LUT_3D_SIZE, DOMAIN_MIN / MAX,
 *  LUT_3D_INPUT_RANGE, comments). A domain other than 0..1 is resampled onto 0..1. */
export function parseCube(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("This colour table file is empty.");
  let size = 0, title = "", dmin = [0, 0, 0], dmax = [1, 1, 1], oneD = false; const vals = [];
  const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
  for (let raw of lines) {
    const hash = raw.indexOf("#"); const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (!line) continue;
    const head = line.split(/\s+/)[0].toUpperCase();
    if (head === "TITLE") { const m = line.match(/^TITLE\s+"?(.*?)"?\s*$/i); title = m ? m[1] : ""; continue; }
    if (head === "LUT_3D_SIZE") { size = parseInt(line.split(/\s+/)[1], 10); continue; }
    if (head === "LUT_1D_SIZE") { oneD = true; continue; }
    if (head === "DOMAIN_MIN" || head === "DOMAIN_MAX") {
      const v = line.split(/\s+/).slice(1, 4).map(Number); if (v.length !== 3 || !v.every(Number.isFinite)) throw new Error("This colour table file has a broken " + head + " line.");
      if (head === "DOMAIN_MIN") dmin = v; else dmax = v; continue;
    }
    if (head === "LUT_3D_INPUT_RANGE") { const v = line.split(/\s+/).slice(1, 3).map(Number); if (v.length === 2 && v.every(Number.isFinite)) { dmin = [v[0], v[0], v[0]]; dmax = [v[1], v[1], v[1]]; } continue; }
    if (/^[A-Z_]+$/.test(head)) continue;                       // other keywords (LUT_1D_INPUT_RANGE ...) are ignored
    const v = line.split(/\s+/);
    if (v.length < 3) throw new Error("This colour table file has a line that is not three numbers.");
    const a = +v[0], b = +v[1], c = +v[2];
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) throw new Error("This colour table file has a line that is not three numbers.");
    vals.push(a, b, c);
  }
  if (!size) throw new Error(oneD ? "This is a 1D colour table (it changes brightness curves only). Only 3D tables can be used here." : "This file does not say how big its colour table is (LUT_3D_SIZE), so it is not a 3D .cube file.");
  if (size < 2 || size > 65) throw new Error("This colour table is " + size + " points per side. Tables from 2 to 65 can be used.");
  const need = size * size * size * 3;
  if (vals.length < need) throw new Error("This colour table file is cut short: it has " + Math.floor(vals.length / 3) + " of the " + need / 3 + " colours it should have.");
  if (dmin.some((v, i) => dmax[i] <= v)) throw new Error("This colour table file has a DOMAIN_MAX that is not above DOMAIN_MIN.");
  let data = Float32Array.from(vals.slice(0, need));
  const plain = dmin.every(v => v === 0) && dmax.every(v => v === 1);
  if (!plain) {                     // resample onto 0..1: point (r,g,b) in 0..1 is read at its place inside the file's domain
    const T = { size, data }, out = new Float32Array(need), o = [0, 0, 0];
    for (let k = 0; k < size; k++) for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const c = [i, j, k].map((t, ch) => (t / (size - 1) - dmin[ch]) / (dmax[ch] - dmin[ch]));
      lookup(T, c[0], c[1], c[2], o); const q = (i + j * size + k * size * size) * 3; out[q] = o[0]; out[q + 1] = o[1]; out[q + 2] = o[2];
    }
    data = out;
  }
  return { size, data, title };
}
/** {size, data} -> the text of a .cube file (red fastest, as every .cube is). */
export function toCube(table, title) {
  if (!table || !table.size || !table.data || table.data.length < table.size ** 3 * 3) throw new Error("There is no colour table to save.");
  const N = table.size, t = String(title || "Colour table").replace(/"/g, "").replace(/\s+/g, " ").trim().slice(0, 120) || "Colour table";
  const out = ["TITLE \"" + t + "\"", "LUT_3D_SIZE " + N, "DOMAIN_MIN 0.0 0.0 0.0", "DOMAIN_MAX 1.0 1.0 1.0"];
  const f = v => (Math.round(clamp(v, -16, 16) * 1e6) / 1e6).toFixed(6);
  for (let i = 0; i < N * N * N; i++) out.push(f(table.data[i * 3]) + " " + f(table.data[i * 3 + 1]) + " " + f(table.data[i * 3 + 2]));
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ project file packing
const b64enc = bytes => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
/** 16-bit little-endian values (0..65535 for 0..1), red fastest, base64. */
export function tableToBase64(table) {
  const n = table.data.length, bytes = new Uint8Array(n * 2), dv = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) dv.setUint16(i * 2, Math.round(clamp(table.data[i], 0, 1) * 65535), true);
  return b64enc(bytes);
}
export function tableFromBase64(size, b64) {
  const N = size | 0; if (N < 2 || N > 65) throw new Error("This colour table has a size that cannot be used.");
  const bin = atob(String(b64 || "")), n = N * N * N * 3;
  if (bin.length < n * 2) throw new Error("This colour table is cut short.");
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = (bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)) / 65535;
  return { size: N, data };
}
