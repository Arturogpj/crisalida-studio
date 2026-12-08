// scopes.js: the four scopes, drawn on a 2D canvas from engine.sample() (small sRGB RGBA copies, first row = top).
//
//   drawScope(ctx2d, sample, kind, opts)
//     sample: { width, height, rgba | after, before? }   the picture to measure (rgba wins, then after)
//     kind:   "waveform"  brightness (Rec.709 luma of the code values) of every column, left to right as in the picture
//             "parade"    the same for red, green and blue, side by side
//             "vector"    colour direction and strength (Rec.709 Cb / Cr), with the six colour targets of 75% bars
//                         and the skin line (the one gold line: where every skin tone sits, whatever the person)
//             "histogram" how much of the picture sits at each brightness, dark on the left; red, green, blue as thin lines
//     opts:   { width, height } in device pixels (default: the canvas size), dpr (default 1), zoom (vector only, 1 | 2),
//             labels (default true)
//   Brand: black ground, ivory traces whose brightness is how many pixels land there, hairline graticule in faint ivory,
//   gold only for the skin line. Everything is drawn in device pixels, so it is crisp on a high-DPI screen.
//   Also exported: measure(sample) -> { luma: {min, max, mean}, clipped: {dark, bright} } (shares of the picture) for the page.

const BLACK = "#000000";
const IVORY = [237, 230, 214];
const LINE = "rgba(237, 230, 214, 0.13)";
const LINE2 = "rgba(237, 230, 214, 0.30)";
const TEXT = "rgba(237, 230, 214, 0.52)";
const GOLD = "rgba(201, 165, 90, 0.95)";
// parade and histogram channels: ivory with a hint of the channel's colour, never a full colour
const TINT = { r: [237, 196, 184], g: [206, 230, 200], b: [192, 206, 236] };
const KR = 0.2126, KG = 0.7152, KB = 0.0722;

function pixelsOf(sample) {
  const px = sample && (sample.rgba || sample.after);
  const w = sample && sample.width | 0, h = sample && sample.height | 0;
  if (!px || !w || !h || px.length < w * h * 4) return null;
  return { px, w, h };
}

/** density (Float32Array W*H) -> ivory traces into an ImageData region. k: how many hits make a full trace. */
function paint(ctx, dens, W, H, x0, y0, k, rgb = IVORY) {
  const img = ctx.createImageData(W, H), d = img.data;
  for (let i = 0; i < W * H; i++) {
    const v = dens[i]; if (v <= 0) { d[i * 4 + 3] = 255; continue; }
    const a = 1 - Math.exp(-v / k), t = Math.pow(a, 0.75);       // soft knee: faint traces stay visible, dense ones do not blow out
    d[i * 4] = rgb[0] * t; d[i * 4 + 1] = rgb[1] * t; d[i * 4 + 2] = rgb[2] * t; d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, Math.round(x0), Math.round(y0));
}
function hline(ctx, x0, x1, y, style, dpr) { ctx.strokeStyle = style; ctx.lineWidth = Math.max(1, Math.round(dpr * 0.75)); const yy = Math.round(y) + (ctx.lineWidth % 2 ? 0.5 : 0); ctx.beginPath(); ctx.moveTo(x0, yy); ctx.lineTo(x1, yy); ctx.stroke(); }
function vline(ctx, x, y0, y1, style, dpr) { ctx.strokeStyle = style; ctx.lineWidth = Math.max(1, Math.round(dpr * 0.75)); const xx = Math.round(x) + (ctx.lineWidth % 2 ? 0.5 : 0); ctx.beginPath(); ctx.moveTo(xx, y0); ctx.lineTo(xx, y1); ctx.stroke(); }
function label(ctx, text, x, y, dpr, align = "right", base = "middle", color = TEXT) {
  ctx.font = Math.round(9.5 * dpr) + 'px "Courier Prime", "Courier New", ui-monospace, monospace';
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base; ctx.fillText(text, x, y);
}

/** One waveform (one value per pixel) into the box (bx, by, bw, bh). value(p) -> 0..1. */
function waveInto(ctx, P, bx, by, bw, bh, value, rgb) {
  const W = Math.max(1, Math.round(bw)), H = Math.max(1, Math.round(bh)), dens = new Float32Array(W * H);
  const { px, w, h } = P, half = 0.5 / 255;
  for (let x = 0; x < w; x++) {
    const c0 = Math.floor(x * W / w), c1 = Math.max(c0 + 1, Math.floor((x + 1) * W / w)), share = 1 / (c1 - c0);
    for (let y = 0; y < h; y++) {
      const v = value(px, (y * w + x) * 4);
      // a code value stands for the whole step from v - 1/510 to v + 1/510: spread it over those rows, so a tall scope
      // shows smooth traces instead of the stripes of 8-bit steps
      const r0 = Math.min(H - 1, Math.max(0, Math.floor((1 - v - half) * (H - 1)))), r1 = Math.min(H - 1, Math.max(r0, Math.floor((1 - v + half) * (H - 1))));
      const s = share / (r1 - r0 + 1);
      for (let r = r0; r <= r1; r++) for (let c = c0; c < c1 && c < W; c++) dens[r * W + c] += s;
    }
  }
  // a full trace = a few times the hits a pixel would get if the picture were spread evenly over the scope
  paint(ctx, dens, W, H, bx, by, Math.max(0.02, 3 * (h * w) / (W * H)), rgb);
}
function waveGraticule(ctx, bx, by, bw, bh, dpr, labels) {
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    const y = by + (1 - t) * (bh - 1);
    hline(ctx, bx, bx + bw, y, t === 0 || t === 1 ? LINE2 : LINE, dpr);
    if (labels) label(ctx, String(Math.round(t * 100)), bx - 6 * dpr, y, dpr);
  }
}
const lumaOf = (p, i) => (KR * p[i] + KG * p[i + 1] + KB * p[i + 2]) / 255;

/** Shares of the picture that are crushed to black or clipped to white, and the brightness range. */
export function measure(sample) {
  const P = pixelsOf(sample); if (!P) return null;
  const { px, w, h } = P; let mn = 1, mx = 0, s = 0, dark = 0, bright = 0, n = w * h;
  for (let i = 0; i < n; i++) { const v = lumaOf(px, i * 4); mn = Math.min(mn, v); mx = Math.max(mx, v); s += v; if (v <= 1 / 255) dark++; if (v >= 254 / 255) bright++; }
  return { luma: { min: mn, max: mx, mean: s / n }, clipped: { dark: dark / n, bright: bright / n } };
}

export function drawScope(ctx, sample, kind, opts = {}) {
  if (!ctx || !ctx.canvas) return;
  const dpr = opts.dpr || 1, labels = opts.labels !== false;
  const W = Math.round(opts.width || ctx.canvas.width), H = Math.round(opts.height || ctx.canvas.height);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = BLACK; ctx.fillRect(0, 0, W, H);
  const P = pixelsOf(sample);
  if (!P) { ctx.restore(); return; }
  const padL = labels ? Math.round(30 * dpr) : Math.round(8 * dpr), padR = Math.round(10 * dpr), padT = Math.round(10 * dpr), padB = Math.round(10 * dpr);
  const bx = padL, by = padT, bw = Math.max(10, W - padL - padR), bh = Math.max(10, H - padT - padB);

  if (kind === "parade") {
    const gap = Math.round(10 * dpr), cw = Math.floor((bw - 2 * gap) / 3);
    const ch = [["r", 0, "R"], ["g", 1, "G"], ["b", 2, "B"]];
    ch.forEach(([k, off, name], i) => {
      const x = bx + i * (cw + gap);
      waveInto(ctx, P, x, by, cw, bh, (p, j) => p[j + off] / 255, TINT[k]);
    });
    // graticule after the traces, so the lines sit on top as hairlines
    ch.forEach(([k, off, name], i) => {
      const x = bx + i * (cw + gap);
      for (const t of [0, 0.25, 0.5, 0.75, 1]) hline(ctx, x, x + cw, by + (1 - t) * (bh - 1), t === 0 || t === 1 ? LINE2 : LINE, dpr);
      if (labels) label(ctx, name, x + cw - 4 * dpr, by + 2 * dpr, dpr, "right", "top");
    });
    if (labels) for (const t of [0, 0.25, 0.5, 0.75, 1]) label(ctx, String(Math.round(t * 100)), bx - 6 * dpr, by + (1 - t) * (bh - 1), dpr);
  } else if (kind === "vector") {
    drawVector(ctx, P, W, H, dpr, labels, opts.zoom === 2 ? 2 : 1);
  } else if (kind === "histogram") {
    drawHistogram(ctx, P, bx, by, bw, bh, dpr, labels);
  } else {
    waveInto(ctx, P, bx, by, bw, bh, lumaOf, IVORY);
    waveGraticule(ctx, bx, by, bw, bh, dpr, labels);
  }
  ctx.restore();
}

function drawVector(ctx, P, W, H, dpr, labels, zoom) {
  const pad = Math.round(14 * dpr), R = Math.max(10, Math.floor(Math.min(W, H) / 2 - pad)), cx = Math.round(W / 2), cy = Math.round(H / 2);
  const S = 2 * R + 1, dens = new Float32Array(S * S), { px, w, h } = P, k = R / 0.5 * zoom;   // chroma 0.5 = the rim (x zoom)
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4] / 255, g = px[i * 4 + 1] / 255, b = px[i * 4 + 2] / 255, y = KR * r + KG * g + KB * b;
    const cb = (b - y) / 1.8556, cr = (r - y) / 1.5748;
    const fx = R + cb * k, fy = R - cr * k; if (fx < 0 || fy < 0 || fx > S - 1 || fy > S - 1) continue;
    // tent splat over 2 x 2 device pixels: a dot per pixel, no gaps on a high-DPI screen
    const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
    dens[y0 * S + x0] += (1 - ax) * (1 - ay);
    if (x0 + 1 < S) dens[y0 * S + x0 + 1] += ax * (1 - ay);
    if (y0 + 1 < S) { dens[(y0 + 1) * S + x0] += (1 - ax) * ay; if (x0 + 1 < S) dens[(y0 + 1) * S + x0 + 1] += ax * ay; }
  }
  if (dpr >= 1.5) {    // widen the dots a little at high DPI (a 3-tap blur), so they read as traces, not dust
    const t = new Float32Array(S * S);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = dens[y * S + x] * 2; if (x > 0) s += dens[y * S + x - 1]; if (x < S - 1) s += dens[y * S + x + 1]; t[y * S + x] = s / 4; }
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = t[y * S + x] * 2; if (y > 0) s += t[(y - 1) * S + x]; if (y < S - 1) s += t[(y + 1) * S + x]; dens[y * S + x] = s / 4; }
  }
  // keep the black outside the circle black
  const img = ctx.createImageData(S, S), d = img.data, kk = Math.max(0.3, (w * h) / (S * S) * 10);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = y * S + x, v = dens[i]; d[i * 4 + 3] = 255; if (v <= 0) continue;
    const t = Math.pow(1 - Math.exp(-v / kk), 0.7); d[i * 4] = IVORY[0] * t; d[i * 4 + 1] = IVORY[1] * t; d[i * 4 + 2] = IVORY[2] * t;
  }
  ctx.putImageData(img, cx - R, cy - R);
  // graticule: rim, half circle, cross
  ctx.lineWidth = Math.max(1, Math.round(dpr * 0.75));
  ctx.strokeStyle = LINE2; ctx.beginPath(); ctx.arc(cx + 0.5, cy + 0.5, R, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = LINE; ctx.beginPath(); ctx.arc(cx + 0.5, cy + 0.5, R / 2, 0, Math.PI * 2); ctx.stroke();
  hline(ctx, cx - R, cx + R, cy, LINE, dpr); vline(ctx, cx, cy - R, cy + R, LINE, dpr);
  // the six colour targets of 75% bars, as small hairline boxes with their letter
  const targets = [["R", [0.75, 0, 0]], ["Mg", [0.75, 0, 0.75]], ["B", [0, 0, 0.75]], ["Cy", [0, 0.75, 0.75]], ["G", [0, 0.75, 0]], ["Yl", [0.75, 0.75, 0]]];
  const bs = Math.round(5 * dpr);
  for (const [name, [r, g, b]] of targets) {
    const y = KR * r + KG * g + KB * b, cb = (b - y) / 1.8556, cr = (r - y) / 1.5748, tx = cx + cb * k, ty = cy - cr * k;
    if (Math.hypot(tx - cx, ty - cy) > R) continue;
    ctx.strokeStyle = LINE2; ctx.strokeRect(Math.round(tx - bs) + 0.5, Math.round(ty - bs) + 0.5, 2 * bs, 2 * bs);
    if (labels) { const ang = Math.atan2(ty - cy, tx - cx), lx = tx + Math.cos(ang) * 13 * dpr, ly = ty + Math.sin(ang) * 13 * dpr; label(ctx, name, lx, ly, dpr, "center", "middle"); }
  }
  // the skin line: 123 degrees from +Cb (the "I" axis), where every skin tone falls
  const a = 123 * Math.PI / 180;
  ctx.strokeStyle = GOLD; ctx.lineWidth = Math.max(1, Math.round(dpr * 0.75));
  ctx.beginPath(); ctx.moveTo(cx + 0.5, cy + 0.5); ctx.lineTo(cx + 0.5 + Math.cos(a) * R, cy + 0.5 - Math.sin(a) * R); ctx.stroke();
  if (labels && zoom !== 1) label(ctx, "x" + zoom, cx + R, cy + R, dpr, "right", "bottom");
}

function drawHistogram(ctx, P, bx, by, bw, bh, dpr, labels) {
  const { px, w, h } = P, n = w * h, B = 256;
  const hist = { l: new Float32Array(B), r: new Float32Array(B), g: new Float32Array(B), b: new Float32Array(B) };
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    hist.r[r]++; hist.g[g]++; hist.b[b]++; hist.l[Math.min(255, Math.round(KR * r + KG * g + KB * b))]++;
  }
  // smooth a touch (the sample is small, single bins are noisy) and scale to a high but not extreme bin
  const sm = a => { const o = new Float32Array(B); for (let i = 0; i < B; i++) { let s = 0, ws = 0; for (let j = -2; j <= 2; j++) { const k = i + j; if (k < 0 || k >= B) continue; const wt = 3 - Math.abs(j); s += a[k] * wt; ws += wt; } o[i] = s / ws; } return o; };
  for (const k in hist) hist[k] = sm(hist[k]);
  const all = [...hist.l, ...hist.r, ...hist.g, ...hist.b].sort((a, b) => a - b), top = Math.max(1e-6, all[Math.floor(all.length * 0.995)] * 1.08);
  const X = i => bx + i / (B - 1) * (bw - 1), Y = v => by + bh - 1 - Math.min(1, v / top) * (bh - 1);
  for (const t of [0, 0.25, 0.5, 0.75, 1]) vline(ctx, X(t * (B - 1)), by, by + bh, t === 0 || t === 1 ? LINE2 : LINE, dpr);
  hline(ctx, bx, bx + bw, by + bh - 1, LINE2, dpr);
  // brightness: a faint ivory area with an ivory edge
  ctx.beginPath(); ctx.moveTo(X(0), by + bh - 1);
  for (let i = 0; i < B; i++) ctx.lineTo(X(i), Y(hist.l[i]));
  ctx.lineTo(X(B - 1), by + bh - 1); ctx.closePath();
  ctx.fillStyle = "rgba(237, 230, 214, 0.16)"; ctx.fill();
  const stroke = (a, rgb, alpha, lw) => { ctx.beginPath(); for (let i = 0; i < B; i++) (i ? ctx.lineTo : ctx.moveTo).call(ctx, X(i), Y(a[i])); ctx.strokeStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`; ctx.lineWidth = lw; ctx.lineJoin = "round"; ctx.stroke(); };
  const lw = Math.max(1, dpr * 0.75);
  stroke(hist.r, TINT.r, 0.55, lw); stroke(hist.g, TINT.g, 0.55, lw); stroke(hist.b, TINT.b, 0.55, lw);
  stroke(hist.l, IVORY, 0.95, Math.max(1, dpr));
  if (labels) { label(ctx, "dark", X(0) + 4 * dpr, by + 2 * dpr, dpr, "left", "top"); label(ctx, "bright", X(B - 1) - 4 * dpr, by + 2 * dpr, dpr, "right", "top"); }
}
