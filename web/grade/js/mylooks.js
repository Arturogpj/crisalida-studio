// mylooks.js: "My looks", a strip under the picture (owner, 9 Dec: "save my own looks and presets and apply them", easy to see,
// not in a menu). Your saved looks as small pictures of your own frame. Point at one: the big picture shows it. Click it, or drag
// it onto the picture: it is used (one undo step). "Save look" keeps the look you have now under a name, for every clip and every
// project. "Export" writes them all to one .irislooks file; "Import" (or dropping that file on the page) brings them back.
// The looks themselves live where they always did (panels/looks.js, the hub's kv "my-looks", or this browser): this is a view.

const FILE_KIND = 'iris-looks';
const el = (tag, cls, props) => { const e = document.createElement(tag); if (cls) e.className = cls; if (props) Object.assign(e, props); return e; };

export function mountMyLooks(host, store) {
  if (!host) return;
  const head = el('div', 'ml-head');
  const cap = el('span', 'cr-cap', { textContent: 'My looks' });
  const saveBtn = el('button', 'tb small ml-save', { type: 'button', textContent: 'Save look', title: 'Keep the look you have now, for every clip and every project' });
  const form = el('div', 'ml-form'); form.hidden = true;
  const name = el('input', '', { type: 'text', maxLength: 60, placeholder: 'Name it' }); name.setAttribute('aria-label', 'Name of the look');
  const ok = el('button', 'tb small', { type: 'button', textContent: 'Save' });
  const no = el('button', 'tb small', { type: 'button', textContent: 'Cancel' });
  form.append(name, ok, no);
  const exp = el('button', 'ml-link', { type: 'button', textContent: 'Export', title: 'All your looks in one file, to keep or give to someone' });
  const imp = el('button', 'ml-link', { type: 'button', textContent: 'Import', title: 'Bring looks in from an .irislooks file' });
  const pick = el('input', '', { type: 'file', accept: '.irislooks,.json' }); pick.hidden = true;
  head.append(cap, saveBtn, form, el('span', 'ml-gap'), exp, imp, pick);
  const row = el('div', 'ml-row');
  host.replaceChildren(head, row);

  let tiles = [], gen = 0, running = false;
  const list = () => (typeof store.myLooks === 'function' ? store.myLooks() : []);
  const say = (t) => { if (store.toast) try { store.toast(t); } catch (e) { /* */ } };

  function render() {
    const L = list(); gen++; tiles = [];
    exp.hidden = !L.length;
    if (!L.length) {
      row.replaceChildren(el('p', 'ml-empty', { textContent: 'Nothing saved yet. Grade a shot you like, press Save look, and it waits here for every clip.' }));
      return;
    }
    row.replaceChildren(...L.map((e) => {
      const cv = el('canvas'); cv.width = 16; cv.height = 9;
      // a div, not a button: the browser does not drag buttons
      const t = el('div', 'ml-tile', { draggable: true, tabIndex: 0, title: `${e.title}: click to use it, or drag it onto the picture` });
      t.setAttribute('role', 'button');
      t.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); use(e); } });
      const th = el('span', 'ml-th'); th.append(cv);
      const x = el('span', 'ml-x', { textContent: '×', title: 'Forget this look' }); x.setAttribute('role', 'button'); x.setAttribute('aria-label', 'Forget ' + e.title);
      x.addEventListener('click', (ev) => { ev.stopPropagation(); if (store.forgetPreset) store.forgetPreset(e.id); say(`"${e.title}" is forgotten.`); });
      th.append(x);
      t.append(th, el('span', 'ml-t', { textContent: e.title }));
      t.addEventListener('click', () => use(e));
      t.addEventListener('pointerenter', () => { if (store.previewPreset) store.previewPreset(e); });
      t.addEventListener('pointerleave', () => { if (store.previewPreset) store.previewPreset(null); });
      t.addEventListener('dragstart', (ev) => { if (store.previewPreset) store.previewPreset(null); ev.dataTransfer.setData('text/iris-look', e.id); ev.dataTransfer.effectAllowed = 'copy'; });
      tiles.push({ el: t, cv, e, done: false });
      return t;
    }));
    mark(); pump();
  }
  function use(e) {
    if (!store.clip) { say('Open a clip first.'); return; }
    if (store.applyPreset) store.applyPreset(e);
    mark();
    say(`"${e.title}" is on. Ctrl+Z takes it off.`);
  }
  function mark() { for (const r of tiles) r.el.classList.toggle('on', !!(store.presetIsOn && store.presetIsOn(r.e))); }
  async function pump() {
    if (running || !store.clip || !store.engine || !store.engine.thumb || host.hidden) return;
    running = true; const my = gen;
    try {
      for (const r of tiles) {
        if (my !== gen) break;
        if (r.done) continue;
        let bmp = null;
        try { bmp = await store.engine.thumb(store.presetThumbLook(r.e), 224); } catch (e) { /* skip */ }
        if (my !== gen) { if (bmp && bmp.close) bmp.close(); break; }
        r.done = true;
        if (bmp) { r.cv.width = bmp.width; r.cv.height = bmp.height; r.cv.getContext('2d').drawImage(bmp, 0, 0); if (bmp.close) bmp.close(); r.cv.classList.add('on'); }
        await new Promise((res) => requestAnimationFrame(() => res()));
      }
    } finally { running = false; }
    if (my !== gen) pump();
  }
  let againT = 0;
  const again = (ms) => { clearTimeout(againT); againT = setTimeout(() => { for (const r of tiles) r.done = false; gen++; pump(); }, ms || 0); };

  // ---- save ----
  const openForm = () => {
    if (!store.clip) { say('Open a clip first.'); return; }
    let n = ''; try { const it = typeof store.current === 'function' ? store.current() : null; n = (it && it.name) || ''; } catch (e) { /* */ }
    name.value = /^Look( \d+)?$/.test(n) ? '' : n;
    form.hidden = false; saveBtn.hidden = true; name.focus(); name.select();
  };
  const closeForm = () => { form.hidden = true; saveBtn.hidden = false; };
  const doSave = () => {
    const n = name.value.trim(); if (!n) { name.focus(); return; }
    const had = list().some((m) => m.title === n);
    const r = store.saveLookNamed ? store.saveLookNamed(n) : null;
    closeForm();
    if (r) say(had ? `"${n}" is updated with the look you have now.` : `Saved "${n}". It is in My looks for every clip.`);
  };
  saveBtn.addEventListener('click', openForm);
  ok.addEventListener('click', doSave);
  no.addEventListener('click', closeForm);
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } if (e.key === 'Escape') { e.preventDefault(); closeForm(); } });

  // ---- export / import ----
  exp.addEventListener('click', () => {
    const L = list(); if (!L.length) return;
    const body = JSON.stringify({ kind: FILE_KIND, v: 1, saved: new Date().toISOString(), looks: L.map((m) => ({ title: m.title, look: m.look })) }, null, 1);
    const a = el('a'); a.href = URL.createObjectURL(new Blob([body], { type: 'application/json' })); a.download = 'My looks.irislooks';
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    say(`${L.length} look${L.length === 1 ? '' : 's'} saved to "My looks.irislooks" in your downloads.`);
  });
  imp.addEventListener('click', () => pick.click());
  pick.addEventListener('change', async () => { const f = pick.files && pick.files[0]; pick.value = ''; if (f) await importFile(f); });
  async function importFile(f) {
    let d = null; try { d = JSON.parse(await f.text()); } catch (e) { d = null; }
    if (!d || d.kind !== FILE_KIND || !Array.isArray(d.looks)) { say('That file is not a file of looks.'); return false; }
    const n = store.addLooks ? store.addLooks(d.looks) : 0;
    say(n ? `${n} look${n === 1 ? '' : 's'} added to My looks.` : 'There were no looks in that file.');
    return true;
  }
  store.importLooksFile = importFile;

  // ---- drop a look on the picture ----
  const stage = document.getElementById('stage');
  if (stage) {
    stage.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('text/iris-look')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; stage.classList.add('ml-drop'); } });
    stage.addEventListener('dragleave', () => stage.classList.remove('ml-drop'));
    stage.addEventListener('drop', (e) => {
      stage.classList.remove('ml-drop');
      const id = e.dataTransfer && e.dataTransfer.getData('text/iris-look'); if (!id) return;
      e.preventDefault(); e.stopPropagation();
      const it = list().find((m) => m.id === id); if (it) use(it);
    }, true);
  }

  if (store.on) {
    store.on('presets', render);
    store.on('source', () => { host.hidden = !store.clip; render(); });
    store.on('shot', () => again(0));
    store.on('frame', () => { if (!store.playing) again(1200); });
    store.on('look', mark);
    store.on('project', mark);
  }
  render();
}
