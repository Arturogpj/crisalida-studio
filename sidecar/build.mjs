/* Packs the side-process into ONE file with no node_modules: sidecar/server.mjs.
   Run from anywhere:   node "plugin/crisalida-studio/sidecar/build.mjs"
   It reads the two apps' server code where it lives (apps/calliope, apps/euterpe) and changes nothing there. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..');
const calliope = path.join(root, 'apps', 'calliope');
const euterpe = path.join(root, 'apps', 'euterpe');
const esbuild = await import(pathToFileURL(createRequire(path.join(calliope, 'package.json')).resolve('esbuild')).href);

/* The hub can also point the apps at its own local gateway (LM Studio, WanGP's model): add that one address to their allow-list. */
function allowHubAI(code, set) {
  const patched = code.replace(new RegExp(`^const ${set} = new Set\\(\\[[\\s\\S]*?\\]\\);`, 'm'), (found) => `${found}
for (const role of ['main', 'prompts']) if (process.env.CRISALIDA_AI_URL) ${set}.add(process.env.CRISALIDA_AI_URL + role + '/chat/completions');`);
  if (patched === code) throw new Error(`The AI allow-list ${set} was not found.`);
  return patched;
}

/* The books' text is not part of the public plugin. Without it (or without the owner's own Gemini key) Marty asks Crisálida's
   book server for short passages. Only the craft topic is sent, or the question when no topic fits, never the script. */
const BOOKS = 'https://crisalida-books.vercel.app/api/books';
function booksFromServer(code) {
  const search = /const \{ query \} = craftQuery\(([^\n]*)\);\s*const queryEmbedding = await embedQuery\(query\);\s*const picked = pickKnowledge\(scoreKnowledge\(queryEmbedding\), (\{[^\n]*\})\);/;
  if (!search.test(code)) throw new Error('dev-api.mjs changed shape: the book search was not found.');
  return code.replace(search, (_, asked, how) => `const { query, topics } = craftQuery(${asked});
      const how = ${how};
      const picked = loadKnowledgeBase() && GEMINI_API_KEY
        ? pickKnowledge(scoreKnowledge(await embedQuery(query)), how)
        : await askBooks(topics.length ? CRAFT_TOPICS.filter((t) => topics.includes(t.key)).map((t) => t.q).join('. ') : query, how.topK);`)
    .replace(/craftQuery,/, 'craftQuery, CRAFT_TOPICS,') + `
async function askBooks(q, k) {
  const address = process.env.CRISALIDA_BOOKS_URL || '${BOOKS}';
  if (address === 'off') return [];
  const answer = await fetch(address, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ q, k }), signal: AbortSignal.timeout(8000) });
  if (!answer.ok) throw new Error('book server ' + answer.status);
  const found = (await answer.json()).passages || [];
  console.log('[RAG] ' + found.length + ' passages from the book server');
  return found.slice(0, k).map((p) => ({ ...p, whole: true }));
}
`;
}

const result = await esbuild.build({
  entryPoints: [path.join(here, 'src', 'main.mjs')],
  outfile: path.join(here, 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  legalComments: 'none',
  logLevel: 'warning',
  absWorkingDir: calliope,                    // express and friends resolve from the script app's node_modules
  nodePaths: [path.join(calliope, 'node_modules')],
  alias: { calliope, euterpe },
  // packed CommonJS code (express) still calls require() for Node's own modules
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  plugins: [{
    name: 'no-dotenv',
    setup(build) {
      // dev-api.mjs loads a .env file through its own require(). Here the keys arrive as environment variables from the hub,
      // so those two lines go (the packed file gets its require from the banner above).
      build.onLoad({ filter: /dev-api\.mjs$/ }, (args) => {
        let code = fs.readFileSync(args.path, 'utf8');
        const before = code;
        code = code.replace(/^const require = createRequire\(import\.meta\.url\);\r?\n/m, '').replace(/^require\('dotenv'\)\.config\(\);\r?\n/m, '');
        if (code === before) throw new Error('dev-api.mjs changed shape: the dotenv lines were not found.');
        code = booksFromServer(allowHubAI(code, 'ALLOWED_USER_API_URLS'));
        return { contents: code, loader: 'js', resolveDir: path.dirname(args.path) };
      });
      // the server's excerpts already start and end on whole sentences: leave them as they are
      build.onLoad({ filter: /marty-brain\.mjs$/ }, (args) => {
        const code = fs.readFileSync(args.path, 'utf8');
        const patched = code.replace('${tidyPassage(c.text)}', '${c.whole ? c.text : tidyPassage(c.text)}');
        if (patched === code) throw new Error('marty-brain.mjs changed shape: formatKnowledge was not found.');
        return { contents: patched, loader: 'js', resolveDir: path.dirname(args.path) };
      });
      build.onLoad({ filter: /llm\.js$/}, (args) => (
        { contents: allowHubAI(fs.readFileSync(args.path, 'utf8'), 'USER_URLS'), loader: 'js', resolveDir: path.dirname(args.path) }));
      // holy-cli.mjs is also a program: when it is "the file node was started with" it runs its command line and exits.
      // Packed, it would believe exactly that, so its main switch is turned off here; only createHelper is used.
      build.onLoad({ filter: /holy-cli\.mjs$/ }, (args) => {
        const code = fs.readFileSync(args.path, 'utf8');
        const patched = code.replace(/^const isMain = .*$/m, 'const isMain = false;');
        if (patched === code) throw new Error('holy-cli.mjs changed shape: its isMain line was not found.');
        return { contents: patched, loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  }],
});
if (result.errors.length) process.exit(1);

// Marty's craft knowledge (the embeddings) sits next to the packed file, where dev-api.mjs looks for it.
const from = path.join(calliope, 'src', 'knowledge', 'embeddings.json');
const to = path.join(here, 'src', 'knowledge', 'embeddings.json');
if (fs.existsSync(from)) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(from).size) fs.copyFileSync(from, to);
}
console.log(`packed ${path.relative(root, path.join(here, 'server.mjs'))} (${Math.round(fs.statSync(path.join(here, 'server.mjs')).size / 1024)} KB)`);
