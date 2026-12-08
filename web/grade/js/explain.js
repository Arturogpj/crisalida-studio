// explain.js: the words of the grade tool. What each stage and each control does to the picture, in ordinary words; the
// short list of the simple Tweak tab; one plain sentence for every change (narrate); and the meaning of every trade word the
// expert layer shows (TERMS). Written against the formulas at the top of engine.js. No DOM: it also loads in Node.

import { BANDS, WHEELS, CURVES, FORMATS, STOCKS, bakeCurve } from "./look.js";

export const STAGES = {
  camera: { title: "Camera", line: "Brightness and colour, as if they had been set on the camera when the shot was taken." },
  lens: { title: "Lens", line: "What glass and filters do to light: glow, haze, softness, dark corners, colour fringes, streaks." },
  film: { title: "Film", line: "Runs the picture through real film: the film in the camera, the lab, the copy that is projected, and the grain. Off means a clean digital picture." },
  grade: { title: "Colour and contrast", line: "What a colourist does to the finished picture: contrast, colour, tints for the dark and bright parts, single colours, brightness curves." },
  things: { title: "Parts of the picture", line: "The same kind of changes, but only inside one selected part: skin, sky, greens, a colour you pick, or an oval." },
  lut: { title: "Colour table", line: "A colour table laid on the picture: one made from a frame you edited, or a table file (.cube) from another program." },
  frame: { title: "Frame", line: "Black bars for a wider or narrower picture. The size of the video does not change." },
};

// [label, line, low, high, expert]
const C = (label, line, low = "", high = "", expert = "") => {
  const o = { label, line, low, high }; if (expert) o.expert = expert; return o;
};

export const CONTROLS = {
  "amount": C("Strength", "How much of the whole look is laid over the untouched picture.", "untouched", "the full look"),

  "camera.exposure": C("Brightness", "More or less light in the shot, as if the camera had been set brighter or darker.", "darker", "brighter", "exposure, in stops"),
  "camera.temp": C("Warmth", "Makes the whole picture cooler and bluer, or warmer and more orange.", "cooler, bluer", "warmer, more orange", "colour temperature"),
  "camera.tint": C("Green or pink", "Pushes the whole picture toward green or toward pink.", "greener", "pinker", "tint"),

  "lens.glow": C("Glow", "Soft light spilling out around the bright parts.", "none", "strong glow", "bloom"),
  "lens.glowSize": C("Glow reach", "How far the glow spreads from the bright parts.", "tight", "wide"),
  "lens.mist": C("Haze", "A soft haze over everything, as with a mist filter: gentler contrast, milky blacks, glowing lights.", "clear", "misty", "diffusion filter"),
  "lens.soft": C("Softness", "Takes the hard digital edge off the finest detail, without blurring the shapes.", "sharp", "soft"),
  "lens.vignette": C("Dark corners", "Darkens the corners to pull the eye to the middle.", "none", "dark corners", "vignette"),
  "lens.vignetteSize": C("Corner reach", "How far the dark corners reach into the picture.", "only the corners", "far in"),
  "lens.fringe": C("Colour fringes", "Red and blue edges that grow toward the sides of the frame, like old glass.", "none", "strong fringes", "chromatic aberration"),
  "lens.streak": C("Light streaks", "Long, cool blue streaks across bright lights, as wide-screen lenses make.", "none", "long streaks", "anamorphic flare"),

  "film.on": C("Film", "Runs the picture through a real film simulation: grain, a red glow around lights, and soft bright parts. Off is the clean digital picture.", "", "", "film emulation"),
  "film.stock": C("Film type", "Which film the shot is made on. The number is how sensitive it is (higher: more grain); D is made for daylight, T for lamp light.", "", "", "film stock"),
  "film.format": C("Film size", "How big each frame of film is. Smaller film shows bigger grain and softer detail.", "", "", "gauge / format"),
  "film.stops": C("Light on film", "How much light the film got. With the lab correcting, more light means richer colour and finer grain, not a brighter picture.", "less light", "more light", "negative exposure, in stops"),
  "film.comp": C("Lab corrects brightness", "The lab brings the middle brightness back to normal, so the light on the film changes colour and grain instead of brightness.", "", "", "printer light compensation"),
  "film.push": C("Developing time", "How long the lab develops the film. Longer gives harder contrast, stronger colour and more grain; shorter gives softer contrast and finer grain.", "shorter, softer", "longer, harder", "push / pull processing"),
  "film.bleach": C("Silver kept", "Leaves silver in the film: a black and white picture on top of the colour one. Less colour, harder contrast, heavier blacks.", "none", "silver look", "bleach bypass"),
  "film.pR": C("Print red", "Shifts the whole film print between red and cyan (blue-green), the way film labs set colour.", "redder", "more cyan", "printer light, red"),
  "film.pG": C("Print green", "Shifts the whole film print between green and pink, the way film labs set colour.", "greener", "more pink", "printer light, green"),
  "film.pB": C("Print blue", "Shifts the whole film print between blue and yellow, the way film labs set colour.", "bluer", "more yellow", "printer light, blue"),
  "film.dens": C("Print darkness", "Makes the whole film print darker or lighter without changing its colour, the way film labs set brightness.", "lighter", "darker", "printer density"),
  "film.grain": C("Grain", "How much film grain shows. 1 is what the real film has.", "none", "heavy", "grain"),
  "film.hal": C("Red glow", "The red glow film makes around bright lights. 1 is the real amount.", "none", "strong", "halation"),
  "film.hi": C("Burnt-out parts", "How bright the flat white parts of the shot really were, so the film can fade them softly instead of leaving flat white.", "as they are", "much brighter", "highlight recovery"),
  "film.weave": C("Picture wobble", "The small shake of film moving through a projector.", "steady", "wobbly", "gate weave"),
  "film.flicker": C("Flicker", "Brightness that changes a little every frame, like an old projector.", "steady", "flickering", "flicker"),

  "grade.contrast": C("Contrast", "The gap between dark and bright: more makes darks darker and brights brighter around the middle.", "flatter", "punchier", "contrast"),
  "grade.blacks": C("Darkest parts", "Where black sits: deeper, or lifted and milky.", "deeper", "milky", "black point / lift"),
  "grade.shadows": C("Shadows", "Brightens or darkens only the dark parts.", "darker shadows", "open shadows", "shadows"),
  "grade.highlights": C("Highlights", "Brightens or darkens only the bright parts. Pull it down when bright parts burn out to white.", "pulled down", "pushed up", "highlights"),
  "grade.whites": C("Whitest parts", "Where white sits: dimmer, or brighter.", "dimmer", "brighter", "white point / gain"),
  "grade.sat": C("Colour", "How strong every colour is. All the way down is black and white, all the way up doubles it.", "grey", "double", "saturation"),
  "grade.vibrance": C("Gentle colour", "Lifts weak colours more than strong ones, and goes easy on skin.", "muted", "livelier", "vibrance"),
  "grade.mono": C("Black and white", "How much of the picture turns black and white.", "colour", "black and white", "monochrome"),
  "grade.monoR": C("Red things", "How bright red things (lips, skin, brick) come out in black and white.", "darker", "brighter", "channel mix, red"),
  "grade.monoG": C("Green things", "How bright green things (leaves, grass) come out in black and white.", "darker", "brighter", "channel mix, green"),
  "grade.monoB": C("Blue things", "How bright blue things (sky, water) come out in black and white.", "darker", "brighter", "channel mix, blue"),
  "grade.wheelBalance": C("Tint border", "Moves where the shadow tint stops and the bright tint starts.", "more shadow", "more bright", "wheel balance / pivot"),
  "grade.twoStrip": C("Two-colour film", "Rebuilds the picture from red and green only, like the first colour films: no true blue, purple or yellow; skies and grass turn turquoise.", "none", "full", "two-strip Technicolor"),
  "grade.noise": C("Video noise", "Fine moving noise, like an early digital camera at night, more in the dark parts.", "clean", "noisy", "sensor noise"),

  "lut.id": C("Colour table", "Which colour table is used.", "", "", "LUT"),
  "lut.amount": C("Table strength", "How much of the colour table is applied.", "none", "full", "LUT mix"),
  "lut.where": C("Table order", "First: on the untouched picture, before everything else. Last: after everything else.", "", "", "LUT position"),
  "frame.bars": C("Black bars", "Black bars for a wider or narrower picture. The size of the video does not change.", "", "", "aspect ratio"),

  // ---- colour wheels (three ranges) : generic entries, then one per range below
  "grade.wheels.<w>.h": C("Tint colour", "Which colour this range of brightness is tinted toward.", "", "", "hue"),
  "grade.wheels.<w>.a": C("Tint amount", "How strong the tint is in this range.", "none", "strong", "colour offset"),
  "grade.wheels.<w>.l": C("Brighter or darker", "Brighter or darker for this range only.", "darker", "brighter", "luminance"),
  // ---- colour bands
  "grade.bands.<band>.h": C("Shift", "Moves this colour toward one of its neighbours.", "", "", "hue shift"),
  "grade.bands.<band>.s": C("Strength", "How strong this colour is. All the way down turns it grey.", "grey", "double", "saturation"),
  "grade.bands.<band>.l": C("Brightness", "How bright things of this colour are.", "darker", "brighter", "luminance"),
  // ---- curves
  "grade.curves.<c>": C("Curve", "Drag points to change how each brightness comes out: up is brighter, down is darker.", "", "", "curve"),

  // ---- things (a selected part of the picture)
  "things.on": C("On", "Switches this part's changes on or off.", "", ""),
  "things.name": C("Name", "What this part is called in the list.", "", ""),
  "things.adj.exposure": C("Brightness", "More or less light, only in this part.", "darker", "brighter", "exposure, in stops"),
  "things.adj.contrast": C("Contrast", "More or less contrast, only in this part.", "flatter", "punchier", "contrast"),
  "things.adj.temp": C("Warmth", "Cooler or warmer, only in this part.", "cooler", "warmer", "colour temperature"),
  "things.adj.tint": C("Green or pink", "Toward green or pink, only in this part.", "greener", "pinker", "tint"),
  "things.adj.sat": C("Colour", "Stronger or weaker colour, only in this part.", "grey", "stronger", "saturation"),
  "things.adj.hue": C("Change the colour", "Turns the colour itself to another one, only in this part.", "one way", "the other way", "hue rotation"),
  "things.key.h": C("Which colour", "The colour that is selected.", "", "", "key hue"),
  "things.key.hw": C("How many colours", "How wide a range of colours around it is selected.", "only that colour", "many colours", "hue width"),
  "things.key.s0": C("Weakest colour", "Leaves out colours weaker than this, like greys.", "include greys", "only strong colours", "saturation low"),
  "things.key.s1": C("Strongest colour", "Leaves out colours stronger than this.", "only weak colours", "include strong colours", "saturation high"),
  "things.key.l0": C("Darkest", "Leaves out parts darker than this.", "include dark parts", "only bright parts", "luminance low"),
  "things.key.l1": C("Brightest", "Leaves out parts brighter than this.", "only dark parts", "include bright parts", "luminance high"),
  "things.key.soft": C("Soft edge", "How gently the selection fades at its border.", "hard", "soft", "key softness"),
  "things.shape": C("Oval", "Limits the selection to an oval you place on the picture. Skin inside an oval is one face.", "", "", "power window"),
  "things.shape.cx": C("Across", "Where the oval sits, left to right.", "left", "right"),
  "things.shape.cy": C("Down", "Where the oval sits, top to bottom.", "top", "bottom"),
  "things.shape.rx": C("Width", "How wide the oval is.", "narrow", "wide"),
  "things.shape.ry": C("Height", "How tall the oval is.", "short", "tall"),
  "things.shape.rot": C("Turn", "Turns the oval.", "left", "right"),
  "things.shape.soft": C("Oval edge", "How gently the oval fades at its edge.", "hard", "soft"),
  "things.feather": C("Smooth the edge", "Blurs the selection so the change blends in.", "sharp", "smooth", "feather"),
  "things.invert": C("Everything else", "Changes everything except the selection.", "", "", "invert matte"),
};

// names of the parts, for labels and sentences
const RANGE = { shadows: ["Shadows", "the shadows"], mids: ["Middle tones", "the middle tones"], highs: ["Bright parts", "the bright parts"] };
const BAND = {
  red: ["Reds", "reds"], orange: ["Oranges and skin", "oranges and skin"], yellow: ["Yellows", "yellows"], green: ["Greens", "greens"],
  aqua: ["Turquoise", "turquoise"], blue: ["Blues", "blues"], purple: ["Purples", "purples"], magenta: ["Pinks", "pinks"],
};
const CURVE = { m: ["Curve, all", "the whole picture"], r: ["Curve, red", "the red"], g: ["Curve, green", "the green"], b: ["Curve, blue", "the blue"] };

for (const w of WHEELS) {
  const [Name, r] = RANGE[w], G = k => CONTROLS["grade.wheels.<w>." + k];
  CONTROLS[`grade.wheels.${w}.h`] = C(Name + ": tint colour", `Which colour ${r} are tinted toward.`, "", "", G("h").expert);
  CONTROLS[`grade.wheels.${w}.a`] = C(Name + ": tint amount", `How strong the tint is in ${r}.`, "none", "strong", G("a").expert);
  CONTROLS[`grade.wheels.${w}.l`] = C(Name + ": brighter or darker", `Makes ${r} brighter or darker, and nothing else.`, "darker", "brighter", G("l").expert);
}
for (const [b] of BANDS) {
  const i = BANDS.findIndex(x => x[0] === b), prev = BANDS[(i + BANDS.length - 1) % BANDS.length][0], next = BANDS[(i + 1) % BANDS.length][0];
  CONTROLS[`grade.bands.${b}.h`] = C(BAND[b][0] + ": shift", `Moves ${BAND[b][1]} toward ${BAND[prev][1]} or toward ${BAND[next][1]}.`, "toward " + BAND[prev][1], "toward " + BAND[next][1], "hue shift");
  CONTROLS[`grade.bands.${b}.s`] = C(BAND[b][0] + ": strength", `How strong ${BAND[b][1]} are. All the way down turns them grey.`, "grey", "double", "saturation");
  CONTROLS[`grade.bands.${b}.l`] = C(BAND[b][0] + ": brightness", `How bright ${BAND[b][1]} are.`, "darker", "brighter", "luminance");
}
for (const c of CURVES) CONTROLS["grade.curves." + c] = C(CURVE[c][0], `Drag points to change how each brightness of ${CURVE[c][1]} comes out: up is brighter${c === "m" ? "" : " (more of that colour)"}, down darker.`, "", "", "curve");

/** The short list of the simple Tweak tab, in order. */
export const SIMPLE = ["camera.exposure", "camera.temp", "camera.tint", "grade.contrast", "grade.blacks", "grade.sat", "grade.vibrance", "lens.glow", "lens.vignette", "amount"];

// ---------------------------------------------------------------------------------------------- narrate
const num = v => (typeof v === "number" && Number.isFinite(v) ? v : Number(v));
const filmOn = look => !!(look && look.film && look.film.on);
const fmt = (v, d = 0) => { const n = num(v); return Number.isFinite(n) ? (Math.round(n * 10 ** d) / 10 ** d).toString() : String(v); };
const stopWord = n => (Math.abs(n) === 1 ? "stop" : "stops");

/** A plain colour name for an OKLCh hue in degrees (the hue the wheels and the selection use). */
export function hueName(h) {
  h = ((num(h) % 360) + 360) % 360;
  const names = [[12, "pink-red"], [42, "red"], [70, "orange"], [92, "amber"], [118, "yellow"], [135, "yellow-green"], [160, "green"],
    [185, "teal"], [215, "turquoise"], [240, "sky blue"], [280, "blue"], [318, "purple"], [350, "magenta"], [360, "pink-red"]];
  for (const [end, n] of names) if (h < end) return n;
  return "pink-red";
}

const FILM_OFF = " Film is off, so you will see this once Film is on.";

function more(from, to) { const a = num(from), b = num(to); return Number.isFinite(a) && Number.isFinite(b) ? Math.sign(b - a) : 0; }

const SIMPLE_SENTENCES = {
  "lens.glow": ["Less glow around the bright parts.", "More soft light spills out around the bright parts."],
  "lens.glowSize": ["The glow stays closer to the lights.", "The glow spreads further from the lights."],
  "lens.mist": ["Clearer: less haze, firmer contrast.", "Hazier, like a mist filter: gentler contrast, milky blacks, glowing lights."],
  "lens.soft": ["Sharper: the finest detail is crisp again.", "Softer: the hard digital edge is taken off the finest detail."],
  "lens.vignette": ["Lighter corners.", "Darker corners, so the eye goes to the middle."],
  "lens.vignetteSize": ["The dark corners stay closer to the corners.", "The dark corners reach further into the picture."],
  "lens.fringe": ["Fewer colour fringes at the edges.", "Red and blue fringes grow toward the edges of the frame, like old glass."],
  "lens.streak": ["Shorter streaks from the lights.", "Longer blue streaks across bright lights, like wide-screen lenses."],
  "grade.contrast": ["Flatter: darks and brights move closer together.", "Punchier: darks get darker and brights brighter."],
  "grade.blacks": ["Deeper, heavier blacks.", "Lifted, milky blacks, like old film or haze."],
  "grade.shadows": ["Darker shadows; the bright parts stay as they were.", "Shadows opened up; the bright parts stay as they were."],
  "grade.highlights": ["Calmer bright parts; the shadows stay as they were.", "Brighter bright parts; the shadows stay as they were."],
  "grade.whites": ["The whitest parts are dimmer.", "The whitest parts are brighter."],
  "grade.sat": ["Less colour everywhere.", "Stronger colour everywhere."],
  "grade.vibrance": ["Weak colours are calmer; strong colours and skin hardly change.", "Weak colours come alive; strong colours and skin hardly change."],
  "grade.noise": ["Less video noise.", "More fine video noise, mostly in the dark parts, moving every frame."],
  "grade.wheelBalance": ["The shadow tint now reaches less far up.", "The shadow tint now reaches further up."],
  "film.grain": ["Less grain.", "More grain."],
  "film.hal": ["Less red glow around the bright lights.", "More red glow around the bright lights, as film makes it (the light bounces inside the film)."],
  "film.hi": ["Burnt-out parts are left as they are.", "Burnt-out parts are rebuilt brighter, so the film fades them softly instead of leaving flat white."],
  "film.weave": ["The picture is steadier.", "The picture wobbles more, like film in a projector."],
  "film.flicker": ["Steadier brightness.", "More flicker from frame to frame, like an old projector."],
  "lut.amount": ["Less of the colour table.", "More of the colour table."],
};

/**
 * One plain sentence about what just changed on the picture, or "".
 * path: a look path ("camera.temp", "grade.wheels.shadows.a", "things.adj.sat"; a thing's index may be left in).
 */
export function narrate(path, from, to, look) {
  path = String(path || "").replace(/^things\.\d+\./, "things.");
  if (from === to && typeof to !== "object") return "";
  const d = more(from, to), v = num(to), fo = filmOn(look);
  const film = s => (fo ? s : s + FILM_OFF);

  switch (path) {
    case "amount":
      if (v <= 0) return "The look is switched off: this is the untouched picture.";
      if (v >= 100) return "The whole look is on.";
      return `Now ${fmt(v)}% of the look is laid over the untouched picture.`;
    case "camera.exposure":
      if (d > 0) return fo ? "Brighter, as if more light reached the camera. With Film on, the brightest parts fade softly instead of turning flat white." : "Brighter, as if more light reached the camera.";
      if (d < 0) return "Darker, as if less light reached the camera.";
      return "";
    case "camera.temp": return d > 0 ? (v > 0 ? "Warmer: the whole picture leans orange." : "Less cool: the blue cast is weaker.") : d < 0 ? (v < 0 ? "Cooler: the whole picture leans blue." : "Less warm: the orange cast is weaker.") : "";
    case "camera.tint": return d > 0 ? (v > 0 ? "Pinker: the whole picture leans magenta." : "Less green.") : d < 0 ? (v < 0 ? "Greener: the whole picture leans green." : "Less pink.") : "";
    case "film.on":
      return to ? "Film is on: the picture now goes through real film, with its grain, the red glow around lights and soft bright parts." : "Film is off: the clean digital picture again, with no grain.";
    case "film.comp":
      return film(to ? "The lab now brings the middle brightness back to normal, so the light on the film changes colour and grain, not brightness."
        : "The lab no longer corrects: now the light on the film makes the whole picture brighter or darker.");
    case "film.stops": {
      if (!d) return "";
      const comp = !(look && look.film && look.film.comp === false);
      let s;
      if (comp) s = d > 0 ? "The film got more light and the lab printed it back to normal, so colours get richer and grain finer, not brighter."
        : "The film got less light and the lab printed it back up to normal, so blacks turn grey and grain grows, but the brightness stays.";
      else s = d > 0 ? "The film got more light and nothing corrects it, so the whole picture gets brighter." : "The film got less light and nothing corrects it, so the whole picture gets darker.";
      return film(s);
    }
    case "film.push":
      return film(v > 0 ? `Developed ${v > 1 ? "much " : ""}longer in the lab: harder contrast, stronger colour, more grain.`
        : v < 0 ? "Developed for a shorter time: softer contrast and finer grain." : "Developed for the normal time.");
    case "film.bleach":
      return film(d > 0 ? "More silver left in the film: less colour, harder contrast, heavier blacks." : d < 0 ? "Less silver left in the film: colour comes back, contrast softens." : "");
    case "film.pR": return film(d > 0 ? "The film print turns more cyan (blue-green)." : d < 0 ? "The film print turns redder." : "");
    case "film.pG": return film(d > 0 ? "The film print turns more pink." : d < 0 ? "The film print turns greener." : "");
    case "film.pB": return film(d > 0 ? "The film print turns more yellow." : d < 0 ? "The film print turns bluer." : "");
    case "film.dens": return film(d > 0 ? "The film print is darker." : d < 0 ? "The film print is lighter." : "");
    case "film.stock": {
      const label = (STOCKS.find(s => s[0] === to) || [to, to])[1];
      return film(`Now on ${label}: ${TERMS[label] || TERMS[to] || "another kind of film."}`);
    }
    case "film.format": {
      const f = FORMATS[to];
      if (!f) return "";
      const fromF = FORMATS[from];
      const bigger = fromF ? (f[1] > fromF[1] ? " Bigger film: finer grain, calmer picture." : f[1] < fromF[1] ? " Smaller film: bigger grain, softer detail." : "") : "";
      return film(`Now on ${f[0]}, a frame about ${fmt(f[1], 1)} mm wide.${bigger}`);
    }
    case "grade.mono": return v >= 100 ? "Fully black and white." : v <= 0 ? "Full colour again." : d > 0 ? "More black and white." : "More colour comes back.";
    case "grade.monoR": case "grade.monoG": case "grade.monoB": {
      const what = { R: "Red things (lips, skin, brick)", G: "Green things (leaves, grass)", B: "Blue things (sky, water)" }[path.slice(-1)];
      const s = d > 0 ? `${what} come out brighter in black and white.` : d < 0 ? `${what} come out darker in black and white.` : "";
      return s && look && look.grade && !look.grade.mono ? s + " Black and white is at 0, so you will see this once it is turned up." : s;
    }
    case "grade.twoStrip": return d > 0 ? "More like the first colour films: blues, purples and yellows fade, skies and grass turn turquoise, skin stays." : d < 0 ? "Less of the two-colour film look." : "";
    case "lut.where": return to === "last" ? "The colour table now comes last, after everything else." : "The colour table now comes first, on the untouched picture.";
    case "lut.id": return to ? "A colour table is now used." : "No colour table now.";
    case "frame.bars": return to === "none" ? "No black bars." : `Black bars for a ${to} to 1 picture${num(to) > 1.78 ? ": wider, like cinema" : num(to) < 1.7 ? ": narrower, like old film" : ""}.`;
    case "things.on": return to ? "This part's changes are on." : "This part's changes are off.";
    case "things.invert": return to ? "Now everything except the selection is changed." : "Now only the selection is changed.";
    case "things.feather": return d > 0 ? "The edge of the selection is smoother, so the change blends in." : d < 0 ? "The edge of the selection is sharper." : "";
    case "things.shape": return to ? "The selection is now limited to an oval." : "The oval is gone: the whole picture can be selected.";
  }

  if (SIMPLE_SENTENCES[path]) {
    const s = d > 0 ? SIMPLE_SENTENCES[path][1] : d < 0 ? SIMPLE_SENTENCES[path][0] : "";
    return path.startsWith("film.") ? (s ? film(s) : "") : s;
  }

  let m;
  if ((m = /^grade\.wheels\.(shadows|mids|highs)\.([hal])$/.exec(path))) {
    const r = RANGE[m[1]][1], cap = r[0].toUpperCase() + r.slice(1), wh = look && look.grade && look.grade.wheels && look.grade.wheels[m[1]];
    if (m[2] === "h") return `${cap} are now tinted toward ${hueName(to)}${wh && !wh.a ? " (raise the amount to see it)" : ""}.`;
    if (m[2] === "a") return v <= 0 ? `No tint in ${r} now.` : d > 0 ? `A stronger ${hueName(wh ? wh.h : 0)} tint in ${r}.` : `A weaker ${hueName(wh ? wh.h : 0)} tint in ${r}.`;
    return d > 0 ? `${cap} are brighter.` : d < 0 ? `${cap} are darker.` : "";
  }
  if ((m = /^grade\.bands\.(\w+)\.([hsl])$/.exec(path)) && BAND[m[1]]) {
    const i = BANDS.findIndex(x => x[0] === m[1]), cap = BAND[m[1]][0];
    if (m[2] === "h") {
      if (!v) return `${cap} are back to their own colour.`;
      const toward = v > 0 ? BANDS[(i + 1) % BANDS.length][0] : BANDS[(i + BANDS.length - 1) % BANDS.length][0];
      return `${cap} shift toward ${BAND[toward][1]}.`;
    }
    if (m[2] === "s") return v <= -100 ? `${cap} are grey now; other colours stay.` : d > 0 ? `${cap} are stronger; other colours stay.` : d < 0 ? `${cap} are weaker; other colours stay.` : "";
    return d > 0 ? `${cap} are brighter.` : d < 0 ? `${cap} are darker.` : "";
  }
  if ((m = /^grade\.curves\.([mrgb])$/.exec(path))) {
    const at = (pts, x) => { const c = bakeCurve(pts, 256); return c[Math.round(x * 255)]; };
    let a, b, lo, hi;
    try { a = at(from, 0.5); b = at(to, 0.5); lo = at(to, 0.2) - at(from, 0.2); hi = at(to, 0.8) - at(from, 0.8); } catch (e) { return "The curve changed."; }
    const who = { m: "The middle tones", r: "Reds in the middle tones", g: "Greens in the middle tones", b: "Blues in the middle tones" }[m[1]];
    if (m[1] === "m" && lo < -0.01 && hi > 0.01) return "More contrast: the darks went down and the brights went up.";
    if (m[1] === "m" && lo > 0.01 && hi < -0.01) return "Less contrast: the darks went up and the brights went down.";
    if (b - a > 0.005) return `${who} came out brighter.`;
    if (b - a < -0.005) return `${who} came out darker.`;
    return m[1] === "m" ? "The curve changed the darkest or brightest parts." : `The ${CURVE[m[1]][1]} curve changed the darkest or brightest parts.`;
  }
  if ((m = /^things\.adj\.(\w+)$/.exec(path))) {
    const k = m[1];
    if (k === "hue") return v === 0 ? "Only in this part: the colour is back to its own." : `Only in this part: the colour is turned ${fmt(Math.abs(v))} degrees ${v > 0 ? "one way" : "the other way"}.`;
    const words = { exposure: ["darker", "brighter"], contrast: ["flatter", "punchier"], temp: ["cooler", "warmer"], tint: ["greener", "pinker"], sat: ["less colour", "stronger colour"] }[k];
    if (!words || !d) return "";
    return `Only in this part: ${d > 0 ? words[1] : words[0]}.`;
  }
  if ((m = /^things\.key\.(\w+)$/.exec(path))) {
    const k = m[1];
    if (k === "h") return `The selection now looks for ${hueName(to)}.`;
    if (k === "hw") return d > 0 ? "The selection takes a wider range of colours." : "The selection takes a narrower range of colours.";
    if (k === "soft") return d > 0 ? "The selection fades more gently." : "The selection has a harder edge.";
    if (k === "s0") return d > 0 ? "Weaker colours are left out of the selection." : "Weaker colours are let into the selection.";
    if (k === "s1") return d > 0 ? "Stronger colours are let into the selection." : "Stronger colours are left out of the selection.";
    if (k === "l0") return d > 0 ? "Darker parts are left out of the selection." : "Darker parts are let into the selection.";
    if (k === "l1") return d > 0 ? "Brighter parts are let into the selection." : "Brighter parts are left out of the selection.";
  }
  if ((m = /^things\.shape\.(\w+)$/.exec(path))) {
    const s = { cx: ["The oval moved left.", "The oval moved right."], cy: ["The oval moved up.", "The oval moved down."], rx: ["The oval is narrower.", "The oval is wider."],
      ry: ["The oval is shorter.", "The oval is taller."], rot: ["The oval turned.", "The oval turned."], soft: ["The oval has a harder edge.", "The oval fades more gently."] }[m[1]];
    return s && d ? s[d > 0 ? 1 : 0] : "";
  }

  // anything else: the control's own words
  const c = CONTROLS[path];
  if (c && d && (c.low || c.high)) return `${c.label}: ${d > 0 ? c.high : c.low}.`;
  return "";
}

// ---------------------------------------------------------------------------------------------- trade words
/** The plain meaning of every trade word the expert layer shows. One line each. */
export const TERMS = {
  // film types
  "50D": "A slow daylight film: needs a lot of light, has the finest grain.",
  "250D": "An all-round daylight film: low grain, very forgiving in bright light.",
  "200T": "A film for lamp-lit scenes, with tighter grain and a bit more contrast than 500T.",
  "500T": "The fast film for lamp light and night: visible, lively grain and soft skin.",
  "500T no rem-jet": "The 500T night film with its black backing taken off, so every bright light gets a red halo.",
  "500T_noremjet": "The 500T night film with its black backing taken off, so every bright light gets a red halo.",
  "D": "Daylight film: made so that daylight looks white.",
  "T": "Tungsten film: made so that ordinary lamp light (tungsten bulbs) looks white instead of orange.",
  "ISO": "How sensitive a film or camera is to light. Higher needs less light but shows more grain.",
  "stop": "One step of light: one stop more is twice the light, one stop less is half.",
  "stops": "Steps of light: each stop doubles or halves the light.",
  // sizes
  "Super 8": "Home-movie film, each frame under 6 mm wide: big grain, soft detail.",
  "Super 16": "Small film, each frame about 12.5 mm wide: visible grain, used for indie and documentary films.",
  "Super 35": "The usual size for cinema, each frame about 25 mm wide.",
  "VistaVision": "35 mm film run sideways so each frame is about twice as big: finer grain.",
  "65 mm": "Large film, each frame about 52 mm wide: very fine grain, rich detail.",
  "65mm 5-perf": "Large film, each frame about 52 mm wide: very fine grain, rich detail.",
  "IMAX": "The biggest film, each frame about 70 mm wide, run sideways: grain almost disappears.",
  "IMAX 15/70": "The biggest film, each frame about 70 mm wide, run sideways: grain almost disappears.",
  "16mm": "Small film; see Super 16.",
  "35mm": "The usual cinema film; see Super 35.",
  // lab
  "negative": "The film that was in the camera: dark where the scene was bright, with colours reversed. Nobody watches it.",
  "print": "The positive copy made from the negative, the one that was projected. It sets the blacks and the contrast.",
  "push": "Developing film longer than normal, to make up for too little light: more contrast, colour and grain.",
  "pull": "Developing film for a shorter time than normal: softer contrast and finer grain.",
  "push / pull": "Developing film longer (push: harder, grainier) or shorter (pull: softer, finer) than normal.",
  "bleach bypass": "Skipping the lab step that washes the silver out, so a black and white picture stays on top of the colour: less colour, harder contrast.",
  "ENR": "A lab process that keeps some silver in the print, like bleach bypass, in a controlled amount (Technicolor's name).",
  "CCE": "Deluxe's name for a silver-keeping process like bleach bypass: deep blacks, less colour.",
  "ACE": "Deluxe's adjustable silver-keeping process, like bleach bypass.",
  "skip bleach": "Another name for bleach bypass.",
  "silver retention": "Leaving some silver in the film: less colour, harder contrast, heavier blacks.",
  "flashing": "Giving film a little even light before or after the shot: greys the blacks and softens contrast.",
  "printer lights": "The red, green and blue lights a lab shines through the negative to make the print: how the film-era colourist set colour and brightness.",
  "printer point": "One small step of a printer light. More red light gives a more cyan print, more green a more pink one, more blue a more yellow one.",
  "density": "How dark the film is. In printing: all three printer lights together, so a darker or lighter print.",
  "colour timing": "Colour correction in the film lab, done with the printer lights.",
  "halation": "The red-orange glow around bright lights: light passes through the film, bounces off the back and comes back into the red layer.",
  "rem-jet": "The black backing on cinema film that stops light bouncing inside it. Without it, halation is much stronger.",
  "gate weave": "The small shake of film moving through the camera or projector.",
  "grain": "The tiny specks film is made of. Small film and fast film show bigger grain.",
  "highlight recovery": "Guessing how bright the burnt-out parts of a digital picture really were, so film can fade them softly.",
  "shoulder": "How film fades the brightest parts gently instead of cutting them to flat white.",
  "mid grey": "The middle brightness, halfway between black and white to the eye. Labs and colourists set everything around it.",
  "cross-processing": "Developing film in the chemistry meant for another kind: hard contrast and strange, strong colour.",
  "slide film": "Film that gives a positive picture directly (like Ektachrome): strong colour, hard contrast.",
  "Ektachrome": "Kodak's slide film: strong colour; developed the wrong way it gives harsh, odd colour.",
  "85 filter": "An orange filter that lets lamp-light (T) film be used in daylight. Without it, daylight comes out blue.",
  "two-strip Technicolor": "The first colour films, made from a red and a green record only: no true blue, purple or yellow.",
  "three-strip Technicolor": "Classic Hollywood colour of the 30s to 50s, from three separate records printed with dyes: dense, rich colour.",
  "orthochromatic": "Old black and white film that could not see red: lips and skin come out dark, skies bright.",
  "panchromatic": "Black and white film that sees all colours, as almost all film does today.",
  // grading
  "grade": "Changing the colour and contrast of the finished picture.",
  "colourist": "The person who grades a film: sets its colour and contrast, shot by shot.",
  "DI": "Digital intermediate: the film is scanned, graded on a computer, then put back on film or delivered digitally.",
  "LUT": "A colour table: a list that says which colour becomes which. Laid on the picture in one step.",
  ".cube": "The usual file for a colour table (LUT). Most editing programs open it.",
  "waveform": "A graph of brightness across the picture: left to right as in the picture, dark at the bottom, bright at the top.",
  "parade": "The waveform drawn three times, once for red, green and blue, side by side.",
  "vectorscope": "A circle that shows the colours: the further from the middle, the stronger; the direction is the colour. The line marks skin.",
  "histogram": "A graph of how many pixels have each brightness, dark on the left, bright on the right.",
  "skin line": "The line on the vectorscope where skin of every colour falls.",
  "saturation": "How strong colours are.",
  "hue": "Which colour something is: red, orange, green, blue.",
  "vibrance": "A gentle saturation that lifts weak colours more than strong ones and goes easy on skin.",
  "exposure": "How much light: brighter or darker.",
  "white balance": "Which light counts as white: sets the picture warmer or cooler.",
  "colour temperature": "How warm or cold light is, in kelvin (K): candles are low and orange, sky is high and blue.",
  "K": "Kelvin, the unit of colour temperature: lower is warmer and more orange, higher is cooler and bluer.",
  "lift": "The darkest parts of the picture, and the control that raises or lowers them.",
  "gain": "The brightest parts of the picture, and the control that raises or lowers them.",
  "black point": "Where the darkest part of the picture sits.",
  "white point": "Where the brightest part of the picture sits.",
  "curve": "A line that says how each brightness comes out: up is brighter, down is darker.",
  "channel mix": "How much of the red, green and blue goes into a black and white picture, like a coloured filter on black and white film.",
  "matte": "A black and white picture that marks which part is selected: white is in, black is out.",
  "key": "Selecting part of the picture by its colour.",
  "power window": "A shape on the picture, like an oval, that limits a change to that area.",
  "feather": "Blurring the edge of a selection so a change blends in.",
  "day for night": "Shooting in daylight and darkening the picture afterwards so it looks like night.",
  "magic hour": "The short time around sunrise and sunset when light is low, warm and soft.",
  "bloom": "A soft glow spreading from bright parts of the picture.",
  "diffusion filter": "A filter in front of the lens that spreads light: softer contrast, glowing lights.",
  "vignette": "Darker corners.",
  "chromatic aberration": "Colour fringes at edges, from glass bending colours by different amounts.",
  "anamorphic": "Lenses that squeeze a wide picture onto the film: very wide frames, oval highlights, long horizontal streaks.",
  "aspect ratio": "The shape of the picture: its width divided by its height (2.39 is wide cinema, 1.33 almost square).",
  "noise": "Fine moving specks from a digital camera, worst in the dark.",
  // the trade name under each expert control (CONTROLS[...].expert), so every one has its plain line
  "exposure, in stops": "How much light, counted in stops: each stop doubles or halves it.",
  "tint": "The green to magenta balance of the light, the other half of white balance.",
  "anamorphic flare": "The long horizontal streaks that wide-screen (anamorphic) lenses draw across bright lights.",
  "film emulation": "Making a digital picture behave like film: its colour, its grain, its soft bright parts.",
  "film stock": "The kind of film: how sensitive it is, which light it is made for, how it draws colour and grain.",
  "gauge / format": "The size of the film frame. Smaller frames are enlarged more, so their grain looks bigger.",
  "negative exposure, in stops": "How much light the camera film got, in stops, before the lab printed it.",
  "printer light compensation": "The lab sets its printing lights so mid grey comes out normal, whatever light the film got.",
  "push / pull processing": "Developing film longer (push: harder, grainier) or shorter (pull: softer, finer) than normal.",
  "printer light, red": "The red printing light. More of it gives a more cyan print, less a redder one.",
  "printer light, green": "The green printing light. More of it gives a more pink print, less a greener one.",
  "printer light, blue": "The blue printing light. More of it gives a more yellow print, less a bluer one.",
  "printer density": "All three printing lights moved together: a darker or lighter print with the same colour.",
  "flicker": "Brightness that jumps a little from frame to frame, as in old cameras and projectors.",
  "contrast": "The gap between the dark and the bright parts.",
  "black point / lift": "Where black sits, and the control that crushes it deeper or lifts it toward grey.",
  "shadows": "The dark parts of the picture, above pure black.",
  "highlights": "The bright parts of the picture, below pure white.",
  "white point / gain": "Where white sits, and the control that makes it dimmer or brighter.",
  "monochrome": "Black and white.",
  "channel mix, red": "How much of the red goes into the black and white picture: more makes red things lighter.",
  "channel mix, green": "How much of the green goes into the black and white picture: more makes green things lighter.",
  "channel mix, blue": "How much of the blue goes into the black and white picture: more makes blue things lighter.",
  "wheel balance / pivot": "The brightness where the shadow tint hands over to the bright tint.",
  "sensor noise": "The fine moving specks a digital camera makes in low light.",
  "LUT mix": "How much of the colour table is laid over the picture.",
  "LUT position": "Where the colour table goes: on the untouched picture, or after everything else.",
  "colour offset": "Adding a colour to one range of brightness: a tint.",
  "luminance": "Brightness alone, without changing the colour.",
  "hue shift": "Turning one colour toward a neighbour, such as greens toward yellow.",
  "hue rotation": "Turning every colour in a part around the colour circle by the same amount.",
  "key hue": "The centre of the colour range that is selected.",
  "hue width": "How far the selected colour range reaches on either side of its centre.",
  "saturation low": "The weakest colour still selected: below it, greys and dull colours are left out.",
  "saturation high": "The strongest colour still selected.",
  "luminance low": "The darkest brightness still selected.",
  "luminance high": "The brightest brightness still selected.",
  "key softness": "How gently a colour selection fades out at its edges.",
  "invert matte": "Selecting everything except the marked part.",
};

/** Every trade word a stage of the expert layer shows, for building its glossary. */
export const STAGE_TERMS = {
  camera: ["exposure", "colour temperature", "stop"],
  lens: ["bloom", "diffusion filter", "vignette", "chromatic aberration", "anamorphic"],
  film: [...STOCKS.map(s => s[1]), "D", "T", ...Object.values(FORMATS).map(f => f[0]), "negative", "print", "push", "pull", "bleach bypass", "printer lights", "printer point", "density", "halation", "rem-jet", "grain", "gate weave", "highlight recovery", "mid grey"],
  grade: ["lift", "gain", "saturation", "vibrance", "hue", "curve", "channel mix", "two-strip Technicolor", "noise"],
  things: ["matte", "key", "power window", "feather"],
  lut: ["LUT", ".cube"],
  frame: ["aspect ratio"],
};
