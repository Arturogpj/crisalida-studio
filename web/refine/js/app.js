// Morpho · the page. The engine and every note live on disk behind ../api/refine; the browser only keeps a cache.
import { get, post, put, del, api, fileUrl, frameUrl, hubJSON, shared } from './api.js';
import { initStage } from './stage.js';
import { initCompare } from './compare.js';
import { drawNet, fitCanvas, ONE } from './net.js';
import { thingCentre, ago, esc } from './geometry.js';
import { linkAgent } from './agent.js';

const $ = (id) => document.getElementById(id);

const MODE_NAMES = { upscale: 'Upscale and enhance', objects: 'Refine objects', hdr: 'Convert to HDR' };
const SIZE_NAMES = { fullhd: 'Full HD (1920 x 1088)', '2k': '2K (2048 x 1152)' };
const SPEED_NAMES = { fast: 'Fast', full: 'Full (slower)' };
const ENGINE_NAMES = { ltx: 'LTX', taomate: 'TaoMate' };
const HOW_NAMES = { one: 'One whole video', apart: 'Each shot its own file' };

const VE_DEFAULT = {
  neural: false, dlss: false, fast_hdr: false, fast_finish: false, hdr_engine: 'ltx',
  nr_style: 0, nr_intensity: 1.0, nr_passes: 1, nr_tone: 1.0, nr_structure: 1.0, nr_skin: 1.0,
  nr_automask: false, nr_mask: '', nr_flow: 'high', nr_depth: false, nr_depth_res: 'full',
  dlss_mode: 'Quality', dlss_preset: 'Default',
  hdr_contrast: 100, hdr_saturation: 100, hdr_middle_gray: 50, hdr_peak: 1000,
  skin: false, skin_who: 'woman-41', skin_sharp: 0.3, skin_strength: 0.3, skin_pores: 1, skin_lines: 0, skin_freckles: 0, skin_seed: 0, skin_shine: 1, skin_own: {},
};
const DLSS_MODES = ['DLAA', 'Quality', 'Balanced', 'Performance', 'Ultra Performance'];
const DLSS_FACTORS = { DLAA: 1, Quality: 1.5, Balanced: 1.724, Performance: 2, 'Ultra Performance': 3 };

const state = {
  brand: null, status: null, settings: null, preview: false, ve: { ...VE_DEFAULT }, veStatus: null,
  source: null, shot: 0, clip: null, frames: 1, clipInfo: null, frame: 0,
  mode: 'upscale', size: 'fullhd', speed: 'fast', how: 'one',
  engine: 'ltx', tao: { model: '', lora: null, lora_strength: 2, repaint: 0.65, faces: false }, taoInfo: null, ltx: { model: '', lora: '', lora_strength: 1 }, ltxInfo: null, taoNotes: { photos: [], text: '', sentence: '' }, noBoxes: false,
  notes: null, layout: null, sel: null, pick: 'things', showSquares: true,
  step: 1, job: null, result: null, results: [], videos: [], known: [],
  project: { name: '', modified: null }, dirty: false, view: 'picture',
};
window.__morpho = state;   // handy when looking at the page from the browser's console

// ---------- small helpers ----------
let toastTimer = 0;
function toast(text, bad = false) {
  const el = $('toast');
  el.textContent = text;
  el.className = 'toast' + (bad ? ' bad' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, bad ? 7000 : 4200);
}
// (failures + lastError let the AI link tell the command line what went wrong, in the same words as the toast)
let failures = 0, lastError = '';
async function attempt(job, quietOk = true) {
  try { return await job(); } catch (error) {
    failures += 1; lastError = error.message || String(error);
    toast(lastError, true); if (!quietOk) throw error; return null;
  }
}
const debounce = (fn, ms) => { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));
const selectedThing = () => (state.sel?.kind === 'thing' ? state.notes?.things.find((t) => t.id === state.sel.id) : null);
const multiShot = () => (state.source?.shots.length || 0) > 1;

// ---------- the finish steps (Neural DLSS, Bigger with DLSS, Real skin, Fast HDR) ----------
// Settings kept by a Morpho before 1.16.0, when Pores started at 100 % (older() in refine/skin.py does the same): never used = start soft, used = keep that look.
const SKIN_BEFORE = { skin_who: 'woman-41', skin_sharp: 0, skin_strength: 1, skin_pores: 1, skin_lines: 0, skin_freckles: 0, skin_seed: 0, skin_shine: 1 };
function withVe(ve) {
  const v = ve || {}, keys = Object.keys(SKIN_BEFORE);
  if (v.skin_strength === undefined) return { ...VE_DEFAULT, ...v };
  if (!v.skin && keys.every((k) => (v[k] ?? SKIN_BEFORE[k]) === SKIN_BEFORE[k])) return { ...VE_DEFAULT, ...v, ...Object.fromEntries(keys.map((k) => [k, VE_DEFAULT[k]])) };
  return { ...VE_DEFAULT, ...SKIN_BEFORE, ...v };
}
const veOf = () => (state.ve = { ...VE_DEFAULT, ...(state.ve || {}) });
const ltxHdr = () => state.mode === 'hdr' && veOf().hdr_engine !== 'fast';
const fastHdrOn = () => (state.mode === 'hdr' ? veOf().hdr_engine === 'fast' : !!veOf().fast_hdr);
const dlssFinal = (w, h) => { const f = DLSS_FACTORS[veOf().dlss_mode] || 1; return [Math.round(w * f) & ~1, Math.round(h * f) & ~1]; };
const skippingRefine = () => { const ve = veOf(); return !!ve.fast_finish && (ve.neural || ve.dlss || skinOn() || fastHdrOn()) && !ltxHdr(); };
// Real skin (an older Helicon in WanGP has no `skin` in its settings, and then the step is not shown).
const hasSkin = () => state.settings?.ve?.skin !== undefined;
const skinOn = () => hasSkin() && !!veOf().skin && !ltxHdr() && !state.source?.hdr;
// Speed is for the whole-picture refine. An older Helicon still running in WanGP has no `speed` and always renders the full way.
const hasSpeed = () => !!state.settings?.speed;
const speedCounts = () => hasSpeed() && state.mode !== 'objects' && !ltxHdr() && !skippingRefine() && !taoOn();
const speedOut = () => (hasSpeed() ? { speed: state.speed } : {});
// TaoMate is the other way to make the whole picture bigger. An older Helicon in WanGP has no `engine`: then the page is LTX only, as before.
const hasTao = () => !!state.settings?.engine;
const taoOn = () => hasTao() && state.engine === 'taomate' && state.mode === 'upscale';
const engineOut = () => ({ ...(hasTao() ? { engine: state.engine, taomate: state.tao } : {}), ...(hasLtxOwn() ? { ltx: state.ltx } : {}) });
// The person's own model and LoRA for LTX. An older Helicon in WanGP has no `ltx` in its settings: then the group is not there.
const hasLtxOwn = () => !!state.settings?.ltx;
const ltxOwnOn = () => hasLtxOwn() && !taoOn() && !ltxHdr() && !skippingRefine();
async function loadLtxInfo() {
  if (!hasLtxOwn()) return;
  const info = await get('ltx').catch(() => null);
  if (info) { state.ltxInfo = info; renderQuality(); renderRender(); }
}
async function saveLtx() {
  if (!hasLtxOwn()) return null;
  const s = await attempt(() => put('settings', { ltx: state.ltx }));
  if (s) { state.settings = s; state.ltx = s.ltx; await loadLtxInfo(); }
  return s;
}
async function setLtx(patch) {
  state.ltx = { ...state.ltx, ...patch };
  renderQuality(); renderRender(); markDirty();
  return saveLtx();
}
const syncEngine = () => { state.noBoxes = taoOn(); };
async function loadTaoInfo() {
  if (!hasTao()) return;
  const info = await get('taomate').catch(() => null);
  if (!info) return;
  state.taoInfo = info;
  if (!info.ok && state.engine === 'taomate') state.engine = 'ltx';
  syncEngine(); renderEngine(); renderDescribe(); renderQuality(); renderRender(); renderSums();
}
async function saveEngine() {
  if (!hasTao()) return null;
  const s = await attempt(() => put('settings', { engine: state.engine, taomate: state.tao }));
  if (s) { state.settings = s; state.tao = s.taomate; await loadTaoInfo(); }
  return s;
}
async function loadTaoNotes() {
  if (!hasTao() || !state.source) return;
  const n = await get('taomate/photos', { source: state.source.source }).catch(() => null);
  if (n) state.taoNotes = n;
}
let taoSaving = Promise.resolve();
const pushTao = debounce(() => {
  if (!hasTao() || !state.source) return;
  const source = state.source.source, body = { source, photos: state.taoNotes.photos, text: state.taoNotes.text };
  taoSaving = taoSaving.then(() => put('taomate/photos', body)).then((n) => {
    if (n && state.source?.source === source) { state.taoNotes.sentence = n.sentence; const el = $('taoText'); if (el) el.placeholder = n.sentence; }
  }).catch((error) => { failures += 1; lastError = error.message || String(error); toast(lastError, true); });
}, 350);
function commitTao() { pushTao(); markDirty(); renderSums(); renderRender(); }
async function setEngine(engine) {
  if (!hasTao() || !(engine in ENGINE_NAMES) || engine === state.engine) return;
  if (engine === 'taomate' && state.taoInfo && !state.taoInfo.ok) { toast(state.taoInfo.why, true); return; }
  state.engine = engine;
  syncEngine();
  state.sel = null;
  if (state.clip) await loadLayout();
  setPick(state.pick);
  renderEngine(); renderDescribe(); renderQuality(); renderRender(); renderSums(); markDirty();
  await saveEngine();
}
async function setTao(patch) {
  state.tao = { ...state.tao, ...patch };
  renderQuality(); renderRender(); renderSums(); markDirty();
  return saveEngine();
}
async function addTaoPhotos(files, words = '') {
  const max = state.taoInfo?.max_photos || 6;
  for (const file of files) {
    if (state.taoNotes.photos.length >= max) { toast(`TaoMate takes ${max} photos at most. Remove one first.`, true); break; }
    const kept = await attempt(() => post('photo', file, { name: file.name }));
    if (!kept) continue;
    const used = state.taoNotes.photos.map((p) => Number(p.id) || 0);
    state.taoNotes.photos.push({ id: String((used.length ? Math.max(...used) : 0) + 1), photo: kept.photo, text: words, only: null });
  }
  commitTao(); renderDescribe();
  if (!words) document.querySelector('.tao-photos li:last-child input')?.focus();
}
function removeTaoPhoto(id) {
  state.taoNotes.photos = state.taoNotes.photos.filter((p) => p.id !== id);
  commitTao(); renderDescribe();
}
async function saveSpeed() {
  if (!hasSpeed()) return null;
  const s = await attempt(() => put('settings', { speed: state.speed }));
  if (s) state.settings = s;
  return s;
}
async function saveVe() {
  const s = await attempt(() => put('settings', { ve: veOf() }));
  if (s) state.settings = s;
  return s;
}
function setVe(patch) {
  Object.assign(veOf(), patch);
  saveVe();
  renderQuality(); renderRender(); renderSums(); renderStrip();
  markDirty();
  if (state.view === 'skin') askSkin();
}

function markDirty() {
  state.dirty = true;
  $('dirty').hidden = false;
  $('dirty').textContent = state.project.name ? 'unsaved changes — kept here for now' : 'not named yet — kept here for now';
  updateNameBar();
  scheduleHistory();
  rememberLast();
}
function updateNameBar() {
  const bar = $('nameBar');
  if (bar) bar.hidden = !(state.source && !state.project.name);
}
$('nameBarSave')?.addEventListener('click', () => save());

// ---------- history: click a step to go back to it (linear, capped, this page only) ----------
const HISTORY_MAX = 50;
let historyStack = [], lastHistoryClip = null;       // [{label, snap}] oldest first; current point = historyIndex
let historyIndex = -1, historyTimer = 0, restoringHistory = false;
const snapNow = () => JSON.stringify({
  clip: state.clip, notes: state.notes, mode: state.mode, size: state.size, ...speedOut(), how: state.how, ve: veOf(),
  ...engineOut(), ...(hasTao() ? { taoNotes: { photos: state.taoNotes.photos, text: state.taoNotes.text } } : {}),
  ticked: state.source?.shots?.map((s) => !!s.ticked) || null,
});
function inferLabel(prev, cur) {
  const a = JSON.parse(prev), b = JSON.parse(cur);
  if (JSON.stringify(a.ve) !== JSON.stringify(b.ve)) return 'Changed the finish steps';
  if (a.mode !== b.mode) return `Changed to ${MODE_NAMES[b.mode] || b.mode}`;
  if (a.engine && a.engine !== b.engine) return `Changed to ${ENGINE_NAMES[b.engine] || b.engine}`;
  if (JSON.stringify(a.taomate) !== JSON.stringify(b.taomate)) return 'Changed a TaoMate setting';
  if (JSON.stringify(a.ltx) !== JSON.stringify(b.ltx)) return 'Changed the model or the LoRA';
  if (JSON.stringify(a.taoNotes) !== JSON.stringify(b.taoNotes)) return 'Changed the photos';
  if (a.size !== b.size) return `Changed size to ${SIZE_NAMES[b.size] || b.size}`;
  if (a.speed && a.speed !== b.speed) return `Changed speed to ${SPEED_NAMES[b.speed] || b.speed}`;
  if (a.how !== b.how) return `Changed to ${HOW_NAMES[b.how] || b.how}`;
  if (JSON.stringify(a.ticked) !== JSON.stringify(b.ticked)) return 'Changed which shots are ticked';
  const ta = a.notes?.things || [], tb = b.notes?.things || [];
  if (tb.length > ta.length) return 'Added a thing';
  if (tb.length < ta.length) return 'Removed a thing';
  if (JSON.stringify(a.notes?.squares) !== JSON.stringify(b.notes?.squares)) return 'Wrote square words';
  if (JSON.stringify(ta.map((t) => t.keys)) !== JSON.stringify(tb.map((t) => t.keys))) return 'Moved a thing';
  if (ta.some((t, i) => t.name !== tb[i]?.name || t.text !== tb[i]?.text || t.photo !== tb[i]?.photo)) return 'Edited a thing';
  return 'Edited notes';
}
function scheduleHistory() {
  if (restoringHistory || !state.clip || !state.notes) return;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    const snap = snapNow();
    const cur = historyStack[historyIndex];
    if (cur?.snap === snap) return;
    // a new edit after jumping back drops the steps after the jump point
    historyStack = historyStack.slice(0, historyIndex + 1);
    const label = cur ? inferLabel(cur.snap, snap) : 'Opened the clip';
    const now = Date.now();
    if (historyStack.length && now - (historyStack[historyStack.length - 1].at || 0) < 1500
        && ['Edited notes', 'Wrote square words', 'Changed the photos', 'Moved a thing', 'Edited a thing'].includes(label)) {
      historyStack[historyStack.length - 1] = { label, snap, at: now };   // typing/dragging = one step
    } else {
      historyStack.push({ label, snap, at: now });
      if (historyStack.length > HISTORY_MAX) historyStack.splice(0, historyStack.length - HISTORY_MAX);
    }
    historyIndex = historyStack.length - 1;
    paintHistoryButtons();
  }, 700);
}
function paintHistoryButtons() {
  const u = $('undoBtn'), r = $('redoBtn');
  if (u) u.disabled = historyIndex <= 0;
  if (r) r.disabled = historyIndex >= historyStack.length - 1;
}
function applySnap(snap) {
  const s = JSON.parse(snap);
  restoringHistory = true;
  try {
    state.notes = s.notes; state.mode = s.mode; state.size = s.size; state.how = s.how; state.ve = withVe(s.ve);
    if (s.speed in SPEED_NAMES && s.speed !== state.speed) { state.speed = s.speed; saveSpeed(); }
    if (s.engine in ENGINE_NAMES && hasTao()) {
      const changed = s.engine !== state.engine;
      state.engine = s.engine; state.tao = { ...state.tao, ...(s.taomate || {}) };
      if (s.taoNotes) { state.taoNotes = { ...state.taoNotes, ...s.taoNotes }; pushTao(); }
      syncEngine(); renderEngine(); setPick(state.pick); saveEngine();
      if (changed) loadLayout().then(() => { stage.drawOverlay(); renderQuality(); renderRender(); });
    }
    if (s.ltx && hasLtxOwn() && JSON.stringify(s.ltx) !== JSON.stringify(state.ltx)) { state.ltx = { ...state.ltx, ...s.ltx }; saveLtx(); }
    saveVe();
    if (Array.isArray(s.ticked) && state.source) s.ticked.forEach((t, i) => { if (state.source.shots[i]) state.source.shots[i].ticked = t; });
    if (!selectedThing() && state.sel?.kind === 'thing') state.sel = null;
    pushNotes(); renderDescribe(); renderQuality(); renderRender(); renderStrip(); renderSums(); stage.drawOverlay();
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
  } finally { restoringHistory = false; }
  paintHistoryButtons();
}
function jumpHistory(index) {
  if (index < 0 || index >= historyStack.length || index === historyIndex) return;
  historyIndex = index;
  applySnap(historyStack[index].snap);
  markDirtyLight();
  if (state.view === 'skin') askSkin();
}
function markDirtyLight() {   // undo/redo/jump: dirty, but do not record a new history step
  state.dirty = true;
  const d = $('dirty'); if (d) { d.hidden = false; d.textContent = state.project.name ? 'unsaved changes — kept here for now' : 'not named yet — kept here for now'; }
}
$('undoBtn')?.addEventListener('click', () => jumpHistory(historyIndex - 1));
$('redoBtn')?.addEventListener('click', () => jumpHistory(historyIndex + 1));
$('historyBtn')?.addEventListener('click', () => {
  const list = $('historyList');
  list.innerHTML = historyStack.length
    ? historyStack.map((h, i) => `<li><button class="tb" type="button" data-hist="${i}" ${i === historyIndex ? 'aria-current="true"' : ''} style="${i > historyIndex ? 'opacity:.4' : ''}">${i === historyIndex ? '● ' : ''}${esc(h.label)}</button></li>`).join('')
    : '<li class="dlg-note">Nothing yet. Your edits will appear here, newest at the bottom.</li>';
  list.querySelectorAll('[data-hist]').forEach((b) => b.addEventListener('click', () => { jumpHistory(Number(b.dataset.hist)); $('historyDlg').close(); }));
  $('historyDlg').showModal();
});
$('statusPill')?.addEventListener('click', () => location.reload());

// ---------- the stage ----------
const stage = initStage(state, {
  onPlay: () => { if (state.view === 'skin') setView('picture'); },
  onShown: (n) => paintNet(n),
  onFrame: () => { rememberLast(); renderThingHint(); if (state.view === 'skin') askSkin(); },
  selectThing(id, { quiet } = {}) {
    state.sel = { kind: 'thing', id };
    stage.drawOverlay();
    if (!quiet) { renderDescribe(); openStep(3, { keep: true }); }
  },
  selectSquare(col, row) {
    state.sel = { kind: 'square', col, row };
    stage.drawOverlay();
    renderDescribe();
    openStep(3, { keep: true });
    $('sqWords')?.focus();
  },
  placeThing(spot) { placeThing(spot); },
  moveThing(thing, spot, { live }) { setPlace(thing, spot); if (!live) commitNotes(); },
  thingChanged(thing, { live }) {
    if (!live) { commitNotes(); renderDescribe(); }
  },
});

function setPlace(thing, spot) {
  const info = state.clipInfo;
  const point = [Math.min(Math.max(spot[0], 0), info.w), Math.min(Math.max(spot[1], 0), info.h)].map((v) => Math.round(v * 100) / 100);
  if (thing.moves) thing.keys[String(state.frame)] = point;
  else thing.keys = { [String(state.frame)]: point };
}

function newId() {
  const used = state.notes.things.map((t) => Number(t.id)).filter((n) => Number.isInteger(n));
  return String((used.length ? Math.max(...used) : 0) + 1);
}

function placeThing(spot) {
  if (!state.notes) return;
  if (taoOn()) { toast('TaoMate needs no boxes. Add your photos in step 3.'); return; }
  if (ltxHdr()) { toast('Convert to HDR by LTX uses the squares only. Switch to Squares to describe a part of the picture.'); return; }
  let thing = selectedThing();
  if (!thing) {
    thing = { id: newId(), name: `Thing ${state.notes.things.length + 1}`, text: '', photo: '', size: 0.2, moves: false, keys: {}, trust: 1.0 };
    state.notes.things.push(thing);
  }
  setPlace(thing, spot);
  state.sel = { kind: 'thing', id: thing.id };
  stage.drawOverlay();
  commitNotes();
  renderDescribe();
  openStep(3, { keep: true });
}

function addThing() {
  if (!state.clipInfo) { toast('Put your video in step 1 first.'); return; }
  if (taoOn()) { toast('TaoMate needs no boxes. Add your photos in step 3.'); return; }
  if (ltxHdr()) { toast('Convert to HDR by LTX uses the squares only.'); return; }
  const thing = { id: newId(), name: `Thing ${state.notes.things.length + 1}`, text: '', photo: '', size: 0.2, moves: false,
    keys: { [String(state.frame)]: [state.clipInfo.w / 2, state.clipInfo.h / 2] }, trust: 1.0 };
  state.notes.things.push(thing);
  state.sel = { kind: 'thing', id: thing.id };
  setPick('things');
  commitNotes();
  renderDescribe();
  openStep(3, { keep: true });
  toast('New box in the middle of the picture. Drag it onto the thing it is for.');
}

// ---------- notes: saved on disk, per clip ----------
let saving = Promise.resolve();
const pushNotes = debounce(() => {
  if (!state.clip || !state.notes) return;
  const body = { clip: state.clip, mode: state.mode, squares: state.notes.squares, things: state.notes.things };
  const clip = state.clip, mode = state.mode;
  saving = saving.then(() => put('notes', body)).then((saved) => {
    if (saved && clip === state.clip && mode === state.mode) {
      // keep the browser's copy (the same values), but take the server's cleaned fields
      for (const thing of saved.things) {
        const mine = state.notes.things.find((t) => t.id === thing.id);
        if (mine) { mine.size = thing.size; mine.trust = thing.trust; mine.name = mine.name.trim() ? mine.name : thing.name; }
      }
    }
  }).catch((error) => { failures += 1; lastError = error.message || String(error); toast(lastError, true); });
}, 350);
function commitNotes() {
  pushNotes();
  markDirty();
  renderSums();
  stage.drawOverlay();
}

// ---------- step sheet ----------
function openStep(n, { keep = false } = {}) {
  state.step = n;
  document.querySelectorAll('.step').forEach((el) => {
    const on = Number(el.dataset.step) === n;
    el.classList.toggle('open', on);
    el.querySelector('.step-head').setAttribute('aria-expanded', String(on));
  });
  if (!keep) document.querySelector(`.step[data-step="${n}"] .step-head`)?.scrollIntoView({ block: 'nearest' });
}
document.querySelectorAll('.step-head').forEach((head) => head.addEventListener('click', () => {
  const n = Number(head.closest('.step').dataset.step);
  openStep(state.step === n ? 0 : n);
}));

function renderSums() {
  $('sum1').textContent = state.source ? state.source.name : '';
  $('sum2').textContent = taoOn() ? 'Upscale · TaoMate' : MODE_NAMES[state.mode];
  const things = ltxHdr() ? 0 : (state.notes?.things.length || 0);
  const squares = state.mode === 'objects' ? 0 : Object.values(state.notes?.squares || {}).filter((t) => t.trim()).length;
  $('sum3').textContent = state.notes ? [things && `${things} thing${things > 1 ? 's' : ''}`, squares && `${squares} square${squares > 1 ? 's' : ''}`].filter(Boolean).join(' · ') || 'nothing yet' : '';
  if (taoOn()) { const n = state.taoNotes.photos.length; $('sum3').textContent = n ? `${n} photo${n > 1 ? 's' : ''}` : 'no photos yet'; }
  const ve = veOf();
  $('sum4').textContent = [(state.mode === 'objects' ? 'own size' : (state.size === '2k' ? '2K' : 'Full HD')), speedCounts() && SPEED_NAMES[state.speed], taoOn() && state.tao.faces && 'extra faces',
    ve.neural && 'Neural DLSS', ve.dlss && 'DLSS bigger', skinOn() && 'Real skin', fastHdrOn() && 'Fast HDR', ve.fast_finish && 'only these'].filter(Boolean).join(' · ');
  const job = state.job;
  $('sum5').textContent = job && ['queued', 'running'].includes(job.state) ? `${Math.round((job.progress || 0) * 100)}%` : job?.state === 'done' ? 'done' : '';
  document.querySelectorAll('#modeChoices [data-mode]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
}

// ---------- step 1: source ----------
async function loadVideos() {
  const data = await attempt(() => get('videos', { limit: 60 }));
  if (!data) return;
  state.videos = data.videos;
  renderVideos();
}
function renderVideos() {
  const list = $('recent');
  if (!state.videos.length) { list.innerHTML = '<li class="none">No videos in WanGP\'s outputs folder yet.</li>'; return; }
  list.innerHTML = state.videos.map((v, i) => `<li><button type="button" data-i="${i}" aria-current="${state.source?.source === v.path}">` +
    `<img class="rt" loading="lazy" alt="" src="${frameUrl(v.path, 12, 320)}"><span><span class="rn">${esc(v.name)}</span>` +
    `<span class="rd">${esc(v.where)} · ${ago(v.modified)}</span></span></button></li>`).join('');
}
$('recent').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-i]');
  if (button) chooseSource(state.videos[Number(button.dataset.i)].path);
});
$('refreshVideos').addEventListener('click', loadVideos);
$('drop').addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('fileInput').click(); } });
$('fileInput').addEventListener('change', () => { const f = $('fileInput').files[0]; if (f) uploadSource(f); $('fileInput').value = ''; });
$('emptyChoose').addEventListener('click', () => { openStep(1); $('fileInput').click(); });

async function uploadSource(file) {
  if (/\.morpho$/i.test(file.name) || /\.json$/i.test(file.name)) { openProjectText(await file.text(), file.name); return; }
  showLoading(`Bringing in ${file.name}`);
  const done = await attempt(() => post('upload', file, { name: file.name }));
  showLoading(false);
  if (!done) return;
  if (done.still) toast('Picture loaded as a short still clip. The refined picture is also saved as a PNG in WanGP\'s outputs folder.');
  await chooseSource(done.path);
  loadVideos();
}

function showLoading(text) {
  $('loading').hidden = !text;
  if (text) $('loading').textContent = text;
}

async function chooseSource(path, { shot = 0, frame = null } = {}) {
  showLoading('Reading the video and finding its shots');
  const data = await attempt(() => get('source', { path }));
  if (!data) { showLoading(false); return; }
  state.source = data;
  state.result = null;
  setView('picture');
  $('viewCompare').disabled = true;
  lastResultFor(data.source);
  await loadTaoNotes();
  await openShot(Math.min(shot, data.shots.length - 1), { frame });
  showLoading(false);
  renderVideos();
  if (state.step === 1) openStep(2);
}

async function openShot(index, { frame = null } = {}) {
  if (!state.source) return;
  stage.pause();
  showLoading(multiShot() ? 'Cutting the shots' : 'Opening');
  const data = await attempt(() => post('open', { source: state.source.source, shot: index, mode: state.mode }));
  showLoading(false);
  if (!data) return;
  state.source = { ...state.source, shots: data.shots, total: data.total, info: data.info };
  state.shot = data.shot;
  state.clip = data.clip;
  state.frames = data.frames;
  state.clipInfo = data.clip_info;
  state.notes = data.notes;
  if (lastHistoryClip !== state.clip) { lastHistoryClip = state.clip; historyStack = []; historyIndex = -1; paintHistoryButtons(); scheduleHistory(); }
  state.frame = frame ?? Math.floor(data.frames / 2);
  if (state.sel?.kind === 'thing' && !state.notes.things.some((t) => t.id === state.sel.id)) state.sel = null;
  if (!state.sel && state.notes.things.length && !ltxHdr()) state.sel = { kind: 'thing', id: state.notes.things[state.notes.things.length - 1].id };
  if (state.sel?.kind === 'square' && (state.sel.col >= state.notes.cols || state.sel.row >= state.notes.rows)) state.sel = null;
  await loadLayout();
  document.body.classList.add('has-clip');
  $('empty').hidden = true;
  $('pic').hidden = state.view === 'skin';
  $('scrub').hidden = false;
  $('strip').hidden = false;
  stage.setClip();
  skinShown = null; skinFaceAt = null;
  netClip = null; if (netOn()) loadNet();
  if (state.view === 'skin') { closeSkin(); refreshSkin(); }
  renderStrip();
  renderDescribe();
  renderQuality();
  renderRender();
  renderSums();
  rememberLast();
}

async function loadLayout() {
  if (!state.clip) return;
  const lay = await attempt(() => get('layout', { clip: state.clip, mode: state.mode, frame: state.frame, size: state.size, engine: taoOn() ? 'taomate' : undefined }));
  if (lay) state.layout = lay;
}

// ---------- shot strip ----------
function renderStrip() {
  const src = state.source;
  if (!src) return;
  const many = src.shots.length > 1;
  $('shotCount').textContent = `${src.shots.length} shot${many ? 's' : ''}`;
  $('joinBtn').disabled = state.shot <= 0;
  $('howSeg').hidden = !many || ltxHdr();
  $('howSeg').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.how === state.how)));
  $('shots').innerHTML = many ? src.shots.map((shot) => `<div class="shot${shot.index === state.shot ? ' on' : ''}${shot.ticked ? '' : ' off'}" role="listitem">` +
    `<button class="thumb" type="button" data-shot="${shot.index}" aria-label="Shot ${shot.index + 1}, ${shot.seconds} seconds" aria-current="${shot.index === state.shot}">` +
    `<img alt="" loading="lazy" src="${frameUrl(src.source, Math.floor((shot.start + shot.end) / 2), 320)}" style="width:100%;height:100%;object-fit:cover;display:block"></button>` +
    `<span class="meta"><input class="tick" type="checkbox" data-tick="${shot.index}" ${shot.ticked ? 'checked' : ''} aria-label="Do shot ${shot.index + 1}">` +
    `<span class="n">${shot.index + 1}</span><span class="s">${shot.seconds.toFixed(1)} s</span></span></div>`).join('') : '';
  $('stripNote').textContent = ltxHdr()
    ? 'Convert to HDR by LTX renders the whole video in one go: the shots are not used. Neural DLSS and Bigger with DLSS still run first, on the normal-colour clip.'
    : many
      ? (state.how === 'one'
        ? (state.mode === 'objects'
          ? 'One whole video: ticked shots get their boxed things refined, the others stay exactly as they are. The sound is kept.'
          : 'One whole video: ticked shots are made bigger and sharper, the others are only enlarged to the same size, so they look softer. The sound is kept.')
        : 'Each shot its own file: only the ticked shots are saved, one file per shot, each with its own piece of the sound.')
      : 'One shot. Is there a cut in this video? Go to the first frame after the cut, then press Cut here.';
}
$('shots').addEventListener('click', (event) => {
  const thumb = event.target.closest('[data-shot]');
  if (thumb) openShot(Number(thumb.dataset.shot));
});
$('shots').addEventListener('change', async (event) => {
  const box = event.target.closest('[data-tick]');
  if (!box) return;
  setTicks([...document.querySelectorAll('[data-tick]')].filter((b) => b.checked).map((b) => Number(b.dataset.tick)));
});
async function setTicks(ticked) {
  const data = await attempt(() => put('shots/ticks', { source: state.source.source, ticked }));
  if (data) { state.source = { ...state.source, shots: data.shots }; renderStrip(); renderRender(); markDirty(); }
  else renderStrip();
}
$('howSeg').addEventListener('click', (event) => {
  const b = event.target.closest('[data-how]');
  if (b) setHow(b.dataset.how);
});
function setHow(how) {
  state.how = how;
  renderStrip(); renderRender(); markDirty();
}
async function cutHere() {
  if (!state.source) return;
  const data = await attempt(() => post('shots/cut', { source: state.source.source, shot: state.shot, frame: state.frame }));
  if (!data) return;
  state.source = { ...state.source, shots: data.shots };
  toast(data.message);
  await openShot(data.shot, { frame: 0 });
  markDirty();
}
async function joinBefore() {
  if (!state.source) return;
  const data = await attempt(() => post('shots/join', { source: state.source.source, shot: state.shot }));
  if (!data) return;
  state.source = { ...state.source, shots: data.shots };
  toast(data.message);
  await openShot(data.shot);
  markDirty();
}
$('cutBtn').addEventListener('click', cutHere);
$('joinBtn').addEventListener('click', joinBefore);

// ---------- step 2: what to do ----------
$('modeChoices').addEventListener('click', (event) => {
  const b = event.target.closest('[data-mode]');
  if (b) setMode(b.dataset.mode);
});
$('engineChoices').addEventListener('click', (event) => {
  const b = event.target.closest('[data-pick]');
  if (b) setEngine(b.dataset.pick);
});
$('engineChoices').addEventListener('keydown', (event) => {
  if (!/^Arrow/.test(event.key)) return;
  event.preventDefault(); event.stopPropagation();
  const next = state.engine === 'ltx' ? 'taomate' : 'ltx';
  setEngine(next);
  document.querySelector(`[data-pick="${next}"]`).focus();
});
// LTX or TaoMate: shown under Upscale and enhance, only when the Helicon in WanGP knows both.
function renderEngine() {
  const on = hasTao() && state.mode === 'upscale';
  $('engineChoices').hidden = !on;
  $('upscaleText').textContent = on ? 'Makes the whole video bigger and sharper. Pick how:' : 'Makes the whole video bigger and sharper. Things you mark get extra care, each with its own words and photo.';
  const cannot = !!state.taoInfo && !state.taoInfo.ok;
  document.querySelectorAll('[data-pick]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.pick === state.engine)));
  document.querySelector('[data-pick="taomate"]').setAttribute('aria-disabled', String(cannot));
  $('taomateText').textContent = cannot ? state.taoInfo.why : 'For shots that move. It copies real detail from your photos onto the whole video. No boxes to draw.';
  $('pickSeg').hidden = state.view !== 'picture' || taoOn() || netOn();
}
$('modeChoices').addEventListener('keydown', (event) => {
  const order = ['upscale', 'objects', 'hdr'];
  const d = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (!d) return;
  event.preventDefault();
  const next = order[(order.indexOf(state.mode) + d + order.length) % order.length];
  setMode(next);
  document.querySelector(`[data-mode="${next}"]`).focus();
});
async function setMode(mode) {
  if (mode === state.mode) return;
  state.mode = mode;
  if (mode === 'objects' && state.pick === 'squares') state.pick = 'things';
  if (mode === 'hdr' && veOf().hdr_engine !== 'fast') state.pick = 'squares';
  state.sel = null;
  syncEngine(); renderEngine();
  renderSums();
  setPick(state.pick);
  if (state.source) await openShot(state.shot, { frame: state.frame });
  else { renderDescribe(); renderQuality(); renderRender(); }
  markDirty();
}

// ---------- what clicking the picture does ----------
function setPick(pick) {
  if (pick === 'squares' && state.mode === 'objects') pick = 'things';
  if (pick === 'things' && ltxHdr()) pick = 'squares';
  state.pick = pick;
  $('pickThings').setAttribute('aria-pressed', String(pick === 'things'));
  $('pickSquares').setAttribute('aria-pressed', String(pick === 'squares'));
  $('pickThings').disabled = ltxHdr();
  $('pickSquares').disabled = state.mode === 'objects';
  stage.drawOverlay();
  renderThingHint();
}
$('pickThings').addEventListener('click', () => setPick('things'));
$('pickSquares').addEventListener('click', () => setPick('squares'));

function renderThingHint() {
  const thing = selectedThing();
  let text = '';
  if (!state.clip) text = '';
  else if (taoOn()) text = 'TaoMate works on the whole picture: add your photos in step 3.';
  else if (state.pick === 'squares') text = 'Click a square, then write what is in that part of the picture.';
  else if (!thing) text = 'Click a face or an object in the picture to give it its own box.';
  else if (thing.moves) text = `${thing.name} follows its places (${Object.keys(thing.keys).length} so far). Move along the frames: wherever the box is off, drag it onto the thing again.`;
  else text = `Drag ${thing.name}'s box onto the thing, or click the picture to move it there.`;
  $('stageHint').textContent = text;
}

// ---------- step 3: describe ----------
function renderDescribe() {
  const body = $('describe');
  renderThingHint();
  if (!state.notes) { body.innerHTML = '<p class="p">Put your video in step 1 first.</p>'; return; }
  if (taoOn()) { renderTaoDescribe(body); return; }
  const squaresOn = state.mode !== 'objects', thingsOn = !ltxHdr();
  let html = '';
  if (squaresOn) {
    const sq = state.sel?.kind === 'square' ? state.sel : null;
    const filled = Object.entries(state.notes.squares).filter(([, t]) => t.trim());
    html += `<div class="group"><div class="sub-head"><span class="cr-cap">Squares</span>` +
      `<button class="link" type="button" id="sqShow">${state.showSquares ? 'Hide the squares' : 'Show the squares'}</button></div>` +
      `<p class="p small">Each square is one window of the render. Choose Squares above the picture, click one, then write what is in that part of the picture. Words only.</p>`;
    if (sq) {
      const number = sq.row * state.notes.cols + sq.col + 1;
      html += `<label class="field"><span class="cr-cap">Square ${number}: what is in this part?</span>` +
        `<textarea class="words" id="sqWords" spellcheck="false" placeholder="Example: a cracked plaster wall with peeling green paint.">${esc(state.notes.squares[`${sq.col},${sq.row}`] || '')}</textarea></label>`;
    }
    if (filled.length) {
      html += '<ul class="list">' + filled.map(([key, text]) => {
        const [col, row] = key.split(',').map(Number);
        const on = sq && sq.col === col && sq.row === row;
        return `<li><button type="button" data-square="${key}" aria-current="${on}"><span class="li-n">${row * state.notes.cols + col + 1}</span>` +
          `<span class="li-name">Square</span><span class="li-t">${esc(text)}</span></button></li>`;
      }).join('') + '</ul>';
    }
    html += '</div>';
  }
  if (thingsOn) {
    const thing = selectedThing();
    html += `<div class="group"><div class="sub-head"><span class="cr-cap">Things in this shot</span>` +
      `<button class="link" type="button" id="addThing" title="T">Add another thing</button></div>`;
    if (!state.notes.things.length) html += '<p class="p small">Nothing marked in this shot yet. Click a face or an object in the picture.</p>';
    html += '<ul class="list">' + state.notes.things.map((t) => `<li><button type="button" data-thing="${esc(t.id)}" aria-current="${thing?.id === t.id}">` +
      `<span class="li-n">${esc(t.id)}</span><span class="li-name">${esc(t.name)}</span><span class="li-t">${esc(t.text)}</span></button></li>`).join('') + '</ul>';
    if (thing) {
      const known = state.known.filter((k) => k.name !== thing.name);
      html += (known.length ? `<label class="field"><span class="cr-cap">Used it before? Pick it here</span><select id="tKnown"><option value="">Fills in its name, words and photo</option>` +
          known.map((k, i) => `<option value="${i}">${esc(k.name)}</option>`).join('') + '</select></label>' : '') +
        `<label class="field"><span class="cr-cap">Its name</span><input id="tName" maxlength="60" spellcheck="false" value="${esc(thing.name)}"></label>` +
        `<label class="field"><span class="cr-cap">What it is, in a few words</span><textarea class="words" id="tText" spellcheck="false" placeholder="Example: an old black telephone with a rotary dial, on a wooden table.">${esc(thing.text)}</textarea></label>` +
        `<div class="photo"><div class="ph" id="tPhotoView" style="${thing.photo ? `background-image:url('${fileUrl(thing.photo)}')` : ''}">${thing.photo ? '' : 'No photo'}</div>` +
        `<div class="acts"><span class="cr-cap" style="font-size:9.5px;color:var(--cr-ivory-3)">A photo of it (optional)</span>` +
        `<label class="tb" tabindex="0" id="tPhotoPick">${thing.photo ? 'Change the photo' : 'Add a photo'}<input type="file" id="tPhoto" accept="image/*" hidden></label>` +
        (thing.photo ? '<button class="tb" type="button" id="tPhotoOff">Remove the photo</button>' : '') + '</div></div>' +
        `<label class="field"><span class="cr-cap">Box size</span><span class="range-row"><input type="range" id="tSize" min="0.08" max="0.6" step="0.01" value="${thing.size}"><output id="tSizeOut">${thing.size.toFixed(2)}</output></span></label>` +
        `<label class="check"><input class="tick" type="checkbox" id="tMoves" ${thing.moves ? 'checked' : ''}>It moves (the box follows it)</label>` +
        '<p class="hint-s">Keep the box snug around the thing. Its photo only ever touches what is inside its box.</p>' +
        `<label class="field"><span class="cr-cap">Stick to the original video</span><span class="range-row"><input type="range" id="tTrust" min="0.4" max="1" step="0.05" value="${thing.trust}"><output id="tTrustOut">${Number(thing.trust).toFixed(2)}</output></span></label>` +
        '<p class="hint-s">Lower = follow your words and photo more. Leave it at 1 unless the result keeps something you do not want from the original (a smudge that turns into glasses). Try 0.8, then 0.6. Lower also lets a face drift further from the original.</p>' +
        '<button class="tb" type="button" id="tRemove">Remove this thing</button>';
    }
    html += '</div>';
  } else {
    html += '<div class="group"><p class="p small">Convert to HDR by LTX refines the whole picture only: things are not used. With the Fast engine, things work as in Upscale and enhance.</p></div>';
  }
  body.innerHTML = html;
  bindDescribe();
}

// Step 3 with TaoMate: photos, and a word or two under each. Nothing is placed in the picture.
function renderTaoDescribe(body) {
  const photos = state.taoNotes.photos, max = state.taoInfo?.max_photos || 6;
  body.innerHTML = '<div class="group"><div class="sub-head"><span class="cr-cap">Photos to copy from</span></div>' +
    '<p class="p small">Add a clear, close photo of anything that should look real: a face, a dress, a sign. Then write one or two words under it, like “her face”.</p>' +
    (photos.length ? '<ul class="tao-photos">' + photos.map((p, i) => `<li data-photo="${esc(p.id)}"><div class="ph" style="background-image:url('${fileUrl(p.photo)}')"><b>${i + 1}</b></div><div>` +
      `<label class="field"><span class="cr-cap">What is it?</span><input id="taoWords-${esc(p.id)}" maxlength="300" spellcheck="false" placeholder="${i ? 'the shawl' : 'her face'}" value="${esc(p.text)}"></label>` +
      '<div class="acts">' + (multiShot() ? `<button class="link" type="button" data-only>${p.only === null || p.only === undefined ? 'Used in every shot' : `Only in shot ${(state.source.shots.findIndex((s) => s.start === p.only) + 1) || '?'}`}</button>` : '') +
      '<button class="link" type="button" data-off>Remove</button></div></div></li>').join('') + '</ul>' : '') +
    (photos.length < max ? `<label class="tao-add" tabindex="0" id="taoAdd">${photos.length ? 'Add another photo' : 'Add a photo'}<input type="file" id="taoFile" accept="image/*" multiple hidden></label>` : '') +
    `<p class="hint-s" style="margin-top:14px">${photos.length ? 'Morpho tells TaoMate which photo is which. You never show it where things are.' : 'It also works without photos, but then it has nothing to copy, so the detail is a guess.'}</p></div>`;
  $('taoAdd')?.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('taoFile').click(); } });
  $('taoFile')?.addEventListener('change', (event) => addTaoPhotos([...event.target.files]));
  body.querySelectorAll('[data-photo]').forEach((li) => {
    const photo = photos.find((p) => p.id === li.dataset.photo);
    li.querySelector('input').addEventListener('input', (event) => { photo.text = event.target.value; commitTao(); });
    li.querySelector('[data-off]').addEventListener('click', () => removeTaoPhoto(photo.id));
    li.querySelector('[data-only]')?.addEventListener('click', () => {
      photo.only = photo.only === null || photo.only === undefined ? state.source.shots[state.shot].start : null;
      commitTao(); renderDescribe();
    });
  });
}

function bindDescribe() {
  $('sqShow')?.addEventListener('click', () => { state.showSquares = !state.showSquares; renderDescribe(); stage.drawOverlay(); });
  $('sqWords')?.addEventListener('input', (event) => {
    const { col, row } = state.sel;
    const key = `${col},${row}`;
    if (event.target.value.trim()) state.notes.squares[key] = event.target.value;
    else delete state.notes.squares[key];
    commitNotes();
  });
  $('sqWords')?.addEventListener('blur', () => renderDescribeSoon());
  document.querySelectorAll('[data-square]').forEach((b) => b.addEventListener('click', () => {
    const [col, row] = b.dataset.square.split(',').map(Number);
    setPick('squares');
    state.sel = { kind: 'square', col, row };
    stage.drawOverlay();
    renderDescribe();
    $('sqWords')?.focus();
  }));
  $('addThing')?.addEventListener('click', addThing);
  document.querySelectorAll('[data-thing]').forEach((b) => b.addEventListener('click', () => {
    state.sel = { kind: 'thing', id: b.dataset.thing };
    setPick('things');
    const thing = selectedThing();
    if (thing && thing.moves) {
      const keys = Object.keys(thing.keys).map(Number);
      if (!keys.includes(state.frame)) stage.setFrame(keys.reduce((a, k) => (Math.abs(k - state.frame) < Math.abs(a - state.frame) ? k : a), keys[0]));
    }
    stage.drawOverlay();
    renderDescribe();
  }));
  const thing = selectedThing();
  if (!thing) return;
  $('tKnown')?.addEventListener('change', (event) => {
    if (event.target.value === '') return;
    const known = state.known.filter((k) => k.name !== thing.name)[Number(event.target.value)];
    Object.assign(thing, { name: known.name, text: known.text, photo: known.photo || '' });
    commitNotes();
    renderDescribe();
  });
  $('tName').addEventListener('input', (event) => { thing.name = event.target.value || 'Thing'; commitNotes(); });
  $('tName').addEventListener('blur', () => renderDescribeSoon());
  $('tText').addEventListener('input', (event) => { thing.text = event.target.value; commitNotes(); });
  $('tText').addEventListener('blur', () => renderDescribeSoon());
  $('tPhotoPick').addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('tPhoto').click(); } });
  $('tPhoto').addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const kept = await attempt(() => post('photo', file, { name: file.name }));
    if (kept) { thing.photo = kept.photo; commitNotes(); renderDescribe(); }
  });
  $('tPhotoOff')?.addEventListener('click', () => { thing.photo = ''; commitNotes(); renderDescribe(); });
  $('tSize').addEventListener('input', (event) => {
    thing.size = Number(event.target.value);
    $('tSizeOut').textContent = thing.size.toFixed(2);
    stage.drawOverlay();
  });
  $('tSize').addEventListener('change', () => commitNotes());
  $('tTrust').addEventListener('input', (event) => { thing.trust = Number(event.target.value); $('tTrustOut').textContent = thing.trust.toFixed(2); });
  $('tTrust').addEventListener('change', () => commitNotes());
  $('tMoves').addEventListener('change', (event) => setMoves(thing, event.target.checked));
  $('tRemove').addEventListener('click', () => removeThing(thing));
}
function removeThing(thing) {
  state.notes.things = state.notes.things.filter((t) => t.id !== thing.id);
  state.sel = null;
  commitNotes();
  renderDescribe();
  toast(`${thing.name} removed from this shot.`);
}
const renderDescribeSoon = debounce(() => {
  const active = document.activeElement;
  if (active && $('describe').contains(active) && /INPUT|TEXTAREA|SELECT/.test(active.tagName)) return;
  renderDescribe();
}, 150);

function setMoves(thing, moves) {
  if (!moves) {  // back to one still box: where it is on the frame shown
    const centre = thingCentre(thing, state.frame);
    thing.keys = { [String(state.frame)]: centre };
    thing.moves = false;
    commitNotes();
    renderDescribe();
    return;
  }
  thing.moves = true;
  commitNotes();
  stage.setFrame(state.frames - 1);
  renderDescribe();
  toast('This is the last frame. Drag the box onto the same thing where it is now.');
}

// ---------- step 4: quality ----------
const VE_CONSENT = 'Morpho downloads NVIDIA’s own files straight from NVIDIA into its folder on this PC: DLSS (about 60 MB, from NVIDIA’s DLSS kit on GitHub) and TrueHDR for Fast HDR (about 870 MB, from NVIDIA’s package server). They stay under NVIDIA’s licences, and nothing is uploaded.';
const veFix = (v) => Number(v).toFixed(2);
function veRange(id, label, min, max, step, value, fmt = (v) => v) {
  return `<label class="field"><span class="cr-cap">${label}</span><span class="range-row"><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}" aria-label="${label}"><output id="${id}Out">${fmt(value)}</output></span></label>`;
}
function veSeg(id, label, options, current) {
  return `<div class="field"><span class="cr-cap">${label}</span><div class="seg" role="radiogroup" aria-label="${label}" id="${id}">` +
    options.map(([v, n]) => `<button type="button" role="radio" id="${id}-${esc(String(v)).replace(/\s+/g, '')}" data-v="${esc(String(v))}" aria-checked="${String(current) === String(v)}">${esc(n)}</button>`).join('') +
    '</div></div>';
}
// Why a finish step cannot run on this PC ('' = it can). The preview simulates renders, so nothing is greyed there.
function veWhy() {
  const st = state.veStatus, live = !state.preview && st;
  const dl = 'Needs the one-time download below.';
  if (live && st.old) {
    const old = 'Needs the newest Helicon in WanGP: update it, then restart WanGP.';
    return { neural: old, dlss: old, skin: old, hdr: old };
  }
  return {
    neural: live && !st.neural ? (st.why?.neural || 'NVIDIA’s driver does not offer Neural DLSS on this PC.') : '',
    dlss: live && !st.dlss ? (st.why?.dlss || dl) : '',
    skin: ltxHdr() ? 'Not with HDR by LTX: it draws the whole picture again, so the skin would be lost. Pick Fast below.' : state.source?.hdr ? 'Real skin works on normal videos, and this one is HDR.' : '',
    hdr: state.source?.hdr ? 'This clip is already HDR.' : (live && !st.fast_hdr ? (st.why?.fast_hdr || dl) : ''),
  };
}
// What runs, in order: the line at the top of the finish group (lit = will run on this render).
function veFlowHtml() {
  const ve = veOf(), ltx = ltxHdr(), why = veWhy();
  const neural = ve.neural && !why.neural, dlss = ve.dlss && !why.dlss, hdr = fastHdrOn() && !why.hdr;
  const skin = hasSkin() && ve.skin && !why.skin, skip = !!ve.fast_finish && !ltx && (neural || dlss || skin || hdr);
  const factor = DLSS_FACTORS[ve.dlss_mode] || 1;
  const steps = ltx
    ? [['Neural DLSS', neural], [`DLSS ×${+factor.toFixed(2)}`, dlss], ['LTX HDR', true]]
    : [[state.mode === 'objects' ? 'Refine things' : taoOn() ? 'TaoMate' : 'LTX refine', !skip], ['Neural DLSS', neural], [`DLSS ×${+factor.toFixed(2)}`, dlss], ...(hasSkin() ? [['Real skin', skin]] : []), ['Fast HDR', hdr]];
  return `<ol class="fin-flow" aria-label="What runs, in this order">${steps.map(([n, on]) => `<li class="${on ? 'on' : ''}"><span>${esc(n)}</span></li>`).join('')}</ol>`;
}
const drawersOpen = new Set();   // these were open already: they do not fade in again when a value changes
function veGroupHtml() {
  const ve = veOf(), st = state.veStatus, live = !state.preview && st;
  const { neural: whyNeural, dlss: whyDlss, skin: whySkin, hdr: whyHdr } = veWhy();
  const ltx = ltxHdr();
  const any = (ve.neural && !whyNeural) || (ve.dlss && !whyDlss) || skinOn() || (fastHdrOn() && !whyHdr);
  // One finish step: the tick, its name, one line (what it does, or why it cannot run here), and its settings when ticked.
  const step = (id, name, text, on, why, drawer) => {
    const usable = on && !why;
    return `<div class="fin-step${usable ? ' is-on' : ''}${why ? ' is-off' : ''}">` +
      `<label class="fin-row"><input class="tick" type="checkbox" id="${id}" ${on ? 'checked' : ''} ${why && !on ? 'disabled' : ''}>` +
      `<span class="fin-name">${name}</span><span class="fin-text">${esc(why || text)}</span></label>` +
      (usable && drawer ? `<div class="fin-drawer${drawersOpen.has(id) ? ' stays' : ''}">${drawer()}</div>` : '') + '</div>';
  };
  const r = state.layout?.render;
  const fin = r ? dlssFinal(r.w, r.h) : null;
  let html = '<div class="group fin"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Finish</span></div>' +
    '<p class="p small">The last touches on your video. Tick any of them, in any mix: they run in the order below.</p>' +
    veFlowHtml() + '<div class="fin-steps">';

  html += step('veNeural', 'Neural DLSS', 'NVIDIA’s AI look pass: richer light, texture and skin, at the same size.', ve.neural, whyNeural, () =>
    veSeg('veNrStyle', 'Style', [[0, 'Style 0'], [1, 'Style 1'], [2, 'Style 2']], ve.nr_style) +
    '<div class="fin-grid">' +
    veRange('veNrIntensity', 'Intensity', 0, 2, 0.05, ve.nr_intensity, veFix) +
    veSeg('veNrPasses', 'Passes', [[1, '1'], [2, '2'], [3, '3'], [4, '4']], ve.nr_passes) +
    veRange('veNrTone', 'Local tone', 0, 1, 0.05, ve.nr_tone, veFix) +
    veRange('veNrStructure', 'Local structure', 0, 1, 0.05, ve.nr_structure, veFix) +
    '</div>' +
    '<p class="hint-s">Intensity above 1 pushes the look further than NVIDIA’s own maximum. More passes run it again on its own result.</p>' +
    `<label class="check"><input class="tick" type="checkbox" id="veNrAutomask" ${ve.nr_automask && !ve.nr_mask ? 'checked' : ''} ${ve.nr_mask ? 'disabled' : ''}>Automatic mask${ve.nr_mask ? ' (off while your own mask is set)' : ''}</label>` +
    (ve.nr_automask && !ve.nr_mask ? veRange('veNrSkin', 'Skin structure', 0, 1, 0.05, ve.nr_skin, veFix) : '') +
    `<div class="photo"><div class="ph" id="veMaskView" style="${ve.nr_mask ? `background-image:url('${fileUrl(ve.nr_mask)}')` : ''}">${ve.nr_mask ? '' : 'No mask'}</div>` +
    `<div class="acts"><span class="cr-cap fin-cap">Your own control mask</span>` +
    `<label class="tb" tabindex="0" id="veMaskPick">${ve.nr_mask ? 'Change it' : 'Choose a picture'}<input type="file" id="veMask" accept="image/*" hidden></label>` +
    (ve.nr_mask ? '<button class="tb" type="button" id="veMaskOff">Remove it</button>' : '') + '</div></div>' +
    '<p class="hint-s">Optional. Red sets the intensity, green the tone, blue the structure; a grey picture sets all three.</p>' +
    '<div class="fin-grid">' +
    veSeg('veNrFlow', 'Optical flow quality', [['high', 'High'], ['medium', 'Medium'], ['low', 'Low']], ve.nr_flow || 'high') +
    veSeg('veNrDepthPick', 'Depth guide', [['off', 'Off'], ['full', 'Full'], ['half', 'Half'], ['quarter', 'Quarter']], ve.nr_depth ? ve.nr_depth_res : 'off') +
    '</div>' +
    (ve.nr_depth ? '<p class="hint-s">The depth guide comes from WanGP’s Depth Anything model, the one Iris uses, and adds a little time.</p>' : ''));

  html += step('veDlss', 'Bigger with DLSS', fin ? `NVIDIA’s upscaler: ${r.w} x ${r.h} becomes ${fin[0]} x ${fin[1]}.` : 'NVIDIA’s upscaler: a bigger, sharper video.', ve.dlss, whyDlss, () =>
    '<div class="fin-grid">' +
    `<label class="field"><span class="cr-cap">Mode</span><select id="veDlssMode">${DLSS_MODES.map((m) => `<option value="${esc(m)}" ${ve.dlss_mode === m ? 'selected' : ''}>${esc(m)} (×${DLSS_FACTORS[m]})</option>`).join('')}</select></label>` +
    veSeg('veDlssPreset', 'Preset', [['Default', 'Default'], ['J', 'J'], ['K', 'K'], ['L', 'L'], ['M', 'M']], ve.dlss_preset) +
    '</div>' +
    '<p class="hint-s">DLAA keeps the size and only cleans the picture. Default lets NVIDIA pick the preset.</p>');

  if (hasSkin()) html += step('veSkin', 'Real skin', 'The pores of a real, scanned person on the faces in your video. The face itself stays the same.', ve.skin, whySkin, skinHtml);

  const hdrDrawer = () => '<div class="fin-grid">' +
    veRange('veHdrContrast', 'Contrast', 0, 200, 1, ve.hdr_contrast) +
    veRange('veHdrSaturation', 'Saturation', 0, 200, 1, ve.hdr_saturation) +
    veRange('veHdrMiddle', 'Middle gray', 10, 100, 1, ve.hdr_middle_gray) +
    veRange('veHdrPeak', 'Peak (nits)', 400, 2000, 50, ve.hdr_peak) +
    '</div><p class="hint-s">The result is HDR10: 10-bit, BT.2020 colours, PQ light, ready for Iris or for YouTube. Contrast and Peak move the lights only a little.</p>';
  if (state.mode === 'hdr') {
    html += `<div class="fin-step is-on"><div class="fin-row fin-row-static"><span class="fin-name">HDR by</span>` +
      `<div class="seg" role="radiogroup" aria-label="HDR by" id="veHdrEngine">` +
      `<button type="button" role="radio" id="veHdrEngine-ltx" data-engine="ltx" aria-checked="${ve.hdr_engine !== 'fast'}">LTX (AI, slow)</button>` +
      `<button type="button" role="radio" id="veHdrEngine-fast" data-engine="fast" aria-checked="${ve.hdr_engine === 'fast'}" ${whyHdr && ve.hdr_engine !== 'fast' ? 'disabled' : ''}>Fast (NVIDIA)</button></div></div>` +
      `<p class="fin-text fin-under">${esc(ve.hdr_engine === 'fast' ? (whyHdr || 'NVIDIA TrueHDR turns the refined video into HDR10 in about a minute. It is a gentle lift: the brightest lights rise a little and the rest stays as it was. For lights that really shine, pick LTX.') : 'LTX refines and converts in one long AI render. Its lights really shine, far past normal white, so they keep their colour when you darken the shot in Iris. Recommended when bright lights matter; Fast (NVIDIA) is quicker and keeps the refine as it is.')}</p>` +
      (ve.hdr_engine === 'fast' && !whyHdr ? `<div class="fin-drawer">${hdrDrawer()}</div>` : '') + '</div>';
  } else {
    html += step('veFastHdr', 'Fast HDR', 'NVIDIA TrueHDR turns the finished video into HDR10 in about a minute. A gentle lift: only the brightest lights rise a little. For lights that really shine, use Convert to HDR by LTX.', ve.fast_hdr, whyHdr, hdrDrawer);
  }
  html += '</div>';
  if (any && !ltx) {
    html += `<label class="check fin-skip"><input class="tick" type="checkbox" id="veFastFinish" ${ve.fast_finish ? 'checked' : ''}>` +
      `<span><b>Only these steps.</b> Skip ${state.mode === 'objects' ? 'the refine of the things' : taoOn() ? 'TaoMate' : 'the LTX refine'} and run only the ticked steps on your video as it is, like Visual Enhancer did.</span></label>`;
  }

  const down = st?.download;
  if (live && !st.old && (st.needs_download || down?.running || down?.error)) {
    const share = Math.round((down?.share || 0) * 100);
    html += '<div class="fin-get">' +
      '<p class="cr-cap fin-cap">One-time download from NVIDIA</p>' +
      `<p class="hint-s">${esc(st.consent || VE_CONSENT)}</p>` +
      (down?.running
        ? `<div class="fin-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${share}" aria-label="Download"><i style="width:${Math.max(share, 2)}%"></i></div>` +
          `<p class="hint-s fin-step-now">${esc(down.step || 'Downloading')}… <span class="mono">${share}%</span></p>`
        : `<button class="tb" type="button" id="veDownload">Agree and download</button>`) +
      (down?.error ? `<p class="hint-s fin-err">${esc(down.error)}</p>` : '') +
      '</div>';
  }
  return html + '</div>';
}
// ---- Real skin: the settings, and one still picture to choose on ----
let skinPeople = [['woman-21', 'Woman, 21'], ['woman-22', 'Woman, 22'], ['woman-23', 'Woman, 23'], ['man-24', 'Man, 24'], ['person-25', 'Person, 25'], ['woman-41', 'Woman, 41'], ['man-50', 'Man, 50'],
  ['woman-60', 'Woman, 60'], ['man-62', 'Man, 62'], ['man-64', 'Man, 64']].map(([id, name]) => ({ id, name }));   // the list from WanGP takes its place
let skinView = null, skinShown = null, skinFaceAt = null, skinBusy = false, skinAgain = false, skinWhy = '';
const pctOf = (v) => `${Math.round(Number(v) * 100)}%`;
// id, setting, name on the page, name in a sentence, where it starts
// every slider moves only its own thing (owner, 29 Dec 2026)
const SKIN_SLIDERS = [['veSkinSharp', 'sharp', 'Sharpness', 'sharpness', 0], ['veSkinStrength', 'strength', 'Pores', 'pores', 1], ['veSkinPores', 'pores', 'Pore size', 'pore size', 1],
  ['veSkinLines', 'lines', 'Fine lines', 'fine lines', 0], ['veSkinFreckles', 'freckles', 'Freckles', 'freckles', 0], ['veSkinShine', 'shine', 'Shine', 'shine', 1]];
const skinSliders = () => SKIN_SLIDERS.filter(([, key]) => !state.settings?.ve || 'skin_' + key in state.settings.ve);   // an older Helicon in WanGP knows fewer of them
const skinName = (id) => (id === 'none' ? 'No skin' : skinPeople.find((p) => p.id === id)?.name || id);
const skinOwnHere = () => {   // the faces of THIS video that have their own skin (they are kept with the video's name and size)
  const own = veOf().skin_own, name = (state.source?.source || '').split(/[\\/]/).pop();
  return own?.list && name && String(own.of).startsWith(`${name}|`) ? own.list : [];
};
// the skin on the face that is shown: its own, or the one for every face
function skinNow() {
  const ve = veOf(), item = skinShown && skinShown.own >= 0 ? ve.skin_own?.list?.[skinShown.own] : null;
  return item || skinBase();
}
function skinBase() {   // the skin for every face
  const ve = veOf();
  return { who: ve.skin_who, sharp: ve.skin_sharp ?? 0, strength: ve.skin_strength, pores: ve.skin_pores ?? 1, lines: ve.skin_lines ?? 0, freckles: ve.skin_freckles ?? 0, seed: ve.skin_seed, shine: ve.skin_shine };
}
function skinHtml() {
  const now = skinNow(), own = !!skinShown && skinShown.own >= 0, several = skinShown && (skinShown.faces.length > 1 || multiShot() || own);
  const who = [...skinPeople.map((p) => [p.id, p.name]), ...(own ? [['none', 'No skin']] : [])];
  return veSeg('veSkinWho', 'Whose skin', who, now.who) +
    (several ? veSeg('veSkinFor', 'This is for', [['all', 'Every face'], ['one', multiShot() ? 'Only this face, in this shot' : 'Only this face']], own ? 'one' : 'all') : '') +
    (now.who === 'none' ? '' : '<div class="fin-more">' + skinSliders().map(([id, key, label, , plain]) => veRange(id, label, 0, 2, 0.05, now[key] ?? plain, pctOf)).join('') +
      `<div class="field"><span class="cr-cap">Seed</span><div class="seed"><input type="number" id="veSkinSeed" min="0" max="9999" step="1" value="${now.seed}" aria-label="Seed"><button class="tb" type="button" id="veSkinDice">Another one</button></div></div>` +
      '<p class="hint-s">Every seed puts the pores and freckles in other places.</p>' +
      `<p class="hint-s">Skin scans: <a href="https://huggingface.co/datasets/digitalrealitylab/HSRD-100" target="_blank" rel="noopener">HSRD-100, Digital Reality Lab</a>, CC BY 4.0.</p></div>`);
}
function setSkin(patch) {   // who, sharp (the video's own skin), strength (of the pores), pores (their size), lines, freckles, seed, shine: for every face, or for the one that has its own
  const ve = veOf(), own = skinShown && skinShown.own >= 0 ? skinShown.own : -1;
  if (own >= 0 && ve.skin_own?.list?.[own]) setVe({ skin_own: { ...ve.skin_own, list: ve.skin_own.list.map((item, i) => (i === own ? { ...item, ...patch } : item)) } });
  else setVe(Object.fromEntries(Object.entries(patch).map(([k, v]) => ['skin_' + k, v])));
}
function setSkinFor(which) {   // 'one' = only the face that is shown, 'all' = back to the skin for every face
  const ve = veOf(), shown = skinShown;
  if (!shown || (which === 'one') === (shown.own >= 0)) return false;
  const list = ve.skin_own?.of === shown.of ? [...(ve.skin_own.list || [])] : [];
  if (which === 'one') {
    const f = shown.faces[shown.face];
    shown.own = list.push({ ...skinNow(), frame: shown.at, first: shown.first, last: shown.last, x: f.x, y: f.y }) - 1;
  } else { list.splice(shown.own, 1); shown.own = -1; }
  setVe({ skin_own: list.length ? { of: shown.of, list } : {} });
  return true;
}
function skinFace(i) {   // another face in the same picture
  const f = skinShown?.faces[i];
  if (!f) return;
  skinFaceAt = { x: f.x, y: f.y };
  refreshSkin();
}
function bindSkin() {
  $('veSkin')?.addEventListener('change', (e) => { const on = e.target.checked; setVe({ skin: on }); if (on && state.clip) setView('skin'); });
  $('veSkinWho')?.addEventListener('click', (event) => { const b = event.target.closest('[data-v]'); if (b && b.getAttribute('aria-checked') !== 'true') setSkin({ who: b.dataset.v }); });
  $('veSkinFor')?.addEventListener('click', (event) => { const b = event.target.closest('[data-v]'); if (b) setSkinFor(b.dataset.v); });
  $('veSkinSeed')?.addEventListener('change', (e) => setSkin({ seed: Math.min(Math.max(Math.round(Number(e.target.value) || 0), 0), 9999) }));
  $('veSkinDice')?.addEventListener('click', () => setSkin({ seed: 1 + Math.floor(Math.random() * 9999) }));
  for (const [id, key] of SKIN_SLIDERS) {
    $(id)?.addEventListener('input', (e) => { $(id + 'Out').textContent = pctOf(e.target.value); });
    $(id)?.addEventListener('change', (e) => setSkin({ [key]: Number(e.target.value) }));
  }
}
function closeSkin() {
  if (skinView) { skinView.destroy(); skinView = null; }
  $('skinView').innerHTML = '';
}
function skinNote(text) {   // no picture to show: say why, in the place where it would be
  closeSkin();
  $('skinView').innerHTML = `<div class="cmp-panes"><p class="p">${esc(text)}</p></div>`;
}
// One question at a time; when something changed meanwhile, ask once more with the newest settings.
async function refreshSkin() {
  if (state.view !== 'skin') return;
  if (!state.clip || !skinOn()) { setView('picture'); return; }
  if (skinBusy) { skinAgain = true; return; }
  skinBusy = true; skinAgain = false;
  if (skinView) skinView.say('Laying the skin on…'); else skinNote('Looking for the face…');
  const clip = state.clip, start = state.source.shots[state.shot]?.start || 0, r = state.layout?.render;
  const wide = skippingRefine() || state.mode === 'objects' ? state.clipInfo.w : (r?.w || state.clipInfo.w);
  const width = veOf().dlss ? dlssFinal(wide, wide)[0] : wide;
  let answer = null, why = '';
  try { answer = await post('skin/still', { clip, n: state.frame, ve: veOf(), face: skinFaceAt, width, source: state.source.source, start, frames: state.frames }); }
  catch (error) { why = error.message; }
  skinBusy = false;
  if (state.view !== 'skin') return;
  if (skinAgain || clip !== state.clip) { refreshSkin(); return; }
  skinWhy = why;
  if (!answer) { skinShown = null; skinNote(why); return; }
  const pictures = { before: api(`skin/picture/${answer.id}/before`), after: api(`skin/picture/${answer.id}/after`), w: answer.w, h: answer.h };
  const same = skinView && skinShown && skinShown.faces.length === answer.faces.length && skinShown.face === answer.face;
  const redraw = !skinShown || skinShown.own !== answer.own || skinShown.faces.length !== answer.faces.length;
  skinShown = answer;
  if (same) { skinView.show(pictures); skinView.paint(); }
  else {
    closeSkin();
    skinView = initCompare($('skinView'), { ...pictures, still: { w: answer.w, h: answer.h }, at: { z: 2, x: answer.x, y: answer.y }, onPaint: netOnStill });
    if (answer.faces.length > 1) {
      const row = $('skinView').querySelector('.cmp-spots');
      row.insertAdjacentHTML('afterbegin', '<span class="cr-cap">Face</span>' + answer.faces.map((f, i) => `<button class="tb" type="button" data-face="${i}" ${i === answer.face ? 'aria-current="true"' : ''}>${i + 1}</button>`).join(''));
      row.querySelectorAll('[data-face]').forEach((b) => b.addEventListener('click', () => skinFace(Number(b.dataset.face))));
    }
  }
  skinView.say(skippingRefine() ? '' : state.mode === 'objects' ? 'The render refines your things first, then it adds this skin.' : 'The render makes your video bigger first, then it adds this skin.');
  if (redraw) renderQuality();
}
const askSkin = debounce(refreshSkin, 220);

// ---- the face net: what Morpho follows a face with, on the still picture and on the playing video. Only to look at. ----
let netWanted = false, netLines = null, netClip = null, netShown = 1, netMoving = 0, netTimer = 0;
const netOn = () => netWanted && !!netLines && skinOn();
function showNetButton() {
  const b = $('netBtn');
  b.hidden = !netLines || !skinOn() || !state.clip || state.view === 'compare';
  b.setAttribute('aria-pressed', String(netOn()));
  b.textContent = netOn() ? 'Hide face net' : 'Show face net';
  $('net').hidden = !netOn();
  $('pic').classList.toggle('has-net', netOn());
  if (!netOn() || b.hidden) $('netSay').textContent = '';
}
function setNet(on) {
  netWanted = !!on;
  $('pickSeg').hidden = state.view !== 'picture' || taoOn() || netOn();
  showNetButton();
  if (netOn()) { if (netClip?.clip !== state.clip) loadNet(); spreadNet(); }
  else { cancelAnimationFrame(netMoving); netShown = 1; repaintNet(); }
}
function spreadNet() {   // it runs over the face from the tip of the nose
  cancelAnimationFrame(netMoving);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { netShown = 1; repaintNet(); return; }
  const began = performance.now();
  const go = (now) => {
    netShown = Math.min(Math.max((now - began) / 1100, 0), 1);
    if (!stage.playing) repaintNet();
    if (netShown < 1) netMoving = requestAnimationFrame(go);
  };
  netMoving = requestAnimationFrame(go);
}
function repaintNet() { if (state.view === 'skin') skinView?.paint(); else paintNet(state.frame); }
async function loadNet() {   // the points of every picture of the clip on screen: found once, then kept
  clearTimeout(netTimer);
  const clip = state.clip;
  const again = () => { netTimer = setTimeout(loadNet, 400); };
  try {
    const d = await post('skin/net', { clip });
    if (clip !== state.clip || !netOn()) return;
    if (d.error) { $('netSay').textContent = d.error; return; }
    if (!d.ready) { $('netSay').textContent = `Finding the face in every picture, ${Math.round(d.share * 100)}%`; again(); return; }
    const points = new Int16Array(await fetch(api(`skin/net/${d.id}`)).then((r) => { if (!r.ok) throw new Error('The face net could not be loaded.'); return r.arrayBuffer(); }));
    if (clip !== state.clip) return;
    netClip = { clip, points, faces: d.faces };
    $('netSay').textContent = d.faces.length ? '' : 'No face found in this video.';
    if (state.view !== 'skin') spreadNet();
  } catch (error) { if (clip === state.clip) $('netSay').textContent = error.message; }
}
function netAt(n) {   // the faces in picture n of the clip
  const out = [];
  let from = 0;
  for (const f of netClip?.clip === state.clip ? netClip.faces : []) {
    const i = n - f.start;
    if (i >= 0 && i < f.n) out.push(Float32Array.from(netClip.points.subarray(from + i * 1404, from + (i + 1) * 1404), (v) => v / ONE));   // 468 points of 3 numbers
    from += f.n * 1404;
  }
  return out;
}
function paintNet(n) {
  const c = $('net');
  if (!netOn() || state.view !== 'picture' || !state.clip) return;
  const w = $('pic').clientWidth, h = $('pic').clientHeight;
  fitCanvas(c, w, h);
  drawNet(c, netAt(n), netLines, (x, y) => [x * w, y * h], netShown);
}
function netOnStill({ panes, size, view }) {
  for (const p of panes) {
    let c = p.querySelector('.net');
    if (!netOn() || !skinShown?.net) { c?.remove(); continue; }
    if (!c) { c = document.createElement('canvas'); c.className = 'net'; p.appendChild(c); }
    fitCanvas(c, size.w, size.h);
    drawNet(c, skinShown.net.map((f) => f.flat()), netLines, (x, y) => [x * size.w * view.z + view.x, y * size.h * view.z + view.y], netShown);
  }
}
$('netBtn').addEventListener('click', () => setNet(!netOn()));

let vePollTimer = 0;
function pollVeDownload() {
  clearTimeout(vePollTimer);
  const tick2 = async () => {
    const d = await get('ve/status').catch(() => null);
    if (!d) return;
    state.veStatus = d;
    renderQuality();
    if (d.download?.running) { vePollTimer = setTimeout(tick2, 1500); return; }
    const report = d.download?.report;
    if (report) toast(report.notes?.length ? `Download finished with notes: ${report.notes.join(' ')}` : 'Downloaded. DLSS and Fast HDR are ready on this PC.', !!report.notes?.length);
    else if (d.download?.error) toast(d.download.error, true);
  };
  vePollTimer = setTimeout(tick2, 1000);
}
function bindVeGroup() {
  drawersOpen.clear();
  document.querySelectorAll('.fin-step.is-on .fin-row .tick').forEach((el) => drawersOpen.add(el.id));
  const on = (id, fn) => $(id)?.addEventListener('change', (e) => fn(e.target));
  const seg = (id, fn) => $(id)?.addEventListener('click', (event) => {
    const b = event.target.closest('[data-v]');
    if (b && !b.disabled && b.getAttribute('aria-checked') !== 'true') fn(b.dataset.v);
  });
  on('veNeural', (el) => setVe({ neural: el.checked }));
  on('veDlss', (el) => setVe({ dlss: el.checked }));
  bindSkin();
  on('veFastHdr', (el) => setVe({ fast_hdr: el.checked }));
  on('veFastFinish', (el) => setVe({ fast_finish: el.checked }));
  on('veNrAutomask', (el) => setVe({ nr_automask: el.checked }));
  on('veDlssMode', (el) => setVe({ dlss_mode: el.value }));
  seg('veNrStyle', (v) => setVe({ nr_style: Number(v) }));
  seg('veNrPasses', (v) => setVe({ nr_passes: Number(v) }));
  seg('veNrFlow', (v) => setVe({ nr_flow: v }));
  seg('veNrDepthPick', (v) => setVe(v === 'off' ? { nr_depth: false } : { nr_depth: true, nr_depth_res: v }));
  seg('veDlssPreset', (v) => setVe({ dlss_preset: v }));
  $('veHdrEngine')?.addEventListener('click', (event) => {
    const b = event.target.closest('[data-engine]');
    if (b && !b.disabled) setVe({ hdr_engine: b.dataset.engine });
  });
  const range = (id, key, fmt) => {
    $(id)?.addEventListener('input', (e) => { $(id + 'Out').textContent = fmt ? fmt(e.target.value) : e.target.value; });
    $(id)?.addEventListener('change', (e) => setVe({ [key]: Number(e.target.value) }));
  };
  range('veNrIntensity', 'nr_intensity', veFix);
  range('veNrTone', 'nr_tone', veFix);
  range('veNrStructure', 'nr_structure', veFix);
  range('veNrSkin', 'nr_skin', veFix);
  range('veHdrContrast', 'hdr_contrast');
  range('veHdrSaturation', 'hdr_saturation');
  range('veHdrMiddle', 'hdr_middle_gray');
  range('veHdrPeak', 'hdr_peak');
  $('veMaskPick')?.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $('veMask').click(); } });
  $('veMask')?.addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const kept = await attempt(() => post('photo', file, { name: file.name }));
    if (kept) setVe({ nr_mask: kept.photo, nr_automask: false });
  });
  $('veMaskOff')?.addEventListener('click', () => setVe({ nr_mask: '' }));
  $('veDownload')?.addEventListener('click', async () => {
    const started = await attempt(() => post('ve/download', { agree: true }));
    if (started) {
      state.veStatus = { ...(state.veStatus || {}), download: started.download };
      renderQuality();
      pollVeDownload();
    }
  });
}
function renderQuality() {
  $('viewSkin').hidden = !skinOn() || !state.clip;
  showNetButton();
  if (state.view === 'skin' && !skinOn()) setView('picture');
  const focused = document.activeElement?.id && $('quality')?.contains(document.activeElement) ? document.activeElement.id : '';
  const s = state.settings || { tiles: 'quality', phase1: 'fast', reference: null };
  const render = state.layout?.render;
  const sizePart = state.mode === 'objects'
    ? '<p class="p small">Refine objects keeps your video at its own size: only the boxed things are refined and laid back over it.</p>'
    : `<div class="seg" role="radiogroup" aria-label="Size" id="sizeSeg">${Object.entries(SIZE_NAMES).map(([key, name]) =>
      `<button type="button" role="radio" data-size="${key}" aria-checked="${state.size === key}">${name.split(' (')[0]}</button>`).join('')}</div>` +
      `<p class="p small" style="margin-top:14px">Full HD is 1920 x 1088 and 2K is 2048 x 1152 for a 16:9 video. Any other video keeps its shape, with the same number of pixels.${render ? ` This shot renders at <span class="mono">${render.w} x ${render.h}</span>.` : ''} 2K needs more memory and more time.</p>`;
  const speedPart = !speedCounts() ? '' : '<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Speed</span></div>' +
    `<div class="seg" role="radiogroup" aria-label="Speed" id="speedSeg">${Object.entries(SPEED_NAMES).map(([key, name]) =>
      `<button type="button" role="radio" id="speed-${key}" data-speed="${key}" aria-checked="${state.speed === key}">${name}</button>`).join('')}</div>` +
    '<p class="p small" style="margin-top:14px">Fast makes a half-size draft first and finishes it at full size; Full does every step at full size and took about three times as long in our test.</p></div>';
  if (taoOn()) {
    $('quality').innerHTML = `<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Size</span></div>${sizePart}</div>` + taoFacesHtml() + veGroupHtml() + taoMoreHtml();
    bindSize(); bindTao(); bindVeGroup();
    if (focused && $(focused)) $(focused).focus({ preventScroll: true });
    return;
  }
  const ownWay = hasSpeed() ? 'Morpho\'s own renders follow Speed above and never use the face reference.' : 'Morpho\'s own renders always use quality tiles, one phase and no face reference.';
  $('quality').innerHTML = `<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Size</span></div>${sizePart}</div>` + speedPart + veGroupHtml() + ltxMoreHtml() +
    `<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">WanGP's own form</span></div>` +
    `<p class="p small">The LTX Tiled Refine settings of WanGP's main form, kept here too. They apply to Refine Details renders you start from WanGP's form. ${ownWay}</p>` +
    `<label class="field"><span class="cr-cap">Tiles</span><select id="qTiles">${[['quality', 'Quality (slowest)'], ['balanced', 'Balanced'], ['fast', 'Fast']].map(([v, n]) =>
      `<option value="${v}" ${s.tiles === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>` +
    '<p class="hint-s">More tiles = cleaner joins, slower. Used at 1080p and above.</p>' +
    `<label class="field"><span class="cr-cap">Phase 1 draft</span><select id="qPhase1">${[['fast', 'One window (faster)'], ['tiled', 'Tiled (slower)']].map(([v, n]) =>
      `<option value="${v}" ${s.phase1 === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>` +
    '<p class="hint-s">Only with 2 Phases. The final pass is always tiled.' + (hasSpeed() ? ' Morpho\'s Fast renders use this one too.' : '') + '</p>' +
    `<div class="field"><span class="cr-cap">Face reference</span><div class="face"><div class="ph" style="${s.reference ? `background-image:url('${fileUrl(s.reference)}')` : ''}">${s.reference ? '' : 'None'}</div>` +
    `<div class="acts" style="display:flex;flex-direction:column;gap:10px;align-items:flex-start"><label class="tb" tabindex="0" id="qRefPick">${s.reference ? 'Change it' : 'Choose a picture'}<input type="file" id="qRef" accept="image/*" hidden></label>` +
    (s.reference ? '<button class="tb" type="button" id="qRefOff">Remove it</button>' : '') + '</div></div></div>' +
    '<p class="hint-s">A grey frame with face crops over each face. Used on every Refine Details render from WanGP\'s form until removed.</p></div>' +
    '<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Refine a still</span></div>' +
    '<p class="p small">To refine a picture instead of a video, drop it in step 1 or choose it here. It becomes a short still clip; the refined picture is also saved as a PNG in WanGP\'s outputs folder.</p>' +
    '<label class="tb" tabindex="0" id="qStillPick">Choose a picture<input type="file" id="qStill" accept="image/*" hidden></label></div>';
  bindSize();
  $('speedSeg')?.addEventListener('click', (event) => {
    const b = event.target.closest('[data-speed]');
    if (b && b.dataset.speed !== state.speed) setSpeed(b.dataset.speed);
  });
  $('qTiles').addEventListener('change', (e) => saveSettings({ tiles: e.target.value }));
  $('qPhase1').addEventListener('change', (e) => saveSettings({ phase1: e.target.value }));
  const keyOpen = (label, input) => $(label).addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); $(input).click(); } });
  keyOpen('qRefPick', 'qRef');
  keyOpen('qStillPick', 'qStill');
  $('qRef').addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (file) setReference(file);
  });
  $('qRefOff')?.addEventListener('click', removeReference);
  $('qStill').addEventListener('change', (event) => { const f = event.target.files[0]; if (f) uploadSource(f); });
  bindVeGroup(); bindLtx();
  if (focused && $(focused)) $(focused).focus({ preventScroll: true });
}
function bindSize() {
  $('sizeSeg')?.addEventListener('click', (event) => {
    const b = event.target.closest('[data-size]');
    if (b) setSize(b.dataset.size);
  });
}
// Step 4 with TaoMate: one tick, and the rest one click away.
function taoFacesHtml() {
  return '<div class="group"><label class="tao-tick"><input class="tick" type="checkbox" id="taoFaces" ' + (state.tao.faces ? 'checked' : '') + '>' +
    '<span class="fin-name">Extra detail on faces</span><span class="fin-text">Morpho finds each face and follows it. It draws the face again, much bigger, with more detail in the skin, and puts it back. This takes longer.</span></label></div>';
}
let taoMoreOpen = false, ltxMoreOpen = false;
const loraWords = (file) => file.replace(/\.(safetensors|sft)$/i, '').replaceAll('/', ' / ');
// The two lists TaoMate and LTX share. others = the person's own models that do not fit here: shown, so nobody has to wonder where they are.
function modelSelect(id, label, info, picked) {
  return `<label class="field"><span class="cr-cap">${label}</span><select id="${id}">${info.models.map((m) => `<option value="${esc(m.id)}" ${m.id === picked ? 'selected' : ''}>${esc(m.name)}${m.here ? '' : ' (not on this PC yet)'}</option>`).join('')}` +
    `${(info.others || []).map((m) => `<option disabled>${esc(m.name)} (does not fit)</option>`).join('')}</select></label>`;
}
const loraSelect = (id, info, picked) => `<label class="field"><span class="cr-cap">LoRA</span><select id="${id}"><option value="">None</option>${info.loras.map((name) => `<option value="${esc(name)}" ${name === picked ? 'selected' : ''}>${esc(loraWords(name))}</option>`).join('')}</select></label>`;
const folderHint = (info) => (info.folder ? ` Yours go in this folder: <span class="mono where">${esc(info.folder)}</span>` : '');
// Where a model's .json goes, and every one of the person's own models that does not work here, with what to do about it.
function modelHelp(info) {
  const wrong = [...(info.others || []).filter((m) => m.why).map((m) => [m.name, m.why]), ...(info.trouble || []).map((t) => [t.file, t.why])];
  return (info.model_folder ? `<p class="hint-s">A model of your own needs a small .json file. The Finetune Creator in WanGP writes it for you. It goes in this folder: <span class="mono where">${esc(info.model_folder)}</span></p>` : '') +
    wrong.map(([name, why]) => `<p class="hint-s wrong"><b>${esc(name)}</b> does not work yet. ${esc(why)}</p>`).join('');
}
function ltxMoreHtml() {
  const info = state.ltxInfo;
  if (!info || !ltxOwnOn()) return '';
  const t = state.ltx, model = info.models.find((m) => m.id === t.model) || info.models[0], lora = info.loras.includes(t.lora) ? t.lora : '';
  return `<details class="more" id="ltxMore" ${ltxMoreOpen ? 'open' : ''}><summary>Your own model and LoRA</summary>` +
    modelSelect('ltxModel', 'LTX model', info, model?.id) +
    `<p class="hint-s">${model && !model.here ? 'WanGP downloads this model the first time you render with it. It can be 20 GB or more.' : 'The first one is what Morpho was tested with. A model of your own works here when it is made from LTX 2.5 Distilled.'}</p>` + modelHelp(info) +
    loraSelect('ltxLora', info, lora) +
    (lora ? veRange('ltxLoraStrength', 'LoRA strength', 0, 2, 0.05, t.lora_strength, veFix) : '') +
    `<p class="hint-s">A LoRA adds its own look to the details. It must be made for LTX 2.5.${folderHint(info)}</p></details>`;
}
function bindLtx() {
  if (!$('ltxMore')) return;
  $('ltxMore').addEventListener('toggle', (e) => { ltxMoreOpen = e.target.open; });
  $('ltxMore').querySelector('summary').addEventListener('click', () => { if (!$('ltxMore').open) loadLtxInfo(); });   // something added in WanGP a minute ago shows up
  $('ltxModel').addEventListener('change', (e) => setLtx({ model: e.target.value }));
  $('ltxLora').addEventListener('change', (e) => setLtx({ lora: e.target.value }));
  $('ltxLoraStrength')?.addEventListener('input', (e) => { $('ltxLoraStrengthOut').textContent = veFix(e.target.value); });
  $('ltxLoraStrength')?.addEventListener('change', (e) => setLtx({ lora_strength: Number(e.target.value) }));
}
function taoMoreHtml() {
  const info = state.taoInfo || { models: [], loras: [], use: {} }, t = state.tao, use = info.use || {};
  const model = info.models.some((m) => m.id === t.model) ? t.model : use.model, lora = t.lora === null ? (use.lora || '') : t.lora;
  return `<details class="more" id="taoMore" ${taoMoreOpen ? 'open' : ''}><summary>More settings</summary>` +
    modelSelect('taoModel', 'H3 model', info, model) +
    '<p class="hint-s">TaoMate draws with a MiniMax H3 Ref2VA model. Models you added in WanGP are in this list too.</p>' + modelHelp(info) +
    loraSelect('taoLora', info, lora) +
    (lora ? veRange('taoLoraStrength', 'LoRA strength', 0, 4, 0.1, t.lora_strength, veFix) : '') +
    `<p class="hint-s">A LoRA changes the look a little. It must be made for MiniMax H3. The realism slider at 2 gave the best skin in our test.${folderHint(info)}</p>` +
    veRange('taoRepaint', 'How much it repaints', 0.2, 0.9, 0.05, t.repaint, (v) => `${Math.round(v * 100)}%`) +
    '<p class="hint-s">Higher draws more new detail, and can change small things like jewellery. 65% was the best in our test.</p>' +
    `<label class="field"><span class="cr-cap">Your own sentence for TaoMate</span><textarea class="words" id="taoText" spellcheck="false" placeholder="${esc(state.taoNotes.sentence || '')}">${esc(state.taoNotes.text)}</textarea></label>` +
    '<p class="hint-s">Leave it empty and Morpho writes the sentence you see in grey. In your own, call the photos &lt;Picture 1&gt;, &lt;Picture 2&gt; and so on.</p></details>';
}
function bindTao() {
  $('taoFaces').addEventListener('change', (e) => setTao({ faces: e.target.checked }));
  $('taoMore').addEventListener('toggle', (e) => { taoMoreOpen = e.target.open; });
  $('taoMore').querySelector('summary').addEventListener('click', () => { if (!$('taoMore').open) loadTaoInfo(); });
  $('taoModel').addEventListener('change', (e) => setTao({ model: e.target.value }));
  $('taoLora').addEventListener('change', (e) => setTao({ lora: e.target.value }));
  const range = (id, key, fmt) => {
    $(id)?.addEventListener('input', (e) => { $(id + 'Out').textContent = fmt(e.target.value); });
    $(id)?.addEventListener('change', (e) => setTao({ [key]: Number(e.target.value) }));
  };
  range('taoLoraStrength', 'lora_strength', veFix);
  range('taoRepaint', 'repaint', (v) => `${Math.round(v * 100)}%`);
  $('taoText').addEventListener('input', (e) => { state.taoNotes.text = e.target.value; commitTao(); });
}
async function setSize(size) {
  state.size = size;
  await loadLayout();
  stage.drawOverlay();
  renderQuality(); renderRender(); renderSums(); markDirty();
}
async function setSpeed(speed) {
  state.speed = speed;
  renderQuality(); renderRender(); renderSums(); markDirty();
  await saveSpeed();
}
async function setReference(file) {
  const s2 = await attempt(() => post('settings/reference', file, { name: file.name }));
  if (s2) { state.settings = s2; renderQuality(); toast('Face reference set. It is used on every Refine Details render from WanGP\'s form until you remove it.'); }
}
async function removeReference() {
  const s2 = await attempt(() => del('settings/reference'));
  if (s2) { state.settings = s2; renderQuality(); toast('Face reference removed.'); }
}
async function saveSettings(change) {
  const s = await attempt(() => put('settings', change));
  if (s) { state.settings = s; toast('Saved. Used from the next render that starts.'); }
}

// ---------- step 5: render ----------
function renderRender() {
  const body = $('renderBody');
  const job = state.job;
  const running = job && ['queued', 'running'].includes(job.state);
  const src = state.source;
  const ticked = src ? src.shots.filter((s) => s.ticked).length : 0;
  const things = state.notes ? state.notes.things.length : 0;
  const squares = state.notes ? Object.values(state.notes.squares).filter((t) => t.trim()).length : 0;
  const ve = veOf(), ltx = ltxHdr(), skipping = skippingRefine();
  const tao = taoOn(), down = tao && !skipping ? state.taoInfo?.download : null;
  const what = skipping ? `Fast finish only (no ${tao ? 'TaoMate' : 'LTX refine'})` : MODE_NAMES[state.mode] + (tao ? ' with TaoMate' : '') + (state.mode === 'hdr' && ltx ? ' by LTX (experimental)' : state.mode === 'hdr' ? ' by Fast (NVIDIA)' : '');
  const rows = [['What', what]];
  if (state.mode !== 'objects' && !skipping) rows.push(['Size', state.layout?.render ? `${state.layout.render.w} x ${state.layout.render.h}` : SIZE_NAMES[state.size]]);
  if (speedCounts()) rows.push(['Speed', SPEED_NAMES[state.speed]]);
  if (ve.dlss && state.layout?.render) { const fin = dlssFinal(state.layout.render.w, state.layout.render.h); rows.push(['Final size', `${fin[0]} x ${fin[1]}`]); }
  if (src && src.shots.length > 1 && !ltx) rows.push(['Shots', `${ticked} of ${src.shots.length} ticked`], ['You get', HOW_NAMES[state.how]]);
  if (ltxOwnOn() && state.ltxInfo) {
    const own = state.ltxInfo.models.find((m) => m.id === state.ltx.model);
    if (own && own !== state.ltxInfo.models[0]) rows.push(['LTX model', own.name + (own.here ? '' : ' (downloads first)')]);
    if (state.ltxInfo.loras.includes(state.ltx.lora) && state.ltx.lora_strength) rows.push(['LoRA', `${loraWords(state.ltx.lora)} at ${Number(state.ltx.lora_strength).toFixed(2)}`]);
  }
  if (tao && !skipping) rows.push(['Photos', String(state.taoNotes.photos.length)], ['Extra detail on faces', state.tao.faces ? 'yes' : 'no']);
  if (!ltx && !skipping && !tao) rows.push(['Things in this shot', String(things)]);
  if (state.mode !== 'objects' && !skipping && !tao) rows.push(['Squares with words', String(squares)]);
  if (ve.neural) rows.push(['Neural DLSS', `style ${ve.nr_style}, intensity ${Number(ve.nr_intensity).toFixed(2)}, ${ve.nr_passes} pass${ve.nr_passes > 1 ? 'es' : ''}, tone ${Number(ve.nr_tone).toFixed(2)}, structure ${Number(ve.nr_structure).toFixed(2)}${ve.nr_automask && !ve.nr_mask ? `, skin ${Number(ve.nr_skin).toFixed(2)} + automatic mask` : ''}${ve.nr_mask ? ', your mask' : ''}, flow ${ve.nr_flow || 'high'}${ve.nr_depth ? `, depth ${ve.nr_depth_res}` : ''}`]);
  if (ve.dlss) rows.push(['Bigger with DLSS', `${ve.dlss_mode}, preset ${ve.dlss_preset}`]);
  if (skinOn()) rows.push(['Real skin', `${skinName(ve.skin_who)}, pores ${Math.round(ve.skin_strength * 100)}%${skinSliders().filter(([, k, , , plain]) => k !== 'strength' && (ve['skin_' + k] ?? plain) !== plain).map(([, k, , words]) => `, ${words} ${Math.round(ve['skin_' + k] * 100)}%`).join('')}${skinOwnHere().length ? `, ${skinOwnHere().length} face${skinOwnHere().length > 1 ? 's' : ''} with another skin` : ''}`]);
  if (state.mode === 'hdr') rows.push(['HDR by', ve.hdr_engine === 'fast' ? 'Fast (NVIDIA)' : 'LTX (AI, slow)']);
  if (fastHdrOn()) rows.push(['Fast HDR', `contrast ${ve.hdr_contrast}, saturation ${ve.hdr_saturation}, middle gray ${ve.hdr_middle_gray}, peak ${ve.hdr_peak} nits, HDR10`]);
  const wholePicture = state.mode === 'objects' && (ve.neural || ve.dlss || fastHdrOn());
  // Measured on 22 Dec 2026 (RTX 4080 Super, 128 frames of a wide video, with a reference picture). Nothing else is promised.
  const time = !hasSpeed() ? 'About 3 minutes for the picture of a 2 second shot'
    : state.speed === 'full' ? 'On an RTX 4080 Super, 128 frames took about 13 minutes at 2240 x 960'
      : 'On an RTX 4080 Super, 128 frames took 4 and a half to 5 and a half minutes at 2176 x 896';
  const slowSquares = speedCounts() && state.speed === 'fast' && squares
    ? ' Your squares have words, so this shot keeps all its windows and takes longer.' : '';
  const hint = (state.mode === 'objects'
    ? 'Only your boxed things are refined; the rest of your video stays exactly as it is, at its own size and with its sound. About a minute per thing for a 2 second shot. Pressing again only redoes what you changed.'
    : ltx
      ? 'Experimental: the whole video is refined and converted to HDR10 in 2 Phases. It has not been tested from this page yet and needs much more time and memory than a normal render.' + ((ve.neural || ve.dlss) ? ' Neural DLSS and Bigger with DLSS run first on the normal-colour clip; LTX HDR runs last on that result.' : '')
      : skipping
        ? `Fast finish only: ${tao ? 'TaoMate' : 'the LTX refine'} is skipped, and the ticked steps run on your clip as it is (ticked shots only, in the way you chose above).`
        : tao ? taoTime()
        : `It picks the model and all the settings, and keeps your video's sound. ${time}, plus about a minute per thing.${slowSquares} Pressing again only redoes what you changed.`)
    + (wholePicture ? ' The ticked finish steps change the whole picture, not only the things.' : '');
  let html = src ? `<ul class="summary">${rows.map(([k, v]) => `<li>${k}<b>${esc(v)}</b></li>`).join('')}</ul>` : '<p class="p">Put your video in step 1 first.</p>';
  html += `<div class="go-row"><button class="cr-btn go" type="button" id="goBtn" ${!src || running ? 'disabled' : ''} title="Ctrl+Enter">${down ? 'Download and start' : skipping ? 'Run the ticked steps' : MODE_NAMES[state.mode]}</button>` +
    '</div>' + (down ? `<p class="hint-s" style="margin:14px 0 0">${esc(down.words)} It happens once, in WanGP, and then the render starts by itself.</p>` : '');
  if (job) {
    const pctDone = Math.round((job.progress || 0) * 100);
    html += `<div class="prog"><div class="line${running ? ' busy' : ''}"><i style="width:${job.state === 'done' ? 100 : pctDone}%"></i></div>` +
      `<p class="stage-t">${esc(job.stage || '')}</p><div class="meta"><span>${job.shot ? `Shot ${job.shot[0]} of ${job.shot[1]}` : ''}</span><span>${running ? pctDone + '%' : ''}</span></div>` +
      (running ? '<div class="row" style="margin-top:16px"><button class="cr-btn cr-btn--quiet stop" type="button" id="stopBtn">Stop</button></div>' : '') +
      (job.state === 'error' ? `<p class="err">${esc(job.error)}</p>` : '') +
      (['done', 'stopped'].includes(job.state) && job.message ? `<p class="done">${esc(job.message)}</p>` : '') +
      (job.state === 'done' && job.result?.file ? `<p class="done">Saved as ${esc(job.result.file.split('/').pop().split('\\').pop())} in WanGP’s outputs folder.</p>` : '') +
      (job.state === 'done' && job.result?.file ? `<div class="row" style="margin-top:14px"><button class="tb" type="button" id="cmpBtn">Compare before and after</button> <a class="tb" href="${esc(fileUrl(job.result.file))}" download>Download finished film</a></div>` : '') + '</div>';
  }
  // (the progress and Stop sit right under the button, so they are in view on a short window; the explanations come after)
  html += `<p class="hint-s" style="margin:14px 0 0">${hint}</p>`;
  if (state.preview) html += `<p class="hint-s" style="margin:10px 0 0">Preview: WanGP is not running this page, so ${skinOn() ? 'only Real skin is really done, and any other step is just walked through' : 'the render is only walked through and the result is your own video'}.</p>`;
  const kept = state.results.slice(0, 6);
  if (kept.length) {
    html += '<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Recent results</span></div><ul class="results">' +
      kept.map((r, i) => `<li><span class="rn" title="${esc(r.file)}">${esc(r.file.split('/').pop().split('\\').pop())}</span><span class="rd">${ago(r.created * 1000)}</span>` +
        `<button class="tb" type="button" data-result="${i}">Compare</button><a class="tb" href="${esc(fileUrl(r.file))}" download>Download</a></li>`).join('') + '</ul></div>';
  }
  body.innerHTML = html;
  $('goBtn')?.addEventListener('click', startRender);
  $('stopBtn')?.addEventListener('click', stopRender);
  $('cmpBtn')?.addEventListener('click', () => { state.result = job.result; showCompare(); });
  body.querySelectorAll('[data-result]').forEach((b) => b.addEventListener('click', () => {
    const r = kept[Number(b.dataset.result)];
    state.result = { file: r.file, before: r.before, spots: r.spots || [] };
    showCompare();
  }));
}

// Measured on 28 Dec 2026 (RTX 4080 Super).
function taoTime() {
  const r = state.layout?.render, words = (s) => (s < 90 ? 'about a minute' : `about ${Math.round(s / 60)} minutes`);
  const ticked = state.source ? state.source.shots.filter((s) => s.ticked).map((s) => s.frames) : [], shots = ticked.length ? ticked : [state.frames || 0];
  // each shot is drawn in one piece, so twice as long takes almost four times the drawing (measured with 71, 107 and 213 frames)
  const seconds = r ? shots.reduce((sum, frames) => { const share = (frames / 71) * ((r.w * r.h) / (1088 * 1920)); return sum + 20 * share + 50 * share ** 1.9 + (state.tao.faces ? 100 * (frames / 71) : 0); }, 40) : 0;
  return (seconds > 41 ? `This takes ${words(seconds)} on an RTX 4080 Super${state.tao.faces ? ', and more with several faces' : ''}. ` : '') +
    'It keeps your video’s sound and colours. Pressing again only redoes what you changed.';
}

let polling = 0;
async function startRender() {
  if (!state.source) { toast('Put your video in step 1 first.'); return; }
  if (!state.project.name) {
    toast('Give this project a name first, so this work is easy to find again. Your notes are already kept automatically.');
    save(true);
    return;
  }
  await saving; await sleepFor(taoOn() ? 380 : 0); await taoSaving;
  const agree = taoOn() && !!state.taoInfo?.download;   // the button said Download and start
  const data = await attempt(() => post('render', { source: state.source.source, mode: state.mode, size: state.size, how: state.how, ...speedOut(), ...engineOut(), ...(agree ? { agree } : {}), ve: veOf() }));
  if (!data) return null;
  state.job = data;
  openStep(5);
  renderRender(); renderSums();
  poll();
  return data;
}
async function stopRender() {
  await attempt(() => post('stop', { id: state.job?.id }));
  poll();
}
let pollMisses = 0;
function poll() {
  clearTimeout(polling);
  pollMisses = 0;
  const tick = async () => {
    const data = await get(state.job ? `job/${state.job.id}` : 'job').catch(() => null);
    if (!data) {
      pollMisses += 1;
      if (pollMisses === 20) toast('The studio stopped answering while checking the render. The render may still be running in WanGP — press Stop to check again, or reload this page.', true);
      polling = setTimeout(tick, 1500);
      return;
    }
    pollMisses = 0;
    if (data?.job) {
      const was = state.job?.state;
      state.job = data.job;
      renderRender(); renderSums();
      if (['done', 'error', 'stopped'].includes(data.job.state)) {
        if (was !== data.job.state) {
          if (data.job.state === 'done') {
            toast(data.job.message || 'Done.');
            if (state.taoInfo?.download) loadTaoInfo();
            state.result = data.job.result;
            await loadResults();
            showCompare();
          } else if (data.job.state === 'error') toast(data.job.error, true);
          else toast(data.job.message || 'Stopped.');
        }
        return;
      }
    }
    polling = setTimeout(tick, 700);
  };
  tick();
}
async function loadResults() {
  const data = await get('results').catch(() => null);
  if (data) { state.results = data.results; renderRender(); }
  if (state.source && !state.result) lastResultFor(state.source.source);
}
// The newest result of this video, so Compare works again after a reload.
function lastResultFor(path) {
  const r = (state.results || []).find((x) => x.before === path && x.file);
  if (!r) return;
  state.result = { file: r.file, before: r.before, spots: r.spots || [] };
  $('viewCompare').disabled = false;
}

// ---------- compare ----------
let compare = null;
function setView(view) {
  state.view = view;
  const cmp = view === 'compare', skin = view === 'skin';
  $('viewPicture').setAttribute('aria-selected', String(!cmp && !skin));
  $('viewSkin').setAttribute('aria-selected', String(skin));
  $('viewCompare').setAttribute('aria-selected', String(cmp));
  $('cmp').hidden = !cmp;
  $('skinView').hidden = !skin;
  $('pic').hidden = cmp || skin || !state.clip;
  $('scrub').hidden = cmp || !state.clip;
  $('pickSeg').hidden = cmp || skin || taoOn() || netOn();
  $('stageHint').hidden = cmp || skin;
  if (skin) { stage.pause(); refreshSkin(); } else closeSkin();
  if (!state.clip) $('empty').hidden = cmp;
  if (!cmp && compare) { compare.destroy(); compare = null; }
  if (!cmp) stage.layout();
  showNetButton();
}
function showCompare() {
  if (!state.result) return;
  stage.pause();
  $('viewCompare').disabled = false;
  if (compare) compare.destroy();
  setView('compare');
  compare = initCompare($('cmp'), { before: state.result.before, after: state.result.file, spots: state.result.spots || [], fps: state.clipInfo?.fps || state.source?.info?.fps || 24 });
}
$('viewPicture').addEventListener('click', () => setView('picture'));
$('viewSkin').addEventListener('click', () => setView('skin'));
$('viewCompare').addEventListener('click', () => showCompare());

// ---------- projects (.morpho files in the Refine projects folder) ----------
const ext = () => state.brand?.tools?.refine?.ext || '.morpho';
function setProjectName(name) {
  state.project.name = name;
  $('projectName').textContent = name || 'Untitled';
  updateNameBar();
  document.title = `${name ? name + ' · ' : ''}${state.brand?.tools?.refine?.name || 'Morpho'} · ${state.brand?.tools?.refine?.role || 'Refine'}`;
}
async function openDialog() {
  const list = $('projectList');
  list.innerHTML = '<li class="none">Looking…</li>';
  $('openDlg').showModal();
  const data = await hubJSON('GET', 'files/refine').catch((error) => { list.innerHTML = `<li class="none">${esc(error.message)}</li>`; return null; });
  if (!data) return;
  const files = (data.files || []).filter((f) => (state.brand?.tools?.refine?.opens || ['.morpho']).some((e) => f.name.toLowerCase().endsWith(e)));
  $('projectDir').textContent = data.dir ? `Folder: ${data.dir}` : '';
  list.innerHTML = files.length ? files.map((f) => `<li><button type="button" data-name="${esc(f.name)}"><span class="pn">${esc(f.name)}</span><span class="pd">${ago(f.modified)}</span></button></li>`).join('')
    : '<li class="none">No saved projects yet.</li>';
  list.querySelector('button')?.focus();
}
$('projectList').addEventListener('click', async (event) => {
  const b = event.target.closest('[data-name]');
  if (!b) return;
  $('openDlg').close();
  const text = await attempt(() => hubJSON('GET', 'files/refine/' + encodeURIComponent(b.dataset.name)));
  if (text) openProjectText(typeof text === 'string' ? text : JSON.stringify(text), b.dataset.name, true);
});
$('projectFile').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  $('openDlg').close();
  openProjectText(await file.text(), file.name, false);
});
async function openProjectText(text, fileName, fromFolder) {
  let project;
  try { project = JSON.parse(text); } catch (_) { toast('That file is not a Morpho project.', true); return; }
  if (!project || !project.source) { toast('That file is not a Morpho project.', true); return; }
  state.mode = project.mode in MODE_NAMES ? project.mode : 'upscale';
  state.size = project.size in SIZE_NAMES ? project.size : 'fullhd';
  state.how = project.how in HOW_NAMES ? project.how : 'one';
  if (project.speed in SPEED_NAMES && hasSpeed()) { state.speed = project.speed; saveSpeed(); }   // a project from before Speed keeps the one set now
  state.ve = withVe(project.ve);
  if (hasTao()) {   // a project from before TaoMate was made with LTX
    state.engine = project.engine === 'taomate' && state.taoInfo?.ok !== false ? 'taomate' : 'ltx';
    if (project.taomate) state.tao = { ...state.tao, ...project.taomate };
    syncEngine(); renderEngine(); saveEngine();
  }
  if (hasLtxOwn()) { state.ltx = { model: '', lora: '', lora_strength: 1, ...project.ltx }; saveLtx(); }   // a project from before this was made with LTX as it comes
  saveVe();
  setPick(state.mode === 'hdr' && state.ve.hdr_engine !== 'fast' ? 'squares' : 'things');
  const restored = await attempt(() => post('project/restore', { source: project.source, mode: state.mode, shots: project.project?.shots || [], ...(project.project?.taomate ? { taomate: project.project.taomate } : {}) }));
  if (!restored) return;
  setProjectName(fileName.replace(/\.(morpho|json)$/i, ''));
  state.project.modified = fromFolder ? Date.now() : null;
  await chooseSource(project.source, { shot: project.shot || 0, frame: project.frame ?? null });
  state.dirty = false;
  $('dirty').hidden = true;
  toast(restored.skipped ? `Opened. ${restored.skipped} shot${restored.skipped > 1 ? 's' : ''} changed since, so ${restored.skipped > 1 ? 'they keep' : 'it keeps'} what is set up now.` : 'Opened.');
}
async function save(askName = false) {
  if (!state.source) { toast('Put your video in step 1 first, then save.'); return; }
  if (!state.project.name || askName) {
    $('saveName').value = state.project.name || state.source.name.replace(/\.[^.]+$/, '');
    $('saveExt').textContent = ext();
    hubJSON('GET', 'files/refine').then((d) => { const el = $('saveDir'); if (el && d?.dir) el.textContent = `Folder: ${d.dir}`; }).catch(() => {});
    $('saveDlg').showModal();
    $('saveName').select();
    return;
  }
  await saving; await taoSaving;
  const data = await attempt(() => get('project', { source: state.source.source, mode: state.mode }));
  if (!data) return;
  const body = JSON.stringify({ morpho: 1, app: state.brand?.tools?.refine?.name || 'Morpho', saved: new Date().toISOString(), source: state.source.source,
    mode: state.mode, size: state.size, how: state.how, ...speedOut(), ...engineOut(), ve: veOf(), shot: state.shot, frame: state.frame, project: data }, null, 1);
  const headers = state.project.modified ? { 'If-Unmodified-Since-Ms': String(state.project.modified) } : {};
  const name = state.project.name + ext();
  let done = await attempt(() => hubJSON('PUT', 'files/refine/' + encodeURIComponent(name), body, headers));
  if (done?.conflict) {
    if (!confirm('This project was changed somewhere else since you opened it. Save over it?')) return;
    done = await attempt(() => hubJSON('PUT', 'files/refine/' + encodeURIComponent(name), body));
  }
  if (!done || done.conflict) return;
  state.project.modified = done.modified || Date.now();
  state.dirty = false;
  $('dirty').hidden = true;
  $('projectName').title = `Saved as a project file at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  rememberLast();
  toast(`Saved as ${name}.`);
}
$('saveForm').addEventListener('submit', (event) => {
  if (event.submitter?.value !== 'save') return;
  const name = $('saveName').value.trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\.morpho$/i, '');
  if (!name) return;
  setProjectName(name);
  state.project.modified = null;
  setTimeout(() => save(), 0);
});
$('openBtn').addEventListener('click', openDialog);
$('saveBtn').addEventListener('click', (event) => save(event.shiftKey));

// ---------- remembered across restarts and new ports (the hub's kv, on disk) ----------
const rememberLast = debounce(() => {
  if (!state.source) return;
  hubJSON('PUT', 'kv/refine/last', { source: state.source.source, mode: state.mode, size: state.size, how: state.how, ...speedOut(), ...engineOut(), ve: veOf(), shot: state.shot,
    frame: state.frame, project: state.project.name, pick: state.pick }).catch(() => {});
  try { localStorage.setItem('morpho-last', JSON.stringify({ source: state.source.source })); } catch (_) { /* cache only */ }
}, 800);

// ---------- drop anywhere ----------
let dragDepth = 0;
window.addEventListener('dragenter', (event) => { if (event.dataTransfer?.types?.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const files = [...(event.dataTransfer?.files || [])];
  if (files.length && taoOn() && state.step === 3 && files.every((f) => /^image\//.test(f.type))) { addTaoPhotos(files); return; }   // photos for TaoMate, dropped while adding photos
  if (files[0]) uploadSource(files[0]);
});

// ---------- keyboard ----------
document.addEventListener('keydown', (event) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(event.target.tagName) && !['range', 'checkbox'].includes(event.target.type);
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.key.toLowerCase() === 's') { event.preventDefault(); save(event.shiftKey); return; }
  if (mod && event.key.toLowerCase() === 'o') { event.preventDefault(); openDialog(); return; }
  if (mod && event.key === 'Enter') { event.preventDefault(); startRender(); return; }
  if (mod && event.key.toLowerCase() === 'z' && !typing) { event.preventDefault(); jumpHistory(historyIndex + (event.shiftKey ? 1 : -1)); return; }
  if (document.querySelector('dialog[open]')) return;
  if (event.altKey && /^[1-5]$/.test(event.key)) { event.preventDefault(); openStep(Number(event.key)); document.querySelector(`.step[data-step="${event.key}"] .step-head`).focus(); return; }
  if (typing || mod || event.altKey) return;
  const onButton = event.target.tagName === 'BUTTON' || event.target.getAttribute?.('role') === 'button';
  if (state.view === 'compare' && compare) {
    if (event.key === ' ' && !onButton) { event.preventDefault(); compare.toggle(); }
    else if (event.key === 'ArrowLeft' && event.target.type !== 'range') { event.preventDefault(); compare.step(event.shiftKey ? -10 : -1); }
    else if (event.key === 'ArrowRight' && event.target.type !== 'range') { event.preventDefault(); compare.step(event.shiftKey ? 10 : 1); }
    else if (event.key === '+' || event.key === '=') compare.zoom(1.5);
    else if (event.key === '-') compare.zoom(1 / 1.5);
    else if (event.key === '0') compare.fitWhole();
    else if (event.key.toLowerCase() === 'w') compare.flip();
    else if (event.key === 'Escape') setView('picture');
    return;
  }
  if (state.view === 'skin' && skinView) {
    if (event.key === '+' || event.key === '=') { skinView.zoom(1.5); return; }
    if (event.key === '-') { skinView.zoom(1 / 1.5); return; }
    if (event.key === '0') { skinView.fitWhole(); return; }
    if (event.key.toLowerCase() === 'w') { skinView.flip(); return; }
    if (event.key === 'Escape') { setView('picture'); return; }
  }
  if (!state.clip) return;
  if (event.key.toLowerCase() === 'n' && !$('netBtn').hidden) setNet(!netOn());
  else if (event.key === ' ' && !onButton) { event.preventDefault(); stage.toggle(); }
  else if (event.key === 'ArrowLeft' && event.target.type !== 'range') { event.preventDefault(); stage.pause(); stage.setFrame(state.frame - (event.shiftKey ? 10 : 1)); }
  else if (event.key === 'ArrowRight' && event.target.type !== 'range') { event.preventDefault(); stage.pause(); stage.setFrame(state.frame + (event.shiftKey ? 10 : 1)); }
  else if (event.key === 'Home') { event.preventDefault(); stage.pause(); stage.setFrame(0); }
  else if (event.key === 'End') { event.preventDefault(); stage.pause(); stage.setFrame(state.frames - 1); }
  else if (event.key === '[' && state.shot > 0) openShot(state.shot - 1);
  else if (event.key === ']' && state.source && state.shot < state.source.shots.length - 1) openShot(state.shot + 1);
  else if (event.key.toLowerCase() === 'c') cutHere();
  else if (event.key.toLowerCase() === 't') addThing();
  else if (event.key.toLowerCase() === 'g') setPick(state.pick === 'squares' ? 'things' : 'squares');
  else if (event.key === 'Escape') { state.sel = null; stage.drawOverlay(); renderDescribe(); }
});

// ---------- start ----------
async function boot() {
  const brand = await fetch(shared('brand.json')).then((r) => r.json()).catch(() => null);
  state.brand = brand;
  const tool = brand?.tools?.refine;
  if (tool) {
    $('wordmark').textContent = tool.name;
    $('role').textContent = tool.role;
    $('emptyTitle').textContent = tool.name;
    $('emptyRole').textContent = `${brand.company} · ${tool.role}`;
    $('emptyLine').textContent = tool.line;
    $('saveExt').textContent = tool.ext;
    $('openBtn').title = `Open a ${tool.ext} project (Ctrl+O)`;
    $('saveBtn').title = `Save as a ${tool.ext} project (Ctrl+S; Shift for a new name)`;
  }
  setProjectName('');
  renderSums();
  renderDescribe();
  renderQuality();
  renderRender();
  openStep(1, { keep: true });
  const [status, settings] = await Promise.all([get('status').catch(() => null), get('settings').catch(() => null)]);
  state.status = status;
  state.preview = !!status?.preview;
  $('previewTag').hidden = !state.preview;
  const pill = $('statusPill');
  if (!status) {
    pill.textContent = 'Studio not answering';
    pill.title = 'This page cannot reach the studio on this computer. Start WanGP with the Crisálida Studio plugin switched on, then click here to reload. If you opened this page from the website, allow local network access in your browser first.';
    toast('The studio is not answering. Start WanGP on this computer, then reload this page.', true);
  } else if (!status.ok || state.preview) {
    pill.textContent = state.preview ? 'Preview — WanGP off' : 'WanGP not ready';
    pill.title = `${status.detail || 'WanGP is not ready.'} Start WanGP → switch on the Crisálida Studio plugin → restart WanGP if you just switched it on. Click here to reload.`;
    if (status.detail) toast(status.detail, true);
  } else {
    pill.textContent = 'Studio ✓';
    pill.title = 'Connected to the studio on this computer. Click to reload.';
  }
  state.settings = settings;
  if (settings?.speed in SPEED_NAMES) state.speed = settings.speed;
  if (settings?.engine in ENGINE_NAMES) { state.engine = settings.engine; state.tao = { ...state.tao, ...settings.taomate }; }
  if (settings?.ltx) state.ltx = { ...state.ltx, ...settings.ltx };
  syncEngine(); renderEngine(); loadTaoInfo(); loadLtxInfo();
  if (settings?.ve) state.ve = withVe(settings.ve);
  get('ve/status').then((d) => { state.veStatus = d; renderQuality(); })
    .catch((error) => { if (/not found/i.test(error.message)) { state.veStatus = { old: true }; renderQuality(); } });   // an older Helicon in WanGP
  renderQuality();
  if (hasSkin()) get('skin/people').then((d) => { skinPeople = d.people; netLines = d.lines || null; renderQuality(); }).catch(() => {});
  get('known').then((d) => { state.known = d.things || []; }).catch(() => {});
  loadVideos();
  loadResults();
  const running = await get('job').catch(() => null);
  if (running?.job && ['queued', 'running'].includes(running.job.state)) { state.job = running.job; poll(); }
  const last = await hubJSON('GET', 'kv/refine').then((kv) => kv?.last).catch(() => null);
  if (last?.source) {
    state.mode = last.mode in MODE_NAMES ? last.mode : 'upscale';
    state.size = last.size in SIZE_NAMES ? last.size : 'fullhd';
    state.how = last.how in HOW_NAMES ? last.how : 'one';
    if (last.ve) state.ve = withVe(last.ve);
    if (last.engine in ENGINE_NAMES && hasTao() && state.taoInfo?.ok !== false) state.engine = last.engine;
    syncEngine(); renderEngine();
    setPick(last.pick || (state.mode === 'hdr' && veOf().hdr_engine !== 'fast' ? 'squares' : 'things'));
    if (last.project) setProjectName(last.project);
    await chooseSource(last.source, { shot: last.shot || 0, frame: last.frame ?? null }).catch(() => {});
    if (state.source) openStep(3, { keep: true });
  }
}
boot();

// ---------- the AI link: `crisalida refine <command>` runs here, through the same functions as the buttons ----------
linkAgent({
  state, stage, toast, openStep, renderDescribe, renderSums, renderStrip, renderRender, renderQuality, commitNotes, markDirty,
  loadVideos, loadResults, chooseSource, uploadSource, openShot, setMode, setPick, setSize, setSpeed, hasSpeed, speedCounts, setHow, setTicks, cutHere, joinBefore, setVe, saveVe,
  addThing, removeThing, setPlace, setMoves, saveSettings, setReference, removeReference, startRender, stopRender,
  hasLtxOwn, setLtx, loadLtxInfo,
  hasTao, taoOn, setEngine, setTao, addTaoPhotos, removeTaoPhoto, commitTao, loadTaoInfo, taoSaving: () => taoSaving,
  setNet, netOn, netReady: () => !!netLines, netSays: () => $('netSay').textContent,
  hasSkin, skinOn, skinOwnHere, skinPeople: () => skinPeople, setSkin, setSkinFor, skinFace, refreshSkin, skinShown: () => skinShown, skinBusy: () => skinBusy || skinAgain, skinWhy: () => skinWhy,
  setView, showCompare, setProjectName, save, openProjectText,
  saving: () => saving, failures: () => failures, lastError: () => lastError,
});
