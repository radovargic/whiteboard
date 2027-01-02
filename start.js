'use strict';

/* ───────── Štart ───────── */
const saved = load();
resize();
const ro = new ResizeObserver(es => resize(es[0]));
try { ro.observe(board, { box: 'device-pixel-content-box' }); } catch { ro.observe(board); }
addEventListener('resize', () => { if (window.devicePixelRatio !== k) resize(); });
initLang(); showZoom();
Docs.boot(saved);
