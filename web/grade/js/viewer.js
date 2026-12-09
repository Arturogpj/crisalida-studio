// viewer.js: the picture. Sizes the engine's canvas, keeps the view (wipe, side by side, after, before; fit or a zoom),
// zooms at the pointer, pans by dragging, and draws the wipe line: a 1 px gold line with a wide invisible grab area that
// stays on screen and can be grabbed at any zoom. Also gives the panels picture coordinates and a colour picker.
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const GRAB = 14;            // half width of the wipe line's grab area, CSS px
const ZMAX = 32;

export function createViewer(store, { stage, canvas, overlay, wipe, tagBefore, tagAfter, zoomLabel, onDraw }) {
  const view = store.view;   // {mode, split, zoom, cx, cy, matte}
  let wipeAt = 0.5;          // where the line sits across the visible part of the picture (0..1): it stays put on screen
  let unitK = 0;             // CSS px of picture width per zoom unit, measured from the engine
  let picker = null, lastMode = 'wipe', raf = 0, cssW = 1, cssH = 1;

  const engine = () => store.engine;
  const work = () => (store.clip && store.clip.work) || null;
  const dpr = () => window.devicePixelRatio || 1;

  // ---------- geometry
  /** Where the (after) picture sits in canvas CSS px; plus .before in side by side. Engine first, our own guess if not. */
  function rect() {
    const E = engine();
    if (E && typeof E.imageRect === 'function') {
      try { const r = E.imageRect(); if (r && r.w > 0 && r.h > 0) return r; } catch (_) { /* fall through */ }
    }
    const W = work();
    if (!W) return { x: 0, y: 0, w: cssW, h: cssH };
    const s = Math.min(cssW / W.width, cssH / W.height);
    return { x: (cssW - W.width * s) / 2, y: (cssH - W.height * s) / 2, w: W.width * s, h: W.height * s };
  }
  function paneW() { return view.mode === 'side' ? cssW / 2 : cssW; }
  function fitWidth() {
    const W = work(); if (!W) return cssW;
    return Math.min(paneW() / W.width, cssH / W.height) * W.width;
  }
  function zoomNumber() {
    if (view.zoom !== 'fit') return view.zoom;
    const W = work(), k = unitK || (W ? W.width / dpr() : 1);
    return rect().w / k;
  }
  function measure() {
    if (view.zoom === 'fit') return;
    const r = rect();
    if (r.w > 0) unitK = r.w / view.zoom;
  }

  function push(part) {
    Object.assign(view, part);
    const E = engine();
    if (E && typeof E.setView === 'function') { try { E.setView(part); } catch (e) { console.error(e); } }
  }
  function clampCentre() {
    if (view.zoom === 'fit') { view.cx = 0.5; view.cy = 0.5; return; }
    const r = rect(), pw = paneW();
    const hx = r.w > pw ? pw / 2 / r.w : 0.5, hy = r.h > cssH ? cssH / 2 / r.h : 0.5;
    view.cx = clamp(view.cx, hx, 1 - hx);
    view.cy = clamp(view.cy, hy, 1 - hy);
  }
  /** Keep the wipe line where the user put it on screen: turn its screen place into the engine's split. */
  function syncSplit() {
    if (view.mode !== 'wipe') return;
    const r = rect(), a = Math.max(r.x, 0), b = Math.min(r.x + r.w, cssW);
    if (b <= a) return;
    const x = a + wipeAt * (b - a), split = clamp((x - r.x) / r.w, 0, 1);
    if (Math.abs(split - view.split) > 1e-5) push({ split });
  }

  // ---------- drawing
  function request() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }
  function draw() {
    syncSplit();
    if (onDraw) onDraw();
    place();
  }
  /** The wipe line and the Before / After tags follow the picture. */
  function place() {
    const has = !!(store.clip && engine()), plain = !view.show || view.show === 'picture';   // Depth and Selection fill the whole picture
    const r = rect();
    const top = Math.max(r.y, 0), bottom = Math.min(r.y + r.h, cssH);
    if (!plain) { wipe.hidden = true; tagBefore.hidden = true; tagAfter.hidden = true; }
    else if (has && view.mode === 'wipe' && bottom > top) {
      const a = Math.max(r.x, 0), b = Math.min(r.x + r.w, cssW), x = a + wipeAt * (b - a);
      wipe.hidden = false;
      wipe.style.transform = `translate(${Math.round(x * dpr()) / dpr()}px, ${top}px)`;
      wipe.style.height = (bottom - top) + 'px';
      wipe.setAttribute('aria-valuenow', String(Math.round(view.split * 100)));
      tag(tagBefore, a + 12, top + 12, 'left');
      tag(tagAfter, b - 12, top + 12, 'right');
    } else {
      wipe.hidden = true;
      if (has && view.mode === 'side' && r.before) {
        tag(tagBefore, Math.max(r.before.x, 0) + 12, Math.max(r.before.y, 0) + 12, 'left');
        tag(tagAfter, Math.min(r.x + r.w, cssW) - 12, top + 12, 'right');
      } else if (has && view.mode === 'before') {
        tag(tagBefore, Math.max(r.x, 0) + 12, top + 12, 'left'); tagAfter.hidden = true;
      } else { tagBefore.hidden = true; tagAfter.hidden = true; }
    }
    stage.classList.toggle('zoomed', view.zoom !== 'fit');
    if (zoomLabel) zoomLabel.textContent = store.clip && view.zoom !== 'fit' && view.zoom !== 1 && view.zoom !== 2 ? Math.round(view.zoom * 100) + '%' : '';
    store.emit('view', view);
  }
  function tag(el, x, y, side) {
    el.hidden = false;
    el.style.top = y + 'px';
    if (side === 'left') { el.style.left = x + 'px'; el.style.right = 'auto'; } else { el.style.right = (cssW - x) + 'px'; el.style.left = 'auto'; }
  }

  // ---------- size
  function resize() {
    const b = stage.getBoundingClientRect();
    cssW = Math.max(1, b.width); cssH = Math.max(1, b.height);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    const w = Math.max(1, Math.round(cssW * dpr())), h = Math.max(1, Math.round(cssH * dpr()));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    clampCentre();
    if (engine()) push({ cx: view.cx, cy: view.cy });
    request();
  }
  new ResizeObserver(resize).observe(stage);

  // ---------- zoom and pan
  function setZoom(z, at) {
    const E = engine(); if (!E || !store.clip) return;
    const fitW = fitWidth(), r0 = rect(), z0 = zoomNumber();
    const k = unitK || (z0 > 0 ? r0.w / z0 : 1), zFit = fitW / k;
    if (z !== 'fit') z = clamp(z, Math.min(zFit, 1), ZMAX);
    if (z === 'fit' || z <= zFit * 1.0005) { push({ zoom: 'fit', cx: 0.5, cy: 0.5 }); request(); return; }
    // the picture point under the pointer (or the centre) must stay under it
    const px = at ? at.x : (view.mode === 'side' ? r0.x + r0.w / 2 : cssW / 2), py = at ? at.y : cssH / 2;
    let src = r0;
    if (at && r0.before && px < r0.x) src = r0.before;
    const u = clamp((px - src.x) / src.w, 0, 1), v = clamp((py - src.y) / src.h, 0, 1);
    push({ zoom: z });
    measure();
    let r1 = rect(); if (src === r0.before && r1.before) r1 = r1.before;
    view.cx += (r1.x + u * r1.w - px) / r1.w;
    view.cy += (r1.y + v * r1.h - py) / r1.h;
    clampCentre();
    push({ cx: view.cx, cy: view.cy });
    request();
  }
  /** A layer inside the stage with data-modal acts like a dialog: the picture ignores what starts inside it. */
  const inModal = (e) => !!(e && e.target && e.target.closest && e.target.closest('[data-modal]'));
  function local(e) { const b = canvas.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; }

  stage.addEventListener('wheel', (e) => {
    if (!store.clip || !engine() || e.target.closest('.empty') || inModal(e)) return;
    e.preventDefault();
    const f = Math.pow(1.0018, -clamp(e.deltaY * (e.deltaMode === 1 ? 33 : 1), -300, 300));
    setZoom(zoomNumber() * f, local(e));
  }, { passive: false });

  // the wipe line takes its own pointer: it can be grabbed whatever the zoom
  function dragWipe(e, el) {
    e.preventDefault(); e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    stage.classList.add('wiping');
    const move = (ev) => {
      const p = local(ev), r = rect(), a = Math.max(r.x, 0), b = Math.min(r.x + r.w, cssW);
      if (b > a) { wipeAt = clamp((p.x - a) / (b - a), 0, 1); request(); }
    };
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); stage.classList.remove('wiping'); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    move(e);
  }
  wipe.addEventListener('pointerdown', (e) => { if (e.button === 0 && !inModal(e)) dragWipe(e, wipe); });
  wipe.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    wipeAt = clamp(wipeAt + d * (e.shiftKey ? 5 : 1), 0, 1); request();
  });

  // the picture itself: pick a colour, pan when zoomed, or (at fit, in wipe) move the line to where you press
  const hit = stage.querySelector('.hit');
  hit.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !store.clip || !engine() || inModal(e)) return;
    if (picker) { e.preventDefault(); const fn = picker; cancelPick(); doPick(fn, e); return; }
    const p = local(e), r = rect();
    if (view.mode === 'wipe' && (!view.show || view.show === 'picture')) {
      const a = Math.max(r.x, 0), b = Math.min(r.x + r.w, cssW), x = a + wipeAt * (b - a);
      if (Math.abs(p.x - x) <= GRAB) { dragWipe(e, hit); return; }
      if (view.zoom === 'fit') {
        // at fit there is nothing to pan: a drag anywhere moves the line (a plain click does nothing)
        const start = e;
        const wait = (ev) => { if (Math.abs(ev.clientX - start.clientX) + Math.abs(ev.clientY - start.clientY) > 4) { off(); dragWipe(ev, hit); } };
        const off = () => { hit.removeEventListener('pointermove', wait); hit.removeEventListener('pointerup', off); hit.removeEventListener('pointercancel', off); };
        hit.setPointerCapture(e.pointerId);
        hit.addEventListener('pointermove', wait); hit.addEventListener('pointerup', off); hit.addEventListener('pointercancel', off);
        return;
      }
    }
    if (view.zoom === 'fit') return;
    e.preventDefault();
    hit.setPointerCapture(e.pointerId);
    stage.classList.add('panning');
    let last = p;
    const move = (ev) => {
      const q = local(ev), rr = rect();
      view.cx -= (q.x - last.x) / rr.w; view.cy -= (q.y - last.y) / rr.h; last = q;
      clampCentre(); push({ cx: view.cx, cy: view.cy }); request();
    };
    const up = () => { hit.removeEventListener('pointermove', move); hit.removeEventListener('pointerup', up); hit.removeEventListener('pointercancel', up); stage.classList.remove('panning'); };
    hit.addEventListener('pointermove', move); hit.addEventListener('pointerup', up); hit.addEventListener('pointercancel', up);
  });
  hit.addEventListener('pointermove', (e) => {
    if (!store.clip || picker || e.buttons) return;
    let near = false;
    if (view.mode === 'wipe') {
      const p = local(e), r = rect(), a = Math.max(r.x, 0), b = Math.min(r.x + r.w, cssW);
      near = Math.abs(p.x - (a + wipeAt * (b - a))) <= GRAB || view.zoom === 'fit';
    }
    hit.style.cursor = near ? 'ew-resize' : view.zoom !== 'fit' ? 'grab' : 'default';
  });
  hit.addEventListener('dblclick', (e) => { if (store.clip && !inModal(e)) setZoom('fit'); });

  // ---------- picture coordinates and the colour picker (for the panels)
  function toPicture(clientX, clientY) {
    const b = canvas.getBoundingClientRect(), x = clientX - b.left, y = clientY - b.top, r = rect();
    for (const q of [r, r.before]) {
      if (!q) continue;
      if (x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h) return { x: (x - q.x) / q.w, y: (y - q.y) / q.h };
    }
    return null;
  }
  function fromPicture(x, y) { const r = rect(); return { x: r.x + x * r.w, y: r.y + y * r.h }; }
  let probe = null;
  function sourceRGB(x, y) {
    const el = store.clip && store.clip.el; if (!el) return null;
    const w = el.videoWidth || el.naturalWidth || el.width, h = el.videoHeight || el.naturalHeight || el.height;
    if (!w || !h) return null;
    const W = Math.min(512, w), H = Math.max(1, Math.round(W * h / w));
    probe = probe || document.createElement('canvas');
    probe.width = W; probe.height = H;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    try {
      ctx.drawImage(el, 0, 0, W, H);
      const px = clamp(Math.round(x * W) - 1, 0, W - 3), py = clamp(Math.round(y * H) - 1, 0, H - 3);
      const d = ctx.getImageData(px, py, 3, 3).data, rgb = [0, 0, 0];
      for (let i = 0; i < 9; i++) for (let c = 0; c < 3; c++) rgb[c] += d[i * 4 + c] / 9;
      return rgb.map(Math.round);
    } catch (_) { return null; }
  }
  function doPick(fn, e) {
    const p = toPicture(e.clientX, e.clientY);
    if (!p) { store.say('That was outside the picture.'); return; }
    try { fn({ x: p.x, y: p.y, rgb: sourceRGB(p.x, p.y) }); } catch (err) { console.error(err); }
  }
  function cancelPick() { picker = null; stage.classList.remove('picking'); hit.style.cursor = ''; }
  function pick(fn) {
    picker = fn; stage.classList.add('picking'); hit.style.cursor = 'crosshair';
    return () => { if (picker === fn) cancelPick(); };
  }

  // ---------- the store's view methods
  store.canvas = canvas;
  store.overlay = overlay;
  store.toPicture = toPicture;
  store.fromPicture = fromPicture;
  store.pick = pick;
  store.setView = (part) => {
    const p = Object.assign({}, part);
    if ('mode' in p && p.mode !== view.mode) { if (p.mode !== 'before') lastMode = p.mode; }
    push(p);
    if ('zoom' in p || 'mode' in p) { clampCentre(); push({ cx: view.cx, cy: view.cy }); }
    request();
  };
  store.requestRender = request;

  return {
    request, resize, rect, toPicture, fromPicture, cancelPick,
    get picking() { return !!picker; },
    /** After a new source: back to fit, line in the middle. */
    reset() { wipeAt = 0.5; unitK = 0; push({ zoom: 'fit', cx: 0.5, cy: 0.5, split: 0.5, matte: -1 }); request(); },
    /** Push the whole view again (a new engine). */
    pushAll() { push(Object.assign({}, view)); },
    setMode(mode) { store.setView({ mode }); },
    /** B: before, and back to the view you were in. */
    flip() { store.setView({ mode: view.mode === 'before' ? (lastMode === 'before' ? 'wipe' : lastMode) : 'before' }); },
    zoom(z) { setZoom(z); },
    zoomBy(f) { setZoom(zoomNumber() * f); },
    get wipeAt() { return wipeAt; },
    set wipeAt(v) { wipeAt = clamp(v, 0, 1); request(); },
  };
}
