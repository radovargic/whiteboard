'use strict';
/* Zoznam kresieb: otváranie, názvy, súbory a ovládanie synchronizácie (store.js, drive.js). */
function copyName(name) {
  const when = new Date().toLocaleString(lang === 'sk' ? 'sk-SK' : 'en-GB', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `${name} (${t('copyWord')} ${when})`;
}

const Docs = (() => {
  let ready = false, chain = Promise.resolve(), metas = [], openRow = null, pendingOpen = null, shareId = null;
  const channel = 'BroadcastChannel' in self ? new BroadcastChannel('whiteboard') : null;
  const tell = m => { if (channel) channel.postMessage(m); };
  const dialog = $('docsDialog');

  function adopt(m) {
    cur = { id: m.id, name: m.name, gen: m.gen, rev: m.rev, base: m.rev, readOnly: !!m.fileId && !!m.md5 && !m.canEdit };
    title();
  }
  const title = () => { document.title = cur.name ? `${cur.name} – Whiteboard` : 'Whiteboard'; };

  /* ── Ukladanie otvorenej kresby ── */
  function save() {
    if (!ready || !cur.id) return Promise.resolve(false);
    return chain = chain.then(async () => {
      const c = cur, rev = c.rev;
      const r = await Store.save({ id: c.id, name: c.name, gen: c.gen, base: c.base, rev }, { items, pan, zoom }, copyName(c.name));
      if (!r.meta) return true;                // len pohľad, a kresba sa medzitým zmenila inde
      if (r.split) { c.id = r.meta.id; c.gen = r.meta.gen; c.name = r.meta.name; c.readOnly = false; title(); toast(t('conflict')); }
      const edited = c.base !== rev;
      c.base = rev;
      if (edited) { tell({ id: c.id }); Drive.schedule(); refresh(); }
      return true;
    }).catch(e => { console.error(e); return false; });
  }
  async function flush() { saveNow(); await chain; }

  // Kresbu v úložisku zmenila synchronizácia alebo iné okno.
  async function reload() {
    await chain;
    if (op || cur.rev !== cur.base) return;    // práve sa kreslí; prípadný rozdiel vyrieši uloženie
    const c = cur, rec = await Store.get(c.id);
    if (c !== cur || op || cur.rev !== cur.base) return;
    if (!rec) return openLatest();
    const other = rec.meta.gen !== cur.gen || rec.meta.rev !== cur.rev;
    adopt(rec.meta);
    if (other) { showItems(cleanItems(rec.body.items)); saveNow(); }
  }
  async function changed(id, remote) {
    if (!remote) tell({ id });
    if (id && id === cur.id) await reload();
    await refresh();
  }
  // Neodoslané úpravy sa odložili do kópie. Kto ich má na obrazovke, pokračuje v nej.
  async function split(id, copy, remote) {
    if (!remote) tell({ id, copy });
    await chain;
    if (cur.id !== id) return;
    cur.id = copy.id; cur.gen = copy.gen; cur.name = copy.name; cur.base = copy.rev; cur.readOnly = false;
    cur.rev = Math.max(cur.rev, copy.rev);
    title(); saveNow();
  }
  if (channel) channel.onmessage = ({ data }) => { if (ready) data.copy ? split(data.id, data.copy, true) : changed(data.id, true); };

  /* ── Otváranie ── */
  const live = async () => (await Store.list()).filter(m => !m.deleted).sort((a, b) => b.updated - a.updated);
  async function leave() {
    await flush();
    const rec = await Store.get(cur.id);
    if (rec && !rec.meta.rev && !rec.meta.fileId) await Store.remove(cur.id);   // nedotknutá prázdna kresba
  }
  async function show(id) {
    const rec = await Store.get(id);
    if (!rec) return false;
    op = null; selection.clear();
    adopt(rec.meta); showItems(cleanItems(rec.body.items), rec.body);
    saveNow(); refresh();
    return true;
  }
  async function openDoc(id) { if (id !== cur.id) { await leave(); await show(id); } dialog.close(); }
  async function openLatest() {
    for (const m of await live()) if (m.id !== cur.id && await show(m.id)) return;
    await show((await Store.create(await freeName(), { items: [] })).id);
  }
  async function freeName() {
    const used = new Set((await live()).map(m => m.name));
    let n = 1;
    while (used.has(`${t('drawing')} ${n}`)) n++;
    return `${t('drawing')} ${n}`;
  }
  async function add(name, list = []) {
    await leave();
    const m = await Store.create(name || await freeName(), { items: list }, list.length ? { rev: 1 } : null);
    await show(m.id); dialog.close(); tell({ id: null }); Drive.schedule();
  }
  async function rename(m) {
    const name = (prompt(t('rename'), m.name) || '').trim().slice(0, 120);
    if (!name || name === m.name) return;
    await Store.patch(m.id, x => { x.name = name; x.nameDirty = true; });
    if (m.id === cur.id) { cur.name = name; title(); }
    changed(m.id); Drive.schedule();
  }
  async function duplicate(m) {
    await flush();
    const rec = await Store.get(m.id);
    if (rec) await add(copyName(rec.meta.name), cleanItems(rec.body.items));
  }
  async function remove(m) {
    const ask = !m.fileId ? 'askDelete' : m.owned ? 'askDeleteDrive' : 'askDeleteShared';
    if (!confirm(t(ask).replace('%', m.name))) return;
    if (m.id === cur.id) await flush();
    if (m.fileId) await Store.patch(m.id, x => { x.deleted = true; }); else await Store.remove(m.id);
    if (m.id === cur.id) await openLatest();
    changed(m.id); Drive.schedule(300);
  }
  async function exportFile(m) {
    await flush();
    const rec = await Store.get(m.id);
    if (rec) deliver(new Blob([toFile(rec.body.items)], { type: 'application/json' }), FILE_EXT, rec.meta.name);
  }
  $('docFile').onchange = async e => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      const list = parseFile(await f.text());
      if (list) await add(f.name.replace(/\.(whiteboard|json)$/i, '').normalize('NFC'), list); else toast(t('badFile'));
    }
  };

  /* ── Zoznam ── */
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const button = (text, fn, cls = 'act') => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.onclick = () => Promise.resolve(fn()).catch(e => { console.error(e); toast(t('failed')); });
    return b;
  };
  const date = ms => new Date(ms).toLocaleString(lang === 'sk' ? 'sk-SK' : 'en-GB', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  function place(m) {
    if (!Drive.on && !m.fileId) return '';
    if (!m.fileId || !m.md5) return t('waiting');
    if (Drive.on && m.account !== Drive.email) return `${t('otherAccount')} ${m.account}`;
    const who = m.owned ? (m.shared ? t('sharedOut') : t('onDrive')) : `${t('from')} ${m.owner}${m.canEdit ? '' : ` · ${t('viewOnly')}`}`;
    return m.rev !== m.synced || m.nameDirty ? `${who} · ${t('waiting')}` : who;
  }
  async function refresh() {
    if (!ready) return;
    metas = await live();
    render();
  }
  function render() {
    const s = Drive.status;
    $('docsBtn').dataset.sync = Drive.on ? s : '';
    if (!dialog.open) return;
    $('docsTitle').textContent = t('docs');
    $('docNew').textContent = t('docNew'); $('docImport').textContent = t('docImport'); $('docsClose').textContent = t('close');
    const focus = document.activeElement && document.activeElement.dataset.row;
    $('docList').replaceChildren(...metas.map(m => {
      const row = el('li', m.id === cur.id ? 'on' : ''), main = button('', () => openDoc(m.id), 'doc');
      main.append(el('b', '', m.name), el('small', '', [date(m.updated), place(m)].filter(Boolean).join(' · ')));
      if (m.id === cur.id) main.setAttribute('aria-current', 'true');
      const more = button('⋯', () => { openRow = openRow === m.id ? null : m.id; render(); }, 'dots');
      more.setAttribute('aria-label', `${t('more')}: ${m.name}`); more.setAttribute('aria-expanded', openRow === m.id); more.dataset.row = m.id;
      row.append(main, more);
      if (openRow === m.id) {
        const acts = el('div', 'acts'), viewOnly = m.fileId && m.md5 && !m.canEdit;
        if (Drive.on && m.md5 && m.canShare && m.account === Drive.email) acts.append(button(t('share'), () => openShare(m)));
        if (!viewOnly) acts.append(button(t('rename'), () => rename(m)));
        acts.append(button(t('dup'), () => duplicate(m)), button(t('docExport'), () => exportFile(m)), button(t('del'), () => remove(m), 'act danger'));
        row.append(acts);
      }
      return row;
    }));
    if (focus) { const b = [...$('docList').querySelectorAll('.dots')].find(x => x.dataset.row === focus); if (b) b.focus(); }
    renderDrive(s);
  }
  function renderDrive(s) {
    const box = $('driveBox');
    box.hidden = !Drive.available;
    if (!Drive.available) return;
    const acts = el('div', 'acts'), wait = !!pendingOpen;
    const text = wait ? t('openShared') : !Drive.on ? t('driveOff')
      : s === 'busy' ? t('syncing') : s === 'expired' ? t('expired') : s === 'offline' ? t('offline') : s === 'error' ? Drive.error
      : Drive.last ? `${t('synced')} ${date(Drive.last)}` : t('syncing');
    if (wait) acts.append(button(t('openSharedBtn'), () => go({ pick: true, fileId: pendingOpen }), 'act main'));
    if (!Drive.on) { if (!wait) acts.append(button(t('connect'), () => go({}), 'act main')); }
    else {
      if (s === 'expired') { if (!wait) acts.append(button(t('reconnect'), () => go({}), 'act main')); }
      else acts.append(button(t('syncNow'), () => Drive.sync()));
      if (!wait) acts.append(button(t('addShared'), () => go({ pick: true })));
      acts.append(button(t('disconnect'), () => confirm(t('askDisconnect')) && Drive.disconnect()));
    }
    box.replaceChildren(el('h2', '', 'Google Drive' + (Drive.on ? ` · ${Drive.email}` : '')), el('p', s === 'error' && !wait ? 'bad' : '', text), acts);
    if (!Drive.on) {
      const a = el('a', '', t('privacy'));
      a.href = $('privacy').href; a.target = '_blank'; a.rel = 'noopener';
      box.children[1].append(' ', a);
    }
  }
  // Web odchádza na stránku Googlu, preto musí byť všetko uložené.
  async function go(opts) {
    await flush();
    await Drive.connect(opts);
    if (Drive.native) await arrived(opts.fileId);
  }
  // Po výbere zdieľanej kresby ju hneď otvorí.
  async function arrived(fileId) {
    const m = fileId && (await live()).find(x => x.fileId === fileId);
    if (m) { pendingOpen = null; await openDoc(m.id); }
    await refresh();
  }

  /* ── Zdieľanie ── */
  async function openShare(m) {
    shareId = m.fileId;
    $('shareTitle').textContent = `${t('share')}: ${m.name}`;
    $('shareEmail').placeholder = t('shareEmail'); $('shareEmail').setAttribute('aria-label', t('shareEmail')); $('shareRole').setAttribute('aria-label', t('shareRole'));
    $('shareRole').options[0].textContent = t('canView'); $('shareRole').options[1].textContent = t('canEdit');
    $('shareAdd').textContent = t('share'); $('shareCopy').textContent = t('shareCopy'); $('shareClose').textContent = t('close');
    $('shareNote').textContent = t('shareNote');
    $('shareList').replaceChildren(el('li', '', '…'));
    $('shareDialog').showModal();
    await people();
  }
  async function people() {
    const id = shareId, list = await Drive.share.list(id);
    if (id !== shareId) return;
    $('shareList').replaceChildren(...list.map(p => {
      const row = el('li'), name = el('span', '', p.emailAddress || p.displayName || t('anyone'));
      row.append(name, el('small', '', t({ owner: 'owner', writer: 'canEdit' }[p.role] || 'canView')));
      if (p.role !== 'owner') row.append(button(t('unshare'), async () => { await Drive.share.remove(id, p.id); await people(); Drive.schedule(300); }));
      return row;
    }));
  }
  $('shareForm').onsubmit = async e => {
    e.preventDefault();
    const email = $('shareEmail').value.trim();
    if (!email) return;
    $('shareAdd').disabled = true;
    try {
      await Drive.share.add(shareId, email, $('shareRole').value);
      $('shareEmail').value = ''; toast(t('sharedOk')); await people(); Drive.schedule(300);
    } catch (err) { console.error(err); toast(t('shareFail')); }
    $('shareAdd').disabled = false;
  };
  $('shareCopy').onclick = async () => {
    try { await navigator.clipboard.writeText(Drive.share.link(shareId)); toast(t('linkCopied')); } catch { toast(t('failed')); }
  };
  $('shareClose').onclick = () => $('shareDialog').close();

  $('docsBtn').onclick = async () => { if (op) return; closePopups(); openRow = null; dialog.showModal(); render(); await flush(); await refresh(); };
  $('docsClose').onclick = () => dialog.close();
  $('docNew').onclick = () => add();
  $('docImport').onclick = () => $('docFile').click();
  Drive.onchange = () => render();

  /* ── Štart ── */
  // saved je obsah localStorage, ktorý je už na obrazovke. Kresba z verzie v2 ešte nemá docId.
  async function boot(saved) {
    const back = Drive.takeReturn(), q = new URLSearchParams(location.search);
    if (q.get('open') && Drive.available) { pendingOpen = q.get('open'); history.replaceState(null, '', location.pathname); }
    try { await Store.open(); }
    catch (e) { console.error(e); $('docsBtn').hidden = true; return; }   // ostane jedna kresba v localStorage ako doteraz
    const rec = saved.docId && await Store.get(saved.docId), typed = cur.rev - (saved.docId ? saved.rev : 0), before = cur.rev;   // typed: úpravy počas štartu
    ready = true;
    if (!rec) {
      const m = await Store.create(await freeName(), { items, pan, zoom }, items.length ? { rev: 1 } : null);
      const extra = cur.rev - before; adopt(m); cur.rev += extra;
    } else if (saved.rev > rec.meta.rev || typed) {
      // Posledné úpravy sa do IndexedDB nestihli uložiť.
      adopt(rec.meta); cur.gen = saved.gen; cur.rev = Math.max(saved.rev, rec.meta.rev) + typed;
    } else {
      adopt(rec.meta);
      if (rec.meta.rev !== saved.rev || rec.meta.gen !== saved.gen) showItems(cleanItems(rec.body.items));
    }
    await flush(); await refresh();
    if (!Drive.available) return;
    if (back && back.error) { if (back.error !== 'access_denied') toast(t('signInFail')); }
    else if (back) {
      dialog.showModal(); render();
      try { await arrived((await Drive.signedIn(back.picked))[0]); }
      catch (e) { console.error(e); toast(t('signInFail')); }
    } else if (pendingOpen) {
      if (Drive.on) { await Drive.sync(); await arrived(pendingOpen); }
      if (pendingOpen) { dialog.showModal(); render(); }
    } else Drive.sync();
  }

  return { get ready() { return ready; }, boot, save, flush, changed, split, render: () => render() };
})();
