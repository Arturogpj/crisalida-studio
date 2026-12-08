// panels/film.js: the Film step. What kind of film the picture is: a Presets button (the library: film presets and
// movies), the recipe lists (camera, film stock, lens, lab, skin, shadows, highlights, greens, colour), four big sliders,
// and More, which opens every lens, film and frame control in place.
import { h, fill, currentLook, explainReady, helpBar } from "./ui.js";
import { bindSlider } from "./slider.js";
import { LISTS, listRow } from "./recipe.js";
import { mount as mountStages } from "./expert.js";

const grainPath = L => (L && L.film && L.film.on ? "film.grain" : "grade.noise");

export function mount(el, store) {
  el.classList.add("pn", "pn-film");
  fill(el, h("p.pn-quiet", { text: "Loading." }));
  const offs = [];
  let rows = [], sliders = [], grain = null, moreOpen = false, moreBuilt = false, startLine = null;
  try { moreOpen = localStorage.getItem("grade-film-more") === "1"; } catch (e) { /* */ }

  function makeGrain(L) {
    const p = grainPath(L);
    return bindSlider(store, p, L, { big: true, label: "Grain", low: "none", high: "heavy",
      line: p === "film.grain" ? "How much film grain shows. 1 is what the real film has." : "Fine grain that moves every frame. With a film camera, this sets the film's own grain instead." });
  }
  // ---- the presets, as small pictures of the person's own clip. One click puts one on the clip and plays a few seconds.
  const SHELF_KEY = "grade-presets-shelf";
  let shelf = "presets", tiles = [], pgen = 0, prunning = false, playT = 0, playFrom = 0, wasMuted = null;
  try { const v = localStorage.getItem(SHELF_KEY); if (["presets", "movies", "saved"].includes(v)) shelf = v; } catch (e) { /* */ }
  const shelfSeg = h("div.seg.pg-shelves", { role: "tablist", "aria-label": "Which presets" });
  const grid = h("div.pg-grid");
  const pgLine = h("p.pg-line", { "aria-live": "polite" });
  const undoBtn = h("button.pn-link", { type: "button", text: "Undo: back to what I had", hidden: true, on: { click: () => { stopBit(); try { store.undo(); } catch (e) { /* */ } undoBtn.hidden = true; } } });
  const hasPicture = () => !!(store.engine && typeof store.engine.thumb === "function" && store.clip);
  function stopBit() {
    clearTimeout(playT); playT = 0;
    const v = store.clip && store.clip.kind === "video" ? store.clip.el : null, tl = store.timeline;
    if (tl && store.playing) { try { tl.pause(false); tl.seek(playFrom); } catch (e) { /* */ } }
    if (v && wasMuted !== null) { try { v.muted = wasMuted; } catch (e) { /* */ } }
    wasMuted = null;
  }
  function playBit() {
    stopBit();
    const v = store.clip && store.clip.kind === "video" ? store.clip.el : null, tl = store.timeline;
    if (!v || !tl) return;
    playFrom = store.frame | 0;
    wasMuted = v.muted; v.muted = true;
    try { tl.play(); } catch (e) { /* */ }
    playT = setTimeout(stopBit, 3000);
  }
  function pick(entry) {
    if (typeof store.applyPreset !== "function") return;
    if (!hasPicture()) { if (store.toast) store.toast("Open a clip or a picture first."); return; }
    stopBit();
    store.applyPreset(entry);
    undoBtn.hidden = false;
    pgLine.textContent = (entry.kind ? entry.kind + ". " : "") + (entry.untouched ? "Your picture as it came in." : entry.mine ? "A look you saved." : (entry.says || ""));
    markTiles();
    playBit();
  }
  function markTiles() { for (const t of tiles) { let on = false; try { on = !!store.presetIsOn(t.entry); } catch (e) { on = false; } t.el.setAttribute("aria-pressed", String(on)); } }
  function buildGrid() {
    const shelves = typeof store.presetShelves === "function" ? store.presetShelves() : [];
    fill(shelfSeg, ...shelves.map(s => h("button", { type: "button", role: "tab", "aria-selected": String(s.id === shelf), text: s.title,
      on: { click: () => { shelf = s.id; try { localStorage.setItem(SHELF_KEY, shelf); } catch (e) { /* */ } buildGrid(); } } })));
    const cur = shelves.find(s => s.id === shelf) || shelves[0];
    tiles = []; pgen++;
    const out = [];
    for (const g of (cur ? cur.groups : [])) {
      if (!g.entries.length) continue;
      if (cur.groups.length > 1) out.push(h("p.pg-fam", { text: g.title }));
      for (const entry of g.entries) {
        const cv = h("canvas", { width: 16, height: 9 });
        const el2 = h("button.pg-tile", { type: "button", "aria-pressed": "false", "data-help": [entry.kind, entry.untouched ? "Your picture as it came in." : entry.mine ? "A look you saved." : entry.says].filter(Boolean).join(". ") || entry.title, "data-help-label": entry.title },
          h("span.pg-th", cv), h("span.pg-t", { text: entry.title }), entry.kind ? h("span.pg-k", { text: entry.kind }) : null);
        el2.addEventListener("click", () => pick(entry));
        tiles.push({ el: el2, cv, entry, done: false });
        out.push(el2);
      }
    }
    if (!out.length) out.push(h("p.pg-empty", { text: shelf === "saved" ? "Nothing saved yet. “Save this look as a preset” puts the look you are editing here, for every video." : "Loading." }));
    fill(grid, ...out);
    markTiles(); pump();
  }
  async function pump() {
    if (prunning || !hasPicture() || !el.offsetParent) return;
    prunning = true; const my = pgen;
    try {
      while (my === pgen) {
        const r = tiles.find(t => !t.done); if (!r) break;
        let bmp = null;
        try { bmp = await store.engine.thumb(store.presetThumbLook(r.entry), 320); } catch (e) { /* skip */ }
        if (my !== pgen) { if (bmp && bmp.close) bmp.close(); break; }
        r.done = true;
        if (bmp) { r.cv.width = bmp.width; r.cv.height = bmp.height; r.cv.getContext("2d").drawImage(bmp, 0, 0); if (bmp.close) bmp.close(); r.cv.classList.add("on"); }
        await new Promise(res => requestAnimationFrame(() => res()));
      }
    } finally { prunning = false; }
    if (my !== pgen) pump();
  }
  let againT = 0;
  const again = (ms) => { clearTimeout(againT); againT = setTimeout(() => { pgen++; for (const t of tiles) t.done = false; pump(); }, ms || 0); };

  function paintStart() {
    if (!startLine) return;
    let name = ""; try { const b = typeof store.base === "function" ? store.base() : null; name = (b && b.name) || ""; } catch (e) { /* */ }
    startLine.textContent = "";
  }

  (async () => {
    await explainReady();
    const L = currentLook(store);
    startLine = h("p.pn-note.pn-start");
    const keep = h("button.pn-link", { type: "button", text: "Save this look as a preset", title: "Keeps the look you are editing for other videos. It shows up in Presets, under Saved.",
      on: { click: () => { if (typeof store.saveAsPreset === "function") store.saveAsPreset(); } } });
    rows = LISTS.filter(x => x.tab === "film").map(x => listRow(store, x, L));
    grain = makeGrain(L);
    sliders = [];
    const moreHost = h("div.pn-more-host", { hidden: !moreOpen });
    const moreBtn = h("button.pn-tb.pn-more", { type: "button", "aria-expanded": String(moreOpen), text: moreOpen ? "Fewer controls" : "More controls" });
    const buildMore = () => { if (moreBuilt) return; moreBuilt = true; mountStages(moreHost, store, { inside: true, stages: ["lens", "film", "frame"], key: "film" }); };
    moreBtn.addEventListener("click", () => {
      moreOpen = !moreOpen; moreHost.hidden = !moreOpen; moreBtn.setAttribute("aria-expanded", String(moreOpen)); moreBtn.textContent = moreOpen ? "Fewer controls" : "More controls";
      try { localStorage.setItem("grade-film-more", moreOpen ? "1" : "0"); } catch (e) { /* */ }
      if (moreOpen) buildMore();
    });
    fill(el,
      h("div.pg", h("div.pg-head", shelfSeg), grid, h("div.pn-row.pg-acts", undoBtn, keep)),
      h("div.rc", rows.map(r => r.el)),
      grain.el,
      moreBtn, moreHost,
      helpBar(el, { lines: 2, idle: "Point at anything to see what it does." }));
    if (moreOpen) buildMore();
    paintStart(); buildGrid();
  })();

  if (store.on) {
    offs.push(store.on("look", () => {
      const L = currentLook(store);
      for (const r of rows) r.refresh(L);
      if (grain && grain.path !== grainPath(L) && !grain.dragging) { const g = makeGrain(L); grain.el.replaceWith(g.el); grain = g; }
      if (grain) grain.refresh(L);
      for (const s of sliders) s.refresh(L);
      paintStart(); markTiles();
    }));
    offs.push(store.on("presets", buildGrid));
    offs.push(store.on("source", () => { undoBtn.hidden = true; pgLine.textContent = ""; again(0); }));
    offs.push(store.on("shot", () => again(0)));
    offs.push(store.on("frame", () => { if (!store.playing) again(900); }));
    offs.push(store.on("tab", d => { if (d && d.tab === "film") pump(); else stopBit(); }));
    offs.push(store.on("project", paintStart));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); } };
}
