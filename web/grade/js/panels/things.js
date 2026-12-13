// panels/things.js: the LEFT column, the layers of the shot (docs/PLAN-layers.md). Like adjustment layers: the list goes from
// near (top) to far (bottom), "Whole shot" (the shot's look) is always at the bottom. Each row: an eye, the name (click to change
// the layer on the right, double-click to rename, drag to change the order), and delete. A part picked inside another part sits
// indented under it. "+ Add" opens the ways to make a layer: with the AI (click a person or thing, Behind this, By distance) or
// by colour and shape (skin, sky, greens, a picked colour, an oval area).
// The tools that work on the picture live here too and are shared with the right side (layer.js) as store.layerTools:
// picking a colour, the oval, and click mode (click a person, the AI finds it on this frame; Done follows it through the shot).
// Data: look.things in the order they are applied (things[0] first, right after the whole shot); see look.js.
import { h, fill, currentLook, explainReady, setLive, commit, edit, pictureLayer, rgbToOklch, clamp, helpBar, mod } from "./ui.js";
import { newThing, newRange, BEHIND_RANGE, THING_SHAPE, MAX_THINGS, THING_PRESETS, AI_FEATHER, AI_EDGE, depthIn, partOn, groupOf, moveGroup, reorderSiblings, siblings, removeGroup } from "../look.js";
import * as JOBS from "./maskjobs.js";

const ADD_AI = [
  ["ai", "Click a person or thing", "Click a person or a thing on the picture. The AI finds its outline and follows it through the shot. Click inside a part to make a part inside it."],
  ["behind", "Behind this", "A new layer with everything farther away than the chosen part, without the part itself."],
  ["depth", "By distance", "The far part of the shot, or the near part, from the distances the AI works out."],
];
const ADD_PLAIN = [
  ["skin", "Skin", "Finds the skin in the picture, so you can change faces and hands only."],
  ["sky", "Sky", "Finds the sky, so you can change it without touching the rest."],
  ["greens", "Greens", "Finds grass, leaves and trees."],
  ["key", "Pick a colour", "Click a colour on the picture: every part with that colour is selected."],
  ["area", "An area", "An oval you place and size on the picture. Only what is inside changes."],
];
const KIND_WORD = { skin: "by its colour", sky: "by its colour", greens: "by their colour", key: "by its colour", area: "an oval area", mask: "found by the AI", depth: "by distance" };
const FULL = `Up to ${MAX_THINGS} layers. Delete one to add another.`;

export function mount(el, store) {
  el.classList.add("pn", "lc");
  const offs = [];
  let sig = "", pick = null, oval = null, ovalFor = null, renaming = null, drag = null, aiState = null;

  // ---- the column: head with + Add, the add menu, a note, the list, the help line
  const addBtn = h("button.lc-addbtn", { type: "button", "aria-expanded": "false", "aria-haspopup": "true", text: "Add",
    "data-help": "Adds a layer: a person or thing the AI finds, what is behind it, the far part of the shot, skin, sky, greens, a colour or an area.", "data-help-label": "Add a layer",
    on: { click: e => { e.stopPropagation(); menuOpen(!menuShown()); } } });
  const menu = h("div.lc-menu", { hidden: true, role: "menu" });
  const note = h("p.lc-note", { hidden: true });
  const list = h("ul.lc-list", { "aria-label": "Layers, near on top" });
  const empty = h("p.lc-empty", { text: "Open a clip or a picture first." });
  const help = helpBar(el, { lines: 2, idle: "Point at a layer to see what you can do with it." });
  fill(el, h("div.lc-head", h("span.cr-cap.lc-title", { text: "Layers" }), addBtn), menu, note, empty, list, help);

  function say(t) { note.textContent = t || ""; note.hidden = !t; }
  const things = () => currentLook(store).things;
  const nameOf = (t, i) => (t && t.name) || "Part " + ((i | 0) + 1);
  const chosen = () => { const T = things(); return T.find(t => t.id === store.layer) || null; };
  /** The chosen layer when it is a person or thing the AI follows: Skin, Sky, a colour or an area added now go inside it. */
  const partChosen = () => { const t = chosen(); return t && t.mask && t.mask.type === "ai" ? t : null; };
  const choose = (id, fresh) => { if (store.chooseLayer) store.chooseLayer(id || null, !!fresh); };

  // ---- the add menu
  function menuShown() { return !menu.hidden; }
  function menuOpen(on) {
    if (on) buildMenu();
    menu.hidden = !on; addBtn.setAttribute("aria-expanded", String(on));
    if (on) { const b = menu.querySelector("button:not([disabled])"); if (b) b.focus(); }
  }
  function buildMenu() {
    const T = things(), full = T.length >= MAX_THINGS, s = aiState || {}, cur = chosen();
    const canBehind = !!(cur && cur.mask && cur.mask.type === "ai" && cur.mask.ref);
    // why a choice is off: said once for the group (no WanGP, the list is full), else under the one choice
    const item = ([k, text, line], dis, why) => h("button.lc-item", { type: "button", role: "menuitem", disabled: dis, title: dis && why ? why : "", "data-k": k, "data-help": line, "data-help-label": "Add: " + text,
      on: { click: () => { menuOpen(false); add(k); } } }, h("span", { text }), dis && why ? h("span.lc-why", { text: why }) : null);
    const noHub = !s.click && !s.depth;
    const ai = ADD_AI.map(a => {
      if (a[0] === "ai") return item(a, full || !s.click, full || noHub ? "" : !s.click ? JOBS.why(s) : "");
      if (a[0] === "depth") return item(a, full || !s.depth, full || noHub ? "" : !s.depth ? JOBS.why(s) : "");
      return item(a, full || !canBehind || !s.depth, full || noHub ? "" : !canBehind ? "Choose a part you clicked first." : !s.depth ? JOBS.why(s) : "");
    });
    const plain = ADD_PLAIN.map(a => item(a, full, ""));
    fill(menu, full ? h("p.lc-mnote", { text: FULL }) : null, h("p.lc-mcap", { text: "With the AI" }), !full && noHub ? h("p.lc-mnote", { text: JOBS.why(s) }) : null, ai,
      h("p.lc-mcap", { text: "By colour or shape" }), partChosen() && !full ? h("p.lc-mnote", { text: `These go inside ${partChosen().name || "the chosen layer"}. Choose Whole shot for the whole picture.` }) : null, plain);
  }
  document.addEventListener("pointerdown", e => { if (menuShown() && !menu.contains(e.target) && e.target !== addBtn) menuOpen(false); }, true);
  menu.addEventListener("keydown", e => {
    const bs = [...menu.querySelectorAll("button:not([disabled])")], i = bs.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); menuOpen(false); addBtn.focus(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); const n = bs[(i + (e.key === "ArrowDown" ? 1 : bs.length - 1)) % bs.length]; if (n) n.focus(); }
  });
  async function refreshAi(fresh) { aiState = await JOBS.status(fresh); if (menuShown()) buildMenu(); render(false); }

  // ---- adding
  function add(kind) {
    if (things().length >= MAX_THINGS) { say(FULL); return; }
    if (kind === "ai") { startClick(null); return; }
    if (kind === "behind") { addBehind(); return; }
    if (kind === "depth") { addDepth(); return; }
    if (kind === "key") { startPick(null); return; }
    const T = newThing(kind, kind + "-" + Date.now().toString(36));
    if (kind === "area") T.name = "Area";
    // with a person or thing chosen, the new one sits inside it (owner, 9 Dec: Skin on the chosen man is his skin only). Not inside a
    // colour layer (a new layer is chosen as it is made: Skin then Sky would nest). "Whole shot" chosen: the whole picture.
    const cur = partChosen(); if (cur) T.parent = cur.id;
    edit(store, L => { L.things.push(T); if (T.parent) L.things = moveGroup(L.things, T.id, null); }, "Add " + (THING_PRESETS[kind] ? THING_PRESETS[kind].name : kind));
    say(cur ? `It sits inside ${cur.name || "the chosen layer"}: only what is inside it changes.` : ""); choose(T.id, true);
    if (kind === "area") setOval(T.id);
  }
  function addDepth() {
    const T = newThing("depth", "depth-" + Date.now().toString(36));
    T.name = "Background"; T.mask = { type: "depth", ref: "m-depth" }; T.range = newRange(); T.feather = 0.2;
    // far things are applied first: a far layer goes under the layers of their own
    edit(store, L => { L.things.unshift(T); }, "Add By distance");
    say(JOBS.shotHasDepth(store) ? "" : "This shot has no distances yet. They are worked out when WanGP is running.");
    choose(T.id, true);
  }
  function addBehind() {
    const cur = chosen(); if (!cur || !cur.mask || cur.mask.type !== "ai") { say("Choose a part you clicked first, then add Behind this."); return; }
    const T = newThing("depth", "behind-" + Date.now().toString(36));
    T.name = "Behind " + (cur.name || "it"); T.mask = { type: "depth", ref: "m-depth" }; T.behind = cur.id; T.feather = 0;
    T.range = Object.assign(newRange(), BEHIND_RANGE);
    // under the part it is behind (applied before it): a layer of its own, even when the part sits inside another one
    edit(store, L => {
      let top = L.things.find(t => t.id === cur.id); while (top && top.parent) top = L.things.find(t => t.id === top.parent);
      const at = Math.max(0, L.things.findIndex(t => t.id === (top ? top.id : cur.id)));
      L.things.splice(at, 0, T);
    }, "Add Behind this");
    say(JOBS.shotHasDepth(store) ? "" : "This shot has no distances yet. They are worked out when WanGP is running.");
    choose(T.id, true);
  }
  /** A new top layer moves down among the other layers of their own by how far it is (far ones under near ones). */
  async function placeByDistance(id) {
    if (!store.mattes || !store.mattes.depth()) return;
    const f = store.frame | 0, L0 = store.look(), me = L0.things.find(t => t.id === id); if (!me || me.parent) return;
    const mine = await store.mattes.farnessOf(L0, id, f); if (mine == null) return;
    const tops = L0.things.filter(t => !t.parent && t.id !== id);
    let before = null;
    for (const t of tops) {   // in the order they are applied: far first
      let d = null;
      if (t.mask && t.mask.type === "ai") d = await store.mattes.farnessOf(L0, t.id, f);
      else if (t.mask && t.mask.type === "depth" && !t.behind && t.range) d = t.range.near;
      if (d != null && d < mine) { before = t.id; break; }   // the first layer nearer than this one: go under it
    }
    if (!before) return;
    edit(store, L => { L.things = moveGroup(L.things, id, before); }, "Put the layer in order of distance");
  }

  // ---- removing, hiding, renaming, order
  function remove(id) {
    const T = things(), i = T.findIndex(t => t.id === id); if (i < 0) return;
    const after = removeGroup(T, id), gone = T.filter(t => !after.some(a => a.id === t.id));
    for (const g of gone) {
      if (clk && clk.id === g.id) stopClick(true);
      JOBS.stop("follow:" + g.id); if (store.mattes) store.mattes.setPending(g.id, null);
      if (ovalFor === g.id) setOval(null);
    }
    edit(store, L => { L.things = removeGroup(L.things, id); }, gone.length > 1 ? "Delete layers" : "Delete a layer");
    if (gone.length > 1) say(`Deleted ${nameOf(T[i], i)} and ${gone.length - 1} layer${gone.length > 2 ? "s" : ""} that went with it. Ctrl+Z brings them back.`);
    else say("");
  }
  function toggle(id) {
    const t = things().find(x => x.id === id); if (!t) return;
    edit(store, L => { const x = L.things.find(z => z.id === id); if (x) x.on = !x.on; }, t.on ? "Hide a layer" : "Show a layer");
  }
  function rename(id, name) {
    const v = String(name || "").trim().slice(0, 60); if (!v) return;
    edit(store, L => { const x = L.things.find(z => z.id === id); if (x) x.name = v; }, "Rename a layer");
  }
  /** Move a layer one place up (+1, nearer) or down (-1) among the layers of its level. */
  function nudge(id, dir) {
    const T = things(), t = T.find(x => x.id === id); if (!t) return;
    const ids = siblings(T, t.parent || null), i = ids.indexOf(id), j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    edit(store, L => { L.things = reorderSiblings(L.things, t.parent || null, ids); }, "Change the order of the layers");
  }
  function startRename(li, id) {
    const t = things().find(x => x.id === id); if (!t) return;
    renaming = id;
    const inp = h("input.lc-edit", { type: "text", value: t.name || "", "aria-label": "Name of the layer", maxlength: 60, spellcheck: "false" });
    const nm = li.querySelector(".lc-name"); nm.hidden = true; nm.after(inp); inp.focus(); inp.select();
    let done = false;
    const end = ok => { if (done) return; done = true; renaming = null; if (ok) rename(id, inp.value); render(true); };
    inp.addEventListener("keydown", e => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); end(true); } else if (e.key === "Escape") { e.preventDefault(); end(false); } });
    inp.addEventListener("blur", () => end(true));
  }

  // ---- the list
  /** Rows in the order they are shown: [index, depth], near on top, a part's inner parts right under it. */
  function rowsOrder(T) {
    const out = [], kids = p => T.map((t, i) => [t, i]).filter(([t]) => (t.parent || null) === p).reverse();
    const walk = (p, d) => { for (const [t, i] of kids(p)) { out.push([i, d]); walk(t.id, d + 1); } };
    walk(null, 0);
    return out;
  }
  function subOf(t, L) {
    if (JOBS.jobOf("follow:" + t.id)) return "following it";
    if (clk && clk.id === t.id) return "clicking";
    const st = store.mattes ? store.mattes.partState(t) : "none";
    if (t.mask && t.mask.type === "ai") { if (st === "missing") return t.mask.ref ? "mask not here" : "not followed yet"; if (st === "other-clip") return "made on another clip"; if (st === "failed") return "mask not loaded"; }
    if (t.mask && t.mask.type === "depth" && !JOBS.shotHasDepth(store)) return JOBS.jobOf("depth") ? "distances coming" : "no distances yet";
    if (t.behind) { const b = L.things.find(x => x.id === t.behind); return "behind " + (b ? b.name || "a part" : "a part"); }
    const own = t.look ? ((store.looks ? store.looks() : []).find(x => x.id === t.look) || {}).name : "";
    return (KIND_WORD[t.kind] || "") + (own ? ", own look" : "");
  }
  function row(t, i, d, L) {
    const name = nameOf(t, i), on = partOn(L.things, i), cur = t.id === store.layer;
    const eye = h("button.pn-eye", { type: "button", "aria-pressed": String(!!t.on), "aria-label": (t.on ? "Hide " : "Show ") + name, title: t.on ? "Hide it" : "Show it",
      "data-help": "Shows or hides this layer to compare. Nothing is lost.", "data-help-label": "Show or hide", on: { click: e => { e.stopPropagation(); toggle(t.id); } } }, h("i"));
    const nm = h("button.lc-name", { type: "button", title: name, "aria-current": cur ? "true" : null,
      "data-help": "Click to change it on the right. Drag it up or down to change the order. Double-click to rename it.", "data-help-label": name },
      h("span.lc-n", { text: name }), h("span.lc-s", { text: subOf(t, L) }));
    const x = h("button.lc-x", { type: "button", "aria-label": "Delete " + name, title: "Delete " + name,
      "data-help": "Deletes this layer, with the layers inside it. Ctrl+Z brings it back.", "data-help-label": "Delete", on: { click: e => { e.stopPropagation(); remove(t.id); } } }, h("i"));
    const li = h("li.lc-row" + (cur ? ".cur" : "") + (on ? "" : ".hid") + (d ? ".kid" : ""), { "data-id": t.id, "data-parent": t.parent || "" }, eye, nm, x);
    li.style.setProperty("--d", String(d));   // (a custom property cannot be set through Object.assign(el.style))
    nm.addEventListener("click", () => { if (drag && drag.moved) return; choose(t.id); });
    nm.addEventListener("dblclick", e => { e.preventDefault(); startRename(li, t.id); });
    nm.addEventListener("keydown", e => {
      if (e.key === "F2") { e.preventDefault(); startRename(li, t.id); }
      else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); nudge(t.id, e.key === "ArrowUp" ? 1 : -1); requestAnimationFrame(() => { const b = list.querySelector(`.lc-row[data-id="${CSS.escape(t.id)}"] .lc-name`); if (b) b.focus(); }); }
      else if (e.key === "Delete") { e.preventDefault(); remove(t.id); }
    });
    nm.addEventListener("pointerdown", e => dragStart(e, li, t));
    return li;
  }
  function baseRow(L) {
    const item = store.current ? store.current() : null, before = store.view && store.view.mode === "before", cur = !store.layer;
    const fx = (L.fx || []).filter(k => k !== "fog" || (L.air.fog > 0 || L.air.haze > 0)).length;
    const eye = h("button.pn-eye", { type: "button", "aria-pressed": String(!before), "aria-label": before ? "Show the look of the whole shot" : "Hide the look of the whole shot (Before)",
      title: before ? "Show it" : "Hide it (B)", "data-help": "Hides the whole look to compare with the untouched picture, the same as Before (B).", "data-help-label": "Show or hide",
      on: { click: () => { if (store.setShow && store.view.show !== "picture") store.setShow("picture"); if (!store.setView) return; if (before) store.setView({ mode: prevMode || "wipe" }); else { prevMode = store.view.mode; store.setView({ mode: "before" }); } } } }, h("i"));
    const nm = h("button.lc-name", { type: "button", "aria-current": cur ? "true" : null, "data-help": "Your video as it was shot. Click it to grade the whole picture on the right.", "data-help-label": "Original video",
      on: { click: () => choose(null) } }, h("span.lc-n", { text: "Original video" }));
    return h("li.lc-row.base" + (cur ? ".cur" : ""), h("span.lc-x.none", { "aria-hidden": "true" }), nm, h("span.lc-x.none", { "aria-hidden": "true" }));
  }
  // ---- AI layers (ailayers.js): under "Whole shot", over your clip. Click one to open its strength and where it shows.
  let aiOpen = null;
  const shotNo = a => { const S = (store.project && store.project.shots) || []; const i = S.findIndex(x => a.start < x.end && x.start < a.end); return i < 0 ? 1 : i + 1; };
  const onShot = a => { const f = store.frame | 0; return f >= a.start && f < a.end; };
  // owner, 11 Dec: the name is their own words; the line under it says what it is and when it was made
  function aiMade(a) {
    const t = parseInt(String(a.id || "").replace(/^ai-/, ""), 36);
    const d = Number.isFinite(t) && t > 1.5e12 ? new Date(t) : null;
    return d ? "made " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "AI edit";
  }
  const aiTitle = a => { const w = String(a.words || "").trim().replace(/\s+/g, " "); const n = w || String(a.name || "").replace(/^AI:\s*/, "");
    return "AI edit" + (n ? ": " + n : ""); };
  function aiRows(L) {
    const A = store.ai ? store.ai.list() : [];
    return A.slice().reverse().flatMap(a => {
      const st = store.ai.state(a.id), here = onShot(a), open = aiOpen === a.id;
      const sub = st === "loading" ? "loading the AI's video" : st !== "ok" ? st : !here ? `on shot ${shotNo(a)}` : a.mask ? (a.invert ? "everywhere but a part" : "only in a part") + (a.amount < 100 ? `, ${Math.round(a.amount)}%` : "") : a.amount < 100 ? `${Math.round(a.amount)}%` : aiMade(a);
      const eye = h("button.pn-eye", { type: "button", "aria-pressed": String(!!a.on), "aria-label": (a.on ? "Hide " : "Show ") + a.name, title: a.on ? "Hide it: your original shows" : "Show it",
        "data-help": "Shows or hides the AI's version. Hidden, your original clip shows. Nothing is lost.", "data-help-label": "Show or hide",
        on: { click: e => { e.stopPropagation(); store.ai.update(a.id, { on: !a.on }); } } }, h("i"));
      const nm = h("button.lc-name", { type: "button", title: a.words || a.name, "aria-expanded": String(open),
        "data-help": "The AI's version of a shot, over your clip. Click to set how strong it is and where it shows.", "data-help-label": a.name,
        on: { click: () => { aiOpen = open ? null : a.id; render(true); } } }, h("span.lc-n", { text: aiTitle(a) }), h("span.lc-s", { text: sub }));
      const x = h("button.lc-x", { type: "button", "aria-label": "Remove " + a.name, title: "Remove it (the video stays in WanGP's outputs)",
        "data-help": "Removes this AI layer. Your clip is untouched; the AI's video stays in WanGP's outputs.", "data-help-label": "Remove",
        on: { click: e => { e.stopPropagation(); if (aiOpen === a.id) aiOpen = null; store.ai.remove(a.id); } } }, h("i"));
      const row = h("li.lc-row.ai" + (a.on ? "" : ".hid") + (open ? ".cur" : ""), { "data-ai": a.id }, eye, nm, x);
      if (!open) return [row];
      // settings: strength, and where it shows
      const amt = h("input", { type: "range", min: "0", max: "100", step: "1", value: String(Math.round(a.amount)), "aria-label": "Strength of " + a.name });
      const amtV = h("b", { text: Math.round(a.amount) + "%" });
      amt.addEventListener("input", () => { amtV.textContent = amt.value + "%"; store.ai.update(a.id, { amount: +amt.value }, { live: true }); });
      amt.addEventListener("change", () => store.ai.update(a.id, { amount: +amt.value }));
      const parts = (L.things || []).map((t, i) => [t.id, nameOf(t, i)]);
      const where = h("select.pn-select", { "aria-label": "Where " + a.name + " shows" },
        h("option", { value: "", text: "The whole frame" }),
        ...parts.flatMap(([id, n]) => [h("option", { value: "in:" + id, text: "Only in " + n }), h("option", { value: "out:" + id, text: "Everywhere but " + n })]));
      where.value = a.mask ? (a.invert ? "out:" : "in:") + a.mask : "";
      where.addEventListener("change", () => { const v = where.value; store.ai.update(a.id, v ? { mask: v.slice(v.indexOf(":") + 1), invert: v.startsWith("out:") } : { mask: null, invert: false }); });
      const go = !here ? h("button.pn-link", { type: "button", text: `Go to shot ${shotNo(a)}`, on: { click: () => store.setFrame && store.setFrame(a.start, { from: "ai" }) } }) : null;
      const box = h("li.lc-aiset", { "data-ai-set": a.id },
        h("label.lc-ai-l", h("span", { text: "Strength" }), amtV), amt,
        h("label.lc-ai-l", h("span", { text: "Where it shows" })), where,
        h("p.lc-ai-note", { text: parts.length ? "Add a part (+ Add, click a person or thing) to keep the AI's change only there." : "To keep the AI's change only on a person or thing, add it as a part first: + Add, click a person or thing." }),
        a.words ? h("p.lc-ai-note", { text: "Asked: " + a.words }) : null, go);
      return [row, box];
    });
  }

  let prevMode = "";
  function render(force) {
    const L = currentLook(store), T = L.things, has = !!store.clip;
    const s = [has, store.layer || "", T.map(t => [t.id, t.name, t.on, t.parent || "", t.behind || "", t.kind, t.look || "", t.mask ? t.mask.ref : "", store.mattes ? store.mattes.partState(t) : "", !!JOBS.jobOf("follow:" + t.id)].join(":")).join("|"),
      JOBS.shotHasDepth(store), !!JOBS.jobOf("depth"), clk ? clk.id : "", store.view && store.view.mode, (store.current && store.current() || {}).name, (L.fx || []).join(), L.air.fog > 0 || L.air.haze > 0,
      (store.looks ? store.looks() : []).map(x => x.id + x.name).join(),
      store.ai ? JSON.stringify(store.ai.list().map(a => [a.id, a.name, a.on, a.amount, a.mask, a.invert, store.ai.state(a.id), (store.frame | 0) >= a.start && (store.frame | 0) < a.end])) : "", aiOpen || ""].join("#");
    addBtn.disabled = !has;
    empty.hidden = has; list.hidden = !has;
    if (renaming || drag) return;
    if (!force && s === sig) return;
    sig = s;
    const focusId = document.activeElement && list.contains(document.activeElement) ? (document.activeElement.closest(".lc-row") || {}).dataset : null;
    const A = store.ai ? store.ai.list() : [];
    fill(list, ...(A.length ? aiRows(L) : []), ...rowsOrder(T).map(([i, d]) => row(T[i], i, d, L)), baseRow(L));   // the AI layer covers the picture: it sits on top (owner, 11 Dec)
    if (focusId && focusId.id) { const b = list.querySelector(`.lc-row[data-id="${CSS.escape(focusId.id)}"] .lc-name`); if (b) b.focus(); }
    if (ovalFor && !T.some(t => t.id === ovalFor && t.shape)) setOval(null);
  }

  // ---- drag a row up or down among the rows of its level (a part keeps what is inside it)
  function dragStart(e, li, t) {
    if (e.button !== 0) return;
    const y0 = e.clientY, pid = e.pointerId, src = e.currentTarget;
    drag = { id: t.id, parent: t.parent || "", moved: false, li, line: null, at: -1 };
    const blocks = () => {   // the rows of this level, each with the rows inside it, top to bottom
      const rows = [...list.querySelectorAll(".lc-row:not(.base):not(.ai):not(.clip)")], out = [];
      for (let k = 0; k < rows.length; k++) {
        const r = rows[k]; if ((r.dataset.parent || "") !== drag.parent) continue;
        const d = +getComputedStyle(r).getPropertyValue("--d") || 0; let e2 = k + 1;
        while (e2 < rows.length && (+getComputedStyle(rows[e2]).getPropertyValue("--d") || 0) > d) e2++;
        const a = r.getBoundingClientRect(), b = rows[e2 - 1].getBoundingClientRect();
        out.push({ id: r.dataset.id, top: a.top, bottom: b.bottom });
      }
      return out;
    };
    const move = ev => {
      if (ev.pointerId !== pid) return;
      if (!drag.moved && Math.abs(ev.clientY - y0) < 6) return;
      if (!drag.moved) { drag.moved = true; li.classList.add("dragging"); document.body.classList.add("lc-dragging"); drag.line = h("i.lc-drop"); list.append(drag.line); try { src.setPointerCapture(pid); } catch (x) { /* */ } }
      const B = blocks().filter(b => b.id !== drag.id), lb = list.getBoundingClientRect();
      let at = B.length; for (let k = 0; k < B.length; k++) if (ev.clientY < (B[k].top + B[k].bottom) / 2) { at = k; break; }
      drag.at = at; drag.order = B.map(b => b.id);
      const y = !B.length ? li.getBoundingClientRect().top : at < B.length ? B[at].top : B[B.length - 1].bottom;
      drag.line.style.top = (y - lb.top + list.scrollTop - 1) + "px";
      const d = +getComputedStyle(li).getPropertyValue("--d") || 0; drag.line.style.left = (8 + d * 16) + "px";
    };
    const up = ev => {
      if (ev.pointerId !== pid) return;
      document.removeEventListener("pointermove", move, true); document.removeEventListener("pointerup", up, true); document.removeEventListener("pointercancel", up, true);
      const D = drag; li.classList.remove("dragging"); document.body.classList.remove("lc-dragging"); if (D.line) D.line.remove();
      setTimeout(() => { drag = null; render(true); }, 0);   // the click after a drag is not a choice
      if (!D.moved || D.at < 0) return;
      const shown = D.order.slice(); shown.splice(D.at, 0, D.id);   // top to bottom
      const applied = shown.reverse(), now = siblings(things(), D.parent || null);
      if (applied.join() === now.join()) return;
      edit(store, L => { L.things = reorderSiblings(L.things, D.parent || null, applied); }, "Change the order of the layers");
    };
    document.addEventListener("pointermove", move, true); document.addEventListener("pointerup", up, true); document.addEventListener("pointercancel", up, true);
  }

  // ---- picking a colour on the picture
  function startPick(forId) {
    stopPick(); setOval(null);
    const P = pictureLayer(store);
    if (!P || !store.clip && !(store.engine && store.engine.info && store.engine.info.width)) { say("Open a clip or a picture first, then pick a colour on it."); return; }
    const ov = h("div.pn-ovl", h("div.pn-ovl-say", { text: "Click the colour you want to change. Esc stops." }));
    P.layer.append(ov);
    pick = { ov, forId, cancel: null };
    const finish = async (u, v, rgb) => {
      const key = keyAt(u, v, rgb);
      stopPick();
      if (!key) { say("The picture could not be read there. Try again once the picture has drawn."); return; }
      if (!forId) {
        if (things().length >= MAX_THINGS) { say(FULL); return; }
        const T = newThing("key", "key-" + Date.now().toString(36)); T.key = key.key; T.name = key.name;
        const inside = partChosen() || await containerAt(u, v, null);   // the chosen person or thing first, else the part clicked in
        if (inside) T.parent = inside.id;
        edit(store, L => { L.things.push(T); if (T.parent) L.things = moveGroup(L.things, T.id, null); }, "Pick a colour");
        say(inside ? `It sits inside ${inside.name || "a part"}: only that colour inside it changes.` : "");
        choose(T.id, true);
      } else {
        edit(store, L => { const t = L.things.find(x => x.id === forId); if (t) { t.key = Object.assign({}, t.key || {}, key.key); if (t.kind === "key") t.name = key.name; } }, "Pick the colour again");
        say("");
      }
    };
    if (store.overlay && typeof store.pick === "function") { pick.cancel = store.pick(p => { if (p) finish(p.x, p.y, p.rgb); }); return; }
    const lens = h("div.pn-lens", { hidden: true }), catcher = h("div.pn-catch");
    ov.prepend(catcher, lens);
    catcher.addEventListener("pointermove", e => { const b = ov.getBoundingClientRect(); lens.hidden = false; lens.style.left = (e.clientX - b.left) + "px"; lens.style.top = (e.clientY - b.top) + "px"; });
    catcher.addEventListener("pointerleave", () => { lens.hidden = true; });
    catcher.addEventListener("pointerdown", e => { e.preventDefault(); e.stopPropagation(); });
    catcher.addEventListener("click", e => {
      e.preventDefault(); e.stopPropagation();
      const b = ov.getBoundingClientRect(), r = P.rect();
      const u = (e.clientX - b.left - r.x) / r.w, v = (e.clientY - b.top - r.y) / r.h;
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) finish(u, v, null);
    });
  }
  function stopPick() { if (pick) { if (pick.cancel) try { pick.cancel(); } catch (e) { /* */ } pick.ov.remove(); pick = null; } }
  /** The colour at (u, v) of the untouched picture -> a colour key around it. rgb given by the page, else read from engine.sample. */
  function keyAt(u, v, rgb) {
    let r = 0, g = 0, b = 0, n = 0;
    if (Array.isArray(rgb) && rgb.length >= 3) { [r, g, b] = rgb; n = 1; }
    else {
      let s = null; try { s = store.engine && store.engine.sample(360); } catch (e) { s = null; }
      const px = s && (s.before || s.after); if (!px || !s.width) return null;
      const W = s.width, H = s.height, cx = Math.round(u * (W - 1)), cy = Math.round(v * (H - 1));
      for (let y = cy - 2; y <= cy + 2; y++) for (let x = cx - 2; x <= cx + 2; x++) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue; const o = (y * W + x) * 4; r += px[o]; g += px[o + 1]; b += px[o + 2]; n++;
      }
    }
    if (!n) return null;
    const c = rgbToOklch(r / n, g / n, b / n), sN = clamp(c.C / 0.3, 0, 1);
    const key = { h: Math.round(c.h) % 360, hw: sN < 0.08 ? 60 : 22, s0: +clamp(sN * 0.45, 0, 1).toFixed(2), s1: 1, l0: +clamp(c.L - 0.32, 0, 1).toFixed(2), l1: +clamp(c.L + 0.32, 0, 1).toFixed(2), soft: 0.3 };
    return { key, name: colourName(c), rgb: [r / n, g / n, b / n] };
  }
  function colourName(c) {
    if (c.C < 0.03) return c.L > 0.7 ? "Whites" : c.L < 0.3 ? "Darks" : "Greys";
    const names = [[20, "Pinks and reds"], [45, "Reds"], [75, "Oranges"], [110, "Yellows"], [160, "Greens"], [210, "Teals"], [265, "Blues"], [310, "Purples"], [350, "Pinks"], [361, "Pinks and reds"]];
    return (names.find(([h2]) => c.h < h2) || [0, "Colour"])[1];
  }
  /** The innermost clicked part that takes the point (u, v) on this frame (more than half), other than `not`. */
  async function containerAt(u, v, not) {
    if (!store.mattes || typeof store.mattes.valueAt !== "function") return null;
    const L = store.look(), f = store.frame | 0; let best = null, bestD = -1;
    for (let i = 0; i < L.things.length; i++) {
      const t = L.things[i]; if (t.id === not || !t.mask || t.mask.type !== "ai" || !partOn(L.things, i)) continue;
      let m = null; try { m = await store.mattes.valueAt(L, t.id, f, u, v); } catch (e) { m = null; }
      if (m != null && m >= 0.5) { const d = depthIn(L.things, i); if (d >= bestD) { best = t; bestD = d; } }
    }
    return best;
  }

  // ---- the oval on the picture
  function setOval(id) {
    if (oval) { oval.stop(); oval = null; }
    ovalFor = id || null;
    store.emit && store.emit("oval", { id: ovalFor });
    if (!ovalFor) return;
    const P = pictureLayer(store);
    if (!P) { say("Open a clip or a picture first, then place the oval on it."); ovalFor = null; return; }
    oval = ovalEditor(P, ovalFor);
  }
  function ovalEditor(P, id) {
    const NS = "http://www.w3.org/2000/svg", mk = (t, a) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); return e; };
    const svg = mk("svg", {}), shadow = mk("ellipse", { class: "pn-oval-shadow" }), ring = mk("ellipse", { class: "pn-oval" }), inner = mk("ellipse", { class: "pn-oval-in" });
    const lnk = mk("line", { class: "pn-hd-line" }), hx = mk("rect", { class: "pn-hd rx", width: 9, height: 9 }), hy = mk("rect", { class: "pn-hd ry", width: 9, height: 9 }), hr = mk("circle", { class: "pn-hd rot", r: 5 });
    svg.append(shadow, inner, ring, lnk, hx, hy, hr);
    const ov = h("div.pn-ovl", svg, h("div.pn-ovl-say", { text: "Drag the oval to move it. Squares change its size, the dot turns it. Esc when done." }));
    P.layer.append(ov);
    let s = null, dr = null, raf = 0, lastKey = "";
    const idx = () => things().findIndex(t => t.id === id);
    const shapeNow = () => { const t = things()[idx()]; return t && t.shape ? Object.assign({}, t.shape) : null; };
    function geo() {
      const r = P.rect(), sh = s;
      const cx = r.x + sh.cx * r.w, cy = r.y + sh.cy * r.h, rx = sh.rx * r.w, ry = sh.ry * r.h, th = sh.rot * Math.PI / 180;
      return { r, cx, cy, rx, ry, th, ux: Math.cos(th), uy: Math.sin(th) };
    }
    function draw() {
      if (!dr) s = shapeNow();
      if (!s) { ov.hidden = true; return; }
      ov.hidden = false;
      const g = geo(), key = [g.r.x, g.r.y, g.r.w, g.r.h, s.cx, s.cy, s.rx, s.ry, s.rot, s.soft].map(v => v.toFixed(2)).join();
      if (key === lastKey) return; lastKey = key;
      const tf = `rotate(${s.rot} ${g.cx} ${g.cy})`;
      for (const e of [shadow, ring]) { e.setAttribute("cx", g.cx); e.setAttribute("cy", g.cy); e.setAttribute("rx", Math.max(1, g.rx)); e.setAttribute("ry", Math.max(1, g.ry)); e.setAttribute("transform", tf); }
      const k = 1 - clamp(s.soft, 0, 1) * 0.6;
      inner.setAttribute("cx", g.cx); inner.setAttribute("cy", g.cy); inner.setAttribute("rx", Math.max(1, g.rx * k)); inner.setAttribute("ry", Math.max(1, g.ry * k)); inner.setAttribute("transform", tf);
      const ax = g.cx + g.rx * g.ux, ay = g.cy + g.rx * g.uy, bx = g.cx + g.ry * g.uy, by = g.cy - g.ry * g.ux;
      const tx = g.cx + (g.ry + 24) * g.uy, ty = g.cy - (g.ry + 24) * g.ux;
      hx.setAttribute("x", ax - 4.5); hx.setAttribute("y", ay - 4.5);
      hy.setAttribute("x", bx - 4.5); hy.setAttribute("y", by - 4.5);
      hr.setAttribute("cx", tx); hr.setAttribute("cy", ty);
      lnk.setAttribute("x1", bx); lnk.setAttribute("y1", by); lnk.setAttribute("x2", tx); lnk.setAttribute("y2", ty);
    }
    const loop = () => { draw(); raf = requestAnimationFrame(loop); };
    loop();
    const path = () => `things.${idx()}.shape`;
    function start(kind, e) {
      e.preventDefault(); e.stopPropagation();
      s = shapeNow(); if (!s) return;
      const b = ov.getBoundingClientRect();
      dr = { kind, b, x0: e.clientX, y0: e.clientY, s0: Object.assign({}, s) };
      e.target.setPointerCapture(e.pointerId);
    }
    function move(e) {
      if (!dr) return;
      const g = geo(), px = e.clientX - dr.b.left, py = e.clientY - dr.b.top, S = dr.s0;
      if (dr.kind === "move") { s.cx = clamp(S.cx + (e.clientX - dr.x0) / g.r.w, 0, 1); s.cy = clamp(S.cy + (e.clientY - dr.y0) / g.r.h, 0, 1); }
      else if (dr.kind === "rx") { const d = Math.abs((px - g.cx) * g.ux + (py - g.cy) * g.uy); s.rx = clamp(d / g.r.w, THING_SHAPE.rx[0], 1); }
      else if (dr.kind === "ry") { const d = Math.abs((px - g.cx) * g.uy - (py - g.cy) * g.ux); s.ry = clamp(d / g.r.h, THING_SHAPE.ry[0], 1); }
      else if (dr.kind === "rot") { let a = Math.atan2(py - g.cy, px - g.cx) * 180 / Math.PI + 90; if (a > 180) a -= 360; s.rot = Math.round(clamp(a, -180, 180)); }
      for (const k of ["cx", "cy", "rx", "ry"]) s[k] = +s[k].toFixed(3);
      setLive(store, path(), Object.assign({}, s));
    }
    function end() { if (!dr) return; dr = null; commit(store, path(), Object.assign({}, s), "Move the oval"); }
    for (const [node, kind] of [[ring, "move"], [hx, "rx"], [hy, "ry"], [hr, "rot"]]) {
      node.addEventListener("pointerdown", e => start(kind, e));
      node.addEventListener("pointermove", move);
      node.addEventListener("pointerup", end);
      node.addEventListener("pointercancel", end);
    }
    return { stop() { cancelAnimationFrame(raf); ov.remove(); } };
  }

  // ---- click mode: click a person or thing, the AI finds it on this frame; Done follows it through the shot
  let clk = null;
  const CLICK_SAY = "Click to add. Alt-click or right-click to take away. Enter when done, Esc stops.";
  const WAIT_SAY = "Waiting for WanGP to finish its render. Your clicks are kept.";
  async function startClick(forId) {
    if (!store.clip || store.clip.kind === "image") { say(store.clip ? "Clicking a person works on video clips." : "Open a clip first, then click a person or a thing on it."); return; }
    const Pl = pictureLayer(store); if (!Pl) { say("Open a clip first, then click a person or a thing on it."); return; }
    stopPick(); setOval(null); if (clk) stopClick(true);
    if (store.playing && store.timeline && store.timeline.pause) try { store.timeline.pause(); } catch (e) { /* */ }
    let id = forId, isNew = false;
    if (!id) {
      if (things().length >= MAX_THINGS) { say(FULL); return; }
      const T = newThing("mask", "mask-" + Date.now().toString(36)); T.mask = { type: "ai", ref: "" };
      T.feather = AI_FEATHER; if (AI_EDGE) T.edge = AI_EDGE;   // a clean edge: no halo round hair (chosen on the owner's clip)
      edit(store, L => { L.things.push(T); }, "Click a person or thing");
      id = T.id; isNew = true;
    }
    say("");
    const catcher = h("div.pn-catch"), dots = h("div.pn-clk-dots");
    const sayEl = h("span.pn-clk-t", { text: CLICK_SAY });
    const addT = h("button.pn-clk-b", { type: "button", text: "Add", "aria-pressed": "true", on: { click: () => setMode(true) } });
    const subT = h("button.pn-clk-b", { type: "button", text: "Take away", "aria-pressed": "false", on: { click: () => setMode(false) } });
    const doneB = h("button.pn-clk-b.go", { type: "button", text: "Done", on: { click: () => doneClick() } });
    const stopB = h("button.pn-clk-b", { type: "button", text: "Stop", on: { click: () => stopClick(true) } });
    const bar = h("div.pn-clk-bar", sayEl, h("div.pn-clk-row", addT, subT, doneB, stopB));
    const ov = h("div.pn-ovl.pn-clk", catcher, dots, bar);
    Pl.layer.append(ov);
    clk = { id, isNew, session: null, frame: store.frame | 0, clicks: [], add: true, busy: false, again: false, finish: false, ctl: null, ov, dots, sayEl, Pl, raf: 0,
      mode: store.view && store.view.mode, show: store.view && store.view.show, nested: false };
    // the whole picture, graded, while clicking (no wipe line in the way); the view comes back after
    if (store.setView && clk.mode && clk.mode !== "after") store.setView({ mode: "after" });
    function setMode(v) { clk.add = v; addT.setAttribute("aria-pressed", String(v)); subT.setAttribute("aria-pressed", String(!v)); }
    const hit = async (e, add) => {
      e.preventDefault(); e.stopPropagation();
      const b = ov.getBoundingClientRect(), r = Pl.rect(), u = (e.clientX - b.left - r.x) / r.w, v = (e.clientY - b.top - r.y) / r.h;
      if (u < 0 || u > 1 || v < 0 || v > 1) return;
      const c = clk; c.clicks.push({ x: +u.toFixed(4), y: +v.toFixed(4), add }); placeDots(); sendClicks();
      if (c.isNew && !c.nested && add && c.clicks.length === 1) {   // the first click inside another part: this part sits inside it
        c.nested = true;
        const inside = await containerAt(u, v, c.id);
        if (inside && clk === c) {
          edit(store, L => { const t = L.things.find(x => x.id === c.id); if (!t) return; t.parent = inside.id; L.things = moveGroup(L.things, c.id, null); }, "Put it inside " + (inside.name || "a part"));
          say(`It sits inside ${inside.name || "a part"}.`);
        }
      }
    };
    catcher.addEventListener("pointerdown", e => { e.preventDefault(); e.stopPropagation(); });
    catcher.addEventListener("click", e => hit(e, clk.add && !e.altKey));
    catcher.addEventListener("contextmenu", e => hit(e, false));
    const follow = () => { if (!clk) return; placeDots(); clk.raf = requestAnimationFrame(follow); };
    follow();
    choose(id, true);
    if (store.setShow) store.setShow("selection");   // what it takes so far, the rest dimmed
    render(true);
  }
  function placeDots() {
    if (!clk) return;
    const r = clk.Pl.rect(), key = [r.x, r.y, r.w, r.h, clk.clicks.length].map(v => Math.round(v)).join();
    if (clk.dkey === key) return; clk.dkey = key;
    fill(clk.dots, clk.clicks.map(c => h("i.pn-clk-dot" + (c.add ? "" : ".sub"), { style: { left: (r.x + c.x * r.w) + "px", top: (r.y + c.y * r.h) + "px" } })));
  }
  async function sendClicks() {
    const c = clk; if (!c || !c.clicks.length) return;
    if (c.busy) { c.again = true; return; }
    const ai = await mod("ai"); if (!ai || clk !== c) return;
    c.busy = true; c.ctl = new AbortController();
    const n = c.clicks.length;
    const r = await ai.maskClick({ clip: store.clip, session: c.session, frame: c.frame, frames: store.project.clip.frames, clicks: c.clicks },
      { signal: c.ctl.signal, onProgress: p => { if (clk === c) c.sayEl.textContent = /^First time/.test(p.message) ? p.message : WAIT_SAY; } });
    if (clk !== c) return;
    c.busy = false; c.sayEl.textContent = CLICK_SAY;
    if (r.ok && r.mask) {
      c.session = r.session || c.session;
      try {
        const f = await pngFrame(await ai.fetchFile(r.mask), r.box);
        if (clk === c && store.mattes) { store.mattes.setPending(c.id, f); if (store.requestRender) store.requestRender(); }
      } catch (e) { console.warn("[things] mask picture", e); say("The selection came back but could not be read. Click again."); }
    } else if (!r.ok && !r.cancelled) { say(r.error || "The AI could not find it there. Click again."); }
    if (c.again && c.clicks.length !== n) { c.again = false; sendClicks(); return; }
    c.again = false;
    if (c.finish) doneClick();
  }
  async function doneClick() {
    const c = clk; if (!c) return;
    if (!c.clicks.length) { stopClick(true); return; }
    if (c.busy || !c.session) { c.finish = true; if (!c.busy) sendClicks(); c.sayEl.textContent = c.busy ? WAIT_SAY : CLICK_SAY; return; }
    endOverlay();
    const clicks = c.clicks.map(k => Object.assign({ frame: c.frame }, k));
    render(true);
    const mk = await JOBS.follow(store, { partId: c.id, session: c.session, frame: c.frame, clicks });
    const ai = await mod("ai"); if (ai) ai.maskClose(c.session);
    if (mk) edit(store, L => { const t = L.things.find(x => x.id === c.id); if (t) t.mask = { type: "ai", ref: mk }; }, "Follow a part through the shot");
    if (store.mattes) store.mattes.setPending(c.id, null);
    if (store.requestRender) store.requestRender();
    if (mk && c.isNew) await placeByDistance(c.id).catch(e => console.warn("[things] order", e));
    render(true);
  }
  function endOverlay() {
    if (!clk) return;
    cancelAnimationFrame(clk.raf); clk.ov.remove();
    if (store.setView && clk.mode && clk.mode !== "after" && store.view && store.view.mode === "after") store.setView({ mode: clk.mode });
    if (store.setShow && clk.show !== "selection" && store.view.show === "selection") store.setShow(clk.show || "picture");
    if (clk.ctl) clk.ctl.abort();
    clk = null;
  }
  /** Esc / Stop: leaves click mode. A new part that was never followed goes away again. */
  function stopClick(cancel) {
    const c = clk; if (!c) return;
    endOverlay();
    if (store.mattes) store.mattes.setPending(c.id, null);
    mod("ai").then(ai => { if (ai && c.session) ai.maskClose(c.session); });
    if (cancel && c.isNew) {
      const t = things().find(x => x.id === c.id);
      if (t && !(t.mask && t.mask.ref)) { edit(store, L => { L.things = L.things.filter(x => x.id !== c.id); }, "Stop clicking"); if (store.layer === c.id) choose(null); }
    }
    if (store.requestRender) store.requestRender();
    render(true);
  }
  /** The PNG of a click (white = selected) -> a matte frame for the engine. */
  async function pngFrame(blob, box) {
    const bm = await createImageBitmap(blob), cv = document.createElement("canvas");
    cv.width = bm.width; cv.height = bm.height;
    const g = cv.getContext("2d", { willReadFrequently: true }); g.drawImage(bm, 0, 0);
    const px = g.getImageData(0, 0, bm.width, bm.height).data, data = new Uint8Array(bm.width * bm.height);
    for (let k = 0; k < data.length; k++) data[k] = px[k * 4];
    return { width: bm.width, height: bm.height, format: "u8", data, box: Array.isArray(box) ? box : null };
  }

  // ---- shared with the right side (layer.js)
  store.layerTools = {
    startClick, stopClick, startPick, setOval, remove, rename,
    get ovalFor() { return ovalFor; }, get clicking() { return clk ? clk.id : null; }, get aiState() { return aiState; },
    refreshAi, say, takeOut(id) {
      const t = things().find(x => x.id === id); if (!t || !t.parent) return;
      const p = things().find(x => x.id === t.parent);
      edit(store, L => {
        const i = L.things.findIndex(z => z.id === id); if (i < 0) return;
        const [a, b] = groupOf(L.things, i), grp = L.things.slice(a, b), par = grp[0].parent; delete grp[0].parent;
        // a layer of its own again (with what is inside it), just above the layer it was inside
        let top = L.things.find(z => z.id === par); while (top && top.parent) top = L.things.find(z => z.id === top.parent);
        const rest = L.things.slice(0, a).concat(L.things.slice(b));
        let at = rest.findIndex(z => z.id === (top ? top.id : par));
        if (at < 0) at = rest.length - 1; else at = groupOf(rest, at)[1] - 1;   // after that whole group
        rest.splice(at + 1, 0, ...grp); L.things = rest;
      }, "Take it out of " + ((p && p.name) || "the part"));
    },
  };

  (async () => { await explainReady(); render(true); refreshAi(false); })();
  if (store.on) {
    offs.push(store.on("look", d => { if (d && (d.undo || d.redo || d.replaced)) say(""); render(false); }));   // a note about what just happened is old news after Undo
    offs.push(store.on("project", d => { if (!(d && d.mattes)) setOval(null); render(true); }));
    offs.push(store.on("source", () => { stopPick(); stopClick(true); setOval(null); menuOpen(false); render(true); }));
    offs.push(store.on("shot", () => render(false)));
    offs.push(store.on("ai", () => render(true)));
    offs.push(store.on("mattes", () => render(false)));
    offs.push(store.on("view", () => render(false)));
    offs.push(store.on("layer", () => { if (ovalFor && ovalFor !== store.layer) setOval(null); render(false); }));
    offs.push(store.on("hub", () => refreshAi(true)));
    offs.push(store.on("maskjob", d => { if (d && !d.job) say(""); render(false); }));
  }
  function onKey(e) {
    if (clk) {
      if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stopClick(true); }
      else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); doneClick(); }
      return;
    }
    if (e.key === "Escape") { if (pick) stopPick(); else if (ovalFor) setOval(null); else if (menuShown()) menuOpen(false); }
  }
  document.addEventListener("keydown", onKey, true);   // first, so Enter and Esc in click mode do not reach the page
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); stopPick(); stopClick(true); setOval(null); document.removeEventListener("keydown", onKey, true); } };
}
