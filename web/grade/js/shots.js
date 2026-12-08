// shots.js: find the hard cuts in a clip, in the browser. The same rule as Morpho's refine/shots.py (find_cuts):
//   every decoded frame is shrunk to 48 x 27 by a true area average (OpenCV's INTER_AREA, rounded to whole levels),
//   jump[i] = mean absolute difference (all 3 colours, 0..255) between frame i and frame i - 1, jump[0] = 0;
//   frame i starts a new shot when jump[i] >= 14, it is the largest jump among the 6 frames before and the 6 after,
//   and it is more than 2.5 x the median of those neighbours + 4. Shots shorter than 17 frames are merged away
//   (clean_cuts). Slow fades are never found: their jumps are small and spread out.
//
//   detectShots(file, { onProgress, signal }) -> { frames, fps, shots: [{start, end}], method: "browser", cuts, jumps }
//   When the clip cannot be decoded here: { frames, fps, shots: [{start: 0, end: frames}], method: "none", note }.
//   Aborting the signal rejects with an AbortError.
//   Also exported for tests: findCuts(jumps), cleanCuts(cuts, total), shotsOf(cuts, total), areaResize(...).

export const MIN_SHOT = 17;
export const SMALL_W = 48, SMALL_H = 27;

// ------------------------------------------------------------------ the rule (a line-by-line port of shots.py)
export function cleanCuts(cuts, total) {
  const kept = [0];
  for (const cut of [...new Set(cuts.map(c => c | 0))].sort((a, b) => a - b))
    if (cut - kept[kept.length - 1] >= MIN_SHOT && total - cut >= MIN_SHOT) kept.push(cut);
  return kept;
}
export function shotsOf(cuts, total) {
  return cuts.map((start, i) => ({ start, end: i + 1 < cuts.length ? cuts[i + 1] : total }));
}
function median(a) {
  const s = a.slice().sort((x, y) => x - y), n = s.length, m = n >> 1;
  return n % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
/** jumps[0] = 0, jumps[i] = difference between frame i and frame i - 1. Returns the raw cuts (before cleanCuts). */
export function findCuts(jumps) {
  const total = jumps.length, cuts = [];
  for (let i = 1; i < total; i++) {
    const jump = jumps[i];
    if (jump < 14) continue;
    const around = jumps.slice(Math.max(i - 6, 1), i).concat(jumps.slice(i + 1, i + 7));
    if (!around.length || (jump >= Math.max(...around) && jump > 2.5 * median(around) + 4)) cuts.push(i);
  }
  return cuts;
}

// ------------------------------------------------------------------ OpenCV INTER_AREA, exactly
// For each output pixel: the source pixels it covers, with the share of each that falls inside it.
function areaTable(ssize, dsize) {
  const scale = ssize / dsize, out = [];
  for (let d = 0; d < dsize; d++) {
    const list = [];
    if (Number.isInteger(scale)) { for (let k = 0; k < scale; k++) list.push([d * scale + k, 1 / scale]); out.push(list); continue; }
    const f1 = d * scale, f2 = f1 + scale, cell = Math.min(scale, ssize - f1);
    let s1 = Math.ceil(f1), s2 = Math.floor(f2);
    s2 = Math.min(s2, ssize - 1); s1 = Math.min(s1, s2);
    if (s1 - f1 > 1e-3) list.push([s1 - 1, (s1 - f1) / cell]);
    for (let s = s1; s < s2; s++) list.push([s, 1 / cell]);
    if (f2 - s2 > 1e-3) list.push([s2, Math.min(Math.min(f2 - s2, 1), cell) / cell]);
    out.push(list);
  }
  return out;
}
const tables = new Map();
function tablesFor(sw, sh, dw, dh) {
  const k = sw + "x" + sh + ">" + dw + "x" + dh;
  if (!tables.has(k)) {
    const xs = areaTable(sw, dw), ys = areaTable(sh, dh);
    // per source column: [dst, weight] pairs (a column feeds at most 2 outputs)
    const byCol = Array.from({ length: sw }, () => []), byRow = Array.from({ length: sh }, () => []);
    xs.forEach((l, d) => l.forEach(([s, w]) => byCol[s].push(d, w)));
    ys.forEach((l, d) => l.forEach(([s, w]) => byRow[s].push(d, w)));
    tables.set(k, { byCol, byRow });
  }
  return tables.get(k);
}
/** RGBA bytes (sw x sh) -> Float32Array dw*dh*3 of whole levels 0..255, as cv2.resize(INTER_AREA) on uint8 gives. */
export function areaResize(rgba, sw, sh, dw = SMALL_W, dh = SMALL_H) {
  const { byCol, byRow } = tablesFor(sw, sh, dw, dh), acc = new Float64Array(dw * dh * 3), row = new Float64Array(dw * 3);
  for (let y = 0; y < sh; y++) {
    row.fill(0);
    let p = y * sw * 4;
    for (let x = 0; x < sw; x++, p += 4) {
      const c = byCol[x], r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      for (let j = 0; j < c.length; j += 2) { const o = c[j] * 3, w = c[j + 1]; row[o] += r * w; row[o + 1] += g * w; row[o + 2] += b * w; }
    }
    const rr = byRow[y];
    for (let j = 0; j < rr.length; j += 2) { const o = rr[j] * dw * 3, w = rr[j + 1]; for (let i = 0; i < dw * 3; i++) acc[o + i] += row[i] * w; }
  }
  const out = new Float32Array(dw * dh * 3);
  for (let i = 0; i < out.length; i++) out[i] = Math.min(255, Math.max(0, Math.round(acc[i])));
  return out;
}
export function meanAbs(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }

// ------------------------------------------------------------------ decoding (WebCodecs + mp4.js)
let mp4Loading = null;
function loadMP4() {
  if (typeof window === "undefined") return Promise.reject(new Error("no page"));
  if (window.MP4) return Promise.resolve(window.MP4);
  if (!mp4Loading) mp4Loading = new Promise((ok, bad) => {
    const s = document.createElement("script"); s.src = new URL("./mp4.js", import.meta.url).href;
    s.onload = () => (window.MP4 ? ok(window.MP4) : bad(new Error("mp4.js did not load")));
    s.onerror = () => { mp4Loading = null; bad(new Error("mp4.js could not be loaded")); };
    document.head.appendChild(s);
  });
  return mp4Loading;
}
const aborted = () => { try { return new DOMException("The search for cuts was stopped.", "AbortError"); } catch (e) { const x = new Error("stopped"); x.name = "AbortError"; return x; } };

/** Decoded frames in the order they are shown, a few at a time (the old film page's frameSource, with backpressure). */
function frameSource(samples, read, cfg, us) {
  const q = []; let err = null, wake = null, fed = 0, sent = false, flushed = false, closed = false;
  const kick = () => { const w = wake; wake = null; if (w) w(); };
  const dec = new VideoDecoder({ output: f => { if (closed) f.close(); else { q.push(f); kick(); } }, error: e => { err = e; kick(); } });
  dec.configure(cfg); dec.addEventListener("dequeue", kick);
  async function feed() {
    while (fed < samples.length && q.length < 6 && dec.decodeQueueSize < 6) {
      const s = samples[fed++], data = await read(s.o, s.s); if (closed || err) return;
      dec.decode(new EncodedVideoChunk({ type: s.k ? "key" : "delta", timestamp: us(s.cts), duration: us(s.d), data }));
    }
    if (fed === samples.length && !sent) { sent = true; dec.flush().then(() => { flushed = true; kick(); }, e => { err = err || e; kick(); }); }
  }
  return {
    async next() { for (;;) { if (err) throw err; if (q.length) return q.shift(); if (flushed) return null; await feed(); if (q.length || err || flushed) continue; await new Promise(r => { wake = r; }); } },
    close() { closed = true; for (const f of q) f.close(); q.length = 0; try { dec.close(); } catch (e) { /* */ } },
  };
}

export async function detectShots(file, { onProgress, signal } = {}) {
  let frames = 0, fps = 24;
  const none = note => ({ frames, fps, shots: [{ start: 0, end: Math.max(1, frames) }], method: "none", note });
  if (signal && signal.aborted) throw aborted();
  if (!file || typeof file.slice !== "function") return none("There is no clip to look at.");
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return none("This browser cannot read a clip frame by frame, so the cuts were not looked for. A current Chrome or Edge can.");
  let MP4; try { MP4 = await loadMP4(); } catch (e) { return none("A part of this page did not load, so the cuts were not looked for."); }
  const read = async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer());
  let mp4; try { mp4 = await MP4.parse(read, file.size); }
  catch (e) { return none(e && e.code === "NOT_MP4" ? "Only MP4 and MOV clips can be searched for cuts here." : "This clip could not be read, so the cuts were not looked for."); }
  const vt = mp4.tracks.find(t => t.kind === "video" && t.samples.length);
  if (!vt) return none("This file has no picture in it.");
  const auds = mp4.tracks.filter(t => t.kind === "audio" && t.samples.length && t.stsd);
  const pl = MP4.plan(vt, auds, mp4.movieTimescale), ts = vt.timescale, us = t => Math.round(t * 1e6 / ts);
  const shown = vt.samples.filter(s => s.cts + s.d > pl.t0);
  let end = 0; for (const s of shown) end = Math.max(end, s.cts + s.d);
  frames = shown.length;
  fps = Math.max(1, Math.min(240, frames * ts / Math.max(1, end - pl.t0)));
  if (!frames) return none("This clip has no frames.");
  if (!vt.codec) return none("This clip's picture format cannot be read frame by frame in a browser, so the cuts were not looked for.");
  const cfg = { codec: vt.codec.codec }; if (vt.codec.description) cfg.description = vt.codec.description;
  const sup = await VideoDecoder.isConfigSupported(cfg).catch(() => null);
  if (!sup || !sup.supported) return none("This browser cannot decode this clip's picture format, so the cuts were not looked for.");
  const keep = new Set(shown.map(s => us(s.cts))), t0us = us(pl.t0);   // pictures before the clip's start (edit list) are decoded, not counted

  let src = frameSource(vt.samples, read, cfg, us), soft = false;
  let canvas = null, g = null, before = null, n = 0, lastTick = 0;
  const jumps = [0];
  try {
    for (;;) {
      if (signal && signal.aborted) throw aborted();
      let f;
      try { f = await src.next(); }
      catch (e) {
        // Measured: Chrome's hardware decoder fails at once on some clips (VP9 with an odd size) that its software decoder reads.
        if (n === 0 && !soft) { soft = true; src.close(); src = frameSource(vt.samples, read, Object.assign({}, cfg, { hardwareAcceleration: "prefer-software" }), us); continue; }
        throw e;
      }
      if (!f) break;
      try {
        if (f.timestamp + (f.duration || 0) <= t0us && !keep.has(f.timestamp)) continue;
        let w = f.displayWidth, h = f.displayHeight;
        while (w > 2048) { w = Math.round(w / 2); h = Math.round(h / 2); }   // 4K: halve first (still far above 48 x 27)
        if (!canvas || canvas.width !== w || canvas.height !== h) {
          canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
          g = canvas.getContext("2d", { willReadFrequently: true });
          g.imageSmoothingQuality = "high";
        }
        g.drawImage(f, 0, 0, w, h);
        const small = areaResize(g.getImageData(0, 0, w, h).data, w, h);
        if (before) jumps.push(meanAbs(small, before));
        before = small; n++;
      } finally { f.close(); }
      const now = Date.now();
      if (onProgress && now - lastTick > 100) { lastTick = now; try { onProgress(Math.min(1, n / frames)); } catch (e) { /* */ } }
      if (n % 8 === 0) await new Promise(r => setTimeout(r, 0));   // let the page breathe
    }
  } catch (e) {
    if (e && e.name === "AbortError") throw e;
    if (n < 2) return none("This clip could not be decoded here, so the cuts were not looked for.");
    // decoded part of it: use what was read, and say so
    const cuts = cleanCuts(findCuts(jumps), n);
    return { frames, fps, shots: shotsOf(cuts, frames), method: "browser", cuts, jumps, note: "Only the first " + n + " frames could be read, so later cuts may be missing." };
  } finally { src.close(); }
  if (onProgress) try { onProgress(1); } catch (e) { /* */ }
  const total = before ? jumps.length : 0;
  const cuts = cleanCuts(findCuts(jumps), total);
  const shots = shotsOf(cuts, total);
  // the page counts frames from the file's index; Morpho counts decoded frames. They agree for normal clips.
  if (shots.length && total !== frames) shots[shots.length - 1].end = frames;
  return { frames, fps, shots, method: "browser", cuts, jumps, decoded: total };
}
