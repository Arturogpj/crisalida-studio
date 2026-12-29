// Morpho · the stage: the frame, large, with the squares and the things drawn over it as hairlines.
import { frameUrl, fileUrl } from './api.js';
import { areaBox, thingCentre, timecode, esc } from './geometry.js';

const $ = (id) => document.getElementById(id);

export function initStage(state, hooks) {
  const stageEl = $('stage'), pic = $('pic'), img = $('frameImg'), vid = $('playVid'), overlay = $('overlay');
  const range = $('frameRange'), tc = $('timecode'), frameLabel = $('frameLabel'), playBtn = $('playBtn'), keyTicks = $('keyTicks');
  let fit = { w: 0, h: 0 }, wanted = null, playing = false, raf = 0, drag = null, lastShown = '';

  // ---- size: the picture keeps the clip's shape and fills the stage ----
  function layout() {
    const info = state.clipInfo;
    if (!info) return;
    const box = stageEl.getBoundingClientRect();
    const ar = info.w / info.h;
    const w = Math.max(80, Math.min(box.width, box.height * ar));
    fit = { w: Math.round(w), h: Math.round(w / ar) };
    pic.style.width = fit.w + 'px';
    pic.style.height = fit.h + 'px';
    loadFrame();
    drawOverlay();
    hooks.onShown?.(state.frame);
  }
  new ResizeObserver(() => layout()).observe(stageEl);

  // ---- the frame picture ----
  function frameWidth() {
    const px = fit.w * (window.devicePixelRatio || 1);
    return Math.min(1920, Math.max(320, Math.ceil(px / 320) * 320));
  }
  function loadFrame() {
    if (!state.clip || playing) return;
    const url = frameUrl(state.clip, state.frame, frameWidth());
    if (url === lastShown || url === wanted) return;
    wanted = url;
    const next = new Image();
    next.onload = () => { if (wanted === url) { img.src = url; lastShown = url; wanted = null; } };
    next.onerror = () => { if (wanted === url) wanted = null; };
    next.src = url;
  }

  function setFrame(n, { quiet = false } = {}) {
    const last = Math.max((state.frames || 1) - 1, 0);
    state.frame = Math.min(Math.max(Math.round(n), 0), last);
    range.value = state.frame;
    showTime();
    loadFrame();
    drawOverlay();
    hooks.onShown?.(state.frame);
    if (!quiet) hooks.onFrame?.(state.frame);
  }

  function showTime() {
    const fps = state.clipInfo?.fps || 24;
    tc.textContent = timecode(state.frame, fps);
    frameLabel.textContent = `frame ${state.frame} / ${Math.max((state.frames || 1) - 1, 0)}`;
  }

  range.addEventListener('input', () => { pause(); setFrame(Number(range.value)); });

  // ---- play the clip itself (with its sound), boxes follow ----
  function play() {
    if (!state.clip || playing) return;
    hooks.onPlay?.();
    const fps = state.clipInfo.fps || 24;
    const src = fileUrl(state.clip);
    if (vid.dataset.src !== src) { vid.src = src; vid.dataset.src = src; }
    vid.hidden = false;
    playing = true;
    playBtn.innerHTML = '<span class="bars"></span>';
    playBtn.setAttribute('aria-label', 'Pause (Space)');
    const start = state.frame >= (state.frames - 1) ? 0 : state.frame;
    vid.currentTime = (start + 0.5) / fps;
    vid.play().catch(() => pause());
    const exact = !!vid.requestVideoFrameCallback;                                    // tells which picture is really on screen, so the face net never runs ahead of the face
    const watch = () => vid.requestVideoFrameCallback((_, shown) => { if (!playing) return; hooks.onShown?.(Math.round(shown.mediaTime * fps)); watch(); });
    if (exact) watch();
    const tick = () => {
      if (!playing) return;
      const n = Math.floor(vid.currentTime * fps);
      if (n >= state.frames - 1 || vid.ended) { pause(); setFrame(state.frames - 1); return; }
      if (n !== state.frame) { state.frame = n; range.value = n; showTime(); drawOverlay(); if (!exact) hooks.onShown?.(n); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  }
  function pause() {
    if (!playing) return;
    playing = false;
    cancelAnimationFrame(raf);
    vid.pause();
    playBtn.innerHTML = '<span class="tri"></span>';
    playBtn.setAttribute('aria-label', 'Play (Space)');
    const n = state.frame;
    lastShown = '';
    img.onload = () => { vid.hidden = true; img.onload = null; };
    setFrame(n);
    setTimeout(() => { vid.hidden = true; }, 600);
  }
  const toggle = () => (playing ? pause() : play());
  playBtn.addEventListener('click', toggle);

  // ---- overlay ----
  const pct = (v) => (v * 100).toFixed(4) + '%';

  function drawOverlay() {
    const info = state.clipInfo, notes = state.notes, lay = state.layout;
    if (!info || !notes) { overlay.innerHTML = ''; return; }
    if (state.noBoxes) { overlay.className = 'overlay no-boxes'; overlay.innerHTML = ''; keyTicks.innerHTML = ''; return; }   // TaoMate: nothing is marked in the picture
    const squaresOn = state.mode !== 'objects';
    overlay.className = 'overlay ' + (!squaresOn || !state.showSquares ? 'no-squares ' : '') +
      (state.pick === 'squares' && squaresOn ? 'pick-squares' : 'pick-things dim-squares');
    let html = '';
    if (squaresOn && lay) {
      const cols = lay.col_cores, rows = lay.row_cores;
      cols.slice(0, -1).forEach(([, end]) => { html += `<i class="sq-line v" style="left:${pct(end)}"></i>`; });
      rows.slice(0, -1).forEach(([, end]) => { html += `<i class="sq-line h" style="top:${pct(end)}"></i>`; });
      rows.forEach(([y0, y1], row) => cols.forEach(([x0, x1], col) => {
        const words = (notes.squares[`${col},${row}`] || '').trim();
        const on = state.sel?.kind === 'square' && state.sel.col === col && state.sel.row === row;
        html += `<div class="sq${on ? ' on' : ''}" style="left:${pct(x0)};top:${pct(y0)};width:${pct(x1 - x0)};height:${pct(y1 - y0)}">` +
          `<span class="n">${row * cols.length + col + 1}</span>${words ? `<span class="w">${esc(words)}</span>` : ''}</div>`;
      }));
    }
    for (const thing of notes.things) {
      const [x0, y0, bw, bh] = areaBox(info.w, info.h, ...thingCentre(thing, state.frame), thing.size);
      const on = state.sel?.kind === 'thing' && state.sel.id === thing.id;
      const key = thing.moves && Object.prototype.hasOwnProperty.call(thing.keys, String(state.frame));
      html += `<div class="box${on ? ' on' : ''}" data-id="${esc(thing.id)}" tabindex="0" role="button" aria-label="${esc(thing.name)}: drag to move, arrow keys to nudge"` +
        ` style="left:${pct(x0 / info.w)};top:${pct(y0 / info.h)};width:${pct(bw / info.w)};height:${pct(bh / info.h)}">` +
        `<span class="lab">${esc(thing.name)}</span>${key ? '<i class="key"></i>' : ''}<span class="grip" data-grip="1"></span></div>`;
    }
    overlay.innerHTML = html;
    drawKeyTicks();
  }

  function drawKeyTicks() {
    const thing = state.sel?.kind === 'thing' ? state.notes?.things.find((t) => t.id === state.sel.id) : null;
    const last = Math.max((state.frames || 1) - 1, 1);
    keyTicks.innerHTML = thing && thing.moves
      ? Object.keys(thing.keys).map(Number).filter((f) => f <= last).map((f) => `<i style="left:${pct(f / last)}"></i>`).join('')
      : '';
  }

  // ---- pointer: place, move and resize boxes; pick squares ----
  function toSource(event) {
    const r = overlay.getBoundingClientRect();
    const info = state.clipInfo;
    const x = Math.min(Math.max((event.clientX - r.left) / r.width, 0), 1);
    const y = Math.min(Math.max((event.clientY - r.top) / r.height, 0), 1);
    return { sx: x * info.w, sy: y * info.h, x, y };
  }
  function squareAt(x, y) {
    const lay = state.layout;
    const col = lay.col_cores.findIndex(([a, b]) => x >= a && x <= b);
    const row = lay.row_cores.findIndex(([a, b]) => y >= a && y <= b);
    return { col: Math.max(col, 0), row: Math.max(row, 0) };
  }

  overlay.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !state.clipInfo || state.noBoxes) return;
    pause();
    const boxEl = event.target.closest('.box');
    const at = toSource(event);
    if (boxEl) {
      const thing = state.notes.things.find((t) => t.id === boxEl.dataset.id);
      if (!thing) return;
      hooks.selectThing(thing.id, { quiet: true });
      const [cx, cy] = thingCentre(thing, state.frame);
      drag = { kind: event.target.dataset.grip ? 'size' : 'move', thing, start: at, centre: [cx, cy], size: thing.size, moved: false };
      overlay.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (state.mode !== 'objects' && state.pick === 'squares' && state.layout) {
      const { col, row } = squareAt(at.x, at.y);
      hooks.selectSquare(col, row);
      return;
    }
    hooks.placeThing([at.sx, at.sy]);
  });
  overlay.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const at = toSource(event), info = state.clipInfo;
    if (Math.abs(at.sx - drag.start.sx) + Math.abs(at.sy - drag.start.sy) > 2) drag.moved = true;
    if (!drag.moved) return;
    if (drag.kind === 'move') {
      hooks.moveThing(drag.thing, [drag.centre[0] + at.sx - drag.start.sx, drag.centre[1] + at.sy - drag.start.sy], { live: true });
    } else {
      const size = Math.min(Math.max((2 * Math.abs(at.sx - drag.centre[0])) / info.w, 0.08), 0.6);
      drag.thing.size = Math.round(size * 100) / 100;
      hooks.thingChanged(drag.thing, { live: true });
    }
    drawOverlay();
  });
  const end = () => {
    if (!drag) return;
    const done = drag;
    drag = null;
    if (done.moved) hooks.thingChanged(done.thing, { live: false });
    else hooks.selectThing(done.thing.id);
  };
  overlay.addEventListener('pointerup', end);
  overlay.addEventListener('pointercancel', end);

  overlay.addEventListener('keydown', (event) => {
    const boxEl = event.target.closest?.('.box');
    if (!boxEl) return;
    const thing = state.notes.things.find((t) => t.id === boxEl.dataset.id);
    const step = (event.shiftKey ? 0.05 : 0.01);
    const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (thing && moves) {
      event.preventDefault();
      event.stopPropagation();
      const [cx, cy] = thingCentre(thing, state.frame);
      hooks.moveThing(thing, [cx + moves[0] * step * state.clipInfo.w, cy + moves[1] * step * state.clipInfo.w], { live: false });
      drawOverlay();
      overlay.querySelector(`.box[data-id="${CSS.escape(thing.id)}"]`)?.focus();
    } else if (thing && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.stopPropagation();
      hooks.selectThing(thing.id);
    }
  });

  function setClip() {
    pause();
    vid.removeAttribute('src');
    vid.dataset.src = '';
    lastShown = '';
    range.max = Math.max((state.frames || 1) - 1, 1);
    layout();
    setFrame(state.frame, { quiet: true });
  }

  return { layout, setFrame, setClip, drawOverlay, play, pause, toggle, get playing() { return playing; } };
}
