// ai.js: the parts of the page that need the AI models inside WanGP (through the hub's ../api/grade/ routes).
// Nothing here throws on "not available": every function resolves, with ok:false and one plain sentence when it cannot.
// Every address is relative to the page. Progress comes by polling the job; cancel through an AbortSignal (it also stops the job).
//
//   aiStatus()                                      -> { ok, wangp, frameEdit, regrade, detail }       (within 2 s, never throws)
//   editFrame({ image, words, reference }, { onProgress, signal })
//                                                   -> { ok, image: Blob (PNG, same size as image, aligned), seconds, align } | { ok:false, error, cancelled? }
//   regradeClip({ file | path, start, frames, still, words }, { onProgress, signal })
//                                                   -> { ok, file: File (same size, same frame count, source sound), seconds, note } | { ok:false, error, cancelled? }
//   editWords(text)                                 -> the whole prompt a frame edit sends, built around the person's words
//   lightWords(text)                                -> { text, changes }: named light sources turned into the glow they give
//
// onProgress gets { progress: 0..1, message, stage, state }.

const url = (path) => new URL(path, document.baseURI).href;
const POLL_MS = 1000;
const STATUS_MS = 2000;

// The words around the person's own words. The server's copy (grade/presets/frame_edit_prompt.txt) is the one that is sent;
// this copy is only used to show the prompt before the hub has answered, and is replaced by the server's at aiStatus().
let TEMPLATE = "<Picture 1> is a frame from a film. Make a new colour grade of <Picture 1>, as a film colourist would, changing only its colours, tones and light: {words}.{reference} It is the same photograph: every shape, edge, outline, object, face and pose stays exactly where it is in <Picture 1>, with the same framing and composition; every surface keeps the same texture and the same amount of detail, with no added grain, cracks, stains or mottling. Nothing is added, removed, moved or redrawn, and no new light source, lamp, candle or flame appears in the picture. No lettering is added.";
let REFERENCE = " <Picture 2> only shows the colours and light to aim for: take its palette, contrast and mood, never its content.";

// The word rule (AI-TESTS, 2026-12-07): never name a light source. With "candle" in the words, the image model painted a
// candle into the frame twice, even when told none appears. So every named source (candle, lamp, torch, fire, neon, sun,
// window...) becomes the glow it gives: "lit by a candle" -> "lit by a soft warm amber glow". The server's copy
// (grade/presets/light_words.json) is the one that counts; this copy is the same list, replaced by the server's at aiStatus().
// In a replacement, {1|default} = the words the person put before the source (warm, pink...) or, if none, the default.
let LIGHT_RULES = [
  ["\\bcandle-?lit\\b", "amber-lit"],
  ["\\blamp-?lit\\b", "warmly lit"],
  ["\\btorch-?lit\\b", "orange-lit"],
  ["\\bfire-?lit\\b", "orange-lit"],
  ["\\bneon-?lit\\b", "colour-lit"],
  ["\\bsun-?lit\\b", "daylit"],
  ["\\bmoon-?lit\\b", "lit pale blue"],
  ["\\b(?:coming\\s+)?(?:in\\s+)?(?:through|from)\\s+(?:a|an|the)\\s+(?:\\w+\\s+)?windows?\\b", "from one side"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?candles?(?:\\s*-?\\s*light)?\\b", "a {1|soft warm }amber glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:oil\\s+|paper\\s+)?lanterns?(?:\\s*-?\\s*light)?\\b", "a {1|warm golden }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:oil\\s+|desk\\s+|table\\s+|bedside\\s+|street\\s*-?\\s*|floor\\s+)?lamps?(?:\\s*-?\\s*light)?\\b", "a {1|warm }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:light\\s*)?bulbs?\\b", "a {1|warm }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?torch(?:es|\\s*-?\\s*light)?\\b", "a {1|flickering orange }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:camp|bon)?fire(?:s|place|\\s*-?\\s*light)?\\b", "a {1|warm orange }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?flames?\\b", "a {1|warm orange }glow"],
  ["\\bneon\\s+(?=(?:pink|green|blue|red|purple|yellow|orange|magenta|cyan|white)\\b)", "glowing "],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?neon(?:\\s+(?:lights?|signs?|tubes?))?\\b", "a {1|vivid coloured }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?sun\\s*(?:set|rise)s?\\b", "a {1|low golden }light"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?(?:setting|rising)\\s+sun\\b", "a low golden light"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?sun(?:\\s*-?\\s*light|beams?|rays?)?\\b", "{1|warm }daylight"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:full\\s+)?moon(?:\\s*-?\\s*light|beams?)?\\b", "a {1|cold pale blue }glow"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?windows?(?:\\s*-?\\s*light)?\\b", "{1|soft }light from one side"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?((?:(?:warm|soft|cold|cool|dim|golden|flickering|orange|amber|yellow|bright|faint|gentle|harsh|pale|blue|red|green|pink|purple|white|magenta|cyan|low)\\s+){0,3})(?:(?:single|tall|small|big|large|lone|little|old|bare|hanging)\\s+)?(?:spot\\s*-?\\s*light|flash\\s*-?\\s*light)s?\\b", "a {1|}pool of light"],
  ["\\b(?:(?:a|an|the|some|two|three|several|many|one)\\s+)?(?:tv|television|computer|phone)\\s+(?:screens?|light|glow)\\b", "a cold blue glow"],
];

/** The light-source rule on the person's words. -> { text, changes: [[what was written, what is sent], ...] } */
export function lightWords(text) {
  let out = String(text == null ? "" : text); const changes = [];
  for (const [pattern, glow] of LIGHT_RULES) {
    let rx; try { rx = new RegExp(pattern, "gi"); } catch (_) { continue; }
    out = out.replace(rx, (...m) => {
      const said = typeof m[1] === "string" && m[1].trim() ? m[1] : "";
      const put = glow.replace(/\{1\|([^}]*)\}/g, (_, d) => said || d);
      changes.push([m[0].trim(), put.replace(/\s+/g, " ").trim()]);
      return put;
    });
  }
  return { text: out.replace(/\s+/g, " ").trim(), changes };
}

/** The whole prompt a frame edit sends: the person's words (after the light-source rule) inside the template, as the server builds it. */
export function editWords(text, { reference = false } = {}) {
  const words = lightWords(String(text == null ? "" : text).replace(/\s+/g, " ").trim()).text.replace(/\.+$/, "");
  return TEMPLATE.split("{words}").join(words).split("{reference}").join(reference ? REFERENCE : "");
}

// ---- plumbing ----

async function readError(response) {
  try { const body = await response.json(); if (body && typeof body.detail === "string") return body.detail; } catch (_) { /* not JSON */ }
  if (response.status === 404) return "The studio's AI is not reachable from here.";
  return `The studio answered ${response.status}.`;
}

const aborted = (signal) => !!(signal && signal.aborted);
const stopped = () => ({ ok: false, cancelled: true, error: "Stopped." });

async function call(path, init = {}) {
  let response;
  try { response = await fetch(url(path), Object.assign({ cache: "no-store" }, init)); }
  catch (e) { return e && e.name === "AbortError" ? Object.assign(stopped(), { abort: true }) : { ok: false, error: "The studio is not answering." }; }
  if (!response.ok) return { ok: false, status: response.status, error: await readError(response) };
  if (!(response.headers.get("content-type") || "").includes("json")) return { ok: false, error: "The studio's AI is not reachable from here." };
  try { return { ok: true, data: await response.json() }; } catch (_) { return { ok: false, error: "The studio sent something unreadable." }; }
}

const post = (path, body, signal) => call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });

async function upload(blob, name, signal) {
  const r = await call("../api/grade/upload?name=" + encodeURIComponent(name), { method: "POST", body: blob, signal,
    headers: { "Content-Type": blob.type || "application/octet-stream" } });
  return r.ok ? { ok: true, path: r.data.path } : r;
}

const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
});

function tell(onProgress, p) { if (typeof onProgress === "function") { try { onProgress(p); } catch (_) { /* the page's problem */ } } }

/** Polls a job until it ends. The signal stops it on the server too. -> the finished job, or { ok:false ... } */
async function follow(id, { onProgress, signal, from = 0, to = 1 }) {
  const stop = () => { post("../api/grade/stop", { id }); };
  if (signal) signal.addEventListener("abort", stop, { once: true });
  try {
    let misses = 0;
    for (;;) {
      if (aborted(signal)) { stop(); return stopped(); }
      const r = await call("../api/grade/job/" + encodeURIComponent(id));
      if (!r.ok) {
        if (r.status === 404) return { ok: false, error: r.error };
        if (++misses > 20) return { ok: false, error: "The studio stopped answering while the AI was working." };
      } else {
        misses = 0;
        const j = r.data;
        tell(onProgress, { progress: from + (to - from) * (+j.progress || 0), message: j.stage || "", stage: j.stage || "", state: j.state, note: j.note || "" });
        if (j.state === "done") return { ok: true, job: j };
        if (j.state === "cancelled") return Object.assign(stopped(), { error: j.message || "Stopped." });
        if (j.state === "error") return { ok: false, error: j.error || "The AI stopped with a problem." };
      }
      await sleep(POLL_MS, signal);
    }
  } finally {
    if (signal) signal.removeEventListener("abort", stop);
  }
}

async function fetchResult(path, signal) {
  try {
    const response = await fetch(url("../api/grade/file?path=" + encodeURIComponent(path)), { signal });
    if (!response.ok) return { ok: false, error: await readError(response) };
    return { ok: true, blob: await response.blob(), type: response.headers.get("content-type") || "" };
  } catch (e) {
    return e && e.name === "AbortError" ? stopped() : { ok: false, error: "The finished file could not be fetched." };
  }
}

/** An HDR clip: the clip, the page's plain view of it (base) and the same with the look (graded) -> one HDR10 file. No AI. */
export async function hdrFinish({ file, path, base, graded, name = "", transfer = "pq" } = {}, { onProgress, signal } = {}) {
  if (!(base instanceof Blob) || !(graded instanceof Blob)) return { ok: false, error: "The two pictures of the clip are missing." };
  if (aborted(signal)) return stopped();
  const say = (progress, message) => tell(onProgress, { progress, message, stage: message, state: "queued" });
  say(0, "Sending the look to the studio");
  const g = await upload(graded, "graded.mp4", signal); if (!g.ok) return g;
  const b = await upload(base, "base.mp4", signal); if (!b.ok) return b;
  const ask = (source) => post("../api/grade/hdr-finish", { source, base: b.path, graded: g.path, name, transfer }, signal);
  let go = path ? await ask(String(path)) : { ok: false, status: 403 };
  if (!go.ok && (go.status === 403 || go.status === 404) && file instanceof Blob) {
    say(0.02, "Sending your HDR clip to the studio");
    const up = await upload(file, (file.name && /\.(mp4|mov|m4v|mkv|webm)$/i.test(file.name)) ? file.name : "clip.mp4", signal);
    if (!up.ok) return up;
    go = await ask(up.path);
  }
  if (!go.ok) return go;
  const done = await follow(go.data.id, { onProgress, signal, from: 0.05, to: 0.97 });
  if (!done.ok) return done;
  const got = await fetchResult(done.job.result.file, signal);
  if (!got.ok) return got;
  const out = String(done.job.result.file).split(/[\\/]/).pop() || "graded_HDR.mp4";
  return { ok: true, blob: new Blob([got.blob], { type: "video/mp4" }), name: out, path: done.job.result.file, frames: done.job.result.frames,
    peak: done.job.result.peak_nits, seconds: done.job.seconds || 0 };
}

// ---- masks, distances (the hub runs SAM, MatAnyone and Depth Anything inside WanGP; see docs/PLAN-masks.md) ----

export const NO_HUB = "Needs WanGP running on this computer.";

/** What the mask tools can do here. -> { ok, click, follow, depth, detail } (within about 2 s, never throws) */
export async function maskStatus() {
  const s = await aiStatus();
  if (!s.reached) return { ok: false, click: false, follow: false, depth: false, detail: NO_HUB, reached: false };
  const m = s.masks || {};
  return { ok: !!(m.click || m.follow || m.depth), click: !!m.click, follow: !!m.follow, depth: !!m.depth, detail: String(m.detail || s.detail || ""), reached: true };
}

/** The bundle file of a mask or of distances, by its sha256. -> ArrayBuffer (rejects with a plain sentence) */
export async function fetchMatte(digest) {
  if (!/^[0-9a-f]{64}$/.test(String(digest))) throw Object.assign(new Error("bad digest"), { plain: "This mask has a wrong name." });
  let r;
  try { r = await fetch(url("../api/grade/matte/" + digest)); } catch (_) { throw Object.assign(new Error("no hub"), { plain: "The studio is not answering, so the mask cannot be loaded." }); }
  if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { plain: r.status === 404 ? "This mask is not on this computer." : await readError(r) });
  return r.arrayBuffer();
}

// The clip, as the hub knows it: its own path when it came from the studio, else sent once and remembered for this file.
const sent = new WeakMap();
export async function sourceFor(clip, signal) {
  if (!clip) return { ok: false, error: "Open a clip first." };
  if (clip.path) return { ok: true, path: String(clip.path) };
  if (!(clip.file instanceof Blob)) return { ok: false, error: "Open the clip from this computer first." };
  if (!sent.has(clip.file)) sent.set(clip.file, upload(clip.file, (clip.file.name && /\.(mp4|mov|m4v|mkv|webm)$/i.test(clip.file.name)) ? clip.file.name : "clip.mp4", signal));
  const r = await sent.get(clip.file);
  if (!r.ok) sent.delete(clip.file);
  return r;
}

/** Clicks on one frame -> the selection on that frame. Answers at once when SAM is ready ({done:true, session, mask, width,
 *  height, box}); else a job that waits for WanGP, followed here (onProgress says so). */
export async function maskClick({ clip, session, frame, frames, clicks }, { onProgress, signal } = {}) {
  if (aborted(signal)) return stopped();
  const body = { frame: frame | 0, frames: frames | 0, clicks: (clicks || []).map((k) => ({ x: +k.x, y: +k.y, add: k.add !== false })) };
  if (session) body.session = session;
  else { const src = await sourceFor(clip, signal); if (!src.ok) return src; body.source = src.path; }
  let go = await post("../api/grade/mask/click", body, signal);
  if (!go.ok && session && (go.status === 404 || go.status === 410)) {   // the session was forgotten (WanGP restarted): start again from the clip
    const src = await sourceFor(clip, signal); if (!src.ok) return src;
    delete body.session; body.source = src.path; go = await post("../api/grade/mask/click", body, signal);
  }
  if (!go.ok) return go;
  if (go.data.done) return Object.assign({ ok: true }, go.data);
  const done = await follow(go.data.id, { onProgress, signal });
  if (!done.ok) return done;
  return Object.assign({ ok: true, done: true }, done.job.result || {});
}

/** The selection followed through frames start..end (end not included). -> { ok, matte (sha256), width, height, frames, covers } */
export async function maskFollow({ session, start, end, merge }, { onProgress, signal } = {}) {
  const body = { session, start: start | 0, end: end | 0 }; if (merge) body.merge = merge;
  const go = await post("../api/grade/mask/follow", body, signal);
  if (!go.ok) return go;
  const done = await follow(go.data.id, { onProgress, signal });
  if (!done.ok) return done;
  return Object.assign({ ok: true, seconds: done.job.seconds || 0 }, done.job.result || {});
}

/** Distances (near to far) for the frames of these shots. -> { ok, matte (sha256), width, height, frames, covers } */
export async function depthFor({ clip, frames, shots, merge }, { onProgress, signal } = {}) {
  const src = await sourceFor(clip, signal); if (!src.ok) return src;
  const body = { source: src.path, frames: frames | 0, shots: (shots || []).map((s) => [s[0] | 0, s[1] | 0]) }; if (merge) body.merge = merge;
  const go = await post("../api/grade/depth", body, signal);
  if (!go.ok) return go;
  const done = await follow(go.data.id, { onProgress, signal });
  if (!done.ok) return done;
  return Object.assign({ ok: true, seconds: done.job.seconds || 0 }, done.job.result || {});
}

/** Lets the hub free the clicked frame (and SAM, after a while). Never fails loudly. */
export function maskClose(session) { if (session) post("../api/grade/mask/close", { session }).catch(() => {}); }

/** Stops a job by id (the Stop buttons). */
export function stopJob(id) { if (id) post("../api/grade/stop", { id }).catch(() => {}); }

/** A picture the hub made (the mask of a click) -> a Blob (rejects with a plain sentence). */
export async function fetchFile(path, signal) {
  const r = await fetchResult(path, signal);
  if (!r.ok) throw Object.assign(new Error(r.error || "fetch"), { plain: r.error });
  return r.blob;
}

// ---- the three calls ----

/** What the AI can do here. Never throws; answers within about 2 seconds when there is no hub. */
export async function aiStatus() {
  const none = (detail) => ({ ok: false, wangp: false, frameEdit: false, regrade: false, detail, reached: false });
  const control = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => control && control.abort(), STATUS_MS);
  try {
    const r = await Promise.race([
      call("../api/grade/status", control ? { signal: control.signal } : {}),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, abort: true }), STATUS_MS + 100)),
    ]);
    if (!r.ok) return none(r.abort ? "The studio's AI did not answer in time." : r.status === 404 || !r.status
      ? "The AI tools need the studio running inside WanGP; they are not reachable from here." : r.error);
    const s = r.data || {};
    if (typeof s.template === "string" && s.template.includes("{words}")) TEMPLATE = s.template;
    if (typeof s.reference_template === "string") REFERENCE = " " + s.reference_template.trim();
    if (Array.isArray(s.light_words) && s.light_words.every(r => Array.isArray(r) && r.length === 2)) LIGHT_RULES = s.light_words.map(r => [String(r[0]), String(r[1])]);
    return { ok: !!s.ok, wangp: !!s.wangp, frameEdit: !!s.frame_edit, regrade: !!s.regrade, busy: !!s.busy, detail: String(s.detail || ""),
      masks: s.masks && typeof s.masks === "object" ? s.masks : null, reached: true };
  } catch (_) {
    return none("The studio's AI is not reachable from here.");
  } finally {
    clearTimeout(timer);
  }
}

/** One frame repainted in words. image: PNG Blob of the untouched frame. -> a PNG Blob of exactly the same size, laid over it. */
export async function editFrame({ image, words, reference } = {}, { onProgress, signal } = {}) {
  const started = performance.now();
  if (!(image instanceof Blob)) return { ok: false, error: "There is no frame to send." };
  if (!String(words || "").trim()) return { ok: false, error: "Say in a few words how the picture should look." };
  if (aborted(signal)) return stopped();
  tell(onProgress, { progress: 0, message: "Sending the frame", stage: "Sending the frame", state: "queued" });
  const up = await upload(image, "frame.png", signal);
  if (!up.ok) return up;
  let ref = null;
  if (reference instanceof Blob) {
    const r = await upload(reference, "reference" + (/jpe?g/.test(reference.type) ? ".jpg" : /webp/.test(reference.type) ? ".webp" : ".png"), signal);
    if (!r.ok) return r;
    ref = r.path;
  }
  if (aborted(signal)) return stopped();
  const go = await post("../api/grade/frame-edit", { image: up.path, words: String(words), reference: ref || undefined }, signal);
  if (!go.ok) return go;
  const done = await follow(go.data.id, { onProgress, signal, from: 0.02, to: 0.98 });
  if (!done.ok) return done;
  const got = await fetchResult(done.job.result.file, signal);
  if (!got.ok) return got;
  tell(onProgress, { progress: 1, message: "Done", stage: "Done", state: "done" });
  return { ok: true, image: new Blob([got.blob], { type: "image/png" }), width: done.job.result.width, height: done.job.result.height,
    seconds: done.job.seconds != null ? done.job.seconds : (performance.now() - started) / 1000, align: done.job.result.align || null };
}

/** One shot re-rendered from its edited first frame. path: a clip the hub already has (else file is sent). still: PNG Blob. */
export async function regradeClip({ file, path, start = 0, frames, still, words = "", height = 0 } = {}, { onProgress, signal } = {}) {
  const started = performance.now();
  if (!(still instanceof Blob)) return { ok: false, error: "Make an edited first frame first." };
  if (!(frames > 1)) return { ok: false, error: "This shot is too short to re-render." };
  if (aborted(signal)) return stopped();
  tell(onProgress, { progress: 0, message: "Sending the shot", stage: "Sending the shot", state: "queued" });
  const stillUp = await upload(still, "edited_frame.png", signal);
  if (!stillUp.ok) return stillUp;
  const ask = (source) => post("../api/grade/regrade", Object.assign({ source, start: start | 0, frames: frames | 0, still: stillUp.path, words: String(words || "") }, height ? { height: height | 0 } : {}), signal);
  let go = path ? await ask(String(path)) : { ok: false, status: 403 };
  if (!go.ok && (go.status === 403 || go.status === 404) && file instanceof Blob) {   // a clip the hub may not read: send it
    tell(onProgress, { progress: 0.01, message: "Sending the clip", stage: "Sending the clip", state: "queued" });
    const name = (file.name && /\.(mp4|mov|m4v|mkv|webm)$/i.test(file.name)) ? file.name : "clip.mp4";
    const up = await upload(file, name, signal);
    if (!up.ok) return up;
    go = await ask(up.path);
  }
  if (!go.ok) return go.status === 403 && !file ? { ok: false, error: "Open the clip from this computer first." } : go;
  const done = await follow(go.data.id, { onProgress, signal, from: 0.02, to: 0.98 });
  if (!done.ok) return done;
  const result = done.job.result;
  const got = await fetchResult(result.file, signal);
  if (!got.ok) return got;
  tell(onProgress, { progress: 1, message: "Done", stage: "Done", state: "done" });
  const name = String(result.file).split(/[\\/]/).pop() || "shot.mp4";
  return { ok: true, file: new File([got.blob], name, { type: "video/mp4" }), path: result.file, width: result.width, height: result.height,
    frames: result.frames, seconds: done.job.seconds != null ? done.job.seconds : (performance.now() - started) / 1000, note: done.job.note || "" };
}
