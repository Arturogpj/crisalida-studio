/* Crisálida Pictures · the butterfly help
   One component for the hub and every tool.

     <script type="module" src="../shared/help.js"></script>
     <crisalida-help tool="script"></crisalida-help>

   Attributes
     tool     script | score | refine | hub       which help file to show (shared/help/<tool>.json)
     corner   br (default) | bl | tr | tl          where the floating butterfly sits
     inline                                        sit in the page flow instead of floating (for a top bar)
     size     width of the butterfly in px          default 46 floating, 30 inline
   Nudge the floating position from the host page with --cr-help-x / --cr-help-y on the element.

   Two ways in, fed by the same help file:
     The fan    Point at the butterfly (or click it, or reach it with Tab). Its topics fan out. Click a topic and its
                entries fan out. Point at an entry and its short answer shows. "More" on the answer, or a click on the
                entry, opens the panel at that entry. Esc steps back; a click anywhere else closes it.
                It opens toward the middle of the window, so it works from any corner and from a top bar.
                With no room for it (a narrow or low window) the butterfly opens the panel instead.
                While the mouse travels from an entry to its answer, the entries it crosses do not take over (_aiming).
     The panel  The long version: Start, Guide, Keys, Command line, Studio, with a search box. F1 opens and closes it,
                Esc closes it, and the last topic of the fan ("Full guide") opens it. Coming from "More", the entry sits
                first under the tabs, marked with a gold line.

   What the fan reads from shared/help/<tool>.json (all optional, the Guide's own text is the fallback):
     topics[].label          short name on the fan (default: the topic's title). Keep it to about 12 letters.
     topics[].items[].label  short name on the fan (default: the entry's title). Keep it to about 24 letters.
     topics[].items[].short  the short answer (default: the first sentence or two of the entry's text)

   From code: el.open('keys'), el.close(), el.toggle(), el.more(topic, entry).
   Everything lives in a shadow root, so the host app's styles and this help never touch each other. */

const BASE = new URL('./', import.meta.url).href;
const cache = new Map();
const getJSON = (url) => {
  if (!cache.has(url)) cache.set(url, fetch(url, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return cache.get(url);
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/* tiny inline formatting for help text: **strong** and `code` */
const rich = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>');

function ensureFonts() {
  if (document.querySelector('link[data-crisalida-fonts]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet'; link.href = BASE + 'fonts.css'; link.dataset.crisalidaFonts = '1';
  document.head.appendChild(link);
}

const CSS = `
:host { --gold:#C9A55A; --gold-hi:#F1DFA6; --ivory:#EDE6D6; --ui:'Author','Space Grotesk',system-ui,sans-serif; --display:'Bonny','Boska',Georgia,serif; --mono:'Courier Prime','Courier New',monospace;
  position: fixed; z-index: 2147483000; right: var(--cr-help-x, 22px); bottom: var(--cr-help-y, 22px); }
:host([corner="bl"]) { right: auto; left: var(--cr-help-x, 22px); }
:host([corner="tr"]) { bottom: auto; top: var(--cr-help-y, 22px); }
:host([corner="tl"]) { right: auto; bottom: auto; left: var(--cr-help-x, 22px); top: var(--cr-help-y, 22px); }
:host([inline]) { position: static; display: inline-flex; vertical-align: middle; }
/* in a top bar it belongs to that bar: a full-screen editor opened over the page covers it (inside a flex bar a z-index counts
   even without a position, and the butterfly used to sit on top of the editor's own buttons). Its fan and panel still rise above all. */
:host([inline]:not([open]):not([fan])) { z-index: auto; }
* { box-sizing: border-box; }

.fly { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 12px; -webkit-tap-highlight-color: transparent; }
.fly:focus-visible { outline: 1px solid var(--gold); outline-offset: 6px; }
.wings { position: relative; display: block; width: var(--w, 46px); aspect-ratio: 400 / 361; filter: drop-shadow(0 3px 10px rgba(0,0,0,.6)); opacity: .9; transition: opacity .3s ease, transform .5s cubic-bezier(.16,1,.3,1); animation: drift 7s ease-in-out infinite; }
.wings i { position: absolute; top: 0; bottom: 0; width: 50%; background: var(--mark) no-repeat; background-size: 200% 100%; animation: flap 2.8s ease-in-out infinite; }
.wings .l { left: 0; background-position: 0 0; transform-origin: 100% 50%; }
.wings .r { right: 0; background-position: 100% 0; transform-origin: 0 50%; }
.fly:hover .wings, .fly:focus-visible .wings { opacity: 1; transform: scale(1.06); }
.fly:hover .wings i { animation-duration: .9s; }
.tag { font: 400 10px/1 var(--ui); letter-spacing: .34em; text-transform: uppercase; color: var(--ivory); opacity: 0; transform: translateX(6px); transition: opacity .3s ease, transform .4s cubic-bezier(.16,1,.3,1); pointer-events: none; white-space: nowrap; text-shadow: 0 1px 8px #000; order: -1; }
:host([corner="bl"]) .tag, :host([corner="tl"]) .tag { order: 1; transform: translateX(-6px); }
.fly:hover .tag, .fly:focus-visible .tag { opacity: .85; transform: none; }
@media (hover: none) { .tag { opacity: .85; transform: none; } }   /* touch has no hover: the word stays visible */
:host([inline]) .fly { gap: 9px; }
:host([inline]) .tag { opacity: .62; transform: none; font-size: 9.5px; letter-spacing: .3em; text-shadow: none; }   /* in a top bar the word stays, so the help butterfly is never mistaken for the logo */
:host([inline]) .fly:hover .tag, :host([inline]) .fly:focus-visible .tag { opacity: 1; }
:host([open]) .fly { visibility: hidden; }
@keyframes flap { 0%, 46%, 100% { transform: scaleX(1); } 14% { transform: scaleX(.55); } 30% { transform: scaleX(.95); } }
@keyframes drift { 0% { transform: translate(0,0) rotate(0); } 25% { transform: translate(3%,-4%) rotate(3deg); } 50% { transform: translate(0,-1.5%) rotate(0); } 75% { transform: translate(-3%,-4.5%) rotate(-3deg); } 100% { transform: translate(0,0) rotate(0); } }

.scrim { position: fixed; inset: 0; background: rgba(0,0,0,.6); opacity: 0; pointer-events: none; transition: opacity .35s ease; }
.panel { position: fixed; top: 0; right: 0; bottom: 0; width: min(470px, 100vw); display: flex; flex-direction: column; background: #050505; color: var(--ivory); border-left: 1px solid rgba(201,165,90,.32);
  transform: translateX(102%); transition: transform .55s cubic-bezier(.16,1,.3,1); font: 300 15px/1.6 var(--ui); box-shadow: -40px 0 80px -30px #000; }
:host([open]) .scrim { opacity: 1; pointer-events: auto; }
:host([open]) .panel { transform: none; }

.head { position: relative; flex: none; height: 178px; overflow: hidden; background: #000; }
.head img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 28%; opacity: .5; }
.head::after { content: ''; position: absolute; inset: 0; background: linear-gradient(to bottom, rgba(5,5,5,.25), rgba(5,5,5,.1) 40%, #050505 100%); }
.head .txt { position: absolute; left: 30px; right: 60px; bottom: 16px; z-index: 1; }
.head .role { font: 400 10px/1 var(--ui); letter-spacing: .38em; text-transform: uppercase; color: var(--gold); margin-bottom: 10px; }
.head .name { font: 400 54px/.86 var(--display); letter-spacing: -.02em; text-transform: uppercase; }
.x { all: unset; position: absolute; z-index: 2; top: 14px; right: 16px; width: 36px; height: 36px; display: grid; place-items: center; cursor: pointer; color: var(--ivory); opacity: .7; font: 300 22px/1 var(--ui); }
.x:hover, .x:focus-visible { opacity: 1; color: var(--gold-hi); }

.find { flex: none; padding: 6px 30px 0; }
.find input { all: unset; display: block; width: 100%; padding: 10px 0; font: 400 14px/1.2 var(--mono); color: var(--ivory); border-bottom: 1px solid rgba(237,230,214,.2); }
.find input::placeholder { color: rgba(237,230,214,.4); }
.find input:focus { border-bottom-color: var(--gold); }

.tabs { flex: none; display: flex; gap: 22px; padding: 18px 30px 0; overflow-x: auto; scrollbar-width: none; }
.tabs button { all: unset; position: relative; cursor: pointer; padding-bottom: 10px; font: 400 10.5px/1 var(--ui); letter-spacing: .3em; text-transform: uppercase; color: var(--ivory); opacity: .55; white-space: nowrap; transition: opacity .25s ease; }
.tabs button:hover, .tabs button:focus-visible { opacity: 1; }
.tabs button[aria-selected="true"] { opacity: 1; }
.tabs button[aria-selected="true"]::after { content: ''; position: absolute; left: 0; right: .3em; bottom: 0; height: 1px; background: var(--gold); }

.body { flex: 1; overflow-y: auto; padding: 22px 30px 30px; scrollbar-width: thin; scrollbar-color: #2a2a28 transparent; }
.lead { font: 300 17px/1.5 var(--ui); color: rgba(237,230,214,.9); margin: 0 0 22px; }
h3 { font: 400 10.5px/1 var(--ui); letter-spacing: .34em; text-transform: uppercase; color: var(--gold); margin: 28px 0 12px; }
h3:first-child { margin-top: 0; }
.item { padding: 13px 0; border-top: 1px solid rgba(237,230,214,.1); }
.item:first-of-type { border-top: 0; padding-top: 2px; }
.item b.t { display: block; font: 500 15px/1.35 var(--ui); color: var(--ivory); margin-bottom: 3px; }
.item p { margin: 0; color: rgba(237,230,214,.72); }
.item b { font-weight: 500; color: var(--ivory); }
.step { display: grid; grid-template-columns: 38px 1fr; gap: 0 6px; padding: 13px 0; border-top: 1px solid rgba(237,230,214,.1); }
.step:first-of-type { border-top: 0; }
.step .n { font: 400 30px/1 var(--display); color: var(--gold); }
.step b.t { display: block; font: 500 15px/1.35 var(--ui); margin-bottom: 3px; }
.step p { margin: 0; color: rgba(237,230,214,.72); }
kbd { display: inline-block; min-width: 22px; padding: 2px 6px; margin: 0 2px 0 0; text-align: center; font: 400 12px/1.3 var(--mono); color: var(--ivory); border: 1px solid rgba(237,230,214,.32); border-radius: 2px; white-space: nowrap; }
.keys { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-top: 7px; }
.krow { display: grid; grid-template-columns: minmax(118px, auto) 1fr; gap: 14px; align-items: baseline; padding: 8px 0; border-top: 1px solid rgba(237,230,214,.08); }
.krow:first-of-type { border-top: 0; }
.krow span { color: rgba(237,230,214,.74); }
code { font: 400 13px/1.4 var(--mono); color: var(--gold-hi); }
.cmd { position: relative; margin: 0 0 6px; padding: 11px 64px 11px 13px; border: 1px solid rgba(237,230,214,.16); font: 400 13px/1.45 var(--mono); color: var(--ivory); white-space: pre-wrap; word-break: break-word; }
.cmd button { all: unset; position: absolute; top: 8px; right: 10px; cursor: pointer; font: 400 9.5px/1 var(--ui); letter-spacing: .26em; text-transform: uppercase; color: var(--gold); padding: 5px 0; }
.cmd button:hover { color: var(--gold-hi); }
.cmdnote { margin: 0 0 16px; color: rgba(237,230,214,.66); font-size: 14px; }
.tool { display: grid; grid-template-columns: 62px 1fr; gap: 16px; align-items: center; padding: 12px 0; border-top: 1px solid rgba(237,230,214,.1); color: inherit; text-decoration: none; }
.tool:first-of-type { border-top: 0; }
.tool img { width: 62px; height: 78px; object-fit: cover; object-position: 50% 25%; filter: saturate(.9); opacity: .86; transition: opacity .3s ease; }
.tool:hover img { opacity: 1; }
.tool .nm { font: 400 27px/.95 var(--display); text-transform: uppercase; letter-spacing: -.01em; }
.tool .rl { font: 400 9.5px/1 var(--ui); letter-spacing: .34em; text-transform: uppercase; color: var(--gold); margin: 0 0 6px; }
.tool p { margin: 5px 0 0; font-size: 13.5px; line-height: 1.45; color: rgba(237,230,214,.62); }
.tool.here .nm::after { content: ' ·  you are here'; font: 400 9.5px/1 var(--ui); letter-spacing: .3em; color: rgba(237,230,214,.45); vertical-align: middle; }
.link { display: flex; justify-content: space-between; align-items: baseline; gap: 14px; padding: 12px 0; border-top: 1px solid rgba(237,230,214,.1); color: var(--ivory); text-decoration: none; }
.link:first-of-type { border-top: 0; }
.link span { font-size: 13px; color: rgba(237,230,214,.55); }
.link b { font: 400 11px/1.2 var(--ui); letter-spacing: .28em; text-transform: uppercase; transition: color .25s ease; }
.link:hover b { color: var(--gold-hi); }
.story { margin: 0; font: 300 italic 16px/1.55 'Boska', Georgia, serif; color: rgba(237,230,214,.7); }
.none { color: rgba(237,230,214,.5); font: 400 14px/1.5 var(--mono); padding: 14px 0; }
.foot { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 13px 30px; border-top: 1px solid rgba(237,230,214,.1); font: 400 9.5px/1 var(--ui); letter-spacing: .3em; text-transform: uppercase; color: rgba(237,230,214,.45); }
.foot a { color: inherit; text-decoration: none; }
.foot a:hover { color: var(--gold-hi); }
@media (max-width: 520px) { .head { height: 150px; } .head .name { font-size: 44px; } .find, .tabs, .body { padding-left: 20px; padding-right: 20px; } .head .txt { left: 20px; } }
@media (prefers-reduced-motion: reduce) { .wings, .wings i { animation: none; } .panel, .scrim { transition: none; } }
/* ── the fan: point at the butterfly, pick a topic, pick an entry, read the short answer ── */
.fly.on .wings { opacity: 1; }
.fly.on .wings i { animation-duration: 1.2s; }
.fly.on .tag { opacity: .85; transform: none; }
.fan { position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 2147483001; pointer-events: none;
  --ink: rgba(237,230,214,.95); --dim: rgba(237,230,214,.62); --faint: rgba(237,230,214,.22); --plate: rgba(5,5,5,.88); }
.fan[hidden] { display: none; }
.veil { position: absolute; pointer-events: none; transition: left .3s ease, top .3s ease, width .3s ease, height .3s ease;
  background: radial-gradient(ellipse farthest-side at var(--vx, 100%) var(--vy, 0%), rgba(0,0,0,.94) 0, rgba(0,0,0,.9) 70%, rgba(0,0,0,0) 100%);
  -webkit-mask-image: linear-gradient(var(--vd, to bottom), transparent 0, #000 26px); mask-image: linear-gradient(var(--vd, to bottom), transparent 0, #000 26px); }
.fan svg { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; }
.fan .track { fill: none; stroke: var(--faint); stroke-width: 1; stroke-dasharray: 1 5; }
.fan .spoke { stroke: var(--faint); stroke-width: 1; stroke-dasharray: 1; stroke-dashoffset: 0; transition: stroke .2s ease; }
.fan .spoke.on { stroke: var(--gold); }
.node { all: unset; position: absolute; --t: translate(-100%, -50%) translateX(5px); transform: var(--t); display: flex; flex-direction: row-reverse; align-items: center; gap: 7px;
  padding: 4px 0 4px 6px; pointer-events: auto; cursor: pointer; white-space: nowrap; font: 400 10px/1 var(--ui); letter-spacing: .24em; text-transform: uppercase; color: var(--dim); transition: color .16s ease; }
.fan.r .node { --t: translate(0, -50%) translateX(-5px); flex-direction: row; padding: 4px 6px 4px 0; }
.node span { padding: 4px 4px 3px 7px; background: var(--plate); transition: opacity .18s ease; }
.node i { flex: none; width: 9px; height: 9px; border-radius: 50%; border: 1px solid currentColor; background: var(--plate); transition: background-color .16s ease, border-color .16s ease, transform .2s cubic-bezier(.34,1.56,.64,1); }
.node:hover, .node:focus-visible, .node.on { color: var(--ink); }
.node:focus-visible span { outline: 1px solid var(--gold); outline-offset: 1px; }
.node:hover i { background: currentColor; transform: scale(1.2); }
.node.on i { background: var(--gold); border-color: var(--gold); transform: scale(1.2); }
.node.dim { color: rgba(237,230,214,.36); }
.node.dim span { opacity: 0; }
.node.dim:hover, .node.dim:focus-visible { color: var(--ink); }
.node.dim:hover span, .node.dim:focus-visible span { opacity: 1; }
.node.all { color: var(--gold); }
.node.all:hover, .node.all:focus-visible { color: var(--gold-hi); }
.crumb { position: absolute; transform: translate(-100%, -50%); padding: 4px 6px 3px; background: var(--plate); font: 400 10px/1 var(--mono); letter-spacing: .16em; text-transform: uppercase; color: var(--dim); white-space: nowrap; }
.fan.r .crumb { transform: translate(0, -50%); }
.cardpos { position: absolute; height: 0; }
.card { position: absolute; left: 0; right: 0; top: 0; padding: 13px 15px 14px; background: rgba(5,5,5,.95); border: 1px solid rgba(237,230,214,.16); border-left-color: var(--gold); color: var(--ivory); pointer-events: auto; box-shadow: 0 18px 40px -18px #000; }
.fan.up .card { top: auto; bottom: 0; }
.card .ct { font: 500 10px/1.35 var(--ui); letter-spacing: .24em; text-transform: uppercase; margin: 0 0 7px; }
.card p { margin: 0; font: 300 14px/1.5 var(--ui); color: rgba(237,230,214,.86); }
.card p b { font-weight: 500; color: var(--ivory); }
.card .keys { margin-top: 9px; }
.card .more { all: unset; display: inline-block; margin-top: 12px; padding: 2px 0; cursor: pointer; font: 400 9.5px/1 var(--ui); letter-spacing: .28em; text-transform: uppercase; color: var(--gold); }
.card .more:hover, .card .more:focus-visible { color: var(--gold-hi); }
.item { position: relative; }
.item.lit::before { content: ''; position: absolute; left: -15px; top: 13px; bottom: 13px; width: 1px; background: var(--gold); }
.item.lit::after { content: ''; position: absolute; inset: 0 -12px 0 -15px; background: rgba(201,165,90,.09); pointer-events: none; opacity: 0; }
@media (prefers-reduced-motion: no-preference) {
  .fan .spoke { animation: fanDraw .34s cubic-bezier(.16,1,.3,1) backwards; }
  .fan .track, .crumb, .veil { animation: fanFade .4s ease backwards; }
  .node { animation: fanNode .3s cubic-bezier(.34,1.56,.64,1) backwards; }
  .card { animation: fanCard .28s cubic-bezier(.16,1,.3,1) backwards; }
  .item.lit::after { animation: fanLit 2.6s ease-out; }
  @keyframes fanDraw { from { stroke-dashoffset: 1; } }
  @keyframes fanFade { from { opacity: 0; } }
  @keyframes fanNode { from { opacity: 0; transform: var(--t) scale(.6); } }
  @keyframes fanCard { from { opacity: 0; transform: translateY(6px); } }
  @keyframes fanLit { 0%, 45% { opacity: 1; } 100% { opacity: 0; } }
}
`;

const TABS = [['start', 'Start'], ['guide', 'Guide'], ['keys', 'Keys'], ['cli', 'Command line'], ['studio', 'Studio']];

/* The fan's measures, in px from the middle of the butterfly. */
const FAN = { step: 27, rx1: 176, rx2: 332, width: 612, card: 292, tail: 176 };
/* how far out a point sits on its curve, `y` px down from the butterfly */
const arc = (rx, ry, y) => rx * Math.sqrt(Math.max(0, 1 - (y * y) / (ry * ry)));
const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/* The short answer of an entry whose help file gives none: its first sentence, or two when the first is very short. */
function brief(text) {
  const parts = plain(text).split(/(?<=[.!?][)"*]{0,3})\s+(?=[A-Z*"`(])/);
  let out = '';
  for (const p of parts) {
    if (out && (out.length >= 90 || out.length + p.length > 210)) break;
    out += (out ? ' ' : '') + p;
  }
  return out;
}

class CrisalidaHelp extends HTMLElement {
  static get observedAttributes() { return ['tool', 'size']; }

  constructor() {
    super();
    this._tab = 'start';
    this._q = '';
    this._fan = null;     // the open fan's layout, or null while it is closed
    this._ti = -1;        // the chosen topic (index in this._topics)
    this._li = -1;        // the chosen entry of that topic
    this._timers = {};
    this._trail = [];                                                     // where the mouse was in the last moment, to tell where it is heading
    this.attachShadow({ mode: 'open' });
    this._onKey = (e) => {
      if (e.key === 'F1' || ((e.ctrlKey || e.metaKey) && e.key === '/')) { e.preventDefault(); this.toggle(); }
      else if (e.key === 'Escape' && this._fan) {   // one step back at a time: the answer, then the topic, then the fan
        e.stopPropagation();
        if (this._li >= 0) this._fanLeaf(-1); else if (this._ti >= 0) this._fanTopic(-1); else this._fanClose();
      } else if (e.key === 'Escape' && this.hasAttribute('open')) { e.stopPropagation(); this.close(); }
    };
    /* a click anywhere else closes the fan, and still reaches what was clicked */
    this._onDown = (e) => { if (this._fan && !e.composedPath().includes(this)) this._fanClose(); };
    this._onResize = () => this._fanClose();
    /* the fan stays while the mouse is over its area, and closes a moment after it leaves */
    this._onPointer = (e) => {
      const r = this._fan && this._fan.reach;
      if (!r || e.pointerType !== 'mouse') return;
      const now = performance.now();
      this._trail.push({ x: e.clientX, y: e.clientY, t: now });
      while (this._trail.length > 1 && now - this._trail[0].t > 140) this._trail.shift();
      const inside = e.clientX >= r.x0 && e.clientX <= r.x1 && e.clientY >= r.y0 && e.clientY <= r.y1;
      if (inside) this._wait('close');
      else if (!this._timers.close) this._wait('close', () => this._fanClose(), 450);
    };
  }

  connectedCallback() {
    ensureFonts();
    this._shell();
    window.addEventListener('keydown', this._onKey, true);
    window.addEventListener('pointerdown', this._onDown, true);
    window.addEventListener('resize', this._onResize);
    this._wait('warm', () => this._data(), 600);   // fetch the help text early, so the fan opens at once
  }
  disconnectedCallback() {
    this._fanClose();
    for (const name of Object.keys(this._timers)) this._wait(name);
    window.removeEventListener('keydown', this._onKey, true);
    window.removeEventListener('pointerdown', this._onDown, true);
    window.removeEventListener('resize', this._onResize);
  }
  attributeChangedCallback(name) {
    if (name === 'tool') this._ready = null;
    if (this.shadowRoot.childElementCount) { this._fanClose(); this._shell(); if (this.hasAttribute('open')) this._load(); }
  }

  get tool() { return this.getAttribute('tool') || 'hub'; }
  /* React (19+) sets a custom element's PROPERTY when one exists, so every attribute this element reads must also be settable. */
  set tool(value) { if (value == null) this.removeAttribute('tool'); else this.setAttribute('tool', String(value)); }

  /* one named timer at a time: `_wait(name)` clears it, `_wait(name, fn, ms)` replaces it */
  _wait(name, fn, ms) {
    clearTimeout(this._timers[name]);
    this._timers[name] = fn ? setTimeout(() => { this._timers[name] = 0; fn(); }, ms) : 0;
  }

  _shell() {
    const w = Number(this.getAttribute('size')) || (this.hasAttribute('inline') ? 30 : 46);
    this.shadowRoot.innerHTML = `<style>${CSS}</style>
      <button class="fly" part="button" aria-label="Help" aria-haspopup="true" style="--w:${w}px;--mark:url('${BASE}img/mark.svg')">
        <span class="wings"><i class="l"></i><i class="r"></i></span><span class="tag">Help</span>
      </button>
      <div class="fan" hidden>
        <div class="veil"></div>
        <svg aria-hidden="true"><g class="g1"></g><g class="g2"></g></svg>
        <div class="crumb" aria-live="polite"></div><div class="tp"></div><div class="lv"></div><div class="cardpos"></div>
      </div>
      <div class="scrim"></div>
      <aside class="panel" role="dialog" aria-modal="true" aria-label="Help">
        <header class="head"><img alt="" hidden><div class="txt"><div class="role"></div><div class="name"></div></div><button class="x" aria-label="Close help">✕</button></header>
        <div class="find"><input type="search" placeholder="Search the help…" aria-label="Search the help"></div>
        <nav class="tabs" role="tablist"></nav>
        <div class="body" tabindex="-1"></div>
        <footer class="foot"><span class="co"></span><span class="up"></span></footer>
      </aside>`;
    const $ = (s) => this.shadowRoot.querySelector(s);
    const fly = $('.fly'), fan = $('.fan');
    /* the butterfly: pointing at it (or a click, or the Tab key) opens the fan */
    fly.addEventListener('click', () => { this._wait('hover'); if (!this._fan) this._fanOpen(); });
    fly.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse' && !this._fan && !this.hasAttribute('open')) this._wait('hover', () => this._fanOpen(), 130); });
    fly.addEventListener('pointerleave', () => this._wait('hover'));
    fly.addEventListener('focus', () => { if (fly.matches(':focus-visible') && !this._fan && !this.hasAttribute('open')) this._fanOpen(); });
    /* the fan: a topic opens on a click; an entry shows its short answer when pointed at, and its long one on a click */
    fan.addEventListener('click', (e) => {
      const t = e.target.closest('[data-t]'), l = e.target.closest('[data-l]');
      if (e.target.closest('[data-all]')) this.open('start');
      else if (e.target.closest('[data-more]')) this.more(this._ti, this._li);
      else if (t) this._fanTopic(Number(t.dataset.t) === this._ti ? -1 : Number(t.dataset.t));
      else if (l) { const j = Number(l.dataset.l); if (j === this._li) this.more(this._ti, j); else this._fanLeaf(j); }
    });
    fan.addEventListener('pointerover', (e) => {
      if (e.pointerType !== 'mouse') return;
      const l = e.target.closest('[data-l]');
      if (!l) return this._wait('leaf');
      const j = Number(l.dataset.l);
      if (j === this._li) this._wait('leaf');
      else if (this._li < 0) this._fanLeaf(j);
      /* a short rest on it before it takes over, and a longer one while the mouse is heading for the answer,
         so the entries it crosses on the way to "More" change nothing */
      else this._wait('leaf', () => this._fanLeaf(j), this._aiming(e.clientX, e.clientY) ? 320 : 110);
    });
    fan.addEventListener('pointerout', (e) => { if (e.target.closest('[data-l]')) this._wait('leaf'); });
    fan.addEventListener('focusin', (e) => {
      const l = e.target.closest('[data-l]');
      if (l && l.matches(':focus-visible') && Number(l.dataset.l) !== this._li) this._fanLeaf(Number(l.dataset.l));
    });
    $('.scrim').addEventListener('click', () => this.close());
    $('.x').addEventListener('click', () => this.close());
    $('.find input').addEventListener('input', (e) => { this._q = e.target.value.trim().toLowerCase(); this._render(); });
    $('.body').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-copy]');
      if (!b) return;
      navigator.clipboard?.writeText(b.dataset.copy).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1400); });
    });
  }

  /* ── the panel ── */
  open(tab) {
    this._fanClose();
    this._returnFocus = document.activeElement;
    if (tab) this._tab = tab;
    this.setAttribute('open', '');
    this._load();
    this.dispatchEvent(new CustomEvent('crisalida-help-open', { bubbles: true, composed: true }));
    setTimeout(() => this.shadowRoot.querySelector('.find input')?.focus({ preventScroll: true }), 80);
  }
  close() {
    this.removeAttribute('open');
    this.dispatchEvent(new CustomEvent('crisalida-help-close', { bubbles: true, composed: true }));
    const back = this._returnFocus;
    if (back && back !== document.body && typeof back.focus === 'function') { try { back.focus({ preventScroll: true }); } catch (_) { /* the page under us may have gone */ } }
  }
  toggle() { this.hasAttribute('open') ? this.close() : this.open(); }

  /* The long version of one entry: on the hosted sites it opens the wiki page for that entry (generated from
     this same help text); inside the plugin the panel opens on the Guide, at that entry. `k`, `j` count like the fan does. */
  more(k, j) {
    const it = this._topics?.[k]?.items[j];
    if (!it) return;
    if (location.hostname.endsWith('.crisalida.pictures')) {
      const slug = String(it.title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (slug) {
        try { sessionStorage.setItem('cr-help-from', location.href); } catch (_) { /* private mode: the wiki just links back to the tool */ }
        window.open(`https://${location.hostname}/help/${slug}.html`, '_blank', 'noopener'); return;
      }
    }
    this._q = '';
    const find = this.shadowRoot.querySelector('.find input');
    if (find) find.value = '';
    this._goto = `${it.ti}.${it.ii}`;
    this.open('guide');
  }

  /* brand + this tool's help text, fetched once; the fan and the panel both read them from here */
  _data() {
    if (!this._ready) {
      this._ready = Promise.all([getJSON(BASE + 'brand.json'), getJSON(`${BASE}help/${this.tool}.json`)]).then(([brand, help]) => {
        this._brand = brand || { company: 'Crisálida Pictures', suite: {}, tools: {}, links: [] };
        this._help = help || {};
        this._topics = (this._help.topics || []).map((t, ti) => ({
          label: t.label || t.title,
          items: (t.items || []).map((it, ii) => {
            const short = it.short || brief(it.text);
            return { ti, ii, label: it.label || it.title, title: it.title, short, keys: it.keys || [], longer: plain(it.text) !== plain(short) };
          }),
        })).filter((t) => t.items.length);
      });
    }
    return this._ready;
  }

  async _load() {
    await this._data();
    const me = this._brand.tools?.[this.tool] || this._brand.suite || {};
    const $ = (s) => this.shadowRoot.querySelector(s);
    $('.head .role').textContent = `${me.role || 'Studio'} · Help`;
    $('.head .name').textContent = me.name || 'Crisálida';
    const img = $('.head img');
    img.src = BASE + (me.image || 'img/hero.jpg'); img.hidden = false;
    $('.foot .co').innerHTML = `<a href="${esc(this._hubUrl())}">${esc(this._brand.suite?.name || 'Studio')} · ${esc(this._brand.company)}</a>`;
    $('.foot .up').textContent = this._help.updated ? `Updated ${this._help.updated}` : '';
    this._render();
    if (this._goto) {   // arriving from the fan's "More": show that entry, marked
      const at = this.shadowRoot.querySelector(`.item[data-item="${this._goto}"]`);
      this._goto = '';
      if (at) {   // put it first under the tabs, so the answer is where the eye lands
        at.classList.add('lit');
        const body = this.shadowRoot.querySelector('.body');
        body.scrollTop += at.getBoundingClientRect().top - body.getBoundingClientRect().top;
      }
    }
  }

  /* The hub page is one folder above every tool's folder. It is named in full: inside WanGP the bare folder address
     returns WanGP's own page, not the hub. */
  _hubUrl() { return new URL('../index.html', BASE).href; }
  _toolUrl(path) { return new URL('../' + path, BASE).href; }

  _hit(...parts) { return !this._q || parts.join(' ').toLowerCase().includes(this._q); }

  _render() {
    const h = this._help || {}, b = this._brand || {};
    const sec = {
      start: () => {
        const steps = (h.start || []).filter((s) => this._hit(s.title, s.text));
        return (h.intro && !this._q ? `<p class="lead">${rich(h.intro)}</p>` : '')
          + steps.map((s, i) => `<div class="step"><span class="n">${i + 1}</span><div><b class="t">${esc(s.title)}</b><p>${rich(s.text)}</p></div></div>`).join('');
      },
      guide: () => (h.topics || []).map((t, ti) => {
        const items = (t.items || []).map((it, ii) => [it, ii]).filter(([it]) => this._hit(t.title, it.title, it.text, (it.keys || []).join(' ')));
        if (!items.length) return '';
        return `<h3>${esc(t.title)}</h3>` + items.map(([it, ii]) => `<div class="item" data-item="${ti}.${ii}"><b class="t">${esc(it.title)}</b><p>${rich(it.text)}</p>${
          it.keys?.length ? `<span class="keys">${it.keys.map((k) => `<kbd>${esc(k)}</kbd>`).join('')}</span>` : ''}</div>`).join('');
      }).join(''),
      keys: () => (h.keys || []).map((g) => {
        const rows = (g.items || []).filter((r) => this._hit(g.title, r[0], r[1]));
        if (!rows.length) return '';
        return `<h3>${esc(g.title)}</h3>` + rows.map((r) => `<div class="krow"><div>${String(r[0]).split(/\s+or\s+|\s*\/\s+/).map((k) => `<kbd>${esc(k)}</kbd>`).join(' ')}</div><span>${rich(r[1])}</span></div>`).join('');
      }).join(''),
      cli: () => {
        const c = h.cli || {};
        const groups = (c.groups || (c.items ? [{ title: '', items: c.items }] : []));
        const out = groups.map((g) => {
          const items = (g.items || []).filter((it) => this._hit(g.title, it.cmd, it.text));
          if (!items.length) return '';
          return (g.title ? `<h3>${esc(g.title)}</h3>` : '') + items.map((it) => `<div class="cmd">${esc(it.cmd)}<button data-copy="${esc(it.cmd)}">Copy</button></div><p class="cmdnote">${rich(it.text || '')}</p>`).join('');
        }).join('');
        return (c.intro && !this._q ? `<p class="lead">${rich(c.intro)}</p>` : '') + out;
      },
      studio: () => {
        const tools = Object.entries(b.tools || {}).filter(([, t]) => this._hit(t.name, t.role, t.line));
        const links = (b.links || []).filter((l) => this._hit(l.label, l.note));
        return (b.suite?.story && !this._q ? `<p class="story">${esc(b.suite.story)}</p>` : '')
          + (tools.length ? `<h3>The tools</h3>` + tools.map(([id, t]) => `<a class="tool${id === this.tool ? ' here' : ''}" href="${esc(this._toolUrl(t.path))}"><img alt="" src="${esc(BASE + t.image)}"><div><div class="rl">${esc(t.role)}</div><div class="nm">${esc(t.name)}</div><p>${esc(t.line)}</p></div></a>`).join('') : '')
          + (links.length ? `<h3>Crisálida Pictures</h3>` + links.map((l) => `<a class="link" href="${esc(l.url)}" target="_blank" rel="noopener"><b>${esc(l.label)}</b><span>${esc(l.note || '')}</span></a>`).join('') : '');
      },
    };
    /* while searching, show every section that has a match; otherwise only the open tab */
    const has = Object.fromEntries(TABS.map(([id]) => [id, sec[id]()]));
    const shown = TABS.filter(([id]) => (id === 'studio' ? true : id === 'cli' ? !!(h.cli) : id === 'keys' ? !!(h.keys?.length) : true));
    if (!shown.some(([id]) => id === this._tab)) this._tab = 'start';
    const tabs = this.shadowRoot.querySelector('.tabs');
    tabs.innerHTML = shown.map(([id, label]) => `<button role="tab" data-tab="${id}" aria-selected="${!this._q && id === this._tab}">${label}</button>`).join('');
    tabs.querySelectorAll('button').forEach((bt) => bt.addEventListener('click', () => {
      this._tab = bt.dataset.tab; this._q = ''; this.shadowRoot.querySelector('.find input').value = ''; this._render();
      this.shadowRoot.querySelector('.body').scrollTop = 0;
    }));
    const body = this.shadowRoot.querySelector('.body');
    if (this._q) {
      const html = shown.map(([id, label]) => (has[id] ? `<h3>${label}</h3>${has[id]}` : '')).join('');
      body.innerHTML = html || `<p class="none">Nothing found for "${esc(this._q)}".</p>`;
    } else {
      body.innerHTML = has[this._tab] || `<p class="none">Nothing here yet.</p>`;
    }
  }

  /* ── the fan ──
     Topics sit on a curve around the butterfly, at even steps down (or up, from a bottom corner) so their labels never
     touch. A chosen topic puts its entries on a second, wider curve. The fan always opens toward the middle of the window. */
  _layout() {
    const w = this.shadowRoot.querySelector('.wings').getBoundingClientRect();
    if (!w.width || !this._topics?.length) return null;
    const cx = w.left + w.width / 2, cy = w.top + w.height / 2, half = w.height / 2;
    const right = cx < innerWidth / 2, up = cy > innerHeight / 2;
    const n = this._topics.length + 1;                                    // + the last one, which opens the whole guide
    const rows = Math.max(n, ...this._topics.map((t) => t.items.length));
    const room = (up ? cy : innerHeight - cy) - 12, side = right ? innerWidth - cx : cx;
    const top = half + 44;                                                // the first row; the line before it is the "Help / …" readout
    const step = Math.max(22, Math.min(FAN.step, (room - top - FAN.tail) / (rows - 1)));
    if (side < FAN.width || room < top + (rows - 1) * step + FAN.tail) return null;   // no room (a narrow or low window)
    const ys = Array.from({ length: n }, (_, i) => top + i * step);
    const ry1 = Math.max(FAN.rx1 + 12, ys[n - 1] + 44);
    return { cx, cy, half, right, up, n, top, step, ys, ry1, xs: ys.map((y) => arc(FAN.rx1, ry1, y)), ly: [], lx: [] };
  }

  async _fanOpen() {
    await this._data();
    if (this._fan || this.hasAttribute('open')) return;
    if (matchMedia('(pointer: coarse)').matches) return this.open();   // touch: no hover path to the fan, so the panel opens straight away
    const L = this._layout();
    if (!L) return this.open();                                           // the panel has everything the fan has
    const $ = (s) => this.shadowRoot.querySelector(s);
    const fan = $('.fan');
    fan.hidden = false;
    this.setAttribute('fan', '');                                         // (lifts an inline butterfly above the page while its fan is out)
    const o = fan.getBoundingClientRect();                                // where the fan's own 0,0 really is on screen
    L.ox = o.left; L.oy = o.top;
    L.X = (d) => (L.right ? L.cx + d : L.cx - d) - o.left;
    L.Y = (dy) => (L.up ? L.cy - dy : L.cy + dy) - o.top;
    this._fan = L; this._ti = -1; this._li = -1;
    fan.classList.toggle('r', L.right);
    fan.classList.toggle('up', L.up);
    $('.fly').classList.add('on');
    $('.tp').innerHTML = this._topics.map((t, i) => this._node(`data-t="${i}"`, L.xs[i], L.ys[i], t.label, 40 + i * 30)).join('')
      + this._node('data-all', L.xs[L.n - 1], L.ys[L.n - 1], 'Full guide', 40 + (L.n - 1) * 30, 'all');
    const r0 = L.half + 9;                                                // spokes start just outside the butterfly
    $('.g1').innerHTML = this._track(FAN.rx1, L.ry1, L.ys[0], L.ys[L.n - 1]) + L.xs.map((x, i) => {
      const len = Math.hypot(x, L.ys[i]) || 1;
      return this._spoke((x * r0) / len, (L.ys[i] * r0) / len, x, L.ys[i], i * 28, `data-s="${i}"`);
    }).join('');
    $('.g2').innerHTML = ''; $('.lv').innerHTML = ''; $('.cardpos').innerHTML = '';
    this._crumb();
    this._reach();
    window.addEventListener('pointermove', this._onPointer);
  }

  _fanClose() {
    if (!this._fan) return;
    this._fan = null; this._ti = -1; this._li = -1;
    this.removeAttribute('fan');
    for (const name of ['close', 'leaf', 'hover']) this._wait(name);
    this._trail = [];
    window.removeEventListener('pointermove', this._onPointer);
    const fan = this.shadowRoot.querySelector('.fan');
    if (fan) { fan.hidden = true; for (const s of ['.tp', '.lv', '.cardpos', '.g1', '.g2']) fan.querySelector(s).innerHTML = ''; }
    this.shadowRoot.querySelector('.fly')?.classList.remove('on');
  }

  _fanTopic(k) {
    const L = this._fan;
    if (!L) return;
    const $ = (s) => this.shadowRoot.querySelector(s);
    this._ti = k; this._li = -1; this._wait('leaf');
    this.shadowRoot.querySelectorAll('.tp .node').forEach((nd, i) => { nd.classList.toggle('on', i === k); nd.classList.toggle('dim', k >= 0 && i !== k && !nd.classList.contains('all')); });
    this.shadowRoot.querySelectorAll('.g1 .spoke').forEach((sp, i) => sp.classList.toggle('on', i === k));
    $('.cardpos').innerHTML = '';
    if (k < 0) { $('.lv').innerHTML = ''; $('.g2').innerHTML = ''; L.ly = []; L.lx = []; this._crumb(); this._reach(); return; }
    const items = this._topics[k].items, span = (items.length - 1) * L.step;
    /* the entries sit level with their topic, but never start above the first row or run past the last one if they can help it */
    const start = Math.max(L.top, Math.min(L.ys[k] - span / 2, L.ys[L.n - 1] - span));
    L.ly = items.map((_, j) => start + j * L.step);
    L.ry2 = Math.max(L.ry1 + 130, L.ly[items.length - 1] + 64);
    L.lx = L.ly.map((y) => arc(FAN.rx2, L.ry2, y));
    $('.lv').innerHTML = items.map((it, j) => this._node(`data-l="${j}"`, L.lx[j], L.ly[j], it.label, j * 34)).join('');
    $('.g2').innerHTML = this._track(FAN.rx2, L.ry2, L.ly[0], L.ly[items.length - 1]) + items.map((_, j) => this._spoke(L.xs[k], L.ys[k], L.lx[j], L.ly[j], j * 34, `data-s="${j}"`)).join('');
    this._crumb();
    this._reach();
  }

  _fanLeaf(j) {
    const L = this._fan;
    if (!L || this._ti < 0) return;
    this._li = j; this._wait('leaf');
    this.shadowRoot.querySelectorAll('.lv .node').forEach((nd, i) => nd.classList.toggle('on', i === j));
    this.shadowRoot.querySelectorAll('.g2 .spoke').forEach((sp, i) => sp.classList.toggle('on', i === j));
    const pos = this.shadowRoot.querySelector('.cardpos');
    this._crumb();
    if (j < 0) { pos.innerHTML = ''; this._reach(); return; }
    const it = this._topics[this._ti].items[j];
    /* the short answer goes past the last row, in the butterfly's own column, so nothing of the fan is covered */
    const end = Math.max(L.ys[L.n - 1], L.ly[L.ly.length - 1] || 0) + 30;
    pos.style.cssText = `left:${L.right ? L.X(0) : L.X(0) - FAN.card}px;top:${L.Y(end)}px;width:${FAN.card}px`;
    pos.innerHTML = `<div class="card" role="note"><div class="ct">${esc(it.title)}</div><p>${rich(it.short)}</p>${
      it.keys.length ? `<span class="keys">${it.keys.map((key) => `<kbd>${esc(key)}</kbd>`).join('')}</span><br>` : ''
    }<button class="more" data-more>${it.longer ? 'More' : 'Open in the guide'}</button></div>`;
    this._reach();
  }

  /* is the mouse on its way to the short answer? The line from where it was a moment ago, through where it is now,
     has to reach the card. */
  _aiming(x, y) {
    const card = this.shadowRoot.querySelector('.card'), from = this._trail[0];
    if (!card || !from) return false;
    const dx = x - from.x, dy = y - from.y;
    if (Math.hypot(dx, dy) < 4) return false;
    const r = card.getBoundingClientRect(), pad = 18;
    let t0 = 0, t1 = Infinity;
    for (const [p, d, lo, hi] of [[x, dx, r.left - pad, r.right + pad], [y, dy, r.top - pad, r.bottom + pad]]) {
      if (Math.abs(d) < 1e-6) { if (p < lo || p > hi) return false; continue; }
      const a = (lo - p) / d, b = (hi - p) / d;
      t0 = Math.max(t0, Math.min(a, b)); t1 = Math.min(t1, Math.max(a, b));
    }
    return t0 <= t1;
  }

  _node(data, x, y, label, delay, cls = '') {
    const L = this._fan;
    return `<button class="node ${cls}" ${data} style="left:${L.X(x).toFixed(1)}px;top:${L.Y(y).toFixed(1)}px;animation-delay:${delay}ms"><i></i><span>${esc(label)}</span></button>`;
  }
  _spoke(ax, ay, bx, by, delay, data) {
    const L = this._fan, f = (v) => v.toFixed(1);
    return `<line class="spoke" ${data} pathLength="1" x1="${f(L.X(ax))}" y1="${f(L.Y(ay))}" x2="${f(L.X(bx))}" y2="${f(L.Y(by))}" style="animation-delay:${delay}ms"/>`;
  }
  /* the curve the rows sit on, drawn only from the first row to the last one */
  _track(rx, ry, y0, y1) {
    if (!(y1 > y0)) return '';
    const L = this._fan, f = (v) => v.toFixed(1);
    return `<path class="track" d="M ${f(L.X(arc(rx, ry, y0)))} ${f(L.Y(y0))} A ${rx} ${f(ry)} 0 0 ${L.right !== L.up ? 1 : 0} ${f(L.X(arc(rx, ry, y1)))} ${f(L.Y(y1))}"/>`;
  }
  _crumb() {
    const L = this._fan, t = this._topics[this._ti], it = t && t.items[this._li];
    const el = this.shadowRoot.querySelector('.crumb');
    el.style.cssText = `left:${L.X(L.half + 22).toFixed(1)}px;top:${L.Y(L.half + 18).toFixed(1)}px`;
    el.textContent = t ? `Help / ${t.label}${it ? ` / ${it.label}` : ''}` : 'Help / pick a topic';
  }
  /* the area that keeps the fan open while the mouse is in it (screen px) */
  _reach() {
    const L = this._fan;
    const card = this.shadowRoot.querySelector('.card');
    const rows = Math.max(L.ys[L.n - 1], L.ly[L.ly.length - 1] || 0);
    const far = rows + (card ? 30 + card.offsetHeight + 26 : 40);
    const wide = this._ti >= 0 ? FAN.width : FAN.rx1 + 260;
    L.reach = {
      x0: L.right ? L.cx - 40 : L.cx - wide, x1: L.right ? L.cx + wide : L.cx + 40,
      y0: L.up ? L.cy - far : L.cy - L.half - 10, y1: L.up ? L.cy + L.half + 10 : L.cy + far,
    };
    /* the veil: a soft dark patch behind the fan, darkest at the butterfly, so the fan reads over a busy page */
    const vw = wide * 1.4, vh = (far - L.half) * 1.4;
    this.shadowRoot.querySelector('.veil').style.cssText = `left:${(L.right ? L.cx - 12 : L.cx + 12 - vw) - L.ox}px;top:${(L.up ? L.cy - L.half - 2 - vh : L.cy + L.half + 2) - L.oy}px;width:${vw}px;height:${vh}px;`
      + `--vx:${L.right ? '0%' : '100%'};--vy:${L.up ? '100%' : '0%'};--vd:${L.up ? 'to top' : 'to bottom'}`;
  }
}

if (!customElements.get('crisalida-help')) customElements.define('crisalida-help', CrisalidaHelp);
export { CrisalidaHelp };
