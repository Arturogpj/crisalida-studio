// panels/wall.js: "See every look big". A layer inside the stage (the left side, never over the right panel) that shows
// the person's own current frame in every look as a large tile, grouped by family. Clicking a tile applies the look and
// closes the layer; Escape and Close close it. Thumbnails come from engine.thumb at a width that stays sharp at the tile's
// size, the visible ones first, one per animation frame so the page never freezes. Opened by panels/looks.js.
//
// openWall(store, {
//   groups: [{ title, line, entries: [entry] }],   // entry: a look of looks.js, a saved look ({mine}), or {untouched}
//   lookOf(entry) -> full look,                    // what the tile shows: the look without bars, so every tile has one shape
//   isOn(entry) -> bool,                           // the look in use
//   apply(entry),                                  // applies it for real (one undo step)
//   onThumb(entry, canvas),                        // a finished tile, so the panel can reuse the picture
//   onClose(),
// }) -> { close(), redraw(), mark(), el }
import { h, fill } from "./ui.js";

const raf = () => new Promise(r => requestAnimationFrame(() => r()));

export function openWall(store, opts) {
  const stage = store.stage;
  if (!stage) return null;
  const offs = [];
  let gen = 0, running = false, closed = false, thumbW = 0, frameT = 0;
  const recs = [];
  const seen = new Set();

  const closeBtn = h("button.cr-btn.cr-btn--quiet.wl-close", { type: "button", text: "Close", title: "Close (Escape)" });
  // the shelves: film presets, movies, your saved looks. One is shown at a time.
  const SHELVES = (opts.shelves || []).slice();
  let shelf = (SHELVES[0] && SHELVES[0].id) || "";
  try { const s = localStorage.getItem("grade-presets-shelf"); if (SHELVES.some(x => x.id === s)) shelf = s; } catch (e) { /* */ }
  const shelfBtns = SHELVES.map(s => h("button", { type: "button", role: "tab", "data-shelf": s.id, text: s.title, title: s.line || "" }));
  const shelfSeg = h("div.wl-shelves.seg", { role: "tablist", "aria-label": "Which presets", hidden: SHELVES.length < 2 }, shelfBtns);
  const shelfLine = h("p.wl-line");
  const paintShelf = () => {
    for (const b of shelfBtns) b.setAttribute("aria-selected", String(b.dataset.shelf === shelf));
    const s = SHELVES.find(x => x.id === shelf);
    shelfLine.textContent = ((s && s.line) ? s.line + " " : "") + "Click one to see it on your clip. Nothing changes until you press Use it.";
  };
  shelfSeg.addEventListener("click", e => {
    const b = e.target.closest("[data-shelf]"); if (!b || b.dataset.shelf === shelf) return;
    shelf = b.dataset.shelf; try { localStorage.setItem("grade-presets-shelf", shelf); } catch (x) { /* */ }
    paintShelf(); build(); restart(); scroller.scrollTop = 0;
  });
  const head = h("div.wl-head",
    h("div.wl-head-t",
      h("h2.wl-title", { text: "Presets" }),
      shelfLine),
    shelfSeg,
    closeBtn);
  // looking at one preset on the real picture: the wall steps aside, a bar stays on top of the picture
  const pkName = h("b.wl-pk-name"), pkSays = h("span.wl-pk-says");
  const pkUse = h("button.cr-btn.wl-pk-use", { type: "button", text: "Use it" });
  const pkAgain = h("button.cr-btn.cr-btn--quiet.wl-pk-again", { type: "button", text: "Play again" });
  const pkBack = h("button.cr-btn.cr-btn--quiet.wl-pk-back", { type: "button", text: "Back to the presets" });
  const pkBar = h("div.wl-pk", { hidden: true }, h("div.wl-pk-t", h("span.cr-cap", { text: "Looking at" }), pkName, pkSays), h("div.wl-pk-b", pkAgain, pkBack, pkUse));
  let peeking = null, peekT = 0, peekFrom = 0, peekMuted = null;
  const PEEK_MS = 3000;
  function stopPlay() {
    clearTimeout(peekT); peekT = 0;
    const v = store.clip && store.clip.kind === "video" ? store.clip.el : null, tl = store.timeline;
    if (tl && store.playing) { try { tl.pause(false); } catch (e) { /* */ } try { tl.seek(peekFrom); } catch (e) { /* */ } }
    if (v && peekMuted !== null) { try { v.muted = peekMuted; } catch (e) { /* */ } }
    peekMuted = null;
  }
  function playBit() {
    stopPlay();
    const v = store.clip && store.clip.kind === "video" ? store.clip.el : null, tl = store.timeline;
    pkAgain.hidden = !v;
    if (!v || !tl) return;
    try { tl.seek(peekFrom); } catch (e) { /* */ }
    peekMuted = v.muted; v.muted = true;      // a couple of seconds of the clip, without its sound
    try { tl.play(); } catch (e) { /* */ }
    peekT = setTimeout(stopPlay, PEEK_MS);
  }
  function peek(entry) {
    peeking = entry; gen++;
    peekFrom = store.frame | 0;
    pkName.textContent = entry.title || "";
    pkSays.textContent = entry.untouched ? "Your picture exactly as it came in." : entry.mine ? "A look you saved." : (entry.says || "");
    root.classList.add("peek"); pkBar.hidden = false; scroller.hidden = true;
    try { store.preview((opts.previewOf || opts.lookOf)(entry)); } catch (e) { console.warn("[wall] preview", e); }
    playBit();
    try { pkUse.focus({ preventScroll: true }); } catch (e) { /* */ }
  }
  function unpeek() {
    if (!peeking) return;
    stopPlay(); peeking = null;
    try { store.preview(null); } catch (e) { /* */ }
    root.classList.remove("peek"); pkBar.hidden = true; scroller.hidden = false;
    restart();
  }
  pkAgain.addEventListener("click", playBit);
  pkBack.addEventListener("click", unpeek);
  pkUse.addEventListener("click", () => { const e = peeking; stopPlay(); peeking = null; try { store.preview(null); } catch (x) { /* */ } try { opts.apply(e); } finally { close(); } });
  const note = h("p.wl-note", { hidden: true });
  const body = h("div.wl-body");
  const scroller = h("div.wl-scroll", head, note, body);
  const root = h("div.wl", { "data-modal": "", role: "dialog", "aria-modal": "true", "aria-label": "Presets", tabindex: -1 }, scroller, pkBar);

  const io = new IntersectionObserver(es => {
    for (const e of es) (e.isIntersecting ? seen.add(e.target) : seen.delete(e.target));
    if (es.some(e => e.isIntersecting)) pump();
  }, { root: scroller, rootMargin: "300px 0px" });

  function aspect() {
    const i = store.clip && store.clip.info;
    const w = i && i.width, hh = i && i.height;
    return w && hh ? w + " / " + hh : "16 / 9";
  }

  function tile(entry) {
    const cv = h("canvas", { width: 16, height: 9 });
    const says = entry.untouched ? "Your picture exactly as it came in." : entry.mine ? "A look you saved." : (entry.says || "");
    const t = h("button.wl-tile", { type: "button", "aria-pressed": "false", "aria-label": entry.title + (says ? ". " + says : "") },
      h("span.wl-th", cv, h("span.wl-on", { text: "In use" })),
      h("span.wl-tt", { text: entry.title }),
      says ? h("span.wl-says", { text: says }) : null);
    t.addEventListener("click", () => peek(entry));
    const rec = { el: t, cv, entry, done: false };
    recs.push(rec); io.observe(t);
    return t;
  }

  function build() {
    for (const r of recs) io.unobserve(r.el);
    recs.length = 0; seen.clear();
    root.style.setProperty("--wl-ar", aspect());
    const out = [];
    for (const g of opts.groups()) {
      if (!g.entries.length) continue;
      if (SHELVES.length && (g.shelf || SHELVES[0].id) !== shelf) continue;
      out.push(h("section.wl-fam",
        h("div.wl-fam-h", h("span.cr-cap", { text: g.title }), g.line ? h("span.wl-fam-l", { text: g.line }) : null),
        h("div.wl-grid", g.entries.map(tile))));
    }
    if (!out.length) out.push(h("p.wl-empty", { text: shelf === "saved" ? "Nothing saved yet. Save this look as a preset, below the presets button, and it shows up here for every video." : "Nothing here." }));
    fill(body, ...out);
    mark();
  }

  function mark() {
    for (const r of recs) { let on = false; try { on = !!opts.isOn(r.entry); } catch (e) { on = false; } r.el.setAttribute("aria-pressed", String(on)); }
  }

  function hasPicture() {
    const e = store.engine; if (!e || typeof e.thumb !== "function") return false;
    if (store.clip) return true;
    try { return !!(e.info && e.info.width); } catch (x) { return false; }
  }
  // the thumbnail width: the tile's width on screen in device pixels, rounded up so a small resize does not redo them all
  function wantWidth() {
    const th = body.querySelector(".wl-th");
    const css = th ? th.clientWidth : 320, dpr = Math.min(2, window.devicePixelRatio || 1);
    return Math.max(256, Math.min(1024, Math.ceil(css * dpr / 64) * 64));
  }
  function updateNote() {
    const msg = !store.engine ? "The picture engine is not ready yet." : !hasPicture() ? "Open a clip or a picture first: every look is shown on it." : "";
    note.textContent = msg; note.hidden = !msg;
  }

  function restart() {
    if (peeking) return;
    gen++;
    for (const r of recs) r.done = false;          // the old picture stays until the new one is drawn (no blank flash)
    root.dataset.gen = String(gen);
    thumbW = wantWidth();
    updateNote();
    pump();
  }

  async function pump() {
    if (running || closed || !hasPicture()) return;
    running = true; const my = gen;
    const t0 = performance.now(); let made = 0;
    try {
      while (my === gen && !closed) {
        const todo = recs.filter(r => !r.done);
        if (!todo.length) break;
        // what is on screen first, then the rest in order (38 looks: the whole wall is ready a few seconds later)
        const r = todo.find(x => seen.has(x.el)) || todo[0];
        let bmp = null;
        try { bmp = await store.engine.thumb(opts.lookOf(r.entry), thumbW); } catch (e) { console.warn("[wall] thumb", e); }
        if (my !== gen || closed) { if (bmp && bmp.close) bmp.close(); break; }
        r.done = true; made++;
        if (bmp) {
          r.cv.width = bmp.width; r.cv.height = bmp.height;
          r.cv.getContext("2d").drawImage(bmp, 0, 0); if (bmp.close) bmp.close();
          r.el.classList.add("ready"); r.el.dataset.gen = String(my);
          if (opts.onThumb) try { opts.onThumb(r.entry, r.cv); } catch (e) { /* the panel's tile is optional */ }
        }
        await raf();
      }
    } finally { running = false; }
    if (made && my === gen) root.dataset.lastFill = JSON.stringify({ tiles: made, width: thumbW, ms: Math.round(performance.now() - t0) });
    if (my !== gen && !closed) pump();
  }

  function onKey(e) {
    if (e.key !== "Escape" || closed) return;
    if (document.querySelector("dialog[open]")) return;
    e.preventDefault(); e.stopPropagation(); if (peeking) unpeek(); else close();
  }

  let lastFocus = null;
  function close() {
    if (closed) return;
    if (peeking) { stopPlay(); peeking = null; try { store.preview(null); } catch (e) { /* */ } }
    closed = true; gen++;
    clearTimeout(frameT);
    io.disconnect(); ro.disconnect();
    offs.forEach(f => typeof f === "function" && f());
    document.removeEventListener("keydown", onKey, true);
    root.remove();
    if (lastFocus && lastFocus.isConnected) try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* */ }
    if (opts.onClose) try { opts.onClose(); } catch (e) { /* */ }
  }

  let lastW = 0;
  const ro = new ResizeObserver(() => {
    const w = body.clientWidth; if (!w || Math.abs(w - lastW) < 2) return; lastW = w;
    if (wantWidth() !== thumbW) restart();
  });

  closeBtn.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  if (store.on) {
    offs.push(store.on("source", () => { build(); restart(); }));
    offs.push(store.on("shot", restart));
    offs.push(store.on("frame", () => { if (store.playing) return; clearTimeout(frameT); frameT = setTimeout(restart, 350); }));
    offs.push(store.on("play", () => { if (!store.playing) { clearTimeout(frameT); frameT = setTimeout(restart, 350); } }));
    offs.push(store.on("look", mark));
    offs.push(store.on("project", mark));
  }

  lastFocus = document.activeElement;
  try { if (store.preview) store.preview(null); } catch (e) { /* */ }
  stage.append(root);
  paintShelf();
  build();
  ro.observe(body);
  restart();
  try { closeBtn.focus({ preventScroll: true }); } catch (e) { /* */ }

  return { el: root, close, mark, redraw: () => { build(); restart(); }, get closed() { return closed; } };
}
