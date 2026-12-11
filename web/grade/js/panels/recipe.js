// panels/recipe.js: the recipe of a look as short lists anyone can read. Each list owns a few numbers of the look; each
// choice is a set of values for those numbers, with one plain line. The list shows the choice whose values the look has
// now, or "Your own setting" when the sliders were moved to something no choice has. Nothing is stored beside the look.
import { h, edit, getPath } from "./ui.js";

const W = (hh, a, l = 0) => ({ h: hh, a, l });
const B = (hh, s, l) => ({ h: hh, s, l });
const lensSet = (glow, mist, soft, vignette, fringe, streak) => ({ "lens.glow": glow, "lens.mist": mist, "lens.soft": soft, "lens.vignette": vignette, "lens.fringe": fringe, "lens.streak": streak });

// film looks are printed a touch lighter (film.dens -2); silver kept in the film darkens a lot, paid back with a lighter print
export const LISTS = [
  { id: "camera", tab: "film", title: "Camera", line: "What the shot was filmed with.", options: [
    { t: "Digital cinema camera", line: "Clean and natural, no grain. The modern look, like an ARRI Alexa.", set: { "film.on": false }, is: L => !L.film.on },
    { t: "35mm film", line: "The classic cinema frame. Fine grain, rich colour, highlights that fade softly.", set: { "film.on": true, "film.format": "s35", "film.hi": 1 }, is: L => L.film.on && L.film.format === "s35" },
    { t: "16mm film", line: "Smaller film, so the grain shows. Documentaries, indie films, music videos.", set: { "film.on": true, "film.format": "s16", "film.hi": 1 }, is: L => L.film.on && L.film.format === "s16" },
    { t: "Super 8 film", line: "Tiny home-movie film. Heavy grain, a soft picture.", set: { "film.on": true, "film.format": "s8", "film.hi": 1 }, is: L => L.film.on && L.film.format === "s8" },
    { t: "65mm film", line: "Very large film. Almost no grain, very clean. The big epics.", set: { "film.on": true, "film.format": "f65", "film.hi": 1 }, is: L => L.film.on && L.film.format === "f65" },
    { t: "IMAX film", line: "The largest film there is. The cleanest picture.", set: { "film.on": true, "film.format": "imax", "film.hi": 1 }, is: L => L.film.on && L.film.format === "imax" },
    { t: "VistaVision", line: "35mm film run sideways for a bigger frame. Finer grain than normal 35mm.", set: { "film.on": true, "film.format": "vv", "film.hi": 1 }, is: L => L.film.on && L.film.format === "vv" },
  ] },
  { id: "stock", tab: "film", title: "Film stock", line: "The kind of film in the camera.", needsFilm: true, options: [
    { t: "Kodak 50D", line: "For daylight. Slow film: the finest grain and rich colour. Sunny days outside.", set: { "film.stock": "50D" } },
    { t: "Kodak 250D", line: "For daylight, a little faster. A little more grain. Cloudy days, rooms with windows.", set: { "film.stock": "250D" } },
    { t: "Kodak 200T", line: "For lamp light. Lamps look normal, daylight looks blue. Fine grain.", set: { "film.stock": "200T" } },
    { t: "Kodak 500T", line: "For lamp light, fast. The most grain. Night and dark rooms. Many films use it for everything.", set: { "film.stock": "500T" } },
    { t: "Kodak 500T, no backing", line: "The same night film without its black backing: a strong red glow around bright lights.", set: { "film.stock": "500T_noremjet" } },
    { t: "Eterna 500", line: "Like Fuji's Eterna: soft contrast, quiet colour, open shadows. Gentle and cinematic.", set: { "film.stock": "eterna500" } },
    { t: "Double-X", line: "Like Kodak's Double-X: real black and white film with crisp grain.", set: { "film.stock": "doublex" } },
  ] },
  { id: "lens", tab: "film", title: "Lens", line: "What the glass does to the light.", options: [
    { t: "Modern and sharp", line: "Nothing added. Clean edges, no glow.", set: lensSet(0, 0, 0, 0, 0, 0) },
    { t: "Old and soft", line: "Vintage glass: a gentle glow around lights, softer detail, slightly darker corners.", set: lensSet(20, 10, 25, 18, 6, 0) },
    { t: "Anamorphic", line: "Wide-screen cinema lenses: streaks across bright lights, soft edges, darker corners.", set: lensSet(10, 0, 12, 20, 12, 45) },
    { t: "Very wide", line: "A wide-angle lens: dark corners and colour fringes toward the edges.", set: lensSet(0, 0, 5, 35, 25, 0) },
    { t: "Dreamy filter", line: "A mist filter on the lens: haze over everything, big glow, low contrast.", set: lensSet(35, 35, 15, 10, 0, 0) },
  ] },
  { id: "lab", tab: "film", title: "The lab", line: "How the film was developed.", options: [
    { t: "Normal", line: "Developed the normal way.", set: { "film.push": 0, "film.bleach": 0, "film.dens": 0, "grade.mono": 0 }, is: L => L.film.push === 0 && L.film.bleach === 0 && L.grade.mono === 0 },
    { t: "Pushed", line: "Developed longer: more contrast and more grain. Needs a film camera.", set: { "film.push": 1, "film.bleach": 0, "film.dens": 0, "grade.mono": 0 }, is: L => L.film.push === 1 && L.film.bleach === 0 && L.grade.mono === 0 },
    { t: "Pushed hard", line: "Developed much longer: rough, hard and grainy. Needs a film camera.", set: { "film.push": 2, "film.bleach": 0, "film.dens": 0, "grade.mono": 0 }, is: L => L.film.push === 2 && L.film.bleach === 0 && L.grade.mono === 0 },
    { t: "Bleach bypass", line: "Silver left in the film: grey, hard contrast, deep blacks. War films. Needs a film camera.", set: { "film.push": 0, "film.bleach": 0.7, "film.dens": -10, "grade.mono": 0 }, is: L => L.film.bleach >= 0.5 && L.grade.mono === 0 },
    { t: "Black and white", line: "No colour at all.", set: { "film.push": 0, "film.bleach": 0, "film.dens": 0, "grade.mono": 100 }, is: L => L.grade.mono === 100 },
  ] },
  { id: "skin", tab: "colour", title: "Skin", line: "How faces come out.", options: [
    { t: "Natural", line: "Skin as it is in the shot.", set: { "grade.bands.orange": B(0, 0, 0) } },
    { t: "Pale", line: "Less colour in the skin, a little brighter. Cold or old-fashioned.", set: { "grade.bands.orange": B(0, -28, 8) } },
    { t: "Warm", line: "More colour in the skin. Healthy, sunny.", set: { "grade.bands.orange": B(0, 18, 0) } },
    { t: "Golden", line: "Skin pushed toward gold, like lamp light or late sun.", set: { "grade.bands.orange": B(14, 22, 4) } },
  ] },
  { id: "shadows", tab: "colour", title: "Shadows", line: "What the dark parts look like.", options: [
    { t: "Natural", line: "Shadows as they are.", set: { "grade.blacks": 0, "grade.wheels.shadows": W(0, 0) } },
    { t: "Deep black", line: "The darkest parts go fully black. Strong, heavy.", set: { "grade.blacks": -28, "grade.wheels.shadows": W(0, 0) } },
    { t: "Milky", line: "Blacks lifted to dark grey. Faded, soft, like an old print.", set: { "grade.blacks": 28, "grade.wheels.shadows": W(0, 0) } },
    { t: "Blue", line: "A cold blue in the dark parts. Night, steel, thrillers.", set: { "grade.blacks": 4, "grade.wheels.shadows": W(255, 26) } },
    { t: "Green", line: "A green cast in the dark parts. Sickly, strange, digital worlds.", set: { "grade.blacks": 4, "grade.wheels.shadows": W(150, 24) } },
    { t: "Warm brown", line: "Brown, warm shadows. Old photographs, candle light.", set: { "grade.blacks": 0, "grade.wheels.shadows": W(60, 22) } },
  ] },
  { id: "highs", tab: "colour", title: "Highlights", line: "What the bright parts look like.", options: [
    { t: "Clean white", line: "Bright parts stay white.", set: { "grade.highlights": 0, "grade.whites": 0, "grade.wheels.highs": W(0, 0) } },
    { t: "Soft", line: "Bright parts brought down gently, so nothing burns out.", set: { "grade.highlights": -30, "grade.whites": -10, "grade.wheels.highs": W(0, 0) } },
    { t: "Warm", line: "A warm, creamy tone in the bright parts.", set: { "grade.highlights": 0, "grade.whites": 0, "grade.wheels.highs": W(75, 18) } },
    { t: "Cool", line: "A cold tone in the bright parts.", set: { "grade.highlights": 0, "grade.whites": 0, "grade.wheels.highs": W(235, 14) } },
    { t: "Bright and hard", line: "Bright parts pushed up. Harsh sun, hot light.", set: { "grade.highlights": 12, "grade.whites": 22, "grade.wheels.highs": W(0, 0) } },
  ] },
  { id: "greens", tab: "colour", title: "Greens", line: "Grass, trees, anything green.", options: [
    { t: "Natural", line: "Greens as they are.", set: { "grade.bands.green": B(0, 0, 0) } },
    { t: "Toward teal", line: "Greens pushed toward blue-green. Cool, modern.", set: { "grade.bands.green": B(35, 0, 0) } },
    { t: "Toward yellow", line: "Greens pushed toward yellow. Dry, warm, autumn.", set: { "grade.bands.green": B(-35, 0, 0) } },
    { t: "Muted", line: "Greens with most of their colour taken out.", set: { "grade.bands.green": B(0, -45, 0) } },
  ] },
  { id: "colour", tab: "colour", title: "Colour overall", line: "How much colour the whole picture has.", options: [
    { t: "Natural", line: "Colour as it is.", set: { "grade.sat": 0, "grade.vibrance": 0, "grade.twoStrip": 0 } },
    { t: "Rich", line: "More colour everywhere.", set: { "grade.sat": 20, "grade.vibrance": 15, "grade.twoStrip": 0 } },
    { t: "Washed out", line: "Much less colour. Tired, cold, far away.", set: { "grade.sat": -38, "grade.vibrance": 0, "grade.twoStrip": 0 } },
    { t: "Two colours only", line: "Everything becomes red-orange or blue-green, like the first colour films.", set: { "grade.sat": 0, "grade.vibrance": 0, "grade.twoStrip": 70 } },
  ] },
];

const same = (a, b) => (a && typeof a === "object" ? JSON.stringify(a) === JSON.stringify(b) : a === b);
/** The choice of this list the look has now, or -1. */
export function chosen(list, L) {
  for (let i = 0; i < list.options.length; i++) {
    const o = list.options[i];
    if (o.is ? o.is(L) : Object.keys(o.set).every(p => same(getPath(L, p), o.set[p]))) return i;
  }
  return -1;
}
/** The recipe in words, one line per list (for the AI and for reading a look). */
export function recipeWords(L) {
  const out = [];
  for (const list of LISTS) {
    if (list.needsFilm && !L.film.on) continue;
    const i = chosen(list, L);
    out.push({ id: list.id, title: list.title, choice: i < 0 ? "" : list.options[i].t, line: i < 0 ? "" : list.options[i].line });
  }
  return out;
}

/** One list as a row: its name, the choices, and the plain line of the one chosen. -> { el, refresh(L) } */
export function listRow(store, list, L) {
  const sel = h("select.pn-select.rc-sel", { "aria-label": list.title });
  const own = h("option", { value: "-1", text: "Your own setting", hidden: true });
  sel.append(own, ...list.options.map((o, i) => h("option", { value: String(i), text: o.t })));
  const line = h("p.rc-line");
  const el = h("div.rc-row", { "data-help": list.line, "data-help-label": list.title }, h("div.rc-head", h("span.rc-t", { text: list.title }), sel), line);
  sel.addEventListener("change", () => {
    const o = list.options[+sel.value]; if (!o) return; sel.blur();
    edit(store, Lk => { for (const p in o.set) { const ks = p.split("."); let a = Lk; for (let i = 0; i < ks.length - 1; i++) a = a[ks[i]]; a[ks[ks.length - 1]] = typeof o.set[p] === "object" ? Object.assign({}, o.set[p]) : o.set[p]; } }, list.title + ": " + o.t);
  });
  function refresh(Lk) {
    const off = !!list.needsFilm && !Lk.film.on;
    const i = off ? -1 : chosen(list, Lk);
    own.hidden = i >= 0 && !off; own.textContent = off ? "None: a digital camera has no film" : "Your own setting";
    if (document.activeElement !== sel) sel.value = String(i);
    sel.disabled = off; el.classList.toggle("off", off);
    el.dataset.help = off ? "Pick a film camera above to choose a film stock." : i < 0 ? "Moved by hand to something between the choices. Pick one to go back." : list.options[i].line;
    line.textContent = off ? "Pick a film camera above to choose a film stock." : i < 0 ? "Moved by hand to something between the choices. Pick one to go back." : list.options[i].line;
  }
  refresh(L);
  return { el, refresh };
}
