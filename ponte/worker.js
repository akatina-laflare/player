/* Ponte privato tra Studio Player e Google Drive (Cloudflare Workers).
   Variabili: CLIENT_ID, OWNER (email), ROOT (id cartella), PLAYER (indirizzo del player). Segreto: CLIENT_SECRET. KV: TOK.
   Accetta soltanto l'account OWNER e serve soltanto file elencati dentro la cartella ROOT.
   Scrittura: caricare brani nuovi (/up) e mettere nel cestino di Drive un brano (/del), solo se è un file audio dentro ROOT.
   Google per eliminare file caricati a mano chiede il permesso "drive" intero: il limite alla cartella lo mette questo codice. */
const GAPI = 'https://www.googleapis.com/drive/v3/';
const FULL = 'https://www.googleapis.com/auth/drive', WRITE = [FULL, FULL + '.file'];
const SCOPE = FULL;
const MAXUP = 100e6, INBOX = 'Ricevuti';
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
  await env.TOK.put('write', (j.scope || '').split(' ').some(x => WRITE.includes(x)) ? '1' : '0');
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
  /* i brani caricati da qui possono stare in una cartella a parte: compare come sottocartella, finché non la si sposta dentro ROOT */
  if (id === env.ROOT && !j.nextPageToken) {
    const b = await inbox(env);
    if (b && !b.parents.includes(env.ROOT)) files.push({ id: b.id, name: b.name, mimeType: FOLDER, dir: await sign(env, 'dir|' + b.id) });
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

/* ---------- caricamento ---------- */
const isAud = e => (MIME[e] || '').startsWith('audio/');
/* che audio è, dai primi byte: chi condivide non sempre dice nome ed estensione */
function sniff(b) {
  const t = (o, n) => String.fromCharCode(...b.slice(o, o + n));
  if (t(0, 3) === 'ID3') return 'mp3';
  if (t(4, 4) === 'ftyp') return 'm4a';
  if (t(0, 4) === 'RIFF' && t(8, 4) === 'WAVE') return 'wav';
  if (t(0, 4) === 'FORM' && t(8, 3) === 'AIF') return 'aif';
  if (t(0, 4) === 'fLaC') return 'flac';
  if (t(0, 4) === 'OggS') return 'ogg';
  if (t(0, 4) === 'caff') return 'caf';
  if (b[0] === 0xFF && (b[1] & 0xF6) === 0xF0) return 'aac';
  if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return 'mp3';
  return '';
}
function fileName(raw, real) {
  let n = String(raw || '').replace(/[\u0000-\u001f\u007f\/\\]+/g, ' ').replace(/\s+/g, ' ').trim();
  const m = /^(.*)\.([a-z0-9]{2,5})$/i.exec(n), e = m ? m[2].toLowerCase() : '';
  if (m && isAud(e)) return { name: m[1].trim().slice(0, 150) + '.' + e, ext: e };
  if (!real) return null;
  n = n.replace(/\.+$/, '').slice(0, 150) || 'Brano ' + new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
  return { name: n + '.' + real, ext: real };
}
async function inbox(env) {
  const id = await env.TOK.get('inbox');
  if (!id) return null;
  const r = await drive(env, `files/${id}?fields=id,name,trashed,parents`);
  if (!r.ok) return null;
  const f = await r.json();
  return f.trashed ? null : { id: f.id, name: f.name, parents: f.parents || [] };
}
/* scrittura su Google: un solo ritentativo, e solo se l'accesso è scaduto */
async function gpost(env, url, body, headers = {}, method = 'POST') {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json; charset=UTF-8', ...headers, Authorization: 'Bearer ' + await access(env, i > 0) }, body: JSON.stringify(body) });
    if (r.status !== 401 || i) return r;
  }
}
const say = (env, msg, status = 200) => json(env, { ok: status === 200, msg }, status);
class NoWrite extends Error {}
const session = (env, parent, name, mime, len) => gpost(env, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', { name, mimeType: mime, parents: [parent] }, { 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(len) });
async function already(env, parent, name, len) {
  const q = `'${parent}' in parents and trashed=false and name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const r = await drive(env, 'files?' + new URLSearchParams({ q, fields: 'files(size)', pageSize: '20' }));
  return r.ok && ((await r.json()).files || []).some(f => +f.size === len);
}
async function scopeCheck(r) { if (/SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication scopes/i.test(await r.text())) throw new NoWrite(); }
/* dove salvare: nella cartella dei brani se Google lo permette, altrimenti in "Ricevuti", creata da qui */
async function open(env, name, mime, len) {
  let b = await inbox(env);
  if (!b) {
    if (await already(env, env.ROOT, name, len)) return null;
    const r = await session(env, env.ROOT, name, mime, len);
    if (r.ok) return r;
    await scopeCheck(r);
    if (r.status !== 403 && r.status !== 404) throw new Error('drive ' + r.status);
    const c = await gpost(env, GAPI + 'files?fields=id', { name: INBOX, mimeType: FOLDER });
    if (!c.ok) throw new Error('cartella ' + c.status);
    b = { id: (await c.json()).id };
    await env.TOK.put('inbox', b.id);
  } else if (await already(env, b.id, name, len)) return null;
  const r = await session(env, b.id, name, mime, len);
  if (!r.ok) { await scopeCheck(r); throw new Error('drive ' + r.status); }
  return r;
}
/* chiave per il Comando Rapido: serve solo a caricare, non a leggere. ?new=1 ne fa una nuova e spegne la vecchia */
async function upKey(env, url) {
  let id = url.searchParams.get('new') ? '' : await env.TOK.get('upid');
  if (!id) { id = rnd(18); await env.TOK.put('upid', id); }
  return json(env, { key: id + '.' + await sign(env, 'up|' + id), write: (await env.TOK.get('write')) === '1' });
}
/* la chiave arriva nell'intestazione o, dal Comando Rapido, nell'indirizzo (k). Spazi, virgolette o "Bearer" attorno non danno fastidio */
async function canUp(env, url, req) {
  if (await device(env, req)) return 200;
  const m = /([\w-]{20,})\.([\w-]{40,})/.exec((req.headers.get('Authorization') || '') + ' ' + (url.searchParams.get('k') || ''));
  if (!m) return 400;
  return await valid(env, 'up|' + m[1], m[2]) && (await env.TOK.get('upid')) === m[1] ? 200 : 401;
}
async function up(env, url, req) {
  const who = await canUp(env, url, req);
  if (who === 400) return say(env, 'Nel comando manca la chiave: copiala dal player', 400);
  if (who !== 200) return say(env, 'Chiave non valida: copiala di nuovo dal player', 401);
  const len = +req.headers.get('Content-Length') || 0;
  if (!req.body || !len) return say(env, 'Il file è vuoto', 400);
  if (len > MAXUP) return say(env, 'File troppo grande: massimo 100 MB', 413);
  const rd = req.body.getReader(), first = (await rd.read()).value;
  rd.releaseLock();
  const f = first && fileName(url.searchParams.get('name'), sniff(first));
  if (!f) return say(env, 'Questo non è un file audio', 415);
  try {
    const s = await open(env, f.name, MIME[f.ext], len);
    if (!s) return say(env, `«${f.name}» c'era già`);
    const { readable, writable } = new FixedLengthStream(len);
    const pump = (async () => { const w = writable.getWriter(); await w.write(first); w.releaseLock(); await req.body.pipeTo(writable); })();
    const [r] = await Promise.all([fetch(s.headers.get('Location'), { method: 'PUT', headers: { 'Content-Type': MIME[f.ext] }, body: readable }), pump]);
    if (!r.ok) throw new Error('invio ' + r.status);
    return say(env, `«${f.name}» salvato: lo trovi nel player`);
  } catch (e) {
    if (e instanceof NoWrite || e instanceof Relogin) return say(env, 'Rifai l\'accesso a Google dal player: Impostazioni › Google Drive', 403);
    return say(env, 'Google Drive non ha risposto: riprova', 502);
  }
}

/* ---------- eliminazione: nel cestino di Drive, dove il file resta 30 giorni ---------- */
async function inside(env, parents) {
  const box = await env.TOK.get('inbox');
  let p = (parents || [])[0];
  for (let i = 0; p && i < 12; i++) {
    if (p === env.ROOT || (box && p === box)) return true;
    const r = await drive(env, `files/${p}?fields=parents`);
    if (!r.ok) return false;
    p = ((await r.json()).parents || [])[0];
  }
  return false;
}
async function del(env, url) {
  const id = url.searchParams.get('id') || '', hash = url.searchParams.get('hash') || '';
  if (!/^[\w-]{10,}$/.test(id)) return json(env, { error: 'id' }, 400);
  const r = await drive(env, `files/${id}?fields=id,name,mimeType,md5Checksum,modifiedTime,trashed,parents`);
  if (r.status === 404) return json(env, { ok: true, gone: true });
  if (!r.ok) return json(env, { error: 'drive ' + r.status }, 502);
  const f = await r.json(), ext = ((/\.([a-z0-9]+)$/i.exec(f.name) || [])[1] || '').toLowerCase();
  if (f.trashed) return json(env, { ok: true, gone: true });
  if (f.mimeType === FOLDER || !(isAud(ext) || (f.mimeType || '').startsWith('audio/')) || !(await inside(env, f.parents))) return json(env, { error: 'non è un brano della cartella' }, 422);
  if (hash && hash !== (f.md5Checksum || f.modifiedTime)) return json(env, { changed: true });
  const d = await gpost(env, GAPI + `files/${id}?fields=id`, { trashed: true }, {}, 'PATCH');
  if (d.ok) return json(env, { ok: true });
  const t = await d.text();
  if (/SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication scopes|appNotAuthorizedToFile/i.test(t)) return json(env, { error: 'permesso' }, 403);
  return json(env, { error: 'drive ' + d.status }, 502);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST', 'Access-Control-Allow-Headers': 'Authorization, Range, Content-Type', 'Access-Control-Max-Age': '86400' }) });
      if (req.method === 'POST' && url.pathname === '/up') return await up(env, url, req);
      if (req.method === 'POST' && url.pathname === '/del') return (await device(env, req)) ? await del(env, url) : json(env, { error: 'dispositivo' }, 401);
      if (req.method === 'POST' && url.pathname === '/upkey') return (await device(env, req)) ? await upKey(env, url) : json(env, { error: 'dispositivo' }, 401);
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
