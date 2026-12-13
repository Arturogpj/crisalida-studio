// panels/maskjobs.js: the AI work for layers (finding a person, following it, working out distances), shared by the layer list
// (things.js), the chosen layer (layer.js) and the Effects cards (fx.js).
// What the hub can do (status), following a clicked part through its shot, working out distances for a shot. A job is
// known by a key ("follow:<part id>", "depth"); its words and progress go out as the store event "maskjob".
import { mod } from "./ui.js";
import { shotAt, MAX_MATTES } from "../look.js";

export const NO_HUB = "Needs WanGP running on this computer.";
const jobs = new Map();   // key -> {text, progress, ctl}
let st = null, stAt = 0;

/** What the mask tools can do here (asked again after 20 s). -> {click, follow, depth, detail, reached} */
export async function status(fresh = false) {
  if (st && !fresh && Date.now() - stAt < 20000) return st;
  const ai = await mod("ai");
  st = ai && typeof ai.maskStatus === "function" ? await ai.maskStatus() : { ok: false, click: false, follow: false, depth: false, detail: NO_HUB, reached: false };
  stAt = Date.now();
  return st;
}
/** The plain sentence for a disabled AI button. */
export function why(s) {
  if (!s || !s.reached) return NO_HUB;
  return s.detail || "The studio here cannot make masks yet.";
}

export const jobOf = key => jobs.get(key) || null;
export function stop(key) { const j = jobs.get(key); if (j && j.ctl) j.ctl.abort(); }
function tell(store, key, j) { if (j) jobs.set(key, j); else jobs.delete(key); store.emit("maskjob", { key, job: j || null }); }
/** "Following it: frame 40 of 192" from the job's progress, or the hub's own words while it waits for WanGP. */
function words(p, what, n) {
  if (p && p.message && (p.state === "queued" || /^First time|download/.test(p.message))) return p.message;
  const k = Math.max(0, Math.min(n, Math.round((+p.progress || 0) * n)));
  return `${what}: frame ${k} of ${n}`;
}

const newKey = () => "m-" + Date.now().toString(36).slice(-5) + Math.random().toString(36).slice(2, 5);
/** Keeps the project's mattes map small: entries no look points at go first, oldest first. */
export function prune(store) {
  const M = store.project.mattes || (store.project.mattes = {}), keys = Object.keys(M);
  if (keys.length <= MAX_MATTES) return;
  const used = new Set(); for (const it of store.looks()) for (const t of it.look.things || []) if (t.mask && t.mask.ref) used.add(t.mask.ref);
  for (const k of keys) { if (Object.keys(M).length <= MAX_MATTES) break; if (!used.has(k) && k !== "m-depth") delete M[k]; }
}
function clipFacts(store) { const c = store.project.clip || {}; return { name: c.name || "", frames: c.frames | 0, width: c.width | 0, height: c.height | 0 }; }
function merged(a, b) {
  const all = [...(a || []), ...(b || [])].map(r => [r[0] | 0, r[1] | 0]).filter(r => r[1] > r[0]).sort((x, y) => x[0] - y[0]), out = [];
  for (const r of all) { const l = out[out.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else out.push(r); }
  return out;
}

/** Follow a clicked part through the shot of the clicks. -> the mattes key, or null */
export async function follow(store, { partId, session, frame, clicks }) {
  const ai = await mod("ai"); if (!ai) return null;
  const key = "follow:" + partId, P = store.project, s = P.shots[shotAt(P, frame)] || { start: 0, end: P.clip.frames };
  const L = store.look(), t = L.things.find(x => x.id === partId), old = t && t.mask && t.mask.ref && P.mattes && P.mattes[t.mask.ref];
  const ctl = new AbortController(), n = s.end - s.start;
  tell(store, key, { text: `Following it: frame 0 of ${n}`, progress: 0, ctl });
  const r = await ai.maskFollow({ session, start: s.start, end: s.end, merge: old ? old.ref : undefined },
    { signal: ctl.signal, onProgress: p => tell(store, key, { text: words(p, "Following it", n), progress: +p.progress || 0, ctl }) });
  if (!r.ok) { tell(store, key, null); if (!r.cancelled) store.toast(r.error || "The part could not be followed through the shot.", "bad"); else store.say("Stopped. The part keeps the frames it had."); return null; }
  const mk = t && t.mask && t.mask.ref && old ? t.mask.ref : newKey();
  P.mattes = P.mattes || {};
  P.mattes[mk] = { kind: "mask", ref: String(r.matte), width: r.width | 0, height: r.height | 0, frames: r.frames | 0, clip: clipFacts(store),
    covers: Array.isArray(r.covers) && r.covers.length ? r.covers : merged(old && old.covers, [[s.start, s.end]]),
    clicks: [...((old && old.clicks) || []), ...clicks].slice(-64), made: { model: "SAM + MatAnyone", seconds: +r.seconds || 0, date: new Date().toISOString() } };
  prune(store);
  tell(store, key, null);
  store.emit("project", { mattes: true });
  return mk;
}

/** Distances (near to far) for the shot on screen (all: every shot of the clip that has none yet), kept as the clip's one depth
 *  entry ("m-depth"). -> true when done */
export async function depth(store, { all = false, quiet = false } = {}) {
  const ai = await mod("ai"); if (!ai || jobs.has("depth")) return false;
  const P = store.project, old = P.mattes && P.mattes["m-depth"], fits = old && store.mattes && store.mattes.depth();
  const shots = all ? P.shots.filter(s => !(fits && covers(old, s))) : [P.shots[store.shot] || { start: 0, end: P.clip.frames }];
  if (!shots.length) return true;
  const list = shots.map(s => [s.start, s.end]), n = list.reduce((a, r) => a + r[1] - r[0], 0), ctl = new AbortController();
  tell(store, "depth", { text: `Working out distances: frame 0 of ${n}`, progress: 0, ctl });
  const r = await ai.depthFor({ clip: store.clip, frames: P.clip.frames, shots: list, merge: fits ? old.ref : undefined },
    { signal: ctl.signal, onProgress: p => tell(store, "depth", { text: words(p, "Working out distances", n), progress: +p.progress || 0, ctl }) });
  tell(store, "depth", null);
  if (!r.ok) { if (!r.cancelled) { if (!quiet) store.toast(r.error || "The distances could not be worked out.", "bad"); } else store.say("Stopped. No distances were kept for this shot."); return false; }
  P.mattes = P.mattes || {};
  P.mattes["m-depth"] = { kind: "depth", ref: String(r.matte), width: r.width | 0, height: r.height | 0, frames: r.frames | 0, clip: clipFacts(store),
    covers: Array.isArray(r.covers) && r.covers.length ? r.covers : merged(fits ? old.covers : [], list), clicks: [],
    made: { model: "Depth Anything V2", seconds: +r.seconds || 0, date: new Date().toISOString() } };
  prune(store);
  store.emit("project", { mattes: true });
  if (!quiet) store.say("This shot has distances now: fog thickens far away, and By distance parts follow them.");
  return true;
}
const covers = (m, s) => !!(m && ((m.covers || []).some(r => r[0] <= s.start && r[1] >= s.end) || !(m.covers && m.covers.length)));
/** When a clip opens: distances for every shot, worked out on their own when WanGP is running and the model is here. */
export async function autoDepth(store) {
  if (!store.clip || store.clip.kind !== "video" || jobs.has("depth")) return false;
  const st = await status(true); if (!st.depth || st.depthFirst) return false;   // its model is not here yet: it comes down when the person asks for distances
  const P = store.project, d = store.mattes && store.mattes.depth();
  if (d && P.shots.every(s => covers(d, s))) return false;
  return depth(store, { all: true, quiet: true });
}

/** Does the shot on screen have distances? */
export function shotHasDepth(store) {
  const d = store.mattes && store.mattes.depth(); if (!d) return false;
  const s = store.project.shots[store.shot]; if (!s) return false;
  return (d.covers || []).some(r => r[0] <= s.start && r[1] >= s.end) || (!d.covers || !d.covers.length);
}
