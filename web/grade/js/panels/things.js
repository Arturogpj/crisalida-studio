// panels/things.js: "Change only one part of the picture". Add skin, sky, greens, a colour picked on the picture, or an oval
// area; each thing has its own six changes, a switch, "Show what is selected" (the engine's matte view), and a folded
// "Fine tune the selection" (colour range, edge, everything else, the oval). Picking and the oval happen on the picture,
// in an overlay over the engine's canvas (store.overlay, or our own layer when the page has none).
import { h, fill, currentLook, explainReady, setLive, commit, edit, pictureLayer, rgbToOklch, oklchToRgb, rgbCss, clamp, visible, ctl, helpBar } from "./ui.js";
import { bindSlider } from "./slider.js";
import { newThing, newShape, THING_ADJ, THING_KEY, THING_SHAPE, MAX_THINGS, THING_PRESETS } from "../look.js";

const ADDS = [["skin", "Skin"], ["sky", "Sky"], ["greens", "Greens"], ["key", "Pick a colour"], ["area", "An area"]];
const KEYED = ["skin", "sky", "greens", "key"];

export function mount(el, store) {
  el.classList.add("pn", "pn-things");
  const offs = [];
  let sig = null, bindings = [], matte = -1, ovalFor = -1, pick = null, oval = null;
  let cur;   // the id of the part being edited: its card is open, every other card is folded to its name

  const ADD_HELP = { skin: "Finds the skin in the picture, so you can change faces and hands only.", sky: "Finds the sky, so you can change it without touching the rest.", greens: "Finds grass, leaves and trees.", key: "Click a colour on the picture: every part with that colour is selected.", area: "An oval you place and size on the picture. Only what is inside changes." };
  const addBtns = ADDS.map(([k, t]) => h("button.pn-add", { type: "button", text: t, "data-k": k, "data-help": ADD_HELP[k] || "", "data-help-label": "Add: " + t, on: { click: () => add(k) } }));
  const ai = h("button.pn-add.ai", { type: "button", disabled: true, text: "A part found by the AI", title: "Needs a model that is not on this PC yet" });
  const listHost = h("div");
  const note = h("p.pn-quiet", { hidden: true });
  fill(el, 
    helpBar(el, { lines: 2 }),
    h("p.pn-intro", { text: "Change only one part of the picture: the skin, the sky, the greens, one colour, or an area you draw." }),
    h("div.pn-adds", addBtns, ai),
    h("p.pn-note", { style: { margin: "-2px 0 4px" }, text: "Finding a part with the AI needs a model that is not on this PC yet." }),
    h("p.pn-note", { text: "To light only a face: add Skin, then in Fine tune the selection, keep it inside an oval around the face." }),
    note, listHost);

  function say(t) { note.textContent = t || ""; note.hidden = !t; }
  function things() { return currentLook(store).things; }

  // ---- adding ----
  function add(kind) {
    if (things().length >= MAX_THINGS) { say(`Up to ${MAX_THINGS} parts at once. Remove one to add another.`); return; }
    if (kind === "key") { startPick(null); return; }
    const T = newThing(kind, kind + "-" + Date.now().toString(36));
    if (kind === "area") T.name = "Area";
    edit(store, L => { L.things.push(T); }, "Add " + (THING_PRESETS[kind] ? THING_PRESETS[kind].name : kind));
    cur = T.id;
    say("");
    render(true);
    showCur();
    if (kind === "area") setOval(things().length - 1);
  }
  function remove(i) {
    if (matte === i) setMatte(-1);
    if (ovalFor === i) setOval(-1);
    edit(store, L => { L.things.splice(i, 1); }, "Remove a part");
    if (matte > i) matte--; if (ovalFor > i) ovalFor--;
    render(true);
  }

  // ---- the matte view ----
  function setMatte(i) {
    matte = i;
    try {
      if (typeof store.setView === "function" && store.overlay) store.setView({ matte: i });      // the page's viewer: merges and redraws
      else if (store.engine && store.engine.setView) { store.engine.setView({ matte: i }); if (!store.playing && store.engine.render) store.engine.render({ frame: store.frame | 0, still: true }); }
    } catch (e) { console.warn(e); }
    for (const b of el.querySelectorAll("[data-matte]")) b.setAttribute("aria-pressed", String(+b.dataset.matte === matte));
  }

  // ---- picking a colour on the picture ----
  function startPick(forIdx) {
    stopPick(); setOval(-1);
    const P = pictureLayer(store);
    if (!P || !store.clip && !(store.engine && store.engine.info && store.engine.info.width)) { say("Open a clip or a picture first, then pick a colour on it."); return; }
    const ov = h("div.pn-ovl", h("div.pn-ovl-say", { text: "Click the colour you want to change. Esc stops." }));
    P.layer.append(ov);
    pick = { ov, forIdx, cancel: null };
    addBtns[3].setAttribute("aria-pressed", "true");
    const finish = (u, v, rgb) => {
      const key = keyAt(u, v, rgb);
      stopPick();
      if (!key) { say("The picture could not be read there. Try again once the picture has drawn."); return; }
      if (forIdx === null) {
        if (things().length >= MAX_THINGS) return;
        const T = newThing("key", "key-" + Date.now().toString(36)); T.key = key.key; T.name = key.name;
        edit(store, L => { L.things.push(T); }, "Pick a colour");
        cur = T.id;
        render(true);
        showCur();
      } else {
        edit(store, L => { const t = L.things[forIdx]; if (t) { t.key = Object.assign({}, t.key || {}, key.key); if (t.kind === "key") t.name = key.name; } }, "Pick the colour again");
      }
      say("");
    };
    if (store.overlay && typeof store.pick === "function") {      // the page's viewer takes the next click on the picture
      pick.cancel = store.pick(p => { if (p) finish(p.x, p.y, p.rgb); });
      return;
    }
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
  function stopPick() { if (pick) { if (pick.cancel) try { pick.cancel(); } catch (e) { /* */ } pick.ov.remove(); pick = null; } addBtns[3].setAttribute("aria-pressed", "false"); }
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
    return (names.find(([h]) => c.h < h) || [0, "Colour"])[1];
  }

  // ---- the oval on the picture ----
  function setOval(i) {
    if (oval) { oval.stop(); oval = null; }
    ovalFor = i;
    for (const b of el.querySelectorAll("[data-oval]")) b.setAttribute("aria-pressed", String(+b.dataset.oval === ovalFor));
    if (i < 0) return;
    const P = pictureLayer(store);
    if (!P) { say("Open a clip or a picture first, then place the oval on it."); ovalFor = -1; return; }
    oval = ovalEditor(P, i);
  }
  function ovalEditor(P, i) {
    const NS = "http://www.w3.org/2000/svg", mk = (t, a) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); return e; };
    const svg = mk("svg", {}), shadow = mk("ellipse", { class: "pn-oval-shadow" }), ring = mk("ellipse", { class: "pn-oval" }), inner = mk("ellipse", { class: "pn-oval-in" });
    const lnk = mk("line", { class: "pn-hd-line" }), hx = mk("rect", { class: "pn-hd rx", width: 9, height: 9 }), hy = mk("rect", { class: "pn-hd ry", width: 9, height: 9 }), hr = mk("circle", { class: "pn-hd rot", r: 5 });
    svg.append(shadow, inner, ring, lnk, hx, hy, hr);
    const ov = h("div.pn-ovl", svg, h("div.pn-ovl-say", { text: "Drag the oval to move it. Squares change its size, the dot turns it." }));
    P.layer.append(ov);
    let s = null, drag = null, raf = 0, lastKey = "";
    const shapeNow = () => { const t = things()[i]; return t && t.shape ? Object.assign({}, t.shape) : null; };
    function geo() {
      const r = P.rect(), sh = s;
      const cx = r.x + sh.cx * r.w, cy = r.y + sh.cy * r.h, rx = sh.rx * r.w, ry = sh.ry * r.h, th = sh.rot * Math.PI / 180;
      return { r, cx, cy, rx, ry, th, ux: Math.cos(th), uy: Math.sin(th) };
    }
    function draw() {
      if (!drag) s = shapeNow();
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
    const path = () => `things.${i}.shape`;
    function start(kind, e) {
      e.preventDefault(); e.stopPropagation();
      s = shapeNow(); if (!s) return;
      const b = ov.getBoundingClientRect();
      drag = { kind, b, x0: e.clientX, y0: e.clientY, s0: Object.assign({}, s) };
      e.target.setPointerCapture(e.pointerId);
    }
    function move(e) {
      if (!drag) return;
      const g = geo(), px = e.clientX - drag.b.left, py = e.clientY - drag.b.top, S = drag.s0;
      if (drag.kind === "move") { s.cx = clamp(S.cx + (e.clientX - drag.x0) / g.r.w, 0, 1); s.cy = clamp(S.cy + (e.clientY - drag.y0) / g.r.h, 0, 1); }
      else if (drag.kind === "rx") { const d = Math.abs((px - g.cx) * g.ux + (py - g.cy) * g.uy); s.rx = clamp(d / g.r.w, THING_SHAPE.rx[0], 1); }
      else if (drag.kind === "ry") { const d = Math.abs((px - g.cx) * g.uy - (py - g.cy) * g.ux); s.ry = clamp(d / g.r.h, THING_SHAPE.ry[0], 1); }
      else if (drag.kind === "rot") { let a = Math.atan2(py - g.cy, px - g.cx) * 180 / Math.PI + 90; if (a > 180) a -= 360; s.rot = Math.round(clamp(a, -180, 180)); }
      for (const k of ["cx", "cy", "rx", "ry"]) s[k] = +s[k].toFixed(3);
      setLive(store, path(), Object.assign({}, s));
    }
    function end() { if (!drag) return; drag = null; commit(store, path(), Object.assign({}, s), "Move the oval"); }
    for (const [node, kind] of [[ring, "move"], [hx, "rx"], [hy, "ry"], [hr, "rot"]]) {
      node.addEventListener("pointerdown", e => start(kind, e));
      node.addEventListener("pointermove", move);
      node.addEventListener("pointerup", end);
      node.addEventListener("pointercancel", end);
    }
    return { stop() { cancelAnimationFrame(raf); ov.remove(); } };
  }

  // ---- the list ----
  function card(t, i, L) {
    const P = `things.${i}`;
    const sw = h("i.pn-sw");
    if (t.key) sw.style.background = rgbCss(oklchToRgb(0.7, 0.13, t.key.h));
    const on = h("input.pn-tick", { type: "checkbox", checked: t.on, "aria-label": "Use this part" });
    on.addEventListener("change", () => edit(store, Lk => { if (Lk.things[i]) Lk.things[i].on = on.checked; }, on.checked ? "Turn a part on" : "Turn a part off"));
    const tools = h("div.pn-thing-tools",
      h("button.pn-link", { type: "button", "data-matte": i, "aria-pressed": String(matte === i), text: "Show what is selected", on: { click: () => setMatte(matte === i ? -1 : i) } }),
      KEYED.includes(t.kind) ? h("button.pn-link", { type: "button", text: "Pick the colour on the picture", on: { click: () => startPick(i) } }) : null,
      t.shape ? h("button.pn-link", { type: "button", "data-oval": i, "aria-pressed": String(ovalFor === i), text: "Move the oval on the picture", on: { click: () => setOval(ovalFor === i ? -1 : i) } }) : null);
    const adj = Object.keys(THING_ADJ).map(k => bind(`${P}.adj.${k}`, L));
    const fine = [];
    if (t.key) {
      fine.push(h("p.pn-sub", { text: "Which colours" }));
      for (const k of Object.keys(THING_KEY)) fine.push(bind(`${P}.key.${k}`, L).el);
    }
    fine.push(h("p.pn-sub", { text: "Its edge" }), bind(`${P}.feather`, L).el);
    const inv = h("input.pn-tick", { type: "checkbox", checked: t.invert });
    inv.addEventListener("change", () => edit(store, Lk => { if (Lk.things[i]) Lk.things[i].invert = inv.checked; }, "Everything else"));
    fine.push(h("label.pn-check", inv, h("span", { text: ctl(`${P}.invert`).label + ": " + ctl(`${P}.invert`).line })));
    if (t.kind !== "area" && (t.key || t.shape)) {
      const ovT = h("input.pn-tick", { type: "checkbox", checked: !!t.shape });
      ovT.addEventListener("change", () => {
        edit(store, Lk => { const x = Lk.things[i]; if (x) x.shape = ovT.checked ? newShape() : null; }, ovT.checked ? "Keep it inside an oval" : "No oval");
        render(true); if (ovT.checked) setOval(i); else if (ovalFor === i) setOval(-1);
      });
      fine.push(h("p.pn-sub", { text: "An oval" }), h("label.pn-check", ovT, h("span", { text: "Only inside an oval (a face: skin inside an oval)" })));
    }
    if (t.shape) {
      if (t.kind === "area") fine.push(h("p.pn-sub", { text: "The oval" }));
      for (const k of Object.keys(THING_SHAPE)) fine.push(bind(`${P}.shape.${k}`, L).el);
    }
    if (t.kind === "mask" || t.kind === "depth") fine.push(h("p.pn-note", { text: "This selection comes from a second video made by the AI." }));
    const isCur = t.id === cur;
    const name = h("button.pn-tn", { type: "button", "aria-expanded": String(isCur), on: { click: () => setCur(cur === t.id ? null : t.id) } },
      sw, h("span", { text: t.name || "Part " + (i + 1) }), h("span.pn-tn-s", { text: isCur ? "changing now" : "click to change" }));
    return h("section.pn-thing" + (t.on ? "" : ".off") + (isCur ? ".cur" : ""),
      h("div.pn-thing-head", on, name,
        h("button.pn-link", { type: "button", text: "Remove", on: { click: () => remove(i) } }), h("i.pn-chev", { "aria-hidden": "true" })),
      h("div.pn-thing-body", tools, adj.map(s => s.el),
        h("details.pn-small-fold", h("summary", { text: "Fine tune the selection" }), h("div", { style: { paddingTop: "4px" } }, fine))));
  }
  function bind(path, L) { const s = bindSlider(store, path, L); bindings.push(s); return s; }
  /** Open one part's card and fold the others (no rebuild: only the classes and words change). */
  function setCur(id) {
    cur = id;
    for (const c of listHost.querySelectorAll(".pn-thing")) {
      const on = c.dataset.id === id; c.classList.toggle("cur", on);
      const b = c.querySelector(".pn-tn"); if (b) b.setAttribute("aria-expanded", String(on));
      const s = c.querySelector(".pn-tn-s"); if (s) s.textContent = on ? "changing now" : "click to change";
    }
    showCur();
  }
  /** Bring the open card's head into view, under the help line. */
  function showCur() {
    const c = listHost.querySelector(".pn-thing.cur");
    if (c && visible(c)) requestAnimationFrame(() => c.scrollIntoView({ block: "start", behavior: "smooth" }));
  }

  function render(force) {
    const L = currentLook(store), T = L.things;
    const ns = T.map(t => [t.id, t.kind, !!t.key, !!t.shape, t.on, t.invert, t.name, t.key ? Math.round(t.key.h) : ""].join(":")).join("|");
    for (const b of addBtns) b.disabled = T.length >= MAX_THINGS;
    if (!force && ns === sig) { for (const s of bindings) s.refresh(L); return; }
    sig = ns; bindings = [];
    const open = new Set([...listHost.querySelectorAll("details[open]")].map(d => d.closest(".pn-thing") && d.closest(".pn-thing").dataset.id));
    if (matte >= T.length) setMatte(-1);
    if (cur === undefined || (cur !== null && !T.some(t => t.id === cur))) cur = T.length ? T[T.length - 1].id : null;   // the newest part is the one being changed
    if (ovalFor >= T.length || (ovalFor >= 0 && !T[ovalFor].shape)) setOval(-1);
    fill(listHost, ...(T.length ? T.map((t, i) => { const c = card(t, i, L); c.dataset.id = t.id; if (open.has(t.id)) c.querySelector("details").open = true; return c; })
      : [h("p.pn-quiet", { text: "Nothing marked yet. Add a part above." })]));
  }

  (async () => { await explainReady(); render(true); })();
  if (store.on) {
    offs.push(store.on("look", () => render(false)));
    offs.push(store.on("project", () => { setMatte(-1); setOval(-1); render(true); }));
    offs.push(store.on("source", () => { stopPick(); }));
  }
  const onKey = e => { if (e.key === "Escape") { if (pick) stopPick(); else if (ovalFor >= 0) setOval(-1); } };
  document.addEventListener("keydown", onKey);
  // leaving the tab: the picture goes back to normal
  const vis = new IntersectionObserver(es => { if (!es.some(e => e.isIntersecting)) { stopPick(); if (matte >= 0) setMatte(-1); if (oval) setOval(-1); } });
  vis.observe(el);
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); vis.disconnect(); stopPick(); setOval(-1); document.removeEventListener("keydown", onKey); } };
}
