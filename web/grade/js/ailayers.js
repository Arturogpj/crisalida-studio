// ailayers.js: AI layers (owner, 11 Dec: "everything should be controllable from the app ... in a layer fashion"). A shot the AI
// redid (Ripple) never replaces the clip: it becomes a layer over it, under the grade, listed in the layer column under "Whole
// shot", with an eye, a strength and an optional mask (one of the shot's parts, or everywhere but it). The original is always
// underneath: hide the layer and it is back.
//
// Data: project.ai (look.js normalizeAi). Pixels: the redone file stays on the hub (WanGP's outputs); each layer gets a hidden
// <video> here, kept on the clip's frame (prepare), and handed to the engine (setAiSource / setAiLayers).
//   createAiLayers(store, { clipFile, call }) -> {
//     list()                    the project's AI layers
//     add({path, start, end, words, name}) -> the new layer (shown at once, the eye on)
//     update(id, patch), remove(id)
//     prepare(frame, {playing, exact}) -> Promise: every layer that shows on this frame is on it (exact: also while saving)
//     active(frame)             whether a layer shows on this frame (so the page waits for it)
//     sync()                    after a new project: load what is new, drop what went
//   }
import { normalizeAi, MAX_AI } from "./look.js";

export function createAiLayers(store, { clipFile, fileUrl, call }) {
  const vids = new Map();        // id -> {el, url, path, ready, error}
  const fpsOf = () => (store.clip && store.clip.info && store.clip.info.fps) || (store.project && store.project.clip && store.project.clip.fps) || 24;
  const list = () => (store.project && Array.isArray(store.project.ai) ? store.project.ai : []);

  function push() {
    call("setAiLayers", list().filter(a => a.on && vids.get(a.id) && vids.get(a.id).ready)
      .map(a => ({ id: a.id, start: a.start, end: a.end, amount: a.amount / 100, mask: a.mask, invert: a.invert })));
  }
  function drop(id) {
    const v = vids.get(id); if (!v) return;
    call("setAiSource", id, null);
    if (v.el) { try { v.el.pause(); v.el.removeAttribute("src"); v.el.load(); } catch (_) { /* */ } v.el.remove(); }
    if (v.url) URL.revokeObjectURL(v.url);
    vids.delete(id);
  }
  async function load(a) {
    if (vids.has(a.id)) return;
    const v = { path: a.path, ready: false, error: "" }; vids.set(a.id, v);
    const el = document.createElement("video");
    el.className = "srcvid ai-layer"; el.muted = true; el.playsInline = true; el.preload = "auto";
    if (fileUrl) el.src = fileUrl(a.path);           // streamed from the studio (it seeks by range): not held in memory
    else {
      const r = await clipFile(a.path);
      if (vids.get(a.id) !== v) return;
      if (!r || !r.ok) { v.error = (r && r.error) || "The AI's video could not be read."; store.emit("ai", { id: a.id }); return; }
      v.url = URL.createObjectURL(r.file); el.src = v.url;
    }
    (store.stage || document.body).appendChild(el);
    try {
      await new Promise((ok, no) => { el.addEventListener("loadeddata", ok, { once: true }); el.addEventListener("error", () => no(new Error("unreadable")), { once: true }); setTimeout(() => no(new Error("slow")), 30000); });
    } catch (e) { if (vids.get(a.id) === v) { v.error = "The AI's video could not be read. It may have been moved or deleted."; store.emit("ai", { id: a.id }); } return; }
    if (vids.get(a.id) !== v) return;
    v.el = el; v.ready = true;
    call("setAiSource", a.id, el); push();
    await prepare(store.frame | 0, {});
    store.emit("ai", { id: a.id });
    if (store.requestRender) store.requestRender();
  }
  // ---- a redo still running on the studio: it lands as a layer even if this page froze or was reloaded meanwhile ----
  const JOBS = "grade-ai-jobs";
  const clipKey = () => String((store.clip && (store.clip.path || store.clip.name)) || "");
  const jobs = () => { try { const j = JSON.parse(localStorage.getItem(JOBS) || "[]"); return Array.isArray(j) ? j : []; } catch (e) { return []; } };
  const saveJobs = j => { try { localStorage.setItem(JOBS, JSON.stringify(j.slice(-12))); } catch (e) { /* */ } };
  const following = new Set();
  function watch(job) {                              // job: { id, start, end, words }
    saveJobs(jobs().filter(j => j.id !== job.id).concat([Object.assign({ clip: clipKey(), at: Date.now() }, job)]));
    follow(job.id);
  }
  function forget(id) { saveJobs(jobs().filter(j => j.id !== id)); }
  async function follow(id) {
    if (following.has(id)) return; following.add(id);
    try {
      for (let misses = 0; ;) {
        const j = jobs().find(x => x.id === id); if (!j) return;
        let r = null; try { r = await fetch("../api/grade/job/" + encodeURIComponent(id), { cache: "no-store" }); } catch (e) { r = null; }
        if (r && r.status === 404) { forget(id); return; }
        const d = r && r.ok ? await r.json().catch(() => null) : null;
        if (!d) { if (++misses > 60) return; }
        else if (d.state === "done" && d.result && d.result.file) {
          forget(id);
          if (j.clip && j.clip !== clipKey()) return;    // another clip is open: it stays in the results folder
          if (!list().some(a => a.path === d.result.file)) add({ path: d.result.file, start: j.start, end: j.end, words: j.words });
          return;
        } else if (d.state === "cancelled" || d.state === "error") { forget(id); return; }
        await new Promise(ok => setTimeout(ok, 2000));
      }
    } finally { following.delete(id); }
  }
  function sync() {
    for (const j of jobs()) if (!j.clip || j.clip === clipKey()) follow(j.id);
    const ids = new Set(list().map(a => a.id));
    for (const id of [...vids.keys()]) if (!ids.has(id) || vids.get(id).path !== (list().find(a => a.id === id) || {}).path) drop(id);
    for (const a of list()) load(a);
    push();
  }
  function seek(el, t) {
    return new Promise(r => {
      let done = false; const end = () => { if (done) return; done = true; el.removeEventListener("seeked", end); r(); };
      el.addEventListener("seeked", end); el.currentTime = t; setTimeout(end, 2000);
    });
  }
  const shows = (a, f) => a.on && a.amount > 0 && f >= a.start && f < a.end && vids.get(a.id) && vids.get(a.id).ready;
  function active(frame) { return list().some(a => shows(a, frame)); }
  function prepare(frame, { playing = false, exact = false } = {}) {
    const fps = fpsOf(), waits = [];
    for (const a of list()) {
      const v = vids.get(a.id); if (!v || !v.ready) continue;
      const el = v.el;
      if (!shows(a, frame)) { if (!el.paused) el.pause(); continue; }
      const t = Math.min((frame - a.start + 0.5) / fps, Math.max(0, (el.duration || 1e9) - 0.5 / fps));
      if (playing && !exact) {           // plays along; pulled back when it drifts more than two frames
        if (el.paused) { el.currentTime = t; el.play().catch(() => {}); }
        else if (Math.abs(el.currentTime - t) > 2 / fps) el.currentTime = t;
        continue;
      }
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - t) > 0.25 / fps) waits.push(seek(el, t));
    }
    return Promise.all(waits);
  }
  function changed(label) {
    push();
    store.emit("project", { ai: true });
    if (label && store.say) store.say(label);
    if (store.requestRender) store.requestRender();
  }
  function add({ path, start, end, words = "", name = "" }) {
    const P = store.project; if (!P) return null;
    P.ai = normalizeAi(P.ai || []);
    if (P.ai.length >= MAX_AI) P.ai.shift();          // the oldest goes; its file stays in WanGP's outputs
    const n = P.ai.length + 1, id = "ai-" + Date.now().toString(36);
    const short = String(words || "").trim().replace(/\s+/g, " ");
    const entry = normalizeAi([{ id, path, start, end, words, on: true, amount: 100,
      name: name || (short ? "AI: " + (short.length > 28 ? short.slice(0, 27) + "…" : short) : "AI " + n) }])[0];
    for (const a of P.ai) if (a.start < entry.end && entry.start < a.end) a.on = false;   // the new one shows; older ones on this shot hide
    P.ai.push(entry);
    load(entry); changed("Added the AI layer. Hide it to see your original.");
    return entry;
  }
  function update(id, patch, { live = false } = {}) {
    const a = list().find(x => x.id === id); if (!a) return;
    Object.assign(a, normalizeAi([Object.assign({}, a, patch)])[0], { id: a.id });
    if (live) { push(); if (store.requestRender) store.requestRender(); return; }   // while a slider moves: picture only
    changed();
  }
  function remove(id) {
    const P = store.project; if (!P) return;
    P.ai = list().filter(a => a.id !== id); drop(id);
    changed("Removed the AI layer. Its video stays in WanGP's outputs.");
  }
  const state = id => { const v = vids.get(id); return !v ? "loading" : v.error ? v.error : v.ready ? "ok" : "loading"; };
  return { list, add, update, remove, prepare, active, sync, state, watch, forget };
}
