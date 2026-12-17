/* Crisálida Pictures · Marty, in every tool
   One helper with one face. He changes his know-how per tool (composer in Euterpe, detail finisher in Morpho, colourist in Iris)
   and thinks with the AI picked on the studio's start page (WanGP's own model, LM Studio, Claude Code, OpenCode, OpenRouter…),
   through the hub's /api/hub/marty.

   He changes the page ONLY through the tool's own commands (the same ones `crisalida <tool> …` runs), so every change happens in
   front of the person and the page's own Undo takes it back. Commands that use the GPU always wait for a click on "Yes, go".

   Commands that come from outside (Claude Code, OpenCode, Antigravity, a person in a terminal) also show here, with who sent them.
   While any command runs, a gold pointer moves to the part of the page that changed and lights it for a moment.

   Loaded by shared/agent-link.js once the page has a hub behind it (never on the hosted copies). It draws inside one shadow root,
   so the page's styles never reach it and it never touches the page's own elements: the light is a ring drawn over them.

     mountMarty({ tool, commands, run }) -> { before(cmd, from) -> token, after(token, ok, text) }
       commands: [{usage, text}]   run(name, args, flags) -> Promise<result>  (the page's own command, as agent-link runs it) */

const HATS = {
  score: {
    hat: 'Composer',
    hello: 'Here. Tell me how the music should feel.',
    ask: 'Tell Marty how the music should feel…',
    craft: 'You are a film composer. Think in moments of the picture, feel, speed and key. Dark = minor, Bright = major. '
      + 'Prefer changing the Style words, mood, speed and moments before touching single notes.',
    gpu: ['make', 'record', 'moment-redo', 'foley'],
  },
  refine: {
    hat: 'Detail finisher',
    hello: 'Here. Tell me what detail you want to see.',
    ask: 'Tell Marty what to bring out…',
    craft: 'You finish shots: you describe what is in each square of the picture in plain, concrete words (materials, faces, '
      + 'textures) and mark things that must stay sharp. Run notes before describing so you know the squares.',
    gpu: ['render'],
    spot: { right: 402 },   // the right column is a scrolling form: sit at the corner of the picture area instead
  },
  grade: {
    hat: 'Colourist',
    hello: 'Here. Tell me the look you want.',
    ask: 'Tell Marty the look you want…',
    craft: 'You are a film colourist. Start from a film look (presets), then small moves: camera.temp for warmth, grade.sat for '
      + 'colour, grade.contrast, film.grain. Small steps look better than big ones. Run presets or keys when you need ids.',
    gpu: ['ai-repaint', 'ai-redo', 'ai-depth'],
  },
};
const QUIET = new Set(['help', 'status', 'stop', 'wait', 'jobs', 'job']);   // never wait their turn
const MAX_ROUNDS = 5;
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ── command lines: the same rules as the command line (cli/crisalida.mjs parseArgs) ── */
const BOOL_FLAGS = new Set(['yes', 'json', 'new', 'all', 'save', 'discard', 'open', 'local', 'force', 'quiet', 'full', 'loose', 'off', 'on',
  'random', 'here', 'no-wait', 'wait', 'dry', 'unlinked', 'keep-text', 'same-lines', 'draft', 'each', 'whole', 'hdr',
  'fit', 'main', 'clear', 'base']);
export function splitLine(line) {
  const out = [];
  let cur = '';
  let quote = '';
  let had = false;
  for (const ch of String(line)) {
    if (quote) { if (ch === quote) quote = ''; else cur += ch; continue; }
    if (ch === '"' || ch === "'" || ch === '“' || ch === '”') { quote = ch === '“' ? '”' : ch; had = true; continue; }
    if (/\s/.test(ch)) { if (cur || had) out.push(cur); cur = ''; had = false; continue; }
    cur += ch;
  }
  if (cur || had) out.push(cur);
  return out;
}
export function parseLine(line) {
  let words = splitLine(String(line).trim().replace(/^`+|`+$/g, ''));
  if (words[0] === 'crisalida') words = words.slice(2);   // "crisalida score mood dark" -> "mood dark"
  const [name, ...rest] = words;
  const args = [];
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      if (BOOL_FLAGS.has(key) || i + 1 >= rest.length || rest[i + 1].startsWith('--')) { flags[key] = true; continue; }
      flags[key] = rest[i + 1];
      i += 1;
      continue;
    }
    args.push(a);
  }
  return { name: name || '', args, flags };
}
/** "SAY: …" and "DO: …" lines out of the model's answer. Anything else is taken as words to the person. */
export function readAnswer(text) {
  const say = [];
  const run = [];
  const tag = /^(?:[-*]\s*)?(SAY|DO)\s*:/i;
  let lines = String(text || '').replace(/```[a-z]*\n?/gi, '').split('\n').map((l) => l.trim()).filter(Boolean);
  // Some programs (the opencode app) send their thinking first: keep only the last block of SAY/DO lines.
  if (lines.some((l) => tag.test(l))) {
    let end = lines.length - 1;
    while (end >= 0 && !tag.test(lines[end])) end -= 1;
    let start = end;
    while (start > 0 && tag.test(lines[start - 1])) start -= 1;
    lines = lines.slice(start, end + 1);
  }
  for (const line of lines) {
    const m = line.match(/^(?:[-*]\s*)?(SAY|DO)\s*:\s*(.*)$/i);
    if (m && m[1].toUpperCase() === 'DO') { if (m[2].trim()) run.push(m[2].trim()); }
    else if (m) say.push(m[2].trim());
    else if (!run.length) say.push(line);
  }
  return { say: say.join(' ').trim(), run };
}

const FACE = `<svg viewBox="0 0 100 100" aria-hidden="true">
<circle cx="50" cy="50" r="47" fill="rgba(8,9,11,.82)"/><circle class="ring" cx="50" cy="50" r="47"/><circle class="ticks" cx="50" cy="50" r="43"/>
<circle class="sweep" cx="50" cy="50" r="47"/><circle class="burst" cx="50" cy="50" r="47"/><circle class="pip" cx="50" cy="3" r="2.6"/>
<g class="face"><path class="hl" d="M31 33 C35 21 48 16 62 19 C68 21 71 25 72 30"/><path class="hl" d="M35 29 C41 22 52 20 63 23"/>
<rect class="gl" x="29" y="44" width="18" height="12" rx="3.2"/><rect class="gl" x="53" y="44" width="18" height="12" rx="3.2"/><path class="gl" d="M47 48 C49 46.4 51 46.4 53 48"/>
<circle class="pu" cx="38" cy="50" r="1.9"/><circle class="pu" cx="62" cy="50" r="1.9"/>
<path class="brow brow-r" d="M71.5 40.5 C67 36.2 60 35.4 53.5 37.6"/><path class="brow brow-l" d="M28.5 40.5 C33 36.2 40 35.4 46.5 37.6"/>
<path class="hl" d="M50.5 51 C49.6 56 48.4 59 49 61.2 C49.8 62.4 51.6 62.3 52.4 61.4"/>
<path class="m m-rest" d="M44.5 68.5 C47.5 69.6 52.5 69.6 55.5 68.2"/><path class="m m-smile" d="M43.5 67.5 C47 71.8 53 71.8 56.5 67.5"/><ellipse class="m m-talk" cx="50" cy="68.8" rx="3.4" ry="1.9"/>
</g></svg>`;
const CHECK = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.5 L5 9 L10 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

const CSS = `
:host{all:initial}
*{box-sizing:border-box}
.ui{font:14px/1.45 var(--cr-ui,'Author','Space Grotesk',system-ui,sans-serif);color:var(--cr-ivory,#EDE6D6)}
.launch{position:fixed;right:var(--mx,18px);bottom:var(--my,18px);z-index:2147482990;width:54px;height:54px;padding:0;border:0;border-radius:50%;background:transparent;cursor:pointer;pointer-events:auto}
.launch .mav{width:54px;height:54px}
.launch:focus-visible,.btn:focus-visible,.x:focus-visible{outline:2px solid var(--cr-gold,#C9A55A);outline-offset:3px}
.launch .badge{position:absolute;right:-2px;top:-2px;width:12px;height:12px;border-radius:50%;background:var(--cr-morpho,#5FD4E8);box-shadow:0 0 10px var(--cr-morpho,#5FD4E8);display:none}
.launch.busy .badge{display:block;animation:pulse 1.1s ease-in-out infinite}
.panel{position:fixed;z-index:2147482991;width:min(380px,calc(100vw - 24px));height:min(600px,calc(100vh - 100px));display:none;flex-direction:column;
  background:rgba(13,13,12,.97);border:1px solid rgba(201,165,90,.45);border-radius:10px;box-shadow:0 18px 60px rgba(0,0,0,.6);overflow:hidden;pointer-events:auto}
.panel.on{display:flex;animation:enter .35s cubic-bezier(.16,1,.3,1)}
.head{display:flex;align-items:center;gap:12px;padding:12px 12px 12px 14px;border-bottom:1px solid rgba(237,230,214,.1);cursor:grab;user-select:none;touch-action:none}
.head .mav{width:46px;height:46px}
.id{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.name{display:flex;align-items:baseline;gap:9px}
.name b{font:400 25px/1 var(--cr-display,'Bonny','Cormorant Garamond',Georgia,serif);letter-spacing:-.01em}
.cap{font:500 10px/1.2 var(--cr-ui,system-ui,sans-serif);letter-spacing:.2em;text-transform:uppercase;color:var(--cr-gold,#C9A55A)}
.status{font-size:12.5px;color:rgba(237,230,214,.75);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.x{width:36px;height:36px;border:1px solid rgba(237,230,214,.18);border-radius:6px;background:transparent;color:rgba(237,230,214,.8);cursor:pointer;font:18px/1 sans-serif;flex:none}
.x:hover{border-color:var(--cr-gold,#C9A55A);color:var(--cr-ivory,#EDE6D6)}
.feed{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding:14px;scrollbar-width:thin;scrollbar-color:rgba(237,230,214,.2) transparent}
.feed>:first-child{margin-top:auto}
.you{align-self:flex-end;max-width:85%;background:#1d1b17;border:1px solid rgba(237,230,214,.14);padding:8px 11px;border-radius:12px 12px 3px 12px;white-space:pre-wrap}
.mt{align-self:flex-start;max-width:96%;white-space:pre-wrap}
.who{display:block;font:600 10px/1 var(--cr-ui,system-ui,sans-serif);letter-spacing:.2em;text-transform:uppercase;color:var(--cr-gold,#C9A55A);margin-bottom:5px}
.act{align-self:flex-start;max-width:100%;display:flex;align-items:flex-start;gap:8px;font:12.5px/1.35 var(--cr-mono,'Courier Prime',monospace);color:rgba(237,230,214,.85);
  border:1px solid rgba(201,165,90,.38);background:rgba(201,165,90,.07);padding:6px 9px;border-radius:4px;overflow-wrap:anywhere}
.act svg{flex:none;margin-top:2px;color:var(--cr-gold,#C9A55A)}
.act.bad{border-color:rgba(217,140,122,.6);background:rgba(179,38,58,.1)}.act.bad svg{color:#d98c7a}
.act.run svg{color:var(--cr-morpho,#5FD4E8);animation:pulse 1s ease-in-out infinite}
.ag{align-self:stretch;border:1px solid rgba(95,212,232,.42);background:rgba(95,212,232,.05);padding:8px 10px;border-radius:6px}
.ag .who{color:var(--cr-morpho,#5FD4E8)}
.ag code{font:12.5px/1.4 var(--cr-mono,'Courier Prime',monospace);overflow-wrap:anywhere}
.st{display:inline-block;margin-top:6px;font:600 9.5px/1 var(--cr-ui,system-ui,sans-serif);letter-spacing:.16em;text-transform:uppercase;padding:4px 6px;border-radius:3px;border:1px solid rgba(237,230,214,.3);color:rgba(237,230,214,.8)}
.st.run{border-color:var(--cr-morpho,#5FD4E8);color:var(--cr-morpho,#5FD4E8)}.st.ok{border-color:var(--cr-gold,#C9A55A);color:var(--cr-gold,#C9A55A)}.st.bad{border-color:#d98c7a;color:#d98c7a}
.ask{align-self:stretch;border:1px solid rgba(201,165,90,.6);border-radius:6px;padding:10px;display:flex;flex-direction:column;gap:8px}
.ask .row{display:flex;gap:8px}
.btn{height:36px;padding:0 14px;border:1px solid rgba(201,165,90,.8);background:transparent;color:var(--cr-ivory,#EDE6D6);border-radius:3px;cursor:pointer;
  font:500 11px var(--cr-ui,system-ui,sans-serif);letter-spacing:.2em;text-transform:uppercase}
.btn:hover{background:var(--cr-gold,#C9A55A);color:#0b0b0b}.btn.q{border-color:rgba(237,230,214,.3)}.btn.q:hover{background:var(--cr-ivory,#EDE6D6)}
.btn[disabled]{opacity:.45;cursor:default;background:transparent;color:var(--cr-ivory,#EDE6D6)}
.foot{padding:10px 12px 12px;border-top:1px solid rgba(237,230,214,.1)}
.box{display:flex;gap:8px;align-items:flex-end}
textarea{flex:1;min-height:42px;max-height:120px;resize:none;border:1px solid rgba(237,230,214,.22);border-radius:8px;background:#0a0a09;color:var(--cr-ivory,#EDE6D6);
  padding:10px 12px;font:14px/1.4 var(--cr-ui,system-ui,sans-serif)}
textarea:focus{outline:none;border-color:var(--cr-gold,#C9A55A)}
textarea::placeholder{color:rgba(237,230,214,.5)}
.send{height:42px}
.brain{margin-top:7px;font-size:11.5px;color:rgba(237,230,214,.62)}.brain a{color:var(--cr-gold,#C9A55A)}
.caret::after{content:'';display:inline-block;width:2px;height:1em;background:var(--cr-gold,#C9A55A);margin-left:2px;vertical-align:-2px;animation:blink 1s steps(1) infinite}
.cur{position:fixed;left:0;top:0;z-index:2147482992;pointer-events:none;opacity:0;transition:transform .7s cubic-bezier(.16,1,.3,1),opacity .35s}
.cur .dot{position:absolute;left:-10px;top:-10px;width:20px;height:20px;border-radius:50%;border:1.5px solid #F1DFA6;background:rgba(201,165,90,.25);box-shadow:0 0 18px 5px rgba(201,165,90,.5)}
.cur .dot.click{animation:click .5s ease-out}
.cur .tag{position:absolute;left:14px;top:10px;font:600 10px/1 var(--cr-ui,system-ui,sans-serif);letter-spacing:.16em;text-transform:uppercase;color:#0b0b0b;background:var(--cr-gold,#C9A55A);padding:4px 6px;border-radius:2px;white-space:nowrap}
.ringbox{position:fixed;z-index:2147482989;pointer-events:none;border-radius:5px;opacity:0}
.ringbox.on{animation:glow 1.9s ease-out}
.mav{display:inline-block;flex:none;line-height:0}.mav svg{width:100%;height:100%;overflow:visible}
.mav svg *{transform-box:fill-box;transform-origin:center}
.mav .ring{fill:none;stroke:rgba(237,230,214,.5);stroke-width:1.2}.mav .ticks{fill:none;stroke:rgba(237,230,214,.16);stroke-width:3;stroke-dasharray:.9 6.605}
.mav .sweep{fill:none;stroke:#C9A55A;stroke-width:1.8;stroke-linecap:round;stroke-dasharray:46 250;opacity:0}.mav .burst{fill:none;stroke:#EDE6D6;opacity:0}
.mav .pip{fill:rgba(237,230,214,.42)}.mav:not(.is-idle):not(.is-done) .pip{fill:#C9A55A}
.mav .gl{fill:none;stroke:#EDE6D6;stroke-width:2.3;stroke-linejoin:round}.mav .hl{fill:none;stroke:rgba(237,230,214,.42);stroke-width:1;stroke-linecap:round}
.mav .pu{fill:#EDE6D6;transition:transform .3s}.mav .brow{fill:none;stroke:#EDE6D6;stroke-width:4.6;stroke-linecap:round;transition:transform .3s}
.mav .m{fill:none;stroke:#EDE6D6;stroke-width:1.3;stroke-linecap:round;opacity:0;transition:opacity .18s}
.mav.is-idle .m-rest,.mav.is-thinking .m-rest,.mav.is-asking .m-rest,.mav.is-fail .m-rest{opacity:.85}
.mav.is-thinking .brow-r{transform:translateY(-2.8px) rotate(-8deg)}.mav.is-thinking .pu{transform:translate(-2px,-1.8px)}
.mav.is-asking .brow{transform:translateY(-2.2px)}
.mav.is-fail .brow-l{transform:translateY(2.2px) rotate(13deg)}.mav.is-fail .brow-r{transform:translateY(2.2px) rotate(-13deg)}
.mav.is-writing .m-talk{opacity:.9}.mav.is-writing .sweep{opacity:1}.mav.is-writing .pu{transform:translateY(1.8px)}.mav.is-writing .brow{transform:translateY(-1.2px)}
.mav.is-done .brow{transform:translateY(-2.8px)}.mav.is-done .m-smile{opacity:.9}
@media (prefers-reduced-motion:no-preference){
.mav.is-idle .ticks{animation:spin 60s linear infinite}.mav.is-thinking .ticks{animation:spin 6s linear infinite}.mav.is-thinking .face{animation:ponder 3.2s ease-in-out infinite}
.mav.is-writing .sweep{animation:spin 1.1s linear infinite}.mav.is-writing .m-talk{animation:talk .32s ease-in-out infinite alternate}.mav.is-writing .face{animation:nod 1.1s ease-in-out infinite}
.mav.is-done .burst{animation:burst .9s cubic-bezier(.2,.7,.2,1) 1}.mav.is-done .face{animation:bob .7s cubic-bezier(.3,1.6,.5,1) 1}.mav.is-fail .face{animation:shake .6s ease-in-out 1}
.mav .pu{animation:wink 5s infinite}
}
@keyframes spin{to{transform:rotate(360deg)}}@keyframes ponder{0%,100%{transform:rotate(-4deg)}50%{transform:rotate(-2deg) translateY(-.6px)}}
@keyframes nod{50%{transform:translateY(.9px)}}@keyframes talk{from{transform:scaleY(.3)}to{transform:scaleY(1.1)}}
@keyframes burst{0%{opacity:.8;transform:scale(.9)}100%{opacity:0;transform:scale(1.35)}}@keyframes bob{40%{transform:translateY(-2px)}}
@keyframes shake{20%{transform:rotate(-6deg)}45%{transform:rotate(5deg)}70%{transform:rotate(-3deg)}}
@keyframes wink{0%,96%,100%{opacity:1}98%{opacity:.1}}@keyframes pulse{50%{opacity:.4}}@keyframes blink{50%{opacity:0}}
@keyframes enter{from{opacity:0;transform:translateY(10px)}}
@keyframes glow{0%{opacity:1;box-shadow:0 0 0 2px #F1DFA6,0 0 36px 8px rgba(201,165,90,.6)}100%{opacity:1;box-shadow:0 0 0 2px rgba(201,165,90,0),0 0 0 0 rgba(201,165,90,0)}}
@keyframes click{0%{box-shadow:0 0 0 0 rgba(241,223,166,.9)}100%{box-shadow:0 0 0 24px rgba(241,223,166,0)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

/** The part of the page a command changed: watch the page while it runs, then pick the most telling visible element. */
function watchChanges(host) {
  const seen = [];
  const obs = new MutationObserver((list) => {
    for (const m of list) {
      let el = m.type === 'characterData' ? m.target.parentElement : m.target;
      if (m.type === 'childList') for (const n of m.addedNodes) if (n.nodeType === 1) seen.push(n);
      if (el && el.nodeType === 1) seen.push(el);
    }
  });
  obs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true,
    attributeFilter: ['class', 'aria-pressed', 'aria-checked', 'aria-selected', 'data-state', 'value', 'style', 'src', 'title'] });
  return () => {
    obs.disconnect();
    const vw = innerWidth;
    const vh = innerHeight;
    // the newest change that is on screen and is a part, not the whole page
    for (const el of seen.reverse()) {
      if (!el.isConnected || el === host || el.closest?.('[data-crisalida-agent],[data-crisalida-marty]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
      if (r.width * r.height > vw * vh * 0.45) continue;
      return el;
    }
    return null;
  };
}

export function mountMarty({ tool, commands, run }) {
  const T = HATS[tool];
  if (!T || typeof document === 'undefined' || document.querySelector('[data-crisalida-marty]')) return null;
  const host = document.createElement('div');
  host.setAttribute('data-crisalida-marty', '');
  const root = host.attachShadow({ mode: 'open' });
  const KEY = `crisalida-marty-${tool}`;
  const saved = (() => { try { return JSON.parse(sessionStorage.getItem(KEY) || '{}'); } catch { return {}; } })();
  const pos = (() => { try { return JSON.parse(localStorage.getItem('crisalida-marty-pos') || 'null'); } catch { return null; } })();
  root.innerHTML = `<style>${CSS}</style><div class="ui">
<button class="launch" type="button" aria-label="Open Marty" title="Marty"><span class="mav is-idle">${FACE}</span><span class="badge"></span></button>
<section class="panel" aria-label="Marty">
 <div class="head"><span class="mav is-idle">${FACE}</span>
  <div class="id"><div class="name"><b>Marty</b><span class="cap">${esc(T.hat)}</span></div><span class="status">${esc(T.hello)}</span></div>
  <button class="x" type="button" aria-label="Hide Marty" title="Hide">–</button></div>
 <div class="feed" role="log" aria-live="polite"></div>
 <div class="foot"><div class="box"><textarea rows="1" placeholder="${esc(T.ask)}" aria-label="Message to Marty"></textarea><button class="btn send" type="button">Send</button></div>
  <div class="brain">Thinks with the AI you picked on the start page.</div></div>
</section>
<div class="cur"><span class="dot"></span><span class="tag">Marty</span></div><div class="ringbox"></div></div>`;
  (document.body || document.documentElement).appendChild(host);
  const $ = (s) => root.querySelector(s);
  if (T.spot?.right) $('.launch').style.setProperty('--mx', `${T.spot.right}px`);
  const launch = $('.launch');
  const panel = $('.panel');
  const feed = $('.feed');
  const input = $('textarea');
  const send = $('.send');
  const status = $('.status');
  const brain = $('.brain');
  const faces = [...root.querySelectorAll('.mav')];
  const cur = $('.cur');
  const ring = $('.ringbox');
  let history = Array.isArray(saved.history) ? saved.history.slice(-30) : [];
  let working = false;
  let outside = 0;

  /* ── place and show ── */
  function place() {
    const w = panel.offsetWidth || 380;
    const h = panel.offsetHeight || 600;
    let x = pos?.x ?? innerWidth - w - 18;
    let y = pos?.y ?? innerHeight - h - 84;
    x = Math.max(8, Math.min(innerWidth - w - 8, x));
    y = Math.max(8, Math.min(innerHeight - h - 8, y));
    panel.style.left = `${x}px`;
    panel.style.top = `${y}px`;
  }
  const isOpen = () => panel.classList.contains('on');
  function open(on, focus = true) {
    panel.classList.toggle('on', on);
    launch.style.display = on ? 'none' : '';
    launch.setAttribute('aria-expanded', String(on));
    try { localStorage.setItem('crisalida-marty-open', on ? '1' : '0'); } catch { /* private mode */ }
    document.querySelectorAll('[data-crisalida-agent]').forEach((n) => { n.style.display = on ? 'none' : ''; });   // the small note: the panel says it all
    if (on) { place(); feed.scrollTop = feed.scrollHeight; if (focus) input.focus(); }
    else if (focus) launch.focus();
  }
  launch.addEventListener('click', () => open(true));
  $('.x').addEventListener('click', () => open(false));
  addEventListener('resize', () => { if (isOpen()) place(); });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); open(false); } });
  // drag by the head
  const head = $('.head');
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = panel.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    head.style.cursor = 'grabbing';
    const move = (ev) => { panel.style.left = `${Math.max(8, Math.min(innerWidth - r.width - 8, ev.clientX - dx))}px`; panel.style.top = `${Math.max(8, Math.min(innerHeight - r.height - 8, ev.clientY - dy))}px`; };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.style.cursor = '';
      const p = panel.getBoundingClientRect();
      try { localStorage.setItem('crisalida-marty-pos', JSON.stringify({ x: Math.round(p.left), y: Math.round(p.top) })); } catch { /* */ }
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up, { once: true });
  });

  /* ── the face, the status, the feed ── */
  let moodTimer = 0;
  function mood(m) {
    clearTimeout(moodTimer);
    for (const f of faces) f.setAttribute('class', `mav is-${m}`);
    if (m === 'done' || m === 'fail') moodTimer = setTimeout(() => mood('idle'), 2600);
  }
  const busy = () => launch.classList.toggle('busy', working || outside > 0);
  const say = (t) => { status.textContent = t; };
  function add(html) {
    const d = document.createElement('div');
    d.innerHTML = html.trim();
    const el = d.firstElementChild;
    feed.appendChild(el);
    while (feed.children.length > 80) feed.firstElementChild.remove();
    feed.scrollTop = feed.scrollHeight;
    return el;
  }
  function remember(entry) {
    history.push(entry);
    history = history.slice(-30);
    try { sessionStorage.setItem(KEY, JSON.stringify({ history })); } catch { /* full */ }
  }
  async function typeOut(text) {
    const el = add('<div class="mt"><span class="who">Marty</span><span class="caret"></span></div>');
    const span = el.lastElementChild;
    if (reduced()) { span.textContent = text; span.className = ''; return; }
    for (let k = 1; k <= text.length; k += 2) { span.textContent = text.slice(0, k); feed.scrollTop = feed.scrollHeight; await sleep(12); }
    span.textContent = text;
    span.className = '';
  }
  // what was said before (this tab, this session)
  for (const h of history) {
    if (h.role === 'user') add(`<div class="you">${esc(h.text)}</div>`);
    else if (h.role === 'marty') add(`<div class="mt"><span class="who">Marty</span>${esc(h.text)}</div>`);
  }

  /* ── the pointer and the light ── */
  let curTimer = 0;
  function pointAt(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!reduced()) {
      clearTimeout(curTimer);
      cur.style.opacity = '1';
      cur.style.transform = `translate(${Math.round(r.left + Math.min(r.width / 2, 60))}px, ${Math.round(r.top + r.height / 2)}px)`;
      const dot = cur.firstElementChild;
      setTimeout(() => { dot.classList.remove('click'); void dot.offsetWidth; dot.classList.add('click'); }, 650);
      curTimer = setTimeout(() => { cur.style.opacity = '0'; }, 2600);
    }
    Object.assign(ring.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    ring.classList.remove('on');
    void ring.offsetWidth;
    ring.classList.add('on');
  }

  /* ── one command at a time (Marty's and outside ones take turns; status, stop and the like never wait) ── */
  let chain = Promise.resolve();
  function inTurn(name, fn) {
    if (QUIET.has(name)) return fn();
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  }

  /* ── the AI ── */
  async function aiState() {
    try {
      const r = await fetch(new URL('../api/hub/ai', document.baseURI), { cache: 'no-store' });
      const s = await r.json();
      if (s.ready && s.label) brain.textContent = `Thinks with ${s.label}, picked on the start page.`;
      else brain.innerHTML = `${esc(s.missing || 'No AI is picked yet.')} <a href="${esc(new URL('../index.html', document.baseURI).href)}">Start page</a>`;
      return s;
    } catch { return null; }
  }
  void aiState();
  async function ask(messages) {
    const r = await fetch(new URL('../api/hub/marty', document.baseURI), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool, messages }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || body.detail || `The AI did not answer (${r.status}).`);
    return String(body.text || '');
  }
  async function statusText() {
    try {
      const res = await run('status', [], {});
      return (typeof res === 'string' ? res : res?.text || '').slice(0, 2500);
    } catch (e) { return `(status failed: ${e.message})`; }
  }
  function system(state) {
    const list = commands.map((c) => `${c.usage} — ${c.text}`).join('\n');
    return [
      `You are Marty, the helper inside ${document.title || tool} of Crisálida Studio. Here you are the ${T.hat.toLowerCase()}. ${T.craft}`,
      'How you talk: like a warm friend texting, in plain easy words and full sentences, one or two sentences at a time. No hype, no jargon without explaining it. Answer in the language the person uses.',
      'You change the page ONLY with the commands listed below. They run in the open page in front of the person, and Undo takes them back.',
      'Answer in exactly this form, with nothing else:',
      'SAY: <what you tell the person>',
      'DO: <one command line exactly as in the list, without "crisalida" in front>',
      '(as many DO lines as needed, or none)',
      'After your commands run you get their results. Then send more DO lines, or only a SAY line when you are finished.',
      `Commands that use the GPU (${T.gpu.join(', ')}) need the person's yes, but do not ask in words: just send the DO line, and the page shows them a Yes button before it runs. In your SAY, tell them what it will render and roughly how long it takes.`,
      'Never delete, forget or replace the person\'s work unless they asked for exactly that. If a command fails, say so honestly in plain words.',
      'You cannot use --file (it reads from the computer, and only the person\'s terminal AI can do that). To open something, use a path or number that a list command (like clips) gave you, exactly as it printed it, or ask the person to open the file in the page.',
      `Commands:\n${list}`,
      `What is open now (from status):\n${state}`,
    ].join('\n\n');
  }

  async function confirmGpu(line) {
    mood('asking');
    say('Waiting for your yes');
    const box = add(`<div class="ask"><span>This uses your GPU: <b>${esc(line)}</b></span><div class="row"><button class="btn" type="button">Yes, go</button><button class="btn q" type="button">Not now</button></div></div>`);
    const [yes, no] = box.querySelectorAll('button');
    yes.focus();
    const ok = await new Promise((done) => { yes.onclick = () => done(true); no.onclick = () => done(false); });
    yes.disabled = true; no.disabled = true;
    return ok;
  }

  async function doLine(line) {
    const { name, args, flags } = parseLine(line);
    if (!name) return { line, ok: false, text: 'Empty command.' };
    if (!commands.some((c) => c.usage.split(' ')[0] === name)) return { line, ok: false, text: `There is no command "${name}" here.` };
    if (T.gpu.includes(name) && !(await confirmGpu(line))) return { line, ok: false, text: 'The person said not now. Do not run it.' };
    const chip = add(`<div class="act run">${CHECK}<span>${esc(line)}</span></div>`);
    mood('writing');
    say(`Working: ${name}…`);
    try {
      const res = await inTurn(name, async () => {
        const stop = watchChanges(host);
        try { return await run(name, args, flags); } finally { await sleep(120); pointAt(stop()); }
      });
      chip.classList.remove('run');
      const text = typeof res === 'string' ? res : res?.text || 'Done.';
      return { line, ok: true, text };
    } catch (e) {
      chip.classList.remove('run');
      chip.classList.add('bad');
      return { line, ok: false, text: e instanceof Error ? e.message : String(e) };
    }
  }

  async function talk(words) {
    if (working || !words.trim()) return;
    working = true; busy();
    send.disabled = true;
    input.value = '';
    add(`<div class="you">${esc(words)}</div>`);
    remember({ role: 'user', text: words });
    mood('thinking');
    say('Thinking…');
    try {
      const msgs = [{ role: 'system', content: system(await statusText()) }];
      for (const h of history.slice(-12, -1)) msgs.push({ role: h.role === 'user' ? 'user' : 'assistant', content: h.role === 'user' ? h.text : `SAY: ${h.text}` });
      msgs.push({ role: 'user', content: words });
      let last = '';
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const answer = await ask(msgs);
        const { say: told, run: todo } = readAnswer(answer);
        if (told && told !== last) { mood('writing'); await typeOut(told); remember({ role: 'marty', text: told }); last = told; }
        if (!todo.length) break;
        msgs.push({ role: 'assistant', content: answer });
        const results = [];
        for (const line of todo.slice(0, 8)) {
          const r = await doLine(line);
          results.push(`${r.ok ? 'OK' : 'FAILED'} ${r.line}\n${String(r.text).slice(0, 700)}`);
          if (!r.ok && /not now/i.test(r.text)) break;
          await sleep(180);
        }
        msgs.push({ role: 'user', content: `RESULTS:\n${results.join('\n\n')}\n\nContinue. Do not repeat a command that already worked. Send more DO lines only if something is still missing, otherwise only a SAY line.` });
        mood('thinking');
        say('Checking what changed…');
      }
      mood('done');
      say('Done. Undo takes back any of it.');
    } catch (e) {
      mood('fail');
      const why = e instanceof Error ? e.message : String(e);
      add(`<div class="act bad">${CHECK}<span>${esc(why)}</span></div>`);
      say('Something went wrong.');
      void aiState();
    } finally {
      working = false; busy();
      send.disabled = false;
      input.focus();
    }
  }
  send.addEventListener('click', () => talk(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void talk(input.value); }
  });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(120, input.scrollHeight)}px`; });

  if ((() => { try { return localStorage.getItem('crisalida-marty-open') === '1'; } catch { return false; } })()) open(true, false);

  /* ── commands from outside (the command line: Claude Code, OpenCode, Antigravity, a terminal) ── */
  let n = 0;
  return {
    inTurn,
    before(cmd, from) {
      if (QUIET.has(cmd.name) && cmd.name !== 'stop') return null;
      outside += 1; busy();
      const id = `ag${n += 1}`;
      const said = [cmd.name, ...(cmd.args || []).map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
      const card = add(`<div class="ag" id="${id}"><span class="who">${esc(from || 'From the terminal')}</span><code>${esc(said)}</code><br><span class="st run">Running</span></div>`);
      if (!working) { mood('writing'); say(`${from || 'The terminal'} asked: ${cmd.name}`); }
      return { card, stop: watchChanges(host) };
    },
    async after(token, ok, text) {
      if (!token) return;
      outside = Math.max(0, outside - 1); busy();
      await sleep(120);
      pointAt(token.stop());
      const st = token.card.querySelector('.st');
      st.className = `st ${ok ? 'ok' : 'bad'}`;
      st.textContent = ok ? 'Done' : 'Failed';
      if (!ok && text) token.card.insertAdjacentHTML('beforeend', `<div style="margin-top:6px;font-size:12.5px;color:#d98c7a">${esc(String(text).slice(0, 200))}</div>`);
      if (!working && !outside) { mood(ok ? 'done' : 'fail'); say(ok ? 'Done. Undo takes back any of it.' : 'That one did not work.'); }
    },
  };
}
