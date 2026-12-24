/* Ponte privato tra Studio Player e Google Drive (Cloudflare Workers).
   Variabili: CLIENT_ID, OWNER (email), ROOT (id cartella), PLAYER (indirizzo del player). Segreto: CLIENT_SECRET. KV: TOK.
   Solo lettura. Accetta soltanto l'account OWNER e serve soltanto file elencati dentro la cartella ROOT. */
const GAPI = 'https://www.googleapis.com/drive/v3/';
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const FOLDER = 'application/vnd.google-apps.folder';
const DAY = 86400;
const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', wave: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', aifc: 'audio/aiff', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', caf: 'audio/x-caf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const enc = new TextEncoder();
let mem = {}; // memoria veloce dell'istanza: chiave HMAC e accesso Google

const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const rnd = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const now = () => Math.floor(Date.now() / 1000);

async function hmacKey(env) {
  if (mem.key) return mem.key;
  let s = await env.TOK.get('secret');
  if (!s) { s = rnd(32); await env.TOK.put('secret', s); }
  return mem.key = await crypto.subtle.importKey('raw', enc.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
const sign = async (env, text) => b64(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(text)));
async function valid(env, text, sig) {
  try { return await crypto.subtle.verify('HMAC', await hmacKey(env), unb64(sig || ''), enc.encode(text)); } catch (e) { return false; }
}

class Relogin extends Error {}
async function google(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (j.error === 'invalid_grant') throw new Relogin('invalid_grant'); throw new Error('token ' + r.status); }
  return j;
}
async function access(env, force) {
  if (!force && mem.at && mem.at.exp > now() + 60) return mem.at.token;
  if (!force) { const c = await env.TOK.get('access', 'json'); if (c && c.exp > now() + 60) { mem.at = c; return c.token; } }
  const refresh = await env.TOK.get('refresh');
  if (!refresh) throw new Relogin('nessun accesso');
  const j = await google(env, { grant_type: 'refresh_token', refresh_token: refresh });
  mem.at = { token: j.access_token, exp: now() + (j.expires_in || 3600) };
  await env.TOK.put('access', JSON.stringify(mem.at), { expirationTtl: Math.max(60, j.expires_in || 3600) });
  return mem.at.token;
}
/* chiamata a Drive: rinnova l'accesso se è scaduto e ritenta se Google è occupato */
async function drive(env, path, headers = {}) {
  let r;
  for (let i = 0; i < 4; i++) {
    r = await fetch(GAPI + path, { headers: { ...headers, Authorization: 'Bearer ' + await access(env, i > 0 && r.status === 401) } });
    if (r.ok || r.status === 206 || r.status === 416 || r.status === 404) return r;
    if (r.status === 401 && i === 0) continue;
    if (i < 3 && (r.status === 403 || r.status === 429 || r.status >= 500)) { await new Promise(f => setTimeout(f, 250 * 2 ** i)); continue; }
    break;
  }
  return r;
}

function cors(env, h = {}) {
  return { 'Access-Control-Allow-Origin': new URL(env.PLAYER).origin, 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges', Vary: 'Origin', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...h };
}
const json = (env, o, status = 200) => new Response(JSON.stringify(o), { status, headers: cors(env, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }) });
const page = (text, status) => new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:17px -apple-system,sans-serif;padding:40px;text-align:center">' + text, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });

async function login(env, url) {
  const state = rnd(24);
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: env.CLIENT_ID, redirect_uri: url.origin + '/callback', response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', login_hint: env.OWNER, state });
  return new Response(null, { status: 302, headers: { Location: u.href, 'Set-Cookie': `st=${state}; Path=/callback; Max-Age=900; HttpOnly; Secure; SameSite=Lax`, 'Cache-Control': 'no-store' } });
}
async function callback(env, url, req) {
  const st = (/(?:^|;\s*)st=([\w-]+)/.exec(req.headers.get('Cookie') || '') || [])[1];
  if (!st || st !== url.searchParams.get('state')) return page('Accesso scaduto. Torna nel player e riprova.', 400);
  const back = h => new Response(null, { status: 302, headers: { Location: env.PLAYER + '#' + h, 'Set-Cookie': 'st=; Path=/callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax', 'Cache-Control': 'no-store' } });
  const code = url.searchParams.get('code');
  if (!code) return back('gderr=annullato');
  const j = await google(env, { grant_type: 'authorization_code', code, redirect_uri: url.origin + '/callback' });
  const a = await fetch(GAPI + 'about?fields=user(emailAddress)', { headers: { Authorization: 'Bearer ' + j.access_token } });
  if (!a.ok) return back('gderr=permesso');
  const mail = (await a.json()).user.emailAddress || '';
  if (mail.toLowerCase() !== env.OWNER.toLowerCase()) return back('gderr=account');
  if (j.refresh_token) await env.TOK.put('refresh', j.refresh_token);
  else if (!(await env.TOK.get('refresh'))) return back('gderr=permesso');
  mem.at = { token: j.access_token, exp: now() + (j.expires_in || 3600) };
  await env.TOK.put('access', JSON.stringify(mem.at), { expirationTtl: 3600 });
  const id = rnd(18);
  return back('gk=' + id + '.' + await sign(env, 'dev|' + id));
}
async function device(env, req) {
  const m = /^Bearer ([\w-]+)\.([\w-]+)$/.exec(req.headers.get('Authorization') || '');
  return !!m && valid(env, 'dev|' + m[1], m[2]);
}
/* elenco di una sola cartella, a pagine: la firma dimostra che la cartella sta dentro ROOT */
async function list(env, url) {
  const id = url.searchParams.get('id') || env.ROOT, tok = url.searchParams.get('page') || '';
  if (!/^[\w-]+$/.test(id)) return json(env, { error: 'id' }, 400);
  if (id !== env.ROOT && !(await valid(env, 'dir|' + id, url.searchParams.get('s')))) return json(env, { error: 'cartella' }, 403);
  const p = new URLSearchParams({ q: `'${id}' in parents and trashed=false`, pageSize: '200', orderBy: 'name', fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,createdTime)' });
  if (tok) p.set('pageToken', tok);
  const r = await drive(env, 'files?' + p);
  if (!r.ok) return json(env, { error: 'drive ' + r.status }, r.status === 404 ? 404 : 502);
  const j = await r.json(), exp = (Math.floor(now() / DAY) + 60) * DAY, files = [];
  for (const f of j.files || []) {
    if (f.mimeType === FOLDER) { files.push({ id: f.id, name: f.name, mimeType: FOLDER, dir: await sign(env, 'dir|' + f.id) }); continue; }
    const ext = (/\.([a-z0-9]+)$/i.exec(f.name) || [])[1], e = (ext || '').toLowerCase();
    if (!MIME[e]) continue;
    files.push({ ...f, url: `/f/${f.id}.${e}?e=${exp}&s=${await sign(env, `f|${f.id}|${e}|${exp}`)}` });
  }
  return json(env, { files, nextPageToken: j.nextPageToken || '' });
}
async function file(env, url, req) {
  const m = /^\/f\/([\w-]+)\.([a-z0-9]+)$/.exec(url.pathname), exp = +url.searchParams.get('e') || 0;
  if (!m || !MIME[m[2]] || exp < now() || !(await valid(env, `f|${m[1]}|${m[2]}|${exp}`, url.searchParams.get('s')))) return json(env, { error: 'link scaduto' }, 403);
  const head = req.method === 'HEAD', range = head ? 'bytes=0-0' : req.headers.get('Range');
  const r = await drive(env, `files/${m[1]}?alt=media`, range ? { Range: range } : {});
  const h = cors(env, { 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' });
  if (r.status === 416) { const c = r.headers.get('Content-Range'); if (c) h['Content-Range'] = c; return new Response(null, { status: 416, headers: h }); }
  if (!r.ok) return json(env, { error: 'drive ' + r.status }, r.status === 404 ? 404 : 502);
  h['Content-Type'] = MIME[m[2]];
  const cr = r.headers.get('Content-Range'), total = cr && cr.split('/')[1];
  if (head) { if (r.body) await r.body.cancel(); if (total && total !== '*') h['Content-Length'] = total; return new Response(null, { status: 200, headers: h }); }
  if (cr) h['Content-Range'] = cr;
  const cl = r.headers.get('Content-Length'); if (cl) h['Content-Length'] = cl;
  return new Response(r.body, { status: r.status, headers: h });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, { 'Access-Control-Allow-Methods': 'GET, HEAD', 'Access-Control-Allow-Headers': 'Authorization, Range', 'Access-Control-Max-Age': '86400' }) });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(env, { error: 'metodo' }, 405);
      if (url.pathname === '/login') return await login(env, url);
      if (url.pathname === '/callback') return await callback(env, url, req);
      if (url.pathname.startsWith('/f/')) return await file(env, url, req);
      if (url.pathname === '/list') return (await device(env, req)) ? await list(env, url) : json(env, { error: 'dispositivo' }, 401);
      return json(env, { error: 'non trovato' }, 404);
    } catch (e) {
      if (url.pathname === '/callback') return page('Google non ha completato l\'accesso. Torna nel player e riprova.', 502);
      return e instanceof Relogin ? json(env, { error: 'relogin' }, 409) : json(env, { error: 'temporaneo' }, 502);
    }
  }
};
