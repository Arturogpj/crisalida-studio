/* Crisálida Studio · the Node side-process.
   The apps' own server code, started together on this PC only:

     API_PORT             Marty + the WanGP relay   (holy-script2/dev-api.mjs, unchanged: it starts listening when imported)
     CRISALIDA_LLM_PORT   Euterpe's AI              (holy-music/api/llm.js, unchanged)
     CRISALIDA_CLI_PORT   the command-line relay    (createHelper from holy-script2/scripts/holy-cli.mjs, unchanged)

   build.mjs packs this file and everything it imports into ../server.mjs. The hub (Python) starts that file and is the only
   thing that talks to it. It stops by itself when the hub's process is gone. */
import http from 'node:http';
import 'calliope/dev-api.mjs';
import { createHelper } from 'calliope/scripts/holy-cli.mjs';
import llm from 'euterpe/api/llm.js';

const LOCAL = '127.0.0.1';
const log = (...a) => console.log(new Date().toISOString(), '[studio]', ...a);

/* Euterpe's AI: a Vercel-style handler (req.body, res.status().json()) on a plain Node server. */
const MAX_BODY = 48 * 1024 * 1024;
http.createServer((req, res) => {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); return res; };
  res.send = (body) => { res.end(body); return res; };
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
  req.on('end', async () => {
    try {
      req.body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      await llm(req, res);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: `The AI helper failed: ${String(e?.message || e).slice(0, 300)}` });
      else res.end();
    }
  });
}).listen(Number(process.env.CRISALIDA_LLM_PORT), LOCAL, () => log('score AI on', process.env.CRISALIDA_LLM_PORT));

/* The command-line relay. Pages reach it through the hub, which signs in for them. */
createHelper({ token: process.env.CRISALIDA_CLI_TOKEN, origins: [process.env.CRISALIDA_CLI_ORIGIN] })
  .listen(Number(process.env.CRISALIDA_CLI_PORT), LOCAL, () => log('command-line relay on', process.env.CRISALIDA_CLI_PORT));

/* Stop when the hub is gone, so nothing is left behind after WanGP closes. */
const parent = Number(process.env.CRISALIDA_PARENT_PID);
if (parent) {
  setInterval(() => {
    try { process.kill(parent, 0); } catch { log('the hub is gone, stopping'); process.exit(0); }
  }, 4000).unref?.();
}
process.on('uncaughtException', (e) => log('error', e?.stack || e));
process.on('unhandledRejection', (e) => log('error', e?.stack || e));
