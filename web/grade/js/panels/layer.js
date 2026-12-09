// panels/layer.js: the RIGHT side when a part is chosen in the layer list (docs/PLAN-layers.md). On top (#layerHead): its name,
// what it is, what the AI is doing with it, the tools on the picture (change the selection, pick the colour again, move the
// oval), "Take it out of ..." for a part inside another one, and a fold "Fine tune the selection". Under the tabs, the part's
// three groups: Colour (its six changes and Relight), Film (a look of its own inside it), Effects (cards, fx.js).
// The tools on the picture belong to the layer list (things.js) and come through store.layerTools.
import { h, fill, currentLook, explainReady, setLive, commit, edit, ctl, helpBar, getPath, clamp, mod } from "./ui.js";
import { bindSlider } from "./slider.js";
import { newShape, newLight, THING_ADJ, THING_KEY, THING_SHAPE, THING_RANGE, THING_EDGE, THING_FILM, FILM_KEYS, LENS_KEYS, BEHIND_RANGE, AI_FEATHER, AI_EDGE } from "../look.js";
import * as JOBS from "./maskjobs.js";
import { partEffects } from "./fx.js";

const KEYED = ["skin", "sky", "greens", "key"];
const KIND_LINE = { skin: "Skin, found by its colour", sky: "Sky, found by its colour", greens: "Greens, found by their colour", key: "A colour picked on the picture",
  area: "An oval area on the picture", mask: "A person or thing the AI found", depth: "Part of the shot, by distance" };

export function mount(el, store) {
  el.classList.add("pn", "pn-part");
  const head = document.getElementById("layerHead");
  if (head) head.classList.add("pn", "pn-lhead");
  const offs = [], openFolds = new Set(), openRelight = new Set(), openLens = new Set();
  let bindings = [], headBind = [], sig = "", hsig = "", fx = null;
  const body = h("div.pn-part-body");
  fill(el, body, helpBar(el, { lines: 2, idle: "Point at anything to see what it does." }));
  if (head) {   // the head's controls say what they do in the panel's help line below
    head.classList.add("has-help");
    const fwd = e => { const t = e.target.closest && e.target.closest("[data-help]"); if (t && head.contains(t)) showHelp(t); };
    head.addEventListener("pointerover", fwd); head.addEventListener("focusin", fwd);
  }
  function showHelp(t) { const bar = el._pnHelp; if (!bar) return; bar.classList.remove("idle"); bar.querySelector(".pn-help-k").textContent = t.dataset.helpLabel || "What this does"; bar.querySelector(".pn-help-t").textContent = t.dataset.help || ""; }

  const tools = () => store.layerTools || {};
  function cur() { const L = currentLook(store), i = L.things.findIndex(t => t.id === store.layer); return { L, i, t: i >= 0 ? L.things[i] : null }; }
  function bind(path, L, opts, list = bindings) { const s = bindSlider(store, path, L, opts); list.push(s); return s; }
  function bindOr(path, L, def, list = bindings, opts = {}) {
    const v = getPath(L, path), s = bindSlider(store, path, L, Object.assign({ value: Number.isFinite(v) ? v : def }, opts));
    s.refresh = LL => { if (!s.dragging) { const x = getPath(LL, path); s.set(Number.isFinite(x) ? x : def); } };
    list.push(s); return s;
  }

  // ---- saved layer looks (owner, 9 Dec): a layer's own settings (Colour, Relight, Film, Effects), never its selection, kept
  // under a name for every clip and project. Shown as name buttons at the top of the layer; one click puts them on this layer.
  // Kept in the hub's kv "layer-looks" and in this browser. A layer that uses another look of this video keeps that link out.
  const LL_KEY = "layer-looks";
  let lls = [], llVer = 0, llSaving = false;
  const copy = o => JSON.parse(JSON.stringify(o));
  (async () => {
    let v = null; const hub = await mod("hub");
    if (hub && hub.kvGet) try { const r = await hub.kvGet(); const d = r && (r.data || r.value || r.kv || r); v = d && d[LL_KEY]; } catch (e) { v = null; }
    if (!v) try { v = JSON.parse(localStorage.getItem("grade-" + LL_KEY) || "null"); } catch (e) { v = null; }
    lls = Array.isArray(v) ? v.filter(x => x && x.title && x.set) : []; llVer++; render(false);
  })();
  async function llStore() {
    llVer++;
    try { localStorage.setItem("grade-" + LL_KEY, JSON.stringify(lls)); } catch (e) { /* full */ }
    const hub = await mod("hub"); if (hub && hub.kvSet) try { await hub.kvSet(LL_KEY, lls); } catch (e) { /* the local copy is kept */ }
  }
  const settingsOf = t => { const o = { adj: copy(t.adj) }; if (t.light) o.light = copy(t.light); if (t.film) o.film = copy(t.film); if (t.fx) o.fx = copy(t.fx); return o; };
  const sameSet = (t, e) => JSON.stringify(settingsOf(t)) === JSON.stringify(e.set);
  function llSave(t, n) {
    n = String(n || "").trim().slice(0, 60); if (!n) return;
    lls = [{ id: "ll-" + Date.now().toString(36), title: n, set: settingsOf(t), saved: Date.now() }, ...lls.filter(x => x.title !== n)].slice(0, 60);
    llSaving = false; llStore(); render(true);
    if (store.toast) try { store.toast(`Saved "${n}". It is at the top of every layer, in every clip.`); } catch (e) { /* */ }
  }
  function llUse(t, e) {
    edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (!x) return; const S = copy(e.set);
      x.adj = Object.assign({}, x.adj, S.adj || {});
      for (const k of ["light", "film", "fx"]) { if (S[k]) x[k] = S[k]; else delete x[k]; }
    }, "Layer look: " + e.title);
    if (store.toast) try { store.toast(`"${e.title}" is on ${t.name || "this layer"}. Ctrl+Z takes it off.`); } catch (x) { /* */ }
  }
  function llForget(e) { lls = lls.filter(x => x.id !== e.id); llStore(); render(true); }
  function llBox(t) {
    const kids = [];
    if (llSaving) {
      const name = h("input.ll-name", { type: "text", maxlength: 60, placeholder: "Name it, like Warm skin", "aria-label": "Name of the layer look" });
      const go = () => llSave(t, name.value);
      name.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); go(); } if (e.key === "Escape") { llSaving = false; render(true); } });
      kids.push(h("div.ll-form", name, h("button.pn-tb", { type: "button", text: "Save", on: { click: go } }), h("button.pn-link", { type: "button", text: "Cancel", on: { click: () => { llSaving = false; render(true); } } })));
      setTimeout(() => { try { name.focus(); } catch (e) { /* */ } }, 0);
    }
    const chips = lls.map(e => {
      const on = sameSet(t, e);
      const b = h("button.ll-chip" + (on ? ".on" : ""), { type: "button", "aria-pressed": String(on), text: e.title,
        "data-help": "Puts these colour, film and effects settings on this layer. The selection stays as it is.", "data-help-label": e.title, on: { click: () => llUse(t, e) } });
      const x = h("span.ll-x", { role: "button", tabindex: 0, title: "Forget " + e.title, "aria-label": "Forget " + e.title, text: "×", on: { click: ev => { ev.stopPropagation(); llForget(e); } } });
      b.append(x); return b;
    });
    return h("div.ll-box",
      h("div.ll-top", h("span.cr-cap", { text: "Saved layer looks" }), llSaving ? null : h("button.pn-link.ll-save", { type: "button", text: "+ Save",
        "data-help": "Keeps this layer's colour, film and effects under a name, to put on a person or thing in any clip. The selection is not kept.", "data-help-label": "Save layer look",
        on: { click: () => { llSaving = true; render(true); } } })),
      ...kids,
      chips.length ? h("div.ll-chips", chips) : h("p.ll-empty", { text: "Grade this layer, then + Save. Its settings wait here for the next person or thing, in any clip." }));
  }

  // ---- the head
  function stateLine(t) {
    const st = store.mattes ? store.mattes.partState(t) : "missing";
    if (t.mask && t.mask.type === "depth") {
      if (JOBS.jobOf("depth")) return "";
      if (st === "other-clip") return "These distances were worked out on another clip.";
      if (st === "failed") return "The distances could not be loaded. Start WanGP, then open the project again.";
      if (!JOBS.shotHasDepth(store)) return "This shot has no distances yet, so this layer takes nothing here.";
      return "";
    }
    if (!t.mask || t.mask.type !== "ai") return "";
    if (JOBS.jobOf("follow:" + t.id) || tools().clicking === t.id) return "";
    return { "other-clip": "This mask was made on another clip. Click the person again.",
      missing: t.mask && t.mask.ref ? "This mask is not on this computer. Click the person again." : "Not followed through the shot yet. Click it again.",
      failed: "The mask could not be loaded. Start WanGP, then open the project again.", loading: "Loading the mask." }[st] || "";
  }
  function jobRow(key) {
    const j = JOBS.jobOf(key); if (!j) return null;
    return h("div.pn-job", { "data-job": key },
      h("div.pn-job-line", h("i", { style: { width: Math.round(clamp(j.progress, 0, 1) * 100) + "%" } })),
      h("div.pn-row", h("span.pn-job-t", { text: j.text }), h("button.pn-link", { type: "button", text: "Stop", "data-help": "Stops the AI. What it had finished is kept.", "data-help-label": "Stop", on: { click: () => JOBS.stop(key) } })));
  }
  function kindLine(t, L) {
    if (t.behind) { const b = L.things.find(x => x.id === t.behind); return "Everything behind " + (b ? b.name || "a part" : "a part"); }
    let s = KIND_LINE[t.kind] || "A part of the picture";
    if (t.parent) { const p = L.things.find(x => x.id === t.parent); s += ", inside " + (p ? p.name || "a part" : "a part"); }
    return s;
  }
  // the head: only the layer's name, what it is and what the AI is doing with it. What it takes is in the Selection tab.
  function paintHead(t, i, L) {
    if (!head) return;
    headBind = [];
    const name = h("input.lh-name", { type: "text", value: t.name || "", maxlength: 60, spellcheck: "false", "aria-label": "Name of the layer",
      "data-help": "The name of this layer in the list. Type a new one.", "data-help-label": "Name" });
    const putName = () => { const v = name.value.trim(); if (v && v !== t.name) tools().rename && tools().rename(t.id, v); else name.value = t.name || ""; };
    name.addEventListener("change", putName);
    name.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); name.blur(); } else if (e.key === "Escape") { name.value = t.name || ""; name.blur(); } });
    const line = stateLine(t);
    fill(head,
      h("div.lh-top", name, h("button.pn-link.lh-back", { type: "button", text: "Whole shot", "data-help": "Back to the look of the whole shot.", "data-help-label": "Whole shot", on: { click: () => store.chooseLayer && store.chooseLayer(null) } })),
      h("p.lh-kind", { text: kindLine(t, L) }),
      line ? h("p.pn-note.pn-ai-state", { text: line }) : null,
      jobRow(t.mask && t.mask.type === "depth" ? "depth" : "follow:" + t.id),
      llBox(t));
  }

  // ---- the Selection tab: what this layer takes. Distances first for a layer by distance, then the tools on the picture,
  // then its edge, its colours and its oval. Nothing folded: this is the whole tab.
  function selGroup(t, i, L) {
    const ai = tools().aiState || {}, P = `things.${i}`;
    const acts = [];
    if (t.mask && t.mask.type === "ai" && !JOBS.jobOf("follow:" + t.id) && tools().clicking !== t.id)
      acts.push(h("button.pn-link", { type: "button", text: "Change the selection", disabled: !ai.click, title: ai.click ? "" : JOBS.why(ai),
        "data-help": "Click on the picture again to add to the selection or take away from it.", "data-help-label": "Change the selection", on: { click: () => tools().startClick(t.id) } }));
    if (KEYED.includes(t.kind)) acts.push(h("button.pn-link", { type: "button", text: "Pick the colour again", "data-help": "Click a colour on the picture: this layer then takes that colour.", "data-help-label": "Pick the colour again", on: { click: () => tools().startPick(t.id) } }));
    if (t.shape) acts.push(h("button.pn-link", { type: "button", "data-oval": t.id, "aria-pressed": String(tools().ovalFor === t.id), text: "Move the oval on the picture",
      "data-help": "Shows the oval on the picture, to move it, size it and turn it. Esc when done.", "data-help-label": "Move the oval", on: { click: () => tools().setOval(tools().ovalFor === t.id ? null : t.id) } }));
    if (t.mask && t.mask.type === "depth" && !JOBS.shotHasDepth(store) && !JOBS.jobOf("depth"))
      acts.push(h("button.pn-link", { type: "button", text: "Work out distances", disabled: !ai.depth, title: ai.depth ? "" : JOBS.why(ai),
        "data-help": "The AI works out how far away everything in this clip is. It runs inside WanGP.", "data-help-label": "Work out distances", on: { click: () => JOBS.depth(store, { all: true }) } }));
    // By distance: click what the cut should stick to. On a part the AI follows, the layer becomes "everything behind it",
    // measured on every frame, so it stays with it when the camera moves (owner, 9 Dec). Elsewhere: a fixed distance.
    if (t.mask && t.mask.type === "depth" && !t.behind && JOBS.shotHasDepth(store))
      acts.push(h("button.pn-link", { type: "button", text: "Click what it sticks to", disabled: !(store.mattes && store.mattes.depth()),
        "data-help": "Click a person or thing on the picture. If the AI follows it, everything behind it is taken on every frame, even when the camera moves.", "data-help-label": "Click what it sticks to",
        on: { click: () => stickTo(t) } }));
    if (t.parent) { const p = L.things.find(x => x.id === t.parent);
      acts.push(h("button.pn-link", { type: "button", text: "Take it out of " + (p ? p.name || "the part" : "the part"), "data-help": "Makes this a layer of its own again, no longer limited to the part it was inside.", "data-help-label": "Take it out", on: { click: () => tools().takeOut(t.id) } })); }
    const dist = [], fine = [];
    if (t.mask && t.mask.type === "depth") {
      dist.push(h("p.pn-sub", { text: t.behind ? "How far behind" : "Which distances" }));
      if (t.behind) {
        const R = k => [...THING_RANGE[k].slice(0, 3), BEHIND_RANGE[k]];   // Reset goes back to how "Behind this" starts
        dist.push(bind(`${P}.range.near`, L, { range: R("near"), label: "Gap behind it", line: "How far behind the part this layer starts. 0 is right behind it.", low: "right behind", high: "far behind" }).el);
        dist.push(bind(`${P}.range.far`, L, { range: R("far") }).el, bind(`${P}.range.soft`, L, { range: R("soft") }).el);
      } else for (const k of Object.keys(THING_RANGE)) dist.push(bind(`${P}.range.${k}`, L, {}).el);
    }
    if (t.key) { fine.push(h("p.pn-sub", { text: "Which colours" })); for (const k of Object.keys(THING_KEY)) fine.push(bind(`${P}.key.${k}`, L, {}).el); }
    // a part the AI follows starts sharp and a little tighter (look.js AI_FEATHER / AI_EDGE): Reset goes back to that
    const isAi = t.mask && t.mask.type === "ai";
    fine.push(h("p.pn-sub", { text: "Its edge" }), bind(`${P}.feather`, L, isAi ? { range: [0, 1, 0.01, AI_FEATHER] } : {}).el,
      bindOr(`${P}.edge`, L, 0, bindings, isAi ? { range: [...THING_EDGE.slice(0, 3), AI_EDGE] } : {}).el);
    const inv = h("input.pn-tick", { type: "checkbox", checked: t.invert });
    inv.addEventListener("change", () => edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (x) x.invert = inv.checked; }, "Everything else"));
    const ci = ctl(`${P}.invert`);
    fine.push(h("label.pn-check", { "data-help": ci.line, "data-help-label": ci.label }, inv, h("span", { text: ci.label })));
    if (t.kind !== "area" && (t.key || t.shape)) {
      const ovT = h("input.pn-tick", { type: "checkbox", checked: !!t.shape });
      ovT.addEventListener("change", () => {
        edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (x) x.shape = ovT.checked ? newShape() : null; }, ovT.checked ? "Keep it inside an oval" : "No oval");
        if (ovT.checked) tools().setOval(t.id); else if (tools().ovalFor === t.id) tools().setOval(null);
      });
      fine.push(h("p.pn-sub", { text: "An oval" }), h("label.pn-check", { "data-help": "Keeps the selection inside an oval you place on the picture. Skin inside an oval is one face.", "data-help-label": "Only inside an oval" }, ovT, h("span", { text: "Only inside an oval" })));
    }
    if (t.shape) { if (t.kind === "area") fine.push(h("p.pn-sub", { text: "The oval" })); for (const k of Object.keys(THING_SHAPE)) fine.push(bind(`${P}.shape.${k}`, L, {}).el); }
    return h("div.pn-sel", dist, acts.length ? h("div.pn-row.lh-acts", acts) : null, fine);
  }

  function stickTo(t) {
    const say = s => { if (typeof store.say === "function") store.say(s); };
    if (typeof store.pick !== "function") return;
    say("Click the person or thing it should stick to. Esc stops.");
    store.pick(async p => {
      if (!p) return;
      const L = currentLook(store), f = store.frame | 0;
      let hit = null;   // the last-applied followed part under the click (a part inside another one wins)
      for (const x of L.things) if (x.id !== t.id && x.on !== false && x.mask && x.mask.type === "ai") {
        const v = await store.mattes.valueAt(L, x.id, f, p.x, p.y).catch(() => null);
        if (v !== null && v > 0.5) hit = x;
      }
      if (hit) {
        edit(store, Lk => { const y = Lk.things.find(z => z.id === t.id); if (!y) return; y.behind = hit.id; y.range = Object.assign({}, y.range || {}, BEHIND_RANGE);
          if (!y.name || y.name === "Background") y.name = "Behind " + (hit.name || "it"); }, "Stick to " + (hit.name || "a part"));
        say("It sticks to " + (hit.name || "that part") + " now: everything behind it, on every frame.");
      } else {
        const v = await store.mattes.depthAt(f, p.x, p.y).catch(() => null);
        if (v === null || v === undefined) { say("There are no distances for this frame yet."); return; }
        const i = currentLook(store).things.findIndex(z => z.id === t.id); if (i < 0) return;
        commit(store, `things.${i}.range.near`, Math.round(v * 100) / 100, "Where it begins");
        say("Nothing the AI follows is there, so it starts at that distance and stays there. To make it stick, select the person first (Add, With the AI).");
      }
    });
  }

  // ---- the groups under the tabs
  function colourGroup(t, i, L) {
    const P = `things.${i}`, adj = Object.keys(THING_ADJ).map(k => bind(`${P}.adj.${k}`, L));
    const back = h("button.pn-link", { type: "button", text: "Put these sliders back", "data-help": "Puts the six changes of this layer back to nothing.", "data-help-label": "Put back",
      on: { click: () => edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (x) for (const k in THING_ADJ) x.adj[k] = THING_ADJ[k][3]; }, "Put a layer's sliders back") } });
    return [adj.map(s => s.el), h("div.pn-row", { style: { margin: "4px 0 6px" } }, back), relight(t, i, L)];
  }
  function relight(t, i, L) {
    const P = `things.${i}.light`, on = !!(t.light && t.light.on);
    const tick = h("input.pn-tick", { type: "checkbox", checked: on });
    tick.addEventListener("change", () => edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (!x) return; if (!x.light) x.light = newLight(); x.light.on = tick.checked; if (tick.checked && !x.light.amount && !x.light.dark) x.light.amount = 40; }, tick.checked ? "Light on a part" : "No light on a part"));
    const c = ctl("things.light.on"), inner = [h("label.pn-check", { "data-help": c.line, "data-help-label": c.label }, tick, h("span", { text: c.label }))];
    if (on) inner.push(dial(`${P}.dir`, L), ...["amount", "dark", "soft", "warm"].map(k => bind(`${P}.${k}`, L).el));
    const d = h("details.pn-small-fold.pn-relight", { "data-id": t.id }, h("summary", { text: "Relight", "data-help": "A soft light on this part only, from the side you choose.", "data-help-label": "Relight" }), h("div", { style: { paddingTop: "4px" } }, inner));
    if (on || openRelight.has(t.id)) d.open = true;
    d.addEventListener("toggle", () => { if (d.open) openRelight.add(t.id); else openRelight.delete(t.id); });
    return d;
  }
  /** "Light from": a dot on a circle. 0 = from the right, 90 = from above, 180 = from the left. */
  function dial(path, L) {
    const NS = "http://www.w3.org/2000/svg", mk = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };
    const svg = mk("svg", { viewBox: "0 0 64 64", width: 64, height: 64, class: "pn-dial-svg" }), ring = mk("circle", { cx: 32, cy: 32, r: 24, class: "pn-dial-ring" }), dot = mk("circle", { r: 6, class: "pn-dial-dot" }), mid = mk("circle", { cx: 32, cy: 32, r: 3, class: "pn-dial-mid" });
    svg.append(ring, mid, dot);
    const c = ctl("things.light.dir"), val = h("span.pn-dial-v");
    const words = a => (a < 23 || a >= 338) ? "from the right" : a < 68 ? "from the top right" : a < 113 ? "from above" : a < 158 ? "from the top left" : a < 203 ? "from the left" : a < 248 ? "from the bottom left" : a < 293 ? "from below" : "from the bottom right";
    const show = a => { const r = a * Math.PI / 180; dot.setAttribute("cx", 32 + 24 * Math.cos(r)); dot.setAttribute("cy", 32 - 24 * Math.sin(r)); val.textContent = words(a); el2.setAttribute("aria-valuenow", a); el2.setAttribute("aria-valuetext", words(a)); };
    const el2 = h("div.pn-dial", { role: "slider", tabindex: 0, "aria-label": c.label, "aria-valuemin": 0, "aria-valuemax": 359, "data-help": c.line, "data-help-label": c.label }, svg, h("div", h("span.cr-cap", { text: c.label }), val));
    let a = +getPath(L, path) || 0, drag = false;
    const at = e => { const b = svg.getBoundingClientRect(); return (Math.round(Math.atan2(-(e.clientY - b.top - b.height / 2), e.clientX - b.left - b.width / 2) * 180 / Math.PI) + 360) % 360; };
    svg.addEventListener("pointerdown", e => { e.preventDefault(); drag = true; svg.setPointerCapture(e.pointerId); a = at(e); show(a); setLive(store, path, a); });
    svg.addEventListener("pointermove", e => { if (!drag) return; a = at(e); show(a); setLive(store, path, a); });
    const end = () => { if (!drag) return; drag = false; commit(store, path, a, "Light from"); };
    svg.addEventListener("pointerup", end); svg.addEventListener("pointercancel", end);
    el2.addEventListener("keydown", e => { const d = { ArrowLeft: 15, ArrowUp: 15, ArrowRight: -15, ArrowDown: -15 }[e.key]; if (!d) return; e.preventDefault(); a = (a + d + 360) % 360; show(a); commit(store, path, a, "Light from"); });
    show(a);
    bindings.push({ refresh: LL => { if (!drag) { a = +getPath(LL, path) || 0; show(a); } } });
    return el2;
  }
  // a layer's own film and lens (round 4): changes from the whole shot's, by the layer's selection
  function ownFilm(t, i, L) {
    if (t.look) return h("p.pn-note", { text: "This layer has a look of its own, so its grain, halation and lens come from that look." });
    const P = `things.${i}.film`, sl = k => bindOr(`${P}.${k}`, L, 0, bindings, { resetTo: () => { const v = getPath(store.base(), `${P}.${k}`); return Number.isFinite(v) ? v : 0; } }).el;
    const back = h("button.pn-link", { type: "button", text: "Put these sliders back", "data-help": "Puts this layer's film and lens back to the whole shot's.", "data-help-label": "Put back",
      on: { click: () => edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (x) delete x.film; }, "Put a layer's film back") } });
    const lens = h("details.pn-small-fold.pn-ownlens", { "data-id": t.id }, h("summary", { text: "Lens in this layer", "data-help": "Glow, mist and streaks on this layer only, from its bright parts.", "data-help-label": "Lens in this layer" }),
      h("div", { style: { paddingTop: "4px" } }, LENS_KEYS.map(sl)));
    if (openLens.has(t.id) || LENS_KEYS.some(k => t.film && t.film[k])) lens.open = true;
    lens.addEventListener("toggle", () => { if (lens.open) openLens.add(t.id); else openLens.delete(t.id); });
    return [h("p.pn-sub", { text: "Film in this layer" }),
      L.film.on ? null : h("p.pn-note", { text: "The film is off for this shot, so grain, halation and highlight recovery change nothing here. Switch the film on in Film of the Whole shot." }),
      FILM_KEYS.map(sl), lens, h("div.pn-row", { style: { margin: "4px 0 6px" } }, back)];
  }
  function filmGroup(t, i, L) {
    const c = ctl("things.look"), mine = store.current ? (store.current() || {}).id : null;
    const others = (store.looks ? store.looks() : []).filter(x => x.id !== mine);
    const sel = h("select.pn-select", { "aria-label": c.label },
      h("option", { value: "", text: "The shot's look" }), others.map(x => h("option", { value: x.id, text: x.name || "A look" })));
    sel.value = t.look && others.some(x => x.id === t.look) ? t.look : "";
    sel.addEventListener("change", () => edit(store, Lk => { const x = Lk.things.find(z => z.id === t.id); if (!x) return; if (sel.value) x.look = sel.value; else delete x.look; }, sel.value ? "A look inside a part" : "No look inside a part"));
    const lost = t.look && !others.some(x => x.id === t.look);
    return [h("label.pn-field.pn-inside", { "data-help": c.line, "data-help-label": c.label }, h("span.cr-cap", { text: c.label }), sel,
      others.length ? null : h("span.pn-sl-line", { text: "Make another look in this video first (New look, under the shots)." }),
      lost ? h("span.pn-sl-line", { text: "Its look was deleted, so this part uses the shot's look." }) : null), ownFilm(t, i, L)];
  }

  function render(force) {
    const { L, i, t } = cur();
    if (!t) { fill(body); if (head) fill(head); sig = hsig = ""; return; }
    const ai = tools().aiState || {};
    const hs = [t.id, i, t.kind, !!t.key, !!t.shape, t.invert, t.name, t.parent || "", t.behind || "", t.mask ? t.mask.ref : "", store.mattes ? store.mattes.partState(t) : "",
      !!JOBS.jobOf("follow:" + t.id), !!JOBS.jobOf("depth"), JOBS.shotHasDepth(store), ai.click, ai.depth, tools().clicking || "", tools().ovalFor || "", (L.things.find(x => x.id === t.parent) || {}).name || "", (L.things.find(x => x.id === t.behind) || {}).name || "", llVer, llSaving, lls.map(e => sameSet(t, e) ? 1 : 0).join("")].join("|");
    // The body is only rebuilt when its SHAPE changes, never because a value changed: a rebuild under the mouse drops a drag.
    // So no slider values in here (not t.film, not the values of t.fx: the first drag makes them).
    const fxShape = (t.fx || []).map(f => f.type + (f.on !== false ? "+" : "-")).join();
    const bs = [t.id, i, store.tab, !!(t.light && t.light.on), t.look || "", (store.looks ? store.looks() : []).map(x => x.id + x.name).join(), fxShape, L.film.on,
      store.tab === "sel" ? hs + "|" + (t.shape ? 1 : 0) : ""].join("|");
    if (force || hs !== hsig) { hsig = hs; paintHead(t, i, L); } else for (const s of headBind) s.refresh(L);
    if (!force && bs === sig) { for (const s of bindings) s.refresh(L); if (fx) fx.refresh(L); return; }
    sig = bs; bindings = []; if (fx && fx.destroy) fx.destroy(); fx = null;
    const tab = store.tab;
    if (tab === "sel") fill(body, selGroup(t, i, L));
    else if (tab === "film") fill(body, filmGroup(t, i, L));
    else if (tab === "fx") { fx = partEffects(store, t.id); fill(body, fx.el); }
    else fill(body, colourGroup(t, i, L));
  }

  (async () => { await explainReady(); render(true); })();
  if (store.on) {
    offs.push(store.on("look", () => render(false)));
    offs.push(store.on("layer", () => render(true)));
    offs.push(store.on("tab", () => render(false)));
    offs.push(store.on("project", () => render(false)));
    offs.push(store.on("mattes", () => render(false)));
    offs.push(store.on("shot", () => render(false)));
    offs.push(store.on("oval", () => { if (head) for (const b of head.querySelectorAll("[data-oval]")) b.setAttribute("aria-pressed", String(b.dataset.oval === (tools().ovalFor || ""))); }));
    offs.push(store.on("maskjob", d => {
      const row = d && head && head.querySelector(`.pn-job[data-job="${CSS.escape(d.key)}"]`);
      if (row && d.job) { row.querySelector(".pn-job-t").textContent = d.job.text; row.querySelector(".pn-job-line i").style.width = Math.round(clamp(d.job.progress, 0, 1) * 100) + "%"; return; }
      render(false);
    }));
    offs.push(store.on("hub", () => setTimeout(() => render(false), 400)));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); if (fx && fx.destroy) fx.destroy(); } };
}
