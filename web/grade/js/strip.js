// strip.js: the strip at the top of the side panel, above the tabs. Always on screen, two rows:
//   Look           the name of the look as it was picked (the base), and "Change" (the big wall of looks)
//   Your changes   how many and the first few in plain words; a click opens the list, each with "Undo this one";
//                  Hide (shows the look as picked for a moment: store.preview, never an undo step); Clear.
// The model is in layers.js and state.js (store.base, changes, clearChanges, undoChange). Styles: layers.css.
import { normalize, diff } from './look.js';

const SHOWN_WORDS = 3;
// controls whose own direction word says the change best ("brighter", "warmer"); the rest go by their name
const BY_WORD = new Set(['camera.exposure', 'camera.temp', 'camera.tint', 'grade.contrast', 'grade.vibrance', 'grade.blacks']);
const OWN_WORD = { 'grade.sat': ['less colour', 'more colour'] };

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
const cap1 = (s) => { s = String(s || ''); return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; };
const low1 = (s) => { s = String(s || ''); return s && !/^[A-Z]{2}/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s; };

export function mountStrip(store) {
  const side = document.getElementById('side');
  if (!side || document.getElementById('layers')) return null;
  let EX = null;
  import('./explain.js').then((m) => { EX = m; paint(); }).catch(() => { /* names fall back to store.labelFor */ });

  // ---- the strip
  const root = el('section', 'ly'); root.id = 'layers'; root.setAttribute('aria-label', 'The look and your changes');
  const lookRow = el('div', 'ly-row ly-look');
  const lookName = el('span', 'ly-name');
  const changeBtn = el('button', 'ly-btn', 'Rename'); changeBtn.type = 'button'; changeBtn.title = 'Give the look you are editing another name';
  lookRow.append(lookName);
  // the same name on the picture, so it is seen where the eyes are
  const edTag = el('div', 'ed-tag'); edTag.hidden = true;
  let lastId = null;

  const mineRow = el('div', 'ly-row ly-mine');
  const listBtn = el('button', 'ly-list'); listBtn.type = 'button'; listBtn.setAttribute('aria-expanded', 'false');
  const count = el('b', 'ly-n'), words = el('span', 'ly-words');
  listBtn.append(count, words);
  const none = el('p', 'ly-none');
  const hideBtn = el('button', 'ly-btn ly-hide', 'Hide'); hideBtn.type = 'button'; hideBtn.setAttribute('aria-pressed', 'false');
  const clearBtn = el('button', 'ly-btn ly-clear', 'Clear'); clearBtn.type = 'button'; clearBtn.title = 'Take your changes out of this look: back to the film as you picked it (Ctrl+Z brings them back)';
  hideBtn.hidden = true;   // round 4: no hide and show; a look holds its own changes
  const acts = el('div', 'ly-acts'); acts.append(hideBtn, clearBtn);
  lookRow.append(listBtn); mineRow.append(none);

  const hiddenLine = el('p', 'ly-hiddenline', 'Hidden: the picture shows the look as you picked it. Change anything, or press Show, to see your changes again.');
  hiddenLine.hidden = true;
  const pop = el('div', 'ly-pop'); pop.hidden = true; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Your changes, one by one');
  root.append(lookRow, mineRow, hiddenLine, pop);
  side.prepend(root);

  // a plain tag on the picture while your changes are hidden
  const tag = el('div', 'ly-stagetag');
  const tagText = el('span', '', 'Your changes are hidden');
  const tagBtn = el('button', 'ly-btn', 'Show them'); tagBtn.type = 'button';
  tag.append(tagText, tagBtn); tag.hidden = true;
  const placeTag = () => { if (store.stage && tag.parentNode !== store.stage) store.stage.append(tag); };

  // ---- words
  const tabName = (id, fallback) => { const b = document.getElementById('tab-' + id); const t = b && b.textContent.trim(); return t ? cap1(t.toLowerCase()) : fallback; };
  function label(path) {
    let t = '';
    if (typeof store.labelFor === 'function') try { t = store.labelFor(path) || ''; } catch (e) { t = ''; }
    if (!t && EX && EX.CONTROLS && EX.CONTROLS[path]) t = EX.CONTROLS[path].label || '';
    return t || path.split('.').pop();
  }
  const part = (path) => label(path).split(':')[0].trim();
  /** A change -> { name: the control's name, word: a short word for the summary, detail: what it is now }. */
  function describe(c) {
    if (c.kind === 'param') {
      const name = label(c.path), C = EX && EX.CONTROLS && EX.CONTROLS[c.path];
      if (c.type === 'bool') return { name, word: name + (c.to ? ' on' : ' off'), detail: c.to ? 'On' : 'Off' };
      if (c.type === 'choice') { const v = c.path === 'frame.bars' ? (c.to === 'none' ? 'none' : c.to + ' to 1') : String(c.to).replace(/_/g, ' '); return { name, word: name + ' ' + v, detail: cap1(v) }; }
      const up = c.to > c.from, dir = OWN_WORD[c.path] ? OWN_WORD[c.path][up ? 1 : 0] : C ? String((up ? C.high : C.low) || '').split(',')[0].trim() : '';
      const d = Math.round((c.to - c.from) * 100) / 100, num = (d > 0 ? '+' : '') + d;
      const word = (BY_WORD.has(c.path) || OWN_WORD[c.path]) && dir ? dir : c.path === 'amount' ? 'strength ' + c.to : name;
      return { name, word, detail: (dir ? cap1(dir) + ', ' : '') + num };
    }
    if (c.kind === 'wheel') { const n = part('grade.wheels.' + c.which + '.a'); return { name: n + ': tint', word: n + ' tint', detail: 'Tint and brightness of this range' }; }
    if (c.kind === 'band') { const n = part('grade.bands.' + c.which + '.s'); return { name: n, word: n, detail: 'Shift, strength or brightness of this colour' }; }
    if (c.kind === 'curve') { const n = label('grade.curves.' + c.which); return { name: n, word: n, detail: 'A curve you drew' }; }
    if (c.kind === 'lut') return { name: 'Colour table', word: c.to ? 'colour table' : 'no colour table', detail: c.to ? 'One you loaded or made' : 'The look\'s table is off' };
    const n = c.name || 'A part';
    if (c.kind === 'thing-added') return { name: n, word: n, detail: 'A part you added' };
    if (c.kind === 'thing-edited') return { name: n, word: n, detail: 'A part of the look that you changed' };
    return { name: n, word: 'no ' + low1(n), detail: 'A part of the look that you took out' };
  }

  // ---- painting
  let hidden = false, hiding = false, hiddenRef = null, popOpen = false;
  function baseTitle(B) {
    if (B.name) return B.name;
    const C = JSON.parse(JSON.stringify(B)); C.amount = 100;
    return Object.keys(diff(C)).length ? 'Made by hand' : 'None yet';
  }
  function paint() {
    const B = normalize(store.base()), list = store.changes();
    const it = typeof store.current === 'function' ? store.current() : null;
    lookName.textContent = it ? it.name : 'No look on this shot';
    changeBtn.hidden = !it;
    if (store.stage && edTag.parentNode !== store.stage) store.stage.append(edTag);
    edTag.textContent = it ? it.name : ''; edTag.hidden = !it;
    const id = it ? it.id : null;
    if (id !== lastId) { if (lastId !== null || id) { root.classList.remove('blink'); void root.offsetWidth; root.classList.add('blink'); } lastId = id; }
    requestAnimationFrame(() => {       // the shots this look does not cover step back
      const S = (store.project && store.project.shots) || [];
      document.querySelectorAll('#shots .shot').forEach((e, i) => e.classList.toggle('dim', !!id && S.length > 1 && !!S[i] && S[i].use !== id));
    });
    lookName.title = it ? 'Click for rename, copy, delete' : 'Pick a preset, or move any slider, and a look is made for this shot.';
    lookName.classList.toggle('none', !it);
    const n = list.length;
    root.classList.toggle('has-changes', n > 0);
    listBtn.hidden = !n; acts.hidden = !n;
    none.hidden = !!n;
    none.textContent = it ? 'None yet. Everything you change stays inside this look.' : 'Pick a preset, or move any slider, and a look is made for it.';
    if (n) {
      const ws = [], seen = new Set();
      for (const c of list) { const w = low1(describe(c).word); if (!seen.has(w)) { seen.add(w); ws.push(w); } }
      count.textContent = n + (n === 1 ? ' change' : ' changes');
      const shown = ws.slice(0, SHOWN_WORDS), more = ws.length - shown.length;
      words.textContent = cap1(shown.join(', ')) + (more > 0 ? `, and ${more} more` : '');
      listBtn.title = 'See every change, and undo one of them';
      listBtn.setAttribute('aria-label', `${n} change${n === 1 ? '' : 's'}: ${words.textContent}. See them one by one.`);
    }
    hideBtn.textContent = hidden ? 'Show' : 'Hide';
    hideBtn.setAttribute('aria-pressed', String(hidden));
    hideBtn.title = hidden ? 'Put your changes back on the picture' : 'See the look as you picked it, without your changes, for a moment';
    root.classList.toggle('is-hidden', hidden);
    hiddenLine.hidden = !hidden;
    placeTag(); tag.hidden = !hidden;
    if (popOpen) { if (!n) closePop(); else paintPop(list); }
  }
  function paintPop(list) {
    const head = el('div', 'ly-pop-h');
    const close = el('button', 'ly-btn', 'Close'); close.type = 'button'; close.addEventListener('click', () => closePop(true));
    head.append(el('span', 'ly-cap', 'Your changes'), clearBtn, close);
    const ul = el('ul', 'ly-pop-list');
    for (const c of list) {
      const d = describe(c), li = el('li');
      const txt = el('div', 'ly-pop-t'); txt.append(el('span', 'ly-pop-name', d.name), el('span', 'ly-pop-d', d.detail));
      const b = el('button', 'ly-btn', 'Undo this one'); b.type = 'button';
      b.setAttribute('aria-label', 'Undo this one: ' + d.name);
      b.addEventListener('click', () => { store.undoChange(c.key, { label: d.name }); if (store.changes().length) { const nb = pop.querySelector('.ly-pop-list button'); if (nb) nb.focus(); } else listBtn.focus(); });
      li.append(txt, b); ul.append(li);
    }
    pop.replaceChildren(head, ul);
  }
  function openPop() { popOpen = true; pop.hidden = false; listBtn.setAttribute('aria-expanded', 'true'); paintPop(store.changes()); const b = pop.querySelector('.ly-pop-list button'); if (b) b.focus({ preventScroll: true }); }
  function closePop(focusBack) { popOpen = false; pop.hidden = true; listBtn.setAttribute('aria-expanded', 'false'); if (focusBack) listBtn.focus({ preventScroll: true }); }

  // ---- hide and show: the base on the picture through store.preview (never an undo step, never "not saved")
  function hide() {
    if (!store.changes().length) return;
    hidden = true; hiding = true;
    try { store.preview(store.base()); } finally { hiding = false; }
    hiddenRef = store.previewing;
    paint();
  }
  function show() {
    const was = hidden; hidden = false; hiddenRef = null;
    if (was && store.previewing) store.preview(null);
    paint();
  }

  // ---- events
  lookName.addEventListener('click', () => { if (store.current() && typeof store.openLookMenu === 'function') store.openLookMenu(lookName); });
  listBtn.addEventListener('click', () => (popOpen ? closePop() : openPop()));
  hideBtn.addEventListener('click', () => (hidden ? show() : hide()));
  tagBtn.addEventListener('click', show);
  clearBtn.addEventListener('click', () => {
    if (store.clearChanges()) store.say('Back to the look as you picked it. Ctrl+Z brings your changes back.');
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popOpen) { e.stopPropagation(); closePop(true); } }, true);
  document.addEventListener('pointerdown', (e) => { if (popOpen && !pop.contains(e.target) && !listBtn.contains(e.target)) closePop(); });

  if (store.on) {
    store.on('look', () => { if (hidden) { hidden = false; hiddenRef = null; } paint(); });
    store.on('project', paint);
    store.on('shot', () => { if (hidden) show(); else paint(); });
    store.on('source', () => { if (hidden) show(); else paint(); });
    // anything else put on the picture (a tile pointed at, the wall) ends the hidden state
    store.on('preview', () => { if (hidden && !hiding && store.previewing !== hiddenRef) { hidden = false; hiddenRef = null; paint(); } });
    store.on('busy', (d) => { if (d && d.what === 'export') { root.inert = !!d.on; if (d.on && hidden) show(); } });
    store.on('tab', () => { if (!none.hidden) paint(); });
  }
  paint();
  return { root, paint, hide, show };
}

