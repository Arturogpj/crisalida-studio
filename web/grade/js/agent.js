// agent.js: the AI link of Iris. `crisalida grade <command…>` runs here, inside the open page, through the same store actions
// the panels use (store.set / store.update / pickLook / useLook …), so the person sees every change on the picture and Undo
// (Ctrl+Z, the Undo button) takes it back. See ../../shared/agent-link.js for how the command reaches this tab.
//
// Numbers the person sees are 1-based: shots, frames, layers (in the order the layer list shows them, top first), looks (in the
// order of the project's list). Ids work too. Every value is checked against the range look.js gives; out of range fails
// with a plain sentence and nothing changes.
import { linkTool } from '../../shared/agent-link.js';
import { store } from './state.js';
import {
  PARAMS, WHEELS, BANDS, CURVES, WHEEL_RANGE, BAND_RANGE, THING_ADJ, THING_KEY, THING_SHAPE, THING_EDGE, THING_RANGE, THING_LIGHT,
  THING_FILM, PART_FX, MAX_THINGS, BEHIND_RANGE, FX_TYPES, neutral, normalize, diff, getPath, setPath, newThing, newShape, newLight,
  newRange, newPartFx, moveGroup, removeGroup, groupOf, siblings, reorderSiblings, partOn, ancestors,
} from './look.js';
import { commit } from './panels/ui.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r3 = (v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
const show = (v) => (typeof v === 'number' ? String(r3(v)) : typeof v === 'string' ? v : JSON.stringify(v));
const lower = (s) => String(s || '').trim().toLowerCase();
const fail = (text) => { throw new Error(text); };
let explain = null;
const loadExplain = async () => { if (!explain) { try { explain = await import('./explain.js'); } catch { explain = {}; } } return explain; };
const labelOf = (path) => (explain && explain.CONTROLS && explain.CONTROLS[path] && explain.CONTROLS[path].label) || '';

/* ── guards ─────────────────────────────────────────────────────────────────────────────────────────────────────────────── */
function needClip() { if (!store.clip) fail('No clip is open. Open one first: open --file <path to a clip>.'); }
function needIdle() { if (store.busy.export) fail('A video is being saved, so the look is locked. Wait for it, or run stop.'); }
function needPanels(fn) { if (typeof store[fn] !== 'function') fail('The page is still starting. Try again in a moment.'); }

/* ── values ─────────────────────────────────────────────────────────────────────────────────────────────────────────────── */
// spec: {type: 'number', min, max, step, neutral} | {type: 'bool', neutral} | {type: 'choice', options, neutral} | {type: 'curve'}
const num = (r) => ({ type: 'number', min: r[0], max: r[1], step: r[2], neutral: r[3] });
function parseValue(name, spec, raw) {
  const s = String(raw ?? '').trim();
  if (spec.type === 'bool') {
    if (/^(on|true|yes|1)$/i.test(s)) return true;
    if (/^(off|false|no|0)$/i.test(s)) return false;
    fail(`${name} is a switch: give on or off, not "${s}".`);
  }
  if (spec.type === 'choice') {
    const hit = spec.options.find((o) => lower(o) === lower(s));
    if (hit === undefined) fail(`${name} can be ${spec.options.join(', ')}; "${s}" is not one of them.`);
    return hit;
  }
  if (spec.type === 'curve') {
    if (/^(straight|none|reset)$/i.test(s)) return [[0, 0], [1, 1]];
    let pts = null;
    try { pts = JSON.parse(s); } catch { pts = null; }
    if (!Array.isArray(pts) || pts.length < 2 || pts.length > 12 || !pts.every((p) => Array.isArray(p) && p.length === 2 && p.every((x) => Number.isFinite(+x) && +x >= 0 && +x <= 1))) {
      fail(`${name} is a curve: give 2 to 12 points as JSON, like [[0,0],[0.5,0.6],[1,1]] (each number 0 to 1), or "straight".`);
    }
    return pts.map((p) => [+p[0], +p[1]]).sort((a, b) => a[0] - b[0]);
  }
  if (spec.type === 'text') { if (!s) fail(`${name} needs some words.`); return s.slice(0, 60); }
  const n = Number(s);
  if (s === '' || !Number.isFinite(n)) fail(`${name} needs a number from ${spec.min} to ${spec.max}; "${s}" is not a number.`);
  if (n < spec.min || n > spec.max) fail(`${name} goes from ${spec.min} to ${spec.max}; ${s} is outside that.`);
  return n;
}

/* ── the paths of the whole shot's look ─────────────────────────────────────────────────────────────────────────────────── */
function shotKeys() {
  const out = new Map();
  for (const p of PARAMS) {
    if (p[1] === 'bool') out.set(p[0], { type: 'bool', neutral: p[2] });
    else if (p[1] === 'choice') out.set(p[0], { type: 'choice', options: p[3], neutral: p[2] });
    else out.set(p[0], { type: 'number', min: p[1], max: p[2], step: p[3], neutral: p[4] });
  }
  for (const w of WHEELS) for (const k in WHEEL_RANGE) out.set(`grade.wheels.${w}.${k}`, num(WHEEL_RANGE[k]));
  for (const [b] of BANDS) for (const k in BAND_RANGE) out.set(`grade.bands.${b}.${k}`, num(BAND_RANGE[k]));
  for (const c of CURVES) out.set(`grade.curves.${c}`, { type: 'curve', neutral: [[0, 0], [1, 1]] });
  out.set('blur.protect', { type: 'layer', neutral: '' });
  out.set('air.rimLayer', { type: 'layer', neutral: '' });
  return out;
}
const SHOT_KEYS = shotKeys();
const WORDS = {
  'grade.wheels': 'h = hue of the tint 0..360, a = how much, l = brighter / darker',
  'grade.bands': 'h = shift the colour, s = its strength, l = its brightness',
  'grade.curves': 'm master, r red, g green, b blue; points [x, y] 0..1',
};
function shotSpec(path) {
  const spec = SHOT_KEYS.get(path);
  if (!spec) {
    const near = [...SHOT_KEYS.keys()].filter((k) => k.startsWith(path) || k.includes(path)).slice(0, 8);
    fail(`There is no setting "${path}".${near.length ? ' Close ones: ' + near.join(', ') + '.' : ''} Run keys for the list.`);
  }
  return spec;
}

/* ── layers ─────────────────────────────────────────────────────────────────────────────────────────────────────────────── */
/** Layer indexes in the order the list shows them (near on top, a part's inner parts right under it): [index, depth]. */
function rowsOrder(T) {
  const out = [], kids = (p) => T.map((t, i) => [t, i]).filter(([t]) => (t.parent || null) === p).reverse();
  const walk = (p, d) => { for (const [t, i] of kids(p)) { out.push([i, d]); walk(t.id, d + 1); } };
  walk(null, 0);
  return out;
}
const things = () => store.look().things || [];
function layerRef(ref, T = things()) {
  const s = String(ref ?? '').trim();
  if (!s) fail('Say which layer: its number from layers (1 is the top of the list), its id or its name.');
  const rows = rowsOrder(T);
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n < 1 || n > rows.length) fail(rows.length ? `There is no layer ${n}: this look has ${rows.length} (run layers).` : 'This look has no layers yet (layer-add makes one).');
    return T[rows[n - 1][0]];
  }
  const hit = T.find((t) => t.id === s) || T.find((t) => lower(t.name) === lower(s));
  if (!hit) fail(`There is no layer "${s}" in this look. Run layers for the list.`);
  return hit;
}
const layerNo = (id, T = things()) => { const rows = rowsOrder(T); const k = rows.findIndex(([i]) => T[i].id === id); return k < 0 ? 0 : k + 1; };
const LAYER_BASE = {
  name: { type: 'text' }, on: { type: 'bool', neutral: true }, invert: { type: 'bool', neutral: false },
  feather: num([0, 1, 0.01, 0.5]), edge: num(THING_EDGE),
  inside: { type: 'layer', neutral: 'none' }, behind: { type: 'layer', neutral: 'none' }, look: { type: 'look', neutral: 'none' },
  'shape.on': { type: 'bool', neutral: false }, 'light.on': { type: 'bool', neutral: false }, 'blur.on': { type: 'bool', neutral: false },
  'blur.kind': { type: 'choice', options: PART_FX.blur.kinds, neutral: PART_FX.blur.kinds[0] },
};
function layerKeys() {
  const out = new Map(Object.entries(LAYER_BASE));
  const group = (pre, R) => { for (const k in R) out.set(`${pre}.${k}`, num(R[k])); };
  group('adj', THING_ADJ); group('key', THING_KEY); group('shape', THING_SHAPE); group('range', THING_RANGE);
  group('light', THING_LIGHT); group('film', THING_FILM);
  for (const k in PART_FX.blur.params) out.set(`blur.${k}`, num(PART_FX.blur.params[k]));
  return out;
}
const LAYER_KEYS = layerKeys();
const LAYER_WORDS = {
  adj: 'the six changes inside the layer (exposure, contrast, temp, tint, sat, hue) plus detail and sharp',
  key: 'colour layers only: h hue 0..360, hw how wide, s0/s1 strength range, l0/l1 brightness range, soft',
  shape: 'an oval: cx, cy centre 0..1, rx, ry size, rot, soft (shape.on off = no oval)',
  range: 'By distance layers: near, far 0..1, soft',
  light: 'relight: dir (0 from the right, 90 from above), amount, dark, soft, warm',
  film: 'the layer\'s own grain, hal, hi (film on), glow, mist, streak',
  blur: 'the layer\'s own blur: kind lens|radial|zoom|directional, amount, boost, cx, cy, angle',
};
function layerValue(t, path) {
  if (path === 'inside') return t.parent || 'none';
  if (path === 'behind') return t.behind || 'none';
  if (path === 'look') return t.look || 'none';
  if (path === 'shape.on') return !!t.shape;
  if (path.startsWith('blur.')) { const f = (t.fx || []).find((x) => x.type === 'blur'); if (path === 'blur.on') return !!(f && f.on); return f ? f[path.slice(5)] : undefined; }
  if (path === 'light.on') return !!(t.light && t.light.on);
  return getPath(t, path);
}
function layerSummary(t, i, d, T) {
  const L = store.look();
  const changed = Object.keys(THING_ADJ).filter((k) => t.adj[k] !== THING_ADJ[k][3]).map((k) => `${k} ${r3(t.adj[k])}`);
  const parent = t.parent ? T.find((x) => x.id === t.parent) : null, behind = t.behind ? T.find((x) => x.id === t.behind) : null;
  const own = t.look ? store.looks().find((x) => x.id === t.look) : null;
  return {
    n: 0, id: t.id, name: t.name, kind: t.kind, on: !!t.on, showing: partOn(L.things, i), depth: d,
    inside: parent ? { id: parent.id, name: parent.name } : null, behind: behind ? { id: behind.id, name: behind.name } : null,
    look: own ? { id: own.id, name: own.name } : null, invert: !!t.invert, mask: t.mask ? t.mask.type : null,
    oval: !!t.shape, light: !!(t.light && t.light.on), blur: !!(t.fx || []).find((x) => x.type === 'blur' && x.on), changes: changed,
  };
}
function layersList() {
  const T = things();
  return rowsOrder(T).map(([i, d], k) => Object.assign(layerSummary(T[i], i, d, T), { n: k + 1 }));
}

/* ── looks of the project and shots ─────────────────────────────────────────────────────────────────────────────────────── */
function lookRef(ref) {
  const s = String(ref ?? '').trim(), list = store.looks();
  if (!s) fail('Say which look: its number from looks, its id or its name.');
  if (/^\d+$/.test(s)) { const n = Number(s); if (n < 1 || n > list.length) fail(`There is no look ${n}: this project has ${list.length} (run looks).`); return list[n - 1]; }
  const hit = list.find((x) => x.id === s) || list.find((x) => lower(x.name) === lower(s));
  if (!hit) fail(`There is no look "${s}" in this project. Run looks for the list.`);
  return hit;
}
function shotsOf(spec) {
  const S = store.project.shots, s = String(spec ?? '').trim();
  if (/^all$/i.test(s)) return S.map((_, i) => i);
  const m = /^(\d+)(?:-(\d+))?$/.exec(s);
  if (!m) fail(`Say which shots: a number (1 to ${S.length}), a range like 2-4, or all.`);
  const a = Number(m[1]), b = Number(m[2] || m[1]);
  if (a < 1 || b > S.length || a > b) fail(`There are ${S.length} shot${S.length === 1 ? '' : 's'}; ${s} is outside that.`);
  return Array.from({ length: b - a + 1 }, (_, k) => a - 1 + k);
}
const lookName = (id) => { const it = id ? store.looks().find((x) => x.id === id) : null; return it ? it.name : 'none'; };

/* ── a look as readable lines ───────────────────────────────────────────────────────────────────────────────────────────── */
function flatten(obj, pre = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    const p = pre ? `${pre}.${k}` : k;
    if (k === 'things' && !pre) continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, p, out);
    else out.push([p, v]);
  }
  return out;
}
function lookText(L) {
  const rows = flatten(diff(L)).filter(([p]) => p !== 'name' && p !== 'v');
  const lines = rows.map(([p, v]) => `  ${p.padEnd(26)} ${show(v)}${labelOf(p) ? `   (${labelOf(p)})` : ''}`);
  return lines.length ? lines.join('\n') : '  nothing changed: the untouched picture';
}

/* ── one undo step for several values ───────────────────────────────────────────────────────────────────────────────────── */
function applyShot(pairs, label) {
  if (pairs.length === 1 && SHOT_KEYS.get(pairs[0][0]).type !== 'layer') {
    const [path, v] = pairs[0];
    commit(store, path, v, labelOf(path) || path);   // exactly what a slider does on release
    return;
  }
  store.update((L) => {
    for (const [path, v] of pairs) setPath(L, path, v);
    return L;
  }, { label });
}
function resolveShotValue(path, raw) {
  const spec = shotSpec(path);
  if (spec.type === 'layer') {
    if (/^(none|off|)$/i.test(String(raw).trim())) return '';
    return layerRef(raw).id;
  }
  return parseValue(path, spec, raw);
}

/* ── the AI tab (panels/match.js) is driven through its own buttons, so the person sees the same thing ─────────────────────── */
const aiPanel = () => $('panel-match');
function aiParts() {
  const P = aiPanel(); if (!P) fail('The AI tab is not on this page.');
  return {
    P, go: P.querySelector('.ai-go'), stop: P.querySelector('.ai-go-row .pn-link'), off: P.querySelector('.ai-off'),
    own: P.querySelector('.ai-choice-b[data-k="own"]'), look: P.querySelector('.ai-choice-b[data-k="look"]'),
    words: P.querySelectorAll('textarea.ai-words'), prog: P.querySelector('.ai-main > .pn-prog'),
  };
}
const progText = (el) => (el && !el.hidden ? [...el.querySelectorAll('.pn-pt span')].map((s) => s.textContent).filter(Boolean).join(' ') : '');
const visible = (el) => !!(el && !el.hidden && el.isConnected && el.getClientRects().length);
function redoParts() {
  const P = aiPanel(); if (!P) return null;
  const offer = [...P.querySelectorAll('.pn-offer')].find((o) => o.childNodes.length);
  if (!offer) return null;
  const btns = [...offer.querySelectorAll('button')];
  return { offer, go: btns.find((b) => /Redo the whole shot/.test(b.textContent)), stop: btns.find((b) => b.textContent === 'Cancel'),
    size: offer.querySelector('select.rc-sel'), why: offer.querySelector('.pn-why'), prog: offer.querySelector('.pn-prog') };
}
async function waitWhile(busy, progress, label, ms = 30 * 60_000) {
  const t0 = Date.now(); let said = '';
  while (busy()) {
    if (Date.now() - t0 > ms) fail(`${label} is still running after ${Math.round(ms / 60000)} minutes. Run jobs to see it, stop to stop it.`);
    const t = progress();
    if (t && t !== said) { said = t; }
    await sleep(500);
  }
}

/* ── the commands ───────────────────────────────────────────────────────────────────────────────────────────────────────── */
const commands = [
  // ---------------------------------------------------------------- reading
  {
    usage: 'status',
    text: 'What is open: the clip, frame, shot, the look on screen, its layers and changes, undo/redo, anything running.',
    run: async () => {
      const c = store.clip, P = store.project, it = store.current();
      const data = {
        clip: c ? { name: c.name, kind: c.kind, frames: c.info.frames, fps: c.info.fps, width: c.info.width, height: c.info.height, seconds: r3(c.info.seconds || 0) } : null,
        frame: c ? store.frame + 1 : 0, shot: c ? store.shot + 1 : 0, shots: P.shots.length,
        look: it ? { id: it.id, name: it.name } : null, looks: store.looks().length, layers: things().length, changes: store.changes().length,
        chosenLayer: store.layer ? { n: layerNo(store.layer), id: store.layer } : null,
        canUndo: !!store.canUndo, canRedo: !!store.canRedo, saving: !!store.busy.export, findingShots: !!store.busy.shots,
        view: { mode: store.view.mode, show: store.view.show || 'picture' }, ready: typeof store.applyPreset === 'function' && !!store.engine,
      };
      if (!c) return { data, text: `No clip open. ${data.ready ? 'Open one with: open --file <path>' : 'The page is still starting.'}` };
      return {
        data,
        text: [`Clip      ${c.name} (${c.kind}, ${c.info.width}x${c.info.height}, ${c.info.frames} frames at ${r3(c.info.fps)} fps)`,
          `Where     frame ${data.frame} of ${c.info.frames}, shot ${data.shot} of ${data.shots}`,
          `Look      ${it ? `${it.name} (${it.id})` : 'none on this shot'}; ${data.looks} look${data.looks === 1 ? '' : 's'} in the project`,
          `Layers    ${data.layers}${data.chosenLayer ? `, layer ${data.chosenLayer.n} chosen` : ''}; ${data.changes} change${data.changes === 1 ? '' : 's'} from the look as picked`,
          `Undo      ${data.canUndo ? 'yes' : 'no'}, redo ${data.canRedo ? 'yes' : 'no'}`,
          `View      ${data.view.show === 'picture' ? data.view.mode : data.view.show}`,
          data.saving ? 'Busy      saving a video (jobs, stop)' : ''].filter(Boolean).join('\n'),
      };
    },
  },
  {
    usage: 'shots',
    text: 'The shots of the clip (1-based), their frames, and which look sits on each.',
    run: async () => {
      needClip();
      const fps = store.clip.info.fps || 24;
      const data = store.project.shots.map((s, i) => ({ n: i + 1, start: s.start + 1, end: s.end, frames: s.end - s.start, seconds: r3((s.end - s.start) / fps), look: s.use ? { id: s.use, name: lookName(s.use) } : null, current: i === store.shot }));
      return { data, text: data.map((s) => `${s.current ? '>' : ' '} ${String(s.n).padStart(2)}  frames ${s.start}-${s.end} (${s.seconds} s)  look: ${s.look ? s.look.name : 'none'}`).join('\n') };
    },
  },
  {
    usage: 'looks',
    text: 'The looks of this project (1-based), the shots each sits on, and how many changes each has.',
    run: async () => {
      const S = store.project.shots, cur = store.current();
      const data = store.looks().map((it, k) => ({ n: k + 1, id: it.id, name: it.name, picked: it.base && it.base.name ? it.base.name : '', shots: S.map((s, i) => (s.use === it.id ? i + 1 : 0)).filter(Boolean), layers: it.look.things.length, current: !!cur && cur.id === it.id }));
      if (!data.length) return { data, text: 'No looks yet. preset <name> puts a film look on the shot, or set changes a value (a look is made for it).' };
      return { data, text: data.map((x) => `${x.current ? '>' : ' '} ${x.n}  ${x.name}  (${x.id})  shots ${x.shots.join(',') || 'none'}${x.picked ? `  picked: ${x.picked}` : ''}${x.layers ? `  ${x.layers} layers` : ''}`).join('\n') };
    },
  },
  {
    usage: 'get [path] [--look L] [--shot n] [--base]',
    text: 'Read the look on screen (only what differs from untouched), or one value or group by path (camera, grade.wheels.shadows, film.stock …).',
    run: async ({ args, flags }) => {
      await loadExplain();
      let L = store.look(), it = store.current(), whose = 'the look on screen';
      if (flags.look !== undefined) { it = lookRef(flags.look); L = it.look; whose = `look ${it.name}`; }
      else if (flags.shot !== undefined) { const i = shotsOf(flags.shot)[0], s = store.project.shots[i]; it = s.use ? lookRef(s.use) : null; L = it ? it.look : normalize(neutral()); whose = `shot ${i + 1}`; }
      if (flags.base) { L = it ? it.base : normalize(neutral()); whose += ' as it was picked'; }
      const path = args[0];
      if (!path) return { data: { look: it ? { id: it.id, name: it.name } : null, values: diff(L) }, text: `${it ? it.name : 'No look'} (${whose}):\n${lookText(L)}${L.things.length ? `\n  + ${L.things.length} layer${L.things.length === 1 ? '' : 's'} (run layers)` : ''}` };
      const v = getPath(L, path);
      if (v === undefined) fail(`There is no "${path}" in a look. Run keys for the paths.`);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const rows = flatten(v, path);
        return { data: { path, value: v }, text: rows.map(([p, x]) => `${p.padEnd(28)} ${show(x)}${labelOf(p) ? `   (${labelOf(p)})` : ''}`).join('\n') };
      }
      return { data: { path, value: v }, text: `${path} = ${show(v)}${labelOf(path) ? `   (${labelOf(path)})` : ''}` };
    },
  },
  {
    usage: 'keys [filter] | keys layer [filter]',
    text: 'Every setting you can set, with its range, step, neutral value and value now. "keys layer" lists a layer\'s fields.',
    run: async ({ args }) => {
      await loadExplain();
      const forLayer = lower(args[0]) === 'layer', f = lower(forLayer ? args[1] : args[0]);
      const map = forLayer ? LAYER_KEYS : SHOT_KEYS, L = store.look();
      const t = forLayer && store.layer ? things().find((x) => x.id === store.layer) : null;
      const rows = [...map.entries()].filter(([p]) => !f || p.toLowerCase().includes(f)).map(([p, s]) => ({
        path: p, type: s.type, min: s.min, max: s.max, step: s.step, options: s.options, neutral: s.neutral,
        now: forLayer ? (t ? layerValue(t, p) : undefined) : getPath(L, p), label: forLayer ? '' : labelOf(p),
      }));
      const range = (r) => (r.type === 'number' ? `${r.min}..${r.max} step ${r.step}` : r.type === 'choice' ? r.options.join('|') : r.type === 'bool' ? 'on|off'
        : r.type === 'curve' ? '[[x,y],…] or straight' : r.type === 'layer' ? 'a layer (number, id, name) or none' : r.type === 'look' ? 'a look (number, id, name) or none' : 'words');
      const notes = Object.entries(forLayer ? LAYER_WORDS : WORDS).map(([k, v]) => `  ${k}: ${v}`).join('\n');
      const head = forLayer ? `Fields of a layer (set with: layer-set <layer> <field> <value>)${t ? `; "now" is layer ${layerNo(t.id)}, ${t.name}` : ''}:` : 'Settings of the whole shot (set with: set <path> <value>):';
      return {
        data: rows,
        text: `${head}\n${rows.map((r) => `  ${r.path.padEnd(26)} ${range(r).padEnd(28)} neutral ${show(r.neutral)}${r.now !== undefined ? `, now ${show(r.now)}` : ''}${r.label ? `   ${r.label}` : ''}`).join('\n')}${f ? '' : `\n${notes}`}`,
      };
    },
  },
  {
    usage: 'changes',
    text: 'What differs between the look on screen and the look as it was picked (each key can be put back with clear <key>).',
    run: async () => {
      await loadExplain();
      const list = store.changes(), base = store.base();
      const data = list.map((c) => ({ key: c.key, kind: c.kind, from: c.from, to: c.to, name: c.name }));
      return { data, text: list.length ? `Picked: ${base.name || 'untouched'}\n${list.map((c) => `  ${c.key.padEnd(26)} ${c.kind === 'param' ? `${show(c.from)} -> ${show(c.to)}${labelOf(c.path) ? `   (${labelOf(c.path)})` : ''}` : c.kind + (c.name ? `: ${c.name}` : '')}`).join('\n')}` : 'No changes: the look is exactly as it was picked.' };
    },
  },
  {
    usage: 'layers',
    text: 'The layers of the look on screen, numbered as the list shows them (1 = top, nearest; applied last). "Whole shot" is not a layer.',
    run: async () => {
      needClip();
      const data = layersList();
      if (!data.length) return { data, text: 'No layers. layer-add makes one (skin, sky, greens, area, colour, distance, behind).' };
      return { data, text: data.map((x) => `${store.layer === x.id ? '>' : ' '} ${x.n}  ${'  '.repeat(x.depth)}${x.name}  [${x.kind}${x.mask && x.mask !== x.kind ? ', ' + x.mask : ''}] (${x.id})${x.on ? '' : '  HIDDEN'}${x.inside ? `  inside ${x.inside.name}` : ''}${x.behind ? `  behind ${x.behind.name}` : ''}${x.look ? `  own look ${x.look.name}` : ''}${x.invert ? '  everything else' : ''}${x.oval ? '  oval' : ''}${x.light ? '  light' : ''}${x.blur ? '  blur' : ''}${x.changes.length ? '  ' + x.changes.join(', ') : ''}`).join('\n') };
    },
  },
  {
    usage: 'layer <layer>',
    text: 'One layer in full (every field and its value), and chooses it on the page so its settings show on the right.',
    run: async ({ args, need }) => {
      need(1); needClip();
      const t = layerRef(args[0]);
      if (store.chooseLayer) store.chooseLayer(t.id);
      const T = things(), nm = (id, list) => { const x = list.find((z) => z.id === id); return x ? `${id} (${x.name})` : id; };
      const rows = [...LAYER_KEYS.keys()].map((p) => [p, layerValue(t, p)]).filter(([, v]) => v !== undefined && v !== null)
        .map(([p, v]) => [p, v !== 'none' && (p === 'inside' || p === 'behind') ? nm(v, T) : v !== 'none' && p === 'look' ? nm(v, store.looks()) : v]);
      return { data: { n: layerNo(t.id), layer: JSON.parse(JSON.stringify(t)) }, text: `Layer ${layerNo(t.id)}: ${t.name} [${t.kind}] (${t.id})\n${rows.map(([p, v]) => `  ${p.padEnd(18)} ${show(v)}`).join('\n')}` };
    },
  },
  {
    usage: 'presets [filter]',
    text: 'The film looks and presets of the library, and your saved looks (My looks), with the id to use with preset.',
    run: async ({ args }) => {
      needPanels('presetShelves');
      const f = lower(args.join(' ')), out = [{ id: 'untouched', title: 'Untouched', shelf: 'Start', family: 'Start', says: 'Your picture as it came in.' }];
      for (const sh of store.presetShelves()) for (const g of sh.groups) for (const e of g.entries) out.push({ id: e.id, title: e.title, shelf: sh.title, family: g.title, says: e.says || '' });
      const data = out.filter((e) => !f || lower(`${e.id} ${e.title} ${e.family} ${e.says}`).includes(f));
      return { data, text: data.map((e) => `  ${e.id.padEnd(16)} ${e.title}  · ${e.family}${e.says ? `  · ${e.says}` : ''}`).join('\n') || 'Nothing matches.' };
    },
  },

  // ---------------------------------------------------------------- editing the look on screen
  {
    usage: 'set <path> <value> [<path> <value> …]',
    text: 'Set settings of the look on screen (paths from keys). One pair = exactly a slider move; several = one undo step. How much film grain: film.grain 0 (none) to 3 (very heavy), 1 = the usual amount for that film. Film dirt: film.dust, film.scratch, film.hair 0 to 1 (0.1 = barely there, 0.3 = a used print, 1 = badly worn); they need film.on. Light streaks from lamps: lens.streak 0 to 100.',
    run: async ({ args }) => {
      needClip(); needIdle(); await loadExplain();
      if (args.length < 2 || args.length % 2) fail('Usage: set <path> <value> [<path> <value> …], for example: set camera.exposure 0.5 grade.sat -20');
      const pairs = [];
      for (let i = 0; i < args.length; i += 2) pairs.push([args[i], resolveShotValue(args[i], args[i + 1])]);
      const before = pairs.map(([p]) => getPath(store.look(), p));
      applyShot(pairs, pairs.length === 1 ? (labelOf(pairs[0][0]) || pairs[0][0]) : `AI: ${pairs.length} settings`);
      const L = store.look();
      const data = pairs.map(([p], k) => ({ path: p, from: before[k], to: getPath(L, p) }));
      return { data, text: data.map((d) => `${d.path}: ${show(d.from)} -> ${show(d.to)}${labelOf(d.path) ? `   (${labelOf(d.path)})` : ''}`).join('\n') + '\nUndo takes it back.' };
    },
  },
  {
    usage: 'reset [path …]',
    text: 'With paths: those settings back to neutral (one undo step). With none: the Reset button, the whole look back to untouched.',
    run: async ({ args }) => {
      needClip(); needIdle();
      if (!args.length) { $('resetBtn').click(); return 'The look is back to the untouched picture (the Reset button). Undo brings it back.'; }
      const pairs = args.map((p) => [p, shotSpec(p).neutral]);
      applyShot(pairs, pairs.length === 1 ? `Reset ${pairs[0][0]}` : `AI: reset ${pairs.length} settings`);
      return { data: pairs.map(([path, value]) => ({ path, value })), text: pairs.map(([p, v]) => `${p} = ${show(v)}`).join('\n') };
    },
  },
  {
    usage: 'preset <id|title>',
    text: 'Put a film look / preset / saved look on the shot, like clicking its tile (your changes ride along; a look with changes is kept and a new one made).',
    run: async ({ args, need }) => {
      need(1); needClip(); needIdle(); needPanels('applyPreset');
      const q = args.join(' ').trim(), all = [{ id: 'untouched', title: 'Untouched', untouched: true }];
      for (const sh of store.presetShelves()) for (const g of sh.groups) for (const e of g.entries) all.push(e);
      let hits = all.filter((e) => e.id === q);
      if (!hits.length) hits = all.filter((e) => lower(e.title) === lower(q));
      if (!hits.length) hits = all.filter((e) => lower(e.title).includes(lower(q)) || lower(e.id).includes(lower(q)));
      if (!hits.length) fail(`No preset matches "${q}". Run presets for the list.`);
      if (hits.length > 1) fail(`"${q}" matches ${hits.length} presets: ${hits.slice(0, 8).map((e) => `${e.id} (${e.title})`).join(', ')}. Use the id.`);
      const before = store.current();
      store.applyPreset(hits[0]);
      const it = store.current();
      return { data: { preset: hits[0].id, title: hits[0].title, look: it ? { id: it.id, name: it.name } : null, newLook: !!(it && before && it.id !== before.id) },
        text: `${hits[0].title} is on the shot${it && before && it.id !== before.id ? ` as a new look; "${before.name}" (it had changes) is kept in looks` : ''}. Undo takes it off.` };
    },
  },
  {
    usage: 'clear [change-key]',
    text: 'Back to the look as it was picked (all your changes), or put back one change by its key from changes. One undo step.',
    run: async ({ args }) => {
      needClip(); needIdle();
      if (!args[0]) { const ok = store.clearChanges(); return ok ? 'Your changes are cleared: the look is as it was picked. Undo brings them back.' : 'There were no changes to clear.'; }
      if (!store.changes().some((c) => c.key === args[0])) fail(`There is no change "${args[0]}". Run changes for the keys.`);
      store.undoChange(args[0]);
      return `${args[0]} is back to the look as picked. Undo brings it back.`;
    },
  },
  {
    usage: 'effect-add <fog|blur|tilt|nearfar>',
    text: 'Add an effect card of the whole shot (fog and haze, lens blur, tilt-shift, near and far), as the Effects tab does. Its values are then set with set (air.*, blur.*, tilt.*, nf.*).',
    run: async ({ args, need }) => {
      need(1); needClip(); needIdle();
      const k = lower(args[0]), { SHOT_FX } = await import('./panels/fx.js');
      if (!SHOT_FX[k]) fail(`The effects are ${FX_TYPES.join(', ')}; "${args[0]}" is not one.`);
      if ((store.look().fx || []).includes(k)) fail(`${SHOT_FX[k].name} is already on this look.`);
      store.update((Lk) => { SHOT_FX[k].add(Lk); Lk.fx = (Lk.fx || []).filter((x) => x !== k).concat(k); return Lk; }, { label: `Add ${SHOT_FX[k].name}` });
      if (store.selectTab && !store.layer) store.selectTab('fx');
      const J = await import('./panels/maskjobs.js');
      return `${SHOT_FX[k].name} is added.${SHOT_FX[k].noDepth && !J.shotHasDepth(store) ? ' ' + SHOT_FX[k].noDepth : ''} Undo takes it away.`;
    },
  },
  {
    usage: 'effect-remove <fog|blur|tilt|nearfar>',
    text: 'Take an effect card of the whole shot away (its values back to neutral), as its delete button does. One undo step.',
    run: async ({ args, need }) => {
      need(1); needClip(); needIdle();
      const k = lower(args[0]), { SHOT_FX } = await import('./panels/fx.js');
      if (!SHOT_FX[k]) fail(`The effects are ${FX_TYPES.join(', ')}; "${args[0]}" is not one.`);
      if (!(store.look().fx || []).includes(k)) fail(`${SHOT_FX[k].name} is not on this look.`);
      store.update((Lk) => { SHOT_FX[k].clear(Lk); Lk.fx = (Lk.fx || []).filter((x) => x !== k); return Lk; }, { label: `Take away ${SHOT_FX[k].name}` });
      return `${SHOT_FX[k].name} is taken away. Undo brings it back.`;
    },
  },

  // ---------------------------------------------------------------- the looks of the project and the shots they sit on
  {
    usage: 'look-new [name…]',
    text: 'A new empty look on the shot on screen (the other looks stay as they are). One undo step.',
    run: async ({ args }) => { needClip(); needIdle(); const it = store.newLook({ name: args.join(' ').trim() }); if (!it) fail('No look could be made now.'); return { data: { id: it.id, name: it.name }, text: `New look "${it.name}" (${it.id}) is on shot ${store.shot + 1}.` }; },
  },
  {
    usage: 'look-use <look>',
    text: 'Put a look of the project on the run of shots the shot on screen belongs to (like clicking its chip). One undo step.',
    run: async ({ args, need }) => { need(1); needClip(); needIdle(); const it = lookRef(args.join(' ')); const ok = store.useLook(it.id); return ok ? `"${it.name}" is on shot ${store.shot + 1} and its neighbours that shared a look.` : `"${it.name}" was already there.`; },
  },
  {
    usage: 'look-on <shot|a-b|all> <look|none>',
    text: 'Choose which look sits on given shots (the bars over the shots). One undo step.',
    run: async ({ args, need }) => {
      need(2); needClip(); needIdle();
      const idx = shotsOf(args[0]), ref = args.slice(1).join(' '), id = /^none$/i.test(ref) ? null : lookRef(ref).id;
      const use = store.project.shots.map((s) => s.use || null);
      for (const i of idx) use[i] = id;
      store.assign(use, { label: 'Looks on the shots' });
      return `Shot${idx.length > 1 ? 's' : ''} ${idx.map((i) => i + 1).join(',')}: ${id ? `"${lookName(id)}"` : 'no look'}.`;
    },
  },
  {
    usage: 'look-everywhere',
    text: 'The look on screen goes on every shot of the clip. One undo step.',
    run: async () => { needClip(); needIdle(); const it = store.current(); if (!it) fail('There is no look on this shot to spread.'); store.lookOnEveryShot(); return `"${it.name}" is on every shot.`; },
  },
  {
    usage: 'look-copy [look]',
    text: 'A copy of a look (default: the one on screen) put on this shot, so the original stays as it is. One undo step.',
    run: async ({ args }) => { needClip(); needIdle(); const src = args.length ? lookRef(args.join(' ')) : store.current(); if (!src) fail('There is no look on this shot to copy.'); const it = store.copyLook(src.id); return { data: { id: it.id, name: it.name }, text: `"${it.name}" (${it.id}) is on shot ${store.shot + 1}.` }; },
  },
  {
    usage: 'look-rename <look> <new name…>',
    text: 'Rename a look of the project. One undo step.',
    run: async ({ args, need }) => { need(2); needIdle(); const it = lookRef(args[0]), n = args.slice(1).join(' ').trim(); if (!store.renameLook(it.id, n)) fail('That name is empty or the same.'); return `Renamed to "${lookName(it.id)}".`; },
  },
  {
    usage: 'look-remove <look>',
    text: 'Take a look out of the project; the shots it sat on have none. One undo step.',
    run: async ({ args, need }) => { need(1); needIdle(); const it = lookRef(args.join(' ')); store.removeLook(it.id); return `"${it.name}" is removed. Undo brings it back.`; },
  },

  // ---------------------------------------------------------------- layers
  {
    usage: 'layer-add <kind> [--hue|--inside|--of|--name]',
    text: 'Add a layer as the + Add menu does. kind: skin, sky, greens, colour (--hue 0-360), area (an oval), distance (By distance), behind (--of <layer> the AI follows). --inside <layer> nests it; --name names it. Clicking a person needs the page.',
    run: async ({ args, flags, need }) => {
      need(1); needClip(); needIdle();
      const T = things(), kind0 = lower(args[0]);
      if (T.length >= MAX_THINGS) fail(`A look holds up to ${MAX_THINGS} layers. Remove one first.`);
      const kind = { color: 'key', colour: 'key', key: 'key', distance: 'depth', depth: 'depth', 'by-distance': 'depth', skin: 'skin', sky: 'sky', greens: 'greens', area: 'area', oval: 'area', behind: 'behind' }[kind0];
      if (!kind) fail(/^(ai|person|thing|click)$/.test(kind0) ? 'A person or thing the AI finds needs clicks on the picture: use + Add, Click a person or thing, on the page.' : `Layers by colour are skin, sky, greens, colour; also area, distance, behind. "${args[0]}" is not one.`);
      const stamp = Date.now().toString(36);
      let T2;
      if (kind === 'depth') { T2 = newThing('depth', `depth-${stamp}`); T2.name = 'Background'; T2.mask = { type: 'depth', ref: 'm-depth' }; T2.range = newRange(); T2.feather = 0.2; }
      else if (kind === 'behind') {
        if (flags.of === undefined) fail('Say which layer it is behind: --of <layer> (a person or thing the AI follows).');
        const cur = layerRef(flags.of);
        if (!cur.mask || cur.mask.type !== 'ai') fail(`${cur.name} is not a person or thing the AI follows, so there is nothing to be behind.`);
        T2 = newThing('depth', `behind-${stamp}`); T2.name = `Behind ${cur.name || 'it'}`; T2.mask = { type: 'depth', ref: 'm-depth' }; T2.behind = cur.id; T2.feather = 0;
        T2.range = Object.assign(newRange(), BEHIND_RANGE);
      } else {
        T2 = newThing(kind, `${kind}-${stamp}`);
        if (kind === 'area') T2.name = 'Area';
        if (kind === 'key') {
          if (flags.hue === undefined) fail('A colour layer needs the colour: --hue 0-360 (0 red, 60 yellow, 140 green, 250 blue, 330 magenta).');
          T2.key.h = parseValue('--hue', num(THING_KEY.h), flags.hue);
          T2.name = 'Picked colour';
        }
      }
      if (flags.name !== undefined && flags.name !== true) T2.name = String(flags.name).slice(0, 60);
      if (flags.inside !== undefined) { if (kind === 'depth' || kind === 'behind') fail('A distance layer is a layer of its own; it cannot sit inside another.'); T2.parent = layerRef(flags.inside).id; }
      store.update((L) => {
        if (kind === 'depth') L.things.unshift(T2);
        else if (kind === 'behind') {
          let top = L.things.find((t) => t.id === T2.behind); while (top && top.parent) top = L.things.find((t) => t.id === top.parent);
          L.things.splice(Math.max(0, L.things.findIndex((t) => t.id === (top ? top.id : T2.behind))), 0, T2);
        } else { L.things.push(T2); if (T2.parent) L.things = moveGroup(L.things, T2.id, null); }
        return L;
      }, { label: `Add ${T2.name}` });
      if (!things().some((t) => t.id === T2.id)) fail('The layer could not be added.');
      if (store.chooseLayer) store.chooseLayer(T2.id, true);
      const J = await import('./panels/maskjobs.js');
      const note = (kind === 'depth' || kind === 'behind') && !J.shotHasDepth(store) ? ' This shot has no distances yet, so it changes nothing until WanGP works them out.' : '';
      return { data: { n: layerNo(T2.id), id: T2.id, name: T2.name }, text: `Layer ${layerNo(T2.id)} "${T2.name}" (${T2.id}) is added and chosen.${note} Set what it does with layer-set, e.g. layer-set ${layerNo(T2.id)} adj.sat -30.` };
    },
  },
  {
    usage: 'layer-set <layer> <field> <value> […]',
    text: 'Change a layer (fields from keys layer: adj.*, key.*, shape.*, range.*, light.*, film.*, blur.*, name, on, invert, feather, edge, inside, behind, look). One undo step.',
    run: async ({ args }) => {
      needClip(); needIdle();
      if (args.length < 3 || (args.length - 1) % 2) fail('Usage: layer-set <layer> <field> <value> [<field> <value> …], for example: layer-set 1 adj.exposure 0.3 feather 0.6');
      const t = layerRef(args[0]), T = things(), ops = [];
      for (let i = 1; i < args.length; i += 2) {
        const f = args[i], spec = LAYER_KEYS.get(f), raw = args[i + 1];
        if (!spec) fail(`A layer has no field "${f}". Run keys layer for the list.`);
        if (f.startsWith('key.') && !t.key) fail(`${t.name} is not chosen by colour, so it has no ${f}.`);
        if (f.startsWith('range.') && !(t.mask && t.mask.type === 'depth')) fail(`${t.name} is not a By distance layer, so it has no ${f}.`);
        let v;
        if (spec.type === 'layer') {
          if (/^none$/i.test(String(raw).trim())) v = null;
          else {
            const o = layerRef(raw, T);
            if (o.id === t.id) fail('A layer cannot sit inside, or be behind, itself.');
            if (f === 'inside' && ancestors(T, T.findIndex((x) => x.id === o.id)).includes(t.id)) fail(`${o.name} sits inside ${t.name}, so ${t.name} cannot go inside it.`);
            if (f === 'inside' && (t.mask && t.mask.type === 'depth')) fail('A distance layer is a layer of its own; it cannot sit inside another.');
            if (f === 'behind' && !(o.mask && o.mask.type === 'ai')) fail(`${o.name} is not a person or thing the AI follows, so a layer cannot stick behind it.`);
            if (f === 'behind' && !(t.mask && t.mask.type === 'depth')) fail(`Only a By distance layer can stick behind a part; ${t.name} is not one.`);
            v = o.id;
          }
        } else if (spec.type === 'look') {
          v = /^none$/i.test(String(raw).trim()) ? null : lookRef(raw).id;
          const cur = store.current(); if (v && cur && v === cur.id) fail('A layer cannot carry the look it sits in. Pick another look.');
        } else v = parseValue(`${f}`, spec, raw);
        ops.push([f, v]);
      }
      const before = ops.map(([f]) => layerValue(t, f));
      store.update((L) => {
        const x = L.things.find((z) => z.id === t.id); if (!x) return L;
        for (const [f, v] of ops) {
          const [g, k] = f.split('.');
          if (f === 'name') x.name = v;
          else if (f === 'on' || f === 'invert' || f === 'feather' || f === 'edge') x[f] = v;
          else if (f === 'look') { if (v) x.look = v; else delete x.look; }
          else if (f === 'behind') {
            if (v) { x.behind = v; x.range = Object.assign({}, x.range || newRange(), BEHIND_RANGE); const b = L.things.find((z) => z.id === v); if (!x.name || x.name === 'Background') x.name = `Behind ${(b && b.name) || 'it'}`; }
            else delete x.behind;
          } else if (f === 'inside') {
            if (v) { x.parent = v; L.things = moveGroup(L.things, x.id, null); }
            else if (x.parent) {   // as "Take it out of": a layer of its own again, just above the layer it was inside
              const i = L.things.findIndex((z) => z.id === x.id), [a, b] = groupOf(L.things, i), grp = L.things.slice(a, b), par = grp[0].parent; delete grp[0].parent;
              let top = L.things.find((z) => z.id === par); while (top && top.parent) top = L.things.find((z) => z.id === top.parent);
              const rest = L.things.slice(0, a).concat(L.things.slice(b));
              let at = rest.findIndex((z) => z.id === (top ? top.id : par));
              at = at < 0 ? rest.length - 1 : groupOf(rest, at)[1] - 1;
              rest.splice(at + 1, 0, ...grp); L.things = rest;
            }
          } else if (g === 'shape') { if (k === 'on') x.shape = v ? (x.shape || newShape()) : (x.kind === 'area' ? x.shape : null); else { x.shape = x.shape || newShape(); x.shape[k] = v; } }
          else if (g === 'light') { x.light = x.light || newLight(); x.light[k] = v; if (k !== 'on' && x.light.on === undefined) x.light.on = true; }
          else if (g === 'film') { if (!x.film) { x.film = {}; for (const q in THING_FILM) x.film[q] = THING_FILM[q][3]; } x.film[k] = v; }
          else if (g === 'blur') {
            x.fx = x.fx || [];
            let fx = x.fx.find((z) => z.type === 'blur');
            if (!fx) { if (k === 'on' && !v) continue; fx = newPartFx('blur'); x.fx.push(fx); }
            fx[k] = v;
          } else if (g === 'range') { x.range = x.range || newRange(); x.range[k] = v; }
          else { x[g] = x[g] || {}; x[g][k] = v; }
        }
        return L;
      }, { label: ops.length === 1 ? `${t.name}, ${ops[0][0]}` : `${t.name}: ${ops.length} settings` });
      if (store.chooseLayer && store.layer !== t.id) store.chooseLayer(t.id);
      const now = things().find((x) => x.id === t.id) || t;
      const data = ops.map(([f], k) => ({ field: f, from: before[k], to: layerValue(now, f) }));
      if (f0shape(ops, t)) data.push({ note: 'shape.on off keeps the oval on an Area layer: an area is its oval.' });
      return { data, text: `Layer ${layerNo(t.id)} ${now.name}:\n${data.filter((d) => d.field).map((d) => `  ${d.field}: ${d.from === undefined ? 'none' : show(d.from)} -> ${show(d.to)}`).join('\n')}\nUndo takes it back.` };
    },
  },
  {
    usage: 'layer-remove <layer>',
    text: 'Delete a layer, with the layers inside it and any Behind layer made from it, as its delete button does. One undo step.',
    run: async ({ args, need }) => {
      need(1); needClip(); needIdle();
      const t = layerRef(args[0]), T = things(), after = removeGroup(T, t.id), gone = T.filter((x) => !after.some((a) => a.id === x.id));
      const J = await import('./panels/maskjobs.js');
      for (const g of gone) { J.stop(`follow:${g.id}`); if (store.mattes) store.mattes.setPending(g.id, null); }
      store.update((L) => { L.things = removeGroup(L.things, t.id); return L; }, { label: gone.length > 1 ? 'Delete layers' : 'Delete a layer' });
      return { data: gone.map((g) => ({ id: g.id, name: g.name })), text: `Deleted ${gone.map((g) => g.name).join(', ')}. Undo brings ${gone.length > 1 ? 'them' : 'it'} back.` };
    },
  },
  {
    usage: 'layer-move <layer> <up|down>',
    text: 'Move a layer one place up (nearer, applied later) or down among the layers of its level. One undo step.',
    run: async ({ args, need }) => {
      need(2); needClip(); needIdle();
      const t = layerRef(args[0]), d = lower(args[1]);
      if (d !== 'up' && d !== 'down') fail('Say up or down.');
      const T = things(), ids = siblings(T, t.parent || null), i = ids.indexOf(t.id), j = i + (d === 'up' ? 1 : -1);
      if (j < 0 || j >= ids.length) fail(`${t.name} is already at the ${d === 'up' ? 'top' : 'bottom'} of its level.`);
      [ids[i], ids[j]] = [ids[j], ids[i]];
      store.update((L) => { L.things = reorderSiblings(L.things, t.parent || null, ids); return L; }, { label: 'Change the order of the layers' });
      return `${t.name} is now layer ${layerNo(t.id)}.`;
    },
  },
  {
    usage: 'layer-choose <layer|whole>',
    text: 'Choose a layer on the page (its settings show on the right), or the whole shot. Changes nothing in the look.',
    run: async ({ args, need }) => {
      need(1); needClip(); needPanels('chooseLayer');
      if (/^(whole|none|shot)$/i.test(args[0])) { store.chooseLayer(null); return 'The whole shot is chosen.'; }
      const t = layerRef(args[0]); store.chooseLayer(t.id); return `Layer ${layerNo(t.id)} ${t.name} is chosen.`;
    },
  },

  // ---------------------------------------------------------------- My looks (saved for every clip)
  {
    usage: 'mylooks',
    text: 'Your saved looks (My looks, kept for every clip and project). Use one with preset <id>.',
    run: async () => { needPanels('myLooks'); const data = store.myLooks().map((m) => ({ id: m.id, title: m.title, saved: m.saved ? new Date(m.saved).toISOString() : '' })); return { data, text: data.map((m) => `  ${m.id.padEnd(16)} ${m.title}`).join('\n') || 'Nothing saved yet. mylook-save <name> keeps the look on screen.' }; },
  },
  {
    usage: 'mylook-save <name…>',
    text: 'Keep the look on screen in My looks under a name (same name: replaced). Naming the look is an undo step; the saved list itself is not undone.',
    run: async ({ args, need }) => { need(1); needClip(); needIdle(); needPanels('saveLookNamed'); const n = args.join(' ').trim().slice(0, 60); const had = store.myLooks().some((m) => m.title === n); const e = store.saveLookNamed(n); if (!e) fail('The look could not be saved.'); return { data: { id: e.id, title: e.title }, text: `${had ? 'Updated' : 'Saved'} "${n}" (${e.id}) in My looks.` }; },
  },
  {
    usage: 'mylook-forget <id|name>',
    text: 'Forget a saved look from My looks. This one CANNOT be undone (export first if unsure).',
    run: async ({ args, need }) => {
      need(1); needPanels('forgetPreset');
      const q = args.join(' ').trim(), list = store.myLooks(), hit = list.find((m) => m.id === q) || list.find((m) => lower(m.title) === lower(q));
      if (!hit) fail(`There is no saved look "${q}". Run mylooks.`);
      store.forgetPreset(hit.id); return `"${hit.title}" is forgotten (this cannot be undone).`;
    },
  },
  {
    usage: 'mylook-export',
    text: 'All of My looks as the .irislooks file content (in --json data). Bring a file back with open --file <file.irislooks>.',
    run: async () => { needPanels('myLooks'); const L = store.myLooks(); return { data: { kind: 'iris-looks', v: 1, saved: new Date().toISOString(), looks: L.map((m) => ({ title: m.title, look: m.look })) }, text: `${L.length} look${L.length === 1 ? '' : 's'}. Use --json for the file content.` }; },
  },

  // ---------------------------------------------------------------- undo, moving through the clip, the view
  {
    usage: 'undo [n]',
    text: 'Undo the last change (or the last n), like Ctrl+Z.',
    run: async ({ args }) => { needIdle(); const n = Math.max(1, Math.min(200, Number(args[0]) || 1)); let k = 0; while (k < n && store.undo()) k += 1; if (!k) fail('There is nothing to undo.'); return `Undid ${k} step${k === 1 ? '' : 's'}.${store.lastSay ? ' ' + store.lastSay : ''}`; },
  },
  {
    usage: 'redo [n]',
    text: 'Redo what was undone (or n steps), like Ctrl+Shift+Z.',
    run: async ({ args }) => { needIdle(); const n = Math.max(1, Math.min(200, Number(args[0]) || 1)); let k = 0; while (k < n && store.redo()) k += 1; if (!k) fail('There is nothing to redo.'); return `Redid ${k} step${k === 1 ? '' : 's'}.`; },
  },
  {
    usage: 'frame <n>',
    text: 'Go to a frame (1-based). The shot and the look on screen follow.',
    run: async ({ args, need }) => {
      need(1); needClip();
      const total = store.project.clip.frames, n = Number(args[0]);
      if (!Number.isInteger(n) || n < 1 || n > total) fail(`The frames go from 1 to ${total}.`);
      if (store.timeline) { store.timeline.pause(); store.timeline.seek(n - 1); } else store.setFrame(n - 1);
      return `Frame ${store.frame + 1}, shot ${store.shot + 1}.`;
    },
  },
  {
    usage: 'shot <n>',
    text: 'Go to the first frame of a shot (1-based).',
    run: async ({ args, need }) => {
      need(1); needClip();
      const i = shotsOf(args[0])[0], s = store.project.shots[i];
      if (store.timeline) { store.timeline.pause(); store.timeline.seek(s.start); } else store.setFrame(s.start);
      return `Shot ${store.shot + 1}, frame ${store.frame + 1}; look: ${lookName(store.project.shots[store.shot].use)}.`;
    },
  },
  {
    usage: 'view <mode>',
    text: 'What the picture shows, as the buttons above it do: wipe, side, after, before (compare), picture, depth (the distances), selection (the chosen layer).',
    run: async ({ args, need }) => {
      need(1); needClip();
      const v = lower(args[0]);
      const b = document.querySelector(`#viewSeg button[data-mode="${CSS.escape(v)}"], #showSeg button[data-show="${CSS.escape(v)}"]`);
      if (!b) fail('The views are wipe, side, after, before, picture, depth and selection.');
      if (b.disabled) fail(b.title || 'That view is not available now.');
      b.click(); return `The picture shows: ${v}.`;
    },
  },

  // ---------------------------------------------------------------- files
  {
    usage: 'open [studio path] [--file <path>]',
    text: 'Open a clip or picture: --file <path> from this computer, a studio path from clips, or sample:<name>. A .grade project, a .cube colour table or an .irislooks file opens the same way.',
    run: async ({ args, files, fetchFile, progress }) => {
      needIdle();
      if (typeof store.openClip !== 'function' || !store.timeline) fail('The page is still starting. Try again in a moment.');
      let what;
      if (files.length) { progress(`reading ${files[0].name}`); what = await fetchFile(files[0]); }
      else if (args[0]) what = args.join(' ');
      else fail('Say what to open: --file <path>, a studio path from clips, or sample:<name>.');
      const toast = $('toast'); if (toast) { toast.textContent = ''; toast.hidden = true; }
      store.lastSay = '';
      const ok = await store.openClip(what);
      const said = toast && !toast.hidden ? toast.textContent : '';
      if (!ok) fail(said || 'It could not be opened.');
      const c = store.clip, name = (files[0] && files[0].name) || String(args[0] || '');
      if (/\.(irislooks|cube)$/i.test(name)) return said || store.lastSay || 'Done.';
      return { data: c ? { name: c.name, kind: c.kind, frames: c.info.frames, fps: c.info.fps, width: c.info.width, height: c.info.height } : null,
        text: c ? `Open: ${c.name} (${c.kind}, ${c.info.width}x${c.info.height}, ${c.info.frames} frame${c.info.frames === 1 ? '' : 's'}).${said ? ' ' + said : ''} The shots are looked for on their own; run shots in a moment.` : (said || 'Done.') };
    },
  },
  {
    usage: 'clips',
    text: 'The studio\'s recent clips (renders from WanGP), with the path to give to open.',
    run: async () => {
      const hub = await import('./hub.js'), r = await hub.listClips(40);
      if (!r.ok) fail(r.error || 'The list of clips could not be read (is the studio running?).');
      return { data: r.clips, text: r.clips.map((c) => `  ${c.name}  ${c.path}`).join('\n') || 'No clips yet.' };
    },
  },

  // ---------------------------------------------------------------- running things
  {
    usage: 'save-video [--no-wait]',
    text: 'Save video, as the button does (progress shown; the Cancel button on the page, or stop, ends it). The file goes where Chrome saves downloads. The look is locked while it runs.',
    run: async ({ flags, progress }) => {
      needClip();
      if (store.clip.kind !== 'video') fail('Save video works on a clip; a picture is open (use save-picture).');
      if (store.busy.export) fail('A video is already being saved. Run jobs to see it, stop to stop it.');
      let last = -1;
      const off = store.on('busy', (d) => {
        if (!d || d.what !== 'export' || !d.on || !(d.progress >= 0)) return;
        const p = Math.floor(d.progress * 20) * 5; if (p !== last) { last = p; progress(`${p}% · ${($('saveText') || {}).textContent || ''}`); }
      });
      const run = store.saveVideo();
      if (flags['no-wait']) { run.catch(() => {}).finally(off); await sleep(300); return 'Saving started. Run jobs to see it, stop to stop it.'; }
      let r; try { r = await run; } finally { off(); }
      if (!r || !r.ok) fail(r && r.cancelled ? (r.error || 'Stopped. Nothing was saved.') : (r && r.error) || 'The video could not be saved.');
      return { data: r, text: `Saved ${r.name}${r.bytes ? `, ${(r.bytes / 1e6).toFixed(1)} MB` : ''}${r.seconds ? `, in ${Math.round(r.seconds)} s` : ''}.` };
    },
  },
  {
    usage: 'save-picture',
    text: 'Save picture, as the button does: the frame on screen, graded, full size, as a PNG (to Chrome\'s downloads).',
    run: async () => { needClip(); needIdle(); $('savePicBtn').click(); return 'Saving the picture of this frame (it goes where Chrome saves downloads).'; },
  },
  {
    usage: 'jobs',
    text: 'Everything running now: Save video, the AI repaint, the AI redo of a shot, distances, following a part, looking for cuts.',
    run: async () => {
      const out = [];
      if (store.busy.export) out.push({ job: 'save-video', text: `${($('saveText') || {}).textContent || ''} (${(($('saveBar') || {}).style || {}).width || ''})` });
      const P = aiPanel();
      if (P) {
        const a = aiParts(); if (visible(a.stop)) out.push({ job: 'ai-repaint', text: progText(a.prog) });
        const r = redoParts(); if (r && visible(r.stop)) out.push({ job: 'ai-redo', text: progText(r.prog) });
      }
      const J = await import('./panels/maskjobs.js');
      const d = J.jobOf('depth'); if (d) out.push({ job: 'distances', text: d.text });
      for (const t of things()) { const j = J.jobOf(`follow:${t.id}`); if (j) out.push({ job: `follow ${t.name}`, text: j.text }); }
      if (store.busy.shots) out.push({ job: 'finding cuts', text: ($('shotBusy') || {}).textContent || '' });
      return { data: out, text: out.length ? out.map((j) => `  ${j.job}: ${j.text}`).join('\n') : 'Nothing is running.' };
    },
  },
  {
    usage: 'stop',
    text: 'Stop everything running (Save video, AI repaint, AI redo, distances, following), through the page\'s own Cancel/Stop buttons.',
    run: async () => {
      const done = [];
      const c = $('saveCancel'); if (store.busy.export && c) { c.click(); done.push('Save video'); }
      if (aiPanel()) {
        const a = aiParts(); if (visible(a.stop)) { a.stop.click(); done.push('AI repaint'); }
        const r = redoParts(); if (r && visible(r.stop)) { r.stop.click(); done.push('AI redo of the shot'); }
      }
      const J = await import('./panels/maskjobs.js');
      if (J.jobOf('depth')) { J.stop('depth'); done.push('distances'); }
      for (const t of things()) if (J.jobOf(`follow:${t.id}`)) { J.stop(`follow:${t.id}`); done.push(`following ${t.name}`); }
      return { data: done, text: done.length ? `Stopping: ${done.join(', ')}.` : 'Nothing was running.' };
    },
  },
  {
    usage: 'ai-status',
    text: 'Can the AI run here (needs WanGP): repaint a frame, redo a shot, find people, work out distances.',
    run: async () => {
      const ai = await import('./ai.js'), J = await import('./panels/maskjobs.js');
      const s = await ai.aiStatus(), m = await J.status(true);
      const data = { reached: s.reached, wangp: s.wangp, repaint: s.frameEdit, redo: s.regrade, busy: !!s.busy, findPeople: !!m.click, follow: !!m.follow, distances: !!m.depth, detail: s.detail || J.why(m) };
      const yn = (v) => (v ? 'yes' : 'no');
      return { data, text: `WanGP ${yn(data.wangp)} · repaint a frame ${yn(data.repaint)} · redo a shot ${yn(data.redo)} · distances ${yn(data.distances)} · find people ${yn(data.findPeople)}${data.detail ? `\n${data.detail}` : ''}` };
    },
  },
  {
    usage: 'ai-repaint [words…] [--no-wait]',
    text: 'GPU JOB in WanGP (ask the user first): the AI repaints the shot\'s first frame into the look on screen, or into your words; its colours then go on the clip. Same as the AI tab\'s button.',
    run: async ({ args, flags, progress }) => {
      needClip(); needIdle();
      const a = aiParts();
      if (visible(a.stop)) fail('The AI is already repainting. Run jobs, or stop.');
      const words = args.join(' ').trim();
      if (store.selectTab) { if (store.layer && store.chooseLayer) store.chooseLayer(null); store.selectTab('match'); }
      if (words) { a.own.click(); const box = a.words[1]; box.value = words; box.dispatchEvent(new Event('input', { bubbles: true })); }
      else a.look.click();
      await sleep(50);
      if (a.go.disabled) fail((a.off && !a.off.hidden && a.off.textContent) || a.go.title || 'The AI cannot repaint now.');
      a.go.click();
      if (flags['no-wait']) { await sleep(500); return 'The AI is repainting the first frame of this shot. Run jobs to see it, stop to stop it.'; }
      await sleep(400);
      await waitWhile(() => visible(a.stop), () => { const t = progText(a.prog); if (t) progress(t); return t; }, 'The repaint');
      const t = progText(a.prog);
      if (/Cancelled|did not|could not|Open a clip|fail/i.test(t)) fail(t);
      return `${t} Undo takes the colours off. To redo the whole shot from it: ai-redo.`;
    },
  },
  {
    usage: 'ai-redo [--size 480|720|1080] [--no-wait]',
    text: 'GPU JOB in WanGP (ask the user first): after ai-repaint, the AI redraws every frame of the shot to match (Ripple). The new shot is offered on the page; your clip is never touched.',
    run: async ({ flags, progress }) => {
      needClip(); needIdle();
      const r = redoParts();
      if (!r || !r.go) fail('Repaint a frame first (ai-repaint); the redo starts from it.');
      if (visible(r.stop)) fail('The shot is already being redone. Run jobs, or stop.');
      if (flags.size !== undefined) {
        if (!['480', '720', '1080'].includes(String(flags.size))) fail('The size is 480, 720 or 1080.');
        r.size.value = String(flags.size); r.size.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (r.go.disabled) fail((r.why && r.why.textContent) || 'The redo cannot start now.');
      r.go.click();
      if (flags['no-wait']) { await sleep(500); return 'The AI is redoing the shot. Run jobs to see it, stop to stop it.'; }
      await sleep(400);
      await waitWhile(() => visible(r.stop), () => { const t = progText(r.prog); if (t) progress(t); return t; }, 'The redo', 3 * 3600_000);
      const t = progText(r.prog);
      if (/Cancelled|did not|could not|fail/i.test(t)) fail(t);
      return `${t} The page offers "Keep it: open the new shot" or "Throw it away".`;
    },
  },
  {
    usage: 'ai-depth [--all] [--no-wait]',
    text: 'GPU JOB in WanGP (ask the user first): work out the distances of the shot on screen (--all: every shot without them), for fog, lens blur and By distance layers.',
    run: async ({ flags, progress }) => {
      needClip();
      const J = await import('./panels/maskjobs.js'), st = await J.status(true);
      if (!st.depth) fail(J.why(st));
      if (J.jobOf('depth')) fail('The distances are already being worked out. Run jobs, or stop.');
      const run = J.depth(store, { all: !!flags.all });
      if (flags['no-wait']) { await sleep(300); return 'Working out the distances. Run jobs to see it, stop to stop it.'; }
      const tick = setInterval(() => { const j = J.jobOf('depth'); if (j) progress(j.text); }, 1000);
      let ok; try { ok = await run; } finally { clearInterval(tick); }
      if (!ok) fail(store.lastSay && /Stopped/.test(store.lastSay) ? store.lastSay : 'The distances could not be worked out.');
      return 'This shot has distances now.';
    },
  },
];
function f0shape(ops, t) { return t.kind === 'area' && ops.some(([f, v]) => f === 'shape.on' && v === false); }

function describe() {
  const c = store.clip;
  if (!c) return 'no clip open';
  const it = store.current();
  return `${c.name} · frame ${store.frame + 1}/${c.info.frames} · shot ${store.shot + 1}/${store.project.shots.length}${it ? ` · ${it.name}` : ''}`;
}

export const link = linkTool('grade', commands, { describe });
export { commands };
