'use strict';
/* Lokálny server na skúšanie synchronizácie bez účtu Google:  node tests/mock_google.js [port]
   Podáva aplikáciu a zároveň nahrádza prihlásenie Googlu aj Drive API (súbory sú len v pamäti).
   Účet sa mení cez /__set?user=e-mail, /__state vypíše súbory, /__set mení správanie. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.argv[2] || 8123, ROOT = path.dirname(__dirname);
const files = new Map(), tokens = new Map();   // token → e-mail
let user = 'rado@example.com', expired = false, offline = false, seq = 1;
const log = [];
const md5 = b => crypto.createHash('md5').update(b).digest('hex');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

const perm = (f, who) => f.permissions.find(p => p.emailAddress === who);
function view(f, who) {
  const p = perm(f, who), owner = f.permissions.find(x => x.role === 'owner');
  return { id: f.id, name: f.name, mimeType: f.mimeType, modifiedTime: f.modifiedTime, trashed: !!f.trashed, ...(f.data && { md5Checksum: md5(f.data) }),
    ownedByMe: p.role === 'owner', shared: f.permissions.length > 1, owners: [{ displayName: owner.emailAddress.split('@')[0], emailAddress: owner.emailAddress }],
    capabilities: { canEdit: p.role !== 'reader', canShare: p.role !== 'reader' } };
}
http.createServer(async (req, res) => {
  const base = `http://${req.headers.host}`;      // localhost a 127.0.0.1 sú dve oddelené „zariadenia“
  const u = new URL(req.url, base), q = u.searchParams, chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const send = (code, d, type = 'application/json', h = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...h }); res.end(d == null ? '' : Buffer.isBuffer(d) || typeof d === 'string' ? d : JSON.stringify(d)); };
  const fail = (code, reason) => send(code, { error: { code, errors: [{ reason }] } });
  const p = u.pathname;

  if (p === '/__state') return send(200, { user, log, files: [...files.values()].map(f => ({ ...f, data: f.data && f.data.toString() })) });
  if (p === '/__set') {
    if (q.has('user')) user = q.get('user');
    if (q.has('expired')) { expired = q.get('expired') === '1'; if (expired) tokens.clear(); }
    if (q.has('offline')) offline = q.get('offline') === '1';
    if (q.has('reset')) { files.clear(); tokens.clear(); log.length = 0; user = 'rado@example.com'; expired = offline = false; }
    if (q.has('touch')) { const f = files.get(q.get('touch')); f.data = body; f.modifiedTime = new Date().toISOString(); }
    if (q.has('share')) files.get(q.get('share')).permissions.push({ id: 'p' + seq++, type: 'user', role: q.get('role'), emailAddress: q.get('to') });
    return send(200, {});
  }
  if (p === '/auth') {                          // prihlásenie aj výber súborov
    log.push('auth ' + [...q.keys()].join(','));
    if (q.get('redirect_uri') !== base + '/' || q.get('client_id') !== 'test-client') return send(400, 'redirect_uri_mismatch', 'text/plain');
    const tk = 't' + seq++; tokens.set(tk, user); expired = false;
    const back = new URLSearchParams({ access_token: tk, expires_in: 3600, state: q.get('state'), token_type: 'Bearer' });
    if (q.get('trigger_onepick')) {
      const ids = q.get('file_ids') ? [q.get('file_ids')] : [...files.values()].filter(f => perm(f, user) && perm(f, user).role !== 'owner').map(f => f.id);
      ids.forEach(id => files.get(id).granted.add(user)); back.set('picked_file_ids', ids.join(','));
    }
    return send(302, '', 'text/plain', { Location: q.get('redirect_uri') + '#' + back });
  }
  if (/^\/(upload\/)?drive\//.test(p)) {
    log.push(`${req.method} ${p}`);
    if (offline) return req.socket.destroy();
    const who = tokens.get((req.headers.authorization || '').slice(7));
    if (!who) return fail(401, 'authError');
    if (p === '/drive/v3/about') return send(200, { user: { emailAddress: who, displayName: who } });
    if (p === '/drive/v3/files/generateIds') return send(200, { ids: ['file' + seq++] });
    const can = f => f && perm(f, who) && f.granted.has(who);
    if (p === '/drive/v3/files' && req.method === 'GET') {
      const mime = /mimeType='([^']+)'/.exec(q.get('q'))[1];
      return send(200, { files: [...files.values()].filter(f => can(f) && !f.trashed && f.mimeType === mime).map(f => view(f, who)) });
    }
    let meta = {}, data = null;
    if (p.startsWith('/upload/')) {
      const b = '--' + /boundary=(.+)$/.exec(req.headers['content-type'])[1], parts = body.toString().split(b);
      const cut = s => s.slice(s.indexOf('\r\n\r\n') + 4, -2);
      meta = JSON.parse(cut(parts[1])); data = Buffer.from(cut(parts[2]));
    } else if (body.length) meta = JSON.parse(body);
    if (req.method === 'POST' && p.endsWith('/files')) {
      if (meta.id && files.has(meta.id)) return fail(409, 'fileIdInUse');
      const f = { id: meta.id || 'file' + seq++, name: meta.name, mimeType: meta.mimeType, parents: meta.parents, data, modifiedTime: new Date().toISOString(), granted: new Set([who]),
        permissions: [{ id: 'p' + seq++, type: 'user', role: 'owner', emailAddress: who }] };
      files.set(f.id, f); return send(200, view(f, who));
    }
    const [, id, sub, pid] = /\/files\/([^/]+)(?:\/(permissions)(?:\/(.+))?)?$/.exec(p), f = files.get(id);
    if (!can(f)) return fail(404, 'notFound');
    if (sub) {
      if (req.method === 'GET') return send(200, { permissions: f.permissions });
      if (req.method === 'DELETE') { f.permissions = f.permissions.filter(x => x.id !== pid); return send(204); }
      f.permissions.push({ id: 'p' + seq++, type: 'user', role: meta.role, emailAddress: meta.emailAddress, mail: q.get('emailMessage') }); return send(200, {});
    }
    if (req.method === 'GET') return q.get('alt') === 'media' ? send(200, f.data) : send(200, view(f, who));
    if (perm(f, who).role === 'reader') return fail(403, 'insufficientFilePermissions');
    if (meta.name) f.name = meta.name;
    if (meta.trashed) f.trashed = true;
    if (data) f.data = data;
    f.modifiedTime = new Date().toISOString();
    return send(200, view(f, who));
  }
  if (p === '/config.js') return send(200, `const GOOGLE = { client: 'test-client', auth: '${base}/auth', api: '${base}' };`, TYPES['.js']);
  if (p === '/sw.js') return send(404, '');     // pri skúšaní bez offline cache
  const file = path.join(ROOT, p === '/' ? 'index.html' : path.normalize(p));
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(404, 'not found', 'text/plain');
  send(200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}).listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}/`));
