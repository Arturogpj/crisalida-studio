// Morpho · the page. The engine and every note live on disk behind ../api/refine; the browser only keeps a cache.
import { get, post, put, del, api, fileUrl, frameUrl, hubJSON, shared } from './api.js';
import { initStage } from './stage.js';
import { initCompare } from './compare.js';
import { thingCentre, ago, esc } from './geometry.js';
import { linkAgent } from './agent.js';

const $ = (id) => document.getElementById(id);

const MODE_NAMES = { upscale: 'Upscale and enhance', objects: 'Refine objects', hdr: 'Convert to HDR' };
const SIZE_NAMES = { fullhd: 'Full HD (1920 x 1088)', '2k': '2K (2048 x 1152)' };
const HOW_NAMES = { one: 'One whole video', apart: 'Each shot its own file' };

const state = {
  brand: null, status: null, settings: null, preview: false,
  source: null, shot: 0, clip: null, frames: 1, clipInfo: null, frame: 0,
  mode: 'upscale', size: 'fullhd', how: 'one',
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
const selectedThing = () => (state.sel?.kind === 'thing' ? state.notes?.things.find((t) => t.id === state.sel.id) : null);
const multiShot = () => (state.source?.shots.length || 0) > 1;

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
  clip: state.clip, notes: state.notes, mode: state.mode, size: state.size, how: state.how,
  ticked: state.source?.shots?.map((s) => !!s.ticked) || null,
});
function inferLabel(prev, cur) {
  const a = JSON.parse(prev), b = JSON.parse(cur);
  if (a.mode !== b.mode) return `Changed to ${MODE_NAMES[b.mode] || b.mode}`;
  if (a.size !== b.size) return `Changed size to ${SIZE_NAMES[b.size] || b.size}`;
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
        && ['Edited notes', 'Wrote square words', 'Moved a thing', 'Edited a thing'].includes(label)) {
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
    state.notes = s.notes; state.mode = s.mode; state.size = s.size; state.how = s.how;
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
  onFrame: () => { rememberLast(); renderThingHint(); },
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
  if (state.mode === 'hdr') { toast('Convert to HDR uses the squares only. Switch to Squares to describe a part of the picture.'); return; }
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
  if (state.mode === 'hdr') { toast('Convert to HDR uses the squares only.'); return; }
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
  $('sum2').textContent = MODE_NAMES[state.mode];
  const things = state.mode === 'hdr' ? 0 : (state.notes?.things.length || 0);
  const squares = state.mode === 'objects' ? 0 : Object.values(state.notes?.squares || {}).filter((t) => t.trim()).length;
  $('sum3').textContent = state.notes ? [things && `${things} thing${things > 1 ? 's' : ''}`, squares && `${squares} square${squares > 1 ? 's' : ''}`].filter(Boolean).join(' · ') || 'nothing yet' : '';
  $('sum4').textContent = state.mode === 'objects' ? 'own size' : (state.size === '2k' ? '2K' : 'Full HD');
  const job = state.job;
  $('sum5').textContent = job && ['queued', 'running'].includes(job.state) ? `${Math.round((job.progress || 0) * 100)}%` : job?.state === 'done' ? 'done' : '';
  document.querySelectorAll('#modeChoices .choice').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === state.mode)));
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
  if (!state.sel && state.notes.things.length && state.mode !== 'hdr') state.sel = { kind: 'thing', id: state.notes.things[state.notes.things.length - 1].id };
  if (state.sel?.kind === 'square' && (state.sel.col >= state.notes.cols || state.sel.row >= state.notes.rows)) state.sel = null;
  await loadLayout();
  document.body.classList.add('has-clip');
  $('empty').hidden = true;
  $('pic').hidden = false;
  $('scrub').hidden = false;
  $('strip').hidden = false;
  stage.setClip();
  renderStrip();
  renderDescribe();
  renderQuality();
  renderRender();
  renderSums();
  rememberLast();
}

async function loadLayout() {
  if (!state.clip) return;
  const lay = await attempt(() => get('layout', { clip: state.clip, mode: state.mode, frame: state.frame, size: state.size }));
  if (lay) state.layout = lay;
}

// ---------- shot strip ----------
function renderStrip() {
  const src = state.source;
  if (!src) return;
  const many = src.shots.length > 1;
  $('shotCount').textContent = `${src.shots.length} shot${many ? 's' : ''}`;
  $('joinBtn').disabled = state.shot <= 0;
  $('howSeg').hidden = !many || state.mode === 'hdr';
  $('howSeg').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.how === state.how)));
  $('shots').innerHTML = many ? src.shots.map((shot) => `<div class="shot${shot.index === state.shot ? ' on' : ''}${shot.ticked ? '' : ' off'}" role="listitem">` +
    `<button class="thumb" type="button" data-shot="${shot.index}" aria-label="Shot ${shot.index + 1}, ${shot.seconds} seconds" aria-current="${shot.index === state.shot}">` +
    `<img alt="" loading="lazy" src="${frameUrl(src.source, Math.floor((shot.start + shot.end) / 2), 320)}" style="width:100%;height:100%;object-fit:cover;display:block"></button>` +
    `<span class="meta"><input class="tick" type="checkbox" data-tick="${shot.index}" ${shot.ticked ? 'checked' : ''} aria-label="Do shot ${shot.index + 1}">` +
    `<span class="n">${shot.index + 1}</span><span class="s">${shot.seconds.toFixed(1)} s</span></span></div>`).join('') : '';
  $('stripNote').textContent = state.mode === 'hdr'
    ? 'Convert to HDR renders the whole video in one go: the shots are not used.'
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
  if (mode === 'hdr') state.pick = 'squares';
  state.sel = null;
  renderSums();
  setPick(state.pick);
  if (state.source) await openShot(state.shot, { frame: state.frame });
  else { renderDescribe(); renderQuality(); renderRender(); }
  markDirty();
}

// ---------- what clicking the picture does ----------
function setPick(pick) {
  if (pick === 'squares' && state.mode === 'objects') pick = 'things';
  if (pick === 'things' && state.mode === 'hdr') pick = 'squares';
  state.pick = pick;
  $('pickThings').setAttribute('aria-pressed', String(pick === 'things'));
  $('pickSquares').setAttribute('aria-pressed', String(pick === 'squares'));
  $('pickThings').disabled = state.mode === 'hdr';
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
  const squaresOn = state.mode !== 'objects', thingsOn = state.mode !== 'hdr';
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
    html += '<div class="group"><p class="p small">Convert to HDR refines the whole picture only: things are not used.</p></div>';
  }
  body.innerHTML = html;
  bindDescribe();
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
function renderQuality() {
  const s = state.settings || { tiles: 'quality', phase1: 'fast', reference: null };
  const render = state.layout?.render;
  const sizePart = state.mode === 'objects'
    ? '<p class="p small">Refine objects keeps your video at its own size: only the boxed things are refined and laid back over it.</p>'
    : `<div class="seg" role="radiogroup" aria-label="Size" id="sizeSeg">${Object.entries(SIZE_NAMES).map(([key, name]) =>
      `<button type="button" role="radio" data-size="${key}" aria-checked="${state.size === key}">${name.split(' (')[0]}</button>`).join('')}</div>` +
      `<p class="p small" style="margin-top:14px">Full HD is 1920 x 1088 and 2K is 2048 x 1152 for a 16:9 video. Any other video keeps its shape, with the same number of pixels.${render ? ` This shot renders at <span class="mono">${render.w} x ${render.h}</span>.` : ''} 2K needs more memory and more time.</p>`;
  $('quality').innerHTML = `<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Size</span></div>${sizePart}</div>` +
    `<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">WanGP's own form</span></div>` +
    '<p class="p small">The LTX Tiled Refine settings of WanGP\'s main form, kept here too. They apply to Refine Details renders you start from WanGP\'s form. Morpho\'s own renders always use quality tiles, one phase and no face reference, as before.</p>' +
    `<label class="field"><span class="cr-cap">Tiles</span><select id="qTiles">${[['quality', 'Quality (slowest)'], ['balanced', 'Balanced'], ['fast', 'Fast']].map(([v, n]) =>
      `<option value="${v}" ${s.tiles === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>` +
    '<p class="hint-s">More tiles = cleaner joins, slower. Used at 1080p and above.</p>' +
    `<label class="field"><span class="cr-cap">Phase 1 draft</span><select id="qPhase1">${[['fast', 'One window (faster)'], ['tiled', 'Tiled (slower)']].map(([v, n]) =>
      `<option value="${v}" ${s.phase1 === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>` +
    '<p class="hint-s">Only with 2 Phases. The final pass is always tiled.</p>' +
    `<div class="field"><span class="cr-cap">Face reference</span><div class="face"><div class="ph" style="${s.reference ? `background-image:url('${fileUrl(s.reference)}')` : ''}">${s.reference ? '' : 'None'}</div>` +
    `<div class="acts" style="display:flex;flex-direction:column;gap:10px;align-items:flex-start"><label class="tb" tabindex="0" id="qRefPick">${s.reference ? 'Change it' : 'Choose a picture'}<input type="file" id="qRef" accept="image/*" hidden></label>` +
    (s.reference ? '<button class="tb" type="button" id="qRefOff">Remove it</button>' : '') + '</div></div></div>' +
    '<p class="hint-s">A grey frame with face crops over each face. Used on every Refine Details render from WanGP\'s form until removed.</p></div>' +
    '<div class="group"><div class="sub-head" style="margin-top:0"><span class="cr-cap">Refine a still</span></div>' +
    '<p class="p small">To refine a picture instead of a video, drop it in step 1 or choose it here. It becomes a short still clip; the refined picture is also saved as a PNG in WanGP\'s outputs folder.</p>' +
    '<label class="tb" tabindex="0" id="qStillPick">Choose a picture<input type="file" id="qStill" accept="image/*" hidden></label></div>';
  $('sizeSeg')?.addEventListener('click', (event) => {
    const b = event.target.closest('[data-size]');
    if (b) setSize(b.dataset.size);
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
}
async function setSize(size) {
  state.size = size;
  await loadLayout();
  stage.drawOverlay();
  renderQuality(); renderRender(); renderSums(); markDirty();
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
  const rows = [['What', MODE_NAMES[state.mode] + (state.mode === 'hdr' ? ' (experimental)' : '')]];
  if (state.mode !== 'objects') rows.push(['Size', state.layout?.render ? `${state.layout.render.w} x ${state.layout.render.h}` : SIZE_NAMES[state.size]]);
  if (src && src.shots.length > 1 && state.mode !== 'hdr') rows.push(['Shots', `${ticked} of ${src.shots.length} ticked`], ['You get', HOW_NAMES[state.how]]);
  if (state.mode !== 'hdr') rows.push(['Things in this shot', String(things)]);
  if (state.mode !== 'objects') rows.push(['Squares with words', String(squares)]);
  const hint = state.mode === 'objects'
    ? 'Only your boxed things are refined; the rest of your video stays exactly as it is, at its own size and with its sound. About a minute per thing for a 2 second shot. Pressing again only redoes what you changed.'
    : state.mode === 'hdr'
      ? 'Experimental: the whole video is refined and converted to HDR10 in 2 Phases. It has not been tested from this page yet and needs much more time and memory than a normal render.'
      : 'It picks the model and all the settings, and keeps your video\'s sound. About 3 minutes for the picture of a 2 second shot, plus about a minute per thing. Pressing again only redoes what you changed.';
  let html = src ? `<ul class="summary">${rows.map(([k, v]) => `<li>${k}<b>${esc(v)}</b></li>`).join('')}</ul>` : '<p class="p">Put your video in step 1 first.</p>';
  html += `<div class="go-row"><button class="cr-btn go" type="button" id="goBtn" ${!src || running ? 'disabled' : ''} title="Ctrl+Enter">${MODE_NAMES[state.mode]}</button>` +
    '</div>';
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
  if (state.preview) html += '<p class="hint-s" style="margin:10px 0 0">Preview: WanGP is not running this page, so the render is only walked through and the result is your own video.</p>';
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

let polling = 0;
async function startRender() {
  if (!state.source) { toast('Put your video in step 1 first.'); return; }
  if (!state.project.name) {
    toast('Give this project a name first, so this work is easy to find again. Your notes are already kept automatically.');
    save(true);
    return;
  }
  await saving;
  const data = await attempt(() => post('render', { source: state.source.source, mode: state.mode, size: state.size, how: state.how }));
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
  const cmp = view === 'compare';
  $('viewPicture').setAttribute('aria-selected', String(!cmp));
  $('viewCompare').setAttribute('aria-selected', String(cmp));
  $('cmp').hidden = !cmp;
  $('pic').hidden = cmp || !state.clip;
  $('scrub').hidden = cmp || !state.clip;
  $('pickSeg').hidden = cmp;
  $('stageHint').hidden = cmp;
  if (!state.clip) $('empty').hidden = cmp;
  if (!cmp && compare) { compare.destroy(); compare = null; }
  if (!cmp) stage.layout();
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
  setPick(state.mode === 'hdr' ? 'squares' : 'things');
  const restored = await attempt(() => post('project/restore', { source: project.source, mode: state.mode, shots: project.project?.shots || [] }));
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
  await saving;
  const data = await attempt(() => get('project', { source: state.source.source, mode: state.mode }));
  if (!data) return;
  const body = JSON.stringify({ morpho: 1, app: state.brand?.tools?.refine?.name || 'Morpho', saved: new Date().toISOString(), source: state.source.source,
    mode: state.mode, size: state.size, how: state.how, shot: state.shot, frame: state.frame, project: data }, null, 1);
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
  hubJSON('PUT', 'kv/refine/last', { source: state.source.source, mode: state.mode, size: state.size, how: state.how, shot: state.shot,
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
  const file = event.dataTransfer?.files?.[0];
  if (file) uploadSource(file);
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
  if (!state.clip) return;
  if (event.key === ' ' && !onButton) { event.preventDefault(); stage.toggle(); }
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
  renderQuality();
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
    setPick(last.pick || (state.mode === 'hdr' ? 'squares' : 'things'));
    if (last.project) setProjectName(last.project);
    await chooseSource(last.source, { shot: last.shot || 0, frame: last.frame ?? null }).catch(() => {});
    if (state.source) openStep(3, { keep: true });
  }
}
boot();

// ---------- the AI link: `crisalida refine <command>` runs here, through the same functions as the buttons ----------
linkAgent({
  state, stage, toast, openStep, renderDescribe, renderSums, renderStrip, renderRender, renderQuality, commitNotes, markDirty,
  loadVideos, loadResults, chooseSource, uploadSource, openShot, setMode, setPick, setSize, setHow, setTicks, cutHere, joinBefore,
  addThing, removeThing, setPlace, setMoves, saveSettings, setReference, removeReference, startRender, stopRender,
  setView, showCompare, setProjectName, save, openProjectText,
  saving: () => saving, failures: () => failures, lastError: () => lastError,
});
