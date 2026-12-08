// panels/wheel.js: one colour wheel. Drag the dot: its direction is the colour of the tint (OKLCh hue), its distance from
// the middle is how much. A slider under it makes that range brighter or darker. Keyboard: Left / Right turn the colour,
// Up / Down change how much (Shift = bigger steps), Delete or double-click = no tint.
import { h, clamp, oklchToRgb, rgbCss } from "./ui.js";
import { createSlider } from "./slider.js";
import { WHEEL_RANGE } from "../look.js";

const RING = [];   // 72 colours of the ring, computed once
for (let i = 0; i < 72; i++) RING.push(rgbCss(oklchToRgb(0.72, 0.12, i * 5)));

/**
 * createWheel({ label, line, value: {h, a, l}, size, lightLabel, onInput(v), onCommit(v) }) -> { el, set(v), get(), dragging }
 */
export function createWheel(o) {
  const size = o.size || 112, v = Object.assign({ h: 0, a: 0, l: 0 }, o.value);
  let dragging = false, focus = false;
  const cv = h("canvas.pn-wheel-cv", { width: size * 2, height: size * 2, tabindex: 0, role: "slider",
    "aria-label": (o.label || "Colour wheel") + ": tint colour and amount", style: { width: size + "px", height: size + "px" } });
  const hueIn = h("input.pn-num", { type: "text", inputmode: "numeric", "aria-label": "Tint colour in degrees" });
  const amtIn = h("input.pn-num", { type: "text", inputmode: "numeric", "aria-label": "Tint amount" });
  const sw = h("i.pn-wheel-sw");
  const light = createSlider({ label: o.lightLabel || "Brighter or darker", line: "Brighter or darker for this range only.", mini: true,
    min: WHEEL_RANGE.l[0], max: WHEEL_RANGE.l[1], step: 1, neutral: 0, value: v.l,
    onInput: x => { v.l = x; o.onInput && o.onInput(Object.assign({}, v)); },
    onCommit: x => { v.l = x; o.onCommit && o.onCommit(Object.assign({}, v)); } });
  const el = h("div.pn-wheel", { "data-help": o.line || "", "data-help-label": o.label || "Colour wheel" },
    h("div.pn-wheel-name", { title: o.line || "" }, h("i.pn-sl-dot"), h("span", { text: o.label || "" })),
    cv,
    h("div.pn-wheel-nums", sw, h("label", h("span", { text: "colour" }), hueIn), h("label", h("span", { text: "amount" }), amtIn)),
    h("div.pn-wheel-l", light.el));

  const g = cv.getContext("2d");
  function draw() {
    const S = size * 2, c = S / 2, R = c - 8;
    g.clearRect(0, 0, S, S);
    // ring of colours: thin, quiet
    for (let i = 0; i < 72; i++) {
      const a0 = -(i * 5 - 2.6) * Math.PI / 180, a1 = -(i * 5 + 2.6) * Math.PI / 180;
      g.beginPath(); g.arc(c, c, R + 3, a1, a0); g.strokeStyle = RING[i]; g.globalAlpha = 0.75; g.lineWidth = 4; g.stroke();
    }
    g.globalAlpha = 1;
    g.strokeStyle = "rgba(237,230,214,.13)"; g.lineWidth = 2;
    g.beginPath(); g.arc(c, c, R * 0.5, 0, 7); g.stroke();
    g.beginPath(); g.moveTo(c - R, c); g.lineTo(c + R, c); g.moveTo(c, c - R); g.lineTo(c, c + R); g.stroke();
    const r = R * clamp(v.a, 0, 100) / 100, ang = v.h * Math.PI / 180, x = c + r * Math.cos(ang), y = c - r * Math.sin(ang);
    if (v.a > 0) { g.strokeStyle = "rgba(237,230,214,.52)"; g.lineWidth = 2; g.beginPath(); g.moveTo(c, c); g.lineTo(x, y); g.stroke(); }
    const active = dragging || focus;
    g.beginPath(); g.arc(x, y, active ? 9 : 8, 0, 7); g.fillStyle = active ? "#C9A55A" : "#EDE6D6"; g.fill();
    g.lineWidth = 3; g.strokeStyle = "#000"; g.stroke();
    hueIn.matches(":focus") || (hueIn.value = Math.round(v.h) + "°");
    amtIn.matches(":focus") || (amtIn.value = String(Math.round(v.a)));
    sw.style.background = v.a > 0 ? rgbCss(oklchToRgb(0.72, 0.12 * Math.min(1, v.a / 60 + 0.25), v.h)) : "transparent";
    el.classList.toggle("changed", v.a > 0 || v.l !== 0);
    cv.setAttribute("aria-valuetext", v.a > 0 ? `tint ${Math.round(v.a)} toward ${Math.round(v.h)} degrees` : "no tint");
  }
  function fromPointer(e) {
    const b = cv.getBoundingClientRect(), R = (b.width / 2) - 4;
    const dx = e.clientX - b.left - b.width / 2, dy = e.clientY - b.top - b.height / 2;
    let hh = Math.atan2(-dy, dx) * 180 / Math.PI; if (hh < 0) hh += 360;
    const a = clamp(Math.hypot(dx, dy) / R * 100, 0, 100);
    v.h = Math.round(hh) % 360; v.a = a < 2 ? 0 : Math.round(a);
  }
  const emit = () => o.onInput && o.onInput(Object.assign({}, v));
  const done = () => o.onCommit && o.onCommit(Object.assign({}, v));
  cv.addEventListener("pointerdown", e => { cv.setPointerCapture(e.pointerId); cv.focus(); dragging = true; fromPointer(e); draw(); emit(); e.preventDefault(); });
  cv.addEventListener("pointermove", e => { if (!dragging) return; fromPointer(e); draw(); emit(); });
  const up = () => { if (!dragging) return; dragging = false; draw(); done(); };
  cv.addEventListener("pointerup", up); cv.addEventListener("pointercancel", up);
  cv.addEventListener("dblclick", () => { v.a = 0; v.h = 0; draw(); done(); });
  cv.addEventListener("focus", () => { focus = true; draw(); });
  cv.addEventListener("blur", () => { focus = false; draw(); });
  cv.addEventListener("keydown", e => {
    const big = e.shiftKey ? 5 : 1; let used = true;
    if (e.key === "ArrowLeft") v.h = (v.h + 3 * big + 360) % 360;
    else if (e.key === "ArrowRight") v.h = (v.h - 3 * big + 360) % 360;
    else if (e.key === "ArrowUp") v.a = clamp(v.a + 2 * big, 0, 100);
    else if (e.key === "ArrowDown") v.a = clamp(v.a - 2 * big, 0, 100);
    else if (e.key === "Delete" || e.key === "Backspace" || e.key === "Home") { v.a = 0; v.h = 0; }
    else used = false;
    if (used) { e.preventDefault(); draw(); done(); }
  });
  const typed = (input, key, lo, hi) => {
    input.addEventListener("focus", () => input.select());
    input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } if (e.key === "Escape") { input.value = ""; input.blur(); } });
    input.addEventListener("blur", () => {
      const n = Number(input.value.replace(/[^\d.\-]/g, ""));
      if (input.value.trim() !== "" && Number.isFinite(n)) { const x = key === "h" ? ((Math.round(n) % 360) + 360) % 360 : clamp(Math.round(n), lo, hi); if (x !== v[key]) { v[key] = x; draw(); done(); return; } }
      draw();
    });
  };
  typed(hueIn, "h", 0, 360); typed(amtIn, "a", 0, 100);
  draw();
  return {
    el, get: () => Object.assign({}, v), get dragging() { return dragging || light.dragging; },
    set(n) { if (!n || dragging) return; v.h = +n.h || 0; v.a = +n.a || 0; v.l = +n.l || 0; light.set(v.l); draw(); },
  };
}
