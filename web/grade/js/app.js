// app.js: builds the page. The store (state.js), the engine (engine.js, loaded with a guard), the picture (viewer.js),
// the clock and the shots (timeline.js), the hub (hub.js), and the five panels plus the scopes, each loaded on its own
// so a missing or broken one shows one quiet line and the rest keeps working.
import { store, useTableCodec, encodeTable, decodeTable } from './state.js';
import { neutral, normalize, newProject, normalizeProject, clone } from './look.js';
import * as hub from './hub.js';
import { createViewer } from './viewer.js';
import { createTimeline } from './timeline.js';
import { mountMyLooks } from './mylooks.js';
import { createMattes, needsDepth } from './mattes.js';
import { fetchMatte } from './ai.js';
import { createAiLayers } from './ailayers.js';

const $ = (id) => document.getElementById(id);
const here = (path) => new URL(path, document.baseURI).href;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stem = (name) => String(name || '').replace(/\.[^.]+$/, '');
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v)$/i;
const OTHER_VIDEO = /\.(webm|mkv|avi)$/i;
const MAX_WORK = 1920;

// The page: LEFT the layers (things.js), MIDDLE the picture, RIGHT the settings of the chosen layer. The whole shot's settings are
// the Colour, Film, Effects and AI panels; a part's are one panel (layer.js) that shows its Colour, Film or Effects group.
const PANELS = [['film', 'film.js'], ['colour', 'colour.js'], ['fx', 'fx.js'], ['match', 'match.js'], ['looks', 'looks.js'], ['part', 'layer.js']];
const TABS = ['colour', 'film', 'fx', 'match'];   // 'looks' is the presets library: it has no tab, it opens over the picture
const PART_TABS = ['sel', 'colour', 'film', 'fx'];
const mods = {};               // optional modules once loaded: save, shots, pairlut, explain
let viewer, timeline;
let projectName = '', projectModified = 0, dirty = false, pendingProject = null, shotsAbort = null, saveAbort = null;
let urls = [];                 // object URLs of the clip on screen

// ---------- small helpers
async function optional(name, path) {
  if (name in mods) return mods[name];
  try { mods[name] = await import(path); } catch (e) { console.warn(`[grade] ${path} is not there yet:`, e && e.message); mods[name] = null; }
  return mods[name];
}
function plainError(e, fallback) { return (e && (e.plain || e.message)) || fallback; }
let toastTimer = 0;
function toast(text, kind = '') {
  const el = $('toast');
  el.textContent = text; el.className = 'toast' + (kind === 'bad' ? ' bad' : ''); el.hidden = !text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'bad' ? 9000 : 5200);
}
let sayTimer = 0;
function showSay(text) {
  const el = $('sayLine');
  el.textContent = text || ''; el.title = text || ''; el.classList.remove('fade');
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => el.classList.add('fade'), 7000);
}
function loading(text, progress) {
  const box = $('loading');
  if (text === null) { box.hidden = true; return; }
  box.hidden = false;
  $('loadingText').textContent = text;
  const line = box.querySelector('.line');
  line.classList.toggle('unknown', !(progress >= 0));
  $('loadingBar').style.width = progress >= 0 ? Math.round(progress * 100) + '%' : '';
}
function notice(text) { const el = $('notice'); el.textContent = text || ''; el.hidden = !text; }

/** Save a Blob on this computer: the browser's save dialog when it has one, else a download. */
async function saveBlob(blob, name, description, accept) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name, types: accept ? [{ description, accept }] : undefined });
      const w = await handle.createWritable(); await w.write(blob); await w.close();
      return { ok: true, name: handle.name };
    } catch (e) {
      if (e && e.name === 'AbortError') return { ok: false, cancelled: true };
      // not allowed here: fall back to a download
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return { ok: true, name, downloaded: true };
}
const sizeText = (b) => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';

// ---------- the engine
async function startEngine() {
  const canvas = $('picture');
  let mod;
  try { mod = await import('./engine.js'); } catch (e) {
    console.error(e);
    notice('The picture engine is not on this page yet, so nothing can be shown. Everything else still opens.');
    return null;
  }
  if (!mod || typeof mod.createEngine !== 'function') { notice('The picture engine on this page is incomplete, so nothing can be shown.'); return null; }
  loading('Getting the film tables ready', 0);
  try {
    const engine = await mod.createEngine(canvas, { filmUrl: here('./data/film.json?v=2'), onProgress: (p) => loading('Getting the film tables ready', p) });
    loading(null);
    return engine;
  } catch (e) {
    console.error(e);
    loading(null);
    notice(plainError(e, 'The picture engine could not start on this computer.'));
    return null;
  }
}
function call(name, ...args) {
  const E = store.engine;
  if (!E || typeof E[name] !== 'function') return undefined;
  try { return E[name](...args); } catch (e) { console.error(`[grade] engine.${name} failed`, e); return undefined; }
}
// Masks from files (mattes.js): the same prepareFrame feeds the screen here and Save video (save.js prepare), so they agree.
store.mattes = createMattes({ fetchBundle: fetchMatte });
const usesFiles = (L) => !!(L && ((L.things || []).some((t) => t.mask && (t.mask.type === 'ai' || t.mask.type === 'depth')) || (L.air && L.air.on && (L.air.fog > 0 || L.air.haze > 0)) || needsDepth(L)));
// AI layers (ailayers.js): shots the AI redid, over the clip; the same prepare feeds the screen and Save video.
// the redone shots live in Iris's own results folder: read them through Iris's file route (Morpho's may not read there)
async function gradeFile(path) {
  try {
    const r = await fetch('../api/grade/file?path=' + encodeURIComponent(path), { cache: 'no-store' });
    if (!r.ok) { let e = ''; try { const j = await r.json(); e = j.error || j.detail || ''; } catch (_) { /* */ } return { ok: false, error: e || "The AI's video could not be read." }; }
    const name = String(path).split(/[\\/]/).pop() || 'ai.mp4';
    return { ok: true, file: new File([await r.blob()], name, { type: r.headers.get('content-type') || 'video/mp4' }) };
  } catch (e) { return { ok: false, error: 'The studio is not answering.' }; }
}
store.ai = createAiLayers(store, { clipFile: gradeFile, fileUrl: (p) => '../api/grade/file?path=' + encodeURIComponent(p), call });
function syncMattes() { store.mattes.setProject(store.project, store.project && store.project.clip); }
function syncPartLooks() { const map = {}; for (const it of store.looks()) map[it.id] = it.look; call('setPartLooks', map); }
function syncShots() { call('setShots', (store.project && store.project.shots) || []); }   // a focus pull runs over its shot
let drawSeq = 0;
function draw() {
  if (!store.engine || store.busy.export) return;
  if (!store.clip) { call('render', { frame: 0, still: true }); return; }
  const L = store.shown(), opts = { frame: store.frame, still: store.clip.kind === 'image' }, depthView = store.view.show === 'depth';
  const aiHere = !opts.still && store.ai.active(store.frame);
  if (!usesFiles(L) && !depthView && !aiHere) { call('render', opts); return; }
  // the masks and AI layers of this frame first (decoded frames are kept, so this is quick while playing), then the picture
  const my = ++drawSeq;
  const ready = Promise.all([
    usesFiles(L) || depthView ? store.mattes.prepareFrame(store.engine, L, store.frame, { playing: !!store.playing, depth: depthView }) : null,
    aiHere ? store.ai.prepare(store.frame, { playing: !!store.playing }) : null,
  ]).catch((e) => console.warn('[grade] masks / AI layers', e));
  Promise.race([ready, new Promise((r) => setTimeout(r, 120))]).then(() => {
    if (my !== drawSeq || store.busy.export) return;
    call('render', { frame: store.frame, still: opts.still });
    ready.then(() => { if (my === drawSeq && !store.busy.export) call('render', { frame: store.frame, still: opts.still }); store.emit('mattes', {}); });
  });
}

// ---------- clip facts
async function videoInfo(file, el) {
  const save = await optional('save', './save.js');
  if (save && typeof save.clipInfo === 'function') {
    try { const i = await save.clipInfo(file); if (i && i.frames > 0 && i.fps > 0) return i; } catch (e) { console.warn('[grade] clipInfo', e); }
  }
  try {
    if (window.MP4 && file && VIDEO_EXT.test(file.name || '')) {
      const read = async (o, n) => new Uint8Array(await file.slice(o, o + n).arrayBuffer());
      const m = await window.MP4.parse(read, file.size);
      const v = m.tracks.find((t) => t.kind === 'video');
      if (v && v.samples.length) {
        const dur = v.samples.reduce((a, s) => a + s.d, 0) / v.timescale;
        const fps = dur > 0 ? v.samples.length / dur : 24;
        return { frames: v.samples.length, fps: Math.round(fps * 1000) / 1000, width: el.videoWidth || v.width || 0, height: el.videoHeight || v.height || 0,
          seconds: dur, audio: m.tracks.some((t) => t.kind === 'audio'), codec: v.codec ? v.codec.codec : '' };
      }
    }
  } catch (e) { console.warn('[grade] MP4.parse', e); }
  const fps = 24, seconds = isFinite(el.duration) ? el.duration : 0;
  return { frames: Math.max(1, Math.round(seconds * fps)), fps, width: el.videoWidth, height: el.videoHeight, seconds, audio: false, guessed: true };
}

// ---------- opening clips and pictures
let openSeq = 0;
async function openClip(input, opts = {}) {
  if (store.busy.export) { toast('A video is being saved. Wait for it, or press Cancel.'); return false; }
  const seq = ++openSeq;
  let file = input, path = opts.path || '', sample = opts.sample || '';
  if (typeof input === 'string') {
    if (input.startsWith('sample:')) {
      sample = input.slice(7);
      const r = await fetch(here('./img/' + sample)).catch(() => null);
      if (!r || !r.ok) { toast('That sample picture is missing.', 'bad'); return false; }
      file = new File([await r.blob()], sample, { type: r.headers.get('content-type') || 'image/jpeg' });
    } else {
      path = input;
      loading('Bringing the clip from the studio', 0);
      const r = await hub.clipFile(path, { onProgress: (p) => loading('Bringing the clip from the studio', p) });
      if (seq !== openSeq) return false;
      if (!r.ok) { loading(null); toast(r.error || 'The clip could not be read.', 'bad'); return false; }
      file = r.file;
    }
  }
  if (!(file instanceof Blob)) return false;
  const name = file.name || 'clip';
  if (/\.irislooks$/i.test(name)) { loading(null); return store.importLooksFile ? store.importLooksFile(file) : false; }
  if (/\.(grade|json)$/i.test(name)) return openProjectFile(file);
  if (/\.cube$/i.test(name)) return openCube(file);
  const isImage = (file.type || '').startsWith('image/') || IMAGE_EXT.test(name);
  const isVideo = !isImage && ((file.type || '').startsWith('video/') || VIDEO_EXT.test(name) || OTHER_VIDEO.test(name));
  if (!isImage && !isVideo) { toast('This page opens video clips (MP4 or MOV), pictures, projects and .cube colour tables.', 'bad'); loading(null); return false; }
  if (!store.engine) { toast('The picture engine is not running, so the clip cannot be shown.', 'bad'); loading(null); return false; }

  timeline.stop();
  loading(isImage ? 'Opening the picture' : 'Opening the clip');
  const url = URL.createObjectURL(file);
  let el, info;
  try {
    if (isImage) {
      el = new Image(); el.decoding = 'async'; el.src = url;
      await el.decode();
      info = { frames: 1, fps: 24, width: el.naturalWidth, height: el.naturalHeight, seconds: 0, audio: false };
    } else {
      el = document.createElement('video');
      el.className = 'srcvid'; el.playsInline = true; el.preload = 'auto'; el.src = url;
      $('stage').appendChild(el);
      await new Promise((ok, no) => {
        el.addEventListener('loadeddata', ok, { once: true });
        el.addEventListener('error', () => no(new Error('unreadable')), { once: true });
        setTimeout(() => no(new Error('slow')), 30000);
      });
      info = await videoInfo(file, el);
    }
  } catch (e) {
    URL.revokeObjectURL(url);
    if (el && el.remove) el.remove();
    loading(null);
    if (seq === openSeq) toast(isImage ? 'This picture could not be read.' : 'This clip could not be played in the browser. MP4 or MOV with H.264 works best.', 'bad');
    return false;
  }
  if (seq !== openSeq) { URL.revokeObjectURL(url); if (el.remove) el.remove(); return false; }

  // let go of the old clip
  if (shotsAbort) { shotsAbort.abort(); shotsAbort = null; }
  const old = store.clip;
  if (old && old.el && old.kind === 'video') { try { old.el.pause(); old.el.removeAttribute('src'); old.el.load(); } catch (_) { /* */ } old.el.remove(); }
  urls.forEach((u) => URL.revokeObjectURL(u)); urls = [url];

  const work = call('setSource', el, { maxWidth: MAX_WORK }) || { width: Math.min(info.width, MAX_WORK), height: Math.round(Math.min(info.width, MAX_WORK) * info.height / Math.max(1, info.width)) };
  const clip = { file, name, path, sample, kind: isImage ? 'image' : 'video', info, el, url, work };
  store.clip = clip;
  if (file instanceof Blob && !path && !sample) keepLastFile(file, name);

  // the project: the one being opened, the one waiting for this clip, or a new one that keeps the look on screen
  const clipFacts = { name, frames: info.frames, fps: info.fps, width: info.width, height: info.height, seconds: info.seconds || 0 };
  const carry = store.project ? store.carryLooks() : null;   // the looks come along to a new clip
  let P, perShot = false, frame = 0, fromFile = opts.project || null;
  let wasDirty = false;
  if (!fromFile && pendingProject && (pendingProject.matchName ? pendingProject.matchName === name : true)) {
    fromFile = pendingProject.project;
    if (opts.projectName == null && pendingProject.name != null) opts = Object.assign({}, opts, { projectName: pendingProject.name, projectModified: pendingProject.modified || 0 });
    wasDirty = !!pendingProject.dirty;
  }
  pendingProject = null;
  if (fromFile) {
    const src = normalizeProject(fromFile);
    const sameClip = (src.clip.frames | 0) === (info.frames | 0);
    P = sameClip ? src : newProject(clipFacts);
    if (!sameClip) P.look = src.look;
    if (Array.isArray(fromFile.looks)) {
      // the looks of the project and the shots they sit on (state.js reads them in setProject)
      P.looks = fromFile.looks;
      const rawShots = Array.isArray(fromFile.shots) ? fromFile.shots : [];
      if (sameClip) P.shots.forEach((s, i) => { s.use = (rawShots[i] && rawShots[i].use) || null; });
      else { const first = rawShots.map((o) => o && o.use).find(Boolean) || (fromFile.looks[0] && fromFile.looks[0].id) || null; P.shots.forEach((s) => { s.use = first; }); }
    } else {
      // an older file: the look as picked (the base) goes with its look
      if (fromFile.base && typeof fromFile.base === 'object') P.base = fromFile.base;
      if (sameClip && Array.isArray(fromFile.shots)) P.shots.forEach((s, i) => { const o = fromFile.shots[i]; if (o && o.base) s.base = o.base; });
    }
    P.clip = Object.assign({}, P.clip, clipFacts);
    P.luts = src.luts;
    P.mattes = src.mattes;   // masks of another clip stay listed (their parts then have no effect and say so)
    perShot = sameClip && !!fromFile.perShot;
    frame = sameClip ? (opts.frame | 0) : 0;
    projectName = opts.projectName != null ? opts.projectName : projectName;
    projectModified = opts.projectModified || 0;
  } else {
    P = newProject(clipFacts);
    if (carry && !opts.fresh && carry.looks.length) { P.looks = carry.looks; P.shots.forEach((s) => { s.use = carry.current; }); P.mattes = JSON.parse(JSON.stringify(store.project.mattes || {})); }
    projectName = ''; projectModified = 0; projectHandle = null;
  }
  store.frame = 0;
  loadLuts(P);
  store.setProject(P, { perShot });
  syncMattes(); syncPartLooks(); syncShots();
  viewer.reset();
  document.body.classList.add('has-clip');
  notice('');
  timeline.attach(clip);
  timeline.seek(Math.min(frame, info.frames - 1));
  call('setLook', store.shown());
  loading(null);
  if (!$('toast').classList.contains('bad')) $('toast').hidden = true;   // an old notice is about the old clip
  store.emit('source', clip);
  setDirty(wasDirty || !!opts.dirty);
  paintTitle();
  viewer.request();
  paintClipNote();
  store.say('');   // the last words were about the old clip
  if (info.guessed) store.say('The frame count of this clip is a guess: its file could not be read in full.');
  if (!isImage && (P.shots.length <= 1)) findShots(clip).finally(() => startDepth(clip)); else startDepth(clip);
  autosave();
  return true;
}
/** Distances are worked out on their own once the shots are known (only with WanGP running; the Depth view says so otherwise). */
async function startDepth(clip) {
  if (store.clip !== clip || clip.kind !== 'video') return;
  try { const J = await import('./panels/maskjobs.js'); if (store.clip === clip) await J.autoDepth(store); }
  catch (e) { console.warn('[grade] distances', e); }
}

/** Shots: the studio's cuts for a studio clip, else found here in the browser. */
async function findShots(clip) {
  if (clip.kind !== 'video' || clip.info.frames < 34) return;
  const busy = $('shotBusy');
  const done = (text) => { busy.hidden = !text; busy.textContent = text || ''; store.setBusy('shots', false); };
  store.setBusy('shots', true);
  busy.hidden = false; busy.textContent = 'Looking for the cuts';
  let r = null;
  if (clip.path && store.hub.ok) {
    r = await hub.clipShots(clip.path);
    if (r.ok && r.frames && Math.abs(r.frames - clip.info.frames) > 2) r = null;   // counted differently: do it here instead
  }
  if (!r || !r.ok) {
    const shots = await optional('shots', './shots.js');
    if (!shots || typeof shots.detectShots !== 'function') { clip.shotsNote = 'The cuts in this clip could not be looked for on this page.'; done(''); timeline.paintStrip(); return; }
    shotsAbort = new AbortController();
    try {
      r = await shots.detectShots(clip.file, { signal: shotsAbort.signal, onProgress: (p) => { if (store.clip === clip) busy.textContent = `Looking for the cuts ${Math.round(p * 100)}%`; } });
    } catch (e) { if (!(e && e.name === 'AbortError')) console.warn('[grade] detectShots', e); r = null; }
  }
  if (store.clip !== clip) return;
  done('');
  if (r && Array.isArray(r.shots) && r.shots.length > 1) {
    const last = clip.info.frames;
    const list = r.shots.map((s) => ({ start: Math.max(0, s.start | 0), end: Math.min(last, s.end | 0) })).filter((s) => s.end > s.start);
    if (list.length > 1) {
      list[list.length - 1].end = last;
      store.setShots(list);
      store.say(`${list.length} shots found. A look can sit on one shot or on many: pull the edge of its bar.`);
      autosave();
    }
  } else {
    if (!r) clip.shotsNote = 'The cuts in this clip could not be looked for.';
    else if (r.method === 'none' && r.note) clip.shotsNote = r.note;
    timeline.paintStrip();
  }
}

function loadLuts(P) {
  store.luts = {};
  for (const id of Object.keys(P.luts || {})) {
    const t = P.luts[id];
    try { const table = decodeTable(t.size, t.data); store.luts[id] = { name: t.name, size: t.size, data: table.data }; call('setLut', id, table); }
    catch (e) { console.warn('[grade] a colour table could not be read', e); }
  }
}

async function openCube(file) {
  const pl = await optional('pairlut', './pairlut.js');
  if (!pl || typeof pl.parseCube !== 'function') { toast('Colour table files cannot be read on this page yet.', 'bad'); return false; }
  try {
    const t = pl.parseCube(await file.text());
    const id = store.addLut({ size: t.size, data: t.data }, t.title || stem(file.name));
    store.update((L) => { L.lut.id = id; if (!L.lut.amount) L.lut.amount = 100; }, { label: 'Colour table' });
    store.say(`The colour table ${stem(file.name)} is on the picture. Its strength is in Colour, under More controls.`);
    return true;
  } catch (e) { toast(plainError(e, 'That colour table could not be read.'), 'bad'); return false; }
}

/** One quiet line under the picture about the clip itself (an HDR clip). Nothing is blocked. */
function paintClipNote() {
  const info = store.clip && store.clip.info;
  const text = info && info.hdr === true ? (store.hub && store.hub.ok ? 'This clip is HDR. You work on a normal-colour view of it. Save video gives you an HDR file with your look.' : 'This clip is HDR. Without the studio running, Save video gives a normal-colour file.') : '';
  const el = $('clipNote'); el.textContent = text; el.hidden = !text;
}

// ---------- projects
function setDirty(on) { dirty = !!on && !!store.clip; const d = $('dirty'); d.hidden = !dirty; d.title = 'Your work is kept automatically while you work and restored when you come back. This dot means the named project file is not written yet — press Save project (Ctrl+S).'; }
function paintTitle() {
  const name = projectName || (store.clip ? stem(store.clip.name) : '') || 'Untitled';
  $('projectName').textContent = name;
  const tool = store.tool;
  document.title = [projectName || (store.clip ? stem(store.clip.name) : ''), tool.name, tool.role].filter(Boolean).join(' · ');
}
const ext = () => store.tool.ext || '.grade';

async function openProjectFile(file) {
  let obj;
  try { obj = JSON.parse(await file.text()); } catch (_) { toast('That file is not a project this page can read.', 'bad'); return false; }
  return openProjectObject(obj, stem(file.name), 0);
}
async function openProjectObject(obj, name, modified) {
  if (!obj || typeof obj !== 'object' || (obj.kind && obj.kind !== 'crisalida-grade-project')) { toast('That file is not a project this page can read.', 'bad'); return false; }
  const src = obj.source || {}, opts = { project: obj, projectName: name, projectModified: modified, frame: 0 };
  if (store.clip && src.path && store.clip.path === src.path) return openClip(store.clip.file, Object.assign(opts, { path: src.path }));
  if (src.sample) return openClip('sample:' + src.sample, opts);
  if (src.path && store.hub.ok) return openClip(src.path, opts);
  if (store.clip && src.name && store.clip.name === src.name) return openClip(store.clip.file, Object.assign(opts, { frame: store.frame }));
  // the clip is on this computer only: keep the project until it is opened
  pendingProject = { project: obj, matchName: '', name, modified };
  projectName = name; projectModified = modified; projectHandle = null;
  paintTitle();
  const what = src.name ? `Now open the clip ${src.name} and the project's look goes onto it.` : 'Now open its clip and the look goes onto it.';
  toast(what);
  showLast(what);
  return true;
}
async function showOpen() {
  const dlg = $('openDlg');
  $('openHub').hidden = !store.hub.ok;
  const hubNote = $('openHubNote');
  if (hubNote) { hubNote.hidden = store.hub.ok; hubNote.textContent = 'Your saved projects live in the studio on this computer, which is not answering right now. Start WanGP with the plugin on, or open a project file from this computer below.'; }
  if (store.hub.ok) {
    const list = $('projectList');
    list.innerHTML = '<li class="none">Reading your projects</li>';
    hub.listProjects().then((r) => {
      if (!r.ok) { list.innerHTML = `<li class="none">${esc(r.error || 'The list could not be read.')}</li>`; return; }
      const files = r.files.filter((f) => (store.tool.opens || [ext()]).concat(['.json']).some((e) => f.name.toLowerCase().endsWith(e)));
      list.innerHTML = files.length ? files.map((f) => `<li><button type="button" data-name="${esc(f.name)}"><span class="pn">${esc(f.name)}</span><span class="pd">${esc(new Date(f.modified).toLocaleString())}</span></button></li>`).join('')
        : '<li class="none">No projects yet. Save one and it shows here.</li>';
      $('projectDir').textContent = r.dir ? 'In ' + r.dir : '';
    });
  }
  dlg.showModal();
}
$('projectList').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-name]'); if (!b) return;
  $('openDlg').close();
  const r = await hub.loadProject(b.dataset.name);
  if (!r.ok) { toast(r.error, 'bad'); return; }
  openProjectObject(r.project, stem(b.dataset.name), r.modified);
});
$('openProjectFile').addEventListener('click', () => { $('openDlg').close(); $('projectFile').click(); });
$('openClipFile').addEventListener('click', () => { $('openDlg').close(); $('clipFile').click(); });
$('projectFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openProjectFile(f); });
$('clipFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openClip(f); });

// A project is saved where the person says, the first time. After that, Save writes to that same file with no questions,
// for that project only. Save as (Ctrl+Shift+S) asks again. A browser with no "Save as" window gets a name box and a download.
let projectHandle = null;
/** A human project name to suggest: the look's name, else the clip's name cleaned up (no take codes, seeds or (2)s). */
function suggestProjectName() {
  const lookName = store.current && store.current() && store.current().name;
  if (lookName && !/^untitled/i.test(lookName)) return lookName;
  const cleaned = stem(store.clip.name)
    .replace(/[_\-]+/g, ' ').replace(/\(\d+\)/g, ' ').replace(/\bseed\d+\b/gi, ' ')
    .replace(/\bp\d+v\d+t\d+\b/gi, ' ').replace(/\b\d{4}[- ]\d{2}[- ]\d{2}.*$/, ' ')
    .replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'My Iris look';
}
async function writeHandle(handle, body) { const w = await handle.createWritable(); await w.write(body); await w.close(); }
async function saveProject(ask) {
  if (!store.clip) { toast('Open a clip first: a project is a clip and its look.'); return; }
  const body = JSON.stringify(store.projectFile());
  if (!ask && projectHandle) {
    try { await writeHandle(projectHandle, body); setDirty(false); paintTitle(); toast(`Saved ${projectHandle.name}.`); autosave(); return; }
    catch (e) { console.warn('[grade] save', e); projectHandle = null; }
  }
  if (window.showSaveFilePicker) {
    let handle = null;
    try { handle = await window.showSaveFilePicker({ suggestedName: (projectName || suggestProjectName()) + ext(), types: [{ description: 'Project', accept: { 'application/json': [ext()] } }] }); }
    catch (e) { if (e && e.name === 'AbortError') return; handle = null; }
    if (handle) {
      try {
        await writeHandle(handle, body);
        projectHandle = handle; projectName = stem(handle.name); setDirty(false); paintTitle(); autosave();
        toast(`Saved ${handle.name}. From now on, Save project writes to this file.`);
        return;
      } catch (e) { console.warn('[grade] save', e); toast('That place could not be written to. Pick another.', 'bad'); return; }
    }
  }
  $('saveName').value = projectName || suggestProjectName();
  $('saveExt').textContent = ext();
  $('saveWhere').innerHTML = `This browser will download the <span class="mono">${esc(ext())}</span> project file to your Downloads folder. Keep it with your projects — you can reopen it any time with <b>Open project</b> → “A project file from this computer”.`;
  $('saveDlg').showModal();
}
$('saveForm').addEventListener('submit', (e) => {
  if (e.submitter && e.submitter.value === 'cancel') return;
  const name = $('saveName').value.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/^[._]+/, '').replace(/[. ]+$/, '');
  if (!name) { e.preventDefault(); return; }
  writeProject(name);
});
async function writeProject(name) {
  const body = JSON.stringify(store.projectFile());
  const file = name + ext();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([body], { type: 'application/json' })); a.download = file;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  projectName = name; setDirty(false); paintTitle(); toast(`${file} is in your downloads.`); autosave();
}

// ---------- the last session
let autosaveTimer = 0;
// the clip itself, when it came from this computer: kept in the browser, so coming back to the page brings it back too
function lastDb() {
  return new Promise((ok, no) => { const r = indexedDB.open('grade-last', 1); r.onupgradeneeded = () => r.result.createObjectStore('f'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
}
async function keepLastFile(file, name) {
  try {
    if (file.size > 3e9) return;
    const db = await lastDb(), tx = db.transaction('f', 'readwrite');
    tx.objectStore('f').put({ file, name, size: file.size }, 'clip');
    tx.oncomplete = () => db.close(); tx.onerror = tx.onabort = () => db.close();
  } catch (e) { /* no room, or a private window: the page still asks for the clip again */ }
}
async function lastFile() {
  try {
    const db = await lastDb();
    return await new Promise((ok) => { const q = db.transaction('f').objectStore('f').get('clip'); q.onsuccess = () => { db.close(); ok(q.result || null); }; q.onerror = () => { db.close(); ok(null); }; });
  } catch (e) { return null; }
}
function autosaveNow() {
  clearTimeout(autosaveTimer);
  if (!store.clip) return;
  const last = { v: 1, saved: Date.now(), frame: store.frame, mode: store.view.mode, name: projectName, modified: projectModified, dirty, project: store.projectFile() };
  let text = JSON.stringify(last);
  if (text.length > 240000) { last.project.luts = {}; last.lutsDropped = true; }
  hub.kvSet('last', last);
}
window.addEventListener('pagehide', () => { try { autosaveNow(); } catch (e) { /* */ } });
function autosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => {
    if (!store.clip) return;
    const last = { v: 1, saved: Date.now(), frame: store.frame, mode: store.view.mode, name: projectName, modified: projectModified, dirty, project: store.projectFile() };
    let text = JSON.stringify(last);
    if (text.length > 240000) { last.project.luts = {}; last.lutsDropped = true; text = JSON.stringify(last); }
    hub.kvSet('last', last);
  }, 300);
}
function showLast(text) { const el = $('emptyLast'); el.textContent = text || ''; el.hidden = !text; }
// The page opens on its home (choose a clip, a project, or continue) — it never throws you into the last clip.
// restoreLast only prepares the Continue button; opening anything is the user's click.
let resumeData = null;
async function resumeLast() {
  if (!resumeData) return;
  const {kind, opts} = resumeData;
  if (kind === 'sample') await openClip('sample:' + resumeData.sample, opts);
  else if (kind === 'path') { const ok = await openClip(resumeData.path, opts); if (ok) store.say('Back where you left off.'); }
  else if (kind === 'file') { const ok = await openClip(resumeData.file, opts); if (ok) store.say('Back where you left off.'); }
}
async function restoreLast() {
  const kv = await hub.kvGet();
  const last = kv.ok && kv.data && kv.data.last;
  if (!last || !last.project || !last.project.source) return;
  const src = last.project.source, opts = { project: last.project, projectName: last.name || '', projectModified: last.modified || 0, frame: last.frame | 0, dirty: !!last.dirty };
  const offerContinue = (name) => {
    const b = $('continueBtn');
    if (!b) return;
    b.textContent = `Continue: ${name}${last.dirty ? ' — unsaved changes kept' : ''}`;
    b.hidden = false;
  };
  if (src.sample) { resumeData = {kind: 'sample', sample: src.sample, opts}; offerContinue(src.sample.replace(/^sample-/, '').replace(/\.[^.]+$/, '')); return; }
  if (src.path && store.hub.ok) { resumeData = {kind: 'path', path: src.path, opts}; offerContinue(src.name || src.path.split(/[\\/]/).pop()); return; }
  if (src.name) {
    const kept = await lastFile();
    if (kept && kept.file && kept.name === src.name) {
      const f = kept.file instanceof File ? kept.file : new File([kept.file], kept.name, { type: kept.file.type || '' });
      resumeData = {kind: 'file', file: f, opts}; offerContinue(src.name); return;
    }
    pendingProject = { project: last.project, matchName: src.name, name: last.name || '', modified: last.modified || 0, dirty: !!last.dirty };
    projectName = last.name || ''; paintTitle();
    showLast(`Last time you were working on ${src.name}, but that clip file is not kept on this page. Open it again and its look comes back.`);
  }
}
$('continueBtn')?.addEventListener('click', () => resumeLast());
$('emptyOpenProject')?.addEventListener('click', () => showOpen());

// ---------- store actions the panels use
store.openClip = (fileOrPath) => openClip(fileOrPath);
store.sourceFrameBlob = async () => {
  const clip = store.clip; if (!clip) return null;
  const el = clip.el, w = clip.info.width || el.videoWidth || el.naturalWidth, h = clip.info.height || el.videoHeight || el.naturalHeight;
  try {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(el, 0, 0, w, h);
    return await new Promise((ok) => c.toBlob(ok, 'image/png'));
  } catch (e) {
    console.warn('[grade] source frame', e);
    try { return await store.engine.capture({ before: true, full: true }); } catch (_) { return null; }
  }
};
store.captureStill = async (opts = { full: true }) => {
  if (!store.clip || !store.engine || typeof store.engine.capture !== 'function') return null;
  // always the real look, also while a look is being previewed on screen
  const previewing = store.previewing;
  if (previewing) call('setLook', store.look());
  try { return await store.engine.capture(opts); } catch (e) { console.error(e); return null; }
  finally { if (previewing && store.previewing) { call('setLook', store.shown()); viewer.request(); } }
};
store.saveVideo = saveVideo;

async function savePicture() {
  if (!store.clip) return;
  const blob = await store.captureStill({ full: true });
  if (!blob) { toast('The picture could not be made.', 'bad'); return; }
  const suffix = store.clip.kind === 'video' ? `_f${String(store.frame + 1).padStart(4, '0')}` : '';
  const r = await saveBlob(blob, `${stem(store.clip.name)}${suffix}_graded.png`, 'PNG picture', { 'image/png': ['.png'] });
  if (r.ok) toast(r.downloaded ? `${r.name} is in your downloads.` : `Saved ${r.name}.`);
}

async function saveVideo() {
  const clip = store.clip;
  if (!clip || clip.kind !== 'video') { toast('Save video works on a clip. For a picture, use Save picture.'); return { ok: false, error: 'No clip.' }; }
  if (store.busy.export) return { ok: false, error: 'Already saving.' };
  const save = await optional('save', './save.js');
  if (!save || typeof save.saveVideo !== 'function' || !store.engine || typeof store.engine.exportBegin !== 'function') {
    toast('Saving a video is not ready on this page yet.', 'bad'); return { ok: false, error: 'Not ready.' };
  }
  if (!VIDEO_EXT.test(clip.name)) { toast('Save video works on MP4 and MOV clips.', 'bad'); return { ok: false, error: 'Not MP4 or MOV.' }; }
  // a part whose mask cannot be loaded (no studio, no WanGP): say so before saving, never save it quietly without
  const used = [...new Set(store.project.shots.map((s) => s.use).filter(Boolean))].map((id) => store.looks().find((x) => x.id === id)).filter(Boolean).map((x) => x.look);
  if (used.some(usesFiles)) {
    const chk = await store.mattes.ensure(used);
    if (!chk.ok && !(await askMaskGuard(chk.failed))) return { ok: false, cancelled: true, error: 'Not saved: a mask is not loaded.' };
  }
  if (!projectName) store.say('Tip: this look has no named project yet — Save project (top right) keeps these settings to reopen later. Your work is kept automatically meanwhile.');
  timeline.pause();
  saveAbort = new AbortController();
  store.setBusy('export', true, { progress: 0 });
  paintSaving(true, 0, (clip.info && clip.info.hdr) ? 'Starting — you will choose where to save at the end, after the two passes' : 'Starting');
  let r;
  const hdrClip = !!(clip.info && clip.info.hdr === true), aiMod = hdrClip ? await optional('ai', './ai.js') : null;
  // the masks and AI layers of frame i, right before it is drawn
  const prepare = (i, look) => Promise.all([store.mattes.prepareFrame(store.engine, look, i), store.ai.prepare(i, { exact: true })]);
  const hdrWay = hdrClip && aiMod && typeof aiMod.hdrFinish === 'function' && store.hub && store.hub.ok;
  try {
    if (hdrWay) {
      // an HDR clip: the look is made on the browser's normal-colour view, then the studio puts the clip's own HDR brightness back
      const step = (from, to, word) => ({ frame, total }) => { const p = from + (to - from) * (total ? frame / total : 0); paintSaving(true, p, `${word}: frame ${frame} of ${total}`); store.emit('busy', { what: 'export', on: true, progress: p }); };
      const plain = neutral();
      const g = await save.saveVideo({ file: clip.file, engine: store.engine, lookFor: (f) => store.lookFor(f), name: 'graded.mp4', signal: saveAbort.signal, blob: true, qp: 12, prepare, onProgress: step(0, 0.3, 'The look') });
      const b = g && g.ok ? await save.saveVideo({ file: clip.file, engine: store.engine, lookFor: () => plain, name: 'base.mp4', signal: saveAbort.signal, blob: true, qp: 12, onProgress: step(0.3, 0.55, 'The clip as it is') }) : g;
      if (!b || !b.ok) r = b || { ok: false };
      else {
        const h = await aiMod.hdrFinish({ file: clip.file, path: clip.path || '', base: b.blob, graded: g.blob, name: stem(clip.name), transfer: clip.info.transfer === 'hlg' ? 'hlg' : 'pq' },
          { signal: saveAbort.signal, onProgress: (q) => { const p = 0.55 + 0.45 * (q.progress || 0); paintSaving(true, p, q.message || 'Making the HDR file'); store.emit('busy', { what: 'export', on: true, progress: p }); } });
        if (!h.ok) r = h;
        else {
          const s = await saveBlob(h.blob, `${stem(clip.name)}_graded_HDR.mp4`, 'HDR video', { 'video/mp4': ['.mp4'] });
          r = s.ok ? { ok: true, name: s.name || `${stem(clip.name)}_graded_HDR.mp4`, bytes: h.blob.size, seconds: 0, sound: g.sound, hdr: true } : (s.cancelled ? { ok: false, cancelled: true } : { ok: false, error: 'The HDR file could not be saved.' });
        }
      }
    } else {
    r = await save.saveVideo({
      file: clip.file, engine: store.engine, lookFor: (f) => store.lookFor(f), name: `${stem(clip.name)}_graded.mp4`, signal: saveAbort.signal, prepare,
      onProgress: ({ frame, total }) => { const p = total ? frame / total : 0; paintSaving(true, p, `Frame ${frame} of ${total}`); store.emit('busy', { what: 'export', on: true, progress: p }); },
    });
    }
  } catch (e) { console.error(e); r = { ok: false, error: plainError(e, 'The video could not be saved.') }; }
  saveAbort = null;
  store.setBusy('export', false);
  paintSaving(false);
  call('exportEnd');
  call('setLook', store.shown());
  viewer.request();
  timeline.seek(store.frame);
  if (r && r.ok && r.hdr) toast(`Saved ${r.name}, in HDR.`);
  else if (r && r.ok) toast(`Saved ${r.name}${r.bytes ? ', ' + sizeText(r.bytes) : ''}${r.seconds ? (r.seconds < 1 ? ', in under a second' : ', in ' + Math.round(r.seconds) + ' s') : ''}.${r.sound === 0 || r.sound === false ? ' The clip had no sound.' : ''}`);
  else if (r && r.cancelled) toast('Stopped. Nothing was saved.');
  else toast((r && r.error) || 'The video could not be saved.', 'bad');
  return r || { ok: false };
}
/** "This look has a part whose mask is not loaded." -> true to save without it */
function askMaskGuard(names) {
  const dlg = $('maskDlg');
  if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve(window.confirm('This look has a part whose mask is not loaded. Save without it, or start WanGP first.'));
  $('maskDlgParts').textContent = names && names.length ? 'Not loaded: ' + names.join(', ') + '.' : '';
  return new Promise((ok) => {
    const done = () => { dlg.removeEventListener('close', done); ok(dlg.returnValue === 'save'); };
    dlg.returnValue = ''; dlg.addEventListener('close', done); dlg.showModal();
  });
}
store.askMaskGuard = askMaskGuard;
function paintSaving(on, p = 0, text = '') {
  lockLook(on);
  $('saveProg').hidden = !on;
  $('saveVideoBtn').disabled = on;
  $('saveVideoBtn').textContent = on ? 'Saving' : 'Save video';
  $('savePicBtn').disabled = on; $('resetBtn').disabled = on; $('openBtn').disabled = on;
  if (on) { $('saveBar').style.width = Math.round(p * 100) + '%'; $('saveText').textContent = text; }
}
/** While a video is being saved, nothing may change the look: the panels, the shots switch and the parts drawn on the picture. */
function lockLook(on) {
  const side = $('side');
  side.classList.toggle('is-locked', !!on);
  $('lockLine').hidden = !on;
  document.querySelectorAll('.tabbody').forEach((el) => { el.inert = !!on; });
  for (const id of ['overlay', 'lookMenuBtn', 'newLookBtn']) { const el = $(id); if (el) el.inert = !!on; }
  $('undoBtn').disabled = on || !store.canUndo; $('redoBtn').disabled = on || !store.canRedo;
  if (on && viewer && viewer.picking) viewer.cancelPick();
}
$('saveCancel').addEventListener('click', () => { if (saveAbort) { saveAbort.abort(); $('saveText').textContent = 'Stopping'; } });

// ---------- panels
function mountTabs() {
  const tabs = $('tabs');
  const onPart = () => !!(store.layer && store.look().things.some((t) => t.id === store.layer));
  const select = (id, focus) => {
    const part = onPart();
    if (part && !PART_TABS.includes(id)) id = 'colour';
    if (id === 'things') id = 'colour';
    if (!part && id === 'sel') id = 'colour';
    tabs.querySelectorAll('[role=tab]').forEach((b) => { const on = b.dataset.tab === id; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; b.hidden = part ? !PART_TABS.includes(b.dataset.tab) : b.dataset.tab === 'sel'; if (on && focus) b.focus(); });
    document.querySelectorAll('.tabbody').forEach((p) => { p.hidden = part ? p.id !== 'panel-part' : p.id !== 'panel-' + id; });
    store.tab = id;
    if (!part) try { localStorage.setItem('crisalida-grade-tab', id); } catch (_) { /* */ }
    store.emit('tab', { tab: id });
  };
  tabs.addEventListener('click', (e) => { const b = e.target.closest('[role=tab]'); if (b) select(b.dataset.tab); });
  tabs.addEventListener('keydown', (e) => {
    const ids = onPart() ? PART_TABS : TABS, i = Math.max(0, ids.indexOf(store.tab));
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); select(ids[(i + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length], true); }
  });
  let first = 'film';
  try { const t = localStorage.getItem('crisalida-grade-tab'); if (TABS.includes(t)) first = t; } catch (_) { /* */ }
  select(first);
  store.selectTab = (id) => select(id);
  // the chosen layer: null = the whole shot. The right side shows its settings; Selection shows what it takes.
  store.layer = null;
  let shotTab = first;   // the whole shot's tab, back when the whole shot is chosen again
  let partTab = 'sel';   // the tab last used on a layer
  store.on('tab', (d) => { if (onPart() && d && PART_TABS.includes(d.tab)) partTab = d.tab; });
  store.chooseLayer = (id, fresh) => {
    const T = store.look().things, ok = id && T.some((t) => t.id === id), was = store.layer;
    if (!was && ok) shotTab = store.tab;
    store.layer = ok ? id : null;
    document.body.classList.toggle('on-part', !!ok);
    $('layerHead').hidden = !ok;
    select(ok ? (fresh ? 'sel' : was ? store.tab : partTab) : (was ? shotTab : store.tab));
    paintShow();
    store.emit('layer', { id: store.layer });
  };
  // a part that went away (undo, delete, another shot): back to the whole shot
  store.on('look', () => { if (store.layer && !onPart()) store.chooseLayer(null); else if (store.view.show === 'selection') paintShow(); });
  store.on('shot', () => { if (store.layer && !onPart()) store.chooseLayer(null); });
}

// ---------- View: the picture, its distances, or the chosen layer's selection
let depthState = '';
function paintShow() {
  const v = store.view, T = store.look().things, i = store.layer ? T.findIndex((t) => t.id === store.layer) : -1;
  const show = v.show === 'selection' && i < 0 ? 'picture' : (v.show || 'picture');
  const matte = show === 'selection' ? i : -1;
  if (show !== v.show || matte !== v.matte) store.setView({ show, matte });
  $('showSeg').querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.show === show));
    if (b.dataset.show === 'selection') { b.disabled = i < 0; b.title = i < 0 ? 'Choose a layer on the left first. The whole shot takes everything.' : 'What the chosen layer takes, the rest dimmed (S)'; }
  });
  $('viewSeg').classList.toggle('dim', show !== 'picture');
  paintViewNote();
}
async function paintViewNote() {
  const note = $('viewNote'), key = $('depthKey'), depth = store.view.show === 'depth' && !!store.clip;
  key.hidden = true;
  if (!depth) { note.hidden = true; return; }
  let text = '';
  try {
    const J = await import('./panels/maskjobs.js'), job = J.jobOf('depth');
    if (job) text = job.text;
    else if (!J.shotHasDepth(store)) { const st = await J.status(false); text = !st.depth ? J.NO_HUB : st.depthFirst ? `This shot has no distances yet. Press Depth again to start. The first time, this downloads ${st.depthFirst}.` : 'This shot has no distances yet. They are worked out when a clip opens; press Depth again to start.'; }
  } catch (e) { text = ''; }
  if (store.view.show !== 'depth') return;
  depthState = text;
  note.textContent = text; note.hidden = !text; key.hidden = !!text;
}
function setShow(show) {
  if (show === 'depth' && store.view.show === 'depth' && depthState && !/Working out/.test(depthState)) {
    import('./panels/maskjobs.js').then((J) => J.depth(store, { all: true })).catch(() => {});   // pressed again: work them out now
  }
  store.setView({ show });
  paintShow();
}
store.setShow = (show) => setShow(show);
let activeJobKey = null, activeJobText = '';
function paintJobChip() {
  const chip = $('jobChip'), txt = $('jobText');
  if (!chip || !activeJobKey) { if (chip) chip.hidden = true; return; }
  chip.hidden = false;
  txt.textContent = activeJobText || (activeJobKey === 'depth' ? 'Working out distances in the background — fog, blur and By-distance parts use these. This can take a minute or two.'
    : 'Following the part through the shot in the background.');
}
store.on('maskjob', (d) => {
  if (!d) return;
  if (d.key === 'depth') paintViewNote();
  if (d.job) { activeJobKey = d.key; activeJobText = d.job.text ? d.job.text + ' — working in the background.' : ''; }
  else if (activeJobKey === d.key) { activeJobKey = null; activeJobText = ''; }
  paintJobChip();
});
$('jobStop')?.addEventListener('click', async () => {
  if (!activeJobKey) return;
  const J = await import('./panels/maskjobs.js'); J.stop(activeJobKey);
});
$('historyBtn')?.addEventListener('click', () => {
  const list = $('historyList'), h = store.historyLabels ? store.historyLabels() : { undo: [], redo: [] };
  const esc2 = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let html = '';
  if (h.undo.length) html += `<li><button class="tb" type="button" data-jump="0">Before any changes — the picture as you opened it</button></li>`;
  h.undo.forEach((label, i) => { html += `<li><button class="tb" type="button" data-jump="${i + 1}" ${i === h.undo.length - 1 ? 'aria-current="true"' : ''}>${i === h.undo.length - 1 ? '● ' : ''}${esc2(label)}</button></li>`; });
  if (h.redo.length) {
    html += '<li class="dlg-note" style="margin-top:10px">Done again:</li>';
    h.redo.forEach((label, j) => { html += `<li><button class="tb" type="button" data-redo="${j + 1}" style="opacity:.55">${esc2(label)}</button></li>`; });
  }
  list.innerHTML = html || '<li class="dlg-note">Nothing yet. Everything you change will appear here.</li>';
  list.querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => { store.jumpHistory(Number(b.dataset.jump)); $('historyDlg').close(); }));
  list.querySelectorAll('[data-redo]').forEach((b) => b.addEventListener('click', () => { store.jumpHistory(h.undo.length + Number(b.dataset.redo)); $('historyDlg').close(); }));
  $('historyDlg').showModal();
});
$('statusPill')?.addEventListener('click', () => location.reload());
store.on('project', () => { if (store.view.show === 'depth') paintViewNote(); });
async function mountPanel(el, file, what) {
  try {
    const mod = await import('./panels/' + file);
    if (typeof mod.mount !== 'function') throw new Error('no mount()');
    await mod.mount(el, store);
  } catch (e) {
    console.error(`[grade] panel ${file}`, e);
    el.innerHTML = `<p class="quiet">${esc(what)} did not load, so this part is missing for now. The rest of the page works.</p>`;
  }
}
function mountPanels() {
  const words = { looks: 'The presets', film: 'The film controls', colour: 'The colour controls', fx: 'The effects', match: 'The AI', part: 'The settings of a layer' };
  return Promise.all([...PANELS.map(([id, file]) => mountPanel($('panel-' + id), file, words[id])), mountPanel($('layersCol'), 'things.js', 'The layers')]);
}
let scopesMounted = false;
/** The scopes sit beside the picture and take the room the picture does not need at its full height (200 to 440 px). */
function sizeScopes() {
  const host = $('scopesHost');
  if (host.hidden || !host.classList.contains('sc-side')) return;
  const row = host.parentElement.getBoundingClientRect(), info = store.clip && store.clip.info;
  const aspect = info && info.width > 0 && info.height > 0 ? info.width / info.height : 16 / 9;
  const spare = row.width - 18 - row.height * aspect;
  const w = Math.round(Math.max(200, Math.min(440, spare, row.width * 0.45)));
  host.style.setProperty('--scopes-w', w + 'px');
}
new ResizeObserver(() => sizeScopes()).observe(document.querySelector('.picrow'));
store.on('source', () => sizeScopes());
store.on('scopes', () => { sizeScopes(); if (viewer && viewer.request) viewer.request(); });
$('scopesHead').addEventListener('click', () => {
  const head = $('scopesHead'), host = $('scopesHost'), open = head.getAttribute('aria-expanded') !== 'true';
  head.setAttribute('aria-expanded', String(open));
  host.hidden = !open;
  host.parentElement.classList.toggle('scopes-below', open && host.classList.contains('sc-below'));
  sizeScopes();
  store.scopesOpen = open;
  if (open && !scopesMounted) { scopesMounted = true; mountPanel(host, 'scopes.js', 'The scopes'); }
  store.emit('scopes', { open });
});

// ---------- narration of the last change (explain.js)
let dragFrom = null;
store.on('look', async (d) => {
  if (!d || !d.path) return;
  if (d.live) { if (!dragFrom || dragFrom.path !== d.path) dragFrom = { path: d.path, from: d.from }; return; }
  const from = dragFrom && dragFrom.path === d.path ? dragFrom.from : d.from;
  dragFrom = null;
  const ex = await optional('explain', './explain.js');
  if (!ex || typeof ex.narrate !== 'function') return;
  if (!store.labelFor && ex.CONTROLS) store.labelFor = labelFrom(ex);
  try {
    const path = d.path.replace(/^things\.\d+\./, 'things.');
    const text = ex.narrate(path, from, d.to, store.look());
    if (text) store.say(text);
  } catch (e) { console.warn('[grade] narrate', e); }
});

/** The plain name of a control (explain.js), for undo and redo; a part's controls say which part ("Skin, colour"). */
function labelFrom(ex) {
  return (p) => {
    const path = String(p || ''), m = /^things\.(\d+)\.(.+)$/.exec(path);
    const c = ex.CONTROLS[m ? 'things.' + m[2] : path];
    if (!c || !c.label) return '';
    if (!m) return c.label;
    const T = store.look().things[Number(m[1])], name = T && T.name ? String(T.name) : '';
    return name ? name + ', ' + c.label.charAt(0).toLowerCase() + c.label.slice(1) : c.label;
  };
}

// ---------- the empty state's lists
async function paintClips() {
  const box = $('hubClips'), list = $('clipList');
  if (!store.hub.ok) { box.hidden = true; return; }
  box.hidden = false;
  list.innerHTML = '<li class="none">Reading the list</li>';
  const r = await hub.listClips(40);
  if (!r.ok) { list.innerHTML = `<li class="none">${esc(r.error || 'The list could not be read.')}</li>`; return; }
  const clips = r.clips.filter((c) => VIDEO_EXT.test(c.name));
  if (!clips.length) { list.innerHTML = '<li class="none">No clips yet. Renders from WanGP show here.</li>'; return; }
  list.innerHTML = clips.map((c) => `<li><button type="button" data-path="${esc(c.path)}">
      <img class="rt" loading="lazy" alt="" src="${esc(hub.clipFrameUrl(c.path, 12, 160))}">
      <span><span class="rn">${esc(c.name)}</span><span class="rd">${esc(c.where || '')}${c.size ? ' · ' + sizeText(c.size) : ''}</span></span></button></li>`).join('');
}
$('clipList').addEventListener('click', (e) => { const b = e.target.closest('button[data-path]'); if (b) openClip(b.dataset.path, { fresh: false }); });
$('refreshClips').addEventListener('click', paintClips);
document.querySelectorAll('.sample').forEach((b) => b.addEventListener('click', () => openClip('sample:' + b.dataset.sample)));
$('emptyChoose').addEventListener('click', () => $('clipFile').click());

// ---------- buttons of the left side
$('openBtn').addEventListener('click', showOpen);
$('saveBtn').addEventListener('click', (e) => saveProject(e.shiftKey));
$('undoBtn').addEventListener('click', () => store.undo());
$('redoBtn').addEventListener('click', () => store.redo());
$('saveVideoBtn').addEventListener('click', () => saveVideo());
$('savePicBtn').addEventListener('click', savePicture);
$('resetBtn').addEventListener('click', () => {
  if (!store.clip) return;
  store.replace(neutral(), { label: 'Reset', base: neutral() });   // the look and your changes, in one undo step
  store.say('This look is back to the untouched picture. Ctrl+Z brings it back.');
});
$('viewSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (!b) return; if (store.view.show !== 'picture') setShow('picture'); viewer.setMode(b.dataset.mode); });
$('showSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-show]'); if (b && !b.disabled) setShow(b.dataset.show); });
$('zoomSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-zoom]'); if (b) viewer.zoom(b.dataset.zoom === 'fit' ? 'fit' : Number(b.dataset.zoom)); });
function paintViewButtons() {
  const v = store.view;
  $('viewSeg').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === v.mode)));
  $('zoomSeg').querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.zoom === 'fit' ? v.zoom === 'fit' : Number(b.dataset.zoom) === v.zoom)));
}
function paintBottom() {
  const clip = store.clip;
  $('bottom').hidden = !clip;
  $('scopesFold').hidden = !clip;
  $('saveVideoBtn').hidden = !clip || clip.kind !== 'video';
  document.querySelector('.savebox').hidden = !clip || clip.kind !== 'video';
  $('savePicBtn').className = clip && clip.kind === 'image' ? 'cr-btn go' : 'tb';
}

// ---------- drop anywhere
// A file dropped anywhere opens: a clip or a picture, a project, or a .cube colour table (it becomes the look's table).
// The panels' own drop areas take their files first (they stop the event), so this only sees the rest.
const hasFiles = (e) => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; if (!(e.target.closest && e.target.closest('.side'))) document.body.classList.add('dragging'); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();   // never let the browser open the file in place of the page
  document.body.classList.toggle('dragging', !(e.target.closest && e.target.closest('.side')));
});
window.addEventListener('drop', (e) => {
  dragDepth = 0; document.body.classList.remove('dragging');
  if (!hasFiles(e) && !(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length)) return;
  e.preventDefault();
  const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
  if (!files.length) return;
  if (files.length > 1) store.say(`Only one file opens at a time: ${files[0].name}.`);
  openClip(files[0]);
});

// ---------- keyboard
// Space plays and pauses wherever the focus is (owner, 9 Dec: "the spacebar always previews the video"), except while typing
// words, in a dialog, or while a video is being saved. Caught first (capture), so no panel, list or slider can swallow it; the
// keyup is caught too, so a button with the focus is not also pressed.
let spaceTook = false;
window.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (!store.clip || store.busy.export || document.querySelector('dialog[open]')) return;
  if (t && (t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|file|color)$/i.test(t.type)))) return;
  if (t && t.closest && t.closest('button')) return;   // Space presses a focused button; it must not also play/pause
  if (t && t.closest && t.closest('[data-modal]')) return;
  e.preventDefault(); e.stopPropagation(); spaceTook = true;
  if (!e.repeat) { if (t && t.tagName === 'SELECT') t.blur(); timeline.toggle(); }
}, true);
window.addEventListener('keyup', (e) => { if (e.key === ' ' && spaceTook) { e.preventDefault(); e.stopPropagation(); spaceTook = false; } }, true);
function typing(t) { return t && (t.isContentEditable || /^(TEXTAREA|SELECT)$/.test(t.tagName) || (t.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|file|color)$/i.test(t.type))); }
document.addEventListener('keydown', (e) => {
  const t = e.target, ctrl = e.ctrlKey || e.metaKey, k = e.key;
  if (document.querySelector('dialog[open]') || store.busy.export) return;
  if (ctrl && (k === 's' || k === 'S')) { e.preventDefault(); saveProject(e.shiftKey); return; }
  if (ctrl && (k === 'o' || k === 'O')) { e.preventDefault(); showOpen(); return; }
  if (ctrl && k === 'Enter') { e.preventDefault(); saveVideo(); return; }
  // Space plays the clip also when a list (a select) has the focus: the lists of the Film step must not swallow it
  if (k === ' ' && !ctrl && !e.altKey && t && t.tagName === 'SELECT' && store.clip && !(t.closest && t.closest('[data-modal]'))) { e.preventDefault(); t.blur(); timeline.toggle(); return; }
  if (typing(t)) return;
  const inModal = !!(t && t.closest && t.closest('[data-modal]'));
  if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); return; }
  if (ctrl && (k === 'y' || k === 'Y')) { e.preventDefault(); store.redo(); return; }
  if (ctrl || e.altKey || inModal) return;   // a layer over the picture that acts like a dialog keeps its own keys
  const onSlider = t && (t.type === 'range' || t.getAttribute && t.getAttribute('role') === 'slider');
  if (k === ' ') { if (!store.clip) return; if (t && t.closest && t.closest('button')) return; e.preventDefault(); timeline.toggle(); return; }
  if ((k === 'ArrowLeft' || k === 'ArrowRight') && !onSlider && !(t && t.closest && t.closest('[role=tablist]'))) {
    if (!store.clip || store.clip.kind !== 'video') return;
    e.preventDefault(); timeline.step((k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1)); return;
  }
  if (k === 'Home' && !onSlider && store.clip) { e.preventDefault(); timeline.seek(0); return; }
  if (k === 'End' && !onSlider && store.clip) { e.preventDefault(); timeline.seek(store.project.clip.frames - 1); return; }
  if (!store.clip) return;
  if (k === 'b' || k === 'B') { e.preventDefault(); if (store.view.show !== 'picture') setShow('picture'); viewer.flip(); return; }
  if (k === 'd' || k === 'D') { e.preventDefault(); setShow(store.view.show === 'depth' ? 'picture' : 'depth'); return; }
  if ((k === 's' || k === 'S') && store.layer) { e.preventDefault(); setShow(store.view.show === 'selection' ? 'picture' : 'selection'); return; }
  if (k === 'f' || k === 'F') { e.preventDefault(); viewer.zoom('fit'); return; }
  if (k === '1') { e.preventDefault(); viewer.zoom(1); return; }
  if (k === '2') { e.preventDefault(); viewer.zoom(2); return; }
  if (k === 'Escape' && viewer.picking) { viewer.cancelPick(); store.say('Picking stopped.'); }
});

// ---------- events -> page
store.on('look', (d) => {
  if (!(d && d.live)) syncPartLooks();
  call('setLook', store.shown());
  viewer.request();
  if (d && !d.live && d.label !== 'project' && !d.shot) { setDirty(true); autosave(); }
});
// a look shown for a moment (the wall): on the picture only; never "not saved", never autosaved
store.on('preview', () => { call('setLook', store.shown()); viewer.request(); });
store.on('frame', () => { if (!store.playing) autosave(); });
// stopped playing: the AI layers stop too, on the exact frame
store.on('play', (d) => { if (!(d && d.playing) && store.ai.list().length) store.ai.prepare(store.frame | 0, {}).then(() => store.requestRender()); });
store.on('project', (d) => { store.ai.sync(); syncMattes(); syncShots(); if (d && (d.mattes || d.looks)) { syncPartLooks(); viewer.request(); } if (!(d && (d.shots || d.replaced))) setDirty(true); autosave(); });
store.on('view', paintViewButtons);
store.on('say', showSay);
store.on('toast', (d) => toast(d.text, d.kind));
store.on('undo', () => { const busy = !!store.busy.export; $('undoBtn').disabled = busy || !store.canUndo; $('redoBtn').disabled = busy || !store.canRedo; });
store.on('source', () => { paintBottom(); paintViewButtons(); if (store.chooseLayer) store.chooseLayer(null); setShow('picture'); });
window.addEventListener('beforeunload', (e) => { if (store.busy.export || activeJobKey) { e.preventDefault(); e.returnValue = ''; } });

// ---------- boot
async function boot() {
  viewer = createViewer(store, { stage: $('stage'), canvas: $('picture'), overlay: $('overlay'), wipe: $('wipe'), tagBefore: $('tagBefore'), tagAfter: $('tagAfter'), zoomLabel: $('zoomLabel'), onDraw: draw });
  timeline = createTimeline(store, {
    transport: $('transport'), playBtn: $('playBtn'), backBtn: $('backBtn'), nextBtn: $('nextBtn'), tc: $('timecode'), range: $('frameRange'), ticks: $('cutTicks'),
    frameLabel: $('frameLabel'), strip: $('strip'), shots: $('shots'), shotCount: $('shotCount'), stripNote: $('stripNote'), chips: $('lookChips'), acts: $('lookActs'), newLookBtn: $('newLookBtn'),
  });
  store.viewer = viewer; store.timeline = timeline; store.stage = $('stage');
  mountTabs();
  // the strip above the tabs: the look as picked, and your changes (strip.js; the page works without it)
  import('./strip.js').then((m) => m.mountStrip(store)).catch((e) => console.warn('[grade] strip.js', e));

  const state = await hub.hubState();
  store.brand = state.brand; store.tool = state.tool; store.hub = state;
  $('wordmark').textContent = state.tool.name || '';
  $('role').textContent = state.tool.role || 'Grade';
  $('emptyTitle').textContent = state.tool.name || '';
  $('emptyRole').textContent = [state.brand && state.brand.company, state.tool.role].filter(Boolean).join(' · ');
  if (state.tool.line) $('emptyLine').textContent = state.tool.line;
  paintTitle();
  paintClips();
  const pill = $('statusPill');
  if (pill) {
    if (!state.ok) { pill.textContent = 'Studio not here'; pill.title = 'This page cannot reach the studio on this computer, so AI, masks and HDR saving are off — colour work still works and projects save as files you download. Start WanGP with the Crisálida Studio plugin on, then click to reload. From the website, allow local network access first.'; }
    else if (!state.wangp) { pill.textContent = 'WanGP off'; pill.title = 'The studio pages are here but WanGP is not running, so renders and AI are off. Start WanGP, switch on the Crisálida Studio plugin, then click to reload.'; }
    else { pill.textContent = 'Studio ✓'; pill.title = 'Connected to the studio on this computer. Click to reload.'; }
  }
  if (!state.ok) store.say('The studio is not here: projects are saved as files on this computer.');

  const pl = await optional('pairlut', './pairlut.js');
  if (pl && typeof pl.tableToBase64 === 'function' && typeof pl.tableFromBase64 === 'function') useTableCodec(pl.tableToBase64, pl.tableFromBase64);

  const ex = await optional('explain', './explain.js');
  if (ex && ex.CONTROLS) store.labelFor = labelFrom(ex);

  store.engine = await startEngine();
  if (store.engine) { viewer.pushAll(); viewer.resize(); }
  await mountPanels();
  try { mountMyLooks($('myLooks'), store); } catch (e) { console.warn('[grade] my looks', e); }
  if (store.engine) await restoreLast().catch((e) => console.warn('[grade] last session', e));
  paintBottom();
  window.__grade = store;   // for the console and for headless checks
}
boot().catch((e) => { console.error(e); notice('Something went wrong while the page was starting. Reload to try again.'); });

export { store, openClip, saveVideo, encodeTable };
