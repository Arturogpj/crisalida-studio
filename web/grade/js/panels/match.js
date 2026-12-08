// panels/match.js: the AI tab (its id stays "match"). Top to bottom:
//  A  Repaint with the AI       -> ai.editFrame (MiniMax H3 inside WanGP) repaints the frame on screen, either into the picked
//                                  look (its ready "ai" words from looks.js, which the person may edit) or into the person's
//                                  own words. Then the result goes through B2: a colour table on every frame at once, a plain
//                                  verdict, and ONLY when the table follows badly (the light itself moved) the AI redraw of
//                                  the shot (Ripple), with its real cost. The words sent are shown, after the light-word rule.
//                                  Off, with one plain line, when WanGP is not reachable; the words can still be read and edited.
//  B1 a picture they have        -> match.analyse + matchLook (ordinary settings they can then change)
//  B2 one frame edited anywhere  -> pairlut.fitPairLut -> a colour table laid on every frame. The decision is pairlut's
//                                  `follows` / `quality` (how much of the edit the table leaves over), not changedShape.
//  C  colour tables              -> open a .cube, save this look's colours as one.
// The "Go further with the AI" button on a picked look (panels/looks.js) selects this tab and fires
// window "grade:ai-look" { id, title, words }: the AI block then switches to "In the look I picked" with those words.
// The heavy sums (match: up to 1.6 s, pairlut: 0.7 s, 2 s on flat graphics) run in a module worker made from a Blob, so the
// page never freezes; if the browser cannot make that worker they run here, after the "working" line has been painted.
import { h, fill, mod, currentLook, edit, decodePicture, pixels, download, dropArea } from "./ui.js";
import { normalize } from "../look.js";
import { recipeWords } from "./recipe.js";

const FIT_W = 480;
const OFF_LINE = "Off here. It works when this tool runs inside the studio, next to WanGP.";
const EXAMPLE = "For example: cold blue night, warm skin, deep black shadows";

// ---------- the worker ----------
let worker = null, workerDead = false, seq = 0;
const waiting = new Map();
function getWorker() {
  if (worker || workerDead || typeof Worker !== "function") return worker;
  try {
    const base = new URL("../", import.meta.url).href;
    const src = `import * as PL from ${JSON.stringify(base + "pairlut.js")}; import * as MA from ${JSON.stringify(base + "match.js")};
self.onmessage = (e) => { const { id, fn, args } = e.data; try {
  let r;
  if (fn === "fitPairLut") r = PL.fitPairLut(...args);
  else if (fn === "matchPicture") { const [ref, rw, rh, s, sw, sh, base] = args; r = MA.matchLook(MA.analyse(s, sw, sh), MA.analyse(ref, rw, rh), base); }
  else throw new Error("unknown");
  self.postMessage({ id, ok: true, r }, r && r.table && r.table.data ? [r.table.data.buffer] : []);
} catch (x) { self.postMessage({ id, ok: false, error: (x && x.message) || String(x) }); } };
self.postMessage({ ready: true });`;
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })), { type: "module" });
    worker.onmessage = e => {
      const d = e.data || {}; if (d.ready) return;
      const w = waiting.get(d.id); if (!w) return; waiting.delete(d.id);
      if (d.ok) w.resolve(d.r); else w.reject(Object.assign(new Error(d.error || "That did not work."), { plain: true }));
    };
    worker.onerror = e => { if (e && e.preventDefault) e.preventDefault(); dropWorker(); };
  } catch (e) { dropWorker(); }
  return worker;
}
function dropWorker() {
  workerDead = true; if (worker) { try { worker.terminate(); } catch (e) { /* gone */ } } worker = null;
  for (const [, w] of waiting) w.fallback(); waiting.clear();
}
/** Our own modules throw one plain sentence; anything else (a browser error) gets the fallback sentence. */
const plainError = (e, fallback) => { const m = e && e.message; return m && /^[A-Z][^{}<>]*\s[^{}<>]*\.$/.test(m) && !/Error|undefined|null|is not a function/.test(m) ? m : fallback; };
const twoFrames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
/** Runs fn off the page's thread when it can; here otherwise (after the busy line is on screen). */
async function heavy(fn, args, here) {
  const w = getWorker();
  if (w) {
    try {
      return await new Promise((resolve, reject) => {
        const id = ++seq;
        waiting.set(id, { resolve, reject, fallback: () => reject(Object.assign(new Error("no worker"), { fallback: true })) });
        w.postMessage({ id, fn, args });
      });
    } catch (e) { if (!e.fallback) throw e; }
  }
  await twoFrames();
  return here();
}

// The last "Go further with the AI" request, kept even if it arrives before this panel is mounted.
let pendingAsk = null;
if (typeof window !== "undefined") window.addEventListener("grade:ai-look", e => { pendingAsk = (e && e.detail) || {}; });

export function mount(el, store) {
  el.classList.add("pn", "pn-match", "ai-tab");
  const offs = [];
  let AI = null, status = null;           // ai.js and its answer (status.frameEdit / status.regrade)
  let LIB = null;                         // looks.js (for each look's ready "ai" words)
  let edited = null;                      // the last edited frame turned into a table: { blob, frame, shot, follows, host, words }

  const block = (title, line, ...body) => h("section.pn-way.ai-way",
    h("h3.ai-way-h", { text: title }),
    line ? h("p.ai-line", { text: line }) : null, ...body);
  const tagged = (k, area) => { area.dataset.k = k; return area; };
  function working(host, text, areas = []) {
    const line = h("div.pn-line.busy", h("i", { style: { width: "4%" } }));
    fill(host, h("div.pn-prog.pn-working", { role: "status" }, line, h("div.pn-pt", h("span", { text }))));
    areas.forEach(a => { a.classList.add("is-busy"); a.setAttribute("aria-busy", "true"); });
    return () => areas.forEach(a => { a.classList.remove("is-busy"); a.removeAttribute("aria-busy"); });
  }
  function sampleOf() {
    const e = store.engine; if (!e || typeof e.sample !== "function") return null;
    try { const s = e.sample(256); return s && s.width && (s.before || s.after) ? s : null; } catch (x) { return null; }
  }
  const isClip = () => { const c = store.clip; const n = c && c.info && c.info.frames; return !!(c && n > 1); };
  const aiOn = () => !!(status && status.frameEdit && AI && typeof AI.editFrame === "function");
  const offLine = () => status && status.wangp ? ((status.detail || "") + " So this is off.").trim() : OFF_LINE;

  // =====================================================================================================
  // A. Repaint with the AI
  // =====================================================================================================
  let choice = "look";                    // "look" | "own"
  let picked = null;                      // { id, title, ai } of the picked library look, or null
  let lookDirty = false;                  // the person changed the look's words: do not overwrite them
  const offBox = h("p.ai-off", { role: "status", hidden: true });
  const tabLook = h("button.ai-choice-b", { type: "button", role: "radio", "aria-checked": "true", "data-k": "look" },
    h("span.ai-choice-t", { text: "In the look I am editing" }), h("span.ai-choice-s", { text: "" }));
  const tabOwn = h("button.ai-choice-b", { type: "button", role: "radio", "aria-checked": "false", "data-k": "own" },
    h("span.ai-choice-t", { text: "In my own words" }), h("span.ai-choice-s", { text: "Describe it yourself" }));
  const choiceRow = h("div.ai-choice", { role: "radiogroup", "aria-label": "What should the AI repaint the frame into?" }, tabLook, tabOwn);

  const pickedLine = h("p.ai-picked");
  const lookWords = h("textarea.pn-words.ai-words", { "aria-label": "The words the AI gets for this look. You can change them.", rows: 8 });
  const putBack = h("button.pn-link.ai-putback", { type: "button", text: "Put the look's own words back", hidden: true });
  const paneLook = h("div.ai-pane", { "data-k": "look" }, pickedLine,
    h("label.ai-label", { text: "The words the AI gets. You may change them." }), lookWords, putBack);

  const ownWords = h("textarea.pn-words.ai-words", { placeholder: EXAMPLE, "aria-label": "Describe how the picture should look", rows: 4 });
  const paneOwn = h("div.ai-pane", { "data-k": "own", hidden: true },
    h("label.ai-label", { text: "How should the picture look? Colours, light, mood." }), ownWords,
    h("p.ai-tip", { text: "Describe the light, not the lamp: “a warm amber glow on her face”, not “candlelight”." }));

  const goAI = h("button.cr-btn.ai-go", { type: "button", text: "Repaint the first frame", disabled: true });
  const stopAI = h("button.pn-link", { type: "button", text: "Cancel", hidden: true });
  const whatHappens = h("div.ai-what",
    h("p", { text: "1. The AI repaints the first frame of the shot you are on. About half a minute. Every shape stays where it is." }),
    h("p", { text: "2. You look at it. Not happy? Change the words and press the button again." }),
    h("p", { text: "3. Happy? Then the AI redoes the whole shot to match it. Your sound is kept. Your own clip is never touched." }));
  const sentChanges = h("p.ai-changes", { hidden: true });
  const fullText = h("pre.pn-prompt.ai-prompt");
  const sentFold = h("details.pn-ask.ai-sent", h("summary", { text: "What is sent" }),
    h("p.ai-note", { text: "Your words go inside these fixed words, which keep the picture itself unchanged." }), sentChanges, fullText);
  const aiProg = progress();
  const aiOut = h("div.pn-result.ai-result");
  let aiCtl = null;

  const aiBlock = h("section.ai-main", { "aria-labelledby": "ai-main-h" },
    h("h2.ai-main-h", { id: "ai-main-h", text: "Redo this shot with the AI" }),
    offBox, choiceRow, paneLook, paneOwn,
    h("div.ai-go-row", goAI, stopAI), whatHappens, sentFold, aiProg.el, aiOut);

  const wordsNow = () => (choice === "look" ? lookWords.value : ownWords.value).trim();
  function setChoice(k, focus) {
    choice = k === "own" ? "own" : "look";
    for (const b of [tabLook, tabOwn]) { const on = b.dataset.k === choice; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; b.classList.toggle("is-on", on); }
    paneLook.hidden = choice !== "look"; paneOwn.hidden = choice !== "own";
    if (focus) (choice === "look" ? lookWords : ownWords).focus();
    showWords();
  }
  tabLook.addEventListener("click", () => setChoice("look", true));
  tabOwn.addEventListener("click", () => setChoice("own", true));
  choiceRow.addEventListener("keydown", e => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault(); e.stopPropagation(); setChoice(choice === "look" ? "own" : "look"); (choice === "look" ? tabLook : tabOwn).focus();
  });

  /** The name of the look as it was picked: the base (state.js keeps it next to the person's changes), else the look itself. */
  function pickedName() {
    let b = null; try { b = typeof store.base === "function" ? store.base() : null; } catch (e) { b = null; }
    return String((b && b.name) || currentLook(store).name || "").trim();
  }
  /** The library look that was picked (or null). */
  function lookOnClip() {
    if (!LIB || !Array.isArray(LIB.LOOKS)) return null;
    const name = pickedName();
    return name ? LIB.LOOKS.find(l => l.title === name) || null : null;
  }
  function showPicked() {
    const sub = tabLook.querySelector(".ai-choice-s");
    if (picked) {
      sub.textContent = picked.title;
      fill(pickedLine, h("span", { text: "Described from your look: " }), h("b", { text: picked.title }));
    } else {
      const name = pickedName();
      sub.textContent = name ? name : "None picked yet";
      fill(pickedLine, h("span", { text: name
        ? `“${name}” changes nothing yet, so there is nothing to describe. Pick a preset in Film, or write your own words.`
        : "No look yet. Pick a preset in Film, or write your own words." }));
    }
    putBack.hidden = !(picked && picked.ai && lookWords.value.trim() !== picked.ai);
  }
  /** The words for the look being edited: what its film is known for, then the recipe as it stands now, part by part. */
  function builtWords(l) {
    const L = currentLook(store), parts = [];
    const tidy = t => String(t || "").trim().replace(/[.\s]+$/, "");
    const lead = l && l.ai ? tidy(l.ai) : "";
    if (lead) parts.push(lead);
    const say = { camera: "shot on", stock: "film stock", lens: "lens", lab: "developed", skin: "skin", shadows: "shadows", highs: "highlights", greens: "greens", colour: "colour overall" };
    const quiet = new Set(["Natural", "Normal", "Clean white", "Modern and sharp"]);
    let R = []; try { R = recipeWords(L); } catch (e) { R = []; }
    for (const r of R) {
      if (!r.choice || (lead && (r.id === "camera" || r.id === "stock")) || quiet.has(r.choice)) continue;
      const line = tidy(String(r.line || "").replace("Needs a film camera.", ""));
      parts.push((say[r.id] || r.title.toLowerCase()) + ": " + r.choice.toLowerCase() + " (" + line.charAt(0).toLowerCase() + line.slice(1) + ")");
    }
    if (L.film && L.film.on && L.film.grain > 0.2) parts.push("visible film grain");
    if (L.lens && L.lens.glow >= 15) parts.push("a soft glow around bright lights");
    if (L.lens && L.lens.vignette >= 15) parts.push("darker corners");
    return parts.join("; ");
  }
  let lastAuto = "";
  /** Follow the look on the clip, unless the person already changed the words. */
  let lastName = null;                    // the picked look's name last time: only a new pick moves the words
  function syncPicked(force) {
    const name = pickedName();
    lastName = name;
    const l = lookOnClip();
    const it = typeof store.current === "function" ? store.current() : null;
    const auto = builtWords(l);
    picked = auto ? { id: (l && l.id) || "", title: (it && it.name) || (l && l.title) || name || "This look", ai: auto } : null;
    if (!lookDirty || force || lookWords.value.trim() === lastAuto) { lookWords.value = auto; lookDirty = false; }
    lastAuto = auto;
    showPicked(); showWords();
  }
  lookWords.addEventListener("input", () => { lookDirty = !!(picked ? lookWords.value.trim() !== picked.ai : lookWords.value.trim()); showPicked(); showWords(); });
  ownWords.addEventListener("input", showWords);
  putBack.addEventListener("click", () => { if (!picked) return; lookWords.value = picked.ai; lookDirty = false; showPicked(); showWords(); lookWords.focus(); });

  /** "Go further with the AI" from a picked look. */
  function takeAsk(d) {
    if (!d) return;
    const l = LIB && LIB.LOOKS ? (LIB.LOOKS.find(x => x.id === d.id) || LIB.LOOKS.find(x => x.title === d.title)) : null;
    const words = String(d.words || (l && l.ai) || "").trim();
    picked = { id: d.id || (l && l.id) || "", title: d.title || (l && l.title) || "This look", ai: (l && l.ai) || words };
    lookWords.value = words; lookDirty = !!(picked.ai && words !== picked.ai);
    setChoice("look"); showPicked();
    if (typeof aiBlock.scrollIntoView === "function") aiBlock.scrollIntoView({ block: "start", behavior: "smooth" });
  }
  const onAsk = e => { pendingAsk = null; takeAsk((e && e.detail) || {}); };
  if (pendingAsk) { const d = pendingAsk; pendingAsk = null; takeAsk(d); }
  window.addEventListener("grade:ai-look", onAsk);

  function showWords() {
    const t = wordsNow();
    const lw = AI && typeof AI.lightWords === "function" ? AI.lightWords(t) : { text: t, changes: [] };
    if (lw.changes.length) {
      sentChanges.hidden = false;
      sentChanges.textContent = "Changed before sending: " + lw.changes.map(([a, b]) => `“${a}” becomes “${b}”`).join(", ") + ". The AI paints any light source it is told about into the picture.";
    } else sentChanges.hidden = true;
    fullText.textContent = AI && typeof AI.editWords === "function" ? AI.editWords(t || "your words") : t;
    goAI.disabled = !aiOn() || !t || !!aiCtl;
    goAI.title = !aiOn() ? OFF_LINE : !t ? "Write or pick the words first." : "";
  }

  goAI.addEventListener("click", async () => {
    const t = wordsNow(); if (!t) { (choice === "look" ? lookWords : ownWords).focus(); return; }
    if (!aiOn() || aiCtl) return;
    if (isClip()) {      // the redo of a shot starts from its first frame, so that is the frame that gets repainted
      const S = store.project && store.project.shots, sh = S && S[store.shot | 0], first = sh ? sh.start : 0;
      if ((store.frame | 0) !== first && store.timeline) {
        try { store.timeline.pause(); store.timeline.seek(first); } catch (e) { /* */ }
        for (let i = 0; i < 40 && (store.frame | 0) !== first; i++) await new Promise(r => setTimeout(r, 50));
        await new Promise(r => setTimeout(r, 350));
      }
    }
    const img = await frameBlob(); if (!img) { aiProg.fail("Open a clip or a picture first."); return; }
    aiCtl = new AbortController(); goAI.disabled = true; stopAI.hidden = false; fill(aiOut);
    aiProg.busy("Sending the frame to the AI. This takes about half a minute.");
    let r;
    try { r = await AI.editFrame({ image: img, words: t }, { onProgress: p => aiProg.set(typeof p === "number" ? p : p && p.progress, p && p.message), signal: aiCtl.signal }); }
    catch (e) { r = { ok: false, error: (e && e.message) || "The AI did not answer." }; }
    stopAI.hidden = true; aiCtl = null; showWords();
    if (!r || !r.ok) { aiProg.fail(r && r.cancelled ? "Cancelled. Nothing was changed." : (r && r.error) || "The AI did not answer."); return; }
    aiProg.done(`Repainted in ${Math.round(r.seconds || 0)} s. Laying its colours on the clip.`);
    const label = choice === "look" && picked ? "AI: " + picked.title : "AI: " + t.slice(0, 40);
    await useEdited(r.image, label, aiOut, null, t);
    aiOut.prepend(h("div.pn-ref", h("img.pn-ai-img", { src: URL.createObjectURL(r.image), alt: "The frame as the AI repainted it" }),
      h("p.ai-note", { text: "The AI's frame. Drag it out to keep it; the studio keeps a copy in its results folder." })));
  });
  stopAI.addEventListener("click", () => aiCtl && aiCtl.abort());

  async function renderAI() {
    AI = await mod("ai");
    status = null;
    if (AI && typeof AI.aiStatus === "function") { try { status = await AI.aiStatus(); } catch (e) { status = null; } }
    if (!el.isConnected && !el.parentNode) return;
    const on = aiOn();
    offBox.hidden = on; offBox.textContent = on ? "" : offLine();
    aiBlock.classList.toggle("is-off", !on);
    showWords(); refreshOffers();
  }

  // =====================================================================================================
  // B1. a picture they have
  // =====================================================================================================
  const refOut = h("div");
  const refDrop = tagged("ref", dropArea({ big: "Drop a picture here", small: "or click to choose one", accept: "image/*", onFile: matchPicture }));
  const way1 = block("Make it look like a picture I have",
    "Drop a still you like. Your clip's light and colour move toward it, as settings you can change.",
    refDrop, refOut);

  async function matchPicture(file) {
    if (refDrop.classList.contains("is-busy")) return;
    const M = await mod("match");
    if (!M || typeof M.analyse !== "function" || typeof M.matchLook !== "function") { fill(refOut, h("p.pn-quiet", { text: "Matching a picture is not available right now." })); return; }
    const s = sampleOf();
    if (!s) { fill(refOut, h("p.pn-quiet", { text: "Open a clip or a picture first, then drop the picture to match." })); return; }
    const done = working(refOut, "Comparing your clip with the picture. A second or two.", [refDrop]);
    try {
      const pic = await decodePicture(file);
      const w = Math.min(320, pic.width), hh = Math.max(1, Math.round(pic.height * w / pic.width));
      const ref = pixels(pic.bitmap, w, hh), src = new Uint8ClampedArray(s.before || s.after);
      if (pic.bitmap.close) pic.bitmap.close();
      const before = currentLook(store);
      const raw = await heavy("matchPicture", [ref, w, hh, src, s.width, s.height, before],
        () => M.matchLook(M.analyse(src, s.width, s.height), M.analyse(ref, w, hh), before));
      const after = normalize(raw);
      after.name = "Matched to " + (file.name || "a picture").replace(/\.[^.]+$/, "");
      store.replace(after, { label: "Match a picture" });
      let said = [];
      try { const d = M.describeMatch ? M.describeMatch(before, after) : null; said = Array.isArray(d) ? d : d ? String(d).split(/(?<=\.)\s+/) : []; } catch (e) { said = []; }
      const url = URL.createObjectURL(file);
      fill(refOut, h("div.pn-ref", h("img", { src: url, alt: "The picture you matched" }),
        h("div", h("p.ai-label", { text: "What changed on your clip" }),
          said.length ? h("ul.pn-said", said.map(t => h("li", { text: t }))) : h("p.ai-note", { text: "The look moved toward the picture." }))),
        h("p.ai-note", { text: "Only the overall light and colour, not grain, lens or lighting. Undo goes back." }));
    } catch (e) {
      fill(refOut, h("p.pn-warn", { text: plainError(e, "That picture could not be matched.") }));
    } finally { done(); }
  }

  // =====================================================================================================
  // B2. one frame edited anywhere
  // =====================================================================================================
  const pairOut = h("div.pn-result");
  const saveOut = h("div");
  const saveFrame = h("button.cr-btn.cr-btn--quiet.pn-btn", { type: "button", text: "Save this frame", on: { click: onSaveFrame } });
  const editDrop = tagged("edited", dropArea({ big: "Drop the edited frame", small: "the same picture, with new colours", accept: "image/*", onFile: f => useEdited(f, "Edited frame", pairOut, editDrop, "") }));
  const step = (n, text, ...body) => h("li.pn-step", h("span.pn-step-n", { text: String(n) }), h("div", h("p.pn-step-t", { text }), ...body));
  const way2 = block("Edit one frame anywhere, the whole clip follows",
    "Change one frame's colours in any app. The same change goes on every frame.",
    h("ol.pn-steps",
      step(1, "Save the frame you are on.", h("div.pn-row", { style: { margin: "8px 0 0" } }, saveFrame), saveOut),
      step(2, "Change only its colours, in any app. Do not crop or move anything."),
      step(3, "Drop the edited copy here.", editDrop)),
    pairOut);

  async function frameBlob() {
    if (typeof store.sourceFrameBlob === "function") { try { const b = await store.sourceFrameBlob(); if (b) return b; } catch (e) { /* below */ } }
    const e = store.engine;
    if (e && typeof e.capture === "function") { try { return await e.capture({ before: true, full: true }); } catch (x) { /* none */ } }
    return null;
  }
  async function onSaveFrame() {
    const b = await frameBlob();
    if (!b) { fill(saveOut, h("p.pn-quiet", { text: "Open a clip or a picture first." })); return; }
    const base = ((store.clip && store.clip.name) || "frame").replace(/\.[^.]+$/, "");
    const name = `${base}_frame${String((store.frame | 0) + 1).padStart(5, "0")}.png`;
    download(b, name);
    fill(saveOut, h("p.ai-note", { text: `Saved ${name}, frame ${(store.frame | 0) + 1} untouched. Edit it, then drop it on step 3.` }));
  }

  /** An edited copy of the current frame -> a colour table on the clip at once, then plain words on how well it follows. */
  async function useEdited(file, label, host, area, words = "") {
    if (area && area.classList.contains("is-busy")) return;
    const PL = await mod("pairlut");
    if (!PL || typeof PL.fitPairLut !== "function") { fill(host, h("p.pn-quiet", { text: "Turning an edited frame into colours is not available right now." })); return; }
    const src = await frameBlob();
    if (!src) { fill(host, h("p.pn-quiet", { text: "Open a clip or a picture first, on the frame you edited." })); return; }
    const done = working(host, "Comparing the edited frame with the original. A second or two.", area ? [area] : []);
    try {
      const a = await decodePicture(src), b = await decodePicture(file);
      const w = Math.min(FIT_W, a.width), hh = Math.max(1, Math.round(a.height * w / a.width));
      const ratioA = a.width / a.height, ratioB = b.width / b.height, sizeA = [a.width, a.height], sizeB = [b.width, b.height];
      const pa = pixels(a.bitmap, w, hh), pb = pixels(b.bitmap, w, hh);
      if (a.bitmap.close) a.bitmap.close(); if (b.bitmap.close) b.bitmap.close();
      const res = await heavy("fitPairLut", [pa, pb, w, hh, { size: 25 }], () => PL.fitPairLut(pa, pb, w, hh, { size: 25 }));
      if (!res || !res.table) throw Object.assign(new Error("No colour table came out of these two pictures."), { plain: true });
      const name = label + " " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const id = store.addLut(res.table, name);
      edit(store, L => { L.lut.id = id; L.lut.amount = 100; L.lut.where = "first"; }, "Colours from an edited frame");
      const follows = res.follows !== undefined ? !!res.follows : (res.fit || 0) >= 0.6;
      const quality = res.quality || (follows ? "good" : "poor");
      edited = { blob: file, frame: store.frame | 0, shot: store.shot | 0, follows, host, words: String(words || "") };
      const carried = Math.round((res.explained !== undefined ? res.explained : res.fit || 0) * 100);
      const off = Math.max(1, Math.round((res.leftoverArea || 0) * 100));
      const sizeNote = sizeB[0] !== sizeA[0] || sizeB[1] !== sizeA[1]
        ? (Math.abs(ratioA - ratioB) > 0.02
          ? `Your copy is ${sizeB[0]} x ${sizeB[1]}, a different shape from the frame (${sizeA[0]} x ${sizeA[1]}), so it was stretched to fit. Keep the frame's size for the best result.`
          : `Your copy came back at ${sizeB[0]} x ${sizeB[1]}, so it was resized to ${sizeA[0]} x ${sizeA[1]} and lined up first.`)
        : "";
      const meter = h("div.pn-meter", h("span", { text: "How much of the edit the clip carries" }), h("b", { text: carried + "%" }));
      const strength = h("p.ai-note", { text: "Undo takes it off. Its strength is in Colour, under More controls." });
      const notes = [sizeNote ? h("p.ai-note", { text: sizeNote }) : null,
        res.note && /lined up/.test(res.note) && !sizeNote ? h("p.ai-note", { text: res.note.split(/(?<=\.)\s+/).filter(t => /lined up/.test(t)).join(" ") }) : null];
      const offer = h("div.pn-offer");
      if (quality === "good") {
        fill(host, h("p.pn-verdict.is-good", { text: "Done. The whole clip now follows." }),
          h("p.ai-note", { text: "The colour change is on every frame as a colour table. Nothing was redrawn. Press B to compare." }),
          meter, ...notes, strength, offer);
        renderOffer(offer);
      } else if (quality === "fair") {
        fill(host, h("p.pn-verdict.is-fair", { text: "Done. The clip follows most of it." }),
          h("p.ai-note", { text: `About ${off}% of the frame changed in a way one colour change cannot repeat. Press B to compare.` }),
          meter, ...notes, strength, offer);
        renderOffer(offer);
      } else {
        fill(host, h("p.pn-verdict.is-poor", { text: "A colour change cannot carry all of this." }),
          h("p.ai-note", { text: "The edit moved the light or changed things; a colour table changes each colour the same everywhere." }),
          h("p.ai-note", { text: `That part is on the clip now. About ${off}% of the frame still looks different.` }),
          meter, ...notes, strength, offer);
        renderOffer(offer);
      }
    } catch (e) {
      fill(host, h("p.pn-warn", { text: plainError(e, "These two pictures could not be compared.") }));
    } finally { done(); }
  }

  // ---- the AI redraw of the shot: only offered when the table follows badly ----
  let rgCtl = null;
  function renderOffer(host) {
    if (!host || !host.isConnected) return;
    const ready = !!(status && status.regrade && AI && typeof AI.regradeClip === "function");
    const shots = store.project && store.project.shots, sh = shots && shots[store.shot | 0];
    const total = (store.clip && store.clip.info && store.clip.info.frames) || 0;
    const start = sh ? sh.start : 0, frames = sh ? sh.end - sh.start : total;
    let why = "", goStart = null;
    if (!ready) why = offLine();
    else if (!isClip()) why = "A redo needs a clip. A still picture is open now.";
    else if (!edited || edited.frame !== start) {
      why = `The redo starts from the shot's first frame (${start + 1}); the frame you repainted is ${((edited && edited.frame) | 0) + 1}. Repaint again: it goes to the first frame by itself.`;
      if (typeof store.setFrame === "function") goStart = h("button.pn-link", { type: "button", text: `Go to frame ${start + 1}`, on: { click: () => store.setFrame(start, { from: "match" }) } });
    }
    const go = h("button.cr-btn.pn-btn", { type: "button", text: "Good. Redo the whole shot", disabled: !!why });
    // the size of the redo: smaller is faster. Never more than 1080.
    let tall = 720; try { const t = +localStorage.getItem("grade-redo-height"); if ([480, 720, 1080].includes(t)) tall = t; } catch (e) { /* */ }
    const srcTall = (store.clip && store.clip.info && store.clip.info.height) || 0;
    const sizeSel = h("select.pn-select.rc-sel", { "aria-label": "Size of the redo" }, [480, 720, 1080].map(v => h("option", { value: String(v), text: v + "p" + (v === 480 ? " (fastest)" : v === 1080 ? " (slowest, sharpest)" : "") + (srcTall && v > srcTall ? ", more than your clip has" : "") })));
    sizeSel.value = String(tall);
    sizeSel.addEventListener("change", () => { tall = +sizeSel.value; try { localStorage.setItem("grade-redo-height", String(tall)); } catch (e) { /* */ } });
    const sizeRow = h("div.rc-row", h("div.rc-head", h("span.rc-t", { text: "Size" }), sizeSel), h("p.rc-line", { text: "The AI works at this size. The repainted frame is shrunk to match. The result is put back at your clip's own size." }));
    const stop = h("button.pn-link", { type: "button", text: "Cancel", hidden: true });
    const prog = progress();
    const secs = Math.max(1, Math.round(frames / ((store.clip && store.clip.info && store.clip.info.fps) || 24)));
    go.addEventListener("click", async () => {
      if (!edited || go.disabled) return;
      rgCtl = new AbortController(); go.disabled = true; stop.hidden = false; prog.busy("Sending the shot to the AI. About a minute or more.");
      let r;
      try {
        const clip = store.clip || {};
        r = await AI.regradeClip({ file: clip.file, path: clip.path, start, frames, still: edited.blob, words: edited.words || "", height: tall },
          { onProgress: p => prog.set(typeof p === "number" ? p : p && p.progress, p && (p.message || p.stage)), signal: rgCtl.signal });
      } catch (e) { r = { ok: false, error: (e && e.message) || "The AI did not answer." }; }
      stop.hidden = true; go.disabled = false; rgCtl = null;
      if (!r || !r.ok) { prog.fail(r && r.cancelled ? "Cancelled. Nothing was changed." : (r && r.error) || "The AI did not answer."); return; }
      const t = r.seconds || 0;
      prog.done(`Redone in ${t >= 90 ? Math.round(t / 60) + " min" : Math.round(t) + " s"}.`);
      const keep = h("button.cr-btn.pn-btn", { type: "button", text: "Keep it: open the new shot" });
      const drop = h("button.cr-btn.cr-btn--quiet.pn-btn", { type: "button", text: "Throw it away" });
      const res = h("div.ai-keep", h("p.ai-label", { text: "The new shot is ready" }),
        h("p.ai-note", { text: "Keep it and it opens here as a new clip, with your sound. Your own clip stays on your disk, untouched." }), h("div.pn-row", keep, drop));
      keep.addEventListener("click", async () => { try { await store.openClip(r.file); } catch (e) { prog.fail("The new shot could not be opened."); } });
      drop.addEventListener("click", () => { res.remove(); prog.done("Thrown away. Nothing was changed."); });
      host.append(res);
    });
    stop.addEventListener("click", () => rgCtl && rgCtl.abort());
    fill(host, h("p.ai-label", { text: "Happy with the frame? Redo the whole shot" }),
      h("p.ai-note", { text: "Not happy? Change the words above and repaint again. Nothing slow has run yet." }),
      h("p.ai-note", { text: "The AI draws every frame of the shot again to match the repainted frame, so the new light moves with what is in the shot." }),
      sizeRow,
      h("p.ai-note", { text: `About a minute per 3 seconds of clip at 720p (this shot is about ${secs} s long). Fine detail gets a little softer.` }),
      h("div.pn-row", go, stop), why ? h("p.pn-why", { text: why }) : null, goStart, prog.el);
  }
  const refreshOffers = () => el.querySelectorAll(".pn-offer").forEach(o => { if (o.childNodes.length) renderOffer(o); });

  // =====================================================================================================
  // C. colour tables
  // =====================================================================================================
  const cubeOut = h("div");
  const bakeBtn = h("button.cr-btn.cr-btn--quiet.pn-btn", { type: "button", text: "Save this look's colours as a .cube", on: { click: saveCube } });
  const cubeDrop = tagged("cube", dropArea({ big: "Open a .cube file", small: "drop it here or click", accept: ".cube,text/plain", onFile: openCube }));
  const tables = h("section.pn-group.pn-tables.ai-way", h("h3.ai-way-h", { text: "Colour tables (.cube files)" }),
    h("p.ai-line", { text: "A colour table (also called a LUT) tells each colour what to become. Most editing apps open and save them." }),
    cubeDrop, h("div.pn-row", bakeBtn), cubeOut);
  async function openCube(file) {
    const PL = await mod("pairlut");
    if (!PL || typeof PL.parseCube !== "function") { fill(cubeOut, h("p.pn-quiet", { text: "Opening colour tables is not available right now." })); return; }
    try {
      const t = PL.parseCube(await file.text());
      const name = (t.title || file.name.replace(/\.cube$/i, "")).slice(0, 80);
      const id = store.addLut({ size: t.size, data: t.data }, name);
      edit(store, L => { L.lut.id = id; L.lut.amount = 100; }, "Open a colour table");
      fill(cubeOut, h("p.ai-note", { text: `“${name}” is on your clip now. Undo takes it off. Its strength is in Colour, under More controls.` }));
    } catch (e) { fill(cubeOut, h("p.pn-warn", { text: (e && e.message) || "That file is not a colour table." })); }
  }
  async function saveCube() {
    const e = store.engine, PL = await mod("pairlut");
    if (!e || typeof e.bakeLut !== "function" || !PL || typeof PL.toCube !== "function") { fill(cubeOut, h("p.pn-quiet", { text: "Saving the colours as a table is not available right now." })); return; }
    const done = working(cubeOut, "Writing the colour table.", [cubeDrop]);
    try {
      const L = currentLook(store), t = await e.bakeLut(L, 33);
      const title = L.name || "Look", file = (title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "_") || "Look") + ".cube";
      download(new Blob([PL.toCube(t, title)], { type: "text/plain" }), file);
      fill(cubeOut, h("p.ai-note", { text: `Saved ${file}. Colours only: grain, glow, dark corners, bars and parts cannot go in a table.` }));
    } catch (x) { fill(cubeOut, h("p.pn-warn", { text: (x && x.message) || "The colours could not be saved." })); }
    finally { done(); }
  }
  function refreshBake() { const e = store.engine; bakeBtn.hidden = !(e && typeof e.bakeLut === "function"); }

  // ---------- progress line ----------
  function progress() {
    const bar = h("i"), line = h("div.pn-line", bar), t = h("span"), pc = h("span.pn-mono");
    const el2 = h("div.pn-prog", { hidden: true }, line, h("div.pn-pt", t, pc));
    return {
      el: el2,
      busy(msg) { el2.hidden = false; line.classList.add("busy"); bar.style.width = "4%"; t.textContent = msg || ""; pc.textContent = ""; },
      set(p, msg) { el2.hidden = false; if (Number.isFinite(p)) { const v = p > 1 ? p / 100 : p; bar.style.width = Math.round(v * 100) + "%"; pc.textContent = Math.round(v * 100) + "%"; } if (msg) t.textContent = msg; },
      done(msg) { line.classList.remove("busy"); bar.style.width = "100%"; t.textContent = msg; pc.textContent = ""; },
      fail(msg) { el2.hidden = false; line.classList.remove("busy"); bar.style.width = "0"; t.textContent = msg; pc.textContent = ""; },
    };
  }

  const hdrBlock = h("section.ai-main.ai-hdr", { "aria-labelledby": "ai-hdr-h" },
    h("h2.ai-main-h", { id: "ai-hdr-h", text: "Make it HDR" }),
    h("p.ai-note", { text: "HDR gives brighter lights and deeper darks on screens that can show them. The AI rebuilds the whole clip for that." }),
    h("p.ai-note", { text: "It runs in Refine, the studio's other tool. Save your video here first, then open it there and choose Convert to HDR." }),
    h("div.pn-row", h("a.cr-btn.cr-btn--quiet.pn-btn", { href: "../refine/", target: "_blank", rel: "noopener", text: "Open Refine in a new tab" })));
  fill(el, aiBlock, hdrBlock,
    h("div.ai-sep", h("span", { text: "Without the AI" })),
    way1, way2, tables);
  setChoice("look"); refreshBake(); showWords(); renderAI();
  mod("looks").then(m => {
    LIB = m && Array.isArray(m.LOOKS) ? m : null;
    if (picked && picked.id) { const l = LIB && LIB.LOOKS.find(x => x.id === picked.id); if (l) picked.ai = l.ai || picked.ai; showPicked(); showWords(); }
    else syncPicked(true);              // an early "Go further with the AI" already filled the words: keep them
    if (pendingAsk) { const d = pendingAsk; pendingAsk = null; takeAsk(d); }
  });
  if (store.on) {
    offs.push(store.on("shot", refreshOffers));
    offs.push(store.on("look", d => { if (d && d.live) return; syncPicked(false); }));
    offs.push(store.on("tab", d => { if (d && d.tab === "match") { syncPicked(false); if (!aiOn()) renderAI(); } }));
    offs.push(store.on("source", () => { edited = null; el.querySelectorAll(".pn-offer").forEach(o => fill(o)); refreshBake(); }));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); window.removeEventListener("grade:ai-look", onAsk); if (aiCtl) aiCtl.abort(); if (rgCtl) rgCtl.abort(); } };
}
