/* mp4.js: a small MP4 / MOV reader and MP4 writer for the film lab's "Save video".
   No libraries. In the browser it defines window.MP4; in Node it is module.exports (used by the tests).

   Reader:  MP4.parse(read, size) -> { movieTimescale, tracks: [...] }
            read(offset, length) must return a Promise of a Uint8Array.
            Plain and fragmented files are both understood.
   Writer:  MP4.writer(sink, movieTimescale, tracks) -> { add(trackIndex, data, samples), finish(lastDur) }
            sink = { write(Uint8Array), patch(position, Uint8Array) }, both may return a Promise.
            The file is written front to back (media first, index last), so it never has to sit in memory. */
(function (root) {
"use strict";
const T32 = 4294967296;

// ------------------------------------------------------------------ bytes out
function cat(parts) { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; }
function u8() { return Uint8Array.from(arguments); }
function u16(v) { return u8((v >>> 8) & 255, v & 255); }
function u32(v) { v = Math.floor(v) % T32; if (v < 0) v += T32; return u8(Math.floor(v / 16777216) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255); }
function u64(v) { return cat([u32(Math.floor(v / T32)), u32(v % T32)]); }
function u32s(list) { const o = new Uint8Array(list.length * 4), dv = new DataView(o.buffer); for (let i = 0; i < list.length; i++) dv.setUint32(i * 4, list[i] % T32); return o; }
function str(s) { const o = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s.charCodeAt(i) & 255; return o; }
function zeros(n) { return new Uint8Array(n); }
function box(type) { const body = cat(Array.prototype.slice.call(arguments, 1)); const o = new Uint8Array(8 + body.length); o.set(u32(o.length), 0); o.set(str(type), 4); o.set(body, 8); return o; }
function full(type, version, flags) { return box.apply(null, [type, u8(version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255)].concat(Array.prototype.slice.call(arguments, 3))); }
const IDENTITY = cat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);

// ------------------------------------------------------------------- bytes in
function view(b) { return new DataView(b.buffer, b.byteOffset, b.byteLength); }
function type4(b, p) { return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]); }
function kids(b, start, end) {
  const dv = view(b), out = []; let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), hdr = 8;
    if (size === 1) { if (p + 16 > end) break; size = dv.getUint32(p + 8) * T32 + dv.getUint32(p + 12); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    out.push({ type: type4(b, p + 4), start: p, body: p + hdr, end: p + size }); p += size;
  }
  return out;
}
function child(b, parent, type) { return kids(b, parent.body, parent.end).find(k => k.type === type); }
function i64(dv, p) { return dv.getInt32(p) * T32 + dv.getUint32(p + 4); }
function hex2(v) { return (v < 16 ? "0" : "") + v.toString(16); }
function dec2(v) { return (v < 10 ? "0" : "") + v; }

// what a browser decoder needs to know about the picture track: a codec string and its setup bytes
function videoCodec(entryType, cfgType, cfg) {
  if (cfgType === "avcC" && cfg.length > 3) return { codec: "avc1." + hex2(cfg[1]) + hex2(cfg[2]) + hex2(cfg[3]), description: cfg };
  if (cfgType === "hvcC" && cfg.length > 12) {
    const space = ["", "A", "B", "C"][cfg[1] >> 6], tier = (cfg[1] >> 5) & 1, profile = cfg[1] & 31;
    let c = ((cfg[2] << 24) | (cfg[3] << 16) | (cfg[4] << 8) | cfg[5]) >>> 0, r = 0;
    for (let i = 0; i < 32; i++) { r = (r * 2 + (c & 1)); c = c >>> 1; }
    const cons = Array.from(cfg.subarray(6, 12)); while (cons.length && cons[cons.length - 1] === 0) cons.pop();
    return { codec: (entryType === "hev1" ? "hev1." : "hvc1.") + space + profile + "." + r.toString(16).toUpperCase() + "." + (tier ? "H" : "L") + cfg[12] +
      cons.map(v => "." + v.toString(16).toUpperCase()).join(""), description: cfg };
  }
  if (cfgType === "av1C" && cfg.length > 2) {
    const depth = (cfg[2] & 0x40) ? ((cfg[2] & 0x20) ? 12 : 10) : 8;
    return { codec: "av01." + (cfg[1] >> 5) + "." + dec2(cfg[1] & 31) + ((cfg[2] & 0x80) ? "H" : "M") + "." + dec2(depth) };
  }
  if (cfgType === "vpcC" && cfg.length > 6) return { codec: "vp09." + dec2(cfg[4]) + "." + dec2(cfg[5]) + "." + dec2(cfg[6] >> 4) };
  return null;
}

function parseTrak(m, trak, dv) {
  const tkhd = child(m, trak, "tkhd"), mdia = child(m, trak, "mdia");
  if (!tkhd || !mdia) return null;
  const mdhd = child(m, mdia, "mdhd"), hdlr = child(m, mdia, "hdlr"), minf = child(m, mdia, "minf");
  const stbl = minf && child(m, minf, "stbl");
  if (!mdhd || !hdlr || !stbl) return null;
  const tv = m[tkhd.body], ta = tkhd.body + (tv === 1 ? 12 : 0), mv1 = m[mdhd.body] === 1;
  const handler = type4(m, hdlr.body + 8);
  const t = {
    id: dv.getUint32(tkhd.body + (tv === 1 ? 20 : 12)),
    kind: handler === "vide" ? "video" : handler === "soun" ? "audio" : handler,
    timescale: dv.getUint32(mdhd.body + (mv1 ? 20 : 12)),
    language: dv.getUint16(mdhd.body + (mv1 ? 32 : 20)),
    altGroup: dv.getUint16(ta + 34), volume: dv.getUint16(ta + 36),
    matrix: m.slice(ta + 40, ta + 76), width: dv.getUint32(ta + 76) / 65536, height: dv.getUint32(ta + 80) / 65536,
    edts: null, elst: [], stsd: null, entryType: "", codec: null, colr: null, samples: []
  };
  const edts = child(m, trak, "edts");
  if (edts) {
    t.edts = m.slice(edts.start, edts.end);
    const elst = child(m, edts, "elst");
    if (elst) {
      const v1 = m[elst.body] === 1, n = dv.getUint32(elst.body + 4); let p = elst.body + 8;
      for (let i = 0; i < n && p + (v1 ? 20 : 12) <= elst.end; i++) {
        if (v1) { t.elst.push({ dur: dv.getUint32(p) * T32 + dv.getUint32(p + 4), time: i64(dv, p + 8) }); p += 20; }
        else { t.elst.push({ dur: dv.getUint32(p), time: dv.getInt32(p + 4) }); p += 12; }
      }
    }
  }
  const stsd = child(m, stbl, "stsd");
  if (stsd) {
    t.stsd = m.slice(stsd.start, stsd.end);
    const e = stsd.body + 8;
    if (e + 8 <= stsd.end) {
      t.entryType = type4(m, e + 4);
      const eEnd = Math.min(stsd.end, e + dv.getUint32(e));
      if (t.kind === "video" && e + 86 <= eEnd) {
        t.codedWidth = dv.getUint16(e + 32); t.codedHeight = dv.getUint16(e + 34);
        for (const k of kids(m, e + 86, eEnd)) {
          if (k.type === "colr" && k.end - k.body >= 10) {   // colour tags: nclx (MP4) / nclc (MOV). transfer 16 = PQ, 18 = HLG
            const kind = type4(m, k.body);
            if (kind === "nclx" || kind === "nclc") t.colr = { primaries: dv.getUint16(k.body + 4), transfer: dv.getUint16(k.body + 6), matrix: dv.getUint16(k.body + 8),
              fullRange: kind === "nclx" && k.end - k.body >= 11 ? !!(m[k.body + 10] & 0x80) : false };
            continue;
          }
          const c = videoCodec(t.entryType, k.type, m.slice(k.body, k.end));
          if (c && !t.codec) t.codec = c;
        }
      }
    }
  }
  t._stbl = stbl;
  return t;
}

// sample tables of a plain (not fragmented) file
function plainSamples(m, stbl, dv) {
  const b = {}; for (const k of kids(m, stbl.body, stbl.end)) b[k.type] = k;
  const out = [];
  const offs = [];
  if (b.stco) { const n = dv.getUint32(b.stco.body + 4); for (let i = 0; i < n; i++) offs.push(dv.getUint32(b.stco.body + 8 + i * 4)); }
  else if (b.co64) { const n = dv.getUint32(b.co64.body + 4); for (let i = 0; i < n; i++) offs.push(dv.getUint32(b.co64.body + 8 + i * 8) * T32 + dv.getUint32(b.co64.body + 12 + i * 8)); }
  if (!offs.length || !b.stsc || !(b.stsz || b.stz2) || !b.stts) return out;
  // sizes
  let count, sizeAt;
  if (b.stsz) {
    const fixed = dv.getUint32(b.stsz.body + 4); count = dv.getUint32(b.stsz.body + 8);
    sizeAt = fixed ? (() => fixed) : (i => dv.getUint32(b.stsz.body + 12 + i * 4));
  } else {
    const fs = m[b.stz2.body + 7]; count = dv.getUint32(b.stz2.body + 8); const p = b.stz2.body + 12;
    sizeAt = fs === 16 ? (i => dv.getUint16(p + i * 2)) : fs === 8 ? (i => m[p + i]) : (i => (i & 1) ? (m[p + (i >> 1)] & 15) : (m[p + (i >> 1)] >> 4));
  }
  // which chunk holds how many samples
  const nsc = dv.getUint32(b.stsc.body + 4), runs = [];
  for (let i = 0; i < nsc; i++) runs.push([dv.getUint32(b.stsc.body + 8 + i * 12), dv.getUint32(b.stsc.body + 12 + i * 12)]);
  let si = 0;
  for (let r = 0; r < runs.length && si < count; r++) {
    const lastChunk = r + 1 < runs.length ? runs[r + 1][0] - 1 : offs.length;
    for (let c = runs[r][0]; c <= lastChunk && si < count; c++) {
      let o = offs[c - 1];
      for (let k = 0; k < runs[r][1] && si < count; k++, si++) { const s = sizeAt(si); out.push({ o: o, s: s, dts: 0, cts: 0, d: 0, k: true }); o += s; }
    }
  }
  // times
  let i = 0, t = 0; const ntt = dv.getUint32(b.stts.body + 4);
  for (let e = 0; e < ntt; e++) {
    const n = dv.getUint32(b.stts.body + 8 + e * 8), d = dv.getUint32(b.stts.body + 12 + e * 8);
    for (let k = 0; k < n && i < out.length; k++, i++) { out[i].dts = t; out[i].cts = t; out[i].d = d; t += d; }
  }
  if (b.ctts) {
    const v = m[b.ctts.body], n = dv.getUint32(b.ctts.body + 4); let j = 0;
    for (let e = 0; e < n; e++) {
      const c = dv.getUint32(b.ctts.body + 8 + e * 8), off = v === 0 ? dv.getUint32(b.ctts.body + 12 + e * 8) : dv.getInt32(b.ctts.body + 12 + e * 8);
      for (let k = 0; k < c && j < out.length; k++, j++) out[j].cts = out[j].dts + off;
    }
  }
  if (b.stss) {
    for (const s of out) s.k = false;
    const n = dv.getUint32(b.stss.body + 4);
    for (let e = 0; e < n; e++) { const s = out[dv.getUint32(b.stss.body + 8 + e * 4) - 1]; if (s) s.k = true; }
  }
  return out;
}

// one movie fragment of a fragmented file
function fragmentSamples(f, moofAt, tracks, trex) {
  const dv = view(f), moof = kids(f, 0, f.length)[0];
  let prevEnd = null;
  for (const traf of kids(f, moof.body, moof.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = child(f, traf, "tfhd"); if (!tfhd) continue;
    const fl = dv.getUint32(tfhd.body) & 0xffffff, id = dv.getUint32(tfhd.body + 4), t = tracks.find(x => x.id === id);
    const def = trex[id] || { d: 0, s: 0, f: 0 };
    let p = tfhd.body + 8, base = null, dd = def.d, ds = def.s, df = def.f;
    if (fl & 1) { base = dv.getUint32(p) * T32 + dv.getUint32(p + 4); p += 8; }
    if (fl & 2) p += 4;
    if (fl & 8) { dd = dv.getUint32(p); p += 4; }
    if (fl & 16) { ds = dv.getUint32(p); p += 4; }
    if (fl & 32) { df = dv.getUint32(p); p += 4; }
    if (base === null) base = (fl & 0x20000) || prevEnd === null ? moofAt : prevEnd;
    const tfdt = child(f, traf, "tfdt");
    let time = t ? t._next || 0 : 0;
    if (tfdt) time = f[tfdt.body] === 1 ? dv.getUint32(tfdt.body + 4) * T32 + dv.getUint32(tfdt.body + 8) : dv.getUint32(tfdt.body + 4);
    let at = base;
    for (const trun of kids(f, traf.body, traf.end)) {
      if (trun.type !== "trun") continue;
      const v = f[trun.body], rf = dv.getUint32(trun.body) & 0xffffff, n = dv.getUint32(trun.body + 4); let q = trun.body + 8, first = null;
      if (rf & 1) { at = base + dv.getInt32(q); q += 4; }
      if (rf & 4) { first = dv.getUint32(q); q += 4; }
      for (let i = 0; i < n; i++) {
        let d = dd, s = ds, sf = df, cto = 0;
        if (rf & 0x100) { d = dv.getUint32(q); q += 4; }
        if (rf & 0x200) { s = dv.getUint32(q); q += 4; }
        if (rf & 0x400) { sf = dv.getUint32(q); q += 4; }
        if (rf & 0x800) { cto = v === 0 ? dv.getUint32(q) : dv.getInt32(q); q += 4; }
        if (i === 0 && first !== null) sf = first;
        if (t) t.samples.push({ o: at, s: s, dts: time, cts: time + cto, d: d, k: !(sf & 0x10000) });
        at += s; time += d;
      }
    }
    prevEnd = at; if (t) t._next = time;
  }
}

async function parse(read, size) {
  const top = []; let p = 0;
  while (p + 8 <= size) {
    const h = await read(p, Math.min(16, size - p)), dv = view(h);
    let s = dv.getUint32(0), hdr = 8; const type = type4(h, 4);
    if (s === 1) { if (h.length < 16) break; s = dv.getUint32(8) * T32 + dv.getUint32(12); hdr = 16; } else if (s === 0) s = size - p;
    if (s < hdr || !/^[\x20-\x7e\xa9]{4}$/.test(type)) break;
    top.push({ type: type, start: p, end: Math.min(p + s, size) }); p += s;
  }
  const mv = top.find(b => b.type === "moov");
  if (!mv) { const e = new Error("This is not an MP4 or MOV file."); e.code = "NOT_MP4"; throw e; }
  const m = await read(mv.start, mv.end - mv.start), dv = view(m);
  const moov = kids(m, 0, m.length)[0], mk = kids(m, moov.body, moov.end);
  const mvhd = mk.find(b => b.type === "mvhd");
  const out = { movieTimescale: mvhd ? dv.getUint32(mvhd.body + (m[mvhd.body] === 1 ? 20 : 12)) : 1000, tracks: [], fragmented: false };
  for (const b of mk) if (b.type === "trak") { const t = parseTrak(m, b, dv); if (t) { t.samples = plainSamples(m, t._stbl, dv); out.tracks.push(t); } }
  const moofs = top.filter(b => b.type === "moof");
  if (moofs.length) {
    out.fragmented = true;
    const trex = {}, mvex = mk.find(b => b.type === "mvex");
    if (mvex) for (const x of kids(m, mvex.body, mvex.end)) if (x.type === "trex")
      trex[dv.getUint32(x.body + 4)] = { d: dv.getUint32(x.body + 12), s: dv.getUint32(x.body + 16), f: dv.getUint32(x.body + 20) };
    for (const f of moofs) fragmentSamples(await read(f.start, f.end - f.start), f.start, out.tracks, trex);
  }
  for (const t of out.tracks) { delete t._stbl; delete t._next; }
  return out;
}

// ----------------------------------------------------------------------- writer
// the "stsd" of a freshly encoded picture track.
// o = { type: "avc1" | "hvc1", width, height, config: Uint8Array (avcC / hvcC bytes), colr: [primaries, transfer, matrix, fullRange] | null }
function videoStsd(o) {
  const parts = [zeros(6), u16(1), zeros(16), u16(o.width), u16(o.height), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff),
    box(o.type === "hvc1" ? "hvcC" : "avcC", o.config)];
  if (o.colr) parts.push(box("colr", str("nclx"), u16(o.colr[0]), u16(o.colr[1]), u16(o.colr[2]), u8(o.colr[3] ? 0x80 : 0)));
  return full("stsd", 0, 0, u32(1), box.apply(null, [o.type].concat(parts)));
}

function runs(list) { const out = []; for (const v of list) { const l = out[out.length - 1]; if (l && l[1] === v) l[0]++; else out.push([1, v]); } return out; }

/* When does each track of a parsed file start? Returns what the writer needs so picture and sound keep the same distance:
   { t0: media time of the first shown picture, delay: for the picture track, audio: [{ delay, skip }] }.
   `delay` is in the movie timescale (the track starts that much later), `skip` in the track's own (its first bit is not played,
   as with the lead-in of AAC sound). The earliest track is moved to zero. */
function plan(vt, auds, movieTimescale) {
  const edit = t => { let delay = 0, i = 0, m = 0; while (i < t.elst.length && t.elst[i].time < 0) delay += t.elst[i++].dur; if (i < t.elst.length) m = t.elst[i].time; return { delay: delay / movieTimescale, m: m }; };
  const v = edit(vt); let min = Infinity;
  for (const s of vt.samples) if (s.cts + s.d > v.m && s.cts < min) min = s.cts;
  if (min === Infinity) min = v.m;
  const t0 = Math.max(v.m, min), pv = v.delay + (t0 - v.m) / vt.timescale;
  const pa = auds.map(a => { const x = edit(a); return x.delay + ((a.samples.length ? a.samples[0].dts : 0) - x.m) / a.timescale; });
  let base = pv; for (const p of pa) base = Math.min(base, Math.max(p, 0));
  return { t0: t0, delay: Math.round((pv - base) * movieTimescale),
    audio: pa.map((p, k) => p >= 0 ? { delay: Math.round((p - base) * movieTimescale), skip: 0 } : { delay: 0, skip: Math.round(-p * auds[k].timescale) }) };
}

/* tracks: [{ kind: "video" | "audio", timescale, stsd, width?, height?, matrix?, language?, volume?, altGroup?, delay?, skip? }]
   video samples are added as { size, pts, key } in the order the encoder gives them (times in the track's timescale, first picture at 0);
   audio samples as { size, dur }. `delay` and `skip` come from plan(). */
function writer(sink, movieTimescale, tracks) {
  const T = tracks.map(t => Object.assign({ sizes: [], durs: [], pts: [], keys: [], chunks: [] }, t));
  const head = cat([box("ftyp", str("isom"), u32(512), str("isomiso2mp41")), u32(1), str("mdat"), u64(0)]);
  const mdatAt = head.length - 16;
  let pos = 0, last = -1, started = false;

  async function add(ti, data, samples) {
    if (!started) { started = true; await sink.write(head); pos = head.length; }
    const t = T[ti];
    if (last !== ti) { t.chunks.push([pos, 0]); last = ti; }
    t.chunks[t.chunks.length - 1][1] += samples.length;
    for (const s of samples) { t.sizes.push(s.size); if (t.kind === "video") { t.pts.push(s.pts); t.keys.push(s.key ? 1 : 0); } else t.durs.push(s.dur); }
    await sink.write(data); pos += data.length;
  }

  function trak(t, id) {
    const n = t.sizes.length; let durs = t.durs, cto = null, shift = 0;
    if (t.kind === "video") {
      let mono = true; for (let i = 1; i < n; i++) if (t.pts[i] <= t.pts[i - 1]) { mono = false; break; }
      let dts = t.pts;
      if (!mono) {   // the encoder reordered pictures: decode times are the sorted show times, shifted so no offset is negative
        dts = t.pts.slice().sort((a, b) => a - b);
        for (let i = 0; i < n; i++) shift = Math.max(shift, dts[i] - t.pts[i]);
        cto = t.pts.map((p, i) => p - dts[i] + shift);
      }
      durs = []; for (let i = 0; i + 1 < n; i++) durs.push(dts[i + 1] - dts[i]);
      durs.push(t.lastDur || durs[durs.length - 1] || 1);
    }
    let media = 0; for (const d of durs) media += d;
    const delay = t.delay || 0, skip = (t.skip || 0) + shift, isV = t.kind === "video";
    const shown = Math.round(Math.max(0, media - (t.skip || 0)) * movieTimescale / t.timescale), dur = delay + shown;
    const stbl = [t.stsd, full("stts", 0, 0, u32(runs(durs).length), u32s([].concat.apply([], runs(durs))))];
    if (cto) { const r = runs(cto); stbl.push(full("ctts", 0, 0, u32(r.length), u32s([].concat.apply([], r)))); }
    if (isV && t.keys.indexOf(0) >= 0) { const k = []; t.keys.forEach((v, i) => { if (v) k.push(i + 1); }); stbl.push(full("stss", 0, 0, u32(k.length), u32s(k))); }
    const sc = []; t.chunks.forEach((c, i) => { if (!i || t.chunks[i - 1][1] !== c[1]) sc.push(i + 1, c[1], 1); });
    stbl.push(full("stsc", 0, 0, u32(sc.length / 3), u32s(sc)));
    stbl.push(full("stsz", 0, 0, u32(0), u32(n), u32s(t.sizes)));
    const big = t.chunks.some(c => c[0] >= T32);
    stbl.push(big ? full("co64", 0, 0, u32(t.chunks.length), cat(t.chunks.map(c => u64(c[0])))) : full("stco", 0, 0, u32(t.chunks.length), u32s(t.chunks.map(c => c[0]))));
    let edts = null;
    if (delay || skip) {   // an edit list: wait `delay`, then play from `skip` into the media
      const e = []; if (delay) e.push(u32(delay), u32(-1), u32(0x10000));
      e.push(u32(shown), u32(skip), u32(0x10000));
      edts = box("edts", full("elst", 0, 0, u32(delay ? 2 : 1), cat(e)));
    }
    const parts = [full("tkhd", 0, 3, u32(0), u32(0), u32(id), u32(0), u32(dur), zeros(8), u16(0), u16(t.altGroup || 0), u16(isV ? 0 : (t.volume === undefined ? 0x100 : t.volume)), u16(0),
      t.matrix && t.matrix.length === 36 ? t.matrix : IDENTITY, u32(Math.round((t.width || 0) * 65536)), u32(Math.round((t.height || 0) * 65536)))];
    if (edts) parts.push(edts);
    parts.push(box("mdia",
      full("mdhd", 0, 0, u32(0), u32(0), u32(t.timescale), u32(media), u16(t.language || 0x55c4), u16(0)),
      full("hdlr", 0, 0, u32(0), str(isV ? "vide" : "soun"), zeros(12), str(isV ? "VideoHandler" : "SoundHandler"), u8(0)),
      box("minf", isV ? full("vmhd", 0, 1, zeros(8)) : full("smhd", 0, 0, zeros(4)),
        box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))),
        box.apply(null, ["stbl"].concat(stbl)))));
    return { bytes: box.apply(null, ["trak"].concat(parts)), dur: dur };
  }

  async function finish(lastDur) {
    const used = T.filter(t => t.sizes.length);
    if (!used.length || !used.some(t => t.kind === "video")) throw new Error("No picture was written.");
    for (const t of used) if (t.kind === "video") t.lastDur = lastDur;
    const tr = used.map((t, i) => trak(t, i + 1));
    let dur = 0; for (const t of tr) dur = Math.max(dur, t.dur);
    const moov = box.apply(null, ["moov", full("mvhd", 0, 0, u32(0), u32(0), u32(movieTimescale), u32(dur), u32(0x10000), u16(0x100), zeros(10), IDENTITY, zeros(24), u32(used.length + 1))]
      .concat(tr.map(t => t.bytes)));
    await sink.write(moov);
    await sink.patch(mdatAt + 8, u64(pos - mdatAt));
    return { bytes: pos + moov.length, tracks: used.length };
  }
  return { add: add, finish: finish };
}

const api = { parse: parse, plan: plan, writer: writer, videoStsd: videoStsd };
if (typeof module !== "undefined" && module.exports) module.exports = api; else root.MP4 = api;
})(typeof self !== "undefined" ? self : this);
