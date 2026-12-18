#!/usr/bin/env node
/* crisalida — one command line for the four tools of Crisálida Studio.

     crisalida status                 what is running
     crisalida open [script|score|refine|grade]
     crisalida connect [claude-app|claude-code|opencode]   let your AI app use the studio (the connector, mcp.mjs)
     crisalida script <command…>      Calliope    (crisalida script help)
     crisalida score  <command…>      Euterpe     (crisalida score help)
     crisalida refine <command…>      Morpho      (crisalida refine help)
     crisalida grade  <command…>      Iris        (crisalida grade help)

   Every tool command runs INSIDE the tool's open browser tab, through the page's own actions, so the user watches each
   change and can undo it there. The pages link themselves (shared/agent-link.js; Calliope: src/lib/cliLink.ts).

   It talks to the studio's hub on this PC (127.0.0.1:7868), which is up whenever WanGP runs with the plugin on.
   No pairing, no address, no key. Needs Node 18 or newer and nothing else. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.CRISALIDA_PORT) || 7868;
const BASE = `http://127.0.0.1:${PORT}/`;
const HOME = process.env.CRISALIDA_HOME || path.join(os.homedir(), '.crisalida');

const brand = (() => {
  // the source folder, then inside the plugin (cli/ sits next to web/shared/), then its own copy
  for (const file of [path.join(HERE, '..', 'shared', 'brand.json'), path.join(HERE, '..', 'web', 'shared', 'brand.json'), path.join(HERE, 'brand.json')]) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* next */ }
  }
  return { suite: { name: 'Crisálida Studio' }, tools: { script: { name: 'Calliope' }, score: { name: 'Euterpe' }, refine: { name: 'Morpho' } } };
})();
const nameOf = (tool) => brand.tools?.[tool]?.name || tool;

class Fail extends Error {}
const NOT_RUNNING = `The studio is not answering on port ${PORT}. Start WanGP with the ${brand.suite.name} plugin switched on, then try again.`;

/** One call to the hub. Returns the Response; throws a plain sentence when the hub is not there. */
export async function hub(route, init = {}) {
  try {
    return await fetch(new URL(route, BASE), init);
  } catch {
    throw new Fail(NOT_RUNNING);
  }
}

/** JSON in, JSON out, with the server's own sentence as the error. */
export async function call(method, route, body, { query } = {}) {
  const url = new URL(route, BASE);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== false) url.searchParams.set(k, String(v));
  const r = await hub(url, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* plain text */ }
  if (!r.ok) throw new Fail(String((data && (data.detail || data.error || data.message)) || text || `The studio answered ${r.status}.`).slice(0, 600));
  return data;
}

/* ── arguments: the same rules as the old `holy` command ─────────────────────────────────────────────────────────────────── */
const BOOL_FLAGS = new Set(['yes', 'json', 'new', 'all', 'save', 'discard', 'open', 'local', 'force', 'quiet', 'full', 'loose', 'off', 'on',
  'random', 'here', 'no-wait', 'wait', 'dry', 'unlinked', 'keep-text', 'same-lines', 'draft', 'each', 'whole', 'hdr',
  'fit', 'main', 'clear', 'base']);

export function parseArgs(argv) {
  const args = [];
  const flags = {};
  const put = (k, v) => { flags[k] = k in flags ? [].concat(flags[k], v) : v; };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      if (eq > 0) { put(a.slice(2, eq), a.slice(eq + 1)); continue; }
      const key = a.slice(2);
      if (BOOL_FLAGS.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) { put(key, true); continue; }
      put(key, argv[i + 1]);
      i += 1;
      continue;
    }
    args.push(a);
  }
  return { args, flags };
}

const readStdin = () => new Promise((resolve) => {
  let s = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { s += c; });
  process.stdin.on('end', () => resolve(s));
});

function show(result, asJson) {
  if (asJson) {
    const data = result && typeof result === 'object' && 'data' in result ? result.data : result;
    process.stdout.write(`${JSON.stringify(data ?? null, null, 2)}\n`);
  } else if (typeof result === 'string') process.stdout.write(`${result}\n`);
  else if (result && typeof result.text === 'string') process.stdout.write(`${result.text}\n`);
  else process.stdout.write(`${JSON.stringify(result ?? null, null, 2)}\n`);
}

function openInBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
}

/** The address the browser really uses (WanGP's own, remembered by the hub), else the hub's own port. */
function pageAddress() {
  try {
    const seen = JSON.parse(fs.readFileSync(path.join(HOME, 'address.json'), 'utf8')).address;
    if (typeof seen === 'string' && /^https?:\/\//.test(seen)) return seen;
  } catch { /* never opened in a browser yet */ }
  return BASE;
}

/* ── studio ──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */
const HELP = `crisalida — ${brand.suite.name}, the command line of Crisálida Studio

  crisalida status                       what is running
  crisalida open [script|score|refine|grade]   open the studio, or one tool, in the browser
  crisalida connect [claude-app|claude-code|opencode]   let your AI app use the studio (with no word: what is connected)
  crisalida script <command…>            ${nameOf('script').padEnd(10)}(crisalida script help)
  crisalida score <command…>             ${nameOf('score').padEnd(10)}(crisalida score help)
  crisalida refine <command…>            ${nameOf('refine').padEnd(10)}(crisalida refine help)
  crisalida grade <command…>             ${nameOf('grade').padEnd(10)}(crisalida grade help)

A tool's commands run inside its open browser tab, so you see every change and can undo it there.
Open the tool first (crisalida open <tool>). Every command takes  --json  for machine output.
With two tabs of one tool open, the one you looked at last answers; --tab <id> picks one (ids: crisalida status --json).
Marty's panel in the page shows each command with who sent it: Claude Code, OpenCode, Gemini CLI and Antigravity are
recognised by themselves; set CRISALIDA_AGENT=<name> (or --from <name>) for any other.
WanGP must be running with the plugin on.
`;

async function status(flags) {
  const state = await call('GET', 'api/hub/state');
  let tabs = [];
  try { tabs = (await call('GET', 'api/hub/cli/cli/status')).tabs || []; } catch { /* helper off */ }
  if (flags.json) return show({ ...state, tabs }, true);
  const row = (label, text) => `  ${label.padEnd(10)}${text}`;
  const lines = [`${brand.suite.name} ${state.version} · ${state.wangp ? 'WanGP is attached' : 'preview, no WanGP'}`];
  for (const tool of ['script', 'score', 'refine', 'grade']) {
    const t = state.tools?.[tool];
    if (t) lines.push(row(nameOf(tool), t.ok ? 'ready' : `off: ${t.detail}`));
  }
  lines.push(row('Helper', state.sidecar.detail));
  lines.push(row('Projects', state.projects));
  const open = ['script', 'score', 'refine', 'grade'].map((tool) => {
    const mine = tabs.filter((t) => (t.tool || 'script') === tool);
    if (!mine.length) return null;
    const what = mine.map((t) => t.script).filter(Boolean).join(', ');
    return `${nameOf(tool)}${mine.length > 1 ? ` x${mine.length}` : ''}${what ? ` (${what})` : ''}`;
  }).filter(Boolean);
  lines.push(row('Open tabs', open.length ? open.join(' · ') : 'none (crisalida open <tool>)'));
  return process.stdout.write(`${lines.join('\n')}\n`);
}

async function open(args) {
  const tool = args[0];
  if (tool && !brand.tools?.[tool]) throw new Fail(`There is no tool called "${tool}". Use script, score, refine or grade.`);
  await call('GET', 'api/hub/state');  // so the answer is "not running" rather than a dead browser tab
  const url = new URL(tool ? brand.tools[tool].path : 'index.html', pageAddress()).href;
  openInBrowser(url);
  process.stdout.write(`${url}\n`);
}

/** Which AI runs this command, from what its own terminal sets (CRISALIDA_AGENT wins). '' = a person, or unknown. */
function whoIsAsking() {
  const e = process.env;
  if (e.CRISALIDA_AGENT) return String(e.CRISALIDA_AGENT).slice(0, 60);
  if (e.CLAUDECODE === '1') return 'Claude Code';
  if (e.OPENCODE === '1') return 'OpenCode';
  if (e.GEMINI_CLI === '1') return 'Gemini CLI';
  const agent = String(e.AI_AGENT || '').toLowerCase();
  if (agent.includes('antigravity')) return 'Antigravity';
  if (agent.includes('opencode')) return 'OpenCode';
  if (agent.includes('claude')) return 'Claude Code';
  if (agent.includes('gemini')) return 'Gemini';
  if (agent.includes('codex')) return 'Codex';
  return '';
}

/* ── every tool: commands run inside its open tab ──────────────────────────────────────────────────────────────────────────── */
async function inTab(tool, argv) {
  const { args, flags } = parseArgs(argv);
  if (typeof flags['text-file'] === 'string') {
    flags.text = fs.readFileSync(path.resolve(flags['text-file']), 'utf8');
    delete flags['text-file'];
  }
  if (flags.text === '-') flags.text = await readStdin();
  const files = flags.file === undefined ? [] : [].concat(flags.file).filter((f) => typeof f === 'string').map((f) => path.resolve(f));
  delete flags.file;
  const name = args[0] || 'help';
  if (flags.from === undefined) { const who = whoIsAsking(); if (who) flags.from = who; }   // Marty's panel shows who sent it

  const r = await hub('api/hub/cli/cli/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, name, args: args.slice(1), flags, files, waitMs: name === 'status' ? 1500 : 20_000 }),
  });
  if (r.status === 503) throw new Fail('The helper process is not running, so the tab cannot be reached. `crisalida status` says why.');
  if (!r.ok) throw new Fail(`The studio answered ${r.status}.`);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let last = null;
  for (;;) {
    let chunk;
    try { chunk = await reader.read(); } catch { throw new Fail(`The connection to the studio dropped. The command may still be running in the ${nameOf(tool)} tab: look there, or ask \`crisalida ${tool} status\`.`); }
    const { done, value } = chunk;
    if (value) buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.progress !== undefined && !flags.quiet) process.stderr.write(`${msg.progress}\n`);
      if (msg.done) last = msg;
    }
    if (done) break;
  }
  if (!last && buf.trim()) last = JSON.parse(buf);
  if (!last) throw new Fail('The connection closed without an answer.');
  if (!last.ok) {
    throw new Fail(/No .* tab is linked/i.test(last.error || '')
      ? `${nameOf(tool)} is not open in a browser. Run \`crisalida open ${tool}\`, wait for the page, then try again.`
      : last.error || 'The command failed.');
  }
  show(last.result, !!flags.json);
}

/* ── connect an AI app: the connector (mcp.mjs, next to this file) is an MCP server the app starts by itself ─────────────── */
const CONNECTOR = path.join(HERE, 'mcp.mjs');
const DOWNLOAD = 'https://studio.crisalida.pictures/shared/connect/crisalida-studio.mcpb';

function findProgram(name) {
  const endings = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(os.homedir(), '.local', 'bin'), path.join(process.env.APPDATA || '', 'npm')];
  for (const dir of dirs.filter(Boolean)) {
    for (const end of endings) {
      const file = path.join(dir, name + end);
      try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
    }
  }
  return '';
}

/** A program with its words, also a .cmd on Windows (those need the shell, so every word is quoted by hand). */
function runProgram(file, words) {
  if (!/\.cmd$/i.test(file)) return spawnSync(file, words, { encoding: 'utf8', windowsHide: true });
  const quoted = [file, ...words].map((w) => `"${String(w).replace(/"/g, '""')}"`).join(' ');
  return spawnSync(quoted, { encoding: 'utf8', windowsHide: true, shell: true });
}

/** Open the folder that holds a file, with the file chosen in it. */
function showInFolder(file) {
  if (process.platform === 'win32') spawn('explorer.exe', [`/select,"${file}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  else if (process.platform === 'darwin') spawn('open', ['-R', file], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [path.dirname(file)], { detached: true, stdio: 'ignore' }).unref();
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const opencodeConfig = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode', 'opencode.json');
const inClaudeCode = () => !!readJson(path.join(os.homedir(), '.claude.json'))?.mcpServers?.crisalida;
const inOpencode = () => { const mcp = readJson(opencodeConfig())?.mcp; return !!(mcp?.crisalida || mcp?.servers?.crisalida); };

async function connect(args) {
  const what = (args[0] || '').toLowerCase();
  const node = process.execPath;
  const file = [path.join(HERE, '..', 'web', 'shared', 'connect', 'crisalida-studio.mcpb'), path.join(HERE, '..', 'shared', 'connect', 'crisalida-studio.mcpb')]
    .find((f) => fs.existsSync(f));

  if (what === 'claude-app' || what === 'claude') {
    if (!file) throw new Fail(`The connector file is not in this copy of the plugin. Download it from ${DOWNLOAD}, then install it in the Claude app.`);
    showInFolder(file);   // the Claude app for Windows does not open .mcpb files by a double-click, so the person picks it from inside the app
    return process.stdout.write(`The connector file is ${file} (its folder is open now).\n`
      + 'In the Claude app open Settings, then Extensions (in the newer layout: Settings, Desktop app, then Manage next to Extensions), '
      + 'then Advanced settings and Install Extension…, and pick this file. Then ask Claude, in any chat, what is open in the studio.\n');
  }
  if (what === 'claude-code') {
    const claude = findProgram('claude');
    if (!claude) {
      return process.stdout.write('Claude Code is not found as a command on this computer. Where it is, run:\n'
        + `  claude mcp add --scope user crisalida -- "${node}" "${CONNECTOR}"\n`);
    }
    runProgram(claude, ['mcp', 'remove', '--scope', 'user', 'crisalida']);   // one from an older place goes first
    const done = runProgram(claude, ['mcp', 'add', '--scope', 'user', 'crisalida', '--', node, CONNECTOR]);
    if (done.status !== 0) throw new Fail(`Claude Code did not take it: ${String(done.stderr || done.stdout || done.error || '').trim().slice(-300)}`);
    return process.stdout.write('Claude Code is connected to the studio. Start a new Claude Code session: its tools are called crisalida.\n');
  }
  if (what === 'opencode') {
    const config = opencodeConfig();
    const there = fs.existsSync(config);
    const data = there ? readJson(config) : {};
    const entry = { type: 'local', command: [node, CONNECTOR] };
    if (!data || typeof data !== 'object') {
      throw new Fail(`${config} is not plain JSON (it may have comments), so it was left alone. Add this inside its "mcp" part by hand: `
        + `"crisalida": ${JSON.stringify({ ...entry, enabled: true })}`);
    }
    if (data.mcp?.servers && typeof data.mcp.servers === 'object') data.mcp.servers.crisalida = entry;   // OpenCode's newer way of writing it
    else data.mcp = { ...(data.mcp || {}), crisalida: { ...entry, enabled: true } };
    if (there) fs.copyFileSync(config, `${config}.before-crisalida`);
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, `${JSON.stringify(data, null, 2)}\n`);
    return process.stdout.write(`OpenCode is connected to the studio (${config}${there ? '; the file as it was is kept next to it, ending in .before-crisalida' : ''}). `
      + 'Start OpenCode again: its tools start with crisalida_.\n');
  }
  if (what) throw new Fail(`Unknown: "${what}". Use claude-app, claude-code or opencode.`);

  const mark = (yes) => (yes ? 'connected' : 'not yet');
  process.stdout.write(`Connect your AI app to ${brand.suite.name}. It then works in your open tools, and you watch every change and can undo it.

  Claude app     crisalida connect claude-app     shows the connector file and how to install it in the app
  Claude Code    crisalida connect claude-code    ${mark(inClaudeCode())}
  OpenCode       crisalida connect opencode       ${mark(inOpencode())}

Any other app that takes an MCP server on this computer (Cursor, VS Code, Gemini CLI, …):
  command  "${node}"
  argument "${CONNECTOR}"

The connector file for the Claude app, to download: ${DOWNLOAD}
WanGP must be running with the plugin on while your AI works.
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const first = argv[0] || 'help';
  const rest = argv.slice(1);
  if (first === 'help' || first === '--help' || first === '-h') return process.stdout.write(HELP);
  if (first === 'status') return status(parseArgs(rest).flags);
  if (first === 'open') return open(parseArgs(rest).args);
  if (first === 'connect') return connect(parseArgs(rest).args);
  if (['script', 'score', 'refine', 'grade'].includes(first)) return inTab(first, rest);
  throw new Fail(`Unknown: "${first}". Try: crisalida help`);
}

main().catch((e) => {
  process.stderr.write(`✗ ${e instanceof Fail ? e.message : (e?.stack || e)}\n`);
  process.exit(1);
});
