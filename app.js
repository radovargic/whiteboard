'use strict';

const APP_VERSION = 'v3', APP_DATE = '2027-01-02';

/* ───────── Stav ───────── */
const COLORS = ['#1b1f24', '#d92d20', '#f07c00', '#16833b', '#1757d6', '#8b3fd1', '#8a929e'];  // názvy sú v i18n.js
const STORE = 'whiteboard.v1';
const ACCENT = '#0797c7';
const $ = id => document.getElementById(id);
const PHONE = matchMedia('(max-width: 720px), (max-height: 480px) and (pointer: coarse)');   // ako v style.css
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

const board = $('board'), overlay = $('overlay');
const bctx = board.getContext('2d', { alpha: false });
const octx = overlay.getContext('2d');

// Ťah je nemenný objekt {id, type, color, width, pts:[x0,y0,x1,y1,…]}.
// Úprava vždy vytvorí nový, takže história je len zoznam polí.
let items = [];
let undoStack = [], redoStack = [];
let lastTag = null, lastTagTime = 0;

/* Otvorená kresba. rev = posledná úprava, base = posledná úprava uložená v IndexedDB (store.js).
   id je null, kým sa úložisko neotvorí alebo ak v prehliadači nie je. */
let cur = { id: null, name: '', gen: 0, rev: 0, base: 0, readOnly: false };

let tool = 'pen', color = COLORS[0], width = 4, grid = false;
let selection = new Set();
// Pohľad: obrazovka = svet * zoom - pan. Súradnice sveta nemajú hranice.
let pan = { x: 0, y: 0 }, zoom = 1;
const ZOOM_MIN = .01, ZOOM_MAX = 64;
let k = 1;                 // zariadenie px / CSS px
let op = null;             // prebiehajúca akcia ukazovateľa
let hoverId = null;
let laser = { pos: null, trail: [] };
let spaceDown = false, penSeen = false;
const touches = new Map();

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const byId = id => items.find(i => i.id === id);
const selected = () => items.filter(i => selection.has(i.id));

/* ───────── Geometria ───────── */
const geomCache = new WeakMap();

function arrowHead(p, w) {
  const [x1, y1, x2, y2] = p;
  const len = Math.hypot(x2 - x1, y2 - y1);
  const h = Math.min(Math.max(16, w * 4), len * .7);
  const a = Math.atan2(y2 - y1, x2 - x1), s = .5;
  return [x2 - h * Math.cos(a - s), y2 - h * Math.sin(a - s), x2, y2,
          x2 - h * Math.cos(a + s), y2 - h * Math.sin(a + s)];
}

// Lomené čiary na testovanie zásahu a výpočet rozmerov.
function toLines(it) {
  const p = it.pts;
  if (it.type === 'arrow') return [p, arrowHead(p, it.width)];
  if (it.type === 'rect') return [[p[0], p[1], p[2], p[1], p[2], p[3], p[0], p[3], p[0], p[1]]];
  if (it.type === 'ellipse') {
    const cx = (p[0] + p[2]) / 2, cy = (p[1] + p[3]) / 2;
    const rx = Math.abs(p[2] - p[0]) / 2, ry = Math.abs(p[3] - p[1]) / 2, out = [];
    for (let i = 0; i <= 256; i++) {
      const a = i / 256 * Math.PI * 2;
      out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
    }
    return [out];
  }
  return [p];
}

function geom(it) {
  let g = geomCache.get(it);
  if (!g) {
    const lines = toLines(it);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const l of lines) for (let i = 0; i < l.length; i += 2) {
      x0 = Math.min(x0, l[i]); x1 = Math.max(x1, l[i]);
      y0 = Math.min(y0, l[i + 1]); y1 = Math.max(y1, l[i + 1]);
    }
    const r = it.width / 2 + 1;
    g = { lines, box: { x0: x0 - r, y0: y0 - r, x1: x1 + r, y1: y1 + r }, path: null, pathK: 0 };
    geomCache.set(it, g);
  }
  return g;
}

function unionBox(list) {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const it of list) {
    const c = geom(it).box;
    b.x0 = Math.min(b.x0, c.x0); b.y0 = Math.min(b.y0, c.y0);
    b.x1 = Math.max(b.x1, c.x1); b.y1 = Math.max(b.y1, c.y1);
  }
  return b;
}

function pointSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function segCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const o = (px, py, qx, qy, rx, ry) => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  return o(ax, ay, bx, by, cx, cy) * o(ax, ay, bx, by, dx, dy) < 0
      && o(cx, cy, dx, dy, ax, ay) * o(cx, cy, dx, dy, bx, by) < 0;
}
function segDist(ax, ay, bx, by, cx, cy, dx, dy) {
  if (segCross(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(pointSeg(ax, ay, cx, cy, dx, dy), pointSeg(bx, by, cx, cy, dx, dy),
                  pointSeg(cx, cy, ax, ay, bx, by), pointSeg(dx, dy, ax, ay, bx, by));
}
// Zavolá fn pre každú úsečku ťahu; skončí pri prvom true.
function someSeg(it, fn) {
  for (const l of geom(it).lines) {
    if (l.length === 2 && fn(l[0], l[1], l[0], l[1])) return true;
    for (let i = 0; i + 3 < l.length; i += 2) if (fn(l[i], l[i + 1], l[i + 2], l[i + 3])) return true;
  }
  return false;
}
function touchesPath(it, ax, ay, bx, by, tol) {
  const b = geom(it).box, r = it.width / 2 + tol;
  if (Math.max(ax, bx) < b.x0 - tol || Math.min(ax, bx) > b.x1 + tol ||
      Math.max(ay, by) < b.y0 - tol || Math.min(ay, by) > b.y1 + tol) return false;
  return someSeg(it, (x1, y1, x2, y2) => segDist(ax, ay, bx, by, x1, y1, x2, y2) <= r);
}
function touchesRect(it, x0, y0, x1, y1) {
  const b = geom(it).box;
  if (b.x1 < x0 || b.x0 > x1 || b.y1 < y0 || b.y0 > y1) return false;
  const inside = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  const r = it.width / 2;
  return someSeg(it, (ax, ay, bx, by) => inside(ax, ay) || inside(bx, by) ||
    segDist(ax, ay, bx, by, x0, y0, x1, y0) <= r || segDist(ax, ay, bx, by, x1, y0, x1, y1) <= r ||
    segDist(ax, ay, bx, by, x1, y1, x0, y1) <= r || segDist(ax, ay, bx, by, x0, y1, x0, y0) <= r);
}
function hitTest(p, tol) {
  for (let i = items.length - 1; i >= 0; i--)
    if (touchesPath(items[i], p.x, p.y, p.x, p.y, tol)) return items[i];
  return null;
}
function translate(it, dx, dy) {
  return { ...it, pts: it.pts.map((v, i) => v + (i % 2 ? dy : dx)) };
}

/* ───────── Vykresľovanie ───────── */
// Krivka prechádza presne cez každý nasnímaný bod (centripetálny Catmull-Rom),
// preto čiara neuhýba spod kurzora a po pustení tlačidla sa nezmení.
function penPath(path, p) {
  const n = p.length / 2;
  path.moveTo(p[0], p[1]);
  if (n === 1) { path.lineTo(p[0] + .01, p[1]); return; }
  if (n === 2) { path.lineTo(p[2], p[3]); return; }
  for (let i = 0; i < n - 1; i++) {
    const a = Math.max(0, i - 1) * 2, b = i * 2, c = b + 2, d = Math.min(n - 1, i + 2) * 2;
    const d1 = Math.hypot(p[b] - p[a], p[b + 1] - p[a + 1]);
    const d2 = Math.hypot(p[c] - p[b], p[c + 1] - p[b + 1]);
    const d3 = Math.hypot(p[d] - p[c], p[d + 1] - p[c + 1]);
    const s1 = Math.sqrt(d1), s2 = Math.sqrt(d2), s3 = Math.sqrt(d3);
    const ctl = (near, far, other, dn, sn) => sn
      ? (dn * other - d2 * far + (2 * dn + 3 * sn * s2 + d2) * near) / (3 * sn * (sn + s2)) : near;
    path.bezierCurveTo(
      ctl(p[b], p[a], p[c], d1, s1), ctl(p[b + 1], p[a + 1], p[c + 1], d1, s1),
      ctl(p[c], p[d], p[b], d3, s3), ctl(p[c + 1], p[d + 1], p[b + 1], d3, s3),
      p[c], p[c + 1]);
  }
}

function buildPath(it, scale) {
  const path = new Path2D();
  let p = it.pts;
  if (it.type === 'pen') { penPath(path, p); return path; }
  // Zvislé a vodorovné hrany sadnú presne na pixely obrazovky.
  if (it.type === 'rect' || p[0] === p[2] || p[1] === p[3]) p = p.map(v => Math.round(v * scale) / scale);
  if (it.type === 'rect') path.rect(p[0], p[1], p[2] - p[0], p[3] - p[1]);
  else if (it.type === 'ellipse') path.ellipse((p[0] + p[2]) / 2, (p[1] + p[3]) / 2,
    Math.abs(p[2] - p[0]) / 2, Math.abs(p[3] - p[1]) / 2, 0, 0, Math.PI * 2);
  else {
    path.moveTo(p[0], p[1]); path.lineTo(p[2], p[3]);
    if (it.type === 'arrow') {
      const h = arrowHead(p, it.width);
      path.moveTo(h[0], h[1]); path.lineTo(h[2], h[3]); path.lineTo(h[4], h[5]);
    }
  }
  return path;
}

// ox, oy sú celé pixely zariadenia. Nepárna hrúbka sa posunie na stred pixela, aby hrana nebola rozmazaná.
function drawItem(ctx, it, scale, ox, oy, halo = 0) {
  const g = geom(it), key = it.type === 'pen' || it.type === 'ellipse' ? 1 : scale;
  if (!g.path || g.pathK !== key) { g.path = buildPath(it, scale); g.pathK = key; }
  const path = g.path;
  const lw = Math.max(1, Math.round(it.width * scale));
  const half = lw % 2 ? .5 : 0;
  ctx.setTransform(scale, 0, 0, scale, ox + half, oy + half);
  ctx.lineCap = 'round';
  ctx.lineJoin = it.type === 'rect' ? 'miter' : 'round';
  if (halo) {
    ctx.save();
    ctx.globalAlpha = halo; ctx.strokeStyle = ACCENT; ctx.lineWidth = (lw + 8 * k) / scale;
    ctx.stroke(path);
    ctx.restore();
  }
  ctx.strokeStyle = it.color;
  ctx.lineWidth = lw / scale;
  ctx.stroke(path);
}

const origin = () => ({ x: -Math.round(pan.x * k), y: -Math.round(pan.y * k) });

function renderBoard() {
  const o = origin(), W = board.width, H = board.height, s = k * zoom, m = 8 / zoom;
  bctx.setTransform(1, 0, 0, 1, 0, 0);
  bctx.fillStyle = '#fff';
  bctx.fillRect(0, 0, W, H);
  if (grid) {
    let step = 24 * k * zoom;
    while (step < 14 * k) step *= 2;
    while (step > 56 * k) step /= 2;
    const t = Math.max(1, Math.floor(k));
    bctx.fillStyle = '#e3e7ed';
    for (let i = Math.ceil(-o.x / step), x; (x = Math.round(o.x + i * step)) < W; i++) bctx.fillRect(x, 0, t, H);
    for (let i = Math.ceil(-o.y / step), y; (y = Math.round(o.y + i * step)) < H; i++) bctx.fillRect(0, y, W, t);
  }
  const mv = op && op.kind === 'move' ? op : null;
  const view = { x0: -o.x / s, y0: -o.y / s, x1: (W - o.x) / s, y1: (H - o.y) / s };
  for (const it of items) {
    const sel = selection.has(it.id);
    const dx = mv && sel ? mv.dx : 0, dy = mv && sel ? mv.dy : 0;
    const b = geom(it).box;
    if (b.x1 + dx < view.x0 - m || b.x0 + dx > view.x1 + m || b.y1 + dy < view.y0 - m || b.y0 + dy > view.y1 + m) continue;
    bctx.globalAlpha = op && op.kind === 'erase' && op.ids.has(it.id) ? .18 : 1;
    drawItem(bctx, it, s, o.x + Math.round(dx * s), o.y + Math.round(dy * s),
      sel ? .38 : it.id === hoverId ? .2 : 0);
    bctx.globalAlpha = 1;
  }
}

function dashedBox(b, fill) {
  const o = origin(), s = k * zoom, t = Math.max(1, Math.round(k)), h = t % 2 / 2;
  const x = Math.round(b.x0 * s) + o.x + h, y = Math.round(b.y0 * s) + o.y + h;
  const w = Math.round((b.x1 - b.x0) * s), hh = Math.round((b.y1 - b.y0) * s);
  octx.setTransform(1, 0, 0, 1, 0, 0);
  if (fill) { octx.fillStyle = 'rgb(7 151 199 / .08)'; octx.fillRect(x, y, w, hh); }
  octx.strokeStyle = ACCENT; octx.lineWidth = t; octx.lineJoin = 'miter'; octx.lineCap = 'butt';
  octx.setLineDash(fill ? [] : [5 * k, 4 * k]);
  octx.strokeRect(x, y, w, hh);
  octx.setLineDash([]);
}

const LASER_MS = 1100;
function renderLaser(now) {
  laser.trail = laser.trail.filter(p => now - p.t < LASER_MS);
  const o = origin(), tr = laser.trail;
  const X = p => p.x * zoom + o.x / k, Y = p => p.y * zoom + o.y / k;
  octx.setTransform(k, 0, 0, k, 0, 0);
  octx.lineCap = 'round';
  for (const [col, w] of [['#ff2a1f', 7], ['#ffd2ce', 2.500]]) {
    octx.strokeStyle = col;
    for (let i = 1; i < tr.length; i++) {
      if (tr[i].start) continue;
      octx.lineWidth = Math.max(.1, w * (1 - (now - tr[i].t) / LASER_MS));
      octx.beginPath();
      octx.moveTo(X(tr[i - 1]), Y(tr[i - 1])); octx.lineTo(X(tr[i]), Y(tr[i]));
      octx.stroke();
    }
  }
  if (laser.pos && tool === 'laser') {
    const { x, y } = laser.pos;
    for (const [r, c] of [[13, 'rgb(255 42 31 / .22)'], [7, '#fff'], [5.500, '#ff2a1f']]) {
      octx.fillStyle = c; octx.beginPath(); octx.arc(x, y, r, 0, Math.PI * 2); octx.fill();
    }
  }
}

function renderOverlay(now) {
  octx.setTransform(1, 0, 0, 1, 0, 0);
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const o = origin();
  if (op && op.kind === 'draw') drawItem(octx, op.item, k * zoom, o.x, o.y);
  if (op && op.kind === 'marquee' && op.moved) dashedBox(op.box, true);
  const sel = selected();
  if (sel.length) {
    const b = unionBox(sel), p = 5 / zoom;
    const dx = op && op.kind === 'move' ? op.dx : 0, dy = op && op.kind === 'move' ? op.dy : 0;
    dashedBox({ x0: b.x0 - p + dx, y0: b.y0 - p + dy, x1: b.x1 + p + dx, y1: b.y1 + p + dy });
  }
  renderLaser(now);
}

let boardDirty = false, frame = 0;
function invalidate(withBoard) {
  boardDirty = boardDirty || !!withBoard;
  if (!frame) frame = requestAnimationFrame(paint);
}
function paint() {
  frame = 0;
  if (boardDirty) { boardDirty = false; renderBoard(); }
  renderOverlay(performance.now());
  placeMenu();
  if (laser.trail.length) invalidate();
}

function resize(entry) {
  const dpr = window.devicePixelRatio || 1;
  const box = entry && entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize[0];
  const w = box ? box.inlineSize : Math.round(board.clientWidth * dpr);
  const h = box ? box.blockSize : Math.round(board.clientHeight * dpr);
  if (!w || !h) return;
  if (board.width !== w || board.height !== h) {
    board.width = overlay.width = w; board.height = overlay.height = h;
  }
  k = dpr;
  renderBoard(); renderOverlay(performance.now()); placeMenu(); updateCursor();
}

/* ───────── História a ukladanie ───────── */
function commit(next, tag = null) {
  if (blocked()) return;
  const now = Date.now();
  // Súvislá zmena posuvníkom alebo šípkami je jeden krok späť.
  if (!(tag && tag === lastTag && now - lastTagTime < 900)) undoStack.push(items);
  if (undoStack.length > 300) undoStack.shift();
  lastTag = tag; lastTagTime = now;
  redoStack = [];
  setItems(next);
}
// Kresbu zdieľanú len na čítanie nemožno meniť, len si z nej spraviť kópiu.
function blocked() {
  if (cur.readOnly) toast(t('readOnly'));
  return cur.readOnly;
}
function setItems(next) {
  items = next; cur.rev++;
  const alive = new Set(items.map(i => i.id));
  selection = new Set([...selection].filter(id => alive.has(id)));
  if (!alive.has(hoverId)) hoverId = null;
  scheduleSave(); syncUI(); invalidate(true);
}
function undo() {
  if (op || !undoStack.length || blocked()) return;
  redoStack.push(items); lastTag = null; setItems(undoStack.pop());
}
function redo() {
  if (op || !redoStack.length || blocked()) return;
  undoStack.push(items); lastTag = null; setItems(redoStack.pop());
}

let saveTimer = 0, saveWarned = false;
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 400); }
// Otvorená kresba ide hneď do localStorage (stihne sa aj pri zatváraní) a všetky kresby do IndexedDB.
function saveNow() {
  clearTimeout(saveTimer);
  let ok = true;
  try {
    localStorage.setItem(STORE, JSON.stringify({ items, pan, zoom, tool, color, width, grid, docId: cur.id, rev: cur.rev, gen: cur.gen }, roundNum));
  } catch { ok = false; }
  return Docs.save().then(saved => {
    if (ok || saved || saveWarned) return;
    toast(t('noStorage')); saveWarned = true;
  });
}
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE));
    if (!s) return {};
    items = cleanItems(s.items);
    if (s.docId) Object.assign(cur, { id: s.docId, rev: s.rev, base: s.rev, gen: s.gen });
    setView(s);
    if (/^#[0-9a-f]{6}$/i.test(s.color)) color = s.color;
    if (s.width >= 1 && s.width <= 40) width = s.width;
    if (document.querySelector(`[data-tool="${s.tool}"]`)) tool = s.tool;
    grid = !!s.grid;
    return s;
  } catch { return {}; /* poškodené alebo nedostupné úložisko: začne sa s prázdnou plochou */ }
}
function setView(v) {
  const ok = v.pan && Number.isFinite(v.pan.x) && Number.isFinite(v.pan.y) && v.zoom >= ZOOM_MIN && v.zoom <= ZOOM_MAX;
  if (ok) { pan = { x: v.pan.x, y: v.pan.y }; zoom = v.zoom; }
  return ok;
}
// Zobrazí iný obsah (otvorená kresba alebo zmena z iného zariadenia). História patrí k pôvodnému obsahu.
function showItems(next, view) {
  items = next; undoStack = []; redoStack = []; lastTag = null; hoverId = null;
  const alive = new Set(items.map(i => i.id));
  selection = new Set([...selection].filter(id => alive.has(id)));
  if (view && !setView(view)) { pan = { x: 0, y: 0 }; zoom = 1; goHome(); }
  syncUI(); updateCursor(); showZoom(); invalidate(true);
}

/* ───────── Úpravy ───────── */
function deleteSelection() {
  if (op || !selection.size) return;
  commit(items.filter(i => !selection.has(i.id)));
}
function duplicateSelection() {
  if (op || !selection.size) return;
  const copies = selected().map(i => ({ ...translate(i, 16 / zoom, 16 / zoom), id: newId() }));
  commit([...items, ...copies]);
  selection = new Set(copies.map(i => i.id));
  syncUI(); invalidate(true);
}
function patchSelection(patch, tag) {
  if (selection.size) commit(items.map(i => selection.has(i.id) ? { ...i, ...patch } : i), tag);
}
function setColor(c) { color = c; patchSelection({ color: c }, 'color'); scheduleSave(); syncUI(); }
function setWidth(w) {
  width = Math.max(1, Math.min(40, w));
  patchSelection({ width }, 'width'); scheduleSave(); syncUI();
}
function setTool(t) {
  if (op) return;
  tool = t; hoverId = null; laser.pos = null;
  if (t !== 'select') selection.clear();
  scheduleSave(); syncUI(); invalidate(true);
}
function clearAll() {
  if (op || !items.length) return;
  commit([]);
  toast(t(PHONE.matches ? 'clearedTouch' : 'cleared').replace('⌘', isMac ? '⌘' : 'Ctrl+'));
}
// Bod (cx, cy) na obrazovke ostáva pri zmene mierky na mieste.
function zoomTo(z, cx = innerWidth / 2, cy = innerHeight / 2) {
  z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
  pan = { x: (pan.x + cx) * z / zoom - cx, y: (pan.y + cy) * z / zoom - cy };
  zoom = z;
  scheduleSave(); updateCursor(); showZoom(); invalidate(true);
}
function zoomStep(dir) {
  if (op) return;
  const e = Math.log2(zoom) * 2;               // dva kroky = dvojnásobok
  zoomTo(2 ** ((dir > 0 ? Math.floor(e + 1.001) : Math.ceil(e - 1.001)) / 2));
}
function showZoom() {
  const p = zoom * 100;
  $('zoomReset').textContent = `${p < 10 ? p.toFixed(1).replace('.', ',') : Math.round(p)} %`;
}
function goHome() {
  if (op) return;
  if (!items.length) { pan = { x: 0, y: 0 }; zoomTo(1, 0, 0); return; }
  const b = unionBox(items), top = $('actions').getBoundingClientRect().bottom + 16;
  const bottom = $('tools').getBoundingClientRect().top - 16;
  zoom = Math.max(ZOOM_MIN, Math.min(1, (innerWidth - 48) / (b.x1 - b.x0), Math.max(80, bottom - top) / (b.y1 - b.y0)));
  pan = { x: Math.round((b.x0 + b.x1) / 2 * zoom - innerWidth / 2), y: Math.round((b.y0 + b.y1) / 2 * zoom - (top + bottom) / 2) };
  scheduleSave(); updateCursor(); showZoom(); invalidate(true);
}

/* ───────── Ukazovateľ ───────── */
const screenPos = e => ({ x: e.clientX, y: e.clientY });
const world = e => { const o = origin(); return { x: (e.clientX - o.x / k) / zoom, y: (e.clientY - o.y / k) / zoom }; };
const snapDelta = v => Math.round(v * k * zoom) / (k * zoom);   // presun len o celé pixely, kresba ostane identická

function shapeEnd(type, a, p, shift) {
  if (!shift) return p;
  const dx = p.x - a.x, dy = p.y - a.y;
  if (type === 'rect' || type === 'ellipse') {
    const s = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: a.x + (dx < 0 ? -s : s), y: a.y + (dy < 0 ? -s : s) };
  }
  const q = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
  if (q % 4 === 0) return { x: p.x, y: a.y };
  if (q % 2 === 0) return { x: a.x, y: p.y };
  const s = (Math.abs(dx) + Math.abs(dy)) / 2;
  return { x: a.x + (dx < 0 ? -s : s), y: a.y + (dy < 0 ? -s : s) };
}

function cancelOp() {
  if (!op) return;
  op = null; syncUI(); invalidate(true);
}

function startPan(e) { op = { kind: 'pan', id: e.pointerId, sx: e.clientX, sy: e.clientY, px: pan.x, py: pan.y }; updateCursor(); }

board.addEventListener('pointerdown', e => {
  if (closePopups().menu) return;              // ťuknutie vedľa ponuky ju len zavrie
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) { cancelOp(); op = { kind: 'touchpan' }; syncUI(); return; }
  }
  if (op) return;
  if (e.pointerType === 'pen') penSeen = true;
  try { board.setPointerCapture(e.pointerId); } catch {}
  if (e.button === 1 || (e.button === 0 && spaceDown) || (e.pointerType === 'touch' && penSeen)) {
    e.preventDefault(); startPan(e); return;
  }
  const penEraser = e.pointerType === 'pen' && e.button === 5;
  if (e.button !== 0 && !penEraser) return;

  const p = world(e), tol = (e.pointerType === 'touch' ? 12 : 5) / zoom;
  const use = penEraser ? 'eraser' : tool;
  if (use !== 'laser' && use !== 'select' && blocked()) { startPan(e); return; }

  if (use === 'laser') {
    op = { kind: 'laser', id: e.pointerId };
    laser.pos = screenPos(e); laser.trail.push({ ...p, t: performance.now(), start: true });
  } else if (use === 'eraser') {
    op = { kind: 'erase', id: e.pointerId, last: p, ids: new Set(), tol };
    eraseTo(p);
  } else if (use === 'select') {
    startSelect(e, p, tol);
  } else {
    const pts = use === 'pen' ? [p.x, p.y] : [p.x, p.y, p.x, p.y];
    op = { kind: 'draw', id: e.pointerId, a: p, last: p, sx: e.clientX, sy: e.clientY,
           item: { id: newId(), type: use, color, width, pts } };
  }
  syncUI(); invalidate(true);
});

function startSelect(e, p, tol) {
  const hit = hitTest(p, tol), sel = selected();
  const add = e.shiftKey || e.metaKey || e.ctrlKey;
  hoverId = null;
  if (hit && add) {
    selection.has(hit.id) ? selection.delete(hit.id) : selection.add(hit.id);
    if (!selection.has(hit.id)) return;
  } else if (hit && !selection.has(hit.id)) selection = new Set([hit.id]);
  let inBox = false;
  if (!hit && !add && sel.length) {
    const b = unionBox(sel), m = 5 / zoom;
    inBox = p.x > b.x0 - m && p.x < b.x1 + m && p.y > b.y0 - m && p.y < b.y1 + m;
  }
  if (hit || inBox) op = { kind: 'move', id: e.pointerId, a: p, dx: 0, dy: 0, moved: false, deselect: inBox };
  else {
    if (!add) selection.clear();
    op = { kind: 'marquee', id: e.pointerId, a: p, moved: false, base: new Set(selection), box: null };
  }
}

function eraseTo(p) {
  for (const it of items)
    if (!op.ids.has(it.id) && touchesPath(it, op.last.x, op.last.y, p.x, p.y, op.tol)) op.ids.add(it.id);
  op.last = p;
}

function track(e) {
  const p = world(e);
  if (op.kind === 'pan') {
    pan = { x: op.px - (e.clientX - op.sx), y: op.py - (e.clientY - op.sy) };
    invalidate(true);
  } else if (op.kind === 'draw') {
    const it = op.item;
    let pts;
    if (it.type === 'pen') {
      // Všetky medzipolohy myši či pera, nielen jedna za snímku.
      const list = e.type === 'pointermove' && e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      pts = it.pts;
      for (const c of list.length ? list : [e]) {
        const q = world(c), n = pts.length;
        if (q.x !== pts[n - 2] || q.y !== pts[n - 1]) pts.push(q.x, q.y);
      }
    } else {
      op.last = p;
      const q = shapeEnd(it.type, op.a, p, e.shiftKey);
      pts = [op.a.x, op.a.y, q.x, q.y];
    }
    op.item = { ...it, pts };
    invalidate();
  } else if (op.kind === 'move') {
    const dx = p.x - op.a.x, dy = p.y - op.a.y;
    if (!op.moved && Math.hypot(dx, dy) * zoom < 3) return;
    if (!op.moved) { op.moved = true; updateCursor(); }
    op.dx = snapDelta(dx); op.dy = snapDelta(dy);
    invalidate(true);
  } else if (op.kind === 'marquee') {
    if (!op.moved && Math.hypot(p.x - op.a.x, p.y - op.a.y) * zoom < 3) return;
    op.moved = true;
    const b = op.box = { x0: Math.min(op.a.x, p.x), y0: Math.min(op.a.y, p.y), x1: Math.max(op.a.x, p.x), y1: Math.max(op.a.y, p.y) };
    selection = new Set(op.base);
    for (const it of items) if (touchesRect(it, b.x0, b.y0, b.x1, b.y1)) selection.add(it.id);
    invalidate(true);
  } else if (op.kind === 'erase') {
    const n = op.ids.size; eraseTo(p);
    if (op.ids.size !== n) invalidate(true);
  } else if (op.kind === 'laser') {
    laser.pos = screenPos(e); laser.trail.push({ ...p, t: performance.now() }); invalidate();
  }
}

board.addEventListener('pointermove', e => {
  if (touches.has(e.pointerId)) {
    const pair = () => {
      const [a, b] = [...touches.values()];
      return b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) } : null;
    };
    const before = pair();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const after = pair();
    if (op && op.kind === 'touchpan' && before && after) {
      pan = { x: pan.x - (after.x - before.x), y: pan.y - (after.y - before.y) };
      zoomTo(before.d > 10 ? zoom * after.d / before.d : zoom, after.x, after.y);
    }
  }
  if (op) { if (op.id === e.pointerId) track(e); return; }
  if (tool === 'laser') { laser.pos = screenPos(e); invalidate(); }
  if (tool === 'select' && e.pointerType !== 'touch') {
    const hit = hitTest(world(e), 5 / zoom), id = hit ? hit.id : null;
    if (id !== hoverId) { hoverId = id; updateCursor(); invalidate(true); }
  }
});

function finish(e) {
  if (touches.delete(e.pointerId) && op && op.kind === 'touchpan') {
    if (!touches.size) { op = null; scheduleSave(); syncUI(); }
    return;
  }
  if (!op || op.id !== e.pointerId) return;
  const cancelled = e.type === 'pointercancel';
  if (!cancelled) track(e);
  const done = op;
  op = null;
  if (done.kind === 'draw') {
    const p = done.item.pts;
    const real = done.item.type === 'pen' || Math.hypot(p[2] - p[0], p[3] - p[1]) * zoom >= 2;
    // Zrušený ťah (napr. gesto systému) sa zahodí len pri dotyku, perom alebo myšou nakreslené ostáva.
    if (real && !(cancelled && e.pointerType === 'touch')) commit([...items, done.item]);
  } else if (done.kind === 'move' && !cancelled) {
    if (done.moved) {
      if (done.dx || done.dy) commit(items.map(i => selection.has(i.id) ? translate(i, done.dx, done.dy) : i));
    } else if (done.deselect) selection.clear();
  } else if (done.kind === 'erase' && done.ids.size && !cancelled) {
    commit(items.filter(i => !done.ids.has(i.id)));
  } else if (done.kind === 'pan') scheduleSave();
  if (e.pointerType === 'touch') laser.pos = null;
  syncUI(); invalidate(true);
}
board.addEventListener('pointerup', finish);
board.addEventListener('pointercancel', finish);
board.addEventListener('pointerleave', () => {
  if (op) return;
  laser.pos = null;
  if (hoverId) hoverId = null;
  invalidate(true);
});
board.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
board.addEventListener('contextmenu', e => e.preventDefault());
board.addEventListener('wheel', e => {
  e.preventDefault();
  if (op) return;
  const u = e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? innerHeight : 1;
  if (e.ctrlKey || e.metaKey) {                // aj stiahnutie prstov na trackpade
    zoomTo(zoom * Math.exp(-Math.max(-25, Math.min(25, e.deltaY * u)) * .01), e.clientX, e.clientY);
    return;
  }
  const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY];
  pan = { x: pan.x + dx * u, y: pan.y + dy * u };
  scheduleSave(); invalidate(true);
}, { passive: false });

// Safari hlási stiahnutie prstov na trackpade vlastnými udalosťami.
let gestureZoom = 1;
addEventListener('gesturestart', e => { e.preventDefault(); gestureZoom = zoom; });
addEventListener('gesturechange', e => {
  e.preventDefault();
  if (!op && !touches.size) zoomTo(gestureZoom * e.scale, e.clientX, e.clientY);
});

/* ───────── Kurzor ───────── */
// Kurzor kreslí systém, takže nemešká, a ukazuje skutočnú hrúbku a farbu.
function brushCursor() {
  const shown = width * zoom, r = shown / 2, s = Math.max(32, Math.ceil(shown) + 6);
  if (s > 120) return 'crosshair';             // väčší kurzor prehliadače nezobrazia
  const s2 = s % 2 ? s + 1 : s, m = s2 / 2;
  let g = `<circle cx="${m}" cy="${m}" r="${Math.max(r, 1)}" fill="${color}" stroke="#fff" stroke-width="1"/>`;
  if (shown < 14) {
    const a = r + 4, b = a + 5;
    const d = `M${m - b} ${m}H${m - a}M${m + a} ${m}H${m + b}M${m} ${m - b}V${m - a}M${m} ${m + a}V${m + b}`;
    g = `<path d="${d}" stroke="#fff" stroke-width="3"/><path d="${d}" stroke="#22262e" stroke-width="1"/>` + g;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${s2}" height="${s2}">${g}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${m} ${m}, crosshair`;
}
const ERASER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="6" fill="#fff" fill-opacity=".7" stroke="#22262e" stroke-width="1.500"/></svg>')}") 12 12, cell`;

function updateCursor() {
  let c;
  if (op && (op.kind === 'pan' || op.kind === 'touchpan')) c = 'grabbing';
  else if (spaceDown) c = 'grab';
  else if (tool === 'select') c = (op && op.kind === 'move') || hoverId ? 'move' : 'default';
  else if (tool === 'eraser') c = ERASER_CURSOR;
  else if (tool === 'laser') c = 'none';
  else c = brushCursor();
  board.style.cursor = c;
}

/* ───────── Panely ───────── */
for (const c of COLORS) {
  const b = document.createElement('button');
  b.className = 'swatch'; b.dataset.color = c; b.style.setProperty('--c', c);
  b.append(document.createElement('i'));
  b.onclick = () => setColor(c);
  $('colors').append(b);
}
const custom = document.createElement('label');
custom.className = 'swatch custom';
custom.innerHTML = '<i></i><input type="color">';
custom.lastChild.oninput = e => setColor(e.target.value);
$('colors').append(custom);

const common = key => {
  const s = selected();
  return s.length && s.every(i => i[key] === s[0][key]) ? s[0][key] : null;
};
function syncUI() {
  document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
  // Pri označených ťahoch panel ukazuje ich vlastnosti.
  const c = selection.size ? common('color') : color;
  const w = selection.size ? common('width') : width;
  let known = false;
  document.querySelectorAll('[data-color]').forEach(b => {
    const on = b.dataset.color === c; known = known || on; b.setAttribute('aria-pressed', on);
  });
  custom.classList.toggle('on', !!c && !known);
  if (c && !known) custom.style.setProperty('--c', c);
  custom.lastChild.value = c || color;
  $('width').value = w || width;
  $('widthOut').textContent = w ? `${w} px` : t('mixed');
  $('styleBtn').style.setProperty('--c', c || color);
  $('styleBtn').style.setProperty('--w', Math.max(1.5, Math.min(13, (w || width) / 2)) + 'px');
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  $('copySel').disabled = !selection.size;
  $('clear').disabled = $('copy').disabled = $('save').disabled = $('saveSvg').disabled = !items.length;
  $('grid').setAttribute('aria-pressed', grid);
  updateCursor();
}
function placeMenu() {
  const m = $('selmenu'), sel = selected();
  const show = sel.length > 0 && !op;
  m.hidden = !show;
  if (!show) return;
  const b = unionBox(sel), o = origin(), w = m.offsetWidth, h = m.offsetHeight;
  const x0 = b.x0 * zoom + o.x / k, x1 = b.x1 * zoom + o.x / k, y0 = b.y0 * zoom + o.y / k, y1 = b.y1 * zoom + o.y / k;
  const ceil = $('actions').getBoundingClientRect().bottom + 8;
  const floor = $('tools').getBoundingClientRect().top - h - 8;
  let y = y0 - h - 14;
  if (y < ceil) y = y1 + 14;
  m.style.left = Math.round(Math.max(8, Math.min(innerWidth - w - 8, (x0 + x1 - w) / 2))) + 'px';
  m.style.top = Math.round(Math.max(ceil, Math.min(floor, y))) + 'px';
}
// Vysúvacie panely na telefóne: ponuka ⋯ a farba s hrúbkou.
function togglePopup(btn, panel) {
  const open = !$(panel).classList.contains('open');
  closePopups();
  $(panel).classList.toggle('open', open);
  $(btn).setAttribute('aria-expanded', open);
}
function closePopups() {
  const was = { menu: PHONE.matches && $('more').classList.contains('open') };
  for (const [b, p] of [['moreBtn', 'more'], ['styleBtn', 'style']]) {
    $(p).classList.remove('open'); $(b).setAttribute('aria-expanded', false);
  }
  return was;
}
$('moreBtn').onclick = () => togglePopup('moreBtn', 'more');
$('styleBtn').onclick = () => togglePopup('styleBtn', 'style');
$('more').addEventListener('click', e => { if (PHONE.matches && e.target.closest('button')) closePopups(); });
PHONE.addEventListener('change', closePopups);

let toastTimer = 0;
function toast(msg) {
  const el = $('toast');
  // Popover je vždy navrchu, aj nad otvoreným dialógom.
  if (el.showPopover) { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); }
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3200);
}

/* ───────── Export ───────── */
function renderPNG(list = items) {
  const b = unionBox(list), pad = 24;
  const w = Math.ceil(b.x1 - b.x0) + pad * 2, h = Math.ceil(b.y1 - b.y0) + pad * 2;
  // Bezpečná hranica veľkosti plátna naprieč prehliadačmi.
  const s = Math.min(Math.max(2, k), 8192 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  const ox = Math.round((pad - b.x0) * s), oy = Math.round((pad - b.y0) * s);
  for (const it of list) drawItem(ctx, it, s, ox, oy);
  return new Promise((ok, no) => c.toBlob(x => x ? ok(x) : no(new Error('toBlob')), 'image/png'));
}
// Každý ťah je samostatný vektorový objekt s rovnakou geometriou ako na ploche.
function renderSVG() {
  const n = v => String(Math.round(v * 1000) / 1000);
  const b = unionBox(items), pad = 24, w = b.x1 - b.x0 + pad * 2, h = b.y1 - b.y0 + pad * 2;
  const shapes = items.map(it => {
    const p = it.pts, style = `fill="none" stroke="${it.color}" stroke-width="${n(it.width)}" stroke-linecap="round" ` +
      `stroke-linejoin="${it.type === 'rect' ? 'miter' : 'round'}"`;
    if (it.type === 'line') return `<line x1="${n(p[0])}" y1="${n(p[1])}" x2="${n(p[2])}" y2="${n(p[3])}" ${style}/>`;
    if (it.type === 'rect') return `<rect x="${n(Math.min(p[0], p[2]))}" y="${n(Math.min(p[1], p[3]))}" ` +
      `width="${n(Math.abs(p[2] - p[0]))}" height="${n(Math.abs(p[3] - p[1]))}" ${style}/>`;
    if (it.type === 'ellipse') return `<ellipse cx="${n((p[0] + p[2]) / 2)}" cy="${n((p[1] + p[3]) / 2)}" ` +
      `rx="${n(Math.abs(p[2] - p[0]) / 2)}" ry="${n(Math.abs(p[3] - p[1]) / 2)}" ${style}/>`;
    let d = '';
    const add = c => (...a) => { d += c + a.map(n).join(' '); };
    const rec = { moveTo: add('M'), lineTo: add('L'), bezierCurveTo: add('C') };
    if (it.type === 'pen') penPath(rec, p);
    else {
      const a = arrowHead(p, it.width);
      rec.moveTo(p[0], p[1]); rec.lineTo(p[2], p[3]);
      rec.moveTo(a[0], a[1]); rec.lineTo(a[2], a[3]); rec.lineTo(a[4], a[5]);
    }
    return `<path d="${d}" ${style}/>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(h)}" ` +
    `viewBox="${n(b.x0 - pad)} ${n(b.y0 - pad)} ${n(w)} ${n(h)}">\n${shapes.join('\n')}\n</svg>\n`;
}
async function deliver(blob, ext, base) {
  const d = new Date(), z = n => String(n).padStart(2, '0');
  const name = base ? `${base.replace(/[\\/:*?"<>|]+/g, '-')}.${ext}` : `whiteboard-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}.${ext}`;
  // Na telefóne systémové zdieľanie: uložiť do Fotiek či Súborov alebo rovno poslať.
  if (matchMedia('(hover: none) and (pointer: coarse)').matches && navigator.canShare) {
    const data = { files: [new File([blob], name, { type: blob.type })] };
    if (navigator.canShare(data)) {
      try { await navigator.share(data); return; }
      catch (e) { if (e.name === 'AbortError') return; }
    }
  }
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function saveSVG() {
  if (items.length) deliver(new Blob([renderSVG()], { type: 'image/svg+xml' }), 'svg');
}
async function savePNG() {
  if (!items.length) return;
  try { await deliver(await renderPNG(), 'png'); }
  catch { toast(t('pngFail')); }
}
async function copyPNG(list = items, done = 'copied') {
  if (!list.length) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderPNG(list) })]);
    toast(t(done));
  } catch { toast(t('copyFail')); }
}
const copySelection = () => copyPNG(selected(), 'copiedSel');
async function toggleFull() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { toast(t('fullFail')); }
}
function toggleGrid() { grid = !grid; scheduleSave(); syncUI(); invalidate(true); }

/* ───────── Tlačidlá a klávesy ───────── */
// Klik myšou nesmie zobrať fokus, inak by medzerník stláčal tlačidlo.
document.querySelectorAll('.panel').forEach(p => p.addEventListener('mousedown', e => {
  if (e.target.closest('button')) e.preventDefault();
}));
document.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => setTool(b.dataset.tool));
$('width').oninput = e => setWidth(+e.target.value);
$('width').addEventListener('pointerup', e => e.target.blur());
Object.entries({ undo, redo, clear: clearAll, grid: toggleGrid, copy: copyPNG, copySel: copySelection, copySel2: copySelection, save: savePNG, saveSvg: saveSVG, full: toggleFull,
  zoomIn: () => zoomStep(1), zoomOut: () => zoomStep(-1), zoomReset: () => { if (!op) zoomTo(1); }, fit: goHome,
  dup: duplicateSelection, del: deleteSelection, help: () => $('helpDialog').showModal() })
  .forEach(([id, fn]) => $(id).onclick = () => fn());
$('helpClose').onclick = () => $('helpDialog').close();
document.querySelectorAll('dialog').forEach(d => d.addEventListener('click', e => { if (e.target === d) d.close(); }));

const TOOL_KEYS = { v: 'select', p: 'pen', l: 'line', a: 'arrow', r: 'rect', o: 'ellipse', e: 'eraser', k: 'laser' };

addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;
  const key = e.key.toLowerCase(), onControl = e.target instanceof Element && e.target.closest('button, input');
  if (e.metaKey || e.ctrlKey) {
    if (e.altKey) return;
    if (e.code === 'Digit0' || e.code === 'Numpad0') { e.preventDefault(); if (!op) zoomTo(1); return; }
    if ((key === '+' && e.code !== 'Digit1') || key === '=' || key === '-') { e.preventDefault(); zoomStep(key === '-' ? -1 : 1); return; }
    const fn = { z: e.shiftKey ? redo : undo, y: redo, s: e.shiftKey ? savePNG : saveSVG, c: selection.size ? copySelection : copyPNG, d: duplicateSelection,
      a: () => { if (op) return; setTool('select'); selection = new Set(items.map(i => i.id)); syncUI(); invalidate(true); } }[key];
    if (fn) { e.preventDefault(); fn(); }
    return;
  }
  if (e.altKey) return;
  if (key === 'shift' && op && op.kind === 'draw' && op.item.type !== 'pen') return reshape(true);
  if (e.code === 'Space') {
    if (onControl) return;
    e.preventDefault();
    if (!spaceDown) { spaceDown = true; updateCursor(); }
    return;
  }
  if (key === 'escape') {
    if (closePopups().menu) return;
    if (op) cancelOp(); else if (selection.size) { selection.clear(); syncUI(); invalidate(true); }
    return;
  }
  if (key === 'delete' || key === 'backspace') { e.preventDefault(); deleteSelection(); return; }
  if (key.startsWith('arrow')) {
    if (!selection.size || op || e.target === $('width')) return;
    e.preventDefault();
    const n = (e.shiftKey ? 10 : 1) / zoom;
    const dx = key === 'arrowleft' ? -n : key === 'arrowright' ? n : 0;
    const dy = key === 'arrowup' ? -n : key === 'arrowdown' ? n : 0;
    commit(items.map(i => selection.has(i.id) ? translate(i, dx, dy) : i), 'nudge');
    return;
  }
  if (op) return;
  // Číslice podľa polohy klávesu, aby fungovali aj na slovenskej klávesnici.
  const digit = /^(?:Digit|Numpad)([1-7])$/.exec(e.code);
  if (digit) { setColor(COLORS[digit[1] - 1]); return; }
  if (key === ',' || key === '[') setWidth((selection.size && common('width') || width) - 1);
  else if (key === '.' || key === ']') setWidth((selection.size && common('width') || width) + 1);
  else if (key === 'home') goHome();
  else if (key === '?') $('helpDialog').showModal();
  else if (e.repeat) return;
  else if (key === 'g') toggleGrid();
  else if (key === 'f') toggleFull();
  else if (TOOL_KEYS[key]) setTool(TOOL_KEYS[key]);
});
function reshape(shift) {
  const q = shapeEnd(op.item.type, op.a, op.last, shift);
  op.item = { ...op.item, pts: [op.a.x, op.a.y, q.x, q.y] };
  invalidate();
}
addEventListener('keyup', e => {
  if (e.code === 'Space') { spaceDown = false; updateCursor(); }
  if (e.key === 'Shift' && op && op.kind === 'draw' && op.item.type !== 'pen') reshape(false);
});
addEventListener('blur', () => { spaceDown = false; updateCursor(); });
addEventListener('pagehide', saveNow);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

/* ───────── Jazyk ───────── */
const LANG_STORE = 'whiteboard.lang';
let lang = 'en';
const t = key => I18N[lang][key];
const keyName = s => isMac ? s : s.replace('⇧⌘', 'Ctrl+Shift+').replace('⌘', 'Ctrl+');

function setLang(l) {
  lang = l;
  document.documentElement.lang = l;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const text = t(el.dataset.i18n);
    el.setAttribute('aria-label', text);
    if (el.classList.contains('btn')) el.dataset.tip = el.dataset.key ? `${text} (${keyName(el.dataset.key)})` : text;
    const lbl = el.querySelector('.lbl');
    if (lbl) lbl.textContent = text;
  });
  document.querySelectorAll('[data-color]').forEach((b, i) => {
    b.setAttribute('aria-label', t('colors')[i]); b.dataset.tip = `${t('colors')[i]} (${i + 1})`;
  });
  custom.dataset.tip = t('custom'); custom.lastChild.setAttribute('aria-label', t('custom'));
  const other = l === 'en' ? 'sk' : 'en', name = I18N[other].langName;
  $('lang').querySelector('.ico').textContent = other.toUpperCase();
  $('lang').querySelector('.lbl').textContent = name;
  $('lang').setAttribute('aria-label', name); $('lang').dataset.tip = name;
  $('helpTitle').textContent = t('help'); $('helpClose').textContent = t('close');
  for (const [id, rows] of [['helpMouse', t('mouse')], ['helpTouch', t('touch')]]) {
    $(id).replaceChildren(...rows.flatMap(([a, b]) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = keyName(a); dd.textContent = b;
      return [dt, dd];
    }));
  }
  $('privacy').textContent = t('privacy');
  Docs.render();
  $('version').textContent = `${APP_VERSION} · ${APP_DATE}`;
  syncUI();
}
$('lang').onclick = () => {
  setLang(lang === 'en' ? 'sk' : 'en');
  try { localStorage.setItem(LANG_STORE, lang); } catch {}
  if (location.search) history.replaceState(null, '', location.pathname);
};
function initLang() {
  const url = new URLSearchParams(location.search).get('lang');   // odkaz ?lang=sk
  let saved = null;
  try { saved = localStorage.getItem(LANG_STORE); } catch {}
  if (I18N[url]) { try { localStorage.setItem(LANG_STORE, url); } catch {} }
  setLang(I18N[url] ? url : I18N[saved] ? saved : 'en');
}

/* ───────── Aplikácia (PWA) ───────── */
let installEvent = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('install').hidden = false; });
addEventListener('appinstalled', () => { installEvent = null; $('install').hidden = true; });
$('install').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt(); await installEvent.userChoice;
  installEvent = null; $('install').hidden = true;
};
if ('serviceWorker' in navigator && /^http/.test(location.protocol))
  navigator.serviceWorker.register('sw.js').catch(() => {});
$('full').hidden = !document.fullscreenEnabled;  // iPhone celú obrazovku pre web nemá
