// panels/ui.js: small helpers shared by the right-hand panels (looks, tweak, things, match, expert, scopes) and their widgets.
// No framework. Everything another builder writes (explain.js, looks.js, match.js, pairlut.js, ai.js, scopes.js, hub.js) is
// loaded with a dynamic import inside try / catch, so a missing file gives one quiet line instead of a broken panel.
import { PARAMS, WHEEL_RANGE, BAND_RANGE, THING_ADJ, THING_KEY, THING_SHAPE, THING_EDGE, THING_LIGHT, THING_RANGE, THING_FILM, BANDS, normalize, neutral, getPath, setPath } from "../look.js";

// ---------- DOM ----------
/** h("div.a.b", {attrs, on: {click}}, ...children) */
export function h(sel, attrs, ...kids) {
  if (attrs !== null && attrs !== undefined && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  const [tag, ...cls] = sel.split(".");
  const el = document.createElement(tag || "div");
  if (cls.length) el.className = cls.join(" ");
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v === undefined || v === null || v === false) continue;
    if (k === "on") for (const e in v) el.addEventListener(e, v[e]);
    else if (k === "text") el.textContent = v;
    else if (k === "html") el.innerHTML = v;
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k === "class") el.className += (el.className ? " " : "") + v;
    else if (k in el && typeof v !== "string" && k !== "list") el[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
/** el.replaceChildren without the "null" text nodes the native one makes from empty slots. */
export function fill(el, ...kids) { el.replaceChildren(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false)); return el; }
export const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/** True when the element is on screen (its tab is the open one and nothing above it is display:none). */
export const visible = el => !!(el && el.isConnected && el.getClientRects().length);

// ---------- modules of the other builders ----------
const mods = {};
/** import("../<name>.js") once; resolves null when the file is missing or broken. */
export function mod(name) {
  if (!mods[name]) mods[name] = import(new URL("../" + name + ".js", import.meta.url).href).catch(e => { console.warn("[panels] " + name + ".js not available:", e && e.message); return null; });
  return mods[name];
}

/**
 * The help line of a panel: one fixed area at the top of the tab that says what the control under the pointer, in focus or
 * being dragged does. Controls mark themselves with data-help (the sentence) and data-help-label (the name); any .pn-term
 * inside the control is added to the sentence. The area keeps its height, so nothing moves when the words change.
 * Adds "has-help" to root: the lines under each control then hide unless root also has "all-lines".
 */
export function helpBar(root, opts = {}) {
  if (root._pnHelp) return root._pnHelp;   // one per panel, even when the panel is built again
  const idle = opts.idle || "Point at a control, or click into it, and this line says what it does.";
  const k = h("span.pn-help-k"), t = h("p.pn-help-t");
  const bar = h("div.pn-help.idle" + (opts.lines === 2 ? ".two" : ""), { "aria-live": "polite" }, k, t);
  root.classList.add("has-help");
  let held = null;                         // the control with the focus (or being dragged): shown when the pointer leaves
  const show = el => {
    const terms = el ? [...el.querySelectorAll(".pn-term")].filter(p => !p.hidden).map(p => p.textContent.trim()) : [];
    const text = el ? [el.dataset.help, ...terms].filter(Boolean).join(" ") : "";
    if (!text) { bar.classList.add("idle"); k.textContent = "What this does"; t.textContent = idle; return; }
    bar.classList.remove("idle"); k.textContent = el.dataset.helpLabel || "What this does"; t.textContent = text;
  };
  const at = e => { const el = e.target && e.target.closest ? e.target.closest("[data-help]") : null; return el && root.contains(el) ? el : null; };
  root.addEventListener("pointerover", e => { const el = at(e); if (el) show(el); });
  root.addEventListener("pointerdown", e => { const el = at(e); if (el) { held = el; show(el); } });
  root.addEventListener("pointerleave", () => show(held));
  root.addEventListener("focusin", e => { const el = at(e); held = el; if (el) show(el); });
  root.addEventListener("focusout", e => { if (!e.relatedTarget || !root.contains(e.relatedTarget)) { held = null; show(null); } });
  show(null);
  root._pnHelp = bar;
  return bar;
}

// ---------- the look ----------
/** The look being edited, always a complete one (never throws, never the store's own object). */
export function currentLook(store) {
  let L = null;
  try { L = typeof store.look === "function" ? store.look() : store.look; } catch (e) { L = null; }
  return L ? normalize(JSON.parse(JSON.stringify(L))) : neutral();
}
export { getPath, setPath };
/** While dragging: no undo step. */
export function setLive(store, path, v) { try { store.set(path, v, { live: true }); } catch (e) { console.warn("[panels] set", path, e); } }
/** On release: one undo step. Plain PARAMS paths go through set(); structured parts (wheels, bands, curves, things) through update(). */
export function commit(store, path, v, label) {
  try {
    if (PARAM_BY_PATH[path]) store.set(path, v, { live: false });
    else store.update(L => { setPath(L, path, v); return L; }, { label: label || labelFor(path) });
  } catch (e) { console.warn("[panels] commit", path, e); }
}
export function edit(store, fn, label) { try { store.update(L => { fn(L); return L; }, { label }); } catch (e) { console.warn("[panels] update", e); } }

export const PARAM_BY_PATH = Object.fromEntries(PARAMS.map(p => [p[0], p]));
/** [min, max, step, neutral] for any path a control can point at. */
export function rangeOf(path) {
  const p = PARAM_BY_PATH[path];
  if (p) return p[1] === "bool" || p[1] === "choice" ? null : p.slice(1, 5);
  const ks = path.split("."), k = ks[ks.length - 1];
  if (ks[1] === "wheels") return WHEEL_RANGE[k];
  if (ks[1] === "bands") return BAND_RANGE[k];
  if (ks[0] === "things") {
    if (ks.includes("adj")) return THING_ADJ[k];
    if (ks.includes("key")) return THING_KEY[k];
    if (ks.includes("shape")) return THING_SHAPE[k];
    if (ks.includes("light")) return THING_LIGHT[k];
    if (ks.includes("film")) return THING_FILM[k];
    if (ks.includes("range")) return THING_RANGE[k];
    if (k === "edge") return THING_EDGE;
    if (k === "feather") return [0, 1, 0.01, 0.5];
  }
  return [0, 100, 1, 0];
}
/** Number shown next to a slider: sign for two-sided ranges, decimals from the step. */
export function fmt(v, r) {
  if (!Number.isFinite(v)) return "";
  const step = r ? r[2] : 1, dec = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const s = v.toFixed(dec);
  return r && r[0] < 0 && v > 0 ? "+" + s : s;
}

// ---------- words (explain.js, with a sensible line for anything it does not have yet) ----------
const FB = {
  "amount": ["Strength", "How much of the whole look is laid over the untouched picture.", "untouched", "the full look"],
  "camera.exposure": ["Brightness", "More or less light in the shot, as if the camera had been set brighter.", "darker", "brighter"],
  "camera.temp": ["Warmth", "Makes the whole picture cooler or warmer.", "cooler, bluer", "warmer, more orange"],
  "camera.tint": ["Green or pink", "Pushes the whole picture toward green or toward pink.", "greener", "pinker"],
  "lens.glow": ["Glow", "Soft light spilling around the bright parts.", "none", "strong glow"],
  "lens.glowSize": ["Glow reach", "How far the glow spreads from bright parts.", "tight", "wide"],
  "lens.mist": ["Haze", "A soft haze over everything, with gentler contrast.", "clear", "misty"],
  "lens.soft": ["Softness", "Takes the hard digital edge off the finest detail.", "sharp", "soft"],
  "lens.vignette": ["Dark corners", "Darkens the corners to pull the eye to the middle.", "none", "dark corners"],
  "lens.vignetteSize": ["Corner reach", "How far the dark corners reach into the picture.", "only the corners", "far in"],
  "lens.fringe": ["Colour fringes", "Red and blue edges toward the sides of the frame, like old glass.", "none", "strong fringes"],
  "lens.streak": ["Light streaks", "Thin blue lines across small bright lights.", "none", "long streaks"],
  "film.on": ["Film", "Runs the picture through a real film simulation.", "", ""],
  "film.stock": ["Film type", "Which film the shot is made on. D is made for daylight, T for lamp light.", "", ""],
  "film.format": ["Film size", "How big the film frame is. Smaller film shows bigger grain.", "", ""],
  "film.stops": ["Light on the film", "How much light the film got when the shot was taken.", "less light", "more light"],
  "film.comp": ["Lab corrects brightness", "The lab prints mid grey back to normal, so only colour and grain change.", "", ""],
  "film.push": ["Development", "Longer or shorter development: more contrast and grain, or softer.", "softer", "harder, grainier"],
  "film.bleach": ["Silver kept", "Leaves silver in the film: less colour, more contrast, harder blacks.", "none", "silver look"],
  "film.pR": ["Red light", "Printing light: more or less red in the print.", "less red", "more red"],
  "film.pG": ["Green light", "Printing light: more or less green in the print.", "less green", "more green"],
  "film.pB": ["Blue light", "Printing light: more or less blue in the print.", "less blue", "more blue"],
  "film.dens": ["Print brightness", "All three printing lights together: a darker or lighter print.", "lighter", "darker"],
  "film.grain": ["Grain", "How much film grain shows. 1 is what the real film has.", "none", "heavy"],
  "film.hal": ["Red halo", "The red glow film makes around bright lights. 1 is the real amount.", "none", "strong"],
  "film.hi": ["Bright lights rebuilt", "How bright the burnt-out lights really were, so film can roll them off.", "as they are", "much brighter"],
  "film.weave": ["Picture wobble", "The small shake of film moving through a projector.", "steady", "wobbly"],
  "film.flicker": ["Flicker", "Brightness that changes a little every frame, like a projector.", "steady", "flickering"],
  "film.dust": ["Dust", "Dark specks from the print, white sparkles from the negative.", "clean", "dusty"],
  "film.scratch": ["Scratches", "Thin lines down the picture from the projector.", "none", "many"],
  "film.leak": ["Light leaks", "Light that got into the camera, red to orange to white.", "none", "often"],
  "film.flash": ["Flash frames", "A flash at the start and a fog at the end of each shot.", "none", "strong"],
  "film.hair": ["Hairs", "A hair caught in the camera, at the edge of the picture.", "none", "many"],
  "grade.contrast": ["Contrast", "The gap between dark and bright parts.", "flatter", "punchier"],
  "grade.blacks": ["Darkest parts", "Where black sits: deeper, or lifted and milky.", "deeper", "milky"],
  "grade.shadows": ["Shadows", "Brightens or darkens only the dark parts.", "darker shadows", "open shadows"],
  "grade.highlights": ["Bright parts", "Brightens or darkens only the bright parts.", "calmer", "brighter"],
  "grade.whites": ["Whitest parts", "Where white sits: dimmer or brighter.", "dimmer", "brighter"],
  "grade.sat": ["Colour", "How strong all colours are.", "grey", "double"],
  "grade.vibrance": ["Gentle colour", "Lifts weak colours more than strong ones and goes easy on skin.", "muted", "livelier"],
  "grade.mono": ["Black and white", "How much of the picture turns black and white.", "colour", "black and white"],
  "grade.monoR": ["Reds in black and white", "How bright red things come out in black and white.", "darker", "brighter"],
  "grade.monoG": ["Greens in black and white", "How bright green things come out in black and white.", "darker", "brighter"],
  "grade.monoB": ["Blues in black and white", "How bright blue things come out in black and white.", "darker", "brighter"],
  "grade.wheelBalance": ["Dark and bright border", "Moves where the shadow colour stops and the bright colour starts.", "more shadow", "more bright"],
  "grade.twoStrip": ["Two-colour film", "Rebuilds the picture from red and green only, like the first colour films.", "none", "full"],
  "detail.mid": ["Detail", "Brings out texture. Turn it down to smooth skin.", "smoother", "crisper"],
  "detail.fine": ["Sharpness", "Crisps the finest detail.", "as shot", "crisp"],
  "grade.noise": ["Video noise", "Fine moving noise of an early digital camera, more in the dark.", "clean", "noisy"],
  "lut.amount": ["Table strength", "How much of the colour table is applied.", "none", "full"],
  "lut.where": ["Table goes", "First: on the untouched picture. Last: after everything else.", "", ""],
  "frame.bars": ["Black bars", "Black bars for a wider or narrower picture. The size does not change.", "", ""],
  // structured
  "wheel.h": ["Tint colour", "Which colour this range is tinted toward.", "", ""],
  "wheel.a": ["Tint amount", "How strong the tint is.", "none", "strong"],
  "wheel.l": ["Brighter or darker", "Brighter or darker for this range only.", "darker", "brighter"],
  "band.h": ["Shift", "Moves this colour toward its neighbours.", "one way", "the other way"],
  "band.s": ["Strength", "How strong this colour is.", "grey", "double"],
  "band.l": ["Brightness", "How bright this colour is.", "darker", "brighter"],
  "curve": ["Curve", "Drag points to change how each brightness comes out.", "", ""],
  "adj.exposure": ["Brightness", "More or less light, only here.", "darker", "brighter"],
  "adj.contrast": ["Contrast", "More or less contrast, only here.", "flatter", "punchier"],
  "adj.temp": ["Warmth", "Cooler or warmer, only here.", "cooler", "warmer"],
  "adj.tint": ["Green or pink", "Toward green or pink, only here.", "greener", "pinker"],
  "adj.sat": ["Colour", "Stronger or weaker colour, only here.", "grey", "stronger"],
  "adj.hue": ["Change the colour", "Turns the colour itself, only here.", "one way", "the other way"],
  "adj.detail": ["Detail", "Brings out texture, only here. Turn it down to smooth skin.", "smoother", "crisper"],
  "adj.sharp": ["Sharpness", "Crisps the finest detail, only here.", "as shot", "crisp"],
  "key.h": ["Which colour", "The colour that is selected.", "", ""],
  "key.hw": ["How many colours", "How wide a range of colours around it is selected.", "only that colour", "many colours"],
  "key.s0": ["Weakest colour", "Leaves out colours weaker than this.", "include greys", "only strong"],
  "key.s1": ["Strongest colour", "Leaves out colours stronger than this.", "only weak", "include strong"],
  "key.l0": ["Darkest", "Leaves out parts darker than this.", "include dark", "only bright"],
  "key.l1": ["Brightest", "Leaves out parts brighter than this.", "only dark", "include bright"],
  "key.soft": ["Soft edge", "How gently the selection fades at its border.", "hard", "soft"],
  "shape": ["Oval", "Limits the selection to an oval you place on the picture.", "", ""],
  "shape.cx": ["Across", "Where the oval sits, left to right.", "left", "right"],
  "shape.cy": ["Down", "Where the oval sits, top to bottom.", "top", "bottom"],
  "shape.rx": ["Width", "How wide the oval is.", "narrow", "wide"],
  "shape.ry": ["Height", "How tall the oval is.", "short", "tall"],
  "shape.rot": ["Turn", "Turns the oval.", "left", "right"],
  "shape.soft": ["Oval edge", "How gently the oval fades at its edge.", "hard", "soft"],
  "feather": ["Smooth the edge", "Blurs the selection so changes blend in.", "sharp", "smooth"],
  "invert": ["Everything else", "Changes everything except the selection.", "", ""],
};
const human = k => String(k).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._]/g, " ").replace(/^./, c => c.toUpperCase());
let EX = null;   // explain.js once loaded (or {} )
export async function explainReady() {
  if (EX) return EX;
  const m = await mod("explain");
  EX = m || {};
  return EX;
}
/** Every key explain.js might use for a path, most specific first, then our own fallback key. */
function keysFor(path) {
  const ks = path.split("."), k = ks[ks.length - 1], out = [path];
  if (ks[1] === "wheels") out.push("grade.wheels.<w>." + k, "grade.wheels." + k, "wheel." + k);
  else if (ks[1] === "bands") out.push("grade.bands.<band>." + k, "grade.bands." + k, "band." + k);
  else if (ks[1] === "curves") out.push("grade.curves.<c>", "grade.curves", "curve");
  else if (ks[0] === "things") {
    const rest = ks.filter(x => !/^\d+$/.test(x)).slice(1).join(".");   // things.0.adj.sat -> adj.sat
    out.push("things." + rest, rest);
    if (rest.startsWith("shape.")) out.push("things.shape", "shape");
  }
  return out;
}
/** {label, line, low, high, expert} for any control path. Never empty. */
export function ctl(path) {
  const C = (EX && EX.CONTROLS) || {}, keys = keysFor(path);
  let e = null; for (const k of keys) if (C[k]) { e = C[k]; break; }
  let f = null; for (const k of keys) if (FB[k]) { f = FB[k]; break; }
  const last = path.split(".").pop();
  return {
    label: (e && e.label) || (f && f[0]) || human(last),
    line: (e && e.line) || (f && f[1]) || "",
    low: (e && e.low) || (f && f[2]) || "",
    high: (e && e.high) || (f && f[3]) || "",
    expert: (e && e.expert) || "",
  };
}
export const labelFor = path => ctl(path).label;
export function stageWords(id) {
  const S = (EX && EX.STAGES) || {};
  const F = { amount: ["Strength", "How much of everything below is used."], camera: ["Camera", "Brightness and colour, as if set when the shot was taken."], lens: ["Lens", "What glass and filters do to light: glow, haze, dark corners."], film: ["Film", "A real film simulation: the negative, the lab, the print, the grain."], grade: ["Colour and contrast", "What a colourist does to the finished picture."], things: ["Parts of the picture", "Changes made only inside a selected part."], lut: ["Colour table", "A colour table laid on the picture, from a file or an edited frame."], frame: ["Frame", "Black bars for a wider or narrower picture."] }[id] || [human(id), ""];
  return { title: (S[id] && S[id].title) || F[0], line: (S[id] && S[id].line) || F[1] };
}
export function term(word) { const T = (EX && EX.TERMS) || {}; return T[word] || ""; }

// ---------- colour ----------
/** OKLCh (L 0..1, C, h degrees) -> sRGB 0..255, clipped. */
export function oklchToRgb(L, C, hDeg) {
  const hr = hDeg * Math.PI / 180, a = C * Math.cos(hr), b = C * Math.sin(hr);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b, m_ = L - 0.1055613458 * a - 0.0638541728 * b, s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const lin = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  return lin.map(x => { x = clamp(x, 0, 1); return Math.round(255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055)); });
}
/** sRGB 0..255 -> {L, C, h} in OKLCh. */
export function rgbToOklch(r, g, b) {
  const f = x => { x /= 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  const R = f(r), G = f(g), B = f(b);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B), m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B), s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, bb = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  let hh = Math.atan2(bb, a) * 180 / Math.PI; if (hh < 0) hh += 360;
  return { L, C: Math.hypot(a, bb), h: hh };
}
export const rgbCss = ([r, g, b]) => `rgb(${r},${g},${b})`;
export const bandHue = name => (BANDS.find(b => b[0] === name) || [0, 0])[1];

// ---------- files ----------
export function download(blob, name) {
  const url = URL.createObjectURL(blob), a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
/** A File / Blob of a picture -> {bitmap, width, height}. Throws Error with a plain message. */
export async function decodePicture(blob) {
  try { const bitmap = await createImageBitmap(blob); return { bitmap, width: bitmap.width, height: bitmap.height }; }
  catch (e) {
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image(); img.src = url; await img.decode();
      const bitmap = await createImageBitmap(img); return { bitmap, width: bitmap.width, height: bitmap.height };
    } catch (e2) { throw new Error("That file is not a picture this browser can open."); }
    finally { URL.revokeObjectURL(url); }
  }
}
/** Draw a bitmap at exactly w x h and read its pixels (sRGB RGBA, top row first). */
export function pixels(bitmap, w, h) {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true }); g.imageSmoothingQuality = "high";
  g.drawImage(bitmap, 0, 0, w, h);
  return g.getImageData(0, 0, w, h).data;
}
/** A drop area that also opens the file picker on click / Enter. */
export function dropArea({ big, small, accept, onFile }) {
  const input = h("input", { type: "file", accept, hidden: true });
  const el = h("div.pn-drop", { tabindex: 0, role: "button" }, h("span.pn-drop-a", { text: big }), h("span.pn-drop-b", { text: small }), input);
  const take = f => { if (f) onFile(f); };
  input.addEventListener("change", () => { take(input.files[0]); input.value = ""; });
  el.addEventListener("click", e => { if (e.target !== input) input.click(); });
  el.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  el.addEventListener("dragover", e => { e.preventDefault(); e.stopPropagation(); el.classList.add("over"); });
  el.addEventListener("dragleave", () => el.classList.remove("over"));
  el.addEventListener("drop", e => { e.preventDefault(); e.stopPropagation(); el.classList.remove("over"); take(e.dataTransfer && e.dataTransfer.files[0]); });
  return el;
}

// ---------- the picture: overlay layer and pointer -> picture coordinates ----------
/** The engine's canvas, however the page exposes it. */
function findCanvas(store) {
  const e = store.engine;
  return store.canvas || (e && e.canvas) || (store.overlay && store.overlay.parentElement && store.overlay.parentElement.querySelector("canvas")) || document.querySelector(".stage canvas, canvas#picture, main canvas");
}
let ownLayer = null;
/** {layer, rect()}: an absolutely placed element over the picture, and the picture's rect inside that layer, in CSS px. */
export function pictureLayer(store) {
  let layer = store.overlay;
  if (!layer) {
    const cv = findCanvas(store);
    if (!cv) return null;
    if (!ownLayer || !ownLayer.isConnected) {
      ownLayer = h("div.pn-ovl-own");
      (cv.parentElement || document.body).append(ownLayer);
      if (getComputedStyle(cv.parentElement).position === "static") cv.parentElement.style.position = "relative";
    }
    ownLayer.style.left = cv.offsetLeft + "px"; ownLayer.style.top = cv.offsetTop + "px";
    ownLayer.style.width = cv.offsetWidth + "px"; ownLayer.style.height = cv.offsetHeight + "px";
    layer = ownLayer;
  }
  const rect = () => {
    const e = store.engine; let r = null;
    if (typeof store.fromPicture === "function") {           // the page's viewer knows best (zoom, pan, side by side)
      try { const a = store.fromPicture(0, 0), b = store.fromPicture(1, 1); if (a && b && b.x > a.x && b.y > a.y) r = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y }; } catch (x) { r = null; }
    }
    if (!r) try { r = e && e.imageRect && e.imageRect(); } catch (x) { r = null; }
    const lb = layer.getBoundingClientRect(), cv = findCanvas(store), cb = cv ? cv.getBoundingClientRect() : lb;
    if (!r) r = { x: 0, y: 0, w: cb.width, h: cb.height };
    return { x: r.x + cb.left - lb.left, y: r.y + cb.top - lb.top, w: r.w, h: r.h };
  };
  return { layer, rect };
}
