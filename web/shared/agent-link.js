/* Crisálida Pictures · the AI link
   Lets the `crisalida` command (run by the user, or by the user's AI of choice: Claude Code, OpenCode, Gemini, Antigravity…)
   drive THIS open page. Every command runs here, through the page's own actions, so the user sees each change happen and
   can undo it with the page's own Undo. Nothing runs in the background behind the page.

     import { linkTool } from '../shared/agent-link.js';
     linkTool('score', [
       { usage: 'tempo <bpm>', text: 'Set the tempo.', run: async ({ args, flags, progress, fetchFile, need }) => ({ text, data }) },
     ]);

   How it works: the hub keeps a small relay (`<hub>/api/hub/cli/…`, the same wire protocol as Calliope's `holy` helper).
   This page keeps one request open to it ("anything for me?"). `crisalida <tool> <command…>` hands a command to the newest
   visible tab of that tool; the page runs it and posts the answer back. Same origin, so no pairing and no key.
   On a page with no hub behind it (the hosted copies) the first request answers 404 and the link stops at once.

   A command's `run` gets { args, flags, files, progress(text), fetchFile(file) -> File, need(n) } and returns a string, or
   { text, data } (text for people, data for --json), or nothing. Throw an Error with a plain sentence to fail.
   `help` is built in (lists every command with its usage and text); a page may not define its own.

   Each command shows a small note at the bottom of the page: what the AI asked, then done or the error. */

const NOTE_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Fresh on every page load, never in sessionStorage: a duplicated tab copies sessionStorage, and two tabs with one id
   would keep answering each other's waiting request. */
const ids = {};
const tabId = (tool) => (ids[tool] ||= `${tool}-${Math.random().toString(36).slice(2, 10)}`);

/* ── the note: one line at the bottom of the page, in a shadow root so the page's styles never reach it ── */
let noteHost = null;
let noteTimer = 0;
function note(text, kind = 'busy') {
  if (typeof document === 'undefined') return;
  if (!noteHost) {
    noteHost = document.createElement('div');
    noteHost.setAttribute('data-crisalida-agent', '');
    const root = noteHost.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host { all: initial; }
      .n { position: fixed; left: 50%; bottom: 18px; transform: translate(-50%, 12px); z-index: 2147483000; opacity: 0;
        max-width: min(680px, calc(100vw - 32px)); display: flex; gap: 10px; align-items: baseline;
        padding: 9px 16px; border: 1px solid var(--cr-gold-dim, #8a7346); border-radius: 3px;
        background: var(--cr-coal, #141210); color: var(--cr-ivory, #eee6d6);
        font: 13px/1.4 var(--cr-ui, system-ui, sans-serif); box-shadow: 0 6px 24px rgba(0,0,0,.45);
        transition: opacity .25s ease, transform .25s ease; pointer-events: none; }
      .n.on { opacity: 1; transform: translate(-50%, 0); }
      .who { color: var(--cr-gold, #c9a45c); letter-spacing: .08em; text-transform: uppercase; font-size: 11px; flex: none; }
      .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .n.bad .who { color: #d98c7a; }
    </style><div class="n" role="status" aria-live="polite"><span class="who">AI</span><span class="t"></span></div>`;
    (document.body || document.documentElement).appendChild(noteHost);
  }
  const box = noteHost.shadowRoot.querySelector('.n');
  box.querySelector('.t').textContent = text;
  box.classList.toggle('bad', kind === 'bad');
  box.classList.add('on');
  clearTimeout(noteTimer);
  if (kind !== 'busy') noteTimer = setTimeout(() => box.classList.remove('on'), NOTE_MS);
}

const words = (cmd) => [cmd.name, ...(cmd.args || []), ...Object.entries(cmd.flags || {})
  .filter(([k]) => k !== 'json' && k !== 'text' && k !== 'from').map(([k, v]) => (v === true ? `--${k}` : `--${k} ${v}`))].join(' ').slice(0, 140);

/**
 * Link this page to the command line.
 * @param {string} tool  script | score | refine | grade
 * @param {Array<{usage: string, text: string, run: Function}>} commands
 * @param {{ base?: string, describe?: () => string }} [opts]  base = the relay (default ../api/hub/cli/);
 *        describe = one short line about what is open (shown by `crisalida status`).
 * @returns {{ stop: () => void, log: Array }} log = the commands run in this page load, newest last.
 */
export function linkTool(tool, commands, opts = {}) {
  const base = opts.base || new URL('../api/hub/cli/', document.baseURI).href;
  const byName = new Map();
  for (const c of commands) {
    const name = c.usage.split(' ')[0];
    if (name === 'help') throw new Error('agent-link: "help" is built in.');
    if (byName.has(name)) throw new Error(`agent-link: two commands are called "${name}".`);
    byName.set(name, c);
  }
  const helpRows = () => commands.map((c) => ({ usage: c.usage, text: c.text }));
  const log = [];
  let marty = null;   // Marty's panel (shared/marty.js), loaded once a hub answers

  /** One command, run the way the command line runs it. Marty's panel calls this too (no files, no progress line). */
  const runLocal = (name, args = [], flags = {}) => {
    const command = byName.get(name);
    if (!command) return Promise.reject(new Error(`There is no command "${name}" here.`));
    const words2 = words({ name, args, flags });
    note(words2);
    return Promise.resolve().then(() => command.run({
      args, flags, files: [],
      need: (n) => { if (args.length < n) throw new Error(`Usage: ${command.usage}`); },
      progress: (text) => note(`${words2} · ${text}`),
      fetchFile: async () => { throw new Error('Marty cannot read files from the computer (--file). Use a path from a list command, or open the file in the page.'); },
    })).then((r) => { note(`${words2} · done`, 'ok'); return r; }, (e) => { note(`${words2} · ${e instanceof Error ? e.message : e}`, 'bad'); throw e; });
  };
  const startMarty = () => {
    if (marty !== null || opts.marty === false) return;
    marty = false;
    import(new URL('./marty.js', import.meta.url).href)
      .then((m) => { marty = m.mountMarty({ tool, commands: helpRows(), run: runLocal }) || false; })
      .catch(() => { marty = false; });
  };
  // A hub behind this page (never on the hosted copies): Marty comes at once, not after the first long poll ends.
  if (opts.marty !== false) {
    fetch(new URL('../api/hub/ai', document.baseURI), { cache: 'no-store' }).then((r) => { if (r.ok) startMarty(); }).catch(() => {});
  }
  let alive = true;
  let focusAt = Date.now();
  addEventListener('focus', () => { focusAt = Date.now(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') focusAt = Date.now(); });

  const post = (path, body) => fetch(new URL(path, base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  async function handle(cmd) {
    const said = words(cmd);
    const entry = { at: Date.now(), command: said, ok: null };
    log.push(entry);
    if (log.length > 200) log.shift();
    let payload;
    try {
      let result;
      if (cmd.name === 'help' || !cmd.name) {
        const rows = helpRows();
        result = { data: rows, text: rows.map((r) => `  ${r.usage}\n      ${r.text}`).join('\n') };
      } else {
        const command = byName.get(cmd.name);
        if (!command) throw new Error(`There is no command "${cmd.name}" here. Run help for the list.`);
        // who sent it (the command line fills this in for Claude Code, OpenCode, Antigravity…); never passed to the command
        const from = typeof cmd.flags?.from === 'string' ? cmd.flags.from.slice(0, 60) : '';
        if (cmd.flags) delete cmd.flags.from;
        note(said);
        const token = marty ? marty.before(cmd, from) : null;
        try {
          const need = (n) => {
            if ((cmd.args || []).length < n) throw new Error(`Usage: ${command.usage}`);
          };
          const go = () => command.run({
            args: cmd.args || [],
            flags: cmd.flags || {},
            files: cmd.files || [],
            need,
            progress: (text) => { note(`${said} · ${text}`); post('tab/progress', { id: cmd.id, text: String(text) }).catch(() => {}); },
            fetchFile: async (f) => {
              const r = await fetch(new URL(f.path.replace(/^\//, ''), base));
              if (!r.ok) throw new Error(`Could not read ${f.name} from the command line (${r.status}).`);
              const blob = await r.blob();
              return new File([blob], f.name, { type: f.mime || blob.type });
            },
          });
          result = await (marty ? marty.inTurn(cmd.name, go) : go());
        } catch (e) {
          if (marty) void marty.after(token, false, e instanceof Error ? e.message : String(e));
          throw e;
        }
        if (marty) void marty.after(token, true, typeof result === 'string' ? result : result?.text);
        note(`${said} · done`, 'ok');
      }
      entry.ok = true;
      payload = { id: cmd.id, ok: true, result: result ?? { text: 'Done.' } };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      entry.ok = false;
      entry.error = message;
      note(`${said} · ${message}`, 'bad');
      payload = { id: cmd.id, ok: false, error: message };
    }
    window.dispatchEvent(new CustomEvent('crisalida-agent', { detail: { tool, ...entry } }));
    for (let i = 0; i < 3; i += 1) {
      try { await post('tab/result', payload); return; } catch { await sleep(500); }
    }
  }

  (async () => {
    while (alive) {
      try {
        const res = await post('tab/poll', {
          tabId: tabId(tool), tool, visible: document.visibilityState === 'visible', focusAt,
          script: (() => { try { return String(opts.describe?.() || ''); } catch { return ''; } })(),
        });
        if (res.status === 404 || res.status === 405) { alive = false; return; } // no hub behind this page
        if (!res.ok) throw new Error(String(res.status));
        startMarty();
        const body = await res.json();
        if (body.cmd) void handle(body.cmd); // not awaited: a long command must not block the next one (stop, undo)
      } catch {
        if (!alive) return;
        await sleep(document.visibilityState === 'visible' ? 3000 : 20000);
      }
    }
  })();

  return { stop: () => { alive = false; }, log };
}
