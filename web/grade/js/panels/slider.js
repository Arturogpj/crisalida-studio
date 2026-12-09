// panels/slider.js: the one slider of the panels. A hairline track with an ivory dot (Morpho's), a brighter line from the
// neutral point to the value, a typeable number, double-click to go back to neutral, arrows / Page keys / Home / End.
// onInput(v) fires while dragging (the page shows it live, no undo step); onCommit(v) once on release (one undo step).
import { h, clamp, fmt, ctl, rangeOf, setLive, commit, getPath } from "./ui.js";

let uid = 0;
/**
 * createSlider({ label, line, low, high, expert, min, max, step, neutral, value, big, mini, showLine, onInput, onCommit, format })
 * -> { el, set(v), get(), get dragging(), focus() }
 */
export function createSlider(o) {
  const id = "pn-sl-" + (++uid), min = o.min, max = o.max, step = o.step || 1, neutral = o.neutral === undefined ? min : o.neutral;
  const R = [min, max, step, neutral], format = o.format || (v => fmt(v, R));
  let value = Number.isFinite(o.value) ? o.value : neutral, dragging = false, before = value;

  const range = h("input", { type: "range", id, min, max, step, value, "aria-label": o.label || "" });
  const fill = h("i.pn-sl-fill"), zero = h("i.pn-sl-zero");
  const num = h("input.pn-num", { type: "text", inputmode: "decimal", spellcheck: "false", "aria-label": (o.label || "") + " value", value: format(value) });
  const dot = h("i.pn-sl-dot", { "aria-hidden": "true" });
  const label = o.mini ? null : h("label.pn-sl-label", { for: id }, dot, h("span", { text: o.label || "" }), o.expert ? h("span.pn-exp", { text: o.expert }) : null);
  const back = o.mini ? null : h("button.pn-rs", { type: "button", text: "Reset", title: "Put " + (o.label || "this") + " back to the preset default", "aria-label": "Reset " + (o.label || "") });
  const home = () => { const v = o.resetTo ? o.resetTo() : neutral; return Number.isFinite(v) ? clamp(v, min, max) : neutral; };   // where Reset goes: the film's own value when there is one
  const el = h("div.pn-sl" + (o.big ? ".pn-sl--big" : "") + (o.mini ? ".pn-sl--mini" : ""),
    o.mini ? null : h("div.pn-sl-head", label, back, num),
    o.showLine && o.line ? h("div.pn-sl-line", { text: o.line }) : null,
    h("div.pn-sl-track", zero, fill, range, o.mini ? num : null),
    (o.big || o.ends) && (o.low || o.high) ? h("div.pn-sl-ends", h("span", { text: o.low || "" }), h("span", { text: o.high || "" })) : null);
  if (o.mini) el.title = (o.label ? o.label + ": " : "") + (o.line || "");
  // the panel's help line (ui.js helpBar) reads these when the pointer or the focus is on this slider
  if (o.line) { el.dataset.help = o.line; el.dataset.helpLabel = o.label || ""; }

  const frac = v => (clamp(v, min, max) - min) / ((max - min) || 1);
  const snap = v => { const n = Math.round((v - min) / step) * step + min; return clamp(+n.toFixed(6), min, max); };
  function paint() {
    const a = frac(Math.min(value, neutral)), b = frac(Math.max(value, neutral));
    el.style.setProperty("--a", a); el.style.setProperty("--b", b); el.style.setProperty("--z", frac(neutral));
    zero.hidden = neutral <= min || neutral >= max;
    el.classList.toggle("changed", Math.abs(value - neutral) > step / 2);
    if (document.activeElement !== num) num.value = format(value);
    range.setAttribute("aria-valuetext", format(value));
  }
  function set(v) { if (!Number.isFinite(v)) return; value = clamp(v, min, max); if (+range.value !== value) range.value = value; paint(); }
  function done(v) { value = snap(v); range.value = value; paint(); if (o.onCommit) o.onCommit(value); }

  range.addEventListener("pointerdown", () => { dragging = true; before = value; });
  range.addEventListener("input", () => { dragging = true; value = +range.value; paint(); if (o.onInput) o.onInput(value); });
  range.addEventListener("change", () => { dragging = false; done(+range.value); });
  range.addEventListener("pointerup", () => { if (dragging) { dragging = false; } });
  range.addEventListener("dblclick", e => { e.preventDefault(); dragging = false; done(home()); });
  if (back) back.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); dragging = false; done(home()); });
  range.addEventListener("keydown", e => { if (e.key === "Escape" && value !== before) { done(before); } if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); done(home()); } });
  num.addEventListener("focus", () => num.select());
  num.addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); num.blur(); }
    else if (e.key === "Escape") { num.value = format(value); num.blur(); }
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); done(value + (e.key === "ArrowUp" ? 1 : -1) * step * (e.shiftKey ? 10 : 1)); num.value = format(value); num.select(); }
  });
  num.addEventListener("blur", () => {
    const t = num.value.trim().replace(",", ".").replace(/^\+/, "");
    const v = t === "" ? NaN : Number(t);
    if (Number.isFinite(v) && Math.abs(snap(v) - value) > 1e-9) done(v); else num.value = format(value);
  });
  paint();
  return { el, set, get: () => value, get dragging() { return dragging; }, focus: () => range.focus(), range };
}

/** A slider tied to one path of the look: words from explain.js, live while dragging, one undo step on release. */
export function bindSlider(store, path, look, opts = {}) {
  const r = opts.range || rangeOf(path), c = ctl(path);
  const s = createSlider(Object.assign({
    label: c.label, line: c.line, low: c.low, high: c.high, expert: opts.showExpert ? c.expert : "",
    min: r[0], max: r[1], step: r[2], neutral: r[3], value: getPath(look, path),
    onInput: v => setLive(store, path, v), onCommit: v => commit(store, path, v),
    resetTo: () => getPath(store.base(), path),
  }, opts));
  s.path = path;
  s.refresh = L => { if (!s.dragging) { const v = getPath(L, path); if (Number.isFinite(v)) s.set(v); } };
  return s;
}
