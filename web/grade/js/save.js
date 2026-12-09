// save.js: Save video. Every frame of the clip is decoded (WebCodecs), put through the engine with the look of that frame,
// and encoded to H.264 (or HEVC) in an MP4 at the clip's own size and frame times. The clip's sound is copied as it is.
// A port of the old film page's saveVideo (encoder choice, quantizer controller, warm-up, audio copy, MP4 writer: mp4.js).
//
//   saveVideo({ file, engine, lookFor: frame => look, name, handle, onProgress: ({frame, total}) => {}, signal, blob, prepare })
//   prepare: async (frame, look) => {} is awaited right before each frame goes through the engine (masks from files are fed
//   to the engine there, by the same mattes.js call the screen uses).
//     -> { ok, name, bytes, width, height, frames, fps, codec, mode, qp, sound, seconds, blob? } | { ok:false, error, cancelled? }
//   blob: true keeps the file in memory and returns it (no "Save as" window, no download). For tests.
//   clipInfo(file) -> { frames, fps, width, height, seconds, audio, codec, hdr, transfer, turned }
//     hdr: true when the clip is HDR (PQ or HLG), read from the colour box and, failing that, from the first decoded frame.
//     This version grades in normal (SDR) colour only, so the page should warn. transfer: "pq" | "hlg" | "sdr" | "".
//     width / height are the size as shown; turned: 0, 90, 180 or 270 when the clip is stored sideways (phones).
// Only one Save video runs at a time per engine: a second call while one runs returns {ok:false} at once.

let mp4Loading = null;
/** mp4.js is a classic script (global MP4); load it next to this module if the page has not. */
export function loadMP4() {
  if (typeof window !== "undefined" && window.MP4) return Promise.resolve(window.MP4);
  if (!mp4Loading) mp4Loading = new Promise((ok, bad) => {
    const s = document.createElement("script"); s.src = new URL("./mp4.js", import.meta.url).href;
    s.onload = () => (window.MP4 ? ok(window.MP4) : bad(new Error("mp4.js did not load"))); s.onerror = () => { mp4Loading = null; bad(new Error("mp4.js could not be loaded")); };
    document.head.appendChild(s);
  });
  return mp4Loading;
}

const tick = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); });
const reader = file => async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer());
const plain = m => { const e = new Error(m); e.plain = m; return e; };

async function openClip(file) {
  if (!file || typeof file.slice !== "function") throw plain("There is no clip to read.");
  const MP4 = await loadMP4();
  const read = reader(file);
  let mp4;
  try { mp4 = await MP4.parse(read, file.size); }
  catch (e) { throw plain(e.code === "NOT_MP4" ? "This file is not an MP4 or MOV clip, and those are the two kinds that can be saved." : "This clip could not be read (" + e.message + ")."); }
  const vt = mp4.tracks.find(t => t.kind === "video" && t.samples.length);
  if (!vt) throw plain("This file has no picture in it.");
  const auds = mp4.tracks.filter(t => t.kind === "audio" && t.samples.length && t.stsd);
  const pl = MP4.plan(vt, auds, mp4.movieTimescale), ts = vt.timescale;
  const shown = vt.samples.filter(s => s.cts + s.d > pl.t0), total = shown.length;
  if (!total) throw plain("This clip has no frames.");
  let lastS = shown[0], end = 0; for (const s of shown) { if (s.cts > lastS.cts) lastS = s; end = Math.max(end, s.cts + s.d); }
  const fps = Math.max(1, Math.min(240, total * ts / Math.max(1, end - pl.t0)));
  return { MP4, mp4, read, vt, auds, pl, ts, shown, total, lastS, fps, seconds: (end - pl.t0) / ts };
}

/** What the clip is: frames, frame rate, size, length, sound. Rejects with an Error whose .plain is one sentence. */
export async function clipInfo(file) {
  const c = await openClip(file);
  const w = Math.round(c.vt.width) || c.vt.codedWidth || 0, h = Math.round(c.vt.height) || c.vt.codedHeight || 0;
  const transfer = await transferOf(c), turn = turnOf(c.vt), side = turn && turn[0] === 0;
  return { frames: c.total, fps: c.fps, width: side ? h : w, height: side ? w : h, turned: turnDeg(turn), seconds: c.seconds, audio: c.auds.length > 0, codec: c.vt.codec ? c.vt.codec.codec : c.vt.entryType,
    hdr: transfer === "pq" || transfer === "hlg", transfer };
}
// "pq" | "hlg" | "sdr" | "" (unknown). The colour box first (cheap); if it is missing, the colour tags inside the video stream,
// which the browser's decoder reports on the first picture.
const TRC = { 16: "pq", 18: "hlg" };
// the [a, b, c, d] of a quarter-turn display matrix (clips stored sideways), or null when the clip is stored upright
function turnOf(vt) {
  const m = vt.matrix; if (!m || m.length < 36) return null;
  const dv = new DataView(m.buffer, m.byteOffset, 36), v = [0, 1, 3, 4].map(k => dv.getInt32(k * 4) / 65536);
  return v.every(x => x === 0 || Math.abs(x) === 1) && !(v[0] === 1 && v[1] === 0 && v[2] === 0 && v[3] === 1) && Math.abs(v[0] * v[3] - v[1] * v[2]) === 1 ? v : null;
}
const turnDeg = t => !t ? 0 : t[0] === -1 ? 180 : t[1] === 1 ? 90 : t[1] === -1 ? 270 : 0;   // clockwise, as shown
async function transferOf(c) {
  const k = c.vt.colr;
  if (k && k.transfer) return TRC[k.transfer] || "sdr";
  if (!c.vt.codec || typeof VideoDecoder === "undefined") return "";
  const s = c.vt.samples.find(x => x.k) || c.vt.samples[0]; let out = "", dec = null;
  try {
    const cfg = { codec: c.vt.codec.codec }; if (c.vt.codec.description) cfg.description = c.vt.codec.description;
    const sup = await VideoDecoder.isConfigSupported(cfg); if (!sup.supported) return "";
    dec = new VideoDecoder({ output: f => { const t = f.colorSpace && f.colorSpace.transfer; if (!out) out = t === "pq" || t === "hlg" ? t : "sdr"; f.close(); }, error: () => { } });
    dec.configure(cfg); dec.decode(new EncodedVideoChunk({ type: "key", timestamp: 0, data: await c.read(s.o, s.s) }));
    await Promise.race([dec.flush(), new Promise(r => setTimeout(r, 3000))]);
  } catch (e) { } finally { try { if (dec && dec.state !== "closed") dec.close(); } catch (e) { } }
  return out;
}

// Label a decoded frame with the colour space the screen used for the same clip (see engine.previewColorSpace), so the saved
// file has the colours the person saw. Only frames whose planes can be copied; others pass unchanged.
async function relabel(vf, cs) {
  if (!cs || !vf.format) return vf;
  const c = vf.colorSpace;
  if (c.matrix === cs.matrix && c.fullRange === cs.fullRange && c.primaries === cs.primaries && c.transfer === cs.transfer) return vf;
  const buf = new Uint8Array(vf.allocationSize()), layout = await vf.copyTo(buf), r = vf.visibleRect;
  // copyTo copies the visible part only, so the new frame is exactly that size
  const nf = new VideoFrame(buf, { format: vf.format, codedWidth: r.width, codedHeight: r.height,
    displayWidth: vf.displayWidth, displayHeight: vf.displayHeight, timestamp: vf.timestamp, duration: vf.duration || undefined, layout, colorSpace: cs });
  vf.close(); return nf;
}
const running = new WeakSet();

// the lowest H.264 level that fits this picture size, speed and bitrate (High profile limits)
function avcLevel(w, h, fps, bps) {
  const fsz = Math.ceil(w / 16) * Math.ceil(h / 16), mb = fsz * fps;
  for (const [l, mbps, mfs, kb] of [[31, 108000, 3600, 17500], [32, 216000, 5120, 25000], [40, 245760, 8192, 25000], [42, 522240, 8704, 62500], [50, 589824, 22080, 168750], [51, 983040, 36864, 300000], [52, 2073600, 36864, 300000], [60, 4177920, 139264, 300000], [62, 16711680, 139264, 1000000]])
    if (mb <= mbps && fsz <= mfs && bps / 1000 <= kb) return l;
  return 62;
}
async function pickEncoder(w, h, fps, bps, only) {
  const lv = avcLevel(w, h, fps, bps).toString(16).padStart(2, "0"), px = w * h, hl = px <= 2228224 ? 123 : px <= 8912896 ? 153 : 183;
  // Two ways to drive the encoder, best first:
  // "quantizer": we set the quality of every frame ourselves, so the first frame is as good as the last.
  // "constant":  the encoder's own bitrate control. Measured (RTX, Chrome 156) it spends almost nothing on the first
  //              8 frames, which wipes the grain at the start of a clip, so saveVideo() warms it up first.
  const base = { width: w, height: h, bitrate: bps, framerate: fps, latencyMode: "quality" };
  for (const [codec, type] of [["avc1.6400" + lv, "avc1"], ["avc1.4d00" + lv, "avc1"], ["avc1.42e0" + lv, "avc1"], ["hvc1.1.6.L" + hl + ".B0", "hvc1"]])
    for (const mode of only ? [only] : ["quantizer", "constant"]) {
      const c = Object.assign({ codec, bitrateMode: mode }, base, type === "avc1" ? { avc: { format: "avc" } } : { hevc: { format: "hevc" } });
      try { const r = await VideoEncoder.isConfigSupported(c); if (r.supported) return { config: c, type, mode }; } catch (e) { }
    }
  return null;
}
// decoded frames of the picture track, in the order they are shown, a few at a time
function frameSource(vt, read, cfg, us) {
  const q = [], S2 = vt.samples; let err = null, wake = null, fed = 0, sent = false, flushed = false, closed = false;
  const kick = () => { const w = wake; wake = null; if (w) w(); };
  const dec = new VideoDecoder({ output: f => { if (closed) f.close(); else { q.push(f); kick(); } }, error: e => { err = e; kick(); } });
  dec.configure(cfg); dec.addEventListener("dequeue", kick);
  async function feed() {
    while (fed < S2.length && q.length < 6 && dec.decodeQueueSize < 6) {
      const s = S2[fed++], data = await read(s.o, s.s); if (closed || err) return;
      dec.decode(new EncodedVideoChunk({ type: s.k ? "key" : "delta", timestamp: us(s.cts), duration: us(s.d), data }));
    }
    if (fed === S2.length && !sent) { sent = true; dec.flush().then(() => { flushed = true; kick(); }, e => { err = err || e; kick(); }); }
  }
  return {
    async next() { for (;;) { if (err) throw err; if (q.length) return q.shift(); if (flushed) return null; await feed(); if (q.length || err || flushed) continue; await new Promise(r => { wake = r; }); } },
    close() { closed = true; for (const f of q) f.close(); q.length = 0; try { dec.close(); } catch (e) { } },
  };
}

export async function saveVideo({ file, engine, lookFor, name, handle, onProgress, signal, blob: keepBlob, qp: fixedQp, mode: onlyMode, bpp, prepare } = {}) {
  if (typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined") return { ok: false, error: "This browser cannot save video. Use a current Chrome or Edge." };
  if (!engine || typeof engine.exportFrame !== "function") return { ok: false, error: "The picture engine is not ready yet." };
  if (!file) return { ok: false, error: "Open a video clip first." };
  if (running.has(engine)) return { ok: false, error: "A video is already being saved. Wait for it to finish, or cancel it first." };
  running.add(engine);
  const look = typeof lookFor === "function" ? lookFor : () => lookFor;
  const outName = name || ((file.name || "clip").replace(/\.[^.]+$/, "") + "_graded.mp4");
  let frames = null, enc = null, writable = null, closedOk = false, res = { ok: false, error: "" }, began = false;
  const parts = [];
  const stopped = () => signal && signal.aborted;
  try {
    const c = await openClip(file);   // before asking where to save: a wrong file fails at once
    if (!handle && !keepBlob && typeof window !== "undefined" && window.showSaveFilePicker) {
      try { handle = await window.showSaveFilePicker({ suggestedName: outName, types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }] }); }
      catch (e) { if (e.name === "AbortError") return { ok: false, error: "Saving was cancelled. Nothing was saved.", cancelled: true }; handle = null; }
    }
    const { MP4, mp4, read, vt, auds, pl, ts, total, lastS, fps } = c, us = t => Math.round(t * 1e6 / ts);
    // A clip stored sideways (phones) carries a display matrix. The screen shows it turned, so the saved file is turned the
    // same way here and written upright (no matrix): looks, bars and marked areas land where they were on the screen.
    const turn = turnOf(vt);
    const cs = typeof engine.previewColorSpace === "function" ? engine.previewColorSpace() : null; let relabelled = 0, soft = false;
    if (!vt.codec) throw plain("This clip's video format (" + vt.entryType + ") cannot be opened frame by frame in a browser.");
    const dcfg = { codec: vt.codec.codec }; if (vt.codec.description) dcfg.description = vt.codec.description;
    const sup = await VideoDecoder.isConfigSupported(dcfg).catch(() => null);
    if (!sup || !sup.supported) throw plain("This browser cannot decode this clip's video format (" + vt.codec.codec + ").");
    const byTs = new Map(); for (const s of vt.samples) byTs.set(us(s.cts), s);
    if (handle) writable = await handle.createWritable();
    // straight to the chosen file, or kept in memory when the browser has no "Save as" window
    const sink = writable ? { write: u => writable.write(u), patch: (p, u) => writable.write({ type: "write", position: p, data: u }) }
      : { write(u) { parts.push(u); }, patch(p, u) { let a = 0; for (const q of parts) { if (p >= a && p + u.length <= a + q.length) { q.set(u, p - a); return; } a += q.length; } } };
    frames = frameSource(vt, read, dcfg, us);
    const outQ = [], ptsOf = new Map(), ai = auds.map(() => 0);
    let encErr = null, desc = null, encType = "avc1", encMode = "", wr = null, W2 = 0, H2 = 0, nextA = 0, i = 0, bps = 0;
    // Measured on flat grey with 500T grain (the hardest case), share of the fine grain that survives in the saved file:
    // quantizer 18: 95% at 1080p, 98% at 4K. 22: 92%. 24: 78%. 26: 26%. So it starts at 18 and only climbs while the file runs
    // over 1.25 bits per pixel per frame (62 Mbit/s at 1080p24, at most 240), where that test settles near 22.
    const BPP = bpp || 1.25, QMIN = 18, QMAX = 30, WARM = 12; let qp = fixedQp === undefined ? QMIN : fixedQp, cap = 0, avg = null, warm = 0;
    async function copyAudio(until) { // the clip's own sound packets, up to this time
      for (let k = 0; k < auds.length; k++) {
        const A = auds[k].samples, lim = until * auds[k].timescale; let n = ai[k];
        while (n < A.length && A[n].dts < lim) {
          if (stopped()) throw new Error("STOP");
          let j = n, e = A[n].o + A[n].s;
          while (j + 1 < A.length && A[j + 1].dts < lim && A[j + 1].o === e && e - A[n].o < 4e6) { j++; e += A[j].s; }
          await wr.add(1 + k, await read(A[n].o, e - A[n].o), A.slice(n, j + 1).map(s => ({ size: s.s, dur: s.d }))); n = j + 1;
        }
        ai[k] = n;
      }
    }
    async function drain() { // write what the encoder has finished, sound woven in every half second
      while (outQ.length) {
        const q = outQ.shift(), pts = ptsOf.get(q.t);
        if (pts === undefined) { if (q.t < warm) continue; throw new Error("the encoder returned a frame that was not sent."); }
        if (!wr) {
          if (!desc) throw new Error("the encoder gave no setup data.");
          wr = MP4.writer(sink, mp4.movieTimescale, [{ kind: "video", timescale: ts, width: W2, height: H2, matrix: turn ? null : vt.matrix, delay: pl.delay,
            stsd: MP4.videoStsd({ type: encType, width: W2, height: H2, config: desc, colr: [1, 1, 1, false] }) }]
            .concat(auds.map((a, k) => ({ kind: "audio", timescale: a.timescale, stsd: a.stsd, language: a.language, volume: a.volume, altGroup: a.altGroup, delay: pl.audio[k].delay, skip: pl.audio[k].skip }))));
        }
        const sec = pts / ts; if (sec >= nextA) { await copyAudio(sec); nextA = sec + 0.5; }
        await wr.add(0, q.b, [{ size: q.b.length, pts, key: q.key }]);
      }
    }
    const yuvToFrame = (y, t, d) => new VideoFrame(y.buffer, { format: "I420", codedWidth: y.width, codedHeight: y.height, timestamp: t, duration: d, layout: y.layout,
      colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false } });
    const t0 = performance.now();
    for (;;) {
      if (stopped()) throw new Error("STOP");
      let vf;
      try { vf = await frames.next(); }
      catch (e) {
        // Measured: Chrome's hardware decoder fails at once on some clips (VP9 with an odd size) that its software decoder reads.
        if (!enc && !soft) { soft = true; frames.close(); frames = frameSource(vt, read, Object.assign({}, dcfg, { hardwareAcceleration: "prefer-software" }), us); continue; }
        throw plain("This browser stopped reading the clip's pictures (" + ((e && e.message) || e) + "), so nothing was saved.");
      }
      if (!vf) break;
      try {
      const s = byTs.get(vf.timestamp);
      if (!s || s.cts + s.d <= pl.t0) continue;
      if (!enc) { // the first picture sets the size of everything
        const sideways = turn && turn[0] === 0, dw = sideways ? vf.displayHeight : vf.displayWidth, dh = sideways ? vf.displayWidth : vf.displayHeight;
        W2 = dw - dw % 2; H2 = dh - dh % 2; const mx = engine.info.maxTexture;
        if (W2 < 2 || H2 < 2 || W2 > mx || H2 > mx) throw plain("This clip's picture size (" + dw + "x" + dh + ") is too large for this graphics card.");
        bps = Math.round(Math.min(240e6, Math.max(2e6, W2 * H2 * fps * BPP))); // the most the file may use: enough for grain to survive
        const pick = await pickEncoder(W2, H2, fps, bps, onlyMode);
        if (!pick) throw plain("This browser has no video encoder for " + W2 + "x" + H2 + ".");
        encType = pick.type; encMode = pick.mode; cap = bps / 8 / fps;
        enc = new VideoEncoder({
          output(ch, meta) {
            const d = meta && meta.decoderConfig && meta.decoderConfig.description;
            if (d) desc = new Uint8Array(d instanceof ArrayBuffer ? d.slice(0) : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
            const b = new Uint8Array(ch.byteLength); ch.copyTo(b); avg = avg === null ? b.length : avg * 0.75 + b.length * 0.25;
            outQ.push({ b, t: ch.timestamp, key: ch.type === "key" });
          }, error(e) { encErr = e; },
        });
        enc.configure(pick.config); engine.exportBegin(W2, H2); began = true;
      }
      const v0 = vf; vf = await relabel(vf, cs); if (vf !== v0) relabelled++;
      const L = look(i);
      if (typeof prepare === "function") { await prepare(i, L); if (stopped()) throw new Error("STOP"); }
      if (i === 0 && encMode === "constant") { // warm the encoder's bitrate control up on the first picture (fresh grain each time); not kept
        const du = us(s.d) || 41667; warm = WARM * du;
        for (let j = 0; j < WARM && !encErr; j++) { const y = engine.exportFrame(vf, L, 100000 + j, { turn }); const wf = yuvToFrame(y, j * du, du); enc.encode(wf, { keyFrame: j === 0 }); wf.close(); while (enc.encodeQueueSize > 3 && !encErr) await tick(); }
      }
      const y = engine.exportFrame(vf, L, i, { turn }); vf.close(); vf = null;
      const pts = Math.max(0, s.cts - pl.t0), out = yuvToFrame(y, us(pts) + warm, us(s.d)); ptsOf.set(us(pts) + warm, pts);
      const eo = { keyFrame: i % Math.max(1, Math.round(fps)) === 0 };
      if (encMode === "quantizer") { // hold the quality; only give some up, a step at a time, while the file runs over its limit
        if (fixedQp === undefined && avg !== null && i % 8 === 0) { if (avg > cap && qp < QMAX) qp++; else if (avg < cap * 0.7 && qp > QMIN) qp--; }
        eo[encType === "avc1" ? "avc" : "hevc"] = { quantizer: qp };
      }
      enc.encode(out, eo); out.close(); i++;
      while (enc.encodeQueueSize > 3 && !encErr) await tick();
      if (encErr) throw encErr;
      await drain();
      if (onProgress) try { onProgress({ frame: i, total }); } catch (e) { }
      } finally { if (vf) vf.close(); }
      await tick();
    }
    if (!enc) throw plain("No frame of this clip could be decoded.");
    if (stopped()) throw new Error("STOP");
    await enc.flush(); if (encErr) throw encErr;
    await drain(); if (!wr) throw new Error("the encoder produced nothing.");
    await copyAudio(Infinity);
    if (stopped()) throw new Error("STOP");
    const r = await wr.finish(lastS.d || 1);
    if (writable) { await writable.close(); closedOk = true; }
    const blob = writable ? null : new Blob(parts, { type: "video/mp4" });
    if (blob && !keepBlob) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = outName; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
    res = { ok: true, name: handle ? handle.name : outName, bytes: r.bytes, width: W2, height: H2, frames: i, fps, bitrate: bps, codec: encType, mode: encMode, qp,
      sound: auds.length > 0, seconds: (performance.now() - t0) / 1000, colour: relabelled ? "read as on screen (" + cs.matrix + ")" : "as decoded" };
    if (keepBlob) res.blob = blob;
  } catch (e) {
    if ((e && e.message === "STOP") || stopped()) res = { ok: false, error: "Saving was cancelled. Nothing was saved.", cancelled: true };
    else { const m = (e && (e.plain || e.message)) || String(e); res = { ok: false, error: e && e.plain ? m : "The video could not be saved: " + m }; if (!(e && e.plain)) console.error(e); }
  } finally {
    if (frames) frames.close();
    try { if (enc && enc.state !== "closed") enc.close(); } catch (e) { }
    if (began) try { engine.exportEnd(); } catch (e) { }
    if (writable && !closedOk) { try { await writable.abort(); } catch (e) { } }
    running.delete(engine);
  }
  return res;
}
