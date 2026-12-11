// panels/expert.js: every stage of the look in the order the picture goes through it, each folded with its plain line and
// a reset: Camera, Lens, Film (all the lab controls with their trade names and TERMS), Colour and contrast (tone, three
// wheels, eight colour bands, four curves, black and white, two-colour, noise), Colour table, Frame. Every number of
// look.js PARAMS is here, and every number is typeable.
import { h, fill, currentLook, explainReady, ctl, stageWords, term, commit, setLive, edit, getPath, PARAM_BY_PATH, oklchToRgb, rgbCss, bandHue, helpBar } from "./ui.js";
import { bindSlider, createSlider } from "./slider.js";
import { createWheel } from "./wheel.js";
import { createCurve } from "./curve.js";
import { PARAMS, STOCKS, PRINTS, FORMATS, BANDS, WHEELS, BAND_RANGE, neutral, diff } from "../look.js";

// v3 keys: every person starts with only the first part open and the lines under the controls off
const OPEN_KEY = "grade-expert-open-v3", LINES_KEY = "grade-expert-lines-v3";
const WHEEL_NAMES = { shadows: "Shadows", mids: "Middle", highs: "Bright parts" };
const BAND_NAMES = { red: "Red", orange: "Orange", yellow: "Yellow", green: "Green", aqua: "Aqua", blue: "Blue", purple: "Purple", magenta: "Magenta" };
const BARS = { none: "None", "1.19": "1.19 (old film, near square)", "1.33": "1.33 (old TV, 4:3)", "1.37": "1.37 (classic film)", "1.66": "1.66 (European wide)", "1.85": "1.85 (cinema wide)", "2.00": "2.00", "2.39": "2.39 (widescreen)", "2.55": "2.55 (early widescreen)" };
const PUSH = [[-1, "Pull 1"], [0, "Normal"], [1, "Push 1"], [2, "Push 2"]];

export function mount(el, store, opt) {
  opt = opt || {};
  const STAGES = opt.stages || ["camera", "lens", "film", "grade", "lut", "frame"];
  if (opt.inside) el.classList.add("pn-expert", "pn-inside"); else el.classList.add("pn", "pn-expert");
  const offs = [];
  let open, binds = [];
  const OPEN = opt.inside ? "grade-more-open-" + (opt.key || STAGES.join("-")) : OPEN_KEY;
  try { open = new Set(JSON.parse(localStorage.getItem(OPEN) || (opt.inside ? "[]" : '["camera"]'))); } catch (e) { open = new Set(opt.inside ? [] : ["camera"]); }
  let lines = false; try { lines = localStorage.getItem(LINES_KEY) === "on"; } catch (e) { /* */ }
  const folds = {};

  function saveOpen() { try { localStorage.setItem(OPEN, JSON.stringify([...open])); } catch (e) { /* */ } }
  const params = prefix => PARAMS.filter(p => p[0].startsWith(prefix + "."));

  // ---- generic controls bound to a path ----
  function slider(path, L, extra) {
    const c = ctl(path);
    const s = bindSlider(store, path, L, Object.assign({ showLine: true, showExpert: true }, extra || {}));
    binds.push(s);
    const t = c.expert ? term(c.expert) : "";
    if (!t) return s.el;
    delete s.el.dataset.help;   // the wrapper carries the help, so the trade term is read with it
    return h("div", { "data-help": c.line, "data-help-label": c.label }, s.el, h("p.pn-term", { text: t }));
  }
  function check(path, L, words) {
    const c = ctl(path), box = h("input.pn-tick", { type: "checkbox", checked: !!getPath(L, path) });
    box.addEventListener("change", () => commit(store, path, box.checked));
    binds.push({ refresh: Lk => { box.checked = !!getPath(Lk, path); } });
    return h("div", { "data-help": "", "data-help-label": words || c.label }, h("label.pn-check", box, h("span", { text: words || c.label }), c.expert ? h("span.pn-exp", { text: c.expert }) : null),
      c.line ? h("p.pn-term", { style: { marginTop: "-10px" }, text: c.line }) : null);
  }
  function choice(path, L, labels, extraLine) {
    const p = PARAM_BY_PATH[path], c = ctl(path), opts = p[3];
    const seg = h("div.pn-seg", { role: "radiogroup", "aria-label": c.label });
    const btns = opts.map(v => h("button", { type: "button", role: "radio", "data-v": v, text: (labels && labels[v]) || v, on: { click: () => commit(store, path, v) } }));
    seg.append(...btns);
    const lineEl = h("p.pn-term");
    const paint = Lk => {
      const v = getPath(Lk, path); for (const b of btns) b.setAttribute("aria-checked", String(b.dataset.v === String(v)));
      const tt = extraLine ? extraLine(v) : ""; lineEl.textContent = tt; lineEl.hidden = !tt;
    };
    paint(L); binds.push({ refresh: paint });
    return h("div.pn-sl", { "data-help": c.line, "data-help-label": c.label }, h("div.pn-sl-head", h("span.pn-sl-label", h("span", { text: c.label }), c.expert ? h("span.pn-exp", { text: c.expert }) : null)),
      c.line ? h("p.pn-sl-line", { text: c.line }) : null, h("div", { style: { margin: "8px 0 6px" } }, seg), lineEl);
  }
  function select(path, L, labels, extra) {
    const p = PARAM_BY_PATH[path], c = ctl(path);
    const sel = h("select.pn-select", { "aria-label": c.label }, p[3].map(v => h("option", { value: v, text: (labels && labels[v]) || v })));
    sel.value = getPath(L, path);
    sel.addEventListener("change", () => commit(store, path, sel.value));
    binds.push({ refresh: Lk => { if (document.activeElement !== sel) sel.value = getPath(Lk, path); } });
    return h("label.pn-field", { "data-help": c.line, "data-help-label": c.label }, h("span.cr-cap", { text: c.label }), c.line ? h("span.pn-sl-line", { style: { display: "block", margin: "-2px 0 4px" }, text: c.line }) : null, sel, extra || null);
  }

  // ---- stages ----
  function fold(id, n, build) {
    const w = stageWords(id), sum = h("span.pn-sum");
    const head = h("button.pn-fold-head", { type: "button", "aria-expanded": String(open.has(id)) }, h("span.pn-n", { text: String(n).padStart(2, "0") }),
      h("span.pn-fold-t", h("span.cr-cap", { text: w.title }), w.line ? h("span.pn-fold-desc", { text: w.line }) : null), sum, h("i.pn-chev", { "aria-hidden": "true" }));
    const body = h("div.pn-fold-body");
    const reset = h("button.pn-link", { type: "button", text: "Put this part back", on: { click: () => resetStage(id) } });
    const f = h("section.pn-fold" + (open.has(id) ? ".open" : ""), { "data-stage": id }, head, body);
    let built = false;
    const fill = () => { if (built) return; built = true; body.append(h("div.pn-fold-line", reset), ...[].concat(build(currentLook(store)))); };
    head.addEventListener("click", () => {
      const on = !f.classList.contains("open"); f.classList.toggle("open", on); head.setAttribute("aria-expanded", String(on));
      if (on) { open.add(id); fill(); } else open.delete(id); saveOpen();
    });
    if (open.has(id)) fill();
    folds[id] = { sum };
    return f;
  }
  function resetStage(id) {
    const N = neutral();
    edit(store, L => {
      if (id === "things") L.things = [];
      else if (id === "lut") { L.lut = N.lut; }
      else { L[id] = N[id]; if (id === "grade") L.detail = N.detail; }   // Detail sits in the grade part
    }, "Reset " + stageWords(id).title.toLowerCase());
  }
  function summaries(L) {
    const d = diff(L);
    for (const id in folds) {
      let n = 0;
      if (id === "things") n = L.things.length;
      else if (id === "lut") n = L.lut.id ? 1 : 0;
      else { const walk = o => { for (const k in o) { const v = o[k]; if (v && typeof v === "object" && !Array.isArray(v) && !(k in { h: 1 })) walk(v); else n++; } }; if (d[id]) walk(d[id]); }
      folds[id].sum.textContent = id === "film" ? (L.film.on ? "on" + (n > 1 ? `, ${n - 1} changed` : "") : "off") : id === "lut" ? (L.lut.id ? lutName(L.lut.id) : "") : n ? `${n} changed` : "";
      folds[id].sum.title = folds[id].sum.textContent ? "How many controls in this part are not where they start" : "";
    }
  }
  function lutName(id) { const t = (store.project && store.project.luts && store.project.luts[id]) || (store.luts && store.luts[id]); return (t && t.name) || "in use"; }

  function build() {
    binds = [];
    const L = currentLook(store);
    const linesBox = h("input.pn-tick", { type: "checkbox", checked: lines });
    linesBox.addEventListener("change", () => { lines = linesBox.checked; el.classList.toggle("all-lines", lines); try { localStorage.setItem(LINES_KEY, lines ? "on" : "off"); } catch (e) { /* */ } });
    el.classList.toggle("all-lines", lines);
    const top = opt.inside ? (opt.amount ? h("div", slider("amount", L)) : null) : h("div",
      h("p.pn-intro", { text: "Every part of the look, in the order the picture goes through it. Click a part to open it. Type a number or drag; double-click a slider to put it back." }),
      h("label.pn-check", linesBox, h("span", { text: "Show a line under every control" })),
      slider("amount", L));
    const ALL = {
      camera: Lk => params("camera").map(p => slider(p[0], Lk)),
      lens: Lk => [slider("lens.glow", Lk), slider("lens.glowSize", Lk), slider("lens.mist", Lk), slider("lens.soft", Lk),
        slider("lens.vignette", Lk), slider("lens.vignetteSize", Lk), slider("lens.fringe", Lk), slider("lens.streak", Lk)],
      film: filmStage, grade: gradeStage, lut: lutStage,
      frame: Lk => [select("frame.bars", Lk, BARS)],
    };
    for (const k in folds) delete folds[k];
    fill(el, opt.inside ? null : helpBar(el), top,
      ...STAGES.map((id, i) => fold(id, i + 1, ALL[id])),
      opt.inside ? null : h("p.pn-note", { style: { marginTop: "22px" }, text: "Changes to one part of the picture (skin, sky, an area) are in Masks." }));
    summaries(L);
  }

  const PRINT_LINE = {
    classic: "Iris's own cinema print, the one every look has used so far.",
    "2383": "Kodak 2383, the print most films were shown on. Warm, amber highlights and rich colour. From Kodak's data sheet.",
    "2393": "Kodak 2393 Premier, the print for premieres: deeper blacks and more punch. From Kodak's data sheet.",
    "3513": "Fuji 3513DI, Fuji's cinema print: a heavier cyan dye, so less warm than Kodak. From Fuji's data sheet.",
    "3521": "Fuji 3521XD, Fuji's high-density print: the deepest blacks. From Fuji's film manual, on 3513DI's dyes.",
  };
  function filmStage(L) {
    const STOCK_FB = { "50D": "Made for daylight. Slow film: the finest grain, rich colour.", "250D": "Made for daylight. A little faster, a little more grain.",
      "200T": "Made for lamp light: warm lamps look normal, daylight looks blue. Fine grain.", "500T": "Made for lamp light: warm lamps look normal, daylight looks blue. Fast film, the most grain, for night and dark rooms.",
      "500T_noremjet": "The same fast lamp-light film without its black backing, so bright lights get a strong red halo.",
      "eterna500": "Like Fuji's Eterna: soft contrast and quiet colour. Gentle on faces, open shadows.",
      "doublex": "Like Kodak's Double-X: real black and white film. One silver layer sees every colour, with crisp, lively grain." };
    const stockLine = v => term(v) || STOCK_FB[v] || "";
    const fmtLine = v => { const f = FORMATS[v]; return f ? `${f[0]}: a frame ${f[1]} mm wide. ${term(f[0]) || (f[1] < 15 ? "Small film, big grain." : f[1] > 40 ? "Large film, very fine grain." : "")}` : ""; };
    const stockLabels = Object.fromEntries(STOCKS);
    const fmtLabels = Object.fromEntries(Object.entries(FORMATS).map(([k, v]) => [k, v[0]]));
    const push = (() => { // push is a number with four steps: shown as four buttons
      const c = ctl("film.push"), seg = h("div.pn-seg", { role: "radiogroup", "aria-label": c.label });
      const btns = PUSH.map(([v, t]) => h("button", { type: "button", role: "radio", "data-v": v, text: t, on: { click: () => commit(store, "film.push", v) } }));
      seg.append(...btns);
      const paint = Lk => { for (const b of btns) b.setAttribute("aria-checked", String(+b.dataset.v === Lk.film.push)); };
      paint(L); binds.push({ refresh: paint });
      const t = c.expert ? term(c.expert) : term("push");
      return h("div.pn-sl", { "data-help": c.line, "data-help-label": c.label }, h("div.pn-sl-head", h("span.pn-sl-label", h("span", { text: c.label }), h("span.pn-exp", { text: c.expert || "push / pull processing" }))),
        c.line ? h("p.pn-sl-line", { text: c.line }) : null, h("div", { style: { margin: "8px 0 6px" } }, seg), t ? h("p.pn-term", { text: t }) : null);
    })();
    return [
      check("film.on", L, "Use the film simulation"),
      h("p.pn-sub", { text: "The film" }),
      choice("film.stock", L, stockLabels, stockLine),
      select("film.format", L, fmtLabels, (() => { const p = h("span.pn-term", { style: { display: "block", marginTop: "8px" } }); const paint = Lk => { p.textContent = fmtLine(Lk.film.format); }; paint(L); binds.push({ refresh: paint }); return p; })()),
      h("p.pn-sub", { text: "Shooting and the lab" }),
      slider("film.stops", L), check("film.comp", L), push, slider("film.bleach", L),
      h("p.pn-sub", { text: "Printing" }),
      choice("film.print", L, Object.fromEntries(PRINTS), v => PRINT_LINE[v] || ""),
      slider("film.pR", L), slider("film.pG", L), slider("film.pB", L), slider("film.dens", L),
      h("p.pn-sub", { text: "Grain, light and projection" }),
      slider("film.grain", L), slider("film.hal", L), slider("film.hi", L), slider("film.weave", L), slider("film.flicker", L),
      h("p.pn-sub", { text: "Print wear: a print that has been projected" }),
      slider("film.dust", L), slider("film.scratch", L), slider("film.hair", L),
      h("p.pn-sub", { text: "Light that got in: the camera and the roll" }),
      slider("film.leak", L), slider("film.flash", L),
    ];
  }

  function gradeStage(L) {
    const out = [h("p.pn-sub", { text: "Light and dark" })];
    for (const k of ["contrast", "blacks", "shadows", "highlights", "whites"]) out.push(slider("grade." + k, L));
    out.push(h("p.pn-sub", { text: "Detail" }), slider("detail.mid", L), slider("detail.fine", L));
    out.push(h("p.pn-sub", { text: "Colour" }), slider("grade.sat", L), slider("grade.vibrance", L));

    // wheels
    out.push(h("p.pn-sub", { text: "Colour wheels: tint the dark, middle and bright parts" }));
    const ws = WHEELS.map(w => {
      const path = "grade.wheels." + w, c = ctl(path + ".a");
      const wh = createWheel({ label: WHEEL_NAMES[w] || w, line: c.line, value: L.grade.wheels[w], size: 96, lightLabel: ctl(path + ".l").label,
        onInput: v => setLive(store, path, v), onCommit: v => commit(store, path, v, "Colour wheel: " + (WHEEL_NAMES[w] || w).toLowerCase()) });
      binds.push({ refresh: Lk => wh.set(Lk.grade.wheels[w]) });
      return wh.el;
    });
    out.push(h("div.pn-wheels", ws), h("p.pn-note", { text: "Drag the dot toward a colour: the farther out, the stronger the tint. The line under each wheel makes that range brighter or darker. Double-click a wheel for no tint." }));
    out.push(slider("grade.wheelBalance", L));

    // bands
    out.push(h("p.pn-sub", { text: "Eight colours, one by one" }));
    const grid = h("div.pn-bands", h("span"), ...["h", "s", "l"].map(k => h("span.pn-bh", { text: ctl("grade.bands.red." + k).label, title: ctl("grade.bands.red." + k).line })));
    for (const [b] of BANDS) {
      const name = h("span.pn-bn", h("i", { style: { background: rgbCss(oklchToRgb(0.7, 0.13, bandHue(b))) } }), BAND_NAMES[b] || b);
      grid.append(name);
      for (const k of ["h", "s", "l"]) {
        const path = `grade.bands.${b}.${k}`, c = ctl(path), r = BAND_RANGE[k];
        const s = createSlider({ mini: true, label: `${BAND_NAMES[b] || b}: ${c.label}`, line: c.line, min: r[0], max: r[1], step: r[2], neutral: r[3], value: L.grade.bands[b][k],
          onInput: v => setLive(store, path, v), onCommit: v => commit(store, path, v, `${BAND_NAMES[b] || b} ${c.label.toLowerCase()}`) });
        binds.push({ refresh: Lk => { if (!s.dragging) s.set(Lk.grade.bands[b][k]); name.classList.toggle("changed", ["h", "s", "l"].some(q => Lk.grade.bands[b][q] !== 0)); } });
        grid.append(s.el);
      }
      name.classList.toggle("changed", ["h", "s", "l"].some(q => L.grade.bands[b][q] !== 0));
    }
    out.push(grid, h("p.pn-note", { text: "Shift moves a colour toward its neighbours (greens toward yellow or aqua). Greys are left alone." }));

    // curves
    out.push(h("p.pn-sub", { text: "Curves" }));
    const cv = createCurve({ curves: L.grade.curves,
      onInput: (ch, pts) => setLive(store, "grade.curves." + ch, pts),
      onCommit: (ch, pts) => commit(store, "grade.curves." + ch, pts, "Curve") });
    binds.push({ refresh: Lk => cv.set(Lk.grade.curves) });
    out.push(cv.el);

    // black and white, two-colour, noise
    out.push(h("p.pn-sub", { text: "Black and white" }), slider("grade.mono", L), slider("grade.monoR", L), slider("grade.monoG", L), slider("grade.monoB", L));
    out.push(h("p.pn-sub", { text: "Old colour and video" }), slider("grade.twoStrip", L), slider("grade.noise", L));
    return out;
  }

  function lutStage(L) {
    const luts = Object.assign({}, store.luts || {}, (store.project && store.project.luts) || {});
    const ids = Object.keys(luts);
    const sel = h("select.pn-select", { "aria-label": "Which colour table" }, h("option", { value: "", text: "None" }), ids.map(id => h("option", { value: id, text: (luts[id] && luts[id].name) || id })));
    sel.value = L.lut.id || "";
    sel.addEventListener("change", () => edit(store, Lk => { Lk.lut.id = sel.value; }, sel.value ? "Use a colour table" : "No colour table"));
    binds.push({ refresh: Lk => { if (document.activeElement !== sel) { if (Lk.lut.id && ![...sel.options].some(o => o.value === Lk.lut.id)) sel.append(h("option", { value: Lk.lut.id, text: lutName(Lk.lut.id) })); sel.value = Lk.lut.id || ""; } } });
    return [h("label.pn-field", { "data-help": "A colour table changes every colour of the picture at once.", "data-help-label": "Which table" }, h("span.cr-cap", { text: "Which table" }), sel),
      ids.length ? null : h("p.pn-note", { text: "No colour table yet. Make one in the AI tab, from an edited frame or a .cube file." }),
      slider("lut.amount", L),
      choice("lut.where", L, { first: "First", last: "Last" }, v => v === "first" ? "On the untouched picture, before everything else." : "After the colour and contrast, on the finished picture.")];
  }

  function refresh() {
    const L = currentLook(store);
    for (const b of binds) b.refresh && b.refresh(L);
    summaries(L);
  }

  (async () => { await explainReady(); build(); })();
  if (store.on) {
    offs.push(store.on("look", refresh));
    offs.push(store.on("project", build));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); } };
}
