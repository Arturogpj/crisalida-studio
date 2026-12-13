// look.js: the one description of a "look". Every number the picture depends on lives here, so the engine, the page,
// the look library, the project files and Save video all speak about the same thing. No DOM, no WebGL: it also loads in Node.
//
// The order the picture goes through (the engine follows it):
//   source > 0 lut first > 1 camera > 1b light and air (fog, haze, relight; needs mattes + depth, linear light) >
//   2a lens blur (depth of field, tilt-shift, a layer's own blur; linear light) > 2 lens >
//   3 film > 4 grade > 5 parts (six changes; another look) > 6 lut last > 6b keep skin natural > amount > 7 bars
//   0 lut      a colour table on the untouched source (lut.where = first)
//   1 camera   exposure and white balance, as if set when the shot was taken
//   1b air     fog and haze (deeper with distance when the shot has distances), and a soft light on a part (relight)
//   2a blur    out of focus: by distance from the focus (needs distances), a tilt-shift band, or one layer's area
//   2 lens     glow, mist, softness, dark corners, colour fringes, streaks: things glass does to light
//   3 film     the crystal film simulation (negative, print, projection, grain, halation). Off = clean digital.
//   4 grade    what a colourist does on the finished picture: contrast, colour, wheels, colour bands, curves
//   5 parts    the same kind of changes, but only inside a marked part (skin, sky, greens, a mask from the AI); a part may
//              also carry another look of this video, which then replaces the shot's look inside that part
//   6 lut      a colour table after everything (lut.where = last)
//   6b skin    keep skin natural: the colour of skin comes back toward the untouched picture's, its brightness stays graded
//   amount     how much of all of the above is mixed over the untouched source (100 = all of it)
//   7 bars     black bars
// Mattes (the parts' selections) are made first, from the source, so the air stage can use them.

export const VERSION = 1;

export const PRINTS = [["classic", "Iris print (as before)"], ["2383", "Kodak 2383"], ["2393", "Kodak 2393 Premier"], ["3513", "Fuji 3513DI"], ["3521", "Fuji 3521XD"]];
export const STOCKS = [["50D", "50D"], ["250D", "250D"], ["200T", "200T"], ["500T", "500T"], ["500T_noremjet", "500T no rem-jet"], ["eterna500", "Eterna 500"], ["doublex", "Double-X (black and white)"]];
export const FORMATS = { s8: ["Super 8", 5.79], s16: ["Super 16", 12.52], s35: ["Super 35", 24.89], vv: ["VistaVision", 37.72], f65: ["65mm 5-perf", 52.48], imax: ["IMAX 15/70", 70.41] };

// The eight colour bands of the grade, with the hue (degrees in OKLCh) each one is centred on. "orange" is where skin sits.
export const BANDS = [["red", 29], ["orange", 58], ["yellow", 105], ["green", 142], ["aqua", 195], ["blue", 262], ["purple", 300], ["magenta", 335]];
export const WHEELS = ["shadows", "mids", "highs"];
export const CURVES = ["m", "r", "g", "b"];            // master, red, green, blue
export const MAX_THINGS = 8;                           // one matte per colour channel of two textures (four parts each)
// A part picked by clicking (the AI follows it) starts with a sharp, slightly tighter edge, so no halo of the change (or of the
// fog kept off the person) shows round hair. Measured on the owner's clip with its real mask (tools/grade-check/edge-pick.mjs):
// fog held back just outside the person (0-2 px) 42% with the old smooth edge 0.5, 6.5% at Smooth 0, 2.3% at Smooth 0 + Edge -0.4;
// the person stays 99.7% clear; hair strands take about 11% more fog than their mask, which reads as natural.
export const AI_FEATHER = 0;
export const AI_EDGE = -0.4;

// Every plain number / switch / choice of a look: [path, min, max, step, neutral value]. Booleans: [path, "bool", neutral].
// Choices: [path, "choice", neutral, [allowed...]]. The page builds its sliders from this; nothing else defines a range.
export const PARAMS = [
  ["amount", 0, 100, 1, 100],

  ["camera.exposure", -3, 3, 0.05, 0],                 // stops. Real brightness: more light in the shot
  ["camera.temp", -100, 100, 1, 0],                    // + warmer (orange), - cooler (blue)
  ["camera.tint", -100, 100, 1, 0],                    // + magenta, - green

  ["lens.glow", 0, 100, 1, 0],                         // soft light spilling around bright things
  ["lens.glowSize", 0, 100, 1, 50],
  ["lens.mist", 0, 100, 1, 0],                         // a diffusion filter: haze over everything, gentler contrast
  ["lens.soft", 0, 100, 1, 0],                         // takes the hard digital edge off fine detail
  ["lens.vignette", 0, 100, 1, 0],                     // darker corners
  ["lens.vignetteSize", 0, 100, 1, 50],
  ["lens.fringe", 0, 100, 1, 0],                       // colour fringes toward the edges of the frame
  ["lens.streak", 0, 100, 1, 0],                       // horizontal streaks from bright lights (anamorphic lenses)

  ["film.on", "bool", false],
  ["film.stock", "choice", "500T", STOCKS.map(s => s[0])],
  ["film.format", "choice", "s35", Object.keys(FORMATS)],
  ["film.print", "choice", "classic", PRINTS.map(p => p[0])],   // the print stock the negative is printed on (real ones from data sheets)
  ["film.stops", -5, 4, 0.25, 0],                      // how much light the NEGATIVE got (the lab corrects brightness when film.comp is on)
  ["film.comp", "bool", true],                         // lab prints mid-grey back to normal
  ["film.push", -1, 2, 1, 0],
  ["film.bleach", 0, 1, 0.05, 0],
  ["film.pR", -12, 12, 1, 0], ["film.pG", -12, 12, 1, 0], ["film.pB", -12, 12, 1, 0],
  ["film.dens", -12, 12, 1, 0],
  ["film.grain", 0, 3, 0.05, 1],
  ["film.hal", 0, 3, 0.05, 1],
  ["film.hi", 0, 5, 0.25, 3],                          // highlight recovery: how bright clipped lights really were, in stops
  ["film.weave", 0, 1, 0.05, 0],
  ["film.flicker", 0, 1, 0.05, 0],
  // print wear (owner, 10 Dec, after a 35 mm print scan of Pulp Fiction): what a projected print collects, laid over the finished
  // picture like the print itself. Dust on the print shows dark; dust on the negative was printed through, so it shows white.
  ["film.dust", 0, 1, 0.05, 0],                        // specks: dark (print) and white (negative), new every frame; the slider sets how many, how big, how strong
  ["film.scratch", 0, 1, 0.05, 0],                     // thin vertical lines that run down the reel and wander slowly
  ["film.hair", 0, 1, 0.05, 0],                        // a hair in the gate, growing in from the edge, held for seconds, and loose fibres for one frame
  // light that got in (owner, 10 Dec: processed, not laid on top): extra light on the negative itself, so it goes through
  // the film's curve, halation and grain. Leaks: through the camera body, mostly from the base side (red layer first, so
  // red, then orange, then yellow-white as it grows). Flash: the first frames of a take, while the camera gets up to
  // speed, get more light; the last frames of a roll are fogged from the spool side.
  ["film.leak", 0, 1, 0.05, 0],
  ["film.flash", 0, 1, 0.05, 0],

  ["grade.contrast", -100, 100, 1, 0],
  ["grade.blacks", -100, 100, 1, 0],                   // the darkest point: - deeper, + lifted and milky
  ["grade.shadows", -100, 100, 1, 0],
  ["grade.highlights", -100, 100, 1, 0],
  ["grade.whites", -100, 100, 1, 0],
  ["grade.sat", -100, 100, 1, 0],                      // all colour
  ["grade.vibrance", -100, 100, 1, 0],                 // weak colours more than strong ones, skin protected
  ["grade.mono", 0, 100, 1, 0],                        // black and white amount
  ["grade.monoR", -100, 200, 1, 30], ["grade.monoG", -100, 200, 1, 59], ["grade.monoB", -100, 200, 1, 11],
  ["grade.wheelBalance", -100, 100, 1, 0],             // moves the border between shadows and highlights
  ["grade.twoStrip", 0, 100, 1, 0],                    // two-colour Technicolor: the picture rebuilt from a red and a green record only
  ["grade.noise", 0, 100, 1, 0],                       // video noise of an early digital camera (for looks with no film grain)
  ["grade.skinKeep", 0, 100, 1, 0],                    // keep skin natural: skin's colour comes back toward the source's
  // detail (owner, 9 Dec: "like Resolve"): local contrast on brightness only (ratio, so no colour fringes), in two bands, with
  // big edges soft-limited (no halos) and the tiniest steps left alone (no sharpened noise or blocks). engine.js stage 2c.
  ["detail.mid", -100, 100, 1, 0],                     // Detail, like Resolve's Mid/Detail: + crisper texture, - smoother (skin)
  ["detail.fine", 0, 100, 1, 0],                       // Sharpness: the finest detail, about one pixel

  ["air.on", "bool", true],                            // the eye of the fog and haze layer (off: kept, not shown)
  ["air.fog", 0, 100, 1, 0],                           // fog: thicker with distance when the shot has distances, even otherwise
  ["air.fogStart", 0, 100, 1, 40],                     // where the fog starts, near (0) to far (100)
  ["air.fogWarm", -100, 100, 1, 0],                    // fog colour: - cooler, + warmer
  ["air.haze", 0, 100, 1, 0],                          // haze: a pale veil that grows gently with distance
  // round 3 (docs/PLAN-layers.md): the air works AFTER the film's tone and the grade, BEFORE grain and halation (they lie over
  // it). Fog = picture * exp(-depth * extinction) + fog colour * (1 - exp(-depth * in-scatter)), per colour.
  ["air.height", 0, 100, 1, 0],                        // low fog: thicker low in the frame, thinner above the horizon
  ["air.horizon", 0, 100, 1, 50],                      // where the horizon sits, top (0) to bottom (100)
  ["air.patch", 0, 100, 1, 0],                         // patchy fog: thicker and thinner patches that drift slowly
  ["air.lx", 0, 1, 0.005, 0.5], ["air.ly", 0, 1, 0.005, 0.2],   // the light in the fog, on the picture (top left 0, 0)
  ["air.toLight", 0, 100, 1, 0],                       // the fog gets brighter and warmer toward the light
  ["air.glow", 0, 100, 1, 0],                          // bright lights glow where the fog is thick
  ["air.shafts", 0, 100, 1, 0],                        // rays from the light through the fog
  ["air.rim", 0, 100, 1, 0],                           // backlight: a warm rim of light round a layer (air.rimLayer) in the fog

  // near and far: a grade by distance (needs the distances), with one soft handle between near and far
  ["nf.on", "bool", true],                             // the card's switch
  ["nf.split", 0, 1, 0.005, 0.5],                      // where far begins (0 near .. 1 far)
  ["nf.soft", 0.02, 1, 0.01, 0.3],                     // how soft the change from near to far is
  ["nf.near.exposure", -2, 2, 0.05, 0], ["nf.near.contrast", -100, 100, 1, 0], ["nf.near.sat", -100, 100, 1, 0], ["nf.near.temp", -100, 100, 1, 0], ["nf.near.tint", -100, 100, 1, 0],
  ["nf.far.exposure", -2, 2, 0.05, 0], ["nf.far.contrast", -100, 100, 1, 0], ["nf.far.sat", -100, 100, 1, 0], ["nf.far.temp", -100, 100, 1, 0], ["nf.far.tint", -100, 100, 1, 0],

  // lens blur (depth of field), on linear light after the air and before the lens's glow: things away from the focus distance
  // are blurred, more the farther they are from it. Needs the shot's distances (blur.protect keeps one layer sharp).
  ["blur.on", "bool", true],                           // the card's switch (off: kept, not shown)
  ["blur.amount", 0, 100, 1, 0],                       // how blurred things far from the focus get (100 = 2.5 % of the width)
  ["blur.focus", 0, 1, 0.005, 0.3],                    // the distance that is sharp, 0 near .. 1 far
  ["blur.range", 0, 1, 0.01, 0.1],                     // how deep the sharp zone is
  ["blur.shape", "choice", "round", ["round", "blades", "ring", "oval", "swirl", "cateye"]],   // the shape of out of focus lights
  ["blur.blades", 3, 9, 1, 6],                         // blades: how many sides
  ["blur.round", 0, 100, 1, 0],                        // blades: rounder corners
  ["blur.rot", 0, 180, 1, 0],                          // blades: turn
  ["blur.squeeze", 1, 2, 0.05, 1.5],                   // oval: how tall the ovals are (anamorphic lenses)
  ["blur.swirl", 0, 100, 1, 50],                       // swirl: lights stretch round the centre toward the edges
  ["blur.cat", 0, 100, 1, 50],                         // cat eye: lights toward the edges are cut into lemon shapes
  ["blur.boost", 0, 100, 1, 0],                        // bright points become brighter discs
  ["blur.thresh", 0, 100, 1, 75],                      // how bright a point must be for that
  ["blur.pull", "bool", false],                        // focus pull: the focus moves from blur.focus to blur.focusEnd over the shot
  ["blur.focusEnd", 0, 1, 0.005, 0.8],
  ["blur.pullStart", 0, 100, 1, 0],                    // when the pull starts and ends, in % of the shot
  ["blur.pullEnd", 0, 100, 1, 100],
  ["blur.breathe", -100, 100, 1, 0],                   // lens breathing: the picture zooms a little as the focus moves
  ["blur.distort", -100, 100, 1, 0],                   // + barrel (lines bow out), - pincushion
  // tilt-shift: a sharp band across the picture, blurred above and below it (no distances needed)
  // handheld camera (owner, 10 Dec): the camera itself moving, built from what a person holding it does: breathing (slow drift),
  // body sway, hand tremor and footsteps, plus a little roll. From the frame number, so the same frame always moves the same way.
  // The picture is zoomed just enough to hide the edges. Motion blur from the shutter angle smears each frame along its own move.
  ["cam.on", "bool", true],
  ["cam.amount", 0, 100, 1, 0],                        // how far the camera moves
  ["cam.energy", 0, 100, 1, 40],                       // calm and slow .. nervous and quick
  ["cam.walk", 0, 100, 1, 0],                          // the operator walking: a bob on every step
  ["cam.breath", 0, 100, 1, 50],                       // the slow drift of breathing
  ["cam.roll", 0, 100, 1, 30],                         // the horizon tilting a little
  ["cam.rig", 0, 100, 1, 30],                          // bare hands (0) .. a shoulder rig that steadies the quick shake (100)
  ["cam.shutter", 0, 360, 15, 180],                    // shutter angle: 0 no blur, 180 normal film, 360 the whole frame time
  ["tilt.on", "bool", true],
  ["tilt.amount", 0, 100, 1, 0],
  ["tilt.pos", 0, 100, 1, 55],                         // where the sharp band sits, top (0) to bottom (100)
  ["tilt.width", 0, 100, 1, 20],                       // how tall the sharp band is
  ["tilt.angle", -90, 90, 1, 0],                       // turns the band

  ["lut.amount", 0, 100, 1, 100],                      // how much of the colour table (look.lut.id) is applied
  ["lut.where", "choice", "first", ["first", "last"]], // first = on the untouched source, before the camera stage; last = after the grade

  ["frame.bars", "choice", "none", ["none", "1.19", "1.33", "1.37", "1.66", "1.85", "2.00", "2.39", "2.55"]], // black bars for a narrower or wider picture
];
// A colour table (3D LUT): made by the page from a frame and its edited copy, or opened from a .cube file. The look only
// names it (lut.id); the numbers live in the project (project.luts[id] = {name, size, data}) and are handed to the engine.
// Structured parts and their ranges.
export const WHEEL_RANGE = { h: [0, 360, 1, 0], a: [0, 100, 1, 0], l: [-100, 100, 1, 0] };       // hue of the tint, how much, brighter / darker
export const BAND_RANGE = { h: [-100, 100, 1, 0], s: [-100, 100, 1, 0], l: [-100, 100, 1, 0] };  // shift the colour, its strength, its brightness
export const THING_ADJ = { exposure: [-2, 2, 0.05, 0], contrast: [-100, 100, 1, 0], temp: [-100, 100, 1, 0], tint: [-100, 100, 1, 0], sat: [-100, 100, 1, 0], hue: [-180, 180, 1, 0],
  detail: [-100, 100, 1, 0], sharp: [0, 100, 1, 0] };   // detail / sharp add to the shot's detail.mid / detail.fine inside the layer
export const THING_KEY = { h: [0, 360, 1, 0], hw: [1, 180, 1, 30], s0: [0, 1, 0.01, 0], s1: [0, 1, 0.01, 1], l0: [0, 1, 0.01, 0], l1: [0, 1, 0.01, 1], soft: [0, 1, 0.01, 0.3] };
// An optional oval drawn on the picture; the thing is then only what is inside it (a face = skin inside an oval).
// cx, cy, rx, ry are shares of the picture's width / height, rot in degrees, soft = how gently its edge fades.
export const THING_SHAPE = { cx: [0, 1, 0.001, 0.5], cy: [0, 1, 0.001, 0.5], rx: [0.01, 1, 0.001, 0.25], ry: [0.01, 1, 0.001, 0.25], rot: [-180, 180, 1, 0], soft: [0, 1, 0.01, 0.4] };
export const THING_KINDS = ["skin", "sky", "greens", "key", "area", "mask", "depth"];
// Newer optional part fields. edge: tighter (-1) or looser (+1) around the selection. range: which distances a "By distance"
// part takes, 0 near .. 1 far, soft = how gently it fades. light: a soft light laid on the part (relight): dir = the side the
// light comes from in degrees (0 = from the right, 90 = from above, 180 = from the left), amount = how much brighter the lit
// side gets, dark = how much darker the far side gets, soft = how gently it turns, warm = colour of the light.
// look: the id of another look of this video, used inside the part instead of the shot's look.
export const THING_EDGE = [-1, 1, 0.01, 0];
export const THING_RANGE = { near: [0, 1, 0.01, 0.5], far: [0, 1, 0.01, 1], soft: [0, 1, 0.01, 0.2] };
export const THING_LIGHT = { dir: [0, 359, 1, 150], amount: [0, 100, 1, 0], dark: [0, 100, 1, 0], soft: [0, 100, 1, 50], warm: [-100, 100, 1, 0] };
// film: a layer's own film and lens, as changes from the whole shot's (round 4 of docs/PLAN-layers.md). grain and hal add to
// the shot's film.grain / film.hal (100 = one unit, the shot's usual amount; -100 takes the usual amount away), hi adds to
// film.hi (100 = 3 stops). They work in the film stage, so only with the film on. glow, mist and streak add to the shot's lens
// glow / mist / streak (same scale) and work with the film on or off. Only written when the file has them.
export const THING_FILM = { grain: [-100, 200, 1, 0], hal: [-100, 200, 1, 0], hi: [-100, 100, 1, 0], glow: [0, 100, 1, 0], mist: [0, 100, 1, 0], streak: [0, 100, 1, 0] };
export const FILM_KEYS = ["grain", "hal", "hi"], LENS_KEYS = ["glow", "mist", "streak"];
/** A layer's own film / lens changes in use (each list: the keys that are not 0). */
export const partFilmOn = t => !!(t && t.film && FILM_KEYS.some(k => t.film[k] !== 0));
export const partLensOn = t => !!(t && t.film && LENS_KEYS.some(k => t.film[k] !== 0));
export const MASK_TYPES = ["ai", "depth", "video"];
// Layers (docs/PLAN-layers.md). The parts of a look are adjustment layers: things[0] is applied first (right after the whole
// shot), the last one last; the page lists them the other way round (near on top, "Whole shot" at the bottom).
// parent: the id of an earlier part this one sits inside (its tie inside the man); its selection is then only inside the parent's,
//         and it is hidden when the parent is hidden. A part and everything inside it stay together in the list (a group).
// behind: the id of a clicked part; a "Behind this" layer is everything farther away than that part, without the part itself.
// Effects of the whole shot: look.fx lists the effect cards in the order they are applied (each card is a group of PARAMS with
// its own switch, "<group>.on"). An old file with fog gets its card back automatically.
export const FX_LOOK = { fog: "air", blur: "blur", tilt: "tilt", nearfar: "nf", handheld: "cam" };
export const FX_TYPES = Object.keys(FX_LOOK);
// Effects of one layer: thing.fx = [{type, on, ...its values}], in the order they are applied. Each value of a type:
// [min, max, step, neutral, label, line, low, high]. main: the sliders on the card, more: the ones under "More".
export const PART_FX = {
  // kind (owner, 9 Dec, after Resolve's Radial Blur on the background): lens (out of focus), radial (swirls round a point),
  // zoom (streaks out from a point), directional (smears one way). cx, cy: the point, 0..1 from the top left; angle: the way.
  blur: { name: "Blur this layer", line: "Blurs this layer only: out of focus, swirled, zoomed or smeared one way. The rest stays sharp.",
    params: { amount: [0, 100, 1, 0, "Blur", "How much this layer is blurred.", "sharp", "very soft"],
      boost: [0, 100, 1, 0, "Bright points", "Small bright points in this layer, like lamps or sparkles, become clear discs of light.", "none", "strong"],
      cx: [0, 1, 0.005, 0.5, "Point across", "Where the swirl or zoom is centred, from left to right.", "left", "right"],
      cy: [0, 1, 0.005, 0.5, "Point down", "Where the swirl or zoom is centred, from top to bottom.", "top", "bottom"],
      angle: [0, 180, 1, 0, "Direction", "Which way the smear goes. 0 is sideways, 90 is up and down.", "sideways", "sideways"] },
    kinds: ["lens", "radial", "zoom", "directional"],
    main: ["amount", "boost"], start: { amount: 40 } },
};
export const BLUR_KINDS = {
  lens: ["Lens", "Out of focus, like a lens. Bright points become discs of light."],
  radial: ["Radial", "Swirls round a point you pick, like the camera turning while the picture is taken."],
  zoom: ["Zoom", "Streaks shoot out from a point you pick, like zooming in fast."],
  directional: ["Directional", "Smears one way, like a fast camera move or speed."],
};
export function newPartFx(type) {
  const D = PART_FX[type], f = { type, on: true };
  if (D) { if (D.kinds) f.kind = D.kinds[0]; for (const k in D.params) f[k] = D.params[k][3]; if (D.start) Object.assign(f, D.start); }
  return f;
}
function cleanPartFx(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const f of list) {
    const D = f && PART_FX[f.type]; if (!D || out.some(x => x.type === f.type)) continue;
    const g = newPartFx(f.type); g.on = f.on !== false;
    for (const k in D.params) if (f[k] !== undefined) g[k] = snap(f[k], D.params[k]);
    if (D.kinds && D.kinds.includes(f.kind)) g.kind = f.kind;
    out.push(g);
  }
  return out.length ? out : null;
}
// Starting points for the things the page can find by colour alone (no AI needed). h / hw in OKLCh degrees.
export const THING_PRESETS = {
  skin: { name: "Skin", key: { h: 55, hw: 24, s0: 0.10, s1: 0.75, l0: 0.20, l1: 0.95, soft: 0.35 } },
  sky: { name: "Sky", key: { h: 248, hw: 34, s0: 0.08, s1: 1, l0: 0.30, l1: 1, soft: 0.35 } },
  greens: { name: "Greens", key: { h: 135, hw: 38, s0: 0.10, s1: 1, l0: 0.05, l1: 0.95, soft: 0.35 } },
  key: { name: "Picked colour", key: { h: 0, hw: 20, s0: 0.10, s1: 1, l0: 0, l1: 1, soft: 0.3 } },
  area: { name: "Area", key: null },                   // only the oval (thing.shape), whatever colour is inside it
  mask: { name: "Marked thing", key: null },           // matte comes from a mask video made by the AI (ai.js)
  depth: { name: "Background", key: null },            // matte comes from a depth video made by the AI (ai.js)
};

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const snap = (v, r) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, r[0], r[1]) : r[3]; };
const get = (o, path) => path.split(".").reduce((a, k) => (a == null ? a : a[k]), o);
const set = (o, path, v) => { const ks = path.split("."); let a = o; for (let i = 0; i < ks.length - 1; i++) a = a[ks[i]] = a[ks[i]] || {}; a[ks[ks.length - 1]] = v; };
const straight = () => [[0, 0], [1, 1]];

/** A look that changes nothing. */
export function neutral() {
  const L = { v: VERSION, name: "", grade: { wheels: {}, bands: {}, curves: {} }, lut: { id: "" }, things: [], fx: [] };
  for (const p of PARAMS) set(L, p[0], p[1] === "bool" || p[1] === "choice" ? p[2] : p[4]);
  L.blur.protect = "";                                 // the id of a layer the lens blur keeps sharp ("" none)
  L.air.rimLayer = "";                                 // the id of the layer the backlight goes round ("" none)
  for (const w of WHEELS) L.grade.wheels[w] = { h: 0, a: 0, l: 0 };
  for (const [b] of BANDS) L.grade.bands[b] = { h: 0, s: 0, l: 0 };
  for (const c of CURVES) L.grade.curves[c] = straight();
  return L;
}

/** A thing (a marked part of the picture) with nothing changed inside it yet. */
export function newThing(kind, id) {
  const p = THING_PRESETS[kind] || THING_PRESETS.key, adj = {};
  for (const k in THING_ADJ) adj[k] = THING_ADJ[k][3];
  return { id: id || kind + "-" + Math.abs(hash(kind + JSON.stringify(p) + (id || ""))).toString(36), kind: THING_KINDS.includes(kind) ? kind : "key",
    name: p.name, on: true, invert: false, feather: 0.5, key: p.key ? Object.assign({}, p.key) : null, shape: kind === "area" ? newShape() : null, mask: null, adj };
}
export function newShape() { const s = {}; for (const k in THING_SHAPE) s[k] = THING_SHAPE[k][3]; return s; }
export function newLight() { const s = { on: true }; for (const k in THING_LIGHT) s[k] = THING_LIGHT[k][3]; return s; }
// "Behind this": the band starts just behind the part (a small gap) and runs to the far end, with a narrow soft edge.
export const BEHIND_RANGE = { near: 0.03, far: 1, soft: 0.08 };
export function newRange() { const s = {}; for (const k in THING_RANGE) s[k] = THING_RANGE[k][3]; return s; }
/** True when a part's relight changes anything. */
export const lightOn = t => !!(t && t.on && t.light && t.light.on && (t.light.amount > 0 || t.light.dark > 0 || t.light.warm !== 0));
/** True when a part changes the picture: one of its six changes, a relight, or a look of its own. */
export const thingActive = t => !!(t && t.on && (Object.keys(THING_ADJ).some(k => t.adj[k] !== 0) || lightOn(t) || !!t.look));
function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }

function cleanCurve(pts) {
  if (!Array.isArray(pts)) return straight();
  const out = pts.filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]))
    .map(p => [clamp(+p[0], 0, 1), clamp(+p[1], 0, 1)]).sort((a, b) => a[0] - b[0]).filter((p, i, a) => i === 0 || p[0] - a[i - 1][0] > 1e-4).slice(0, 12);
  return out.length >= 2 ? out : straight();
}

/** Any object (an old file, a partial look from the library, user input) -> a complete, in-range look. Never throws. */
export function normalize(input) {
  const src = input && typeof input === "object" ? input : {}, L = neutral();
  if (typeof src.name === "string") L.name = src.name.slice(0, 120);
  for (const p of PARAMS) {
    const v = get(src, p[0]); if (v === undefined || v === null) continue;
    if (p[1] === "bool") set(L, p[0], !!v);
    else if (p[1] === "choice") { if (p[3].includes(v)) set(L, p[0], v); }
    else set(L, p[0], snap(v, p.slice(1)));
  }
  if (src.lut && typeof src.lut.id === "string") L.lut.id = src.lut.id.slice(0, 80);
  if (src.blur && typeof src.blur.protect === "string") L.blur.protect = src.blur.protect.slice(0, 80);
  if (src.air && typeof src.air.rimLayer === "string") L.air.rimLayer = src.air.rimLayer.slice(0, 80);
  const g = src.grade || {};
  for (const w of WHEELS) { const s = g.wheels && g.wheels[w]; if (s) for (const k in WHEEL_RANGE) if (s[k] !== undefined) L.grade.wheels[w][k] = snap(s[k], WHEEL_RANGE[k]); }
  for (const [b] of BANDS) { const s = g.bands && g.bands[b]; if (s) for (const k in BAND_RANGE) if (s[k] !== undefined) L.grade.bands[b][k] = snap(s[k], BAND_RANGE[k]); }
  for (const c of CURVES) if (g.curves && g.curves[c]) L.grade.curves[c] = cleanCurve(g.curves[c]);
  if (Array.isArray(src.things)) L.things = src.things.slice(0, MAX_THINGS).map((t, i) => {
    const kind = THING_KINDS.includes(t && t.kind) ? t.kind : "key", T = newThing(kind, (t && t.id) || kind + "-" + i);
    if (t && typeof t.name === "string") T.name = t.name.slice(0, 60);
    T.on = !(t && t.on === false); T.invert = !!(t && t.invert); T.feather = snap(t && t.feather, [0, 1, 0.01, 0.5]);
    if (T.key && t && t.key) for (const k in THING_KEY) if (t.key[k] !== undefined) T.key[k] = snap(t.key[k], THING_KEY[k]);
    if (t && t.shape && typeof t.shape === "object") { T.shape = newShape(); for (const k in THING_SHAPE) if (t.shape[k] !== undefined) T.shape[k] = snap(t.shape[k], THING_SHAPE[k]); }
    else if (t && t.shape === null && kind !== "area") T.shape = null;
    if (t && t.mask && typeof t.mask === "object") T.mask = { type: String(t.mask.type || "video").slice(0, 12), ref: String(t.mask.ref || "").slice(0, 80) };
    if (t && t.adj) for (const k in THING_ADJ) if (t.adj[k] !== undefined) T.adj[k] = snap(t.adj[k], THING_ADJ[k]);
    // newer optional fields: only written when the file has them, so old files come back exactly as they were
    if (t && t.edge !== undefined && t.edge !== null) { const e = snap(t.edge, THING_EDGE); if (e !== 0) T.edge = e; }
    if (t && t.range && typeof t.range === "object") { T.range = {}; for (const k in THING_RANGE) T.range[k] = snap(t.range[k] === undefined ? THING_RANGE[k][3] : t.range[k], THING_RANGE[k]); }
    if (t && t.light && typeof t.light === "object") { T.light = newLight(); T.light.on = t.light.on !== false; for (const k in THING_LIGHT) if (t.light[k] !== undefined) T.light[k] = snap(t.light[k], THING_LIGHT[k]); }
    if (t && t.film && typeof t.film === "object") { T.film = {}; for (const k in THING_FILM) T.film[k] = snap(t.film[k] === undefined ? THING_FILM[k][3] : t.film[k], THING_FILM[k]); }
    if (t && typeof t.look === "string" && t.look) T.look = t.look.slice(0, 40);
    if (t && typeof t.parent === "string" && t.parent) T.parent = t.parent.slice(0, 80);
    if (t && typeof t.behind === "string" && t.behind) T.behind = t.behind.slice(0, 80);
    const pfx = cleanPartFx(t && t.fx); if (pfx) T.fx = pfx;
    return T;
  });
  // a part sits inside an EARLIER part only (its parent is applied first); anything else becomes a layer of its own
  const seen = new Set();
  for (const T of L.things) { if (T.parent && !seen.has(T.parent)) delete T.parent; seen.add(T.id); }
  for (const T of L.things) if (T.behind && (T.behind === T.id || !seen.has(T.behind))) delete T.behind;
  if (L.blur.protect && !seen.has(L.blur.protect)) L.blur.protect = "";   // a layer that is gone keeps nothing sharp
  if (L.air.rimLayer && !seen.has(L.air.rimLayer)) L.air.rimLayer = "";
  // effect cards of the whole shot: known types once each, in their order; a group that is in use gets its card back
  const fx = Array.isArray(src.fx) ? src.fx.filter((k, i, a) => FX_TYPES.includes(k) && a.indexOf(k) === i) : [];
  for (const k of FX_TYPES) if (!fx.includes(k) && fxInUse(L, k)) fx.push(k);
  L.fx = fx;
  return L;
}
/** True when an effect group of the whole shot changes anything (its switch aside). */
export function fxInUse(L, type) {
  if (type === "fog") return !!(L.air && (L.air.fog > 0 || L.air.haze > 0));
  if (type === "blur") return !!(L.blur && (L.blur.amount > 0 || L.blur.distort !== 0 || (L.blur.pull && L.blur.breathe !== 0)));
  if (type === "tilt") return !!(L.tilt && L.tilt.amount > 0);
  if (type === "handheld") return !!(L.cam && L.cam.amount > 0);
  if (type === "nearfar") return !!(L.nf && ["near", "far"].some(k => L.nf[k] && Object.values(L.nf[k]).some(v => v !== 0)));
  return false;
}

// ---------- layers: groups (a part and what is inside it), order, removing
/** The ids of a part's parents, nearest first. */
export function ancestors(things, i) {
  const out = [], byId = new Map(things.map(t => [t.id, t])); let t = things[i];
  while (t && t.parent && byId.has(t.parent) && !out.includes(t.parent)) { out.push(t.parent); t = byId.get(t.parent); }
  return out;
}
/** [start, end) of the group of part i: the part and everything inside it, which follows it in the list. */
export function groupOf(things, i) {
  const id = things[i] && things[i].id; let e = i + 1;
  while (e < things.length && ancestors(things, e).includes(id)) e++;
  return [i, e];
}
/** How deep a part sits (0 = a layer of its own, 1 = inside another part, ...). */
export const depthIn = (things, i) => ancestors(things, i).length;
/** A part counts as on when it and every part it sits inside are on. */
export function partOn(things, i) {
  const t = things[i]; if (!t || !t.on) return false;
  const byId = new Map(things.map(x => [x.id, x]));
  return ancestors(things, i).every(id => byId.get(id).on);
}
/** Move the group of part `id` so it is applied just before part `beforeId` (null: last, the top of the list). The group stays
 *  together; a part moved among its brothers keeps its parent, a layer moved among layers stays a layer. Returns a new array. */
export function moveGroup(things, id, beforeId) {
  const i = things.findIndex(t => t.id === id); if (i < 0) return things.slice();
  const [a, b] = groupOf(things, i), grp = things.slice(a, b), rest = things.slice(0, a).concat(things.slice(b));
  let at = beforeId == null ? -1 : rest.findIndex(t => t.id === beforeId);
  if (at < 0) {   // to the top of its own level: after the last member of its parent's group, else the very end
    const p = things[i].parent, pi = p ? rest.findIndex(t => t.id === p) : -1;
    at = pi >= 0 ? groupOf(rest, pi)[1] : rest.length;
  }
  return rest.slice(0, at).concat(grp, rest.slice(at));
}
/** The ids of the parts that sit directly in `parentId` (null: the layers of their own), in the order they are applied. */
export function siblings(things, parentId) {
  return things.filter(t => (t.parent || null) === (parentId || null)).map(t => t.id);
}
/** Put the brothers of one level in a new order (ids in the order they are applied; each keeps everything inside it). */
export function reorderSiblings(things, parentId, ids) {
  const groupById = id => { const i = things.findIndex(t => t.id === id); if (i < 0) return []; const [a, b] = groupOf(things, i); return things.slice(a, b); };
  const now = siblings(things, parentId); if (now.length !== ids.length || !now.every(id => ids.includes(id))) return things.slice();
  const groups = ids.map(groupById).flat();
  if (!parentId) return groups;
  const p = things.findIndex(t => t.id === parentId), [a, b] = groupOf(things, p);
  return things.slice(0, a + 1).concat(groups, things.slice(b));
}
/** Remove part `id` with everything inside it and every "Behind this" layer made from them. Returns a new array. */
export function removeGroup(things, id) {
  const i = things.findIndex(t => t.id === id); if (i < 0) return things.slice();
  const [a, b] = groupOf(things, i), gone = new Set(things.slice(a, b).map(t => t.id));
  for (const t of things) if (t.behind && gone.has(t.behind)) gone.add(t.id);
  return things.filter(t => !gone.has(t.id));
}

export const clone = L => normalize(JSON.parse(JSON.stringify(L)));
/** A partial look (as the library stores them: only what differs) laid over a neutral one. */
export const fromPartial = partial => normalize(partial);
/** Only what differs from neutral: small files, readable diffs, and the list the page shows as "what this look changed". */
export function diff(L) {
  const N = neutral(), X = normalize(L), out = {};
  for (const p of PARAMS) { const a = get(X, p[0]); if (a !== get(N, p[0])) set(out, p[0], a); }
  for (const w of WHEELS) if (X.grade.wheels[w].a !== 0 || X.grade.wheels[w].l !== 0) set(out, "grade.wheels." + w, X.grade.wheels[w]);
  for (const [b] of BANDS) { const s = X.grade.bands[b]; if (s.h || s.s || s.l) set(out, "grade.bands." + b, s); }
  for (const c of CURVES) if (JSON.stringify(X.grade.curves[c]) !== JSON.stringify(straight())) set(out, "grade.curves." + c, X.grade.curves[c]);
  if (X.things.length) out.things = X.things;
  if (X.fx.length) out.fx = X.fx;
  if (X.lut.id) set(out, "lut.id", X.lut.id);
  if (X.blur.protect) set(out, "blur.protect", X.blur.protect);
  if (X.air.rimLayer) set(out, "air.rimLayer", X.air.rimLayer);
  if (X.name) out.name = X.name;
  return out;
}
/** True when a whole stage does nothing, so the engine can skip its passes. stage: lut | camera | lens | film | grade | things */
export function idle(L, stage) {
  if (stage === "film") return !L.film.on;
  if (stage === "lut") return !L.lut.id || L.lut.amount === 0;
  if (stage === "things") return !L.things.some(thingActive);
  if (stage === "air") return !(L.air && L.air.on && (L.air.fog > 0 || L.air.haze > 0));
  if (stage === "light") return !L.things.some(lightOn);
  if (stage === "blur") return !(L.blur && L.blur.on && fxInUse(L, "blur"));
  if (stage === "tilt") return !(L.tilt && L.tilt.on && L.tilt.amount > 0);
  if (stage === "cam") return !(L.cam && L.cam.on && L.cam.amount > 0);
  if (stage === "wear") return !(L.film.on && (L.film.dust > 0 || L.film.scratch > 0 || L.film.hair > 0));
  if (stage === "nf") return !(L.nf && L.nf.on && fxInUse(L, "nearfar"));
  if (stage === "skin") return !(L.grade.skinKeep > 0);
  if (stage === "detail") return !(L.detail && (L.detail.mid !== 0 || L.detail.fine > 0));
  const N = neutral();
  if (stage === "lens") return ["glow", "mist", "soft", "vignette", "fringe", "streak"].every(k => L.lens[k] === 0);
  if (stage === "camera") return JSON.stringify(L.camera) === JSON.stringify(N.camera);
  if (stage === "grade") return JSON.stringify(L.grade) === JSON.stringify(N.grade);
  return false;
}
export { get as getPath, set as setPath };

/** Curve points -> n samples of a smooth curve that never overshoots (monotone cubic). Used by the engine and by the curve editor. */
export function bakeCurve(points, n = 256) {
  const P = cleanCurve(points), k = P.length, xs = P.map(p => p[0]), ys = P.map(p => p[1]), d = [], m = new Array(k).fill(0), out = new Float32Array(n);
  for (let i = 0; i < k - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]));
  m[0] = d[0]; m[k - 1] = d[k - 2];
  for (let i = 1; i < k - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < k - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  for (let j = 0, i = 0; j < n; j++) {
    const x = j / (n - 1);
    if (x <= xs[0]) { out[j] = ys[0]; continue; }
    if (x >= xs[k - 1]) { out[j] = ys[k - 1]; continue; }
    while (i < k - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i], t = (x - xs[i]) / h, t2 = t * t, t3 = t2 * t;
    out[j] = clamp((2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h * m[i + 1], 0, 1);
  }
  return out;
}

// ---------- a project: one clip, cut into shots, one look for all of it or a look per shot
/** shots: [{start, end}] in frames, end exclusive, covering the clip in order. */
export function newProject(clip, shots) {
  const frames = Math.max(1, (clip && clip.frames) | 0);
  const list = (Array.isArray(shots) && shots.length ? shots : [{ start: 0, end: frames }]).map((s, i) => ({ id: "s" + (i + 1), start: s.start | 0, end: s.end | 0, look: null }));
  return { v: VERSION, kind: "crisalida-grade-project", clip: Object.assign({ name: "", frames, fps: 24, width: 0, height: 0, seconds: 0 }, clip || {}), look: neutral(), shots: list, luts: {}, mattes: {}, ai: [] };
}
// ---------- AI layers (owner, 11 Dec): footage the AI redid for a shot (Ripple), kept as a layer over the clip, never in its place.
// ai: [{id, name, path (the file on the hub), start, end (frames of the clip it covers, end not included), on, amount 0..100,
//       mask: a part's id or null (then the whole frame), invert (everywhere but the part), words (what was asked)}]
export const MAX_AI = 8;
export function normalizeAi(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(a => a && typeof a.path === "string" && a.path).slice(0, MAX_AI).map((a, i) => ({
    id: String(a.id || "ai" + i).slice(0, 40), name: String(a.name || "AI " + (i + 1)).slice(0, 60), path: a.path.slice(0, 1000),
    start: Math.max(0, a.start | 0), end: Math.max((a.start | 0) + 1, a.end | 0), on: a.on !== false,
    amount: Math.max(0, Math.min(100, Number.isFinite(+a.amount) ? +a.amount : 100)), mask: typeof a.mask === "string" && a.mask ? a.mask.slice(0, 40) : null,
    invert: !!a.invert, words: String(a.words || "").slice(0, 2000) }));
}
// ---------- masks made by the AI: the project keeps a small map, the pixels live in bundle files on the hub
// mattes: { "m-k3f9a1": {kind: "mask"|"depth", ref: "<sha256 of the bundle>", width, height, frames, clip: {name, frames, width,
// height}, covers: [[s, e], ...], clicks: [{frame, x, y, add}], made: {model, seconds, date}} }. At most MAX_MATTES.
export const MAX_MATTES = 32;
const DIGEST = /^[0-9a-f]{64}$/;
const int = (v, a, b) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a; };
export function normalizeMatte(m) {
  if (!m || typeof m !== "object" || !DIGEST.test(String(m.ref || ""))) return null;
  const c = m.clip && typeof m.clip === "object" ? m.clip : {};
  const out = { kind: m.kind === "depth" ? "depth" : "mask", ref: String(m.ref), width: int(m.width, 0, 16384), height: int(m.height, 0, 16384), frames: int(m.frames, 0, 1e7),
    clip: { name: String(c.name || "").slice(0, 200), frames: int(c.frames, 0, 1e7), width: int(c.width, 0, 16384), height: int(c.height, 0, 16384) },
    covers: (Array.isArray(m.covers) ? m.covers : []).filter(r => Array.isArray(r) && r.length >= 2).slice(0, 400).map(r => [int(r[0], 0, 1e7), int(r[1], 0, 1e7)]).filter(r => r[1] > r[0]),
    clicks: (Array.isArray(m.clicks) ? m.clicks : []).filter(k => k && typeof k === "object").slice(0, 64)
      .map(k => ({ frame: int(k.frame, 0, 1e7), x: clamp(Number(k.x) || 0, 0, 1), y: clamp(Number(k.y) || 0, 0, 1), add: k.add !== false })) };
  if (m.made && typeof m.made === "object") out.made = { model: String(m.made.model || "").slice(0, 80), seconds: Math.max(0, Number(m.made.seconds) || 0), date: String(m.made.date || "").slice(0, 40) };
  return out;
}
/** The mattes map of a project, cleaned (bad entries dropped, at most MAX_MATTES, the newest kept). */
export function normalizeMattes(src) {
  const out = {}; if (!src || typeof src !== "object") return out;
  const keys = Object.keys(src).filter(k => /^m-[A-Za-z0-9_-]{1,40}$/.test(k));
  for (const k of keys.slice(-MAX_MATTES)) { const m = normalizeMatte(src[k]); if (m) out[k] = m; }
  return out;
}
/** Does this mask belong to this clip? A mask made on another clip has no effect (it would sit in the wrong place). */
export function matteFits(m, clip) {
  if (!m || !clip) return false;
  const c = m.clip || {};
  if ((c.frames | 0) !== (clip.frames | 0)) return false;
  if (c.width && clip.width && c.height && clip.height && Math.abs(c.width / c.height - clip.width / clip.height) > 0.01) return false;
  if (c.name && clip.name && c.name !== clip.name) return false;
  return true;
}
export function normalizeProject(input) {
  const src = input && typeof input === "object" ? input : {}, P = newProject(src.clip, src.shots);
  P.mattes = normalizeMattes(src.mattes);
  P.ai = normalizeAi(src.ai);
  P.look = normalize(src.look);
  if (src.luts && typeof src.luts === "object") for (const id of Object.keys(src.luts).slice(0, 16)) { const t = src.luts[id];
    if (t && Number.isInteger(t.size) && t.size >= 2 && t.size <= 65 && typeof t.data === "string") P.luts[id.slice(0, 80)] = { name: String(t.name || "").slice(0, 120), size: t.size, data: t.data }; }
  if (Array.isArray(src.shots)) P.shots.forEach((s, i) => { const o = src.shots[i]; if (o && o.look) s.look = normalize(o.look); if (o && typeof o.name === "string") s.name = o.name.slice(0, 60); });
  return P;
}
/** The shot a frame belongs to (index), and the look that frame gets: the shot's own look, or the project's. */
export function shotAt(P, frame) { const i = P.shots.findIndex(s => frame >= s.start && frame < s.end); return i < 0 ? (frame < 0 ? 0 : P.shots.length - 1) : i; }
export function lookAt(P, frame) { const s = P.shots[shotAt(P, frame)]; return (s && s.look) || P.look; }
