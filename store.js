'use strict';
/* Úložisko kresieb v zariadení (IndexedDB) a formát súboru .whiteboard.
   meta: {id, name, created, updated, rev, gen, synced, fileId, md5, account, …}, body: {id, items, pan, zoom}
   rev    – číslo poslednej úpravy; kresba čaká na odoslanie, kým rev !== synced
   gen    – zvýši sa, keď obsah nahradí verzia z Drive; kto upravoval starší obsah, dostane kópiu */
const FILE_EXT = 'whiteboard', FILE_MIME = 'application/vnd.radovargic.whiteboard+json';
const ITEM_TYPES = ['pen', 'line', 'arrow', 'rect', 'ellipse'];

const roundNum = (key, v) => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
// Súbor môže pochádzať od kohokoľvek, prejdú len úplné a platné ťahy.
function cleanItems(list) {
  const seen = new Set(), out = [];
  for (const i of Array.isArray(list) ? list : []) {
    if (!i || typeof i.id !== 'string' || !i.id || seen.has(i.id) || !ITEM_TYPES.includes(i.type) || !Array.isArray(i.pts) ||
        i.pts.length < (i.type === 'pen' ? 2 : 4) || i.pts.length % 2 || !i.pts.every(Number.isFinite) ||
        !(i.width > 0 && i.width <= 1000) || !/^#[0-9a-f]{6}$/i.test(i.color)) continue;
    seen.add(i.id);
    out.push({ id: i.id, type: i.type, color: i.color, width: i.width, pts: i.pts });
  }
  return out;
}
const toFile = items => JSON.stringify({ format: 'whiteboard', version: 1, items }, roundNum);
// Vráti ťahy, alebo null, ak to nie je kresba (alebo je z novšej verzie, ktorú by uloženie poškodilo).
function parseFile(text) {
  try {
    const d = JSON.parse(text);
    return d && d.format === 'whiteboard' && d.version === 1 && Array.isArray(d.items) ? cleanItems(d.items) : null;
  } catch { return null; }
}

const Store = (() => {
  let db = null;
  const uid = () => crypto.randomUUID ? crypto.randomUUID() : newId() + newId();
  const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });

  async function open() {
    const r = indexedDB.open('whiteboard', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('meta', { keyPath: 'id' });
      r.result.createObjectStore('body', { keyPath: 'id' });
    };
    db = await req(r);
    db.onversionchange = () => db.close();
  }
  // Jedna transakcia: fn dostane obe úložiská, výsledok platí až po jej zapísaní.
  async function tx(mode, fn) {
    const t = db.transaction(['meta', 'body'], mode);
    const done = new Promise((ok, no) => { t.oncomplete = ok; t.onabort = t.onerror = () => no(t.error || new Error('db')); });
    done.catch(() => {});
    try {
      const out = await fn(t.objectStore('meta'), t.objectStore('body'));
      await done;
      return out;
    } catch (e) { try { t.abort(); } catch {} throw e; }
  }
  const blank = (name, extra) => ({ id: uid(), name, created: Date.now(), updated: Date.now(), rev: 0, gen: 0, synced: 0, ...extra });
  const bodyOf = (id, b) => ({ id, items: b.items, pan: b.pan || null, zoom: b.zoom || 1 });
  // Kópia ide ako nová kresba bez väzby na súbor, číslovanie úprav pokračuje.
  const copyOf = (m, name) => ({ ...blank(name), rev: Math.max(1, m.rev), synced: -1 });

  return {
    open,
    list: () => tx('readonly', m => req(m.getAll())),
    get: id => tx('readonly', async (m, b) => {
      const meta = await req(m.get(id)), body = await req(b.get(id));
      return meta && body && !meta.deleted ? { meta, body } : null;
    }),
    create: (name, body, extra) => tx('readwrite', (m, b) => {
      const meta = blank(name, extra); m.put(meta); b.put(bodyOf(meta.id, body)); return meta;
    }),
    patch: (id, fn) => tx('readwrite', async m => {
      const meta = await req(m.get(id));
      if (!meta) return null;
      fn(meta); m.put(meta); return meta;
    }),
    remove: id => tx('readwrite', (m, b) => { m.delete(id); b.delete(id); }),
    /* Uloženie otvorenej kresby. base = posledná známa uložená úprava.
       Ak ju medzitým zmenilo iné okno alebo synchronizácia, uloží sa ako kópia a nič sa neprepíše. */
    save: ({ id, name, gen, base, rev }, body, copyName) => tx('readwrite', async (m, b) => {
      const meta = await req(m.get(id)), edited = rev !== base;
      const same = meta && !meta.deleted && meta.gen === gen && meta.rev === base;
      if (!edited) { if (same) b.put(bodyOf(id, body)); return { meta: same ? meta : null }; }
      if (same) {
        meta.rev = rev; meta.updated = Date.now();
        m.put(meta); b.put(bodyOf(id, body)); return { meta };
      }
      const copy = copyOf({ rev }, meta ? copyName : name);
      m.put(copy); b.put(bodyOf(copy.id, body));
      return { meta: copy, split: true };
    }),
    /* Obsah z Drive nahradí miestny. Ak bol miestny neodoslaný, najprv sa odloží ako kópia (vráti jej meta). */
    replace: (id, items, patch, copyName) => tx('readwrite', async (m, b) => {
      const meta = await req(m.get(id)), body = await req(b.get(id));
      if (!meta || meta.deleted) return null;
      let copy = null;
      if (meta.rev !== meta.synced && JSON.stringify(body.items, roundNum) !== JSON.stringify(items, roundNum)) {
        copy = copyOf(meta, copyName);
        m.put(copy); b.put(bodyOf(copy.id, body));
      }
      Object.assign(meta, patch, { gen: meta.gen + 1, synced: meta.rev });
      m.put(meta); b.put(bodyOf(id, { ...body, items }));
      return copy;
    }),
  };
})();
