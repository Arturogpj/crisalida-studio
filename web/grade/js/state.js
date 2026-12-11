// state.js: the one store every part of the page talks to. It holds the clip, the project (look.js), the current
// frame and shot, undo / redo, and sends events. It knows nothing about the DOM except what app.js plugs into it.
//
// Events (store.on(name, fn) -> off):
//   "look"    the look being edited changed (detail: {path?, from?, to?, label?, live?})
//   "source"  a new clip or picture is open (or none)
//   "frame"   the current frame index changed
//   "shot"    the current shot changed
//   "project" the project was replaced, or its shots / per-shot setting changed
//   "play"    playing started or stopped
//   "busy"    something long started or ended (detail: {what, on, progress?, text?})
//   "say"     the quiet "what just changed" line (detail: text)
//   "toast"   a short notice (detail: {text, kind})
//   "view"    the picture moved or zoomed (for overlays drawn on the picture)
//   "undo"    the undo / redo availability changed
//   "preview" a look is shown on the picture for a moment, or the real one is back (detail: {on, look?, ended?})
//
// Extras beyond the SPEC (for the panels and the wall):
//   store.stage            the #stage element (the box the picture sits in). Layers appended to it with the attribute
//                          data-modal act like a dialog: the picture's wipe, pan and wheel zoom and the page's single-key
//                          shortcuts ignore events that start inside them.
//   store.preview(look)    shows that look on the picture instead of the real one, through the same path the real look
//                          takes (also while the clip plays, the frame changes, or with a look for each shot). It is never
//                          an undo step, never marks the project as not saved, never autosaves and never fires "look":
//                          it fires "preview". store.preview(null) puts the real look back. Opening a clip, any change to
//                          the look, undo and redo end a preview. Save video, Save picture, captureStill and thumbnails
//                          always use the real look.
//   store.previewing       the look being previewed, or null.
//   store.shown()          the look on screen: the preview when there is one, else store.look().
//   store.lookFor(frame), setFrame, setPerShot, lookOnEveryShot, setShots, setProject, projectFile, setBusy,
//   clearHistory, labelFor, render(), tab / selectTab, viewer, timeline, canvas, overlay, pick, toPicture,
//   fromPicture, setView, view, requestRender. Extra events: "toast", "view", "undo", "tab", "scopes", "preview".
//
// LAYERS (round 3). Every look has a BASE next to it: the look exactly as it was picked (project.base, and shot.base for a
// shot with its own look). "Your changes" are what differs between the two (layers.js). Missing base = the look itself.
//   store.base()              the base of the look being edited
//   store.changes()           the list of changes (layers.changes)
//   store.pickLook(look, {label})  a look from the library: replaces only the base, the changes ride along. One undo step.
//                             -> { kept: how many changes were carried }
//   store.whatIf(look)        the look pickLook would give, without doing it (for previews)
//   store.clearChanges()      back to the base. One undo step.
//   store.undoChange(key)     one change set back to the base. One undo step.
//   store.replace(look, {label, base})  as before (the base stays); with base: a look, both layers are replaced.
//   store.openLookWall()      set by panels/looks.js: opens the big wall of looks.
// Undo and redo bring back both layers. projectFile() writes project.base and shot.base (an addition to the format).
//
// LOOKS AS THINGS YOU WORK ON (round 4, the owner's model). A project holds a list of looks (project.looks: each
// {id, name, auto, look, base}) and every shot says which one sits on it (shot.use: an id, or null for none). The look
// being edited is always the one on the shot on screen; every change goes inside it and stays inside it. Picking a film
// never wipes a look that has changes: it makes a new one and the old one stays in the list.
//   store.looks()             the list
//   store.current()           the look item on the shot on screen, or null
//   store.newLook()           a new empty look on the shot on screen
//   store.useLook(id)         puts a look of the list on the run of shots the shot on screen belongs to
//   store.copyLook(id), removeLook(id), renameLook(id, name)
//   store.assign(use[])       which look sits on each shot (the bars over the shots are dragged with this)
//   store.pickLook(look, {title})  a film: swapped in place when the look on screen has no changes, else a new look
// project.look, shot.look and perShot are no longer used (an older file is read once and turned into looks).
import { normalize, clone, neutral, diff, newProject, normalizeProject, shotAt, getPath, setPath, PARAMS } from './look.js';
import { changes as layerChanges, revert } from './layers.js';

const handlers = new Map();
const UNDO_MAX = 200;
let undoStack = [], redoStack = [], pending = null;   // pending = the state before a live drag began

function emit(name, detail) {
  const set = handlers.get(name);
  if (!set) return;
  for (const fn of [...set]) { try { fn(detail); } catch (e) { console.error('[grade] handler for "' + name + '" failed', e); } }
}

const NONE = normalize(neutral());   // what a shot with no look shows
const items = () => (store.project.looks || (store.project.looks = []));
const itemOf = (id) => (id ? items().find((x) => x.id === id) || null : null);
const currentItem = () => { const s = store.project.shots[store.shot]; return s ? itemOf(s.use) : null; };
const newId = () => 'lk-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
function cleanItem(x) {
  const L = normalize(x && x.look);
  return { id: String((x && x.id) || newId()).slice(0, 40), name: String((x && x.name) || 'Look').slice(0, 80), auto: !!(x && x.auto), look: L, base: x && x.base && typeof x.base === 'object' ? normalize(x.base) : clone(L) };
}
function uniqueName(name, except) {
  const taken = new Set(items().filter((x) => x !== except).map((x) => x.name));
  const n = String(name || 'Look').slice(0, 72);
  if (!taken.has(n)) return n;
  let k = 2; while (taken.has(n + ' ' + k)) k++;
  return n + ' ' + k;
}
function autoName() { const taken = new Set(items().map((x) => x.name)); let k = 1; while (taken.has('Look ' + k)) k++; return 'Look ' + k; }
function makeItem({ name, look, base, auto = false } = {}) {
  const L = look ? normalize(look) : normalize(neutral());
  const it = { id: newId(), name: name ? uniqueName(name) : autoName(), auto: !!auto || !name, look: L, base: base ? normalize(base) : clone(L) };
  items().push(it);
  return it;
}
/** The run of neighbouring shots that share what sits on shot i (the same look, or none). */
function runOf(i) {
  const S = store.project.shots, id = (S[i] && S[i].use) || null;
  let a = i, b = i;
  while (a > 0 && ((S[a - 1].use || null) === id)) a--;
  while (b < S.length - 1 && ((S[b + 1].use || null) === id)) b++;
  return { a, b, id };
}
const hasChanges = (it) => { try { return layerChanges(it.base, it.look).length > 0; } catch (_) { return true; } };

function snapshot() {
  const P = store.project;
  return JSON.stringify({ looks: items(), use: P.shots.map((s) => [s.start, s.use || null]) });
}
function restore(text) {
  const s = JSON.parse(text), P = store.project;
  P.looks = (s.looks || []).map(cleanItem);
  const use = Array.isArray(s.use) ? s.use : [];
  P.shots.forEach((shot) => {
    let id = null;
    for (const u of use) { if (u[0] <= shot.start) id = u[1]; else break; }   // the shots may have been found since
    shot.use = id && itemOf(id) ? id : null;
  });
  emit('project', { looks: true });
}
function pushUndo(before, label) {
  undoStack.push({ state: before, label: label || '' });
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  redoStack = [];
  emit('undo');
}

/** The look that edits go into: the one on the shot on screen. With none there, a new one is made for the empty stretch. */
function editable() {
  let it = currentItem();
  if (!it) {
    it = makeItem({});
    const r = runOf(store.shot), S = store.project.shots;
    for (let i = r.a; i <= r.b; i++) S[i].use = it.id;
    emit('project', { looks: true });
  }
  return { item: it, get: () => it.look, put: (L) => { it.look = L; }, base: () => it.base, putBase: (L) => { it.base = L; } };
}

const PARAM = new Map(PARAMS.map((p) => [p[0], p]));
function coerce(path, value) {
  const p = PARAM.get(path);
  if (!p) return value;
  if (p[1] === 'bool') return !!value;
  if (p[1] === 'choice') return p[3].includes(value) ? value : p[2];
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(p[2], Math.max(p[1], n)) : p[4];
}

export const store = {
  engine: null,
  brand: null,
  tool: { name: '', role: 'Grade', ext: '.grade', opens: ['.grade'] },
  hub: { ok: false },
  clip: null,               // {file, name, path, kind: "video"|"image", info: {frames, fps, width, height, seconds, audio}, el}
  project: newProject({ frames: 1 }),
  luts: {},                 // id -> {name, size, data: Float32Array}  (decoded; the project keeps the base64 copy)
  frame: 0,
  shot: 0,
  playing: false,
  perShot: false,
  busy: {},                 // what -> true while it runs
  canUndo: false,
  canRedo: false,
  // set by app.js / viewer.js (extras beyond the SPEC, for the panels)
  stage: null,              // the #stage element (set by app.js)
  canvas: null,             // the engine's canvas
  overlay: null,            // a layer exactly over the canvas; children may take pointer events (ovals, pickers)

  /** The look being edited: the current shot's own when "a look for each shot", else the clip's. Do not mutate it. */
  look() { const it = currentItem(); return it ? it.look : NONE; },
  /** The look on screen: the preview when there is one, else the real look. */
  shown() { return this.previewing || this.look(); },
  previewing: null,
  /** Show a look on the picture for a moment (never an undo step, never "not saved"); null puts the real look back. */
  preview(look) {
    const next = look && typeof look === 'object' ? normalize(look) : null;
    if (!next && !this.previewing) return;
    this.previewing = next;
    emit('preview', next ? { on: true, look: next } : { on: false });
  },
  /** Ends a preview because something real happened (a change, undo, redo, a new clip). */
  _endPreview() {
    if (!this.previewing) return;
    this.previewing = null;
    emit('preview', { on: false, ended: true });
  },
  /** The look a given frame gets (used by Save video). */
  lookFor(frame) {
    const P = this.project, s = P.shots[shotAt(P, frame)], it = s ? itemOf(s.use) : null;
    return it ? it.look : NONE;
  },

  /** One number / switch / choice. live:true while dragging (no undo step yet); live:false (or nothing) on release. */
  set(path, value, { live = false, label } = {}) {
    if (this.busy.export) return false;   // the look is locked while a video is being saved
    this._endPreview();
    if (!currentItem() && getPath(NONE, path) === coerce(path, value)) return;   // nothing to change, and no look yet
    if (!pending) pending = snapshot();
    const E = editable(), L = E.get(), from = getPath(L, path), to = coerce(path, value);
    if (from === to && !live) {
      // the release after a drag: the value is already there; this is the moment the undo step, "not saved" and the
      // plain words about the change happen, so tell everyone once (from === to: listeners keep the drag's start)
      const wasDrag = !!pending && pending !== snapshot();
      this._commit(label || path);
      if (wasDrag) emit('look', { path, from, to, live: false, label, released: true });
      return;
    }
    if (from !== to) {
      const copy = JSON.parse(JSON.stringify(L));
      setPath(copy, path, to);
      E.put(normalize(copy));
    }
    if (!live) this._commit(label || path);
    emit('look', { path, from, to: getPath(E.get(), path), live, label });
  },
  _commit(label) {
    if (!pending) return;
    if (pending !== snapshot()) pushUndo(pending, label);
    pending = null;
    this._undoFlags();
  },
  /** fn(lookCopy) changes a copy (wheels, bands, curves, things); one undo step. live:true works as for set(). */
  update(fn, { label = '', live = false } = {}) {
    if (this.busy.export) return false;   // the look is locked while a video is being saved
    this._endPreview();
    if (!pending) pending = snapshot();
    const E = editable(), copy = JSON.parse(JSON.stringify(E.get()));
    const out = fn(copy);
    E.put(normalize(out && typeof out === 'object' ? out : copy));
    if (!live) this._commit(label);
    emit('look', { label, live });
  },
  /** A whole new look (from Match, Reset); one undo step. The base stays, unless base (a look) is given. */
  replace(look, { label = '', base = null } = {}) {
    if (this.busy.export) return false;   // the look is locked while a video is being saved
    this._endPreview();
    this._commit('');
    const before = snapshot(), E = editable();
    E.put(normalize(look));
    if (base && typeof base === 'object') E.putBase(normalize(base));
    if (before !== snapshot()) pushUndo(before, label);
    this._undoFlags();
    emit('look', { label, replaced: true });
  },

  // ---- the looks of this project
  looks() { return items(); },
  current() { return currentItem(); },
  /** A new empty look on the shot on screen (the other looks stay as they are). One undo step. */
  newLook({ name = '', look = null, base = null } = {}) {
    if (this.busy.export) return null;
    this._endPreview(); this._commit('');
    const before = snapshot(), S = this.project.shots;
    const it = makeItem({ name, look, base });
    if (S[this.shot]) S[this.shot].use = it.id;
    pushUndo(before, 'New look'); this._undoFlags();
    emit('project', { looks: true }); emit('look', { label: 'New look', replaced: true });
    return it;
  },
  /** Puts a look of the list on the run of shots the shot on screen belongs to. One undo step. */
  useLook(id) {
    if (this.busy.export || !itemOf(id)) return false;
    this._endPreview(); this._commit('');
    const before = snapshot(), S = this.project.shots, r = runOf(this.shot);
    for (let i = r.a; i <= r.b; i++) S[i].use = id;
    if (before === snapshot()) return false;
    pushUndo(before, 'Look: ' + itemOf(id).name); this._undoFlags();
    emit('project', { looks: true }); emit('look', { label: 'look', replaced: true });
    return true;
  },
  /** A copy of a look, put where the shot on screen is, so the first one stays as it is. One undo step. */
  copyLook(id) {
    const src = itemOf(id); if (this.busy.export || !src) return null;
    this._endPreview(); this._commit('');
    const before = snapshot(), S = this.project.shots, r = runOf(this.shot);
    const it = makeItem({ name: src.name + ' copy', look: src.look, base: src.base });
    it.auto = false;
    for (let i = r.a; i <= r.b; i++) S[i].use = it.id;
    pushUndo(before, 'Copy of a look'); this._undoFlags();
    emit('project', { looks: true }); emit('look', { label: 'copy', replaced: true });
    return it;
  },
  /** Takes a look out of the list; the shots it sat on have none. One undo step. */
  removeLook(id) {
    if (this.busy.export || !itemOf(id)) return false;
    this._endPreview(); this._commit('');
    const before = snapshot(), P = this.project;
    P.looks = items().filter((x) => x.id !== id);
    P.shots.forEach((s) => { if (s.use === id) s.use = null; });
    pushUndo(before, 'Look removed'); this._undoFlags();
    emit('project', { looks: true }); emit('look', { label: 'removed', replaced: true });
    return true;
  },
  renameLook(id, name) {
    const it = itemOf(id), n = String(name || '').trim().slice(0, 72);
    if (this.busy.export || !it || !n || n === it.name) return false;
    this._commit('');
    const before = snapshot();
    it.name = uniqueName(n, it); it.auto = false;
    pushUndo(before, 'Look renamed'); this._undoFlags();
    emit('project', { looks: true });
    return true;
  },
  /** Which look sits on each shot: use[i] is an id or null. live:true while a bar is being dragged. */
  assign(use, { live = false, label = 'Looks on the shots' } = {}) {
    if (this.busy.export) return false;
    this._endPreview();
    if (!pending) pending = snapshot();
    const S = this.project.shots, was = (S[this.shot] && S[this.shot].use) || null;
    S.forEach((s, i) => { const id = (use && use[i]) || null; s.use = id && itemOf(id) ? id : null; });
    if (!live) this._commit(label);
    emit('project', { looks: true, live });
    if (((S[this.shot] && S[this.shot].use) || null) !== was) emit('look', { shot: true });
    return true;
  },
  /** For a new clip: the looks come along, and the one on screen goes on the whole new clip. */
  carryLooks() { const c = currentItem(); return { looks: JSON.parse(JSON.stringify(items())), current: c ? c.id : null }; },

  // ---- the look as it was picked, and what was changed since
  /** The base of the look being edited: the look as it was picked. Do not mutate it. */
  base() { const it = currentItem(); return it ? it.base : NONE; },
  /** What differs between the base and the look being edited. */
  changes() { try { return layerChanges(this.base(), this.look()); } catch (e) { console.error(e); return []; } },
  /** What a film gives when picked: the recipe, with the bars the look on screen has (a film never changes the shape). */
  _baseOf(look) { const N = normalize(look); N.frame.bars = normalize(this.look()).frame.bars; return N; },
  /** The look picking `look` would give, without picking it: the film, clean. */
  whatIf(look) { return this._baseOf(look); },
  /** A film from the library. When the look on screen has no changes of yours it is swapped in place; when it has, it
   *  is kept as it is and a new look is made for the film. One undo step. -> { made, kept: the name of the kept look } */
  pickLook(look, { label = '', title = '' } = {}) {
    if (this.busy.export) return false;
    this._endPreview();
    this._commit('');
    const before = snapshot(), cur = currentItem(), N = this._baseOf(look), S = this.project.shots;
    const name = String(title || N.name || '').trim();
    let made = false, kept = '';
    if (cur && !hasChanges(cur)) {
      cur.look = clone(N); cur.base = N;
      if (cur.auto) cur.name = name ? uniqueName(name, cur) : cur.name;
    } else {
      const r = runOf(this.shot);
      const it = makeItem({ name, look: N, base: N, auto: true });
      for (let i = r.a; i <= r.b; i++) S[i].use = it.id;
      made = !!cur; kept = cur ? cur.name : '';
    }
    if (before !== snapshot()) pushUndo(before, label);
    this._undoFlags();
    emit('project', { looks: true });
    emit('look', { label, replaced: true, picked: true, made, kept });
    return { made, kept };
  },
  /** Back to the look as it was picked. One undo step. */
  clearChanges({ label = 'Clear your changes' } = {}) {
    if (this.busy.export) return false;
    this._endPreview();
    this._commit('');
    const before = snapshot(), E = editable();
    E.put(clone(E.base()));
    if (before === snapshot()) return false;
    pushUndo(before, label);
    this._undoFlags();
    emit('look', { label, replaced: true, cleared: true });
    return true;
  },
  /** One change (a key from changes()) set back to the base. One undo step. */
  undoChange(key, { label = '' } = {}) {
    if (this.busy.export) return false;
    this._endPreview();
    this._commit('');
    const before = snapshot(), E = editable();
    E.put(revert(E.base(), E.get(), key));
    if (before === snapshot()) return false;
    pushUndo(before, label || 'One change');
    this._undoFlags();
    emit('look', { label: label || 'One change', replaced: true, reverted: key });
    return true;
  },
  /** Set by panels/looks.js: opens the big wall of looks. */
  openLookWall: null,
  /** Registers a colour table: kept in the project (base64) and handed to the engine. -> id */
  addLut(table, name = 'Colour table') {
    const id = 'lut-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.luts[id] = { name: String(name).slice(0, 120), size: table.size, data: table.data };
    this.project.luts[id] = { name: String(name).slice(0, 120), size: table.size, data: encodeTable(table) };
    try { this.engine && this.engine.setLut && this.engine.setLut(id, { size: table.size, data: table.data }); } catch (e) { console.error(e); }
    emit('project', { luts: true });
    return id;
  },

  undo() {
    if (this.busy.export) return false;   // the look is locked while a video is being saved
    this._endPreview();
    this._commit('');
    const step = undoStack.pop();
    if (!step) return false;
    redoStack.push({ state: snapshot(), label: step.label });
    restore(step.state);
    this._undoFlags();
    emit('look', { label: step.label, undo: true });
    if (step.label) this.say('Undone: ' + plainLabel(step.label) + '.');
    return true;
  },
  redo() {
    if (this.busy.export) return false;   // the look is locked while a video is being saved
    this._endPreview();
    this._commit('');
    const step = redoStack.pop();
    if (!step) return false;
    undoStack.push({ state: snapshot(), label: step.label });
    restore(step.state);
    this._undoFlags();
    emit('look', { label: step.label, redo: true });
    if (step.label) this.say('Done again: ' + plainLabel(step.label) + '.');
    return true;
  },
  /** History panel: the undo steps (oldest first) and the redo steps (next redo first), in plain labels. */
  historyLabels() {
    return { undo: undoStack.map(s => plainLabel(s.label || 'A change')), redo: redoStack.map(s => plainLabel(s.label || 'A change')).reverse() };
  },
  /** Jump to the moment with exactly n undo steps behind it (0 = before the first change). */
  jumpHistory(n) {
    let guard = 0;
    while (undoStack.length > n && guard++ < 1000) { if (!this.undo()) break; }
    while (undoStack.length < n && redoStack.length && guard++ < 1000) { if (!this.redo()) break; }
    this._undoFlags();
  },
  _undoFlags() {
    const u = undoStack.length > 0, r = redoStack.length > 0;
    if (u !== this.canUndo || r !== this.canRedo) { this.canUndo = u; this.canRedo = r; emit('undo'); }
  },
  /** Forget the history (a new project). */
  clearHistory() { undoStack = []; redoStack = []; pending = null; this._undoFlags(); emit('undo'); },

  on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name).add(fn);
    return () => handlers.get(name).delete(fn);
  },
  emit,
  say(text) { this.lastSay = String(text || ''); emit('say', this.lastSay); },
  toast(text, kind = '') { emit('toast', { text: String(text || ''), kind }); },
  setBusy(what, on, extra = {}) {
    if (on) this.busy[what] = true; else delete this.busy[what];
    emit('busy', Object.assign({ what, on: !!on }, extra));
  },

  /** Move to a frame (clamped). The shot follows; a shot change also changes the look being edited. */
  setFrame(frame, { from = '' } = {}) {
    const total = Math.max(1, this.project.clip.frames | 0);
    const f = Math.min(total - 1, Math.max(0, Math.round(Number(frame) || 0)));
    const changed = f !== this.frame;
    this.frame = f;
    if (changed) emit('frame', { frame: f, from });
    const s = shotAt(this.project, f);
    if (s !== this.shot) { this._commit(''); const was = currentItem(); this.shot = s; emit('shot', { shot: s }); if (currentItem() !== was) emit('look', { shot: true }); }
  },
  /** Kept for older callers: there is no "one look or a look for each shot" switch any more. */
  setPerShot() {},
  /** The look on screen goes on every shot. One undo step. */
  lookOnEveryShot() {
    const it = currentItem(); if (!it) return false;
    return this.assign(this.project.shots.map(() => it.id), { label: 'This look on every shot' });
  },
  /** New shots for the clip (from the hub or the browser). Each new shot takes the look that sat on its first frame. */
  setShots(shots) {
    const P = this.project, old = P.shots;
    const fresh = newProject(P.clip, shots).shots;
    fresh.forEach((s) => { const o = old.find((x) => s.start >= x.start && s.start < x.end) || old[0]; s.use = (o && o.use) || null; });
    P.shots = fresh;
    this.shot = shotAt(P, this.frame);
    emit('project', { shots: true });
    emit('shot', { shot: this.shot });
  },
  /** A whole project (opened from a file, or a new one for a new clip). */
  setProject(P, { perShot = false, keepHistory = false } = {}) {
    this._endPreview();
    const raw = P && typeof P === 'object' ? P : {};
    this.project = normalizeProject(P);
    const Q = this.project, rawShots = Array.isArray(raw.shots) ? raw.shots : [];
    Q.looks = [];
    if (Array.isArray(raw.looks)) {
      Q.looks = raw.looks.filter((x) => x && typeof x === 'object' && x.look).slice(0, 200).map(cleanItem);
      Q.shots.forEach((s, i) => { const id = rawShots[i] && rawShots[i].use; s.use = id && itemOf(id) ? id : null; });
    } else {
      // an older file: one look for the clip, or a look for each shot. Read once, turned into looks.
      let main = null;
      if (Object.keys(diff(Q.look)).length || Q.look.name) main = makeItem({ name: Q.look.name || '', look: Q.look, base: raw.base && typeof raw.base === 'object' ? raw.base : Q.look, auto: true });
      Q.shots.forEach((s, i) => {
        if (perShot && s.look) { const o = rawShots[i]; s.use = makeItem({ name: s.look.name || '', look: s.look, base: o && o.base && typeof o.base === 'object' ? o.base : s.look, auto: true }).id; }
        else s.use = main ? main.id : null;
      });
    }
    Q.shots.forEach((s) => { s.look = null; delete s.base; });
    delete Q.base;
    this.perShot = false;
    this.shot = shotAt(this.project, this.frame);
    if (!keepHistory) this.clearHistory();
    emit('project', { replaced: true });
    emit('shot', { shot: this.shot });
    emit('look', { label: 'project', replaced: true });
  },
  /** What a project file holds: the project plus the page's own flags. */
  projectFile() {
    const P = JSON.parse(JSON.stringify(this.project)), cur = currentItem() || items()[0];
    if (cur) P.look = JSON.parse(JSON.stringify(cur.look));   // for a reader that only knows one look
    P.perShot = false;
    P.app = this.tool.name || '';
    P.saved = new Date().toISOString();
    if (this.clip) P.source = { name: this.clip.name, path: this.clip.path || '', kind: this.clip.kind, sample: this.clip.sample || '' };
    return P;
  },

  // filled in by app.js
  sourceFrameBlob: async () => null,
  openClip: async () => false,
  captureStill: async () => null,
  saveVideo: async () => ({ ok: false, error: 'Not ready yet.' }),
  /** Next click on the picture calls fn({x, y, rgb:[r,g,b] 0..255 of the untouched source}) instead of panning. Returns cancel(). */
  pick: () => () => {},
  /** Client (pointer) coordinates -> {x, y} 0..1 on the picture (the AFTER picture in side by side), or null when outside. */
  toPicture: () => null,
  /** {x, y} 0..1 on the picture -> CSS pixels inside store.overlay. */
  fromPicture: () => null,
  /** Merge into the view (mode, split, zoom, cx, cy, matte, bg) and redraw. */
  setView: () => {},
  view: { mode: 'wipe', split: 0.5, zoom: 'fit', cx: 0.5, cy: 0.5, matte: -1, show: 'picture' },
  /** Ask for one redraw on the next animation frame. */
  requestRender: () => {},
  /** Same as requestRender (the name some panels use). */
  render() { this.requestRender(); },
};

/** The name a person knows for what was undone: the control's own name from explain.js (as the sliders show it),
 *  else the panel's words, else the path made readable. "Shadows: tint amount" reads "Shadows, tint amount". */
function plainLabel(label) {
  const raw = String(label || '');
  let named = '';
  if (typeof store.labelFor === 'function') { try { named = store.labelFor(raw) || ''; } catch (_) { named = ''; } }
  let text = named || (/^[a-z]+(\.[a-zA-Z0-9<>]+)+$/.test(raw)
    ? raw.replace(/^[a-z]+\./, '').replace(/\.\d+\./g, ' ').replace(/[.]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    : raw);
  text = text.replace(/:\s*/g, ', ').replace(/[.\s]+$/, '');
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

/** Table -> base64 of 16-bit values (0..65535 for 0..1, rgb, red fastest). Used only when pairlut.js is not there. */
export let encodeTable = (table) => {
  const n = table.data.length, u = new Uint16Array(n);
  for (let i = 0; i < n; i++) u[i] = Math.round(Math.min(1, Math.max(0, table.data[i])) * 65535);
  const bytes = new Uint8Array(u.buffer); let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
export let decodeTable = (size, b64) => {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const u = new Uint16Array(bytes.buffer, 0, Math.floor(bytes.length / 2)), data = new Float32Array(size * size * size * 3);
  for (let i = 0; i < data.length && i < u.length; i++) data[i] = u[i] / 65535;
  return { size, data };
};
/** pairlut.js (MEDIA) owns the real format; app.js plugs it in here when it loads. */
export function useTableCodec(enc, dec) { if (enc) encodeTable = enc; if (dec) decodeTable = dec; }

export { neutral };
