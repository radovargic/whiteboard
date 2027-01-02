'use strict';
/* Voliteľná synchronizácia cez Google Drive používateľa. Kým ju nezapne, nič sa z Googlu nenačíta ani tam neodošle.
   Rozsah drive.file: aplikácia vidí len súbory, ktoré vytvorila alebo ktoré jej používateľ vybral.
   Web: presmerovanie na Google a späť, prístup platí asi hodinu. macOS aplikácia: prihlásenie rieši obal (main.swift). */
const Drive = (() => {
  const KEY = 'whiteboard.drive', FLOW = 'whiteboard.oauth', HIDDEN = 'whiteboard.hidden';
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const FIELDS = 'id,name,md5Checksum,modifiedTime,trashed,ownedByMe,shared,owners(displayName,emailAddress),capabilities(canEdit,canShare)';
  const FOLDER = 'application/vnd.google-apps.folder';
  const native = !!self.__googleNative;
  const available = native || (!!GOOGLE.client && /^http/.test(location.protocol));
  const nativeCall = (cmd, args) => webkit.messageHandlers.webapp.postMessage({ cmd, ...args });

  const readJSON = k => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  let acct = readJSON(KEY);                    // {on, email, folder, token, exp, last}
  let status = acct.on ? 'idle' : 'off';       // off | idle | busy | expired | offline | error
  let errText = '', onChange = () => {}, memToken = null;
  const keep = patch => { acct = { ...readJSON(KEY), ...patch }; writeJSON(KEY, acct); };
  const set = (s, e = '') => { status = s; errText = e; onChange(); };
  // Účet mohlo zmeniť iné okno.
  addEventListener('storage', e => { if (e.key === KEY) { acct = readJSON(KEY); set(acct.on ? 'idle' : 'off'); } });

  class ApiError extends Error { constructor(code, reason) { super(reason || String(code)); this.code = code; this.reason = reason; } }

  /* ── Prihlásenie ── */
  async function token() {
    if (native) {
      if (memToken && memToken.exp > Date.now() + 60000) return memToken.token;
      let r;
      try { r = await nativeCall('googleToken', {}); } catch (e) { throw new TypeError(e.message); }
      if (!r || !r.token) return null;
      memToken = { token: r.token, exp: Date.now() + r.expires * 1000 };
      return memToken.token;
    }
    acct = readJSON(KEY);
    return acct.token && acct.exp > Date.now() + 60000 ? acct.token : null;
  }
  const dropToken = () => { memToken = null; keep({ token: null, exp: 0 }); };
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');

  // pick: false = len prihlásenie, true = aj výber zdieľaných kresieb, fileId = ponúkne len tú jednu
  async function connect({ pick = false, fileId = null, other = false } = {}) {
    const q = { scope: SCOPE };
    if (pick) {
      q.trigger_onepick = 'true'; q.allow_multiple = 'true'; q.prompt = 'consent';
      if (fileId) q.file_ids = fileId; else q.mimetypes = `${FILE_MIME},application/json`;
    } else if (other) q.prompt = 'select_account';
    if (acct.email && !other) q.login_hint = acct.email;
    if (native) {
      const r = await nativeCall('googleAuth', { params: q });
      if (!r || !r.token) return false;
      memToken = { token: r.token, exp: Date.now() + r.expires * 1000 };
      await signedIn(r.picked || '');
      return true;
    }
    const state = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    writeJSON(FLOW, { state, at: Date.now() });
    location.assign(GOOGLE.auth + '?' + new URLSearchParams({
      ...q, client_id: GOOGLE.client, redirect_uri: redirectUri(), response_type: 'token', state }));
    return true;
  }
  // Návrat z Googlu: prístup je v adrese, hneď sa z nej odstráni. Vráti null, ak nejde o návrat.
  function takeReturn() {
    const p = new URLSearchParams(location.hash.slice(1));
    new URLSearchParams(location.search).forEach((v, k) => { if (!p.has(k)) p.set(k, v); });
    if (!p.has('state') || !(p.has('access_token') || p.has('error'))) return null;
    history.replaceState(null, '', location.pathname);
    const flow = readJSON(FLOW);
    try { localStorage.removeItem(FLOW); } catch {}
    if (!flow.state || flow.state !== p.get('state') || Date.now() - flow.at > 3600000) return { error: 'state' };
    if (p.has('error')) return { error: p.get('error') };
    keep({ token: p.get('access_token'), exp: Date.now() + (+p.get('expires_in') || 3600) * 1000 });
    return { picked: p.get('picked_file_ids') || '' };
  }
  async function signedIn(picked = '') {
    const { user } = await call('GET', '/drive/v3/about', { fields: 'user(emailAddress,displayName)' });
    keep({ on: true, email: user.emailAddress, ...(acct.email !== user.emailAddress && { folder: null }) });
    const ids = picked.split(',').filter(Boolean);
    if (ids.length) {
      const h = readJSON(HIDDEN);
      ids.forEach(id => delete h[id]);
      writeJSON(HIDDEN, h);
    }
    set('idle');
    await sync(ids);
    return ids;
  }
  async function disconnect() {
    if (native) await nativeCall('googleSignOut', {});
    memToken = null; acct = {};
    try { localStorage.removeItem(KEY); } catch {}
    set('off');
  }

  /* ── Volania Drive API ── */
  async function raw(method, path, query, body, headers = {}) {
    const tk = await token();
    if (!tk) throw new ApiError(401, 'expired');
    const url = (path.startsWith('http') ? path : GOOGLE.api + path) + (query ? '?' + new URLSearchParams(query) : '');
    const r = await fetch(url, { method, body, headers: { Authorization: 'Bearer ' + tk, ...headers } });
    if (r.ok) return r;
    let reason = '';
    try { reason = (await r.json()).error.errors[0].reason; } catch {}
    if (r.status === 401) dropToken();
    throw new ApiError(r.status, reason);
  }
  async function call(method, path, query, json) {
    const r = await raw(method, path, query, json && JSON.stringify(json), json && { 'Content-Type': 'application/json' });
    return r.status === 204 ? null : r.json();
  }
  const fileInfo = id => call('GET', `/drive/v3/files/${encodeURIComponent(id)}`, { fields: FIELDS, supportsAllDrives: true });
  const content = async id => (await raw('GET', `/drive/v3/files/${encodeURIComponent(id)}`, { alt: 'media', supportsAllDrives: true })).text();
  async function listAll(q, fields) {
    const out = [];
    let pageToken;
    do {
      const r = await call('GET', '/drive/v3/files', { q, fields: `nextPageToken,files(${fields})`, pageSize: 200,
        supportsAllDrives: true, includeItemsFromAllDrives: true, ...(pageToken && { pageToken }) });
      out.push(...r.files); pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }
  async function folder() {
    if (acct.folder) {
      try { if (!(await fileInfo(acct.folder)).trashed) return acct.folder; }
      catch (e) { if (e.code !== 404) throw e; }
    }
    const found = await listAll(`mimeType='${FOLDER}' and name='Whiteboard' and 'me' in owners and trashed=false`, 'id');
    const id = found.length ? found[0].id
      : (await call('POST', '/drive/v3/files', { fields: 'id' }, { name: 'Whiteboard', mimeType: FOLDER })).id;
    keep({ folder: id });
    return id;
  }
  async function upload(method, id, meta, text) {
    const path = '/upload/drive/v3/files' + (method === 'PATCH' ? '/' + encodeURIComponent(id) : '');
    const q = { fields: FIELDS, supportsAllDrives: true };
    const blob = new Blob([text], { type: FILE_MIME });
    if (blob.size > 4.5e6) {                   // väčšie súbory Drive prijíma len na dva kroky
      const r = await raw(method, path, { ...q, uploadType: 'resumable' }, JSON.stringify(meta),
        { 'Content-Type': 'application/json', 'X-Upload-Content-Type': FILE_MIME });
      return (await raw('PUT', r.headers.get('Location'), null, blob)).json();
    }
    const b = 'wb' + Math.random().toString(36).slice(2) + Date.now();
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
      `--${b}\r\nContent-Type: ${FILE_MIME}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return (await raw(method, path, { ...q, uploadType: 'multipart' }, body, { 'Content-Type': `multipart/related; boundary=${b}` })).json();
  }

  /* ── Synchronizácia ── */
  const fileName = name => name + '.' + FILE_EXT;
  const docName = name => name.replace(/\.(whiteboard|json)$/i, '') || 'Whiteboard';
  const info = f => ({
    account: acct.email, owned: !!f.ownedByMe, canEdit: !!(f.capabilities && f.capabilities.canEdit),
    canShare: !!(f.capabilities && f.capabilities.canShare), shared: !!f.shared,
    owner: f.owners && f.owners[0] ? f.owners[0].displayName || f.owners[0].emailAddress || '' : '',
  });
  const dirty = m => m.rev !== m.synced;
  const changed = id => Docs.changed(id);

  // Zmeny zo súboru na Drive do zariadenia
  async function pull(m, f) {
    if (f.md5Checksum !== m.md5 || (dirty(m) && !info(f).canEdit)) {
      const items = parseFile(await content(f.id));
      if (!items) return;                      // súbor niekto prepísal niečím iným, miestna kresba ostane
      const copy = await Store.replace(m.id, items,
        { ...info(f), md5: f.md5Checksum, updated: Date.parse(f.modifiedTime) || Date.now() }, copyName(m.name));
      if (copy) { await Docs.split(m.id, copy); toast(t('conflict')); }
    }
    await Store.patch(m.id, x => {
      Object.assign(x, info(f));
      if (!x.nameDirty || !x.canEdit) { x.name = docName(f.name); x.nameDirty = false; }
    });
    await changed(m.id);
  }
  // Zmeny zo zariadenia na Drive
  async function push(id) {
    const rec = await Store.get(id);
    if (!rec) return;
    const m = rec.meta;
    if (m.fileId && m.md5) {
      if (!m.canEdit) return;
      if (dirty(m)) {
        const f = await fileInfo(m.fileId);    // tesne pred odoslaním, či ju medzitým niekto nezmenil
        if (f.trashed) return;
        if (f.md5Checksum !== m.md5) return pull(m, f);
        done(m, await upload('PATCH', m.fileId, { name: fileName(m.name) }, toFile(rec.body.items)));
      } else if (m.nameDirty) done(m, await call('PATCH', `/drive/v3/files/${m.fileId}`, { fields: FIELDS, supportsAllDrives: true }, { name: fileName(m.name) }));
      return changed(id);
    }
    if (!m.rev) return;                        // prázdna, ešte nedotknutá kresba
    // ID sa pridelí vopred, takže opakovanie po výpadku nevytvorí druhý súbor.
    let fileId = m.fileId;
    if (!fileId) {
      fileId = (await call('GET', '/drive/v3/files/generateIds', { count: 1, space: 'drive' })).ids[0];
      await Store.patch(id, x => { x.fileId = fileId; x.account = acct.email; });
    }
    try {
      await done(m, await upload('POST', null, { id: fileId, name: fileName(m.name), mimeType: FILE_MIME, parents: [await folder()] }, toFile(rec.body.items)));
    } catch (e) {
      if (e.code !== 409) throw e;
      const f = await fileInfo(fileId);
      await Store.patch(id, x => Object.assign(x, info(f), { md5: f.md5Checksum }));   // odošle sa pri ďalšom kole
    }
    return changed(id);
    function done(m0, f) {
      return Store.patch(id, x => {
        Object.assign(x, info(f), { md5: f.md5Checksum, synced: m0.rev });
        if (x.name === m0.name) x.nameDirty = false;
      });
    }
  }
  async function dropRemote(m) {
    if (m.fileId && m.md5) {
      if (m.owned) {
        try { await call('PATCH', `/drive/v3/files/${m.fileId}`, { fields: 'id' }, { trashed: true }); }
        catch (e) { if (e.code !== 404) throw e; }
      } else writeJSON(HIDDEN, { ...readJSON(HIDDEN), [m.fileId]: 1 });
    }
    await Store.remove(m.id);
  }

  async function round(extra) {
    await Docs.flush();
    const remote = new Map((await listAll(`mimeType='${FILE_MIME}' and trashed=false`, FIELDS)).map(f => [f.id, f]));
    for (const id of extra) if (!remote.has(id)) {
      try { const f = await fileInfo(id); if (!f.trashed) remote.set(id, f); } catch (e) { if (e.code !== 404) throw e; }
    }
    const mine = m => m.fileId && m.account === acct.email;
    for (const m of (await Store.list()).filter(m => m.deleted && (!m.fileId || mine(m)))) { await dropRemote(m); remote.delete(m.fileId); }
    const metas = (await Store.list()).filter(m => !m.deleted);
    const hidden = readJSON(HIDDEN), known = new Set();
    // Chyba jednej kresby (napr. odobraté právo) nezastaví ostatné, hlási sa až na konci.
    let failed = null;
    const each = async (list, fn) => {
      for (const x of list) {
        try { await fn(x); }
        catch (e) {
          if (!(e instanceof ApiError) || ![400, 403, 404].includes(e.code) || /limit|quota/i.test(e.reason)) throw e;
          failed = failed || e;
        }
      }
    };
    await each(metas.filter(mine), async m => {
      known.add(m.fileId);
      if (!m.md5) return;                      // ešte neodoslaná
      let f = remote.get(m.fileId);
      if (!f) {                                // zoznam môže meškať, rozhodne až otázka na samotný súbor
        try { f = await fileInfo(m.fileId); } catch (e) { if (e.code !== 404) throw e; }
      }
      if (f && !f.trashed) return pull(m, f);
      // Zmazaná alebo odobratá. Neodoslané úpravy sa nestratia, ostanú ako nová kresba.
      if (dirty(m)) await Store.patch(m.id, x => { x.fileId = x.md5 = x.account = null; x.owned = x.canEdit = true; x.synced = -1; });
      else await Store.remove(m.id);
      await changed(m.id);
    });
    await each(remote.values(), async f => {
      if (known.has(f.id) || hidden[f.id]) return;
      const items = parseFile(await content(f.id));
      if (!items) { if (extra.includes(f.id)) toast(t('badFile')); return; }
      const when = Date.parse(f.modifiedTime) || Date.now();
      await Store.create(docName(f.name), { items }, { ...info(f), fileId: f.id, md5: f.md5Checksum, updated: when, created: when });
    });
    await each((await Store.list()).filter(m => !m.deleted && (!m.fileId || mine(m))), m => push(m.id));
    if (failed) throw failed;
  }

  let running = null, again = false;
  function sync(extra = []) {
    if (!acct.on || !Docs.ready) return Promise.resolve();
    if (running) {
      if (extra.length) return running.then(() => sync(extra));
      again = true; return running;
    }
    set('busy');
    running = (async () => {
      try {
        // Synchronizuje vždy len jedno okno.
        const work = () => round(extra);
        if (navigator.locks) await navigator.locks.request('whiteboard-sync', work); else await work();
        keep({ last: Date.now() });
        if (acct.on) set('idle');
      } catch (e) {
        if (!acct.on) set('off');
        else if (e.code === 401) set('expired');
        else if (e instanceof ApiError) set('error', e.reason === 'storageQuotaExceeded' ? t('driveFull') : `${t('driveError')} (${e.reason || e.code})`);
        else if (e instanceof TypeError || !navigator.onLine) set('offline');
        else { console.error(e); set('error', t('driveError')); }
      } finally { running = null; Docs.changed(null); }
      if (again) { again = false; if (status === 'idle') schedule(); }
    })();
    return running;
  }
  let timer = 0;
  const schedule = (ms = 3000) => { clearTimeout(timer); if (acct.on) timer = setTimeout(sync, ms); };
  const auto = () => { if (acct.on && !document.hidden && status !== 'expired') sync(); };
  if (available) {
    addEventListener('online', auto);
    document.addEventListener('visibilitychange', auto);
    setInterval(auto, 60000);
  }

  /* ── Zdieľanie: práva drží sám Drive ── */
  const perms = id => `/drive/v3/files/${encodeURIComponent(id)}/permissions`;
  const shareLink = id => (native ? 'https://radovargic.github.io/whiteboard/' : redirectUri()) + '?open=' + encodeURIComponent(id);
  const share = {
    link: shareLink,
    list: async id => (await call('GET', perms(id), { fields: 'permissions(id,type,role,emailAddress,displayName)', supportsAllDrives: true })).permissions,
    add: (id, email, role) => call('POST', perms(id), { sendNotificationEmail: true, emailMessage: `${t('shareMail')} ${shareLink(id)}`, supportsAllDrives: true },
      { type: 'user', role, emailAddress: email }),
    remove: (id, perm) => call('DELETE', `${perms(id)}/${encodeURIComponent(perm)}`, { supportsAllDrives: true }),
  };

  return { available, native, connect, disconnect, takeReturn, signedIn, sync, schedule, share,
    get on() { return !!acct.on; }, get email() { return acct.email || ''; }, get last() { return acct.last || 0; },
    get status() { return status; }, get error() { return errText; }, set onchange(f) { onChange = f; } };
})();
