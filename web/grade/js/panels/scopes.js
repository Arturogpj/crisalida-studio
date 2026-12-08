// panels/scopes.js: the scopes under the picture (SHELL gives the host, folded away by default). Drawn by MEDIA's
// scopes.js drawScope() from engine.sample(), only while the host is on screen, at most about 8 times a second.
import { h, fill, mod, visible } from "./ui.js";

const KINDS = [
  ["waveform", "Brightness", "How bright the picture is from left to right. Bottom is black, top is white."],
  ["parade", "Red green blue", "The same, for red, green and blue side by side. Even tops mean neutral whites."],
  ["vector", "Colours", "Which colours are in the picture and how strong. The line is where skin sits."],
  ["histogram", "Levels", "How much of the picture sits at each brightness, dark on the left."],
];

export function mount(el, store) {
  el.classList.add("pn-scopes");
  const offs = [];
  let kind = "waveform", which = "after", S = null, pending = false, last = 0, timer = 0;
  try { kind = localStorage.getItem("grade-scope") || kind; if (!KINDS.some(k => k[0] === kind)) kind = "waveform"; } catch (e) { /* */ }

  // one graph at a time: a short list picks which
  const kindSeg = h("select.pn-select.sc-sel", { "aria-label": "Which graph" }, KINDS.map(([k, t]) => h("option", { value: k, text: t })));
  kindSeg.addEventListener("change", () => { kind = kindSeg.value; try { localStorage.setItem("grade-scope", kind); } catch (e) { /* */ } paint(); draw(); });
  const kb = [];
  // where the scopes sit: beside the picture, on the picture in a corner, or under it. Remembered.
  const PLACES = [["side", "Beside the picture"], ["float", "On the picture"], ["below", "Under the picture"]];
  let place = "side";
  try { const p = localStorage.getItem("grade-scope-place"); if (PLACES.some(x => x[0] === p)) place = p; } catch (e) { /* */ }
  const placeSel = h("select.pn-select.sc-sel", { "aria-label": "Where the scopes sit" }, PLACES.map(([k, t]) => h("option", { value: k, text: t })));
  const setPlace = () => {
    for (const [k] of PLACES) el.classList.toggle("sc-" + k, k === place);
    if (el.parentElement) el.parentElement.classList.toggle("scopes-below", place === "below");
    placeSel.value = place;
    if (store.emit) store.emit("scopes", { open: true, place });
  };
  placeSel.addEventListener("change", () => { place = placeSel.value; try { localStorage.setItem("grade-scope-place", place); } catch (e) { /* */ } setPlace(); draw(); });
  const whichSeg = h("div.pn-seg", { role: "radiogroup", "aria-label": "Which picture" });
  const wb = [["after", "After"], ["before", "Before"]].map(([k, t]) => h("button", { type: "button", role: "radio", "data-k": k, text: t, on: { click: () => { which = k; paint(); draw(); } } }));
  whichSeg.append(...wb);
  const cv = h("canvas", { width: 800, height: 360 });
  const line = h("p.pn-quiet");
  fill(el, h("div.pn-scopes-head", kindSeg, whichSeg, placeSel), line, cv);
  setPlace();

  function paint() {
    kindSeg.value = kind;
    for (const b of wb) b.setAttribute("aria-checked", String(b.dataset.k === which));
    line.textContent = (KINDS.find(k => k[0] === kind) || [])[2] || ""; line.title = line.textContent;
  }
  function draw() {
    if (!visible(el)) return;
    const now = performance.now();
    if (now - last < 120) { clearTimeout(timer); timer = setTimeout(draw, 130 - (now - last)); return; }
    if (pending) return; pending = true;
    requestAnimationFrame(() => {
      pending = false; last = performance.now();
      const g = cv.getContext("2d"), dpr = Math.min(2, window.devicePixelRatio || 1), W = Math.max(200, Math.round(cv.clientWidth * dpr)), H = Math.max(100, Math.round(cv.clientHeight * dpr));
      if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
      g.clearRect(0, 0, W, H);
      if (!S || typeof S.drawScope !== "function") { line.textContent = "The scopes are not available right now."; return; }
      const e = store.engine; let s = null;
      try { s = e && e.sample ? e.sample(kind === "vector" || kind === "histogram" ? 192 : 256) : null; } catch (x) { s = null; }
      if (!s || !s.width) { line.textContent = "Open a clip or a picture to see its scopes."; return; }
      const pic = which === "before" ? (s.before || s.after) : s.after;
      try { S.drawScope(g, Object.assign({}, s, { after: pic, rgba: pic }), kind, { which, width: W, height: H, dpr }); paint(); }
      catch (x) { console.warn("[scopes]", x); line.textContent = "The scope could not be drawn."; }
    });
  }

  paint();
  mod("scopes").then(m => { S = m; draw(); });
  if (store.on) for (const ev of ["look", "frame", "source", "shot"]) offs.push(store.on(ev, draw));
  const vis = new IntersectionObserver(es => { if (es.some(x => x.isIntersecting)) draw(); });
  vis.observe(el);
  const ro = new ResizeObserver(() => draw()); ro.observe(cv);
  return { draw, destroy() { offs.forEach(f => typeof f === "function" && f()); vis.disconnect(); ro.disconnect(); } };
}
