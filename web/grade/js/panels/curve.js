// panels/curve.js: the curve editor for the four curves (all, red, green, blue). Click on the line to add a point, drag a
// point to move it, double-click a point (or drag it out of the box) to remove it. Keyboard: [ and ] pick a point, arrows
// move it (Shift = bigger steps), + adds one, Delete removes it. Drawn with look.js bakeCurve, exactly as the engine bakes it.
import { h, clamp } from "./ui.js";
import { bakeCurve } from "../look.js";

const NAMES = { m: "All", r: "Red", g: "Green", b: "Blue" };
const TINT = { m: "#EDE6D6", r: "#d98b7f", g: "#93b98a", b: "#8aa6cf" };   // muted, only for the line of that channel
const straight = () => [[0, 0], [1, 1]];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * createCurve({ curves: {m, r, g, b}, onInput(channel, points), onCommit(channel, points) }) -> { el, set(curves), dragging }
 */
export function createCurve(o) {
  const C = {}; for (const k in NAMES) C[k] = (o.curves && o.curves[k]) ? o.curves[k].map(p => p.slice()) : straight();
  let ch = "m", sel = -1, drag = null, focus = false;
  const tabs = h("div.pn-seg", { role: "tablist", "aria-label": "Which curve" });
  for (const k in NAMES) tabs.append(h("button", { type: "button", role: "tab", "data-k": k, text: NAMES[k], on: { click: () => { ch = k; sel = -1; draw(); } } }));
  const cv = h("canvas.pn-curve-cv", { width: 600, height: 600, tabindex: 0, role: "application",
    "aria-label": "Curve. Click on the line to add a point, drag points, double-click to remove. Keys: [ ] pick a point, arrows move it, plus adds, Delete removes." });
  const reset = h("button.pn-link", { type: "button", text: "Straight line", on: { click: () => { C[ch] = straight(); sel = -1; draw(); o.onCommit && o.onCommit(ch, C[ch]); } } });
  const readout = h("span.pn-curve-read");
  const el = h("div.pn-curve", { "data-help": "Click on the line to add a point, drag points to bend it, double-click a point to remove it. Left is dark, right is bright: up makes that part brighter.", "data-help-label": "Curves" }, h("div.pn-curve-head", tabs, reset), cv, h("div.pn-curve-foot", h("span", { text: "Left is dark, right is bright. Up makes that part brighter." }), readout));
  const g = cv.getContext("2d");
  const P = () => C[ch];

  function draw() {
    const S = cv.width, pad = 12, W = S - pad * 2, X = x => pad + x * W, Y = y => pad + (1 - y) * W;
    g.clearRect(0, 0, S, S);
    g.fillStyle = "#070707"; g.fillRect(pad, pad, W, W);
    g.strokeStyle = "rgba(237,230,214,.13)"; g.lineWidth = 2;
    g.strokeRect(pad, pad, W, W);
    g.beginPath(); for (let i = 1; i < 4; i++) { g.moveTo(X(i / 4), Y(0)); g.lineTo(X(i / 4), Y(1)); g.moveTo(X(0), Y(i / 4)); g.lineTo(X(1), Y(i / 4)); } g.stroke();
    g.setLineDash([6, 8]); g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(1), Y(1)); g.stroke(); g.setLineDash([]);
    for (const k in NAMES) {                       // the other curves, faint, when they are bent
      if (k === ch || same(C[k], straight())) continue;
      line(bakeCurve(C[k], 200), "rgba(237,230,214,.22)", 2);
    }
    line(bakeCurve(P(), 300), TINT[ch], 3);
    P().forEach((p, i) => {
      g.beginPath(); g.arc(X(p[0]), Y(p[1]), i === sel ? 9 : 7, 0, 7);
      g.fillStyle = i === sel ? "#C9A55A" : "#000"; g.fill();
      g.lineWidth = 2.5; g.strokeStyle = i === sel ? "#C9A55A" : "#EDE6D6"; g.stroke();
    });
    for (const b of tabs.children) { b.setAttribute("aria-selected", String(b.dataset.k === ch)); b.classList.toggle("bent", !same(C[b.dataset.k], straight())); }
    const p = P()[sel];
    readout.textContent = p ? `in ${Math.round(p[0] * 100)}  out ${Math.round(p[1] * 100)}` : "";
    el.classList.toggle("changed", Object.keys(NAMES).some(k => !same(C[k], straight())));
    function line(arr, color, w) { g.beginPath(); for (let i = 0; i < arr.length; i++) { const x = X(i / (arr.length - 1)), y = Y(arr[i]); i ? g.lineTo(x, y) : g.moveTo(x, y); } g.strokeStyle = color; g.lineWidth = w; g.stroke(); }
  }
  function pos(e) {
    const b = cv.getBoundingClientRect(), pad = 12 * b.width / cv.width, W = b.width - pad * 2;
    return { x: (e.clientX - b.left - pad) / W, y: 1 - (e.clientY - b.top - pad) / W, px: W };
  }
  function hit(q) {
    let best = -1, bd = 1e9;
    P().forEach((p, i) => { const d = Math.hypot((p[0] - q.x) * q.px, (p[1] - q.y) * q.px); if (d < bd) { bd = d; best = i; } });
    return bd <= 12 ? best : -1;
  }
  function moveTo(i, x, y) {
    const pts = P(), lo = i > 0 ? pts[i - 1][0] + 0.01 : 0, hi = i < pts.length - 1 ? pts[i + 1][0] - 0.01 : 1;
    pts[i] = [+clamp(x, lo, hi).toFixed(4), +clamp(y, 0, 1).toFixed(4)];
  }
  function addAt(x) {
    const pts = P(); if (pts.length >= 12) return -1;
    x = clamp(x, 0.005, 0.995);
    const y = bakeCurve(pts, 1001)[Math.round(x * 1000)];
    let i = pts.findIndex(p => p[0] > x); if (i < 0) i = pts.length;
    if ((i > 0 && x - pts[i - 1][0] < 0.02) || (i < pts.length && pts[i][0] - x < 0.02)) return -1;
    pts.splice(i, 0, [+x.toFixed(4), +y.toFixed(4)]); return i;
  }
  const emit = () => o.onInput && o.onInput(ch, P().map(p => p.slice()));
  const done = () => o.onCommit && o.onCommit(ch, P().map(p => p.slice()));

  cv.addEventListener("pointerdown", e => {
    e.preventDefault(); cv.focus();
    const q = pos(e), start = JSON.stringify(P()); let i = hit(q);
    if (i < 0) { i = addAt(q.x); if (i < 0) return; }
    sel = i; drag = { i, out: false, start }; cv.setPointerCapture(e.pointerId); draw(); emit();
  });
  cv.addEventListener("pointermove", e => {
    const q = pos(e);
    if (!drag) { cv.style.cursor = hit(q) >= 0 ? "grab" : "crosshair"; return; }
    const pts = P(), end = drag.i === 0 || drag.i === pts.length - 1;
    drag.out = !end && (q.y < -0.12 || q.y > 1.12);
    moveTo(drag.i, q.x, q.y); draw(); emit();
  });
  const up = () => {
    if (!drag) return;
    if (drag.out) { P().splice(drag.i, 1); sel = -1; }
    const changed = drag.start !== JSON.stringify(P()) || drag.out;
    drag = null; draw(); if (changed) done();
  };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("dblclick", e => {
    const i = hit(pos(e)); const pts = P();
    if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); sel = -1; draw(); done(); }
  });
  cv.addEventListener("focus", () => { focus = true; if (sel < 0) sel = 0; draw(); });
  cv.addEventListener("blur", () => { focus = false; if (!drag) { sel = -1; draw(); } });
  cv.addEventListener("keydown", e => {
    const pts = P(), st = e.shiftKey ? 0.05 : 0.01; let used = true, changed = false;
    if (e.key === "]" || e.key === "PageDown") sel = (sel + 1) % pts.length;
    else if (e.key === "[" || e.key === "PageUp") sel = (sel - 1 + pts.length) % pts.length;
    else if (sel >= 0 && e.key.startsWith("Arrow")) {
      const p = pts[sel]; const dx = e.key === "ArrowLeft" ? -st : e.key === "ArrowRight" ? st : 0, dy = e.key === "ArrowUp" ? st : e.key === "ArrowDown" ? -st : 0;
      moveTo(sel, p[0] + dx, p[1] + dy); changed = true;
    } else if (e.key === "+" || e.key === "=" || e.key === "Insert") {
      let gap = 0, at = 0.5; for (let i = 0; i < pts.length - 1; i++) { const d = pts[i + 1][0] - pts[i][0]; if (d > gap) { gap = d; at = (pts[i + 1][0] + pts[i][0]) / 2; } }
      const i = addAt(at); if (i >= 0) { sel = i; changed = true; }
    } else if ((e.key === "Delete" || e.key === "Backspace") && sel > 0 && sel < pts.length - 1) { pts.splice(sel, 1); sel = Math.min(sel, pts.length - 1); changed = true; }
    else used = false;
    if (used) { e.preventDefault(); draw(); if (changed) done(); }
  });
  draw();
  return {
    el, get dragging() { return !!drag; },
    set(curves) { if (drag || !curves) return; for (const k in NAMES) C[k] = curves[k] ? curves[k].map(p => p.slice()) : straight(); if (sel >= P().length) sel = -1; draw(); },
  };
}
