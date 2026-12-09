// panels/colour.js: the Colour step. The colour correction: five big sliders first (brightness, warmth, contrast, colour,
// strength of the whole look), and More, which opens the camera, the full colour and contrast part (wheels, eight colours,
// curves, black and white) and the colour table, in place.
import { h, fill, currentLook, explainReady, helpBar, getPath } from "./ui.js";
import { bindSlider } from "./slider.js";
import { neutral } from "../look.js";
import { LISTS, listRow } from "./recipe.js";
import { mount as mountStages } from "./expert.js";

const FIRST = ["camera.exposure", "grade.highlights", "grade.shadows", "grade.contrast", "camera.temp", "camera.tint", "grade.sat"];

export function mount(el, store) {
  el.classList.add("pn", "pn-colour");
  fill(el, h("p.pn-quiet", { text: "Loading." }));
  const offs = [];
  let sliders = [], rows = [], skin = null, moreOpen = false, moreBuilt = false;
  try { moreOpen = localStorage.getItem("grade-colour-more") === "1"; } catch (e) { /* */ }

  (async () => {
    await explainReady();
    const L = currentLook(store), ok = p => Number.isFinite(getPath(neutral(), p));
    sliders = FIRST.filter(ok).map(p => bindSlider(store, p, L, { big: true }));
    rows = LISTS.filter(x => x.tab === "colour").map(x => listRow(store, x, L));
    // Keep skin natural sits at the head of Skin (the first list): whatever the look does, skin keeps its own colour
    skin = ok("grade.skinKeep") ? bindSlider(store, "grade.skinKeep", L) : null;
    if (skin) skin.el.classList.add("pn-skinkeep");
    const moreHost = h("div.pn-more-host", { hidden: !moreOpen });
    const moreBtn = h("button.pn-tb.pn-more", { type: "button", "aria-expanded": String(moreOpen), text: moreOpen ? "Fewer controls" : "More controls" });
    const buildMore = () => { if (moreBuilt) return; moreBuilt = true; mountStages(moreHost, store, { inside: true, amount: true, stages: ["grade", "lut"], key: "colour" }); };
    moreBtn.addEventListener("click", () => {
      moreOpen = !moreOpen; moreHost.hidden = !moreOpen; moreBtn.setAttribute("aria-expanded", String(moreOpen)); moreBtn.textContent = moreOpen ? "Fewer controls" : "More controls";
      try { localStorage.setItem("grade-colour-more", moreOpen ? "1" : "0"); } catch (e) { /* */ }
      if (moreOpen) buildMore();
    });
    const reset = h("button.pn-link", { type: "button", text: "Put these sliders back", on: { click: () => {
      const N = neutral();
      try { store.update(Lk => { for (const s of sliders) { const ks = s.path.split("."); let a = Lk, b = N; for (let i = 0; i < ks.length - 1; i++) { a = a[ks[i]]; b = b[ks[i]]; } a[ks[ks.length - 1]] = b[ks[ks.length - 1]]; } return Lk; }, { label: "Put the colour sliders back" }); } catch (e) { console.warn(e); }
    } } });
    fill(el,
      ...sliders.map(s => s.el),
      h("div.pn-row", { style: { margin: "4px 0 6px" } }, reset),
      skin ? skin.el : null,
      h("div.rc", rows.map(r => r.el)),
      moreBtn, moreHost,
      helpBar(el, { lines: 2, idle: "Point at anything to see what it does." }));
    if (moreOpen) buildMore();
  })();

  if (store.on) offs.push(store.on("look", () => { const L = currentLook(store); for (const s of sliders) s.refresh(L); if (skin) skin.refresh(L); for (const r of rows) r.refresh(L); }));
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); } };
}
