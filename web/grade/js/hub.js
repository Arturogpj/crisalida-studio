// hub.js: everything this page asks the studio's hub. Every function resolves (never rejects) and answers ok:false
// when the hub is not there (a plain static server, or the page opened somewhere else). Every address is relative.
const url = (path) => new URL(path, document.baseURI).href;
const TOOL = 'grade';
const LOCAL_KV = 'crisalida-grade-kv';

const qs = (params) => Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

async function readError(response) {
  try {
    const body = await response.json();
    if (body && typeof body.detail === 'string') return body.detail;
  } catch (_) { /* not JSON */ }
  return response.status === 404 ? 'The studio does not have this here.' : `The studio answered ${response.status}.`;
}

// fetch + JSON with the plain failure sentence; a non-JSON answer (a static server's 404 page) counts as "no hub"
async function getJSON(path, init) {
  let response;
  try { response = await fetch(url(path), init); } catch (_) { return { ok: false, error: 'The studio is not answering.' }; }
  if (!response.ok) return { ok: false, status: response.status, error: await readError(response) };
  const type = response.headers.get('content-type') || '';
  if (!type.includes('json')) return { ok: false, error: 'The studio is not answering here.' };
  try { return { ok: true, data: await response.json(), response }; } catch (_) { return { ok: false, error: 'The studio sent something unreadable.' }; }
}

let brandCache = null;
let hubSeen = null;   // false once hubState() found no hub: the kv calls then stay in this browser
async function brand() {
  if (brandCache) return brandCache;
  const r = await getJSON('../shared/brand.json');
  brandCache = r.ok ? r.data : null;
  return brandCache;
}

/** -> { ok, brand, tool: {name, role, ext, opens}, wangp } . brand.json is read even with no hub. */
export async function hubState() {
  const [b, s] = await Promise.all([brand(), getJSON('../api/hub/state', { cache: 'no-store' })]);
  const t = (b && b.tools && b.tools[TOOL]) || {};
  const tool = { name: t.name || '', role: t.role || 'Grade', ext: t.ext || '.grade', opens: Array.isArray(t.opens) && t.opens.length ? t.opens : [t.ext || '.grade'],
    line: t.line || '', image: t.image || '' };
  const ok = !!(s.ok && s.data && typeof s.data === 'object' && s.data.tools);
  hubSeen = ok;
  return { ok, brand: b, tool, wangp: !!(ok && s.data.wangp), toolReady: !!(ok && s.data.tools && s.data.tools[TOOL] && s.data.tools[TOOL].ok),
    projects: ok ? s.data.projects || '' : '', error: ok ? '' : (s.error || '') };
}

/** -> { ok, clips: [{name, path, size, modified, where}] }   (WanGP outputs and Morpho uploads, newest first) */
export async function listClips(limit = 60) {
  const r = await getJSON('../api/refine/videos?' + qs({ limit }), { cache: 'no-store' });
  if (!r.ok) return { ok: false, clips: [], error: r.error };
  const clips = (r.data.videos || []).map((v) => ({ name: String(v.name || ''), path: String(v.path || ''), size: v.size | 0, modified: v.modified || 0, where: v.where || '' }));
  return { ok: true, clips };
}

/** URL of one frame of a hub clip as a small JPEG (for lists). */
export const clipFrameUrl = (path, n = 12, w = 320) => url('../api/refine/frame?' + qs({ path, n, w }));
/** URL of the clip itself (Range works). */
export const clipUrl = (path) => url('../api/refine/file?' + qs({ path }));

/** -> { ok, file: File }  the whole clip, read with progress (onProgress(0..1)). */
export async function clipFile(path, { onProgress, signal } = {}) {
  let response;
  try { response = await fetch(clipUrl(path), { signal }); } catch (e) {
    return { ok: false, cancelled: e && e.name === 'AbortError', error: e && e.name === 'AbortError' ? 'Stopped.' : 'The studio is not answering.' };
  }
  if (!response.ok) return { ok: false, error: await readError(response) };
  const name = String(path).split(/[\\/]/).pop() || 'clip.mp4';
  const type = response.headers.get('content-type') || (/\.mov$/i.test(name) ? 'video/quicktime' : 'video/mp4');
  const total = Number(response.headers.get('content-length')) || 0;
  try {
    if (!response.body || !total || !onProgress) {
      const blob = await response.blob();
      if (onProgress) onProgress(1);
      return { ok: true, file: new File([blob], name, { type }) };
    }
    const reader = response.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      onProgress(Math.min(1, got / total));
    }
    return { ok: true, file: new File(parts, name, { type }) };
  } catch (e) {
    return { ok: false, cancelled: e && e.name === 'AbortError', error: e && e.name === 'AbortError' ? 'Stopped.' : 'The clip could not be read from the studio.' };
  }
}

/** -> { ok, shots: [{start, end}], frames, fps }  the cuts Morpho found (and the user corrected) for this clip. Read only. */
export async function clipShots(path) {
  const r = await getJSON('../api/refine/source?' + qs({ path }), { cache: 'no-store' });
  if (!r.ok) return { ok: false, shots: [], error: r.error };
  const d = r.data || {}, info = d.info || {};
  const shots = (d.shots || []).map((s) => ({ start: s.start | 0, end: s.end | 0 })).filter((s) => s.end > s.start);
  const frames = (d.total | 0) || (info.n | 0) || (shots.length ? shots[shots.length - 1].end : 0);
  return { ok: shots.length > 0, shots, frames, fps: Number(info.fps) || 24, width: info.w | 0, height: info.h | 0, audio: !!info.audio,
    error: shots.length ? '' : 'The studio found no shots.' };
}

// ---------- project files (../api/hub/files/grade)
/** -> { ok, dir, files: [{name, size, modified}] } */
export async function listProjects() {
  const r = await getJSON('../api/hub/files/' + TOOL, { cache: 'no-store' });
  if (!r.ok) return { ok: false, files: [], error: r.error };
  return { ok: true, dir: r.data.dir || '', files: Array.isArray(r.data.files) ? r.data.files : [] };
}

/** -> { ok, project (the parsed file), modified } */
export async function loadProject(name) {
  let response;
  try { response = await fetch(url('../api/hub/files/' + TOOL + '/' + encodeURIComponent(name)), { cache: 'no-store' }); } catch (_) { return { ok: false, error: 'The studio is not answering.' }; }
  if (!response.ok) return { ok: false, error: await readError(response) };
  try {
    const text = await response.text();
    return { ok: true, project: JSON.parse(text), modified: Number(response.headers.get('x-modified-ms')) || 0 };
  } catch (_) { return { ok: false, error: 'That file is not a project this page can read.' }; }
}

/** -> { ok, name, modified } | { ok:false, conflict:true, modified } | { ok:false, error } */
export async function saveProject(name, obj, { ifUnmodifiedSince } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (ifUnmodifiedSince) headers['If-Unmodified-Since-Ms'] = String(ifUnmodifiedSince);
  let response;
  try {
    response = await fetch(url('../api/hub/files/' + TOOL + '/' + encodeURIComponent(name)), { method: 'PUT', headers, body: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  } catch (_) { return { ok: false, error: 'The studio is not answering.' }; }
  if (response.status === 409) { const b = await response.json().catch(() => ({})); return { ok: false, conflict: true, modified: b.modified || 0, error: 'Someone changed this file since you opened it.' }; }
  if (!response.ok) return { ok: false, error: await readError(response) };
  const b = await response.json().catch(() => ({}));
  return { ok: true, name: b.name || name, modified: b.modified || Date.now() };
}

// ---------- small settings (../api/hub/kv/grade), always mirrored in this browser
function localAll() { try { return JSON.parse(localStorage.getItem(LOCAL_KV) || '{}') || {}; } catch (_) { return {}; } }

/** -> { ok, data: {key: value}, where: "hub" | "browser" } */
export async function kvGet() {
  if (hubSeen === false) return { ok: true, data: localAll(), where: 'browser' };
  const r = await getJSON('../api/hub/kv/' + TOOL, { cache: 'no-store' });
  if (r.ok && r.data && typeof r.data === 'object') return { ok: true, data: Object.assign({}, localAll(), r.data), where: 'hub' };
  return { ok: true, data: localAll(), where: 'browser' };
}

/** -> { ok, where } . Values must be JSON. The hub keeps up to 256 KB per key; the browser copy is kept either way. */
export async function kvSet(key, value) {
  let local = false;
  try { const all = localAll(); all[key] = value; localStorage.setItem(LOCAL_KV, JSON.stringify(all)); local = true; } catch (_) { /* full or blocked */ }
  if (hubSeen === false || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return { ok: local, where: 'browser' };
  try {
    const response = await fetch(url('../api/hub/kv/' + TOOL + '/' + encodeURIComponent(key)), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
    if (response.ok && (response.headers.get('content-type') || '').includes('json')) return { ok: true, where: 'hub' };
  } catch (_) { /* no hub */ }
  return { ok: local, where: 'browser' };
}
