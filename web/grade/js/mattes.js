// mattes.js: the masks and distances the AI made, read from their bundle files and handed to the engine frame by frame.
// The same prepareFrame() feeds the picture on screen and Save video, so the two cannot disagree. No DOM: it also loads in Node.
//
// A bundle (written by the hub, grade/mattes.py) is one file named by its sha256:
//   "CRMATTE1" (8 bytes) | uint32 LE header length | header JSON | frame table | data
//   header {v:1, kind:"mask"|"depth", width, height, frames, fps, format:"u8"|"f16", predictor:"up", clip:{name,frames,width,height},
//           covers:[[s,e],...], boxes:[[x0,y0,x1,y1]|null per frame], made:{model,seconds,date}, norm?}
//   frame table: frames x (uint32 LE offset, uint32 LE length), offsets from the start of the data; a length of 0, or a stream that
//   inflates to 0 bytes (what the hub writes), = an empty frame
//   data per frame: zlib (deflate) of the rows after an "up" predictor: each value minus the one above it, wrapping (u8 values for
//   "u8", u16 values, little endian, for "f16"). An empty frame is all zero (nothing selected; distance 0).
//
//   parseBundle(arrayBuffer)                      -> bundle {header, table, data}   (throws an Error with .plain on a bad file)
//   decodeFrame(bundle, i)                        -> Promise<{width, height, format, data: Uint8Array | Uint16Array, box}>
//   createMattes({fetchBundle, keep})             -> the page's matte store:
//     .setProject(project, clip)                  the project's mattes map and the clip on screen (for the clip check)
//     .partState(thing)                           "none" | "ok" | "other-clip" | "missing" | "loading" | "failed"
//     .prepareFrame(engine, look, frame, {playing}) feeds every AI part of this look (and the distances) for this frame
//     .ensure(look | looks[])                     loads every bundle these looks need -> {ok, failed: [thing names]}
//     .setPending(thingId, frame | null)          a mask shown while clicking (before it is followed through the shot)
//     .forget()                                   drops every cached frame
import { matteFits, fxInUse } from "./look.js";

export const MAGIC = "CRMATTE1";
const plain = (m, d) => { const e = new Error(d || m); e.plain = m; return e; };

/** ArrayBuffer of a bundle -> {header, table: Uint32Array (offset, length pairs), data: Uint8Array}. */
export function parseBundle(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.length < 12) throw plain("This mask file is empty or cut short.");
  for (let i = 0; i < 8; i++) if (u8[i] !== MAGIC.charCodeAt(i)) throw plain("This is not a mask file.");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength), hl = dv.getUint32(8, true);
  if (12 + hl > u8.length) throw plain("This mask file is cut short.");
  let header;
  try { header = JSON.parse(new TextDecoder().decode(u8.subarray(12, 12 + hl))); } catch (e) { throw plain("This mask file could not be read.", "header: " + e.message); }
  const n = header.frames | 0, w = header.width | 0, h = header.height | 0;
  if (!(n > 0 && w > 0 && h > 0)) throw plain("This mask file has no frames.");
  if (header.format !== "u8" && header.format !== "f16") throw plain("This mask file is of a kind this page does not know.");
  const t0 = 12 + hl, t1 = t0 + n * 8;
  if (t1 > u8.length) throw plain("This mask file is cut short.");
  const table = new Uint32Array(n * 2);
  for (let i = 0; i < n * 2; i++) table[i] = dv.getUint32(t0 + i * 4, true);
  const data = u8.subarray(t1);
  for (let i = 0; i < n; i++) if (table[i * 2 + 1] && table[i * 2] + table[i * 2 + 1] > data.length) throw plain("This mask file is cut short.");
  return { header, table, data };
}

/** zlib bytes -> bytes (DecompressionStream "deflate" is the zlib format). */
export async function inflate(bytes) {
  const ds = new DecompressionStream("deflate");
  const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}

/** Undo the "up" predictor in place (each row had the row above taken away, wrapping). */
export function unpredict(a, w, h) {
  for (let y = 1; y < h; y++) { const o = y * w, p = o - w; for (let x = 0; x < w; x++) a[o + x] += a[p + x]; }   // typed arrays wrap
  return a;
}

const zeros = new Map();   // "w x h x fmt" -> a shared empty frame
function emptyFrame(H) {
  const k = H.width + "x" + H.height + H.format;
  if (!zeros.has(k)) zeros.set(k, H.format === "f16" ? new Uint16Array(H.width * H.height) : new Uint8Array(H.width * H.height));
  return zeros.get(k);
}

/** One frame of a bundle -> {width, height, format, data, box}. Frames past the end are empty. */
export async function decodeFrame(B, i) {
  const H = B.header, w = H.width, h = H.height, box = Array.isArray(H.boxes) ? H.boxes[i] || null : null;
  const off = i >= 0 && i < H.frames ? B.table[i * 2] : 0, len = i >= 0 && i < H.frames ? B.table[i * 2 + 1] : 0;
  if (!len) return { width: w, height: h, format: H.format, data: emptyFrame(H), box: null, empty: true };
  const raw = await inflate(B.data.subarray(off, off + len));
  if (!raw.length) return { width: w, height: h, format: H.format, data: emptyFrame(H), box: null, empty: true };   // a stream of 0 bytes: not covered
  const need = w * h * (H.format === "f16" ? 2 : 1);
  if (raw.length < need) throw plain("A frame of this mask file is damaged.");
  let a;
  if (H.format === "f16") { const c = new Uint8Array(need); c.set(raw.subarray(0, need)); a = new Uint16Array(c.buffer); }   // little endian, as every PC
  else a = raw.length === need ? raw : raw.slice(0, need);
  if ((H.predictor || "up") === "up") unpredict(a, w, h);
  return { width: w, height: h, format: H.format, data: a, box };
}

const covered = (m, f) => !m.covers || !m.covers.length || m.covers.some(r => f >= r[0] && f < r[1]);
export const DEPTH_KEY = "m-depth";

/** float16 bits -> number */
export function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 5.960464477539063e-8;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * Math.pow(2, e - 15);
}
/** How far a part sits on one frame: the q-th share (0..1) of the farness of the pixels inside its mask (mask > half).
 *  mask: a u8 frame, depth: an f16 (or u8) frame; they may differ in size. null when the mask is empty. */
export function farnessUnder(mask, depth, q = 0.8) {
  if (!mask || !depth || !mask.data || !depth.data) return null;
  const dw = depth.width, dh = depth.height, mw = mask.width, mh = mask.height, hist = new Uint32Array(256), f16 = depth.format === "f16";
  const step = Math.max(1, Math.round(Math.sqrt(dw * dh / 40000)));   // about 40 000 samples at most
  let n = 0;
  for (let y = 0; y < dh; y += step) {
    const my = Math.min(mh - 1, Math.floor((y + 0.5) * mh / dh));
    for (let x = 0; x < dw; x += step) {
      const mx = Math.min(mw - 1, Math.floor((x + 0.5) * mw / dw));
      if (mask.data[my * mw + mx] < 128) continue;
      const v = f16 ? halfToFloat(depth.data[y * dw + x]) : depth.data[y * dw + x] / 255;
      hist[Math.max(0, Math.min(255, Math.round((Number.isFinite(v) ? v : 0) * 255)))]++; n++;
    }
  }
  if (!n) return null;
  const want = q * (n - 1); let acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > want) return i / 255; }
  return 1;
}
/** number -> float16 bits (round to nearest; enough for distances 0..1) */
export function floatToHalf(v) {
  if (!(v > 0)) return 0;
  if (v >= 65504) return 0x7bff;
  let e = Math.floor(Math.log2(v)), m = v / Math.pow(2, e) - 1;
  if (e < -14) return Math.round(v / 5.960464477539063e-8) & 0x3ff;   // tiny: subnormal
  let mm = Math.round(m * 1024); if (mm === 1024) { mm = 0; e++; }
  return ((e + 15) << 10) | mm;
}
const HALF = new Float32Array(65536); for (let i = 0; i < 65536; i++) HALF[i] = halfToFloat(i);

// ---- Steady distances (owner, 9 Dec: "when the shot moves the grading sweeps").
// The AI works out each frame's distances on its own, so a still desk reads 0.22 on one frame and 0.36 on another; a line at a
// fixed distance (By distance, Near and far, where the fog starts) then slides over still things. Fix: per shot, the median of
// every sample point over the shot's frames is the reference; each frame gets the scale and offset (a, b) that best puts its
// samples on that reference, fitted robustly so things that really move (a person walking in) do not count; the (a, b) are then
// smoothed over 9 frames so they do not jump. Every depth frame handed out (screen, Save video, picking) is a*d + b, clamped.
/** samples: Float32Array[] (one per frame, same points; null = no data). -> [{a, b}] per frame */
export function steadyFit(samples) {
  const n = samples.length, keep = samples.map(s => !!s), live = samples.filter(Boolean);
  const out = samples.map(() => ({ a: 1, b: 0 }));
  if (live.length < 3) return out;
  const P = live[0].length, ref = new Float32Array(P), col = new Float32Array(live.length);
  for (let p = 0; p < P; p++) { for (let j = 0; j < live.length; j++) col[j] = live[j][p]; ref[p] = col.slice().sort()[live.length >> 1]; }
  const raw = out.map(() => null);
  for (let i = 0; i < n; i++) {
    const s = samples[i]; if (!s) continue;
    let a = 1, b = 0, lim = 0.15;
    for (let it = 0; it < 4; it++) {
      let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0; const res = [];
      for (let p = 0; p < P; p++) {
        const r = a * s[p] + b - ref[p]; res.push(Math.abs(r));
        if (Math.abs(r) > lim) continue;
        const w = 1 - (r / lim) * (r / lim);   // Tukey: points that disagree a lot count for little
        sw += w; sx += w * s[p]; sy += w * ref[p]; sxx += w * s[p] * s[p]; sxy += w * s[p] * ref[p];
      }
      const den = sw * sxx - sx * sx;
      if (sw < P * 0.2 || Math.abs(den) < 1e-9) break;
      a = (sw * sxy - sx * sy) / den; b = (sy - a * sx) / sw;
      res.sort((x, y) => x - y); lim = Math.max(0.03, Math.min(0.2, 3 * 1.4826 * res[res.length >> 1]));
    }
    a = Math.min(1.5, Math.max(0.67, a)); b = Math.min(0.35, Math.max(-0.35, b));
    raw[i] = { a, b };
  }
  for (let i = 0; i < n; i++) {   // smooth over 9 frames (frames without data are skipped)
    if (!raw[i]) continue;
    let sa = 0, sb = 0, c = 0;
    for (let k = Math.max(0, i - 4); k <= Math.min(n - 1, i + 4); k++) if (raw[k]) { sa += raw[k].a; sb += raw[k].b; c++; }
    out[i] = { a: sa / c, b: sb / c };
  }
  return out;
}
/** Points spread over a frame (about 2 000): one sample list per frame of a depth bundle, null for empty frames. */
function sampleFrame(v, step) {
  if (!v || v.empty) return null;
  const w = v.width, h = v.height, out = [];
  for (let y = step >> 1; y < h; y += step) for (let x = step >> 1; x < w; x += step) out.push(v.format === "f16" ? HALF[v.data[y * w + x]] : v.data[y * w + x] / 255);
  return Float32Array.from(out, x => (Number.isFinite(x) ? x : 0));
}
/** A whole depth bundle -> its steady table [{a, b}] per frame, fitted shot by shot (header.norm[].shot, else the whole clip). */
export async function steadyTable(B) {
  const H = B.header, n = H.frames | 0, step = Math.max(2, Math.round(Math.sqrt(H.width * H.height / 2000)));
  const samples = new Array(n).fill(null);
  for (let i = 0; i < n; i++) samples[i] = sampleFrame(await decodeFrame(B, i), step);
  const shots = Array.isArray(H.norm) && H.norm.some(x => Array.isArray(x.shot)) ? H.norm.map(x => x.shot).filter(Array.isArray) : [[0, n]];
  const table = new Array(n).fill(null).map(() => ({ a: 1, b: 0 }));
  for (const [s, e] of shots) { const fit = steadyFit(samples.slice(s, Math.min(n, e))); fit.forEach((v, k) => { table[s + k] = v; }); }
  return table;
}
/** A decoded depth frame with its steady scale and offset applied (a new frame; the cached raw one is not touched). */
export function applySteady(v, ab) {
  if (!v || v.empty || !ab || (ab.a === 1 && ab.b === 0) || v.format !== "f16") return v;
  const d = new Uint16Array(v.data.length), src = v.data, { a, b } = ab;
  for (let i = 0; i < d.length; i++) { const x = a * HALF[src[i]] + b; d[i] = floatToHalf(x < 0 ? 0 : x > 1 ? 1 : x); }
  return Object.assign({}, v, { data: d, steady: ab });
}

const aiRef = t => t && t.mask && (t.mask.type === "ai" || t.mask.type === "depth") ? t.mask.ref : "";
/** Effects of the whole shot that read the shot's distances (fog and haze are checked on their own). */
export function needsDepth(L) {
  if (!L) return false;
  return !!((L.blur && L.blur.on && L.blur.amount > 0) || (L.nf && L.nf.on && fxInUse(L, "nearfar")));
}

/** The page's store of bundles and decoded frames. fetchBundle(digest) -> ArrayBuffer (rejects when it cannot). */
export function createMattes({ fetchBundle, keep = 48 } = {}) {
  let mattes = {}, clip = null;
  const bundles = new Map();   // digest -> {state: "loading"|"ok"|"failed", promise, B, error}
  const frames = new Map();    // digest -> Map(frame -> decoded) in least-recently-used order
  const pending = new Map();   // thing id -> a frame shown while clicking
  const inflight = new Map();  // digest:frame -> promise
  let seq = 0;
  const EMPTY = { width: 1, height: 1, format: "u8", data: new Uint8Array(1), empty: true };

  function load(digest) {
    let b = bundles.get(digest);
    if (b && b.state !== "failed") return b.promise;
    b = { state: "loading", B: null, error: "" };
    b.promise = (async () => {
      try { const buf = await fetchBundle(digest); b.B = parseBundle(buf); b.state = "ok"; return b.B; }
      catch (e) { b.state = "failed"; b.error = (e && (e.plain || e.message)) || String(e); return null; }
    })();
    bundles.set(digest, b);
    return b.promise;
  }
  function cached(digest, f) { const m = frames.get(digest); if (!m || !m.has(f)) return null; const v = m.get(f); m.delete(f); m.set(f, v); return v; }
  function put(digest, f, v) {
    let m = frames.get(digest); if (!m) frames.set(digest, (m = new Map()));
    m.set(f, v); while (m.size > keep) m.delete(m.keys().next().value);
  }
  async function frame(digest, f) {
    const c = cached(digest, f); if (c) return c;
    const k = digest + ":" + f; if (inflight.has(k)) return inflight.get(k);
    const p = (async () => {
      const B = await load(digest); if (!B) return null;
      let v = await decodeFrame(B, f);
      if (B.header.kind === "depth" && B.header.format === "f16") {   // distances: steadied (steadyTable), worked out once per bundle
        const b = bundles.get(digest);
        if (b && !b.steady) b.steady = steadyTable(B).catch(e => { console.warn("[mattes] steady", e); return null; });
        const T = b && await b.steady; if (T) v = applySteady(v, T[f]);
      }
      put(digest, f, v); return v;
    })()
      .catch(e => { console.warn("[mattes] frame", f, e); return null; }).finally(() => inflight.delete(k));
    inflight.set(k, p); return p;
  }
  function prefetch(digest, from, n) { for (let f = from; f < from + n; f++) if (!cached(digest, f) && !inflight.has(digest + ":" + f)) frame(digest, f); }
  /** The mattes map entry a part points at, when it is usable on this clip. */
  function entryOf(t) { const ref = aiRef(t); const m = ref && mattes[ref]; return m && matteFits(m, clip) ? m : null; }

  const api = {
    get mattes() { return mattes; },
    setProject(P, c) { mattes = (P && P.mattes) || {}; clip = c || (P && P.clip) || null; },
    /** "none" (no AI mask) | "ok" | "other-clip" | "missing" | "loading" | "failed" */
    partState(t) {
      const ref = aiRef(t); if (!t || !t.mask || !(t.mask.type === "ai" || t.mask.type === "depth")) return "none";
      if (pending.has(t.id)) return "ok";
      const m = ref && mattes[ref]; if (!m) return "missing";
      if (!matteFits(m, clip)) return "other-clip";
      const b = bundles.get(m.ref); if (!b) return "loading";
      return b.state;
    },
    /** The depth entry of this clip, when there is one. */
    depth() { const m = mattes[DEPTH_KEY]; return m && matteFits(m, clip) ? m : null; },
    setPending(id, f) { if (f) pending.set(id, f); else pending.delete(id); },
    hasPending(id) { return pending.has(id); },
    /** Every bundle these looks use, loaded. -> {ok, failed: [part names]} */
    async ensure(looks) {
      const list = (Array.isArray(looks) ? looks : [looks]).filter(Boolean), failed = [];
      for (const L of list) for (const t of L.things || []) {
        if (!t.on) continue;
        const m = entryOf(t); if (!m) continue;   // another clip or no mask: no effect by design, not "not loaded"
        if (!(await load(m.ref))) failed.push(t.name || "A part");
      }
      if (list.some(L => (L.air && L.air.on && (L.air.fog > 0 || L.air.haze > 0)) || needsDepth(L))) { const d = api.depth(); if (d && !(await load(d.ref))) failed.push("The distances"); }
      return { ok: !failed.length, failed: [...new Set(failed)] };
    },
    /** Feeds the engine with this frame's masks and distances for the look. Same call for the screen and for Save video. */
    async prepareFrame(engine, look, f, { playing = false, depth = false } = {}) {
      if (!engine || typeof engine.setMatteFrame !== "function") return;
      const my = ++seq, jobs = [], got = new Map();   // thing id -> its mask frame (for "Behind this")
      const set = (id, v, extra) => { if (my === seq) engine.setMatteFrame(id, v, extra); };   // a later call wins: no old frame lands late
      let wantDepth = depth || !!(look && look.air && look.air.on && (look.air.fog > 0 || look.air.haze > 0)) || needsDepth(look);
      const things = (look && look.things) || [], behind = [];
      for (const t of things) {
        if (!t.mask || !(t.mask.type === "ai" || t.mask.type === "depth")) continue;
        if (t.mask.type === "depth") { wantDepth = true; if (t.behind && entryOf(t)) behind.push(t); else set(t.id, entryOf(t) ? "depth" : null); continue; }
        if (pending.has(t.id)) { got.set(t.id, pending.get(t.id)); set(t.id, pending.get(t.id)); continue; }
        const m = entryOf(t);
        if (!m) { set(t.id, null); continue; }   // another clip or missing: this part has no effect
        if (!covered(m, f)) { set(t.id, EMPTY); continue; }   // not in this shot: nothing selected
        jobs.push(frame(m.ref, f).then(v => { got.set(t.id, v || null); set(t.id, v || null); if (playing) prefetch(m.ref, f + 1, 12); }));
      }
      let depthFrame = null;
      if (typeof engine.setDepthFrame === "function") {
        const d = wantDepth ? api.depth() : null;
        if (!d || !covered(d, f)) engine.setDepthFrame(null);
        else jobs.push(frame(d.ref, f).then(v => { depthFrame = v; if (my === seq) engine.setDepthFrame(v || null); if (playing) prefetch(d.ref, f + 1, 12); }));
      }
      await Promise.all(jobs);
      // "Behind this": everything farther than the part it is behind, measured on this very frame
      for (const t of behind) set(t.id, "depth", { near: farnessUnder(got.get(t.behind), depthFrame, 0.8) ?? undefined });
    },
    /** How far a clicked part sits on frame f (0 near .. 1 far), or null when its mask or the distances are not here. */
    async farnessOf(look, id, f) {
      const t = ((look && look.things) || []).find(x => x.id === id), d = api.depth();
      if (!t || !d || !covered(d, f)) return null;
      const m = pending.has(id) ? null : entryOf(t);
      const mf = pending.has(id) ? pending.get(id) : m && covered(m, f) ? await frame(m.ref, f) : null;
      return farnessUnder(mf, await frame(d.ref, f), 0.5);
    },
    /** How far the thing at (x, y) (0..1 of the picture, top left 0) is on frame f: 0 near .. 1 far (the median of a small
     *  square, so one stray pixel does not decide), or null when the shot has no distances. For "Pick focus on the picture". */
    async depthAt(f, x, y) {
      const d = api.depth(); if (!d || !covered(d, f)) return null;
      const fr = await frame(d.ref, f); if (!fr || !fr.data || fr.empty) return null;
      const W = fr.width, H = fr.height, cx = Math.round(x * (W - 1)), cy = Math.round(y * (H - 1)), r = Math.max(1, Math.round(W / 200)), v = [];
      for (let yy = cy - r; yy <= cy + r; yy++) for (let xx = cx - r; xx <= cx + r; xx++) {
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const a = fr.data[yy * W + xx], n = fr.format === "f16" ? halfToFloat(a) : a / 255; if (Number.isFinite(n)) v.push(Math.max(0, Math.min(1, n)));
      }
      if (!v.length) return null; v.sort((a, b) => a - b); return v[v.length >> 1];
    },
    /** How much a clicked part takes at (x, y) (0..1 of the picture) on frame f: 0..1, or null when its mask is not here. */
    async valueAt(look, id, f, x, y) {
      const t = ((look && look.things) || []).find(z => z.id === id);
      if (!t || !t.mask || t.mask.type !== "ai") return null;
      let mf = pending.get(id) || null;
      if (!mf) { const m = entryOf(t); if (!m) return null; if (!covered(m, f)) return 0; mf = await frame(m.ref, f); }
      if (!mf || !mf.data) return null;
      if (mf.empty) return 0;
      const px = Math.min(mf.width - 1, Math.max(0, Math.floor(x * mf.width))), py = Math.min(mf.height - 1, Math.max(0, Math.floor(y * mf.height)));
      return mf.data[py * mf.width + px] / 255;
    },
    forget() { frames.clear(); },
    bundleState(digest) { const b = bundles.get(digest); return b ? b.state : ""; },
    load,
  };
  return api;
}
