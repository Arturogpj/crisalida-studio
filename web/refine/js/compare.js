// Morpho · before and after: one zoom, one position and one timeline for both, side by side or with a wipe.
// Same behaviour as the old compare view (compare_view.py), drawn in the brand. With still = { w, h } the two are pictures: no timeline, and show() swaps them.
import { fileUrl } from './api.js';
import { timecode, esc } from './geometry.js';

export function initCompare(root, { before, after, spots = [], fps = 24, still = null, at = null, note = '', onPaint = null }) {
  root.innerHTML = `
    <div class="cmp-panes"></div>
    <div class="cmp-bar">${still ? '<span class="cmp-say" data-ref="say"></span>' : `
      <button class="icon" type="button" data-do="play" aria-label="Play (Space)"><span class="tri"></span></button>
      <button class="tb" type="button" data-do="back" title="One frame back (Left)">Back</button>
      <button class="tb" type="button" data-do="next" title="One frame forward (Right)">Next</button>
      <span class="tc" data-ref="tc">00:00:00</span>
      <div class="track"><input type="range" min="0" max="1000" step="1" value="0" aria-label="Time"></div>`}
      <button class="tb" type="button" data-do="out" title="Zoom out (-)">Less</button>
      <span class="zoom" data-ref="zoom">x1.0</span>
      <button class="tb" type="button" data-do="in" title="Zoom in (+)">More</button>
      <button class="tb" type="button" data-do="fit" title="Whole picture (0)">Whole picture</button>
      <div class="seg" role="radiogroup" aria-label="How to compare">
        <button type="button" role="radio" data-look="side" aria-checked="false">Side by side</button>
        <button type="button" role="radio" data-look="wipe" aria-checked="true">Wipe</button>
      </div>
    </div>
    <div class="cmp-spots">${spots.length ? '<span class="cr-cap">Go to</span>' + spots.map((spot, i) =>
      `<button class="tb" type="button" data-spot="${i}">${esc(spot.name)}</button>`).join('') : ''}
      <span class="cmp-note">${note || 'Wheel to zoom on a spot, drag to move. Double-click for the whole picture.'}</span></div>`;
  const panesEl = root.querySelector('.cmp-panes');
  const slider = root.querySelector('input[type=range]');
  const tcEl = root.querySelector('[data-ref=tc]'), zoomEl = root.querySelector('[data-ref=zoom]');
  const playBtn = root.querySelector('[data-do=play]');
  const vb = document.createElement(still ? 'img' : 'video'), va = document.createElement(still ? 'img' : 'video');
  for (const v of [vb, va]) { if (still) { v.alt = ''; v.draggable = false; } else { v.muted = true; v.playsInline = true; v.preload = 'auto'; } }
  vb.src = still ? before : fileUrl(before);
  va.src = still ? after : fileUrl(after);
  const view = { z: 1, x: 0, y: 0 };
  let look = 'wipe', wipe = 0.5, playing = false, alive = true, ratio = still ? still.w / still.h : 16 / 9, panes = [], size = { w: 0, h: 0 };
  const length = () => (isFinite(va.duration) && va.duration > 0 ? va.duration : 0);

  function build() {
    panesEl.innerHTML = '';
    if (look === 'side') {
      const left = pane('Before', 'b'), right = pane('After', 'a');
      left.appendChild(vb); right.appendChild(va);
      panes = [left, right];
    } else {
      const one = pane('', '');
      one.classList.add('cmp-wipe');
      one.innerHTML = '<span class="cmp-tag b">Before</span><span class="cmp-tag a">After</span>';
      one.appendChild(vb);
      const wrap = document.createElement('div');
      wrap.className = 'after-wrap';
      wrap.appendChild(va);
      one.appendChild(wrap);
      const divider = document.createElement('div');
      divider.className = 'cmp-divider';
      divider.tabIndex = 0;
      divider.setAttribute('role', 'slider');
      divider.setAttribute('aria-label', 'Wipe: Left and Right move it');
      divider.innerHTML = '<b></b>';
      one.appendChild(divider);
      divider.addEventListener('pointerdown', (event) => {
        event.stopPropagation();
        divider.setPointerCapture(event.pointerId);
        const move = (e) => { const r = one.getBoundingClientRect(); wipe = Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1); paintWipe(); };
        const up = () => { divider.removeEventListener('pointermove', move); divider.removeEventListener('pointerup', up); };
        divider.addEventListener('pointermove', move);
        divider.addEventListener('pointerup', up);
      });
      divider.addEventListener('keydown', (event) => {
        const d = { ArrowLeft: -0.02, ArrowRight: 0.02 }[event.key];
        if (d) { event.preventDefault(); event.stopPropagation(); wipe = Math.min(Math.max(wipe + d * (event.shiftKey ? 5 : 1), 0), 1); paintWipe(); }
      });
      panes = [one];
    }
    panes.forEach(bindPane);
    root.querySelectorAll('[data-look]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.look === look)));
    fit();
  }
  function pane(tag, cls) {
    const el = document.createElement('div');
    el.className = 'cmp-pane';
    if (tag) el.innerHTML = `<span class="cmp-tag ${cls}">${tag}</span>`;
    panesEl.appendChild(el);
    return el;
  }
  function fit() {
    const r = panesEl.getBoundingClientRect();
    const cols = look === 'side' ? 2 : 1;
    const w = Math.max(60, Math.min((r.width - (cols - 1) * 6) / cols, r.height * ratio));
    if (size.w > 0) { const k = w / size.w; view.x *= k; view.y *= k; }  // keep the same spot in view
    size = { w, h: w / ratio };
    panes.forEach((p) => { p.style.width = size.w + 'px'; p.style.height = size.h + 'px'; });
    paint();
  }
  const ro = new ResizeObserver(() => fit());
  ro.observe(panesEl);

  function paint() {
    view.z = Math.min(Math.max(view.z, 1), 16);
    view.x = Math.min(0, Math.max(view.x, size.w * (1 - view.z)));
    view.y = Math.min(0, Math.max(view.y, size.h * (1 - view.z)));
    const t = `translate(${view.x}px,${view.y}px) scale(${view.z})`;
    vb.style.transform = t;
    va.style.transform = t;
    zoomEl.textContent = 'x' + view.z.toFixed(1);
    paintWipe();
    onPaint?.({ panes, size, view });
  }
  function paintWipe() {
    if (look !== 'wipe' || !panes[0]) return;
    const wrap = panes[0].querySelector('.after-wrap'), divider = panes[0].querySelector('.cmp-divider');
    wrap.style.clipPath = `inset(0 0 0 ${(wipe * 100).toFixed(3)}%)`;
    divider.style.left = (wipe * 100).toFixed(3) + '%';
    divider.setAttribute('aria-valuenow', String(Math.round(wipe * 100)));
  }
  function zoomAt(cx, cy, factor) {
    const z = Math.min(Math.max(view.z * factor, 1), 16);
    view.x = cx - (cx - view.x) * z / view.z;
    view.y = cy - (cy - view.y) * z / view.z;
    view.z = z;
    paint();
  }
  function fitWhole() { view.z = 1; view.x = 0; view.y = 0; paint(); }

  function bindPane(el) {
    el.addEventListener('wheel', (event) => {
      event.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(event.clientX - r.left, event.clientY - r.top, event.deltaY < 0 ? 1.25 : 0.8);
    }, { passive: false });
    let grab = null;
    el.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      grab = { x: event.clientX - view.x, y: event.clientY - view.y };
      el.classList.add('drag');
      el.setPointerCapture(event.pointerId);
    });
    el.addEventListener('pointermove', (event) => { if (grab) { view.x = event.clientX - grab.x; view.y = event.clientY - grab.y; paint(); } });
    const drop = () => { grab = null; el.classList.remove('drag'); };
    el.addEventListener('pointerup', drop);
    el.addEventListener('pointercancel', drop);
    el.addEventListener('dblclick', fitWhole);
  }

  function label() {
    const t = va.currentTime || 0;
    tcEl.textContent = timecode(t * fps, fps);
    if (length()) slider.value = Math.round(t / length() * 1000);
  }
  function seek(t) {
    const d = length();
    t = Math.min(Math.max(t, 0), d ? d - 0.001 : 0);
    va.currentTime = t;
    vb.currentTime = isFinite(vb.duration) && vb.duration > 0 ? Math.min(t, vb.duration - 0.001) : t;
    label();
  }
  function pause() { playing = false; va.pause(); vb.pause(); playBtn.innerHTML = '<span class="tri"></span>'; }
  function play() {
    if (length() && va.currentTime >= length() - 0.05) seek(0);
    playing = true;
    playBtn.innerHTML = '<span class="bars"></span>';
    vb.currentTime = va.currentTime;
    va.play().catch(() => {});
    vb.play().catch(() => {});
  }
  const toggle = () => (playing ? pause() : play());
  function tick() {
    if (!alive) return;
    if (playing) {
      if (Math.abs(vb.currentTime - va.currentTime) > 0.06 && !vb.ended) vb.currentTime = va.currentTime;
      if (va.ended) pause();
      label();
    }
    requestAnimationFrame(tick);
  }
  if (!still) va.addEventListener('loadedmetadata', () => {
    if (va.videoWidth && va.videoHeight) ratio = va.videoWidth / va.videoHeight;
    fit();
    label();
  });
  slider?.addEventListener('input', () => { pause(); seek(slider.value / 1000 * length()); });
  root.querySelector('.cmp-bar').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const what = button.dataset.do;
    if (button.dataset.look) { look = button.dataset.look; build(); return; }
    if (what === 'play') toggle();
    else if (what === 'back') { pause(); seek(va.currentTime - 1 / fps); }
    else if (what === 'next') { pause(); seek(va.currentTime + 1 / fps); }
    else if (what === 'in') zoomAt(size.w / 2, size.h / 2, 1.5);
    else if (what === 'out') zoomAt(size.w / 2, size.h / 2, 1 / 1.5);
    else if (what === 'fit') fitWhole();
  });
  root.querySelectorAll('[data-spot]').forEach((button) => {
    button.addEventListener('click', () => {
      const spot = spots[Number(button.dataset.spot)];
      const now = length() ? va.currentTime / length() : 0;
      const at = spot.points.reduce((best, p) => (Math.abs(p[0] - now) < Math.abs(best[0] - now) ? p : best), spot.points[0]);
      view.z = Math.min(Math.max(0.6 / Math.max(spot.width, 0.01), 1), 16);
      view.x = size.w / 2 - at[1] * size.w * view.z;
      view.y = size.h / 2 - at[2] * size.h * view.z;
      paint();
    });
  });

  build();
  if (at) { view.z = at.z; view.x = size.w * (.5 - at.x * at.z); view.y = size.h * (.5 - at.y * at.z); paint(); }   // start close by
  if (still) {
    return {
      zoom(f) { zoomAt(size.w / 2, size.h / 2, f); },
      fitWhole,
      flip() { look = look === 'wipe' ? 'side' : 'wipe'; build(); },
      paint,
      say(text) { root.querySelector('[data-ref=say]').textContent = text; },
      show(next) {   // the same place and zoom stay on screen, so one change after another can be judged
        vb.src = next.before; va.src = next.after;
        if (Math.abs(ratio - next.w / next.h) > .001) { ratio = next.w / next.h; fit(); }
      },
      destroy() { alive = false; ro.disconnect(); root.innerHTML = ''; },
    };
  }
  requestAnimationFrame(tick);

  return {
    toggle, pause,
    step(d) { pause(); seek(va.currentTime + d / fps); },
    zoom(f) { zoomAt(size.w / 2, size.h / 2, f); },
    fitWhole,
    flip() { look = look === 'wipe' ? 'side' : 'wipe'; build(); },
    destroy() { alive = false; pause(); ro.disconnect(); va.removeAttribute('src'); vb.removeAttribute('src'); va.load(); vb.load(); root.innerHTML = ''; },
  };
}
