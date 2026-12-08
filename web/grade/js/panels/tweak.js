// panels/tweak.js: the short list of big, friendly sliders, with the words at both ends. Six come first (Brightness, Warmth,
// Contrast, Colour, Glow, Grain); one More button opens the rest of explain.SIMPLE. A fixed help line at the top says what
// the slider under the pointer does, and the quiet line under the list says in plain words what the last move did.
// Grain: film.grain only acts when the film simulation is on, so the Grain slider drives film.grain when film is on and
// grade.noise (fine moving grain that works without film) when it is off.
import { h, fill, currentLook, explainReady, ctl, getPath, helpBar } from "./ui.js";
import { bindSlider } from "./slider.js";
import { neutral } from "../look.js";

const FALLBACK = ["camera.exposure", "camera.temp", "camera.tint", "grade.contrast", "grade.shadows", "grade.highlights", "grade.sat", "lens.glow", "lens.vignette", "amount"];
const FIRST = ["camera.exposure", "camera.temp", "grade.contrast", "grade.sat", "lens.glow"];   // then the Grain slot
const grainPath = L => (L && L.film && L.film.on ? "film.grain" : "grade.noise");

export function mount(el, store) {
  el.classList.add("pn", "pn-tweak");
  fill(el, h("p.pn-quiet", { text: "Loading." }));
  const offs = [];
  let first = [], rest = [], grain = null, sayEl = null, saidSince = false, EX = {}, moreBtn = null, moreList = null, moreOpen = false;
  const all = () => [...first, grain, ...rest].filter(Boolean);

  function makeGrain(L) {
    const p = grainPath(L);
    const words = p === "film.grain"
      ? { line: "How much film grain shows. 1 is what the real film has." }
      : { line: "Fine grain that moves every frame, more in the dark parts. When the film simulation is on, this slider sets the film's own grain instead." };
    const s = bindSlider(store, p, L, Object.assign({ big: true, showLine: true, label: "Grain", low: "none", high: "heavy" }, words));
    narrate(s);
    return s;
  }

  (async () => {
    EX = await explainReady();
    const ok = p => Number.isFinite(getPath(neutral(), p));
    const list = (Array.isArray(EX.SIMPLE) && EX.SIMPLE.length ? EX.SIMPLE : FALLBACK).filter(ok);
    const L = currentLook(store);
    first = FIRST.filter(ok).map(p => bindSlider(store, p, L, { big: true, showLine: true }));
    grain = makeGrain(L);
    rest = list.filter(p => !FIRST.includes(p) && p !== "film.grain" && p !== "grade.noise").map(p => bindSlider(store, p, L, { big: true, showLine: true }));
    sayEl = h("p.pn-say", { "aria-live": "polite", "data-empty": "Move a slider and this line tells you what it did to the picture." });
    const reset = h("button.pn-link", { type: "button", text: "Put all these sliders back", on: { click: () => {
      const N = neutral();
      try { store.update(Lk => { for (const s of all()) { const ks = s.path.split("."); let a = Lk, b = N; for (let i = 0; i < ks.length - 1; i++) { a = a[ks[i]]; b = b[ks[i]]; } a[ks[ks.length - 1]] = b[ks[ks.length - 1]]; } return Lk; }, { label: "Put the simple sliders back" }); } catch (e) { console.warn(e); }
    } } });
    moreList = h("div.pn-more-list", { hidden: !moreOpen, id: "pn-tweak-more" }, rest.map(s => s.el));
    moreBtn = rest.length ? h("button.pn-tb.pn-more", { type: "button", "aria-expanded": String(moreOpen), "aria-controls": "pn-tweak-more", on: { click: () => {
      moreOpen = !moreOpen; moreList.hidden = !moreOpen; moreBtn.setAttribute("aria-expanded", String(moreOpen)); paintMore();
    } } }) : null;
    fill(el,
      helpBar(el, { lines: 2 }),
      h("p.pn-intro", { text: "Move a slider and watch the picture. Double-click a slider to put it back." }),
      ...first.map(s => s.el), grain.el,
      moreBtn, moreList,
      sayEl,
      h("div.pn-row", { style: { marginTop: "12px" } }, reset),
      EX.CONTROLS ? null : h("p.pn-quiet", { text: "The longer explanations are not available, so the sliders use short names." }));
    for (const s of [...first, ...rest]) narrate(s);
    paintMore();
  })();

  function paintMore() {
    if (!moreBtn) return;
    const n = rest.filter(s => s.el.classList.contains("changed")).length;
    moreBtn.textContent = moreOpen ? "Fewer sliders" : `More sliders (${rest.length})` + (n ? `, ${n} changed` : "");
  }
  function narrate(s) {   // narrate locally if the page does not say anything about this move
    const r = s.range; let from = null;
    const start = () => { from = s.get(); saidSince = false; };
    r.addEventListener("pointerdown", start, true);
    r.addEventListener("keydown", start, true);
    r.addEventListener("focus", start);
    s.el.addEventListener("dblclick", start, true);
    r.addEventListener("change", () => {
      const f = from, to = s.get(); from = to;
      setTimeout(() => { if (!saidSince && f !== null && f !== to) say(localNarrate(s.path, f, to), true); }, 160);
    });
  }
  function localNarrate(path, from, to) {
    try { if (typeof EX.narrate === "function") { const t = EX.narrate(path, from, to, currentLook(store)); if (t) return t; } } catch (e) { /* fall through */ }
    const c = ctl(path);
    const toward = to > from ? c.high : c.low;
    return toward ? `${c.label}: ${toward}.` : `${c.label} changed.`;
  }
  function say(text, local) { if (!local) saidSince = true; if (sayEl && text) sayEl.textContent = text; }

  if (store.on) {
    offs.push(store.on("look", () => {
      const L = currentLook(store);
      if (grain && grain.path !== grainPath(L) && !grain.dragging) { const g = makeGrain(L); grain.el.replaceWith(g.el); grain = g; }
      for (const s of all()) s.refresh(L);
      paintMore();
    }));
    offs.push(store.on("say", t => say(typeof t === "string" ? t : (t && t.text) || "")));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); } };
}
