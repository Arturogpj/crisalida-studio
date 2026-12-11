// panels/fx.js: Effects, as cards (docs/PLAN-layers.md). "Add effect" lists what can be added; each card has a switch, its
// name (click to fold it) and delete; inside, two to four sliders, the rest folded in small groups.
// The whole shot (the Effects tab): look.fx lists the cards; each card is a group of look PARAMS with its own switch. One
// layer (layer.js, partEffects): thing.fx = [{type, on, ...its values}], same cards.
// The cards are shown in the order the picture goes through them, like a camera (lens blur, then the air), and cannot be
// moved: each effect has one right place in the chain, so arrows would change nothing (round 2 choice, see docs/STATE.md).
import { h, fill, currentLook, explainReady, commit, edit, helpBar, clamp, getPath, ctl } from "./ui.js";
import { bindSlider } from "./slider.js";
import * as JOBS from "./maskjobs.js";
import { PART_FX, BLUR_KINDS, newPartFx, fxInUse } from "../look.js";

// ---- the effects of the whole shot
const firstAi = L => (L.things.find(t => t.on !== false && t.mask && t.mask.type === "ai") || {}).id || "";
export const SHOT_FX = {
  blur: {
    name: "Lens blur", line: "Things nearer or farther than the focus go soft, like a real lens. Needs the distances of the shot.",
    on: "blur.on", sliders: ["blur.amount", "blur.focus"], more: [],
    add(L) { L.blur.on = true; if (!(L.blur.amount > 0)) L.blur.amount = 40; if (!L.blur.protect) L.blur.protect = firstAi(L); },
    clear(L) { L.blur.amount = 0; L.blur.on = true; L.blur.protect = ""; L.blur.pull = false; L.blur.distort = 0; L.blur.boost = 0; },
    depth: true, noDepth: "This shot has no distances yet, so the lens blur changes nothing.",
    build: blurBody,
  },
  tilt: {
    name: "Tilt-shift", line: "A sharp band across the picture, soft above and below, so the scene looks like a model. No distances needed.",
    on: "tilt.on", sliders: ["tilt.amount", "tilt.pos", "tilt.width"], more: ["tilt.angle"],
    add(L) { L.tilt.on = true; if (!(L.tilt.amount > 0)) L.tilt.amount = 50; },
    clear(L) { L.tilt.amount = 0; L.tilt.on = true; },
  },
  nearfar: {
    name: "Near and far", line: "Grade near things and far things apart, with a soft change between them. Needs the distances of the shot.",
    on: "nf.on", sliders: [],
    add(L) { L.nf.on = true; if (!fxInUse(L, "nearfar")) { L.nf.far.exposure = -0.5; L.nf.far.sat = -20; } },   // starts with far a little darker and greyer
    clear(L) { L.nf.on = true; for (const k of ["near", "far"]) for (const p of Object.keys(L.nf[k])) L.nf[k][p] = 0; },
    depth: true, noDepth: "This shot has no distances yet, so near and far changes nothing.",
    build: nearFarBody,
  },
  fog: {
    name: "Fog and haze", line: "Fog and haze in the air, thicker far away when the shot has distances. It sits over the film look, under its grain.",
    on: "air.on", sliders: ["air.fog", "air.fogStart", "air.fogWarm", "air.haze"], more: [],
    add(L) { L.air.on = true; if (!(L.air.fog > 0 || L.air.haze > 0)) L.air.fog = 30; if (!L.air.rimLayer) L.air.rimLayer = firstAi(L); },
    clear(L) { L.air.fog = 0; L.air.haze = 0; L.air.on = true; for (const k of ["height", "patch", "toLight", "glow", "shafts", "rim"]) L.air[k] = 0; L.air.rimLayer = ""; },
    depth: true,
    build: fogBody,
  },
};
SHOT_FX.handheld = {
  name: "Handheld camera", line: "The camera held by a person: breathing, sway, the hand's tremor, footsteps. Motion blur follows the movement.",
  on: "cam.on", sliders: ["cam.amount", "cam.energy", "cam.walk"], more: ["cam.breath", "cam.roll", "cam.rig", "cam.shutter"],
  add(L) { L.cam.on = true; if (!(L.cam.amount > 0)) L.cam.amount = 30; },
  clear(L) { L.cam.on = true; L.cam.amount = 0; },
  build: handheldBody,
};
// starting points for the handheld camera: [name, what it is like, values]
const HANDHELD = [
  ["Shoulder rig", "A camera on the shoulder, standing: slow sway, little tremor.", { amount: 25, energy: 30, walk: 0, breath: 60, roll: 25, rig: 75, shutter: 180 }],
  ["Documentary", "Bare hands, following people: alive, a little nervous.", { amount: 45, energy: 55, walk: 0, breath: 50, roll: 40, rig: 25, shutter: 180 }],
  ["Walking", "The operator walks with the subject.", { amount: 40, energy: 45, walk: 70, breath: 40, roll: 35, rig: 50, shutter: 180 }],
  ["Chaos", "Running, a fight, a war film: fast, crisp, jittery frames.", { amount: 80, energy: 85, walk: 40, breath: 20, roll: 60, rig: 0, shutter: 45 }],
];
function handheldBody(store, L, sliders, folds) {
  const D = SHOT_FX.handheld;
  const btns = HANDHELD.map(([name, line, v]) => h("button.pn-tb", { type: "button", text: name, "data-help": line, "data-help-label": name,
    on: { click: () => edit(store, Lk => { Object.assign(Lk.cam, v); Lk.cam.on = true; }, "Handheld: " + name) } }));
  const main = D.sliders.map(p => bindSlider(store, p, L)), more = D.more.map(p => bindSlider(store, p, L));
  sliders.push(...main, ...more);
  return [h("div.pn-row", { style: { flexWrap: "wrap", gap: "6px" } }, btns), main.map(x => x.el),
    fold("More", "Breathing, tilt, the rig and the motion blur.", more.map(x => x.el), folds, "handheld.more")];
}
export const SHOT_FX_ORDER = ["blur", "tilt", "nearfar", "fog", "handheld"];   // the order the picture goes through them
const SHAPE_WORDS = { round: "Round", blades: "Blades", ring: "Ring", oval: "Tall oval", swirl: "Swirl", cateye: "Cat eye" };
const SHAPE_MORE = { blades: ["blur.blades", "blur.round", "blur.rot"], oval: ["blur.squeeze"], swirl: ["blur.swirl"], cateye: ["blur.cat"] };
const say = (store, t) => { if (typeof store.say === "function") store.say(t); };
/** Click on the picture -> its distance on this frame (0 near .. 1 far) into path. */
function pickDistance(store, path, label, prompt) {
  if (typeof store.pick !== "function") return;
  if (!(store.mattes && store.mattes.depth())) { say(store, "This shot has no distances yet."); return; }
  say(store, prompt || "Click the thing that should be sharp. Esc stops.");
  store.pick(async p => {
    if (!p) return;
    const v = await store.mattes.depthAt(store.frame | 0, p.x, p.y).catch(() => null);
    if (v === null || v === undefined) { say(store, "There are no distances for this frame yet."); return; }
    commit(store, path, Math.round(v * 200) / 200, label); say(store, "");
  });
}
/** A small fold with a title, a help line and its controls. folds (a Set) remembers which are open across redraws. */
function fold(title, line, kids, folds, key) {
  const d = h("details.pn-small-fold", folds && folds.has(key) ? { open: true } : {}, h("summary", { text: title, "data-help": line, "data-help-label": title }), h("div", { style: { paddingTop: "4px" } }, kids));
  if (folds) d.addEventListener("toggle", () => { if (d.open) folds.add(key); else folds.delete(key); });
  return d;
}
/** A tick box with its words, for a look path. */
function checkRow(store, path, L, refreshers, label) {
  const c = ctl(path), box = h("input.pn-tick", { type: "checkbox", checked: !!getPath(L, path) });
  box.addEventListener("change", () => commit(store, path, box.checked, label || c.label));
  refreshers.push({ refresh: Lk => { box.checked = !!getPath(Lk, path); } });
  return h("label.pn-check", { "data-help": c.line, "data-help-label": c.label }, box, h("span", { text: c.label }));
}
/** A choice from a list, for a look path. options: [[value, words]] */
function selectRow(store, path, L, options, refreshers, label, line, onChange) {
  const sel = h("select.pn-select", { "aria-label": label }, options.map(([v, w]) => h("option", { value: v, text: w })));
  sel.value = String(getPath(L, path) ?? "");
  sel.addEventListener("change", () => { if (onChange) onChange(sel.value); else commit(store, path, sel.value, label); });
  refreshers.push({ refresh: Lk => { const v = String(getPath(Lk, path) ?? ""); if (sel.value !== v) sel.value = v; } });
  return h("label.pn-field", { "data-help": line, "data-help-label": label }, h("span.cr-cap", { text: label }), sel);
}
/** The Lens blur card: blur, focus (and pick it on the picture), sharp zone, keep a layer sharp; folds for the shape of the
 *  lights, the focus pull and the lens bend. */
function blurBody(store, L, sliders, folds) {
  const B = L.blur, s = p => { const x = bindSlider(store, p, L); sliders.push(x); return x.el; };
  const layers = L.things.map(t => [t.id, t.name || "A layer"]);
  const keep = selectRow(store, "blur.protect", L, [["", "Nothing"], ...layers], sliders, "Keep sharp",
    "A layer that stays sharp whatever the focus, with a clean edge. Best with a person the AI found.");
  const pickBtn = (path, text, label) => h("div.pn-row", h("button.pn-link", { type: "button", text, disabled: !(store.mattes && store.mattes.depth()),
    "data-help": "Click on the picture: what you click becomes sharp.", "data-help-label": text, on: { click: () => pickDistance(store, path, label) } }));
  const shapeSel = selectRow(store, "blur.shape", L, Object.entries(SHAPE_WORDS), sliders, ctl("blur.shape").label, ctl("blur.shape").line);
  const lights = [shapeSel, (SHAPE_MORE[B.shape] || []).map(s), s("blur.boost"), B.boost > 0 ? s("blur.thresh") : null];
  const pull = [checkRow(store, "blur.pull", L, sliders), B.pull ? [s("blur.focusEnd"), pickBtn("blur.focusEnd", "Pick the end focus on the picture", "Pick the end focus"), s("blur.pullStart"), s("blur.pullEnd"), s("blur.breathe")] : null];
  return [s("blur.amount"), s("blur.focus"), pickBtn("blur.focus", "Pick the focus on the picture", "Pick the focus"), s("blur.range"), keep,
    fold("Shape of the lights", "How lights out of focus look: round, with blades, a ring, ovals.", lights, folds, "blur.lights"),
    fold("Focus pull", "The focus moves from one distance to another during the shot.", pull, folds, "blur.pull"),
    fold("More", "More ways to shape this effect.", [s("blur.distort")], folds, "blur.more")];
}

/** The Near and far card: where far begins (and pick it on the picture), how soft the change is; then Near and Far, each with
 *  brightness, contrast, colour, warmth and green or pink. */
function nearFarBody(store, L, sliders, folds) {
  const s = p => { const x = bindSlider(store, p, L); sliders.push(x); return x.el; };
  const group = k => ["exposure", "contrast", "sat", "temp", "tint"].map(p => s(`nf.${k}.${p}`));
  const pick = h("div.pn-row", h("button.pn-link", { type: "button", text: "Pick where far begins on the picture", disabled: !(store.mattes && store.mattes.depth()),
    "data-help": "Click on the picture: what you click is where far begins.", "data-help-label": "Pick where far begins",
    on: { click: () => pickDistance(store, "nf.split", "Pick where far begins", "Click where far should begin. Esc stops.") } }));
  return [s("nf.split"), pick, s("nf.soft"),
    fold("Near", "How near things look: brightness, contrast, colour, warmth.", group("near"), folds, "nf.near"),
    fold("Far", "How far things look: brightness, contrast, colour, warmth.", group("far"), folds, "nf.far")];
}
/** The Fog and haze card: fog, where it starts, its colour, haze; folds for the shape of the fog (low, patchy), the light in
 *  the fog (pick it, brighter toward it, glow, rays) and a backlight round a layer. */
function fogBody(store, L, sliders, folds) {
  const s = p => { const x = bindSlider(store, p, L); sliders.push(x); return x.el; };
  const layers = L.things.map(t => [t.id, t.name || "A layer"]);
  const pickLight = h("div.pn-row", h("button.pn-link", { type: "button", text: "Pick the light on the picture",
    "data-help": "Click on the picture where the light is, like the sun or a lamp. The fog is brighter toward it and the rays come from it.", "data-help-label": "Pick the light",
    on: { click: () => {
      if (typeof store.pick !== "function") return;
      say(store, "Click where the light is. Esc stops.");
      store.pick(p => { if (!p) return; edit(store, Lk => { Lk.air.lx = Math.round(clamp(p.x, 0, 1) * 200) / 200; Lk.air.ly = Math.round(clamp(p.y, 0, 1) * 200) / 200; }, "Pick the light"); say(store, "The light is set."); });
    } } }));
  const rimSel = selectRow(store, "air.rimLayer", L, [["", "Nothing"], ...layers], sliders, "Backlight round",
    "The layer the backlight goes round. Best with a person the AI found.");
  return [s("air.fog"), s("air.fogStart"), s("air.fogWarm"), s("air.haze"),
    fold("Shape of the fog", "Fog that sits low, or comes in thicker and thinner patches.", [s("air.height"), s("air.horizon"), s("air.patch")], folds, "fog.shape"),
    fold("Light in the fog", "A light in the fog: brighter toward it, a glow round bright lights, rays of light.", [pickLight, s("air.toLight"), s("air.glow"), s("air.shafts")], folds, "fog.light"),
    fold("Backlight", "A warm rim of light round a layer, as if a light behind it shone through the fog.", [s("air.rim"), rimSel], folds, "fog.rim")];
}

/** Distances: a progress row while they are worked out, else a line and a link (fog, lens blur, near and far). */
function depthBits(store, st, note) {
  const has = JOBS.shotHasDepth(store), job = JOBS.jobOf("depth"), out = [];
  if (job) out.push(h("div.pn-job", { "data-job": "depth" },
    h("div.pn-job-line", h("i", { style: { width: Math.round(clamp(job.progress, 0, 1) * 100) + "%" } })),
    h("div.pn-row", h("span.pn-job-t", { text: job.text }), h("button.pn-link", { type: "button", text: "Stop", "data-help": "Stops the AI. Nothing is kept for this shot.", "data-help-label": "Stop", on: { click: () => JOBS.stop("depth") } }))));
  else if (!has) {
    out.push(h("p.pn-note", { text: note || "This shot has no distances yet, so this covers everything evenly." }));
    out.push(h("div.pn-row", h("button.pn-link", { type: "button", text: "Work out distances", disabled: !(st && st.depth), title: st && st.depth ? "" : JOBS.why(st),
      "data-help": "The AI works out how far away everything in this clip is. It runs inside WanGP.", "data-help-label": "Work out distances", on: { click: () => JOBS.depth(store, { all: true }) } })));
    if (!(st && st.depth)) out.push(h("p.pn-note", { text: JOBS.why(st) }));
  }
  return out;
}

/** One card. o: {key, name, line, on (bool), canUp, canDown, open, onSwitch(v), onUp(), onDown(), onRemove(), onFold(open), body: nodes} */
function card(o) {
  const tick = h("input.pn-tick", { type: "checkbox", checked: o.on, "aria-label": "Use " + o.name, "data-help": "Switches this effect on or off. Nothing is lost.", "data-help-label": "On or off" });
  tick.addEventListener("change", () => o.onSwitch(tick.checked));
  const nm = h("button.fx-name", { type: "button", "aria-expanded": String(o.open), "data-help": o.line, "data-help-label": o.name }, h("span", { text: o.name }), h("i.pn-chev", { "aria-hidden": "true" }));
  const up = h("button.fx-mv.up", { type: "button", disabled: !o.canUp, "aria-label": "Move " + o.name + " up", title: "Move up", "data-help": "Effects are applied from the top down. Moves this one up.", "data-help-label": "Move up", on: { click: o.onUp } }, h("i"));
  const dn = h("button.fx-mv.down", { type: "button", disabled: !o.canDown, "aria-label": "Move " + o.name + " down", title: "Move down", "data-help": "Effects are applied from the top down. Moves this one down.", "data-help-label": "Move down", on: { click: o.onDown } }, h("i"));
  const x = h("button.fx-x", { type: "button", "aria-label": "Delete " + o.name, title: "Delete " + o.name, "data-help": "Takes this effect away. Ctrl+Z brings it back.", "data-help-label": "Delete", on: { click: o.onRemove } }, h("i"));
  const c = h("section.fx-card" + (o.on ? "" : ".off") + (o.open ? ".open" : ""), { "data-fx": o.key },
    h("div.fx-head", tick, nm, (o.canUp || o.canDown) ? [up, dn] : null, x), h("div.fx-body", o.body));
  nm.addEventListener("click", () => { const open = !c.classList.contains("open"); c.classList.toggle("open", open); nm.setAttribute("aria-expanded", String(open)); o.onFold(open); });
  return c;
}
/** "Add effect" and its list. items: [{key, name, line, disabled, why}]; onAdd(key). */
function adder(items, onAdd) {
  const list = h("div.fx-menu", { hidden: true });
  const btn = h("button.pn-tb.fx-add", { type: "button", "aria-expanded": "false", disabled: !items.some(x => !x.disabled), text: "Add effect",
    title: items.some(x => !x.disabled) ? "" : items.length ? "Every effect is in use." : "",
    "data-help": "Adds an effect as a card below. Each card can be switched off, moved or taken away.", "data-help-label": "Add effect",
    on: { click: () => { const open = list.hidden; list.hidden = !open; btn.setAttribute("aria-expanded", String(open)); } } });
  fill(list, items.map(it => h("button.fx-item", { type: "button", disabled: it.disabled, "data-fx": it.key, "data-help": it.line, "data-help-label": "Add: " + it.name,
    on: { click: () => { list.hidden = true; btn.setAttribute("aria-expanded", "false"); onAdd(it.key); } } }, h("span.fx-item-n", { text: it.name }), h("span.fx-item-l", { text: it.disabled ? it.why || "" : it.line }))));
  return [btn, list];
}

/** The Effects tab of the whole shot. */
export function mount(el, store) {
  el.classList.add("pn", "pn-fx");
  const offs = [], closed = new Set(), folds = new Set();
  let sliders = [], sig = "", st = null;
  const host = h("div.fx-host");
  fill(el, host, helpBar(el, { lines: 2, idle: "Point at anything to see what it does." }));

  function render(force) {
    const L = currentLook(store), list = SHOT_FX_ORDER.filter(k => (L.fx || []).includes(k));
    const s = [list.join(), list.map(k => getPath(L, SHOT_FX[k].on)).join(), JOBS.shotHasDepth(store), !!(store.mattes && store.mattes.depth()), !!JOBS.jobOf("depth"), st ? [st.depth, st.reached].join() : "", !!store.clip,
      L.blur.shape, L.blur.pull, L.blur.boost > 0, L.things.map(t => t.id + ":" + t.name).join()].join("|");
    if (!force && s === sig) { for (const x of sliders) x.refresh(L); return; }
    sig = s; sliders = [];
    const known = SHOT_FX_ORDER.filter(k => SHOT_FX[k]);
    const items = known.map(k => ({ key: k, name: SHOT_FX[k].name, line: SHOT_FX[k].line, disabled: list.includes(k), why: "Already below." }));
    const cards = list.map(k => {
      const D = SHOT_FX[k];
      let body;
      if (D.build) body = D.build(store, L, sliders, folds);
      else {
        const main = D.sliders.map(p => bindSlider(store, p, L)), more = (D.more || []).map(p => bindSlider(store, p, L));
        sliders.push(...main, ...more);
        body = [main.map(x => x.el)];
        if (more.length) body.push(fold("More", "More ways to shape this effect.", more.map(x => x.el), folds, k + ".more"));
      }
      if (D.depth) body = [body, depthBits(store, st, D.noDepth)];
      return card({ key: k, name: D.name, line: D.line, on: !!getPath(L, D.on), open: !closed.has(k), canUp: false, canDown: false, body,
        onSwitch: v => commit(store, D.on, v, (v ? "Show " : "Hide ") + D.name),
        onUp: () => {}, onDown: () => {},
        onRemove: () => edit(store, Lk => { D.clear(Lk); Lk.fx = (Lk.fx || []).filter(x => x !== k); }, "Take away " + D.name),
        onFold: open => { if (open) closed.delete(k); else closed.add(k); } });
    });
    fill(host,
      store.clip ? null : h("p.pn-quiet", { text: "Open a clip or a picture first." }),
      adder(items, k => addShot(k)),
      cards.length ? h("div.fx-cards", cards) : h("p.pn-quiet.fx-none", { text: "No effects on this shot. Add one above." }));
  }
  // Lens blur starts focused on the person the AI found (and keeps him sharp): his distance on this frame
  async function addShot(k) {
    closed.delete(k);
    let focus = null;
    if (k === "blur") { const L = currentLook(store), id = L.blur.protect || firstAi(L); if (id && store.mattes) focus = await store.mattes.farnessOf(L, id, store.frame | 0).catch(() => null); }
    if (k === "nearfar") folds.add("nf.far");   // the card opens on Far (where it starts)
    edit(store, Lk => { SHOT_FX[k].add(Lk); if (focus !== null && focus !== undefined) Lk.blur.focus = Math.round(focus * 200) / 200; Lk.fx = (Lk.fx || []).filter(x => x !== k).concat(k); }, "Add " + SHOT_FX[k].name);
  }
  (async () => { await explainReady(); st = await JOBS.status(false); render(true); })();
  if (store.on) {
    offs.push(store.on("look", () => render(false)));
    offs.push(store.on("project", () => render(false)));
    offs.push(store.on("shot", () => render(false)));
    offs.push(store.on("source", () => render(true)));
    offs.push(store.on("hub", async () => { st = await JOBS.status(true); render(true); }));
    offs.push(store.on("tab", async d => { if (d && d.tab === "fx") { st = await JOBS.status(false); render(false); } }));
    offs.push(store.on("maskjob", d => {
      if (!d || d.key !== "depth") return;
      const row = host.querySelector(".pn-job[data-job=depth]");
      if (row && d.job) { row.querySelector(".pn-job-t").textContent = d.job.text; row.querySelector(".pn-job-line i").style.width = Math.round(clamp(d.job.progress, 0, 1) * 100) + "%"; return; }
      render(true);
    }));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); } };
}

/** The Effects group of one layer (layer.js): thing.fx as cards. -> {el, refresh(L), destroy()} */
export function partEffects(store, id) {
  const el = h("div.fx-host"), closed = new Set(), folds = new Set();
  let sliders = [], sig = "";
  const types = Object.keys(PART_FX || {});
  function at(L) { const i = L.things.findIndex(t => t.id === id); return { i, t: i >= 0 ? L.things[i] : null }; }
  function render(force) {
    const L = currentLook(store), { i, t } = at(L); if (!t) { fill(el); return; }
    const list = t.fx || [];
    const s = [i, list.map(f => f.type + f.on + (f.kind || "")).join(), L.blur.shape].join("|");   // the shape and the kind show their own controls
    if (!force && s === sig) { for (const x of sliders) x.refresh(L); return; }
    sig = s; sliders = [];
    if (!types.length) { fill(el, h("p.pn-quiet.fx-none", { text: "No effects for one layer yet." })); return; }
    const items = types.map(k => ({ key: k, name: PART_FX[k].name, line: PART_FX[k].line, disabled: list.some(f => f.type === k), why: "Already below." }));
    const cards = list.map((f, j) => {
      const D = PART_FX[f.type]; if (!D) return null;
      const P = `things.${i}.fx.${j}`, mk = k => bindSlider(store, `${P}.${k}`, L, sliderOpts(D.params[k]));
      // a Blur that is not Lens: Blur, then the point (Radial, Zoom) or the direction (Directional); no bright points or shape
      const kind = f.type === "blur" ? f.kind || "lens" : "";
      const mainKeys = kind && kind !== "lens" ? ["amount", ...(kind === "directional" ? ["angle"] : [])] : (D.main || Object.keys(D.params));
      const main = mainKeys.map(mk), more = (D.more || []).map(mk);
      sliders.push(...main, ...more);
      const body = [];
      if (kind) body.push(selectRow(store, `${P}.kind`, L, Object.entries(BLUR_KINDS).map(([k, w]) => [k, w[0]]), sliders, "Kind",
        "Lens: out of focus. Radial: swirls round a point. Zoom: streaks out from a point. Directional: smears one way.",
        v => edit(store, Lk => { const x = at(Lk).t; if (x && x.fx[j]) x.fx[j].kind = v; }, "Blur: " + (BLUR_KINDS[v] || [v])[0])));
      if (kind && BLUR_KINDS[kind]) body.push(h("p.pn-sl-line.fx-kind-line", { text: BLUR_KINDS[kind][1] }));
      body.push(main.map(x => x.el));
      if (kind === "radial" || kind === "zoom") {
        const pt = ["cx", "cy"].map(mk); sliders.push(...pt);
        body.push(h("div.pn-row", h("button.pn-link.fx-pick-point", { type: "button", text: "Pick the point on the picture",
          "data-help": kind === "radial" ? "Click on the picture: the blur swirls round that point." : "Click on the picture: the streaks shoot out from that point.", "data-help-label": "Pick the point",
          on: { click: () => {
            if (typeof store.pick !== "function") return;
            say(store, "Click the point on the picture. Esc stops.");
            store.pick(q => { if (!q) return; edit(store, Lk => { const x = at(Lk).t; if (!x || !x.fx[j]) return; x.fx[j].cx = Math.round(clamp(q.x, 0, 1) * 200) / 200; x.fx[j].cy = Math.round(clamp(q.y, 0, 1) * 200) / 200; }, "Pick the point"); say(store, ""); });
          } } })),
          fold("The point", "Where the swirl or zoom is centred, as two sliders.", pt.map(x => x.el), folds, "part.blur.point"));
      }
      if (D.extra) body.push(D.extra(store, L, i, j, sliders));
      // the shape of the lights: one lens for the whole picture, so it is the same setting as the whole shot's Lens blur
      if (f.type === "blur" && kind === "lens") {
        const sh = p => { const x = bindSlider(store, p, L); sliders.push(x); return x.el; };
        const shapeSel = selectRow(store, "blur.shape", L, Object.entries(SHAPE_WORDS), sliders, ctl("blur.shape").label, ctl("blur.shape").line);
        body.push(fold("Shape of the lights", "How the lights out of focus look. One lens for the whole picture: the whole shot's Lens blur uses the same shape.",
          [shapeSel, (SHAPE_MORE[L.blur.shape] || []).map(sh), h("p.pn-sl-line", { text: "Shared with the whole shot's Lens blur, like one lens on the camera." })], folds, "part.blur.lights"));
      }
      if (more.length) body.push(fold("More", "More ways to shape this effect.", more.map(x => x.el), folds, f.type + ".more"));
      return card({ key: f.type, name: D.name, line: D.line, on: f.on !== false, open: !closed.has(f.type), canUp: false, canDown: false, body,
        onSwitch: v => edit(store, Lk => { const x = at(Lk).t; if (x && x.fx[j]) x.fx[j].on = v; }, (v ? "Show " : "Hide ") + D.name),
        onUp: () => {}, onDown: () => {},
        onRemove: () => edit(store, Lk => { const x = at(Lk).t; if (x) x.fx = (x.fx || []).filter((_, k) => k !== j); }, "Take away " + D.name),
        onFold: open => { if (open) closed.delete(f.type); else closed.add(f.type); } });
    });
    fill(el, adder(items, k => edit(store, Lk => { const x = at(Lk).t; if (!x) return; x.fx = (x.fx || []).concat(newPartFx(k)); }, "Add " + PART_FX[k].name)),
      cards.filter(Boolean).length ? h("div.fx-cards", cards) : h("p.pn-quiet.fx-none", { text: "No effects on this layer. Add one above." }));
  }
  render(true);
  return { el, refresh: () => render(false), destroy() { } };
}
/** [min, max, step, neutral, label, line, low, high] -> slider options */
function sliderOpts(p) { return { range: p.slice(0, 4), label: p[4], line: p[5], low: p[6] || "", high: p[7] || "", resetTo: () => p[3] }; }
