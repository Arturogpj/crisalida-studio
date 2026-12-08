// timeline.js: playing the clip and moving through it (play / pause, one frame back / forward, the scrubber with a
// tick at every cut), the looks of the project (one small button each: click one to use it where you are) and the
// shots strip: one picture per shot, and over the shots a bar for every look, as wide as the shots it sits on. A bar's
// edge is pulled to cover more or fewer shots.
// The engine has no clock: while the clip plays, every new video frame asks for one render with that frame's index.
const pad = (n, w = 2) => String(n).padStart(w, '0');
export function timecode(frame, fps) {
  const f = Math.max(0, Math.round(frame)), r = Math.max(1, Math.round(fps || 24));
  const s = Math.floor(f / r);
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}:${pad(f % r)}`;
}
/** The time where a frame starts, as a person reads a clock: minutes, seconds and hundredths ("0:01.50").
 *  It sits next to "frame 37 of 73", which counts from 1, so the two never disagree. */
export function clock(frame, fps) {
  const t = Math.max(0, Math.round(frame)) / Math.max(1, fps || 24), cs = Math.floor(t * 100 + 1e-6);
  return `${Math.floor(cs / 6000)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
}
const frameText = (f, n) => `frame ${f + 1} of ${n}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createTimeline(store, els) {
  const { playBtn, backBtn, nextBtn, tc, range, ticks, frameLabel, strip, shots, shotCount, stripNote, chips, acts, newLookBtn } = els;
  let video = null, fps = 24, frames = 1, seeking = false, wanted = -1, loopId = 0, thumbJob = 0;
  const hasRVFC = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

  // ---------- the video clock
  function attach(clip) {
    stop();
    video = clip && clip.kind === 'video' ? clip.el : null;
    fps = (clip && clip.info && clip.info.fps) || 24;
    frames = Math.max(1, (store.project.clip.frames | 0) || 1);
    if (video) {
      video.addEventListener('seeked', onSeeked);
      video.addEventListener('ended', () => { if (store.playing) pause(true); });
    }
    paintTransport();
    paintStrip();
  }
  function onSeeked() {
    seeking = false;
    if (wanted >= 0 && !store.playing) { const f = wanted; wanted = -1; if (f !== store.frame || Math.abs(timeOf(f) - video.currentTime) > 0.5 / fps) { seekVideo(f); return; } }
    store.requestRender();
  }
  const timeOf = (f) => (f + 0.5) / fps;
  function seekVideo(f) {
    if (!video) return;
    if (seeking) { wanted = f; return; }
    seeking = true; wanted = -1;
    try { video.currentTime = timeOf(f); } catch (_) { seeking = false; }
  }
  /** Go to a frame (paused). */
  function seek(f) {
    if (store.playing) pause(false);
    store.setFrame(f, { from: 'seek' });
    if (video) seekVideo(store.frame); else store.requestRender();
  }
  function frameOfTime(t) { return Math.min(frames - 1, Math.max(0, Math.round(t * fps - 0.5 + 1e-3))); }
  function play() {
    if (!video || store.playing) return;
    if (store.frame >= frames - 1) { store.setFrame(0, { from: 'seek' }); try { video.currentTime = timeOf(0); } catch (_) { /* */ } }
    store.playing = true;
    store.emit('play', { playing: true });
    const id = ++loopId;
    const tick = (now, meta) => {
      if (id !== loopId || !store.playing) return;
      const t = meta && typeof meta.mediaTime === 'number' ? meta.mediaTime : video.currentTime;
      const f = meta && typeof meta.mediaTime === 'number' ? Math.min(frames - 1, Math.max(0, Math.round(t * fps))) : frameOfTime(t);
      store.setFrame(f, { from: 'play' });
      store.requestRender();
      if (hasRVFC) video.requestVideoFrameCallback(tick); else requestAnimationFrame(tick);
    };
    const go = () => { if (hasRVFC) video.requestVideoFrameCallback(tick); else requestAnimationFrame(tick); };
    video.play().then(go).catch(() => {
      // no sound allowed yet: play without it
      video.muted = true;
      video.play().then(go).catch(() => { store.playing = false; store.emit('play', { playing: false }); store.toast('The clip would not play here.', 'bad'); });
    });
    paintPlay();
  }
  function pause(snap = true) {
    loopId++;
    if (!store.playing) return;
    store.playing = false;
    if (video) video.pause();
    store.emit('play', { playing: false });
    // the paused picture is exactly the frame the counter shows
    if (snap && video) { const f = video.ended ? frames - 1 : frameOfTime(video.currentTime); store.setFrame(f, { from: 'seek' }); seekVideo(store.frame); }
    paintPlay();
  }
  function stop() { loopId++; if (store.playing) { store.playing = false; store.emit('play', { playing: false }); } if (video) { try { video.pause(); } catch (_) { /* */ } video.removeEventListener('seeked', onSeeked); } seeking = false; wanted = -1; }
  const toggle = () => (store.playing ? pause() : play());
  const step = (d) => seek(store.frame + d);

  // ---------- transport
  function paintPlay() { playBtn.innerHTML = store.playing ? '<span class="bars"></span>' : '<span class="tri"></span>'; playBtn.setAttribute('aria-label', store.playing ? 'Pause (Space)' : 'Play (Space)'); }
  function paintTransport() {
    const isVideo = !!video;
    els.transport.hidden = !store.clip || !isVideo;
    range.max = String(Math.max(0, frames - 1));
    range.value = String(store.frame);
    tc.textContent = clock(store.frame, fps);
    frameLabel.textContent = frameText(store.frame, frames);
    ticks.innerHTML = store.project.shots.slice(1).map((s) => `<i style="left:${(frames > 1 ? s.start / (frames - 1) : 0) * 100}%"></i>`).join('');
    paintPlay();
  }
  range.addEventListener('input', () => seek(Number(range.value)));
  range.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); toggle(); } });
  playBtn.addEventListener('click', toggle);
  backBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));

  store.on('frame', () => {
    range.value = String(store.frame);
    tc.textContent = clock(store.frame, fps);
    frameLabel.textContent = frameText(store.frame, frames);
  });
  store.on('shot', () => { paintCurrent(); paintLooks(); });
  store.on('project', (d) => {
    frames = Math.max(1, (store.project.clip.frames | 0) || 1);
    if (!d || d.shots || d.replaced) { paintTransport(); paintStrip(); } else { paintLooks(); paintNote(); }
  });
  store.on('look', () => paintLooks());
  store.on('source', () => paintStrip());
  store.on('play', paintPlay);
  store.on('busy', (d) => { if (d && d.what === 'shots') paintNote(); });

  // ---------- your looks, and the shots they sit on
  let looksSig = '', renaming = '';
  function paintNote() {
    const many = store.project.shots.length > 1;
    stripNote.textContent = !store.clip ? '' : many ? 'Pull the edge of a bar to cover more shots. Right-click a shot for options.'
      : (store.clip.kind === 'video' && !store.busy.shots ? (store.clip.shotsNote || (store.clip.info.frames < 34 ? '' : 'No cuts in this clip: it is one shot.')) : '');
    stripNote.title = stripNote.textContent;
  }
  /** The row of looks and the bars over the shots. Cheap to call: it only rebuilds when something it shows changed. */
  function paintLooks() {
    const S = store.project.shots, list = store.looks(), cur = store.current();
    const sig = JSON.stringify([list.map((x) => [x.id, x.name]), S.map((s) => s.use || 0), store.shot, renaming, S.length]);
    if (sig === looksSig) return;
    looksSig = sig;
    const used = new Set(S.map((s) => s.use).filter(Boolean));
    if (chips) {
      chips.innerHTML = list.length ? list.map((x) => {
        const on = !!cur && cur.id === x.id;
        if (renaming === x.id) return `<input class="chip-name" data-id="${esc(x.id)}" value="${esc(x.name)}" maxlength="60" aria-label="The name of this look" spellcheck="false">`;
        const tip = on ? 'The look you are working on. Everything you change goes inside it.' : used.has(x.id) ? 'Click to put this look on the shot you are on.' : 'Kept, and on no shot right now. Click to put it on the shot you are on.';
        return `<button type="button" class="chip${on ? ' on' : ''}${used.has(x.id) ? '' : ' off'}" role="listitem" data-id="${esc(x.id)}" aria-pressed="${on}" title="${esc(tip)}">${esc(x.name)}</button>`;
      }).join('') : '<span class="chip-none">None yet. Pick a preset, or move any slider, and your first look is made.</span>';
      const input = chips.querySelector('.chip-name');
      if (input) { input.focus(); input.select(); }
    }
    if (acts) acts.hidden = !cur;
    shots.querySelectorAll('.bar').forEach((el) => el.remove());
    let html = '';
    for (let i = 0; i < S.length;) {
      const id = S[i].use || null; let j = i;
      while (j + 1 < S.length && (S[j + 1].use || null) === id) j++;
      if (id) {
        const it = list.find((x) => x.id === id), on = store.shot >= i && store.shot <= j, name = it ? it.name : 'Look';
        html += `<div class="bar${on ? ' on' : ''}" data-a="${i}" data-b="${j}" data-id="${esc(id)}" style="grid-column:${i + 1} / ${j + 2}" title="${esc(name)}: on shot${i === j ? ' ' + (i + 1) : 's ' + (i + 1) + ' to ' + (j + 1)}. Pull an edge to cover more or fewer shots."><span class="grip l" aria-hidden="true"></span><span class="bar-n">${esc(name)}</span><span class="grip r" aria-hidden="true"></span></div>`;
      }
      i = j + 1;
    }
    shots.insertAdjacentHTML('afterbegin', html);
  }
  function paintStrip() {
    const P = store.project, list = P.shots;
    strip.hidden = !store.clip;
    strip.classList.toggle('single', list.length < 2);
    shotCount.textContent = !store.clip || store.clip.kind !== 'video' ? '' : list.length === 1 ? '1 shot' : list.length + ' shots';
    shots.style.setProperty('--n', String(list.length));
    shots.innerHTML = list.map((s, i) => `<div class="shot${i === store.shot ? ' on' : ''}" role="listitem" data-i="${i}" style="grid-column:${i + 1}">
        <button type="button" class="thumb" data-i="${i}" aria-label="Shot ${i + 1}, from ${esc(clock(s.start, fps))}, frames ${s.start + 1} to ${s.end}" title="Shot ${i + 1}: frames ${s.start + 1} to ${s.end}"></button>
        <span class="meta"><span class="n">${pad(i + 1)}</span><span class="s">${((s.end - s.start) / fps).toFixed(1)} s</span></span>
      </div>`).join('');
    looksSig = '';
    paintLooks();
    paintNote();
    makeThumbs();
  }
  function paintCurrent() {
    shots.querySelectorAll('.shot').forEach((el) => el.classList.toggle('on', Number(el.dataset.i) === store.shot));
    const on = shots.querySelector('.shot.on');
    if (on && on.scrollIntoView) { const box = shots.getBoundingClientRect(), r = on.getBoundingClientRect(); if (r.left < box.left || r.right > box.right) shots.scrollLeft += r.left - box.left - 20; }
  }
  shots.addEventListener('click', (e) => {
    const b = e.target.closest('.thumb'); if (!b) return;
    const s = store.project.shots[Number(b.dataset.i)]; if (!s) return;
    seek(s.start);
  });

  // ---- the row of looks
  if (chips) {
    chips.addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      const it = store.looks().find((x) => x.id === b.dataset.id); if (!it) return;
      const cur = store.current();
      if (cur && cur.id === it.id) return;
      if (store.useLook(it.id)) store.say(`"${it.name}" is on ${store.project.shots.length > 1 ? 'the shot you are on' : 'the picture'}.${cur ? ` "${cur.name}" is kept as it was.` : ''}`);
    });
    chips.addEventListener('dblclick', (e) => { const b = e.target.closest('.chip.on'); if (b) { renaming = b.dataset.id; paintLooks(); } });
    const endRename = (input, keep) => {
      if (!renaming) return;
      const id = renaming; renaming = '';
      if (keep && input) store.renameLook(id, input.value);
      looksSig = ''; paintLooks();
    };
    chips.addEventListener('keydown', (e) => {
      const input = e.target.closest('.chip-name'); if (!input) return;
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); endRename(input, true); }
      else if (e.key === 'Escape') { e.preventDefault(); endRename(input, false); }
    });
    chips.addEventListener('focusout', (e) => { const input = e.target.closest('.chip-name'); if (input) endRename(input, true); });
  }
  if (newLookBtn) newLookBtn.addEventListener('click', () => {
    const cur = store.current(), it = store.newLook();
    if (it) store.say(`"${it.name}" is a new empty look${store.project.shots.length > 1 ? ' on this shot' : ''}. Pick a preset or move anything.${cur ? ` "${cur.name}" is kept as it was.` : ''}`);
  });
  // ---- the menu of a look: on right-click of a shot or a bar, on "Look options", and on the look's name in the panel
  let menu = null;
  function closeMenu() { if (menu) { menu.remove(); menu = null; } }
  function openMenu(x, y, i) {
    closeMenu();
    const S = store.project.shots; if (!store.clip || !S[i]) return;
    const list = store.looks(), id = S[i].use || null, it = list.find((k) => k.id === id) || null, many = S.length > 1;
    const m = document.createElement('div'); m.className = 'lk-menu'; m.setAttribute('role', 'menu');
    const item = (text, fn, cls) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'lk-mi' + (cls ? ' ' + cls : ''); b.setAttribute('role', 'menuitem'); b.textContent = text; b.addEventListener('click', () => { closeMenu(); fn(); }); m.append(b); return b; };
    const cap = (text) => { const c = document.createElement('p'); c.className = 'lk-mc'; c.textContent = text; m.append(c); };
    const put = (lookId) => { const use = S.map((s) => s.use || null); use[i] = lookId; store.assign(use, { live: false, label: 'Looks on the shots' }); };
    if (it) {
      cap(it.name);
      const rn = document.createElement('button'); rn.type = 'button'; rn.className = 'lk-mi'; rn.setAttribute('role', 'menuitem'); rn.textContent = 'Rename';
      rn.addEventListener('click', () => {
        const input = document.createElement('input'); input.className = 'lk-mn'; input.value = it.name; input.maxLength = 60; input.spellcheck = false; input.setAttribute('aria-label', 'The name of this look');
        rn.replaceWith(input); input.focus(); input.select();
        let done = false;
        const end = (keep) => { if (done) return; done = true; if (keep) store.renameLook(it.id, input.value); closeMenu(); };
        input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); end(true); } else if (e.key === 'Escape') { e.preventDefault(); end(false); } });
        input.addEventListener('blur', () => end(true));
      });
      m.append(rn);
      item('Make a copy', () => { const c = store.copyLook(it.id); if (c) store.say(`You are now on "${c.name}". "${it.name}" is kept as it was.`); });
      item('Delete', () => { if (store.removeLook(it.id)) store.say(`"${it.name}" is out of the list. Ctrl+Z brings it back.`); });
    }
    if (list.length) {
      cap(many ? 'On this shot' : 'On the picture');
      for (const k of list) item(k.name, () => { if (k.id !== id) { put(k.id); store.say(`"${k.name}" is on ${many ? 'shot ' + (i + 1) : 'the picture'}.`); } }, k.id === id ? 'on' : '');
      item('No look', () => { if (id) { put(null); store.say(many ? `Shot ${i + 1} has no look now.` : 'No look on the picture now.'); } }, id ? '' : 'on');
    } else cap('No looks yet. Pick a preset.');
    document.body.append(m); menu = m;
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    m.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
  }
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.contains(e.target)) closeMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menu) { e.stopPropagation(); closeMenu(); } }, true);
  window.addEventListener('blur', closeMenu);
  shots.addEventListener('contextmenu', (e) => {
    const bar = e.target.closest('.bar'), cell = e.target.closest('.shot'); if (!bar && !cell) return;
    e.preventDefault();
    const i = cell ? Number(cell.dataset.i) : Math.max(Number(bar.dataset.a), Math.min(Number(bar.dataset.b), store.shot));
    const s = store.project.shots[i]; if (!s || store.busy.export) return;
    if (store.shot !== i) seek(s.start);
    openMenu(e.clientX, e.clientY, i);
  });
  const lookMenuBtn = document.getElementById('lookMenuBtn');
  const menuAt = (anchor) => { if (store.busy.export) return; const r = anchor.getBoundingClientRect(); openMenu(r.left, r.bottom + 4, store.shot | 0); };
  if (lookMenuBtn) lookMenuBtn.addEventListener('click', () => (menu ? closeMenu() : menuAt(lookMenuBtn)));
  store.openLookMenu = menuAt;

  if (acts) acts.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'), cur = store.current(); if (!b || !cur) return;
    if (b.dataset.act === 'rename') { renaming = cur.id; paintLooks(); }
    else if (b.dataset.act === 'copy') { const it = store.copyLook(cur.id); if (it) store.say(`You are now on "${it.name}". "${cur.name}" is kept as it was.`); }
    else if (b.dataset.act === 'delete') { if (store.removeLook(cur.id)) store.say(`"${cur.name}" is out of the list. Ctrl+Z brings it back.`); }
  });

  // ---- the bars: click one to go to it, pull an edge to cover more or fewer shots (it snaps to the cuts)
  shots.addEventListener('pointerdown', (e) => {
    const bar = e.target.closest('.bar'); if (!bar || e.button > 0) return;
    const grip = e.target.closest('.grip');
    const a0 = Number(bar.dataset.a), b0 = Number(bar.dataset.b), id = bar.dataset.id, S = store.project.shots;
    if (!grip) { if (store.shot < a0 || store.shot > b0) seek(S[a0].start); return; }
    if (S.length < 2 || store.busy.export) return;
    e.preventDefault();
    const left = grip.classList.contains('l'), start = S.map((s) => s.use || null);
    const cells = shots.querySelectorAll('.shot'), w = cells.length > 1 ? cells[1].offsetLeft - cells[0].offsetLeft : 138, x0 = cells[0] ? cells[0].offsetLeft : 0;
    let a = a0, b = b0, moved = false;
    const at = (x) => (x - shots.getBoundingClientRect().left + shots.scrollLeft - x0) / w;   // in shots, from the left of the first one
    const move = (ev) => {
      const p = Math.round(at(ev.clientX));
      const na = left ? Math.min(b0, Math.max(0, p)) : a0, nb = left ? b0 : Math.max(a0, Math.min(S.length - 1, p - 1));
      if (na === a && nb === b) return;
      a = na; b = nb; moved = true;
      const use = start.slice();
      for (let i = a0; i <= b0; i++) use[i] = null;
      for (let i = a; i <= b; i++) use[i] = id;
      store.assign(use, { live: true });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      document.body.classList.remove('bar-drag');
      if (!moved) return;
      store.assign(store.project.shots.map((s) => s.use || null), { live: false, label: 'Looks on the shots' });
      const it = store.looks().find((x) => x.id === id);
      store.say(`"${it ? it.name : 'The look'}" is now on shot${a === b ? ' ' + (a + 1) : 's ' + (a + 1) + ' to ' + (b + 1)}.`);
    };
    document.body.classList.add('bar-drag');
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  });

  /** One small picture per shot, from a second hidden video so the main one is never disturbed. */
  async function makeThumbs() {
    const job = ++thumbJob, clip = store.clip;
    if (!clip || clip.kind !== 'video' || !clip.url) return;
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true; v.src = clip.url;
    try { await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; setTimeout(no, 15000); }); } catch (_) { return; }
    const c = document.createElement('canvas'), W = 264, H = Math.max(1, Math.round(W * (v.videoHeight || 9) / (v.videoWidth || 16)));
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const list = store.project.shots.slice();
    for (let i = 0; i < list.length; i++) {
      if (job !== thumbJob || store.clip !== clip) break;
      const s = list[i], mid = Math.floor((s.start + s.end - 1) / 2);
      try {
        await new Promise((ok) => { v.onseeked = ok; v.currentTime = (mid + 0.5) / fps; setTimeout(ok, 4000); });
        ctx.drawImage(v, 0, 0, W, H);
        const el = shots.querySelector(`.thumb[data-i="${i}"]`);
        if (el) el.style.backgroundImage = `url(${c.toDataURL('image/jpeg', 0.8)})`;
      } catch (_) { /* leave it blank */ }
    }
    v.removeAttribute('src'); v.load();
  }

  return { attach, play, pause, toggle, step, seek, stop, paintStrip, get fps() { return fps; }, get frames() { return frames; } };
}
