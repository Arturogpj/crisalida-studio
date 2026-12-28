#!/usr/bin/env node
/* The Crisálida Studio connector: an MCP server, so an AI app (the Claude app, Claude Code, OpenCode, Cursor and others) can work
   in the studio the way the command line does, live in the person's open browser tab.

     node mcp.mjs        speaks MCP on stdin and stdout. The AI app starts it; there is nothing to type.
     crisalida connect   adds it to Claude Code or OpenCode, or opens the one-click file for the Claude app.

   Each tool call runs ONE `crisalida` command (crisalida.mjs, next to this file) and answers with what it printed. Nothing here
   knows the commands themselves: `help` in each tool lists them live, so a new command needs no change here.
   Anything that uses the graphics card is refused until the call carries gpu_ok: true, which the AI may only send after the
   person said yes to that job. A computer's owner can turn that question off with a file in their home folder named
   .crisalida-gpu-no-ask: then a job runs when the card is free. No packages: Node 18 or newer and nothing else. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'crisalida.mjs');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const VERSION = readJson(path.join(HERE, 'package.json'))?.version || '0.0.0';
const WAIT_S = Math.max(5, Number(process.env.CRISALIDA_MCP_WAIT) || 50);   // a call answers after this long even if the page is still working
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const brand = [path.join(HERE, 'brand.json'), path.join(HERE, '..', 'shared', 'brand.json'), path.join(HERE, '..', 'web', 'shared', 'brand.json')]
  .map(readJson).find(Boolean) || { suite: { name: 'Helicon' }, tools: {} };
const nameOf = (tool) => brand.tools?.[tool]?.name || tool;

/* ── graphics card jobs: ask the person, unless this computer's owner turned the question off ─────────────────────────────── */
const NO_ASK = fs.existsSync(path.join(os.homedir(), '.crisalida-gpu-no-ask'));
const ACTIVITY = `http://127.0.0.1:${Number(process.env.CRISALIDA_PORT) || 7868}/api/hub/activity`;

/** What the graphics card is doing: '' when it is free, plain words when it is busy, null when that cannot be told. */
async function cardBusy() {
  try {
    const r = await fetch(ACTIVITY, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const { busy, items } = await r.json();
    if (typeof busy !== 'boolean') return null;
    if (busy) return (items || []).map((i) => `${i.what}: ${i.text}`).join('; ') || 'WanGP is working';
  } catch {
    return null;
  }
  // WanGP is idle; another program may still be using the card. A short spike (a window opening) is not a job, so the card
  // counts as busy only when it stays busy for three looks in a row (no nvidia-smi: nothing more to look at)
  const look = () => new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 4000, windowsHide: true },
      (error, out) => resolve(error ? 0 : Math.max(0, ...String(out).trim().split(/\r?\n/).map(Number))));
  });
  let load = 100;
  for (let i = 0; i < 3 && load >= 60; i += 1) {
    if (i) await new Promise((resolve) => setTimeout(resolve, 1000));
    load = Math.min(load, await look());
  }
  return load >= 60 ? `another program is using it, ${load} % busy` : '';
}

/* ── the tools: one per studio tool, each taking one command line ─────────────────────────────────────────────────────────── */
const has = (argv, flag) => argv.some((a) => a === `--${flag}` || a.startsWith(`--${flag}=`));
const TOOLS = {
  script: {
    what: 'the screenplay, its video prompts, the canvas of each prompt, and the takes rendered on WanGP',
    look: '`status`, `scenes`, `lines 1-40`, `find <words>`, `prompts`, `prompt show P01`, `takes`',
    change: '`line add 12 action "She opens the door."`, `prompt new --lines 12-18 --name "The door"`, `craft P01`',
    gpu: (a) => (a[0] === 'generate' && has(a, 'yes') ? 'rendering a take on WanGP' : ''),
  },
  score: {
    what: 'music to picture: moments, tracks, the sketch YuE2 writes and the recording',
    look: '`status`, `moments`, `tracks`, `clips`, `takes`, `settings`',
    change: '`moment-set 2 --feel calm`, `music-style "warm strings, slow"`, `track-set 1 --volume 0.6`',
    gpu: (a) => (['make', 'record', 'moment-redo', 'foley', 'split'].includes(a[0]) && !has(a, 'dry') ? `a WanGP job (${a[0]})` : ''),
  },
  refine: {
    what: 'adding real detail to a finished shot, square by square, or upscaling it',
    look: '`status`, `videos`, `shots`, `notes`, `settings`, `results`',
    change: '`mode upscale`, `size 2k`, `setting tiles quality`',
    gpu: (a) => (a[0] === 'render' ? 'a render on WanGP' : ''),
  },
  grade: {
    what: 'colour and the look of a film, shot by shot, with layers',
    look: '`status`, `shots`, `looks`, `get`, `keys <filter>`, `presets <filter>`, `layers`',
    change: '`preset <id>`, `set film.grain 1.5`, `layer-add sky`',
    gpu: (a) => (['ai-repaint', 'ai-redo', 'ai-depth'].includes(a[0]) ? `an AI job on WanGP (${a[0]})` : ''),
  },
};
const EXTRAS = [];   // tools listed only when they are there on this computer (see the end of this file)

const commandInput = (tool) => ({
  type: 'object',
  properties: {
    command: { type: 'string', description: `One command: the words that would follow \`crisalida ${tool}\` on the command line, e.g. "status" or "help". Put quotes around text that has spaces.` },
    text: { type: 'string', description: 'Long text for a command that takes --text (it is sent as --text). Leave it out otherwise.' },
    gpu_ok: { type: 'boolean', description: `Only for a job on the graphics card (a render, a recording, an AI picture job). ${NO_ASK
      ? 'Not needed on this computer: its owner lets these jobs run without asking. Only when the connector says it cannot check the card, ask, then send true.'
      : 'Send true only after the person said yes to this exact job in this conversation.'}` },
  },
  required: ['command'],
  additionalProperties: false,
});

function toolList(extra = []) {
  const list = [
    {
      name: 'status', title: 'What is running',
      description: `What is running in ${brand.suite.name}: WanGP, each tool, and which tools are open in the browser (with the script or project open in each). Start here.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'What is running', readOnlyHint: true, openWorldHint: false },
    },
    {
      name: 'open', title: 'Open a tool',
      description: 'Open the studio, or one tool, in the person\'s own browser. Use it only when a tool you need is not open yet, then ask them to wait for the page.',
      inputSchema: { type: 'object', properties: { tool: { type: 'string', enum: Object.keys(TOOLS), description: 'Leave it out for the start page.' } }, additionalProperties: false },
      annotations: { title: 'Open a tool', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
  ];
  list.push(...PAIR_TOOLS);
  for (const [id, t] of Object.entries(TOOLS)) {
    list.push({
      name: id, title: nameOf(id),
      description: `${nameOf(id)}: ${t.what}. Runs inside the person's open ${nameOf(id)} tab, through the page's own buttons, so they see each change and can undo it. `
        + `Look first: ${t.look}. Change: ${t.change}. Send \`help\` for every command with what it does.`,
      inputSchema: commandInput(id),
      annotations: { title: nameOf(id), readOnlyHint: false, openWorldHint: false },
    });
  }
  return list.concat(extra);
}

/* ── Marty's model: this chat takes Marty's turns, paired once with the code in Marty's AI menu (hub/ai.py) ──────────────────── */
const HUB = `http://127.0.0.1:${Number(process.env.CRISALIDA_PORT) || 7868}/api/hub/pair/`;
const LISTEN_S = Math.max(5, Math.min(Number(process.env.CRISALIDA_PAIR_WAIT) || 40, 45));
const pairing = { token: '' };
const PAIR_TOOLS = [
  {
    name: 'pair', title: 'Be Marty\'s model',
    description: `Pair this chat with ${brand.suite.name} so you answer for Marty, the helper inside every tool: the person then talks to you in Marty's panel and sees your work in the page. `
      + 'Use it only when the person gives you the 4-digit code from Marty\'s AI menu (for example "pair with Helicon 4821"). Then call `marty_listen` and keep going as it says.',
    inputSchema: { type: 'object', properties: { code: { type: 'string', description: 'The 4-digit code shown in Marty\'s AI menu.' } }, required: ['code'], additionalProperties: false },
    annotations: { title: 'Be Marty\'s model', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'marty_listen', title: 'Wait for Marty\'s next turn',
    description: `After \`pair\`: waits up to ${LISTEN_S} s for the person's next message in Marty's panel and gives you Marty's instructions and the conversation. `
      + 'Answer it with `marty_answer`, then call `marty_listen` again. When nothing came, call it again.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'Wait for Marty\'s next turn', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'marty_answer', title: 'Answer as Marty',
    description: 'Gives your answer to one of Marty\'s turns. The text goes to Marty exactly as you write it, so write only what the turn\'s instructions ask for.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The turn id from marty_listen.' }, text: { type: 'string', description: 'Your whole answer.' } }, required: ['id', 'text'], additionalProperties: false },
    annotations: { title: 'Answer as Marty', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

async function hub(what, body) {
  let r;
  try {
    r = await fetch(HUB + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout((LISTEN_S + 15) * 1000) });
  } catch {
    throw new Error(`${brand.suite.name} is not answering on this computer. WanGP has to be running with the ${brand.suite.name} plugin on.`);
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401) pairing.token = '';
    throw new Error(data.detail || `${brand.suite.name} said no (${r.status}).`);
  }
  return data;
}

async function callPair(name, args) {
  try {
    if (name === 'pair') {
      const code = String(args?.code || '').replace(/\D/g, '');
      if (code.length !== 4) return reply('The code has 4 digits. Ask the person for the code shown in Marty\'s AI menu (they pick "Your AI" there).', true);
      const data = await hub('claim', { code, name: client || 'Your AI' });
      pairing.token = data.token;
      return reply(`Paired: you are now Marty's model in ${brand.suite.name}, for every tool. Tell the person in one short line that they can talk to you in Marty's panel now, `
        + 'then call `marty_listen` and keep listening: answer each turn with `marty_answer` and listen again, without writing anything here in between. '
        + 'Stop only when the person writes to you here in this chat.');
    }
    if (!pairing.token) return reply('This chat is not paired. Ask the person for the 4-digit code in Marty\'s AI menu, then call `pair`.', true);
    if (name === 'marty_listen') {
      const { turn } = await hub('next', { token: pairing.token, wait: LISTEN_S });
      if (!turn) return reply('Nothing yet. Call `marty_listen` again.');
      const talk = turn.conversation.map((m) => `[${m.from}]\n${m.says}`).join('\n\n');
      return reply(`TURN ${turn.id}\n\nYou are the model behind Marty for this turn. Marty's own code reads your answer, so follow the INSTRUCTIONS exactly `
        + '(their format, their length, their language) and write nothing else: no greeting to this chat, no notes about tools. Do not call the studio tools for this turn; '
        + `Marty's code does the work your answer asks for, and the person sees it in the page.\n\n=== INSTRUCTIONS ===\n${turn.instructions}\n\n=== CONVERSATION ===\n${talk}\n\n`
        + `Now call \`marty_answer\` with id "${turn.id}" and your answer, then \`marty_listen\` again.`);
    }
    if (name === 'marty_answer') {
      await hub('answer', { token: pairing.token, id: String(args?.id || ''), text: String(args?.text ?? '') });
      return reply('Sent to Marty. Call `marty_listen` again.');
    }
  } catch (error) {
    return reply(String(error?.message || error), true);
  }
  return null;
}

const INSTRUCTIONS = `${brand.suite.name} is the person's film studio on their own computer: ${nameOf('script')} (screenplay, video prompts and takes), \
${nameOf('score')} (music to picture), ${nameOf('refine')} (detail and upscale) and ${nameOf('grade')} (colour and film looks). Every command runs \
inside that tool's open browser tab, through the page's own buttons: the person watches each change happen and can undo it there. \
You work beside them, not instead of them: small clear steps, and say what you did.

1. Start with \`status\`: is WanGP up, which tools are open. If a tool you need is not open, call \`open\` and ask them to wait for the page.
2. Look before you change. Each tool has read commands (\`status\`, lists, \`show\`, \`get\`). Use the ids and 1-based numbers they print; never guess them. \
Add --json to a read command when you need exact values.
3. Change one thing at a time, then look again to confirm it landed.
4. Tell the person what you changed, one line each, and that Undo (or the tool's \`undo\`) takes it back.

Rules:
- ${NO_ASK ? 'Jobs on the graphics card need no yes on this computer (its owner chose that)' : "Jobs on the graphics card need the person's yes, every time"}: renders (${nameOf('script')} \`generate --yes\`, ${nameOf('refine')} \`render\`), \
recordings and other WanGP jobs in ${nameOf('score')} (\`make\`, \`record\`, \`moment-redo\`, \`foley\`, \`split\`), and AI picture jobs in ${nameOf('grade')} \
(\`ai-repaint\`, \`ai-redo\`, \`ai-depth\`). ${NO_ASK
  ? 'Just run them: the connector first checks that the card is free. When it is busy, wait or tell the person.'
  : `Show the plan first (\`--dry\` where it exists; ${nameOf('script')}'s \`generate\` without --yes only shows it). After their yes, call again with gpu_ok: true.`} \
They cannot be undone; \`stop\` ends them.
- The first use of some functions downloads an AI model of 1 to several GB (${nameOf('score')} \`split\`, ${nameOf('grade')}'s distances, a WanGP model \
that is not on the computer yet). Say so before.
- The open project is the person's real work. Never save over a file, open another project or start a new one unless they asked. \
Say so before anything that cannot be undone: \`save --force\`, ${nameOf('score')} \`settings-set\`, ${nameOf('refine')} \`open-project\` and \`save\`, \
${nameOf('grade')} \`mylook-forget\`, \`save-video\`, \`save-picture\`. ${nameOf('refine')}'s page has no Undo button: only its \`undo\` command takes back your changes there.
- A command that fails answers with one plain sentence. Read it and fix the call; do not retry blindly.
- Long text goes in \`text\` (sent as --text). A file on this computer goes as --file "<full path>".
- A call answers after about ${WAIT_S} seconds even if the page is still working; nothing is stopped. Look again with \`status\` (or \`jobs\`) a little later.
- The person may be talking to Marty, the helper inside each tool, at the same time: your commands and his take turns.
- When the person gives you a 4-digit code to pair with ${brand.suite.name}, call \`pair\`: you become Marty's model and they talk to you in Marty's panel.
- WanGP must be running on this computer with the ${brand.suite.name} plugin on. If \`status\` says the studio is not answering, ask the person to start it.`;

/* ── a command line as words, the way a shell would split it ──────────────────────────────────────────────────────────────── */
function words(line) {
  const out = [];
  let cur = '';
  let quote = '';
  let started = false;
  const s = String(line ?? '').replace(/[“”„]/g, '"');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (quote === '"' && c === '\\' && s[i + 1] === '"') { cur += '"'; i += 1; continue; }
      if (c === quote) { quote = ''; continue; }
      cur += c;
      continue;
    }
    if (/\s/.test(c)) { if (started) { out.push(cur); cur = ''; started = false; } continue; }
    // a double quote opens anywhere (--name="A B"); a single quote only at the start of a word, so "She's" stays one word
    if (c === '"' || (c === "'" && !started)) { quote = c; started = true; continue; }
    cur += c;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

/* ── one `crisalida` command ───────────────────────────────────────────────────────────────────────────────────────────────── */
let client = '';             // the AI app's name, so Marty's panel can say who sent each command
const running = new Map();   // request id -> child, so a cancel can end the wait

function clientName(info) {
  const n = String(info?.name || '').toLowerCase();
  if (n === 'claude-ai' || n === 'claude-desktop' || n === 'claude') return 'Claude';
  if (n.includes('claude-code') || n === 'claude code') return 'Claude Code';
  if (n.includes('opencode')) return 'OpenCode';
  if (n.includes('cursor')) return 'Cursor';
  if (n.includes('gemini')) return 'Gemini CLI';
  if (n.includes('codex')) return 'Codex';
  if (n.includes('windsurf')) return 'Windsurf';
  if (n.includes('visual studio code') || n === 'vscode') return 'VS Code';
  return String(info?.title || info?.name || '').slice(0, 40);
}

function run(argv, { input, id, onProgress } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    if (!env.CRISALIDA_AGENT && client) env.CRISALIDA_AGENT = client;
    const child = spawn(process.execPath, [CLI, ...argv], {
      cwd: os.homedir(), env, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      running.delete(id);
      resolve({ out, err, ...result });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (out.length < 400_000) out += chunk; });
    child.stderr.on('data', (chunk) => {
      err += chunk;
      for (const line of chunk.split(/\r?\n/)) if (line.trim() && !line.startsWith('✗')) onProgress?.(line.trim());
    });
    child.on('error', (e) => finish({ code: 1, err: e.message }));
    child.on('close', (code) => finish({ code }));
    if (input !== undefined) child.stdin.end(input);
    // past the wait the call answers, and the command goes on by itself: the job lives in the page, not in this process
    const timer = setTimeout(() => finish({ code: null, still: true }), WAIT_S * 1000);
    if (id !== undefined) running.set(id, child);
  });
}

const failure = (err) => {
  const said = err.split(/\r?\n/).filter((l) => l.startsWith('✗')).map((l) => l.replace(/^✗\s*/, '')).join('\n').trim();
  return said || err.trim().split(/\r?\n/).slice(-12).join('\n') || 'The command failed and said nothing.';
};
const reply = (text, isError = false) => ({ content: [{ type: 'text', text: String(text).slice(0, 100_000) }], ...(isError ? { isError: true } : {}) });

/** The saved list of a tool's commands, for `help` while its tab is closed. */
function savedHelp(tool) {
  const places = [path.join(HERE, 'references'), path.join(HERE, '..', 'skill', 'crisalida-studio', 'references'),
    path.join(HERE, '..', '.claude', 'skills', 'crisalida-studio', 'references')];
  for (const dir of places) {
    try { return fs.readFileSync(path.join(dir, `${tool}.txt`), 'utf8'); } catch { /* next */ }
  }
  return '';
}

const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

async function callTool(name, args, id, progress) {
  if (name === 'status') {
    const r = await run(['status'], { id });
    return r.code === 0 ? reply(r.out.trim()) : reply(failure(r.err), true);
  }
  if (name === 'open') {
    const tool = args?.tool;
    if (tool && !TOOLS[tool]) return reply(`There is no tool called "${tool}". Use ${Object.keys(TOOLS).join(', ')}.`, true);
    const r = await run(tool ? ['open', tool] : ['open'], { id });
    return r.code === 0 ? reply(`Opened in the person's browser: ${r.out.trim()}\nAsk them to wait for the page, then look with status.`) : reply(failure(r.err), true);
  }
  if (PAIR_TOOLS.some((p) => p.name === name)) return callPair(name, args);
  const extra = EXTRAS.find((e) => e.id === name);
  const tool = TOOLS[name] || extra;
  if (!tool) return reply(`There is no tool called "${name}".`, true);

  let argv = words(args?.command);
  if (argv[0] === 'crisalida') argv = argv.slice(1);
  if (argv[0] === name) argv = argv.slice(1);
  if (!argv.length) argv = ['help'];
  let input;
  if (typeof args?.text === 'string' && args.text.length) {
    if (!has(argv, 'text') && !has(argv, 'text-file')) argv.push('--text', '-');
    input = args.text;
  }
  const gpu = tool.gpu?.(argv) || '';
  if (gpu) {
    const busy = NO_ASK ? await cardBusy() : null;
    if (busy) return reply(`Not run: the graphics card is busy (${busy}). Wait and try again, or tell the person.`, true);
    if (busy === null && args?.gpu_ok !== true) {
      return reply(`Not run: this starts ${gpu}, which uses the person's graphics card and cannot be undone. Tell them what it will do `
        + `(use --dry first where it exists) and ask. When they say yes to this exact job, call again with gpu_ok: true.`, true);
    }
  }
  const r = await run([name, ...argv], { input, id, onProgress: progress });
  if (r.still) {
    return reply(`${r.out.trim() ? `${r.out.trim()}\n\n` : ''}Still working after ${WAIT_S} s. Nothing was stopped: it goes on in the page. `
      + `Look again with \`status\`${name === 'script' ? ' (or `wait --timeout 40`)' : ' (or `jobs`)'} in a little while.`);
  }
  if (r.code !== 0) {
    const why = failure(r.err);
    if (argv[0] === 'help' && /not open in a browser/i.test(why)) {
      const saved = savedHelp(name);
      if (saved) return reply(`${nameOf(name)} is not open in a browser, so this is the saved list of its commands (the live one may have more). Call \`open\` with tool "${name}" to open it.\n\n${saved}`);
    }
    return reply(why, true);
  }
  const content = [{ type: 'text', text: r.out.trim().slice(0, 100_000) || 'Done.' }];
  // a command that wrote a picture (--out file.png) shows it, so the AI can see its own work
  const at = argv.indexOf('--out');
  const file = at >= 0 ? argv[at + 1] : argv.find((a) => a.startsWith('--out='))?.slice(6);
  if (file && IMAGE[path.extname(file).toLowerCase()]) {
    try {
      const full = path.resolve(os.homedir(), file);
      if (fs.statSync(full).size < 4_000_000) content.push({ type: 'image', data: fs.readFileSync(full).toString('base64'), mimeType: IMAGE[path.extname(file).toLowerCase()] });
    } catch { /* the words already say where it is */ }
  }
  return { content };
}

/* ── MCP over stdin and stdout: one JSON message per line ─────────────────────────────────────────────────────────────────── */
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const answer = (id, result) => send({ id, result });
const refuse = (id, code, message) => send({ id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  if (method === 'notifications/cancelled') { running.get(params?.requestId)?.kill(); return; }
  if (!isRequest) return;   // other notifications need nothing
  try {
    if (method === 'initialize') {
      client = clientName(params?.clientInfo);
      const asked = params?.protocolVersion;
      return answer(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'crisalida-studio', title: `Crisálida Studio (${brand.suite.name})`, version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    if (method === 'ping') return answer(id, {});
    if (method === 'tools/list') {
      const extra = [];
      for (const e of EXTRAS) if (await e.there().catch(() => false)) extra.push(e.tool);
      return answer(id, { tools: toolList(extra) });
    }
    if (method === 'tools/call') {
      const token = params?._meta?.progressToken;
      let step = 0;
      const progress = token === undefined ? undefined
        : (message) => send({ method: 'notifications/progress', params: { progressToken: token, progress: (step += 1), message: message.slice(0, 300) } });
      return answer(id, await callTool(params?.name, params?.arguments || {}, id, progress));
    }
    if (method === 'resources/list') return answer(id, { resources: [] });
    if (method === 'resources/templates/list') return answer(id, { resourceTemplates: [] });
    if (method === 'prompts/list') return answer(id, { prompts: [] });
    return refuse(id, -32601, `Unknown method: ${method}`);
  } catch (error) {
    return refuse(id, -32603, String(error?.message || error));
  }
}

function serve() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { refuse(null, -32700, 'That was not JSON.'); continue; }
      for (const one of Array.isArray(msg) ? msg : [msg]) handle(one);
    }
  });
  process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));   // the AI app closed: let the last answer go out first
}


serve();
