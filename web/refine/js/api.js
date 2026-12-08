// Morpho · talking to the hub. Every address is relative to the page, so the mount point never matters.
const base = (path) => new URL(path, document.baseURI).href;
export const api = (path) => base('../api/refine/' + path);
export const hub = (path) => base('../api/hub/' + path);
export const shared = (path) => base('../shared/' + path);

const qs = (params) => Object.entries(params).filter(([, v]) => v !== undefined && v !== null)
  .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');

async function readError(response) {
  try {
    const body = await response.json();
    if (body && typeof body.detail === 'string') return body.detail;
    if (body && body.conflict) return 'conflict';
  } catch (_) { /* not JSON */ }
  return response.status === 404 ? 'Not found.' : `The studio answered ${response.status}.`;
}

export async function call(method, path, body, params) {
  const url = api(path) + (params ? '?' + qs(params) : '');
  const init = { method, headers: {} };
  if (body instanceof Blob || body instanceof ArrayBuffer) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  let response;
  try { response = await fetch(url, init); } catch (_) { throw new Error('The studio is not answering. Is WanGP still running?'); }
  if (!response.ok) throw new Error(await readError(response));
  return response.json();
}

export const get = (path, params) => call('GET', path, undefined, params);
export const post = (path, body, params) => call('POST', path, body, params);
export const put = (path, body, params) => call('PUT', path, body, params);
export const del = (path, params) => call('DELETE', path, undefined, params);

export const fileUrl = (path) => api('file') + '?' + qs({ path });
export const frameUrl = (path, n, w) => api('frame') + '?' + qs({ path, n, w });

// project files and small settings that must survive a change of address
export async function hubJSON(method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  let response;
  try { response = await fetch(hub(path), init); } catch (_) { throw new Error('The studio is not answering.'); }
  if (response.status === 409) return { conflict: true, ...(await response.json().catch(() => ({}))) };
  if (!response.ok) throw new Error(await readError(response));
  const type = response.headers.get('content-type') || '';
  return type.includes('json') ? response.json() : response.text();
}
