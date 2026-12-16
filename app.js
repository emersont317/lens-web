'use strict';
/*
 * Lens on the phone (milestone 7, docs/M7-plan.md). A Home Screen web app over the Lens folder in Dropbox, which Lens
 * on the PC keeps up to date:
 *   index.json        every capture: id, name, app, folder, taken, kind, w, h, bytes, pcBytes, seconds, file, thumb, original, text
 *                     and "docs": finished documents (id, title, kind pdf|html, name, exported, bytes, file)
 *   files/<id>.webp|mp4, thumbs/<id>.webp, originals/<id>.<ext>, docs/<id>.pdf|html
 *   requests/          the phone's asks ("original", "delete"); the PC acts on them and removes them
 *   inbox/             photos and videos sent from the phone; the PC moves them into its library
 * The phone never writes anything else, so it can't overwrite the PC's work.
 *
 * Data use: the grid loads only thumbnails (kept on the phone), a picture downloads when opened, a clip streams only
 * when played, and anything big (originals, sharing a clip) asks first unless that's switched off.
 */
const VERSION = '1.0';
const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const icon = (id) => `<svg><use href="#i-${id}"/></svg>`;
const BIG = 25 * 1024 * 1024;

const S = {
  items: [], docs: [], rev: null, updated: null,
  kind: 'all', folder: null, q: '',
  hidden: new Set(JSON.parse(localStorage.getItem('lens.hidden') || '[]')), // deleted here, until the PC's index drops them
  asked: new Set(JSON.parse(localStorage.getItem('lens.asked') || '[]')),   // originals asked for
  askBig: localStorage.getItem('lens.askBig') !== '0',
  open: -1, list: [],
};
const save = () => {
  localStorage.setItem('lens.hidden', JSON.stringify([...S.hidden]));
  localStorage.setItem('lens.asked', JSON.stringify([...S.asked]));
  localStorage.setItem('lens.askBig', S.askBig ? '1' : '0');
};

// ---------------------------------------------------------------- start

const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;

async function start() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  try { if (await Dropbox.completeRedirect()) toast('Connected'); }
  catch (e) { showWelcome(); toast(e.message); return; }
  if (!Dropbox.signedIn) { showWelcome(); return; }
  showLibrary();
}

function showWelcome() {
  $('#library').hidden = true; $('#welcome').hidden = false;
  $('#installHint').hidden = standalone() || !/iPhone|iPad/.test(navigator.userAgent);
}

$('#signIn').onclick = () => Dropbox.signIn();
$('#getCode').onclick = async () => window.open(await Dropbox.codeUrl(), '_blank');
$('#useCode').onclick = async () => {
  try { await Dropbox.useCode($('#codeBox').value); showLibrary(); }
  catch (e) { toast(e.message); }
};

function showLibrary() {
  $('#welcome').hidden = true; $('#library').hidden = false;
  const cached = localStorage.getItem('lens.index');
  if (cached) { try { useIndex(JSON.parse(cached), localStorage.getItem('lens.rev')); } catch { } }
  refresh(true);
}

// ---------------------------------------------------------------- the index

let refreshing = false;
/** Reloads index.json if it changed (one small request when it didn't). */
async function refresh(force) {
  if (refreshing || document.hidden || !Dropbox.signedIn) return;
  refreshing = true;
  try {
    let rev;
    try { rev = (await Dropbox.metadata('/index.json')).rev; }
    catch (e) {
      if (e.auth) throw e;
      if (e.notFound) { useIndex({ items: [] }, null); setStatus('Nothing yet. Lens on your PC sends your captures here.'); return; }
      throw e;
    }
    if (!force && rev === S.rev) { setStatus(''); return; }
    const idx = JSON.parse(await (await Dropbox.download('/index.json')).text());
    localStorage.setItem('lens.index', JSON.stringify(idx));
    localStorage.setItem('lens.rev', rev);
    useIndex(idx, rev);
    setStatus('');
  } catch (e) {
    if (e.auth) { showWelcome(); toast('Please connect Dropbox again'); return; }
    setStatus(navigator.onLine ? 'Couldn\'t reach Dropbox. Showing what was here last.' : 'Offline. Showing what was here last.');
  } finally { refreshing = false; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(() => refresh(), 15000);

function useIndex(idx, rev) {
  S.rev = rev; S.updated = idx.updated; S.cloudDays = idx.cloudDays;
  S.items = (idx.items || []).map((it) => ({ ...it, when: new Date(it.taken) }));
  S.docs = (idx.docs || []).map((d) => ({ ...d, when: new Date(d.exported) }));
  if (S.kind === 'doc' && !S.docs.length) S.kind = 'all';
  // Deletes the PC has carried out are gone from its index: stop remembering them.
  const ids = new Set(S.items.map((i) => i.id));
  for (const id of [...S.hidden]) if (!ids.has(id)) S.hidden.delete(id);
  for (const id of [...S.asked]) { const it = S.items.find((i) => i.id === id); if (!it || it.original) S.asked.delete(id); }
  save();
  buildChips(); render();
  if (S.open >= 0) refreshViewerButtons();
}

const setStatus = (t) => { $('#status').textContent = t; };

// ---------------------------------------------------------------- filters, search and grid

function buildChips() {
  const chips = $('#chips');
  chips.innerHTML = '';
  const chip = (label, on, fn) => { const b = el('button', 'chip' + (on ? ' on' : ''), label); b.onclick = fn; chips.append(b); };
  chip('All', S.kind === 'all', () => { S.kind = 'all'; buildChips(); render(); });
  chip('Screenshots', S.kind === 'image', () => { S.kind = 'image'; buildChips(); render(); });
  chip('Clips', S.kind === 'clip', () => { S.kind = 'clip'; buildChips(); render(); });
  if (S.docs.length) chip('Documents', S.kind === 'doc', () => { S.kind = 'doc'; S.folder = null; buildChips(); render(); });
  const folders = [...new Set(S.items.map((i) => i.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (folders.length) {
    chips.append(el('span', 'chip sep'));
    for (const f of folders) chip(f, S.folder === f, () => { S.folder = S.folder === f ? null : f; buildChips(); render(); });
  }
}

let qTimer = 0;
$('#q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => { S.q = $('#q').value.trim(); render(); }, 120); });

const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const dayName = (d) => {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const that = new Date(d); that.setHours(0, 0, 0, 0);
  const diff = Math.round((today - that) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
};

/** Every word typed must start a word somewhere in the name, app, folder, date or the text inside. */
function matches(it, words) {
  if (!words.length) return null;
  const hay = norm(`${it.name} ${it.app} ${it.folder} ${dayName(it.when)} ${it.when.toLocaleDateString()} ${it.text || ''}`);
  for (const w of words) if (!new RegExp('(^|[^\\p{L}\\p{N}])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u').test(hay)) return false;
  // An excerpt of the text around the first word, when that's where it matched.
  const text = it.text || '', i = norm(text).indexOf(words[0]);
  return i >= 0 ? (i > 20 ? '…' : '') + text.slice(Math.max(0, i - 20), i + 60).replace(/\s+/g, ' ') : '';
}

function render() {
  const words = norm(S.q).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (S.kind === 'doc') { renderDocs(words); return; }
  const list = [], snippets = new Map();
  for (const it of S.items) {
    if (S.hidden.has(it.id)) continue;
    if (S.kind !== 'all' && it.kind !== S.kind) continue;
    if (S.folder && it.folder !== S.folder) continue;
    const m = matches(it, words);
    if (m === false) continue;
    if (m) snippets.set(it.id, m);
    list.push(it);
  }
  S.list = list;
  const grid = $('#grid');
  grid.innerHTML = '';
  let day = null, tiles = null;
  list.forEach((it, n) => {
    const d = dayName(it.when);
    if (d !== day) { day = d; grid.append(el('div', 'day', d)); tiles = el('div', 'tiles'); grid.append(tiles); }
    const t = el('button', 'tile');
    const img = el('img');
    img.alt = '';
    img.dataset.thumb = it.thumb; img.dataset.key = `${it.thumb}?${it.bytes}`;
    t.append(img);
    if (it.kind === 'clip') t.append(el('span', 'dur', icon('play') + fmtSeconds(it.seconds)));
    if (snippets.get(it.id)) t.append(el('span', 'snip', escapeHtml(snippets.get(it.id))));
    t.onclick = () => openViewer(n);
    tiles.append(t);
    thumbObserver.observe(img);
  });
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.innerHTML = S.items.length
    ? '<b>Nothing found</b>Try fewer or different words.'
    : '<b>No captures yet</b>Captures from the last ' + (S.cloudDays || 90) + ' days appear here once Lens on your PC sends them.';
}

// ---------------------------------------------------------------- finished documents (PDFs and web pages made in Lens)

function renderDocs(words) {
  const grid = $('#grid');
  grid.innerHTML = '';
  const list = S.docs.filter((d) => words.every((w) => norm(`${d.title} ${d.name} ${dayName(d.when)}`).includes(w)));
  let day = null, box = null;
  for (const d of list) {
    const dn = dayName(d.when);
    if (dn !== day) { day = dn; grid.append(el('div', 'day', dn)); box = el('div', 'docs'); grid.append(box); }
    const b = el('button', 'doc');
    b.innerHTML = `<span class="dicon ${d.kind}">${d.kind === 'pdf' ? 'PDF' : 'WEB'}</span><span class="dtext"><b>${escapeHtml(d.title)}</b><small>${escapeHtml(d.name)} · ${fmtBytes(d.bytes)} · ${d.when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</small></span>`;
    b.onclick = () => openDoc(d);
    box.append(b);
  }
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (!list.length) empty.innerHTML = '<b>Nothing found</b>Try fewer or different words.';
}

/** A PDF opens in the phone's own PDF viewer; a web page opens inside the app (its pictures are built in). */
async function openDoc(d) {
  if (d.kind === 'pdf') {
    const win = window.open('', '_blank'); // opened now, while the tap still counts, or Safari blocks it
    try {
      const link = await Dropbox.tempLink('/' + d.file);
      if (win) win.location.href = link; else location.href = link;
    } catch (e) { win?.close(); toast(navigator.onLine ? 'Couldn\'t open it from Dropbox' : 'You\'re offline'); }
    return;
  }
  toast('Opening…');
  try {
    const html = await (await Dropbox.download('/' + d.file)).text();
    const v = $('#docView');
    $('#dvTitle').textContent = d.title;
    const f = $('#dvFrame');
    f.srcdoc = html;
    v.hidden = false;
    $('#dvShare').onclick = async () => {
      const file = new File([html], d.name, { type: 'text/html' });
      try { if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: d.title }); else toast('Sharing isn\'t available here'); }
      catch { }
    };
  } catch { toast(navigator.onLine ? 'Couldn\'t open it from Dropbox' : 'You\'re offline'); }
}
$('#dvClose').onclick = () => { $('#docView').hidden = true; $('#dvFrame').srcdoc = ''; };

const fmtSeconds = (s) => { s = Math.round(s || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const fmtBytes = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(b >= 1e8 ? 0 : 1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------------------------------------------------------- thumbnails (kept on the phone)

const thumbCache = 'caches' in window ? caches.open('lens-thumbs-v1') : null;
const thumbUrls = new Map();
let thumbQueue = [], thumbActive = 0;

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { thumbObserver.unobserve(e.target); thumbQueue.unshift(e.target); }
  pumpThumbs();
}, { rootMargin: '600px 0px' });

function pumpThumbs() {
  while (thumbActive < 6 && thumbQueue.length) {
    const img = thumbQueue.shift();
    if (!img.isConnected) continue;
    thumbActive++;
    thumbUrl(img.dataset.thumb, img.dataset.key)
      .then((url) => { img.src = url; img.onload = () => img.classList.add('in'); })
      .catch(() => { })
      .finally(() => { thumbActive--; pumpThumbs(); });
  }
}

async function thumbUrl(path, key) {
  if (thumbUrls.has(key)) return thumbUrls.get(key);
  const cache = thumbCache && await thumbCache;
  const req = new Request(location.origin + '/__thumb/' + encodeURIComponent(key));
  let blob = cache ? await (await cache.match(req))?.blob() : null;
  if (!blob) {
    blob = await Dropbox.download('/' + path);
    if (cache) await cache.put(req, new Response(blob, { headers: { 'Content-Type': 'image/webp' } }));
  }
  const url = URL.createObjectURL(blob);
  thumbUrls.set(key, url);
  return url;
}

// ---------------------------------------------------------------- viewer

const viewer = $('#viewer'), stage = $('#stage');
let media = null, zoom = { s: 1, x: 0, y: 0 };

function openViewer(n) {
  S.open = n;
  viewer.hidden = false;
  viewer.classList.remove('clean');
  $('#vInfo').hidden = true;
  showItem();
  history.pushState({ viewer: true }, '');
}

function closeViewer() {
  if (S.open < 0) return;
  S.open = -1;
  viewer.hidden = true;
  stage.innerHTML = ''; media = null;
  shareReady = null;
}
window.addEventListener('popstate', () => { if (S.open >= 0) closeViewer(); });
$('#vClose').onclick = () => history.back();

async function showItem() {
  const it = S.list[S.open];
  if (!it) { history.back(); return; }
  stage.innerHTML = '';
  zoom = { s: 1, x: 0, y: 0 };
  shareReady = null;
  $('#vApp').textContent = it.app || it.name;
  $('#vMeta').textContent = `${it.when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${it.when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}${it.folder ? ' · ' + it.folder : ''}`;
  $('#vInfo').innerHTML = info(it);
  refreshViewerButtons();
  const spin = el('div', 'spinner');
  if (it.kind === 'clip') {
    const v = el('video');
    v.controls = true; v.playsInline = true; v.preload = 'none';
    thumbUrl(it.thumb, `${it.thumb}?${it.bytes}`).then((u) => { v.poster = u; }).catch(() => { });
    stage.append(v);
    media = v;
    // Streams from Dropbox only when played: nothing downloads just for opening it.
    v.addEventListener('play', async function first() {
      v.removeEventListener('play', first);
      if (v.dataset.ready) return;
      v.pause();
      stage.append(spin);
      try { v.src = await Dropbox.tempLink('/' + it.file); v.dataset.ready = '1'; await v.play(); }
      catch (e) { toast('Couldn\'t load the clip'); }
      finally { spin.remove(); }
    });
    return;
  }
  const img = el('img');
  img.alt = '';
  stage.append(img, spin);
  media = img;
  try { img.src = await thumbUrl(it.thumb, `${it.thumb}?${it.bytes}`); } catch { }
  try {
    const link = await Dropbox.tempLink('/' + it.file);
    const full = new Image();
    full.onload = () => { if (S.list[S.open] === it) { img.src = link; spin.remove(); } };
    full.onerror = () => spin.remove();
    full.src = link;
  } catch { spin.remove(); toast('Couldn\'t load the picture'); }
}

function info(it) {
  const parts = [
    `<b>${escapeHtml(it.name)}</b>`,
    `${it.w} × ${it.h}${it.kind === 'clip' ? ' · ' + fmtSeconds(it.seconds) : ''} · phone copy ${fmtBytes(it.bytes)} · original ${fmtBytes(it.pcBytes)}`,
  ];
  if (it.text) parts.push(`<div class="text">${escapeHtml(it.text)}</div>`);
  return parts.join('<br>');
}

$('#vMore').onclick = () => { $('#vInfo').hidden = !$('#vInfo').hidden; };

function refreshViewerButtons() {
  const it = S.list[S.open];
  if (!it) return;
  const fresh = S.items.find((i) => i.id === it.id) || it;
  const orig = $('#vOrig');
  orig.classList.toggle('ready', !!fresh.original);
  orig.querySelector('span').textContent = fresh.original ? 'Original ✓' : S.asked.has(it.id) ? 'Asked…' : 'Original';
  $('#vShare').querySelector('span').textContent = shareReady ? 'Share now' : 'Share';
  $('#vShare').classList.toggle('ready', !!shareReady);
}

// Zoom and swipe: pinch or double-tap to zoom; when not zoomed, swipe sideways for the next one, down to close.
const pts = new Map();
let gesture = null, lastTap = 0, tapTimer = 0;
const applyZoom = () => { if (media && media.tagName === 'IMG') media.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`; };
function clampZoom() {
  const r = stage.getBoundingClientRect();
  zoom.s = Math.min(8, Math.max(1, zoom.s));
  zoom.x = Math.min(0, Math.max(r.width - r.width * zoom.s, zoom.x));
  zoom.y = Math.min(0, Math.max(r.height - r.height * zoom.s, zoom.y));
  if (zoom.s === 1) { zoom.x = 0; zoom.y = 0; }
}
stage.addEventListener('pointerdown', (e) => {
  if (media?.tagName === 'VIDEO') return;
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), s: zoom.s, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, x: zoom.x, y: zoom.y };
  } else gesture = { type: 'drag', x0: e.clientX, y0: e.clientY, zx: zoom.x, zy: zoom.y, t: Date.now() };
});
stage.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId) || !gesture) return;
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const r = stage.getBoundingClientRect();
  if (gesture.type === 'pinch' && pts.size === 2) {
    const [a, b] = [...pts.values()];
    const s = gesture.s * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d;
    const cx = gesture.cx - r.left, cy = gesture.cy - r.top;
    zoom.s = Math.min(8, Math.max(1, s));
    zoom.x = cx - (cx - gesture.x) * (zoom.s / gesture.s);
    zoom.y = cy - (cy - gesture.y) * (zoom.s / gesture.s);
    clampZoom(); applyZoom();
  } else if (gesture.type === 'drag') {
    const dx = e.clientX - gesture.x0, dy = e.clientY - gesture.y0;
    if (zoom.s > 1) { zoom.x = gesture.zx + dx; zoom.y = gesture.zy + dy; clampZoom(); applyZoom(); }
    else if (media) media.style.transform = Math.abs(dy) > Math.abs(dx) && dy > 0 ? `translateY(${dy}px)` : `translateX(${dx}px)`;
  }
});
function endPointer(e) {
  if (!pts.has(e.pointerId)) return;
  pts.delete(e.pointerId);
  if (!gesture) return;
  if (gesture.type === 'drag' && pts.size === 0) {
    const dx = e.clientX - gesture.x0, dy = e.clientY - gesture.y0, quick = Date.now() - gesture.t < 250;
    if (zoom.s === 1) {
      if (media) media.style.transform = '';
      if (dy > 110 && Math.abs(dy) > Math.abs(dx)) { history.back(); gesture = null; return; }
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy)) { step(dx < 0 ? 1 : -1); gesture = null; return; }
    }
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && quick) tap(e);
  }
  if (pts.size < 2 && gesture?.type === 'pinch') gesture = pts.size === 1 ? { type: 'drag', x0: [...pts.values()][0].x, y0: [...pts.values()][0].y, zx: zoom.x, zy: zoom.y, t: 0 } : null;
  else if (pts.size === 0) gesture = null;
}
stage.addEventListener('pointerup', endPointer);
stage.addEventListener('pointercancel', endPointer);

function tap(e) {
  const now = Date.now();
  if (now - lastTap < 300) {
    clearTimeout(tapTimer); lastTap = 0;
    const r = stage.getBoundingClientRect(), cx = e.clientX - r.left, cy = e.clientY - r.top;
    if (zoom.s > 1) zoom = { s: 1, x: 0, y: 0 };
    else { zoom.s = 2.5; zoom.x = cx - cx * 2.5; zoom.y = cy - cy * 2.5; clampZoom(); }
    if (media) media.style.transition = 'transform .2s';
    applyZoom();
    setTimeout(() => { if (media) media.style.transition = ''; }, 220);
    return;
  }
  lastTap = now;
  tapTimer = setTimeout(() => viewer.classList.toggle('clean'), 300);
}

function step(d) {
  const n = S.open + d;
  if (n < 0 || n >= S.list.length) return;
  S.open = n;
  showItem();
}

// ---------------------------------------------------------------- share, original, delete

/** Downloads first, then shares on a second tap: iPhone only shows the share sheet straight after a tap. */
let shareReady = null;
$('#vShare').onclick = async () => {
  const it = S.list[S.open];
  if (!it) return;
  if (shareReady && shareReady.id === it.id) { await doShare(shareReady.file); return; }
  const useOriginal = !!(S.items.find((i) => i.id === it.id) || it).original;
  const path = useOriginal ? it.original : it.file;
  const size = useOriginal ? it.pcBytes : it.bytes;
  if (size > BIG && S.askBig && !confirm(`Download ${fmtBytes(size)} to share it?`)) return;
  const btn = $('#vShare');
  btn.disabled = true; btn.querySelector('span').textContent = 'Getting…';
  try {
    const blob = await Dropbox.download('/' + path);
    const ext = path.slice(path.lastIndexOf('.'));
    const type = blob.type && blob.type !== 'application/octet-stream' ? blob.type : ext === '.mp4' ? 'video/mp4' : ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : 'image/webp';
    const file = new File([blob], it.name + ext, { type });
    shareReady = { id: it.id, file };
    try { await doShare(file); }                     // works if the tap still counts
    catch { refreshViewerButtons(); toast('Ready: tap Share now'); }
  } catch (e) { toast('Couldn\'t download it'); }
  finally { btn.disabled = false; refreshViewerButtons(); }
};

async function doShare(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); }
    catch (e) { if (e.name === 'NotAllowedError') throw e; } // AbortError: closed the sheet
    return;
  }
  // No share sheet (a desktop browser): download the file instead.
  const a = el('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

$('#vOrig').onclick = async () => {
  const it = S.list[S.open];
  if (!it) return;
  const fresh = S.items.find((i) => i.id === it.id) || it;
  if (fresh.original) {
    if (fresh.pcBytes > BIG && S.askBig && !confirm(`The original is ${fmtBytes(fresh.pcBytes)}. Open it?`)) return;
    try { window.open(await Dropbox.tempLink('/' + fresh.original), '_blank'); }
    catch { toast('Couldn\'t open the original'); }
    return;
  }
  if (S.asked.has(it.id)) { toast('Asked already. It arrives when Lens on your PC is on.'); return; }
  try {
    await sendRequest({ type: 'original', id: it.id });
    S.asked.add(it.id); save(); refreshViewerButtons();
    toast('Asked your PC for the original');
    pollSoon();
  } catch { toast('Couldn\'t reach Dropbox'); }
};

$('#vDel').onclick = async () => {
  const it = S.list[S.open];
  if (!it || !confirm('Delete the phone copy? It stays on your PC.')) return;
  try {
    await sendRequest({ type: 'delete', id: it.id });
    S.hidden.add(it.id); save();
    const n = S.open;
    render();
    if (!S.list.length) { history.back(); return; }
    S.open = Math.min(n, S.list.length - 1);
    showItem();
    toast('Deleted from your phone');
  } catch { toast('Couldn\'t reach Dropbox'); }
};

const sendRequest = (req) => Dropbox.upload(`/requests/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
  new Blob([JSON.stringify(req)], { type: 'application/json' }));

let pollTimer = 0;
function pollSoon() {
  clearInterval(pollTimer);
  let n = 0;
  pollTimer = setInterval(() => { refresh(); if (++n > 24 || !S.asked.size) clearInterval(pollTimer); }, 5000);
}

// ---------------------------------------------------------------- send to Lens (phone → PC)

// Two ways in: pick from Photos, or paste what was just copied (a screenshot copied from its preview, or from any app).
$('#sendBtn').onclick = () => {
  $('#sheetBody').innerHTML = `
    <h2>Send to your PC</h2>
    <div class="buttons" style="flex-direction:column;gap:10px">
      <button id="pickPhotos" class="primary big">Choose from Photos</button>
      <button id="pasteShot" class="quiet" style="height:52px">Paste a copied screenshot</button>
    </div>
    <p class="fine">They land in the From iPhone folder of Lens on your PC.</p>`;
  $('#sheet').hidden = false;
  $('#pickPhotos').onclick = () => { $('#sheet').hidden = true; $('#filePick').click(); };
  $('#pasteShot').onclick = async () => {
    $('#sheet').hidden = true;
    try {
      const files = [];
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/') || t.startsWith('video/'));
        if (!type) continue;
        const blob = await item.getType(type);
        files.push(new File([blob], `pasted.${type.split('/')[1].replace('jpeg', 'jpg')}`, { type, lastModified: Date.now() }));
      }
      if (files.length) send(files); else toast('Nothing to paste. Copy a screenshot first.');
    } catch { toast('Couldn\'t paste. Copy a screenshot, then tap Paste when iPhone asks.'); }
  };
};
$('#filePick').onchange = () => {
  const files = [...$('#filePick').files];
  $('#filePick').value = '';
  send(files);
};
async function send(files) {
  if (!files.length) return;
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > BIG && S.askBig && !confirm(`Send ${files.length} item${files.length === 1 ? '' : 's'} (${fmtBytes(total)})?`)) return;
  let done = 0, sent = 0;
  for (const f of files) {
    const name = `${new Date(f.lastModified || Date.now()).toISOString().replace(/[:.]/g, '-')}_${f.name.replace(/[^\w.\-]+/g, '_')}`;
    try {
      await Dropbox.upload('/inbox/' + name, f, (p) => setStatus(`Sending ${done + 1} of ${files.length}… ${Math.round(p * 100)}%`));
      sent++;
    } catch { /* counted below */ }
    done++;
  }
  setStatus('');
  toast(sent === files.length ? `Sent ${sent}. They'll be on your PC next time Lens runs.` : `Sent ${sent} of ${files.length}. Try the rest again.`);
}

// ---------------------------------------------------------------- settings

$('#settingsBtn').onclick = async () => {
  const body = $('#sheetBody');
  const lensBytes = S.items.reduce((n, i) => n + (i.bytes || 0), 0);
  body.innerHTML = `
    <h2>Lens</h2>
    <div class="line"><div>Dropbox<small id="acct">…</small></div></div>
    <div class="line" style="display:block"><div>Space<small id="space">…</small></div><div class="bar"><i id="spaceBar" style="width:0"></i></div></div>
    <div class="line"><div>Ask before big downloads<small>Originals and clips over 25 MB. iPhone web apps can't tell Wi-Fi from mobile data, so Lens asks instead.</small></div>
      <label class="switch"><input id="askBig" type="checkbox" ${S.askBig ? 'checked' : ''}><i></i></label></div>
    <div class="line"><div>iPhone screenshots to your PC<small>Send them automatically with an iPhone Shortcut, or by hand with the arrow button.</small></div>
      <a class="quiet" style="display:grid;place-items:center;text-decoration:none;white-space:nowrap" href="shortcut.html">Set up</a></div>
    <div class="line"><div>Key for the Shortcut<small>Only if Dropbox's folder doesn't show in the Files app (see the guide). It opens only Lens's folder; Disconnect cancels it.</small></div>
      <button id="copyKey" class="quiet" style="white-space:nowrap">Copy key</button></div>
    <div class="line"><div>On your phone<small>${S.items.length} captures from the last ${S.cloudDays || 90} days${S.updated ? ' · updated ' + new Date(S.updated).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''}</small></div></div>
    <div class="buttons"><button id="signOut" class="quiet">Disconnect</button><button id="closeSheet" class="primary">Done</button></div>
    <p class="fine">Lens ${VERSION}${standalone() ? '' : ' · tip: Share → Add to Home Screen'}</p>`;
  $('#sheet').hidden = false;
  $('#closeSheet').onclick = () => { $('#sheet').hidden = true; };
  $('#askBig').onchange = (e) => { S.askBig = e.target.checked; save(); };
  $('#copyKey').onclick = async () => {
    try { await navigator.clipboard.writeText(Dropbox.key || ''); toast('Key copied. Paste it into the Shortcut.'); }
    catch { toast('Couldn\'t copy. Try again.'); }
  };
  $('#signOut').onclick = async () => {
    if (!confirm('Disconnect Dropbox on this phone? Your captures stay in Dropbox and on your PC.')) return;
    await Dropbox.signOut();
    localStorage.removeItem('lens.index'); localStorage.removeItem('lens.rev');
    $('#sheet').hidden = true;
    showWelcome();
  };
  try {
    const [acct, space] = await Promise.all([Dropbox.account(), Dropbox.space()]);
    $('#acct').textContent = acct.email;
    const alloc = space.allocation?.allocated || 0;
    $('#space').textContent = `Lens uses ${fmtBytes(lensBytes)} · Dropbox ${fmtBytes(space.used)}${alloc ? ' of ' + fmtBytes(alloc) : ''}`;
    if (alloc) $('#spaceBar').style.width = Math.min(100, space.used / alloc * 100).toFixed(1) + '%';
  } catch { $('#acct').textContent = 'Couldn\'t reach Dropbox'; }
};
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') $('#sheet').hidden = true; });

// ---------------------------------------------------------------- toast

let toastTimer = 0;
function toast(t) {
  const e = $('#toast');
  e.textContent = t; e.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => e.classList.remove('show'), 2600);
}

start();
