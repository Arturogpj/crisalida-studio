/* Crisálida Pictures · the studio's AI menu
   One menu for the start page and every tool. What is chosen here is what every tool uses.

     <script type="module" src="../shared/ai.js"></script>
     window.crisalidaAI.open()                       open the menu
     window.crisalidaAI.get()                        a promise of the choice (never contains a key)
     window.addEventListener('crisalida-ai', (e) => e.detail)   told whenever it is read or changed

   The choice is kept by the studio on this computer (hub/ai.py). Everything lives in a shadow root. */

const API = new URL('../api/hub/ai', import.meta.url).href;
const ASK = new URL('../score/api/llm', import.meta.url).href;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const WHERE = [
  { id: 'wangp', name: 'WanGP', line: 'The model inside WanGP, on your graphics card. Free.' },
  { id: 'lmstudio', name: 'LM Studio', line: 'A model you run on this computer. Free.' },
  { id: 'claude', name: 'Claude Code', line: 'Claude Code on this computer, with your own login.' },
  { id: 'openrouter', name: 'OpenRouter', line: 'Hundreds of models online, some free. Needs your key.' },
  { id: 'opencode', name: 'OpenCode', line: 'Zen and Go models online. Needs your key.' },
  { id: 'paired', name: 'Your AI', line: 'Claude, OpenCode or any AI app with the studio\'s connector, paired with a code.' },
];
const APPS = ['claude', 'opencodeapp', 'paired'];   // opencodeapp stays for a choice made before; the menu no longer offers it
// An AI app pairs through the connector (cli/mcp.mjs); installing the connector is on the start page
const CONNECT_PAGE = location.hostname.endsWith('.crisalida.pictures') ? 'https://studio.crisalida.pictures/#connect' : new URL('../index.html#connect', import.meta.url).href;
const CLAUDE_APP = '<p class="say">Using the Claude app? Pick <b>Your AI</b>.</p>';
const PAIR_HOW = (code) => `<p class="code" aria-label="Pairing code">${esc(code)}</p>
  <p class="say">In your AI app, write: <b>pair with Helicon ${esc(code)}</b>. Leave that chat open, and talk to it here in Marty's panel from then on.</p>
  <p class="say">Your app needs the studio's connector once: <a href="${CONNECT_PAGE}" target="_blank" rel="noreferrer">Connect your AI</a>.</p>`;
const nameOf = (id) => WHERE.find((w) => w.id === id)?.name || id;

let state = null;
const announce = (data) => { state = data; window.dispatchEvent(new CustomEvent('crisalida-ai', { detail: data })); };

async function call(url, init) {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.detail || data.error || 'The studio is not answering.');
  return data;
}
const read = async () => { announce(await call(API)); return state; };

const CSS = `
:host { --gold:#C9A55A; --gold-hi:#F1DFA6; --gold-dim:rgba(201,165,90,.45); --ivory:#EDE6D6; --ivory-2:rgba(237,230,214,.72); --ivory-3:rgba(237,230,214,.52);
  --line:rgba(237,230,214,.13); --line-2:rgba(237,230,214,.30); --alive:#5FD4E8; --vein:#e0566a;
  --ui:'Author','Space Grotesk',system-ui,sans-serif; --display:'Bonny','Boska',Georgia,serif; --serif:'Boska',Georgia,serif; --mono:'Courier Prime','Courier New',monospace;
  position: fixed; inset: 0; z-index: 2147482000; display: none; color-scheme: dark; }
:host([open]) { display: block; }
* { box-sizing: border-box; margin: 0; }
.scrim { position: absolute; inset: 0; background: rgba(0,0,0,.78); }
.panel { position: absolute; left: 50%; top: 50%; transform: translate(-50%,-50%); width: min(880px, calc(100vw - 24px)); max-height: calc(100vh - 24px);
  display: grid; grid-template-rows: auto 1fr auto; background: #070707; border: 1px solid var(--line-2); color: var(--ivory); font: 300 15px/1.55 var(--ui); text-align: left; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
:focus-visible { outline: 1px solid var(--gold); outline-offset: 3px; }
header { display: flex; align-items: flex-end; gap: 18px; padding: 24px 32px 18px; border-bottom: 1px solid var(--line); }
h1 { font: 400 54px/.84 var(--display); text-transform: uppercase; padding-top: 4px; }
header p { font: 400 16px/1.35 var(--serif); color: var(--ivory-2); padding-bottom: 2px; }
.close { margin-left: auto; align-self: flex-start; font: 400 11px/1 var(--ui); letter-spacing: .3em; text-transform: uppercase; color: var(--ivory-2); }
.close:hover { color: var(--ivory); }
.body { overflow: auto; padding: 0 32px 26px; }
.cap { display: block; font: 400 11px/1 var(--ui); letter-spacing: .38em; text-transform: uppercase; color: var(--ivory-3); padding: 24px 0 12px; }
.where { display: grid; grid-template-columns: repeat(3,1fr); border: 1px solid var(--line); }
.where button { position: relative; padding: 16px 16px 14px; display: flex; flex-direction: column; gap: 8px; min-height: 112px; }
.where button:not(:nth-child(3n+1)) { border-left: 1px solid var(--line); }
.where button:nth-child(n+4) { border-top: 1px solid var(--line); }
.where button::before { content: ''; position: absolute; left: 0; right: 0; top: -1px; height: 1px; background: transparent; }
.where button:hover { background: rgba(237,230,214,.04); }
.where button[aria-pressed="true"] { background: rgba(237,230,214,.07); }
.where button[aria-pressed="true"]::before { background: var(--gold); }
.where b { font: 400 28px/1 var(--display); text-transform: uppercase; }
.where small { font: 300 12.5px/1.45 var(--ui); color: var(--ivory-2); }
.dot { margin-top: auto; display: flex; align-items: center; gap: 8px; font: 400 10px/1.3 var(--ui); letter-spacing: .24em; text-transform: uppercase; color: var(--ivory-3); }
.dot::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: rgba(237,230,214,.3); flex: none; }
.dot.on::before { background: var(--alive); }
.pane { padding-top: 14px; display: flex; flex-direction: column; gap: 10px; }
.say { font: 300 13.5px/1.55 var(--ui); color: var(--ivory-2); }
.pane > input { flex: none; }
.say a { color: var(--ivory); text-underline-offset: 3px; }
.row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
input { flex: 1; min-width: 0; height: 40px; padding: 0 12px; background: transparent; border: 1px solid var(--line-2); color: var(--ivory); font: 400 13px var(--mono); }
input::placeholder { color: var(--ivory-3); }
.btn { height: 40px; padding: 0 18px; border: 1px solid var(--gold-dim); font: 400 11px/1 var(--ui); letter-spacing: .3em; text-transform: uppercase; white-space: nowrap; }
.btn:hover { border-color: var(--gold); color: var(--gold-hi); }
.btn.quiet { border-color: var(--line-2); }
.list { max-height: 214px; overflow: auto; border: 1px solid var(--line); }
.list button { width: 100%; display: flex; align-items: center; gap: 12px; padding: 9px 12px; font: 400 13px/1.3 var(--mono); border-left: 1px solid transparent; }
.list button + button { border-top: 1px solid var(--line); }
.list button:hover { background: rgba(237,230,214,.05); }
.list button[aria-pressed="true"] { border-left-color: var(--gold); background: rgba(237,230,214,.08); }
.list .n { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag { font: 400 9.5px/1 var(--ui); letter-spacing: .22em; text-transform: uppercase; color: var(--ivory-3); white-space: nowrap; }
.more { padding: 9px 12px; font-size: 12px; color: var(--ivory-3); }
.split { margin-top: 24px; border-top: 1px solid var(--line); }
.two { display: flex; border: 1px solid var(--line); width: max-content; max-width: 100%; }
.two button { padding: 10px 18px; font: 400 13px/1.2 var(--ui); }
.two button + button { border-left: 1px solid var(--line); }
.two button[aria-pressed="true"] { background: var(--ivory); color: #0b0b0b; }
footer { display: flex; align-items: center; gap: 16px; padding: 16px 32px; border-top: 1px solid var(--line); }
.using { min-width: 0; flex: 1; }
.using span { display: block; font: 400 10px/1.4 var(--ui); letter-spacing: .3em; text-transform: uppercase; color: var(--ivory-3); }
.using b { font: 400 14px/1.4 var(--mono); overflow-wrap: anywhere; }
.result { font-size: 13px; color: var(--ivory-2); padding: 0 32px 12px; }
.bad { color: var(--vein); }
.code { font: 400 64px/1 var(--display); letter-spacing: .18em; color: var(--gold-hi); padding: 6px 0 4px; }
@media (max-width: 720px) {
  .where { grid-template-columns: 1fr 1fr; } .where button:nth-child(n) { border-left: 0; } .where button:nth-child(even) { border-left: 1px solid var(--line); }
  .where button:nth-child(n+3) { border-top: 1px solid var(--line); }
  header, footer { padding-left: 18px; padding-right: 18px; } .body, .result { padding-left: 18px; padding-right: 18px; } header p { display: none; }
}
`;

class CrisalidaAI extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.view = { main: null, prompts: null };   // which "where" is being looked at, per role
    this.search = { main: '', prompts: '' };
    this.lists = {};
    this.different = false;
    this.result = '';
    this.bad = false;
    this.shadowRoot.innerHTML = `<style>${CSS}</style><div class="scrim"></div>
      <section class="panel" role="dialog" aria-modal="true" aria-labelledby="t">
        <header><h1 id="t">AI</h1><p>One model for the whole studio.</p><button class="close" data-do="close">Close</button></header>
        <div class="body"></div>
        <div></div>
      </section>`;
    this.shadowRoot.querySelector('.scrim').addEventListener('click', () => this.close());
    this.shadowRoot.addEventListener('click', (e) => { const el = e.target.closest('[data-do]'); if (el) this.act(el.dataset); });
    this.shadowRoot.addEventListener('input', (e) => {
      const role = e.target.dataset.search;
      if (role) { this.search[role] = e.target.value; this.fillList(role); }
    });
    this.shadowRoot.addEventListener('keydown', (e) => {
      e.stopPropagation();   // the tool underneath has keys of its own
      if (e.key === 'Escape') this.close();
      if (e.key === 'Enter' && e.target.dataset.key) this.act({ do: 'savekey', name: e.target.dataset.key });
      if (e.key === 'Enter' && e.target.dataset.url !== undefined) this.act({ do: 'saveurl' });
    });
  }

  async open() {
    this.setAttribute('open', '');
    this.result = ''; this.bad = false;
    this.shadowRoot.querySelector('.body').innerHTML = '<p class="say" style="padding-top:24px">Looking at what you have…</p>';
    try {
      await read();
    } catch (e) {
      this.shadowRoot.querySelector('.body').innerHTML = `<p class="say bad" style="padding-top:24px">${esc(e.message)}</p>`;
      return;
    }
    this.view.main = state.main?.provider || (state.providers.wangp.ready ? 'wangp' : 'openrouter');
    this.view.prompts = state.prompts?.provider || this.view.main;
    this.different = !!state.prompts;
    this.render();
    this.shadowRoot.querySelector('.close').focus();
  }

  close() { this.removeAttribute('open'); clearTimeout(this.pairTimer); }

  /** While the pairing code shows, look every 2 s; once the app paired, choose it. */
  watchPair(role) {
    clearTimeout(this.pairTimer);
    this.pairTimer = setTimeout(async () => {
      if (!this.hasAttribute('open') || this.view[role] !== 'paired') return;
      try { await read(); } catch { return this.watchPair(role); }
      const p = state.providers.paired;
      if (p.ready && state[role]?.provider !== 'paired') return this.put({ [role]: { provider: 'paired', model: '' } });
      if (p.ready !== this.pairSeen) { this.pairSeen = p.ready; return this.render(); }
      return this.watchPair(role);
    }, 2000);
  }

  async put(change) {
    try {
      announce(await call(API, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }));
      this.result = ''; this.bad = false;
    } catch (e) { this.result = e.message; this.bad = true; }
    this.render();
  }

  async act({ do: what, role, id, model, plan, name }) {
    const root = this.shadowRoot;
    if (what === 'close') return this.close();
    if (what === 'where') {
      this.view[role] = id; this.search[role] = '';
      if (id === 'wangp' && state.providers.wangp.ready) return this.put({ [role]: { provider: 'wangp' } });
      if (APPS.includes(id) && state.providers[id].ready && state[role]?.provider !== id) return this.put({ [role]: { provider: id, model: '' } });
      return this.render();
    }
    if (what === 'pick') return this.put({ [role]: { provider: this.view[role], model, plan } });
    if (what === 'same') { this.different = false; return this.put({ prompts: null }); }
    if (what === 'different') { this.different = true; return this.render(); }
    if (what === 'savekey') {
      const value = root.querySelector(`input[data-key="${name}"]`)?.value.trim();
      return value ? this.put({ keys: { [name]: value } }) : undefined;
    }
    if (what === 'removekey') return this.put({ keys: { [name]: '' } });
    if (what === 'saveurl') { delete this.lists.lmstudio; return this.put({ lmstudio_url: root.querySelector('input[data-url]').value }); }
    if (what === 'test') {
      this.result = 'Asking it to say hello…'; this.bad = false; this.render();
      const from = Date.now();
      try {
        const data = await call(ASK, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'Say hello to the writer in one short sentence.' }], max_tokens: 800 }) });
        const words = (data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (!words) throw new Error('It answered with nothing. Try another model.');
        this.result = `It works (${Math.max(1, Math.round((Date.now() - from) / 1000))} s): ${words.slice(0, 220)}`;
      } catch (e) { this.result = e.message; this.bad = true; }
      this.render();
    }
    return undefined;
  }

  status(id) {
    const p = state.providers[id];
    if (id === 'wangp') return [p.ready, p.ready ? (p.name || 'Ready') : 'Not ready'];
    if (id === 'lmstudio') return [p.ready, p.ready ? `${p.count} model${p.count === 1 ? '' : 's'}` : 'Not running'];
    if (id === 'paired') return [p.ready, p.ready ? `${p.name} connected` : 'Not paired'];
    if (APPS.includes(id)) return [p.ready, p.ready ? 'Found' : 'Not installed'];
    return [p.ready, p.ready ? 'Key saved' : 'No key yet'];
  }

  chooser(role) {
    const at = this.view[role];
    const chosen = state[role];
    // a studio from before a box existed does not know it yet: leave that box out
    return `<div class="where">${WHERE.filter((w) => state.providers[w.id]).map((w) => {
      const [on, text] = this.status(w.id);
      return `<button data-do="where" data-role="${role}" data-id="${w.id}" aria-pressed="${at === w.id}">
        <b>${w.name}</b><small>${w.line}</small><span class="dot${on ? ' on' : ''}">${esc(text)}</span></button>`;
    }).join('')}</div><div class="pane">${this.pane(role, at, chosen)}</div>`;
  }

  pane(role, at, chosen) {
    const p = state.providers[at];
    if (at === 'wangp') {
      if (!p.ready) return `<p class="say">${esc(p.detail)}</p>`;
      return `<p class="say"><b>${esc(p.name)}</b>. It waits for renders to finish, so the first answer can take a while. It sees your pictures too (a video reaches it as still frames).${chosen?.provider === 'wangp' ? '' : ' Press the WanGP box to use it.'}</p>`;
    }
    if (at === 'lmstudio') {
      const address = `<div class="row"><input data-url value="${esc(p.url)}" aria-label="LM Studio address"><button class="btn quiet" data-do="saveurl">Look again</button></div>`;
      if (!p.ready) return `<p class="say">Open <a href="https://lmstudio.ai" target="_blank" rel="noreferrer">LM Studio</a>, load a model, and switch its server on (Developer tab). Then press Look again.</p>${address}`;
      return `${this.listBox(role, at)}${address}`;
    }
    if (at === 'paired') {
      this.watchPair(role);
      if (!p.ready) return PAIR_HOW(p.code);
      return `<p class="say"><b>${esc(p.name)}</b> is answering for Marty. It reads words only. Close its chat, or pick another AI here, to stop.</p>
        <p class="say">To use another chat or app instead, write there: <b>pair with Helicon ${esc(p.code)}</b>.</p>`;
    }
    if (APPS.includes(at)) {
      if (!p.ready) return `<p class="say">${esc(p.detail)}</p>${at === 'claude' ? CLAUDE_APP : ''}`;
      return `<p class="say">It reads words only, not pictures. What it costs is whatever your login there costs.</p>${this.listBox(role, at)}`;
    }
    const link = at === 'openrouter' ? 'https://openrouter.ai/settings/keys' : 'https://opencode.ai/auth';
    const key = p.ready
      ? `<div class="row"><span class="say">Key saved on this computer, ending ${esc(p.ends)}.</span><button class="btn quiet" data-do="removekey" data-name="${at}">Remove</button></div>`
      : `<div class="row"><input type="password" autocomplete="off" data-1p-ignore data-lpignore="true" data-key="${at}" placeholder="Paste your ${nameOf(at)} key"><button class="btn" data-do="savekey" data-name="${at}">Save key</button></div>
         <p class="say">No key? <a href="${link}" target="_blank" rel="noreferrer">Get one from ${nameOf(at)}</a>. It stays on this computer.</p>`;
    return `${key}${this.listBox(role, at)}`;
  }

  listBox(role, at) {
    return `<input data-search="${role}" value="${esc(this.search[role])}" placeholder="Search models" aria-label="Search models">
      <div class="list" data-list="${role}" data-from="${at}"><p class="more">Loading models…</p></div>`;
  }

  async fillList(role) {
    const box = this.shadowRoot.querySelector(`[data-list="${role}"]`);
    if (!box) return;
    const at = box.dataset.from;
    try {
      this.lists[at] ||= (await call(`${API}/models/${at}`)).models;
    } catch (e) { box.innerHTML = `<p class="more bad">${esc(e.message)}</p>`; return; }
    const words = this.search[role].toLowerCase().split(/\s+/).filter(Boolean);
    const chosen = state[role]?.provider === at ? state[role] : null;
    const is = (m) => !!chosen && chosen.model === m.id && (at !== 'opencode' || chosen.plan === m.plan);
    const found = this.lists[at].filter((m) => words.every((w) => `${m.id} ${m.name} ${m.free ? 'free' : ''} ${m.plan || ''}`.toLowerCase().includes(w)));
    const shown = [...found.filter(is), ...found.filter((m) => !is(m))].slice(0, 80);
    box.innerHTML = shown.map((m) => `<button data-do="pick" data-role="${role}" data-model="${esc(m.id)}" data-plan="${esc(m.plan || '')}" aria-pressed="${is(m)}">
        <span class="n">${esc(m.name)}</span>${m.free ? '<span class="tag">free</span>' : ''}${m.sees ? '<span class="tag">sees pictures</span>' : ''}${m.plan ? `<span class="tag">${esc(m.plan)}</span>` : ''}</button>`).join('')
      + (found.length > shown.length ? `<p class="more">${found.length - shown.length} more. Type to narrow them down.</p>` : '')
      + (found.length ? '' : '<p class="more">Nothing matches.</p>');
  }

  render() {
    const root = this.shadowRoot;
    const body = root.querySelector('.body');
    const top = body.scrollTop;
    body.innerHTML = `<span class="cap">Where it runs</span>${this.chooser('main')}
      <div class="split"><span class="cap">Video prompts</span>
        <p class="say" style="padding-bottom:10px">Calliope's canvas writes the prompts for your renders. It can use the same model or its own.</p>
        <div class="two"><button data-do="same" aria-pressed="${!this.different}">Same model</button><button data-do="different" aria-pressed="${this.different}">A different one</button></div>
        ${this.different ? `<div style="padding-top:14px">${this.chooser('prompts')}</div>` : ''}
      </div>`;
    body.scrollTop = top;
    const using = state.main ? `${esc(state.label)}  ·  ${nameOf(state.main.provider)}` : 'Nothing yet';
    const prompts = state.prompts ? `<span>Video prompts</span><b>${esc(state.prompts_label)}  ·  ${nameOf(state.prompts.provider)}</b>` : '';
    root.querySelector('.panel').lastElementChild.innerHTML = `
      ${this.result ? `<p class="result${this.bad ? ' bad' : ''}" role="status">${esc(this.result)}</p>` : ''}
      ${!this.result && state.main && !state.ready ? `<p class="result bad">${esc(state.missing)}</p>` : ''}
      <footer><div class="using"><span>In use everywhere</span><b>${using}</b>${prompts}</div>
        ${state.main && state.ready ? '<button class="btn quiet" data-do="test">Test</button>' : ''}<button class="btn" data-do="close">Done</button></footer>`;
    this.fillList('main');
    if (this.different) this.fillList('prompts');
  }
}

if (!customElements.get('crisalida-ai')) {
  customElements.define('crisalida-ai', CrisalidaAI);
  let box = null;
  const element = () => box || (box = document.body.appendChild(document.createElement('crisalida-ai')));
  window.crisalidaAI = { open: () => element().open(), get: () => (state ? Promise.resolve(state) : read()), refresh: read };
  window.dispatchEvent(new Event('crisalida-ai-loaded'));
}
