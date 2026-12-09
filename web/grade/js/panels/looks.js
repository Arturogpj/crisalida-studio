// panels/looks.js: the wall of looks. The user's own frame in every look (engine.thumb, made a few per frame, the visible
// ones first, started again when the clip or the shot changes), grouped by FAMILIES. Pointing at a tile (or giving it the
// keyboard focus) shows that look on the big picture after a short rest (store.preview) and its title, credit and one line
// in a fixed block at the top of the tab; "Everything about it" opens all its facts inside the panel. Clicking applies it
// (one undo step). "See every look big" opens the wall over the picture (panels/wall.js). Strength slider and "My looks"
// (saved in the hub's kv, or in this browser when there is no hub).
import { h, fill, mod, currentLook, explainReady, visible, edit } from "./ui.js";
import { bindSlider } from "./slider.js";
import { neutral, normalize, fromPartial, diff } from "../look.js";
import { openWall } from "./wall.js";

const PER_FRAME = 2, MY_KEY = "my-looks", PREVIEW_MS = 120, LEAVE_MS = 90;
const raf = () => new Promise(r => requestAnimationFrame(() => r()));
const UNTOUCHED = { id: "untouched", title: "Untouched", untouched: true };

export function mount(el, store) {
  el.classList.add("pn", "pn-looks");
  const offs = [];
  let LIB = { FAMILIES: [], LOOKS: [] }, libNote = "", my = [], tiles = [], gen = 0, running = false, applied = "";
  let wall = null;
  const seen = new Set();
  const io = new IntersectionObserver(es => { for (const e of es) (e.isIntersecting ? seen.add(e.target) : seen.delete(e.target)); if (es.some(e => e.isIntersecting)) pump(); }, { rootMargin: "200px 0px" });

  // ---- the top of the tab: the wall button and the block about the look under the pointer ----
  const wallBtn = h("button.cr-btn.pn-btn.wide.pn-wallbtn", { type: "button", text: "See every look big", title: "Every look on your picture, large, over the picture" });
  wallBtn.addEventListener("click", () => openTheWall());
  const peekCap = h("span.cr-cap.pn-peek-cap", { text: "In use" });
  const moreBtn = h("button.pn-link.pn-peek-more", { type: "button", text: "Everything about it" });
  const peekT = h("h3.pn-peek-t");
  const peekC = h("p.pn-peek-c");
  const peekS = h("p.pn-peek-s");
  const peek = h("div.pn-peek", { "aria-live": "polite" }, h("div.pn-peek-top", peekCap, moreBtn), peekT, peekC, peekS);
  moreBtn.addEventListener("click", () => openFacts(peekEntry()));

  // the look in use (the base): bars like the film, and the AI (round 3, LAYERS)
  const useHost = h("div.lk-use", { hidden: true });
  const amountHost = h("div.pn-amount");
  const myHost = h("div");
  const wallHost = h("div");
  const noteEl = h("p.pn-quiet", { hidden: true });
  const main = h("div.pn-looks-main", wallBtn, peek, useHost,
    h("p.pn-intro.pn-looks-intro", { text: "Your own picture in every look. Point at one to see it on the big picture. Click to use it." }),
    amountHost, noteEl, myHost, wallHost);
  const facts = h("div.pn-facts", { hidden: true });
  fill(el, main, facts);

  // ---- the card's content (the facts page inside the panel) ----
  function cardBody(e, inPanel) {
    const out = [];
    if (!inPanel) out.push(h("h3.pn-card-t", { text: e.title || "Look" }));
    const cred = [e.year, e.credit].filter(Boolean).join(". ");
    if (cred) out.push(h("p.pn-card-c", { text: cred }));
    if (e.says) out.push(h("p.pn-card-says", { text: e.says }));
    if (Array.isArray(e.why) && e.why.length) out.push(h("p.pn-card-k", { text: "Why it looks like this" }), h("ul", e.why.map(w => h("li", { text: w }))));
    if (e.when) out.push(h("p.pn-card-when", h("b", { text: "Suits" }), e.when));
    const P = e.parts || {};
    const parts = [["light", "Light"], ["lens", "Lens"], ["film", "Film"], ["grade", "Colour"]].filter(([k]) => P[k]);
    if (parts.length) out.push(h("p.pn-card-k", { text: "The four parts" }), h("dl", parts.map(([k, t]) => [h("dt", { text: t }), h("dd", { text: P[k] + (k === "light" ? " (this part goes in your prompt: grading cannot add it)" : "") })])));
    if (Array.isArray(e.prompt) && e.prompt.length) {
      const btn = h("button.pn-link", { type: "button", text: "Copy", on: { click: ev => { ev.stopPropagation(); copy(e.prompt.join(", "), btn); } } });
      out.push(h("div.pn-h", { style: { margin: "14px 0 8px" } }, h("span.pn-card-k", { style: { margin: 0 }, text: "Words for your prompt" }), btn),
        h("div.pn-words-list", e.prompt.map(w => h("span", { text: w }))));
    }
    if (Array.isArray(e.sources) && e.sources.length) out.push(h("p.pn-card-k", { text: "Where this comes from" }),
      h("div.pn-card-src", e.sources.filter(s => s && /^https?:\/\//.test(s.url || "")).map(s => h("a", { href: s.url, target: "_blank", rel: "noopener noreferrer", text: s.label || s.url }))));
    if (e.honest) out.push(h("p.pn-card-honest", { text: e.honest }));
    if (e.mine) out.push(h("p.pn-card-says", { text: "A look you saved." }), h("p.pn-note", { text: whatChanged(e.look) }));
    if (e.untouched) out.push(h("p.pn-card-says", { text: "Your picture exactly as it came in. Nothing added." }));
    return out;
  }
  async function copy(text, btn) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      const t = h("textarea", { style: { position: "fixed", opacity: "0" } }); t.value = text; document.body.append(t); t.select();
      try { ok = document.execCommand("copy"); } catch (x) { ok = false; } t.remove();
    }
    if (btn) { const o = btn.textContent; btn.textContent = ok ? "Copied" : "Select and copy"; setTimeout(() => btn.textContent = o, 1600); }
    if (ok && store.toast) try { store.toast("The prompt words are copied."); } catch (e) { /* */ }
  }
  function whatChanged(partial) {
    const d = diff(normalize(partial)); const stages = Object.keys(d).filter(k => k !== "name");
    const names = { amount: "strength", camera: "camera", lens: "lens", film: "film", grade: "colour and contrast", things: "parts of the picture", lut: "a colour table", frame: "bars" };
    return stages.length ? "It changes: " + stages.map(k => names[k] || k).join(", ") + "." : "It changes nothing.";
  }

  // ---- the facts page: everything about one look, inside the panel ----
  let factsFor = null, factsScroll = 0;
  const scroller = () => el.closest(".tabbody") || el.parentElement || el;
  function openFacts(e) {
    if (!e) return;
    endPreview();
    if (facts.hidden) factsScroll = scroller().scrollTop;
    factsFor = e;
    const L = currentLook(store), on = isOn(e, L);
    const back = h("button.pn-link.pn-facts-back", { type: "button", text: "Back to the looks", on: { click: closeFacts } });
    const use = on ? h("p.pn-quiet", { text: "This is the look in use." })
      : h("button.cr-btn.pn-btn", { type: "button", text: "Use this look", on: { click: () => { apply(e); closeFacts(); } } });
    fill(facts, h("div.pn-facts-top", back, h("span.cr-cap", { text: on ? "In use" : "About this look" })),
      h("h3.pn-card-t.pn-facts-t", { text: e.title || "Look" }),
      h("div.pn-card", cardBody(e, true)),
      h("div.pn-facts-use", use));
    main.hidden = true; facts.hidden = false;
    scroller().scrollTop = 0;
    try { back.focus({ preventScroll: true }); } catch (x) { /* */ }
  }
  function closeFacts() {
    if (facts.hidden) return;
    facts.hidden = true; main.hidden = false; factsFor = null;
    scroller().scrollTop = factsScroll;
    try { moreBtn.focus({ preventScroll: true }); } catch (x) { /* */ }
    pump();
  }

  // ---- the block at the top: the look under the pointer, else the one you last pointed at, else the look in use ----
  let hoverEntry = null, lastEntry = null;
  function inUseEntry(L) {
    L = L || baseLook();
    const all = [...my.map(m => ({ ...m, mine: true })), ...LIB.LOOKS];
    const e = L.name ? all.find(x => x.title && x.title === L.name) : null;
    if (e) return e;
    if (isOn(UNTOUCHED, L)) return UNTOUCHED;
    return null;
  }
  function peekEntry() { return hoverEntry || lastEntry || inUseEntry(); }
  function showPeek() {
    const L = baseLook();
    const e = hoverEntry || lastEntry || inUseEntry(L);
    const on = e ? isOn(e, L) : false;
    peekCap.textContent = on ? "In use" : hoverEntry ? "Pointing at" : lastEntry ? "You pointed at" : "In use";
    if (!e) {
      peekT.textContent = L.name || "Made by hand";
      peekC.textContent = "";
      peekS.textContent = "Point at a look below to see it on the big picture. Your changes stay on top of any look you pick.";
      moreBtn.hidden = true;
      return;
    }
    peekT.textContent = e.title || "Look";
    peekC.textContent = e.untouched ? "Nothing added" : e.mine ? "Saved by you" : [e.year, e.credit].filter(Boolean).join(". ");
    peekS.textContent = e.untouched ? "Your picture exactly as it came in. Point at a look below to see it on the big picture."
      : e.mine ? "A look you saved. " + whatChanged(e.look) : (e.says || "");
    moreBtn.hidden = false;
  }
  el.addEventListener("pointerleave", () => { lastEntry = null; showPeek(); });

  // ---- showing a look on the big picture for a moment ----
  let pvT = 0, leaveT = 0, pvOn = null;
  function pointAt(rec) {
    clearTimeout(leaveT); clearTimeout(pvT);
    hoverEntry = rec.entry; lastEntry = rec.entry; showPeek();
    if (typeof store.preview !== "function") return;
    if (pvOn === rec.entry) return;
    pvT = setTimeout(() => { if (hoverEntry !== rec.entry || wall) return; pvOn = rec.entry; try { store.preview(lookOf(rec.entry)); } catch (e) { console.warn("[looks] preview", e); } }, PREVIEW_MS);
  }
  function pointAway(rec) {
    if (hoverEntry !== rec.entry) return;
    clearTimeout(pvT); hoverEntry = null; showPeek();
    clearTimeout(leaveT); leaveT = setTimeout(endPreview, LEAVE_MS);   // moving to the next tile does not flash the real look
  }
  function endPreview() {
    clearTimeout(pvT); clearTimeout(leaveT);
    const was = pvOn; pvOn = null;
    if (was && typeof store.preview === "function") try { store.preview(null); } catch (e) { /* */ }
  }
  function onKey(e) {
    if (e.key !== "Escape") return;
    if (pvOn || hoverEntry) { hoverEntry = null; endPreview(); showPeek(); }
    if (!facts.hidden && el.contains(document.activeElement)) closeFacts();
  }
  document.addEventListener("keydown", onKey);

  // ---- tiles ----
  function tile(entry) {
    const cv = h("canvas", { width: 16, height: 9 });
    const t = h("button.pn-tile", { type: "button", "aria-pressed": "false", "aria-label": [entry.title, entry.says, "Press I to read everything about it"].filter(Boolean).map(x => String(x).replace(/[.\s]+$/, "")).join(". ") + "." },
      h("span.pn-th", cv), h("span.pn-tt", { text: entry.title }));
    if (entry.mine) {
      const x = h("span.pn-x", { role: "button", tabindex: 0, title: "Forget this look", "aria-label": "Forget " + entry.title, text: "×" });
      x.addEventListener("click", ev => { ev.stopPropagation(); forget(entry.id); });
      x.addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); forget(entry.id); } });
      t.querySelector(".pn-th").append(x);
    }
    const rec = { el: t, cv, entry, done: false };
    t.addEventListener("click", () => { endPreview(); apply(entry); });
    t.addEventListener("pointerenter", () => pointAt(rec));
    t.addEventListener("pointerleave", () => pointAway(rec));
    t.addEventListener("focus", () => pointAt(rec));
    t.addEventListener("blur", () => pointAway(rec));
    t.addEventListener("keydown", ev => { if ((ev.key === "i" || ev.key === "I") && !ev.ctrlKey && !ev.metaKey && !ev.altKey) { ev.preventDefault(); openFacts(entry); } });
    t._rec = rec; tiles.push(rec); io.observe(t);
    return t;
  }
  const full = partial => { const L = fromPartial(partial || {}); if (!partial || partial.amount === undefined) L.amount = 100; return L; };

  /** The look as picked (the base) a tile gives: the recipe exactly. Your changes are laid on top by the store. */
  function baseOf(entry) {
    const L = entry.untouched ? neutral() : full(entry.look);
    L.name = entry.untouched ? "" : entry.title;
    return L;
  }
  /** What the picture shows when the tile is picked: its base with your changes on top (store.whatIf). */
  function lookOf(entry) {
    const B = baseOf(entry);
    if (typeof store.whatIf === "function") try { return store.whatIf(B); } catch (e) { console.warn("[looks] whatIf", e); }
    return B;
  }
  /** What a thumbnail shows: the look at full strength, without bars, so every tile has the same shape. */
  const thumbLook = entry => { const L = entry.untouched ? neutral() : full(entry.look); L.frame.bars = "none"; return L; };
  const baseLook = () => { try { return normalize(typeof store.base === "function" ? store.base() : currentLook(store)); } catch (e) { return currentLook(store); } };

  function apply(entry) {
    endPreview();
    const B = baseOf(entry), had = typeof store.changes === "function" ? store.changes().length : 0;
    applied = entry.id;
    const label = entry.untouched ? "Untouched picture" : "Look: " + entry.title;
    try {
      if (typeof store.pickLook === "function") {
        const r = store.pickLook(B, { label, title: entry.untouched ? "" : entry.title });
        // a look with changes of yours is never wiped: the film went into a new look, and the old one is kept
        if (r && r.made && r.kept && store.say) store.say(`New look made. "${r.kept}" is kept below.`);
      } else store.replace(B, { label });
    } catch (e) { console.warn("[looks] pick", e); }
    mark();
  }
  /** Once, the first time a look is picked over changes: they were kept, and Clear takes them off. */
  function tellOnce() {
    try { if (localStorage.getItem("grade-layers-told")) return; localStorage.setItem("grade-layers-told", "1"); } catch (e) { /* */ }
    if (store.toast) try { store.toast("Your changes were kept on the new look. Clear, at the top, takes them off."); } catch (e) { /* */ }
  }
  function isOn(entry, L) {
    const B = baseLook();
    if (entry.untouched) { const C = JSON.parse(JSON.stringify(B)); C.amount = 100; C.frame.bars = "none"; return !C.name && Object.keys(diff(C)).length === 0; }
    if (entry.mine && entry.id === applied && L && L.name === entry.title) return true;     // just saved in My looks
    if (!B.name || B.name !== entry.title) return false;
    // two looks with one name (a saved look named like a film): the one clicked is the one in use
    return !applied || entry.id === applied || ![...my, ...LIB.LOOKS].some(x => x.id === applied && x.title === entry.title);
  }
  function mark() {
    const L = currentLook(store);
    for (const r of tiles) r.el.setAttribute("aria-pressed", String(!!isOn(r.entry, L)));
    showPeek();
    paintUse();
    if (wall) wall.mark();
  }

  // ---- the block of the look in use: "Black bars like the film" (only when its film has bars) and the AI ----
  const BAR_WORDS = { "1.19": "almost square, like the first sound films", "1.33": "nearly square, like old television and silent films", "1.37": "nearly square, like films of the 1930s and 40s",
    "1.66": "a little wider than a TV screen", "1.85": "the usual cinema shape, a little wider than a TV screen", "2.00": "wide", "2.39": "wide, like cinema", "2.55": "very wide, like early CinemaScope" };
  function barsShape(r) {
    const i = store.clip && store.clip.info, pic = i && i.width && i.height ? i.width / i.height : 16 / 9, n = parseFloat(r);
    const where = Math.abs(n - pic) < 0.01 ? "the same shape as your picture, so no bars show" : n > pic ? "black bars above and below your picture" : "black bars at the sides of your picture";
    return `${r.replace(/0$/, "")} to 1, ${BAR_WORDS[r] || "another shape"}: ${where}.`;
  }
  function aiWords(e) {
    if (e.ai) return Array.isArray(e.ai) ? e.ai.join(", ") : String(e.ai);
    return [e.says, e.parts && e.parts.grade].filter(Boolean).join(" ");
  }
  let useKey = "";
  function paintUse() {
    const e = inUseEntry();
    const lib = e && !e.untouched && !e.mine ? e : null;
    const bars = lib && lib.look && lib.look.frame && lib.look.frame.bars && lib.look.frame.bars !== "none" ? lib.look.frame.bars : "";
    if (!lib) { useHost.hidden = true; useHost.replaceChildren(); useKey = ""; return; }
    const on = !!bars && currentLook(store).frame.bars === bars, key = lib.id + "|" + bars + "|" + on + "|" + (store.clip ? store.clip.name : "");
    if (key === useKey) return;                     // unchanged: keep the buttons (and the keyboard focus on them)
    const hadFocus = useHost.contains(document.activeElement) ? document.activeElement.className : "";
    useKey = key;
    const kids = [];
    if (bars) {
      const sw = h("button.lk-switch", { type: "button", role: "switch", "aria-checked": String(on) },
        h("span.lk-switch-box", { "aria-hidden": "true" }), h("span.lk-switch-t", { text: "Black bars like the film" }));
      sw.addEventListener("click", () => {
        const now = currentLook(store).frame.bars === bars, back = baseLook().frame.bars;
        try { store.set("frame.bars", now ? (back === bars ? "none" : back) : bars, { label: "frame.bars" }); } catch (x) { console.warn("[looks] bars", x); }
      });
      kids.push(h("div.lk-bars", sw, h("p.lk-note", { text: "The film is " + barsShape(bars) + " A look never changes the shape of your picture unless you switch this on." })));
    }
    const ai = h("button.cr-btn.cr-btn--quiet.lk-ai", { type: "button", text: "Go further with the AI" });
    ai.addEventListener("click", () => {
      if (store.selectTab) try { store.selectTab("match"); } catch (x) { /* */ }
      window.dispatchEvent(new CustomEvent("grade:ai-look", { detail: { id: lib.id, title: lib.title, words: aiWords(lib) } }));
    });
    kids.push(h("div.lk-ai-row", ai, h("p.lk-note", { text: "Repaint your shot in this look with the AI, beyond what colour and film can do." })));
    useHost.replaceChildren(h("p.cr-cap.lk-use-cap", { text: "The look in use: " + lib.title }), ...kids);
    useHost.hidden = false;
    if (hadFocus) { const f = useHost.querySelector("." + hadFocus.split(" ").filter(Boolean).pop()); if (f) try { f.focus({ preventScroll: true }); } catch (x) { /* */ } }
  }

  // ---- lazy thumbnails ----
  function hasPicture() {
    const e = store.engine; if (!e || typeof e.thumb !== "function") return false;
    if (store.clip) return true;
    try { return !!(e.info && e.info.width); } catch (x) { return false; }
  }
  // sharp at the tile's size on this screen; rounded up so every tile shares one size (one set of engine targets)
  function thumbWidth() {
    const th = el.querySelector(".pn-tile .pn-th");
    const css = th && th.clientWidth ? th.clientWidth : 170, dpr = Math.min(2, window.devicePixelRatio || 1);
    return Math.max(192, Math.min(512, Math.ceil(css * dpr / 64) * 64));
  }
  function restart() {
    gen++;
    for (const r of tiles) r.done = false;           // the old picture stays until the new one is drawn (no blank flash)
    if (!hasPicture()) for (const r of tiles) r.cv.classList.remove("on");
    updateNote();
    wallBtn.disabled = !hasPicture();
    pump();
  }
  async function pump() {
    if (running || !hasPicture() || wall || !el.offsetParent) return;   // the panel has no tab now: its own small wall is never on screen
    running = true; const my = gen;
    try {
      const W = thumbWidth();
      while (my === gen && !wall) {
        if (!visible(el) || main.hidden) break;
        const todo = tiles.filter(r => !r.done && r.el.isConnected);
        if (!todo.length) break;
        const batch = todo.filter(r => seen.has(r.el)).slice(0, PER_FRAME);
        if (!batch.length) break;                     // the rest are scrolled away: the observer starts us again
        for (const r of batch) {
          let bmp = null;
          try { bmp = await store.engine.thumb(thumbLook(r.entry), W); } catch (e) { console.warn("[looks] thumb", e); }
          if (my !== gen || wall) { if (bmp && bmp.close) bmp.close(); break; }
          r.done = true;
          if (bmp) {
            r.cv.width = bmp.width; r.cv.height = bmp.height;
            r.cv.getContext("2d").drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
            r.cv.classList.add("on");
          }
        }
        await raf();
      }
    } finally { running = false; }
    if (my !== gen && !wall) pump();
  }
  function updateNote() {
    const msgs = [];
    if (!store.engine) msgs.push("The picture engine is not ready yet, so the tiles have no picture.");
    else if (!hasPicture()) msgs.push("Open a clip or a picture to see every look on it.");
    if (libNote) msgs.push(libNote);
    noteEl.textContent = msgs.join(" "); noteEl.hidden = !msgs.length;
  }

  // ---- strength ----
  let amount = null;
  function renderAmount() {
    amount = bindSlider(store, "amount", currentLook(store), { ends: true });
    fill(amountHost, amount.el);
  }

  // ---- my looks ----
  async function loadMine() {
    let v = null;
    const hub = await mod("hub");
    if (hub && hub.kvGet) {
      try { const r = await hub.kvGet(); const d = r && (r.data || r.value || r.kv || r); v = d && d[MY_KEY]; } catch (e) { v = null; }
    }
    if (!v) try { v = JSON.parse(localStorage.getItem("grade-" + MY_KEY) || "null"); } catch (e) { v = null; }
    my = Array.isArray(v) ? v.filter(x => x && x.id && x.look) : [];
  }
  async function saveMine() {
    try { localStorage.setItem("grade-" + MY_KEY, JSON.stringify(my)); } catch (e) { /* full */ }
    const hub = await mod("hub");
    if (hub && hub.kvSet) try { await hub.kvSet(MY_KEY, my); } catch (e) { /* the local copy is kept */ }
  }
  function forget(id) { my = my.filter(m => m.id !== id); saveMine(); renderMine(); if (wall) wall.redraw(); tellPresets(); }
  function renderMine() {
    for (const r of tiles.filter(r => r.entry.mine)) io.unobserve(r.el);
    tiles = tiles.filter(r => !r.entry.mine);
    const name = h("input", { type: "text", placeholder: "Name it", maxlength: 60, "aria-label": "Name of the look to save" });
    const save = h("button.pn-tb", { type: "button", text: "Save it" });
    const form = h("div.pn-save-row", { hidden: true }, h("label.pn-field", h("span.cr-cap", { text: "A name for the look you have now" }), name), save);
    const open = h("button.pn-link", { type: "button", text: "Save this look for other videos", on: { click: () => { form.hidden = false; name.value = currentLook(store).name || ""; name.focus(); name.select(); } } });
    const doSave = () => {
      const n = name.value.trim(); if (!n) { name.focus(); return; }
      const L = currentLook(store); L.name = n;
      const entry = { id: "my-" + Date.now().toString(36), title: n, look: diff(L), saved: Date.now() };
      my = [entry, ...my.filter(m => m.title !== n)].slice(0, 60);
      applied = entry.id;                // the look in use is now this saved one
      saveMine(); renderMine();
      edit(store, Lk => { Lk.name = n; }, "Name the look");
      if (store.toast) try { store.toast("Saved. You can use it on any video."); } catch (e) { /* */ }
      if (wall) wall.redraw();
    };
    save.addEventListener("click", doSave);
    name.addEventListener("keydown", e => { if (e.key === "Enter") doSave(); if (e.key === "Escape") form.hidden = true; });
    const kids = [h("div.pn-fam-h", h("span.cr-cap", { text: "Saved looks" }), h("span", { text: my.length ? "Ready for any video." : "Looks you save here can be used on any video." })),
      h("div.pn-row", { style: { margin: "0 0 12px" } }, open), form];
    if (my.length) kids.push(h("div.pn-wall", my.map(m => tile({ ...m, mine: true }))));
    fill(myHost, h("section.pn-fam", ...kids));
    restartOnly(tiles.filter(r => r.entry.mine));
  }
  function restartOnly(list) { for (const r of list) r.done = false; pump(); }
  /** Save the look being edited as a preset of your own, under its own name (no questions). */
  function saveCurrent() {
    const L = currentLook(store), it = typeof store.current === "function" ? store.current() : null;
    const n = String((it && it.name) || L.name || "My look").trim();
    L.name = n;
    const entry = { id: "my-" + Date.now().toString(36), title: n, look: diff(L), saved: Date.now() };
    my = [entry, ...my.filter(m => m.title !== n)].slice(0, 60);
    saveMine(); renderMine(); tellPresets();
    if (store.toast) try { store.toast(`Saved "${n}". It is under Saved, for every video.`); } catch (e) { /* */ }
    if (wall) wall.redraw();
  }

  // ---- the families (the panel's wall and the big wall) ----
  function famGroups() {
    const fams = LIB.FAMILIES.length ? LIB.FAMILIES : [{ id: "", title: "Looks", line: "" }];
    const out = [];
    for (const f of fams) {
      const list = LIB.LOOKS.filter(l => (f.id ? l.family === f.id : true) && !(l.look && Object.keys(diff(normalize(l.look))).filter(k => k !== "name").length === 0 && l.id === "clean"));
      if (list.length) out.push({ id: f.id, title: f.title, line: f.line || "", entries: list });
    }
    const orphans = LIB.FAMILIES.length ? LIB.LOOKS.filter(l => !LIB.FAMILIES.some(f => f.id === l.family)) : [];
    if (orphans.length) out.push({ title: "More", line: "", entries: orphans });
    return out;
  }
  function renderWall() {
    for (const r of tiles.filter(r => !r.entry.mine)) io.unobserve(r.el);
    tiles = tiles.filter(r => r.entry.mine);
    const groups = [h("section.pn-fam", h("div.pn-fam-h", h("span.cr-cap", { text: "Start" }), h("span", { text: "Your picture as it came in." })),
      h("div.pn-wall", tile(UNTOUCHED)))];
    for (const g of famGroups()) groups.push(h("section.pn-fam", h("div.pn-fam-h", h("span.cr-cap", { text: g.title }), h("span", { text: g.line })), h("div.pn-wall", g.entries.map(tile))));
    fill(wallHost, ...groups);
  }

  // ---- the big wall over the picture ----
  function openTheWall() {
    if (wall || !store.stage) return;
    endPreview(); hoverEntry = null; lastEntry = null; showPeek();
    wall = openWall(store, {
      shelves: [{ id: "presets", title: "Film presets", line: "Famous combinations of camera, film and lens." },
        { id: "movies", title: "Movies", line: "The look of a film you know." },
        { id: "saved", title: "Saved", line: "Looks you saved." }],
      groups: () => [...famGroups().map(g => Object.assign(g, { shelf: g.id === "preset" || g.id === "film" ? "presets" : "movies" })),
        { shelf: "saved", title: "Start", line: "Your picture as it came in.", entries: [UNTOUCHED] },
        { shelf: "saved", title: "Saved looks", line: "Looks you saved, ready for any video.", entries: my.map(m => ({ ...m, mine: true })) }],
      lookOf: thumbLook,
      previewOf: lookOf,
      isOn: e => isOn(e, currentLook(store)),
      apply,
      onThumb: (entry, src) => {          // the wall's picture, made smaller, fills the panel's tile for free
        const r = tiles.find(x => x.entry.id === entry.id);
        if (!r || r.done) return;
        const w = thumbWidth(), hh = Math.max(1, Math.round(w * src.height / src.width));
        r.cv.width = w; r.cv.height = hh;
        const c = r.cv.getContext("2d"); c.imageSmoothingQuality = "high"; c.drawImage(src, 0, 0, w, hh);
        r.done = true; r.cv.classList.add("on");
      },
      onClose: () => { wall = null; wallBtn.setAttribute("aria-expanded", "false"); pump(); },
    });
    if (wall) wallBtn.setAttribute("aria-expanded", "true");
  }

  store.openLookWall = store.openPresets = () => {
    if (hasPicture()) openTheWall();
    else if (store.toast) store.toast("Open a clip or a picture first. The presets are shown on it.");
  };
  store.saveAsPreset = () => saveCurrent();
  // the Film step shows the presets itself, as pictures: these give it the lists, the thumbnails and the one way to apply
  store.presetShelves = () => [
    { id: "presets", title: "Film presets", groups: famGroups().filter(g => g.id === "preset" || g.id === "film") },
    { id: "movies", title: "Movies", groups: famGroups().filter(g => g.id !== "preset" && g.id !== "film") },
    { id: "saved", title: "Saved", groups: [{ id: "saved", title: "Saved", line: "", entries: my.map(m => ({ ...m, mine: true })) }] },
  ];
  store.presetThumbLook = e => thumbLook(e);
  store.presetIsOn = e => { try { return !!isOn(e, currentLook(store)); } catch (x) { return false; } };
  store.applyPreset = e => apply(e);
  store.forgetPreset = id => forget(id);
  // the "My looks" strip under the picture (mylooks.js): your saved looks, always in sight
  store.myLooks = () => my.map(m => ({ ...m, mine: true }));
  store.saveLookNamed = n => {
    n = String(n || "").trim(); if (!n) return null;
    const L = currentLook(store); L.name = n;
    const entry = { id: "my-" + Date.now().toString(36), title: n, look: diff(L), saved: Date.now() };
    my = [entry, ...my.filter(m => m.title !== n)].slice(0, 60);
    applied = entry.id;
    saveMine(); renderMine(); tellPresets();
    edit(store, Lk => { Lk.name = n; }, "Name the look");
    if (wall) wall.redraw();
    return entry;
  };
  store.addLooks = list => {   // looks from a file: kept beside yours; a look with the same name is replaced
    const ok = (Array.isArray(list) ? list : []).filter(x => x && x.title && x.look && typeof x.look === "object")
      .map((x, k) => ({ id: "my-" + Date.now().toString(36) + k, title: String(x.title).slice(0, 60), look: x.look, saved: Date.now() }));
    if (!ok.length) return 0;
    const names = new Set(ok.map(x => x.title));
    my = [...ok, ...my.filter(m => !names.has(m.title))].slice(0, 60);
    saveMine(); renderMine(); tellPresets(); if (wall) wall.redraw();
    return ok.length;
  };
  store.previewPreset = e => { clearTimeout(pvT); if (!e) { endPreview(); return; } if (typeof store.preview !== "function") return; pvOn = e; try { store.preview(lookOf(e)); } catch (x) { /* */ } };
  const tellPresets = () => { try { store.emit("presets", {}); } catch (e) { /* */ } };

  (async () => {
    await explainReady();
    renderAmount();
    const m = await mod("looks");
    if (m && Array.isArray(m.LOOKS)) LIB = { FAMILIES: Array.isArray(m.FAMILIES) ? m.FAMILIES : [], LOOKS: m.LOOKS.filter(l => l && l.id && l.title) };
    else libNote = "The library of looks is not available right now.";
    await loadMine();
    renderMine(); renderWall(); updateNote(); mark(); restart(); tellPresets();
  })();

  let frameT = 0;
  if (store.on) {
    offs.push(store.on("source", () => { endPreview(); restart(); }));
    offs.push(store.on("shot", restart));
    offs.push(store.on("frame", () => { if (store.playing) return; clearTimeout(frameT); frameT = setTimeout(restart, 1200); }));
    offs.push(store.on("look", () => { if (amount) amount.refresh(currentLook(store)); mark(); }));
    offs.push(store.on("project", () => { applied = ""; mark(); }));
    offs.push(store.on("preview", d => { if (d && !d.on) pvOn = null; }));
    offs.push(store.on("tab", d => { if (!d || d.tab !== "looks") { hoverEntry = null; lastEntry = null; endPreview(); showPeek(); } }));
  }
  // the panel's tab was opened: carry on with thumbnails; it was closed: nothing stays previewed
  const vis = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { updateNote(); pump(); } else endPreview(); });
  vis.observe(el);
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); io.disconnect(); vis.disconnect(); endPreview(); if (wall) wall.close(); document.removeEventListener("keydown", onKey); gen++; } };
}
