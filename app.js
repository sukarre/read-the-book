import { extractFiles, docFromText, openPdf } from './extract.js';
import { Reader, getVoices, voiceScore, isNaturalVoice } from './reader.js';
import { isNative, NativeReader, getNativeVoices, openVoiceSettings } from './native.js';
import { joinSplitSentences } from './segment.js';

const $ = (id) => document.getElementById(id);

// UI language code -> Tesseract OCR language code
const LANGS = [
  ['en', 'English', 'eng'],
  ['hi', 'Hindi', 'hin'],
  ['te', 'Telugu', 'tel'],
  ['ta', 'Tamil', 'tam'],
  ['kn', 'Kannada', 'kan'],
  ['ml', 'Malayalam', 'mal'],
  ['mr', 'Marathi', 'mar'],
  ['bn', 'Bengali', 'ben'],
  ['gu', 'Gujarati', 'guj'],
  ['es', 'Spanish', 'spa'],
  ['fr', 'French', 'fra'],
  ['de', 'German', 'deu'],
];

// ---------- Storage ----------
const LS = { settings: 'rtb:settings', pos: 'rtb:pos' };
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } };
localStorage.removeItem('rtb:doc'); // old text-only format

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((res, rej) => {
    const r = indexedDB.open('read-the-book', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbPromise;
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const saveDoc = (doc) => idb('readwrite', (s) => s.put(doc, 'current')).catch((e) => console.warn('Could not save document', e));
const loadDoc = () => idb('readonly', (s) => s.get('current')).catch(() => null);
const clearDoc = () => idb('readwrite', (s) => s.delete('current')).catch(() => {});

const settings = Object.assign({ lang: 'en', voiceURI: null, rate: 0.95, pitch: 1, volume: 1, sleep: 0, view: 'page', autoOpenFig: false, figPlace: 'printed', readCaptions: false, sentencePause: 0.6, paraPause: 1.5, pageZoom: 1, textZoom: 1, figZoom: 1 }, lsGet(LS.settings, {}));
// Notes in the document: 'all' (every page), 'page' (only the current page's) or 'off'.
if (!['all', 'page', 'off'].includes(settings.notesMode)) settings.notesMode = settings.showNotes === false ? 'off' : 'all';
delete settings.showNotes;
const saveSettings = () => lsSet(LS.settings, settings);

// ---------- State ----------
let allVoices = [];
let doc = null;
let spans = [];          // text-view sentence spans
let pageEls = [];        // page-view page elements
let pageSentences = [];  // page index -> sentence indexes on it (for click-to-read)
let hlEls = [];
let lastIdx = -1;
let sentenceFigs = [];   // sentence index -> labels of figures it mentions
let sleepTimer = null;

const reader = new (isNative ? NativeReader : Reader)({
  onSentence: (i) => { measureSpeed(i); highlight(i); },
  onState: (playing) => {
    if (!playing) lastStart = null;
    $('playIcon').toggleAttribute('hidden', playing);
    $('pauseIcon').toggleAttribute('hidden', !playing);
    $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    if (playing) armSleepTimer(); else clearTimeout(sleepTimer);
  },
  onEnd: () => lsSet(LS.pos, 0),
  onVoiceNotice: (text) => toast(text),
});

// Short note at the top of the screen (voice switched because the internet is down, and so on).
let toastTimer = null;
function toast(text, ms = 6000) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------- Pauses and 10-second skips ----------
// Silence after each sentence: a short pause after a sentence, a longer one after a paragraph
// or heading. Long sentences split into chunks (segment.js) only get a breath between chunks.
// Figure captions are not read aloud (the figure button and links open the figure); their
// paragraph pause still marks the place. A setting turns caption reading back on.
function computeSkip(d) {
  const skip = new Array(d.sentences.length).fill(false);
  if (settings.readCaptions) return skip;
  for (const b of d.blocks || []) if (b.type === 'p' && b.tag === 'caption') for (const i of b.s) skip[i] = true;
  return skip;
}

function computeGaps(d) {
  const sent = Math.round(settings.sentencePause * 1000);
  const para = Math.round(settings.paraPause * 1000);
  const ends = /[.!?…।]["'”’»)\]]*$/;
  const gaps = d.sentences.map((t) => (ends.test(t) ? sent : Math.min(sent, 150)));
  for (const b of d.blocks || []) if (b.type === 'p' && b.s.length) gaps[b.s[b.s.length - 1]] = Math.max(para, sent);
  return gaps;
}

// The speech engines can't seek by time, so a skip is converted to characters using the
// measured speaking speed (characters per second at 1x), refined while reading.
let charsPerSec = 14;
let lastStart = null; // { i, t, from }: when sentence i started playing, and from which character
function measureSpeed(i) {
  if (!reader.playing || !doc) { lastStart = null; return; }
  if (lastStart?.i === i) return;
  const now = performance.now();
  if (lastStart && i === lastStart.i + 1) {
    const chars = doc.sentences[lastStart.i].length - lastStart.from;
    const secs = (now - lastStart.t - (reader.gaps[lastStart.i] ?? 0)) / 1000;
    const cps = chars / secs / reader.rate;
    if (chars >= 40 && secs > 1 && cps > 6 && cps < 40) charsPerSec = charsPerSec * 0.8 + cps * 0.2;
  }
  lastStart = { i, t: now, from: reader.offset || 0 };
}

function skipSeconds(sec) {
  if (!doc?.sentences.length) return;
  const S = doc.sentences;
  const perSec = charsPerSec * reader.rate;
  const gapChars = (k) => ((reader.gaps[k] ?? 0) / 1000) * perSec;
  const len = (k) => (reader.skip[k] ? 0 : S[k].length); // captions are not read, so take no time
  let i = reader.index;
  let o = Math.min(reader.offset || 0, S[i].length);
  // Voices that report no word positions: estimate how far into the sentence we are.
  if (reader.playing && lastStart?.i === i && o <= lastStart.from) {
    o = Math.min(S[i].length, lastStart.from + ((performance.now() - lastStart.t) / 1000) * perSec);
  }
  let need = Math.abs(sec) * perSec;
  if (sec > 0) {
    for (;;) {
      const left = len(i) - o;
      if (need < left) { o += need; break; }
      if (i >= S.length - 1) { o = 0; break; } // past the end: start of the last sentence
      need -= left + gapChars(i);
      i++; o = 0;
      if (need <= 0) break;
    }
  } else {
    for (;;) {
      if (need <= o) { o -= need; break; }
      if (i === 0) { o = 0; break; }
      need -= o + gapChars(i - 1);
      i--; o = len(i);
      if (need <= 0) { i++; o = 0; break; }
    }
  }
  // Don't land on a caption: move on to the text after it (or before it, going back).
  if (reader.skip[i]) {
    let k = i;
    while (k < S.length - 1 && reader.skip[k]) k++;
    if (reader.skip[k] || sec < 0) { k = i; while (k > 0 && reader.skip[k]) k--; }
    i = k; o = 0;
  }
  o = Math.floor(o);
  while (o > 0 && !/\s/.test(S[i][o - 1])) o--; // start of the word
  if (o >= S[i].length - 1) o = 0;
  lastStart = null;
  reader.seekTo(i, o);
  if (!reader.playing) scrollToSentence(i, 'smooth');
}

function applyPauses() {
  $('sentPauseVal').textContent = Number(settings.sentencePause).toFixed(1) + ' s';
  $('paraPauseVal').textContent = Number(settings.paraPause).toFixed(1) + ' s';
  if (doc) reader.setGaps(computeGaps(doc), computeSkip(doc));
}

// ---------- Rendering original pages ----------
const pdfCache = new Map();
const getPdf = (src) => {
  if (!pdfCache.has(src)) pdfCache.set(src, openPdf(doc.sources[src]));
  return pdfCache.get(src);
};

/** Render page `pi` of the current document so that it is `pxWidth` device pixels wide. */
async function renderPage(pi, pxWidth) {
  const info = doc.pages[pi];
  if (info.blob) {
    const bmp = await createImageBitmap(info.blob);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    return c;
  }
  const pdf = await getPdf(info.src);
  const page = await pdf.getPage(info.n);
  // Sharp up to ~3000 px wide (deep zoom); beyond that memory use outweighs the gain.
  const scale = Math.min(3000, pxWidth) / info.w;
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return c;
}

const dpr = () => Math.min(2, window.devicePixelRatio || 1);

// Load visible pages/figures, free the ones far off-screen (a 300-page book would otherwise use gigabytes).
const lazy = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const el = e.target;
    if (e.isIntersecting) el._load?.();
    else el._unload?.();
  }
}, { rootMargin: '1500px 0px' });

function makeLazy(el, draw) {
  let state = '';
  el._load = async () => {
    if (state || !el.clientWidth) return; // hidden (other view): load when it is shown
    state = 'loading';
    try {
      const canvas = await draw();
      if (state !== 'loading') { canvas.width = canvas.height = 0; return; }
      el.querySelector('canvas')?.remove();
      el.prepend(canvas);
      el.classList.remove('lazy');
      state = 'loaded';
    } catch (err) {
      console.warn('Render failed', err);
      state = '';
    }
  };
  el._refresh = () => { if (state === 'loaded') { state = ''; el._load(); } };
  el._unload = () => {
    const c = el.querySelector('canvas');
    if (c) { c.width = c.height = 0; c.remove(); }
    state = '';
  };
  lazy.observe(el);
}

/** Crop a PDF figure out of its rendered page, exactly as printed, `cssWidth` CSS pixels wide. */
async function renderFigure(block, cssWidth) {
  const [fx, fy, fw, fh] = block.rect;
  const page = await renderPage(block.page, (cssWidth * dpr()) / fw);
  const c = document.createElement('canvas');
  c.width = Math.round(fw * page.width);
  c.height = Math.round(fh * page.height);
  c.getContext('2d').drawImage(page, fx * page.width, fy * page.height, c.width, c.height, 0, 0, c.width, c.height);
  page.width = page.height = 0;
  c.style.width = '100%';
  return c;
}

// ---------- Figure links and side panel ----------
let figByLabel = new Map();
const FIG_MENTION = /\b(Fig(?:ure)?s?\.?|Exhibits?|Charts?)\s+(\d+(?:\.\d+)*)((?:\s*(?:,|and|&|–|-|to)\s*\d+(?:\.\d+)*)*)/gi;

/** Write text into el, turning "Figure 3.1" (and "Figures 3.1 and 3.2") into links to known figures. */
function appendWithFigureLinks(el, text) {
  let last = 0;
  for (const m of text.matchAll(FIG_MENTION)) {
    const full = m[0];
    const parts = [...full.matchAll(/\d+(?:\.\d+)*/g)].map((x) => [x.index, x.index + x[0].length, x[0]]);
    if (!parts.some((q) => figByLabel.has(q[2]))) continue;
    el.append(text.slice(last, m.index));
    let off = 0;
    parts.forEach(([start, end, n], k) => {
      const from = k === 0 ? 0 : start; // the first link includes the word "Figure"
      el.append(full.slice(off, from));
      const t = full.slice(from, end);
      if (figByLabel.has(n)) {
        const link = document.createElement('a');
        link.href = '#';
        link.className = 'figlink';
        link.dataset.label = n;
        link.textContent = t;
        link.title = 'Show figure ' + n;
        el.append(link);
      } else {
        el.append(t);
      }
      off = end;
    });
    el.append(full.slice(off));
    last = m.index + full.length;
  }
  el.append(text.slice(last));
}

/** Labels of known figures mentioned in `text` ("Figures 3.1 and 3.2" -> ['3.1', '3.2']). */
function mentionedFigures(text) {
  const out = [];
  for (const m of text.matchAll(FIG_MENTION)) {
    for (const x of m[0].matchAll(/\d+(?:\.\d+)*/g)) if (figByLabel.has(x[0]) && !out.includes(x[0])) out.push(x[0]);
  }
  return out;
}

let panelFig = null;
async function openFigure(block) {
  if (!block) return;
  showNotesPanel(false);
  panelFig = block;
  const body = $('figBody');
  body.textContent = '';
  $('figTitle').textContent = block.label ? 'Figure ' + block.label : 'Figure';
  $('figCaption').textContent = block.caption || '';
  $('figGoto').hidden = block.page === undefined || !hasPageView();
  if (block.page !== undefined) {
    const lbl = doc.pages[block.page].label;
    // Short label so the zoom buttons fit beside it on phones; the tooltip says it in full.
    $('figGoto').textContent = lbl.startsWith('photo') ? lbl[0].toUpperCase() + lbl.slice(1) : 'Page ' + lbl;
    $('figGoto').title = lbl.startsWith('photo') ? 'Show on ' + lbl : 'Go to page ' + lbl;
  }
  document.body.classList.add('panel-open');
  $('figPanel').hidden = false;
  markOpenChip();
  if (block.src) {
    const img = document.createElement('img');
    img.src = block.src;
    img.alt = block.alt || 'Figure';
    body.appendChild(img);
  } else {
    // The whole page the figure is on, exactly as printed, with the figure outlined.
    body.textContent = 'Loading…';
    const canvas = await renderPage(block.page, figPaneWidth() * dpr());
    if (panelFig !== block) { canvas.width = canvas.height = 0; return; }
    body.textContent = '';
    const wrap = document.createElement('div');
    wrap.className = 'fig-page';
    canvas.style.width = '100%';
    wrap.appendChild(canvas);
    if (block.rect) {
      const [x, y, w, h] = block.rect;
      const box = document.createElement('div');
      box.className = 'fig-mark';
      Object.assign(box.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' });
      wrap.appendChild(box);
    }
    body.appendChild(wrap);
    // Bring the figure into view inside the pane.
    if (block.rect) body.scrollTop = Math.max(0, block.rect[1] * wrap.clientHeight - 16);
  }
}

function figPaneWidth() {
  return Math.max(300, $('figBody').clientWidth - 2 || 480) * getZoom('fig');
}

/** Redraw the open figure's page at the current zoom (sharp instead of stretched). */
let figRedraw = 0;
async function redrawFigure() {
  const block = panelFig;
  const old = $('figBody').querySelector('.fig-page canvas');
  if (!block || block.src || !old) return;
  const id = ++figRedraw;
  const canvas = await renderPage(block.page, figPaneWidth() * dpr());
  if (id !== figRedraw || panelFig !== block || !old.isConnected) { canvas.width = canvas.height = 0; return; }
  canvas.style.width = '100%';
  old.replaceWith(canvas);
  old.width = old.height = 0;
}

function closeFigure() {
  panelFig = null;
  markOpenChip();
  $('figPanel').hidden = true;
  document.body.classList.remove('panel-open');
  const c = $('figBody').querySelector('canvas');
  if (c) c.width = c.height = 0;
  $('figBody').textContent = '';
}

function gotoFigurePage(block) {
  if (block.page === undefined) return;
  settings.view = 'page';
  saveSettings();
  applyView();
  requestAnimationFrame(() => {
    const el = pageEls[block.page];
    if (!el) return;
    const y = window.scrollY + el.getBoundingClientRect().top + block.rect[1] * el.clientHeight - 90;
    window.scrollTo({ top: Math.max(0, y), behavior: 'auto' });
  });
}

// ---------- Building the views ----------
function buildTextView() {
  const container = $('docText');
  container.textContent = '';
  figByLabel = new Map();
  for (const b of doc.blocks) if (b.type === 'fig' && b.label && !figByLabel.has(b.label)) figByLabel.set(b.label, b);
  spans = new Array(doc.sentences.length);
  sentenceFigs = new Array(doc.sentences.length);
  // Which figures each sentence mentions (captions excluded), and the first paragraph mentioning each.
  const firstMention = new Map();
  doc.blocks.forEach((b, bi) => {
    if (b.type !== 'p' || b.tag === 'caption') return;
    for (const i of b.s) {
      const labels = mentionedFigures(doc.sentences[i]);
      if (labels.length) sentenceFigs[i] = labels;
      for (const l of labels) if (!firstMention.has(l)) firstMention.set(l, bi);
    }
  });
  // Optional: show each figure right after the paragraph that first mentions it.
  let order = doc.blocks;
  if (settings.figPlace === 'mention') {
    const after = new Map();
    const moved = new Set();
    for (const b of doc.blocks) {
      const bi = b.type === 'fig' && b.label ? firstMention.get(b.label) : undefined;
      if (bi === undefined) continue;
      moved.add(b);
      if (!after.has(bi)) after.set(bi, []);
      after.get(bi).push(b);
    }
    order = [];
    doc.blocks.forEach((b, bi) => {
      if (!moved.has(b)) order.push(b);
      for (const f of after.get(bi) || []) order.push(f);
    });
  }
  let lastPage = null;
  pageMarks = [];
  for (const block of order) {
    if (block.type === 'p' && block.page !== undefined && block.page !== lastPage && doc.pages.length > 1) {
      const mark = document.createElement('div');
      mark.className = 'page-mark';
      mark.textContent = doc.pages[block.page].label.startsWith('photo') ? doc.pages[block.page].label : 'page ' + doc.pages[block.page].label;
      container.appendChild(mark);
      pageMarks[block.page] ??= mark;
      lastPage = block.page;
    }
    if (block.type === 'p') {
      const p = document.createElement('p');
      if (block.tag) p.className = block.tag;
      for (const i of block.s) {
        const span = document.createElement('span');
        span.className = 's';
        span.dataset.i = i;
        if (block.tag === 'caption') span.textContent = doc.sentences[i] + ' ';
        else appendWithFigureLinks(span, doc.sentences[i] + ' ');
        p.appendChild(span);
        spans[i] = span;
      }
      container.appendChild(p);
    } else if (block.type === 'fig') {
      const fig = document.createElement('figure');
      fig.dataset.fig = doc.blocks.indexOf(block);
      fig.title = 'Open figure' + (block.label ? ' ' + block.label : '');
      if (block.src) {
        const img = document.createElement('img');
        img.src = block.src;
        img.alt = block.alt || 'Figure';
        img.loading = 'lazy';
        fig.appendChild(img);
      } else {
        const info = doc.pages[block.page];
        const [, , fw, fh] = block.rect;
        fig.classList.add('lazy');
        // Sized by CSS (the view may be hidden now, so nothing can be measured yet).
        fig.style.width = `min(100%, ${Math.round(fw * info.w * 2.2)}px)`;
        fig.style.marginLeft = fig.style.marginRight = 'auto';
        fig.style.aspectRatio = `${fw * info.w} / ${fh * info.h}`;
        makeLazy(fig, () => renderFigure(block, Math.max(200, fig.clientWidth)));
      }
      container.appendChild(fig);
    }
  }
}

function buildPageView() {
  const container = $('pageView');
  container.textContent = '';
  pageEls = [];
  pageSentences = doc.pages.map(() => []);
  doc.boxes.forEach((bx, i) => bx?.forEach((g) => pageSentences[g.p]?.push(i)));
  doc.pages.forEach((info, pi) => {
    const el = document.createElement('div');
    el.className = 'page';
    el.style.aspectRatio = `${info.w} / ${info.h}`;
    el.dataset.p = pi;
    const num = document.createElement('span');
    num.className = 'page-num';
    num.textContent = info.label;
    el.appendChild(num);
    makeLazy(el, () => renderPage(pi, el.clientWidth * dpr()));
    container.appendChild(el);
    pageEls.push(el);
  });
}

function hasPageView() { return !!doc?.pages?.length; }
function activeView() { return hasPageView() && settings.view === 'page' ? 'page' : 'text'; }

function applyView() {
  const view = activeView();
  $('docText').hidden = view !== 'text';
  $('pageView').hidden = view !== 'page';
  $('viewBtn').hidden = !hasPageView();
  // The button shows the view it switches to.
  const next = view === 'page' ? 'Text view' : 'Page view';
  $('viewBtn').title = next;
  $('viewBtn').setAttribute('aria-label', next);
  showZoom();
  $('viewIcon').innerHTML = view === 'page'
    ? '<path d="M3 5h18v2H3zm0 4h18v2H3zm0 4h18v2H3zm0 4h12v2H3z"/>'
    : '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm4 18H6V4h7v5h5v11z"/>';
  // Hidden elements never report as visible, so nudge lazy loading after switching.
  requestAnimationFrame(() => {
    if (lastIdx >= 0) scrollToSentence(lastIdx, 'auto', true);
  });
}

// ---------- Zoom (page view, text view and the figure pane each keep their own) ----------
const ZOOM_STEPS = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const ZOOM_RANGE = { page: [0.5, 4], text: [0.6, 2.5], fig: [0.5, 4] };
const ZOOM_KEY = { page: 'pageZoom', text: 'textZoom', fig: 'figZoom' };
const getZoom = (which) => Number(settings[ZOOM_KEY[which]]) || 1;

/** The thing under (x, y) in the document and where in it that point is, to keep it in place while zooming. */
function docAnchor(x, y) {
  for (const dy of [0, -40, 40, -100, 100]) {
    const el = document.elementFromPoint(x, y + dy)?.closest('.page, .doc-text .s, .doc-text figure, .doc-text p, .page-mark');
    if (!el || el.closest('.fig-panel, .player, .zoom-pill')) continue;
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    return { el, x, y, fx: (x - r.left) / (r.width || 1), fy: (y - r.top) / r.height };
  }
  return null;
}
function restoreAnchor(a) {
  if (!a?.el.isConnected) return;
  const r = a.el.getBoundingClientRect();
  window.scrollBy(0, r.top + a.fy * r.height - a.y);
  if (a.el.classList.contains('page')) $('pageView').scrollLeft += r.left + a.fx * r.width - a.x;
}
function docCenter() {
  const m = document.querySelector('main').getBoundingClientRect();
  return [m.left + m.width / 2, window.innerHeight * 0.4];
}

let zoomTimer = 0;
/** Set a zoom level. (x, y) is the screen point that should stay still (pointer or pinch centre). */
function setZoom(which, z, x, y) {
  const [lo, hi] = ZOOM_RANGE[which];
  z = Math.round(Math.min(hi, Math.max(lo, z)) * 100) / 100;
  if (z === getZoom(which)) return;
  if (which === 'fig') {
    const b = $('figBody');
    const r = b.getBoundingClientRect();
    if (x === undefined) [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
    const px = (b.scrollLeft + x - r.left) / (b.scrollWidth || 1);
    const py = (b.scrollTop + y - r.top) / (b.scrollHeight || 1);
    settings.figZoom = z;
    applyZoom();
    b.scrollLeft = px * b.scrollWidth - (x - r.left);
    b.scrollTop = py * b.scrollHeight - (y - r.top);
  } else {
    if (x === undefined) [x, y] = docCenter();
    const a = docAnchor(x, y);
    settings[ZOOM_KEY[which]] = z;
    applyZoom();
    restoreAnchor(a);
  }
  // Once the zooming stops: save, and redraw the pages sharply at their new size.
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => {
    saveSettings();
    if (which === 'page') for (const el of pageEls) el._refresh?.();
    if (which === 'fig') redrawFigure();
  }, 300);
}
function stepZoom(which, dir) {
  const z = getZoom(which);
  const next = dir > 0 ? ZOOM_STEPS.find((s) => s > z + 0.001) : [...ZOOM_STEPS].reverse().find((s) => s < z - 0.001);
  setZoom(which, dir === 0 ? 1 : next ?? z);
}
function applyZoom() {
  const root = document.documentElement.style;
  root.setProperty('--pz', getZoom('page'));
  root.setProperty('--tz', getZoom('text'));
  root.setProperty('--fz', getZoom('fig'));
  // Zoomed-in pages may use the whole window width, not just the reading column.
  document.body.classList.toggle('page-wide', activeView() === 'page' && getZoom('page') > 1);
  showZoom();
}
function showZoom() {
  const set = (id, which) => {
    const z = getZoom(which);
    const [lo, hi] = ZOOM_RANGE[which];
    const el = $(id);
    el.querySelector('.z-val').textContent = Math.round(z * 100) + '%';
    el.querySelector('.z-out').disabled = z <= lo;
    el.querySelector('.z-in').disabled = z >= hi;
  };
  set('docZoom', doc ? activeView() : 'text');
  set('figZoom', 'fig');
}

/** Two-finger pinch on `el` zooms `which()` (the browser's own page zoom stays off). */
function pinchZoom(el, which) {
  let start = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const mid = (t) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) start = { d: dist(e.touches), z: getZoom(which()), w: which() };
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!start || e.touches.length !== 2) return;
    e.preventDefault();
    const [x, y] = mid(e.touches);
    setZoom(start.w, start.z * dist(e.touches) / start.d, x, y);
  }, { passive: false });
  el.addEventListener('touchend', (e) => { if (e.touches.length < 2) start = null; });
}

function bindZoom() {
  const wire = (id, which) => {
    const el = $(id);
    el.querySelector('.z-out').addEventListener('click', () => stepZoom(which(), -1));
    el.querySelector('.z-in').addEventListener('click', () => stepZoom(which(), 1));
    el.querySelector('.z-val').addEventListener('click', () => stepZoom(which(), 0));
  };
  wire('docZoom', activeView);
  wire('figZoom', () => 'fig');
  pinchZoom($('docSection'), activeView);
  pinchZoom($('figBody'), () => 'fig');
  // Ctrl + mouse wheel (and touchpad pinch, which arrives as Ctrl + wheel).
  window.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !doc) return;
    e.preventDefault();
    if (e.target.closest?.('#notesPanel')) return;
    const which = e.target.closest?.('#figPanel') ? 'fig' : activeView();
    setZoom(which, getZoom(which) * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  // Ctrl + / Ctrl - / Ctrl 0 zoom the document (or the figure, while the mouse is over it).
  let overFig = false;
  $('figPanel').addEventListener('pointerenter', () => { overFig = true; });
  $('figPanel').addEventListener('pointerleave', () => { overFig = false; });
  document.addEventListener('keydown', (e) => {
    if (!doc || !(e.ctrlKey || e.metaKey)) return;
    const dir = { '=': 1, '+': 1, '-': -1, '_': -1, '0': 0 }[e.key];
    if (dir === undefined) return;
    e.preventDefault();
    stepZoom(overFig && panelFig ? 'fig' : activeView(), dir);
  });
  applyZoom();
}

// ---------- Hold and drag to scroll (mouse; touch screens already do this) ----------
/**
 * Holding the mouse button on `area` and moving scrolls it like a touch screen, with a little glide
 * on release. A real drag never counts as a click, so it does not jump the reading position.
 * scrollY / scrollX: functions that scroll by (dy) / (dx) and return nothing.
 */
function dragScroll(area, scrollY, scrollX) {
  let drag = null;
  let glide = 0;
  area.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea, .zoom-pill')) return;
    cancelAnimationFrame(glide);
    drag = { x: e.clientX, y: e.clientY, moved: false, vx: 0, vy: 0, t: performance.now(), id: e.pointerId };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 6) return; // a small wobble is still a click
      drag.moved = true;
      document.body.classList.add('dragging');
      getSelection()?.removeAllRanges();
    }
    const now = performance.now();
    const dt = Math.max(1, now - drag.t);
    drag.vx = 0.8 * (-dx / dt) + 0.2 * drag.vx;
    drag.vy = 0.8 * (-dy / dt) + 0.2 * drag.vy;
    drag.t = now;
    drag.x = e.clientX;
    drag.y = e.clientY;
    scrollY(-dy);
    scrollX?.(-dx);
    e.preventDefault();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (!d.moved) return;
    document.body.classList.remove('dragging');
    // Swallow the click that follows a drag.
    const stop = (c) => { c.stopPropagation(); c.preventDefault(); };
    window.addEventListener('click', stop, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0);
    // Glide: keep moving at the release speed, slowing down (about half a second).
    if (performance.now() - d.t > 80) return; // the mouse stopped before release
    let { vx, vy } = d;
    let last = performance.now();
    const step = (now) => {
      const dt = Math.min(32, Math.max(0, now - last)); // a slow frame must not end the glide at once
      last = now;
      vx *= Math.pow(0.994, dt);
      vy *= Math.pow(0.994, dt);
      if (Math.abs(vx) < 0.02 && Math.abs(vy) < 0.02) return;
      scrollY(vy * dt);
      scrollX?.(vx * dt);
      glide = requestAnimationFrame(step);
    };
    glide = requestAnimationFrame(step);
  };
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
  // Mouse wheel or a new grab stops the glide.
  area.addEventListener('wheel', () => cancelAnimationFrame(glide), { passive: true });
}

function bindDragScroll() {
  const pv = $('pageView');
  dragScroll($('docSection'), (dy) => window.scrollBy(0, dy), (dx) => { if (activeView() === 'page') pv.scrollLeft += dx; });
  const fb = $('figBody');
  dragScroll(fb, (dy) => { fb.scrollTop += dy; }, (dx) => { fb.scrollLeft += dx; });
}

// ---------- Opening documents ----------
async function openFiles(files) {
  files = [...files];
  if (!files.length) return;
  reader.stop();
  showStatus('Opening…', 0);
  try {
    const ocrLang = LANGS.find((l) => l[0] === settings.lang)?.[2] || 'eng';
    const d = await extractFiles(files, { lang: settings.lang, ocrLang, onStatus: showStatus });
    await saveDoc(d);
    lsSet(LS.pos, 0);
    showDoc(d, 0);
  } catch (err) {
    console.error(err);
    hideStatus();
    alert(err.message || String(err));
  }
}

function showDoc(d, startAt) {
  for (const p of pdfCache.values()) p.then((x) => x.destroy()).catch(() => {});
  pdfCache.clear();
  lazy.disconnect();
  doc = d;
  hideStatus();
  $('openPanel').hidden = true;
  $('docSection').hidden = false;
  $('player').hidden = false;
  $('docTitle').textContent = d.title;
  document.title = d.title + ' · Read the Book';
  lastIdx = -1;
  hlEls = [];
  chipKey = null;
  indexPages(d);
  buildTextView();
  buildPageView();
  showPageTools();
  clearSearch();
  editing = null;
  $('noteEditor').hidden = true;
  notes = [];
  notesKey = null;
  renderNotes();
  loadNotes(d);
  $('seek').max = Math.max(0, d.sentences.length - 1);
  window.scrollTo({ top: 0 });
  reader.setGaps(computeGaps(d), computeSkip(d));
  reader.load(d.sentences, startAt);
  applyView();
}

function closeDoc() {
  reader.stop();
  lazy.disconnect();
  doc = null;
  clearDoc();
  lsSet(LS.pos, 0);
  $('docSection').hidden = true;
  $('player').hidden = true;
  $('figChips').hidden = true;
  chipKey = '';
  $('openPanel').hidden = false;
  $('docText').textContent = '';
  $('pageView').textContent = '';
  clearSearch();
  showNotesPanel(false);
  notes = [];
  notesKey = null;
  renderNotes();
  document.title = 'Read the Book';
}

function showStatus(text, fraction) {
  $('status').hidden = false;
  $('statusText').textContent = text;
  $('statusBar').style.width = Math.round((fraction || 0) * 100) + '%';
}
function hideStatus() { $('status').hidden = true; }

// ---------- Figure button above the player ----------
// When the narration mentions a figure, a "Figure 3.1" button appears; it stays for a few
// sentences so there is time to tap it. Tapping opens the figure pane (tap again to close).
const FIG_CHIP_SPAN = 8;
let chipKey = '';
function updateFigChips(i) {
  let labels = null;
  for (let k = i; k >= Math.max(0, i - FIG_CHIP_SPAN); k--) if (sentenceFigs[k]) { labels = sentenceFigs[k]; break; }
  const key = labels ? labels.join(',') : '';
  if (key === chipKey) { markOpenChip(); return; }
  chipKey = key;
  const box = $('figChips');
  box.textContent = '';
  box.hidden = !labels;
  for (const l of (labels || []).slice(0, 3)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'fig-chip';
    b.dataset.label = l;
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z"/></svg>';
    b.append('Figure ' + l);
    box.appendChild(b);
  }
  markOpenChip();
}
function markOpenChip() {
  for (const b of $('figChips').children) b.classList.toggle('on', b.dataset.label === panelFig?.label);
}

// ---------- Highlighting ----------
function highlight(i) {
  if (!doc || !doc.sentences.length) return;
  // Text view
  if (lastIdx >= 0) spans[lastIdx]?.classList.remove('cur');
  const lo = Math.min(lastIdx < 0 ? 0 : lastIdx, i);
  const hi = Math.max(lastIdx < 0 ? spans.length - 1 : lastIdx, i);
  for (let k = lo; k <= hi; k++) spans[k]?.classList.toggle('done', k < i);
  spans[i]?.classList.add('cur');
  // Page view
  for (const el of hlEls) el.remove();
  hlEls = [];
  for (const g of doc.boxes[i] || []) {
    const pageEl = pageEls[g.p];
    if (!pageEl) continue;
    for (const [x, y, w, h] of g.r) {
      const el = document.createElement('div');
      el.className = 'hl';
      el.style.left = (x - 0.004) * 100 + '%';
      el.style.top = (y - 0.002) * 100 + '%';
      el.style.width = (w + 0.008) * 100 + '%';
      el.style.height = (h + 0.004) * 100 + '%';
      pageEl.appendChild(el);
      hlEls.push(el);
    }
  }
  lastIdx = i;
  $('seek').value = i;
  $('posLabel').textContent = `${i + 1} / ${doc.sentences.length}`;
  lsSet(LS.pos, i);
  showCurrentPage(i);
  followNotesPage(i);
  updateFigChips(i);
  if (reader.playing) {
    scrollToSentence(i, 'smooth');
    const labels = sentenceFigs[i];
    if (settings.autoOpenFig && labels && !labels.includes(panelFig?.label)) openFigure(figByLabel.get(labels[0]));
  }
}

function scrollToSentence(i, behavior, force) {
  let target = null;
  if (activeView() === 'page') {
    target = hlEls[0];
    if (!target) { // sentence has no position (e.g. pasted text): fall back to its page
      const g = doc.boxes[i]?.[0];
      target = g ? pageEls[g.p] : null;
    }
  } else {
    target = spans[i];
  }
  if (!target) return;
  const r = target.getBoundingClientRect();
  // Zoomed-in pages scroll sideways too: bring the highlighted line into view horizontally.
  const pv = $('pageView');
  if (activeView() === 'page' && pv.scrollWidth > pv.clientWidth + 1) {
    const pr = pv.getBoundingClientRect();
    if (r.left < pr.left || r.right > pr.right || force) {
      pv.scrollTo({ left: pv.scrollLeft + r.left - pr.left - 16, behavior });
    }
  }
  const playerH = $('player').offsetHeight || 0;
  const visible = r.top > 80 && r.bottom < window.innerHeight - playerH - 20;
  if (!visible || force) {
    const y = window.scrollY + r.top - (window.innerHeight - playerH) / 2.5;
    window.scrollTo({ top: Math.max(0, y), behavior });
  }
}

// ---------- Go to page and search ----------
let sentencePage = []; // sentence index -> page index (none for text without pages)
let pageMarks = [];    // page index -> its "page N" marker in text view

function indexPages(d) {
  sentencePage = new Array(d.sentences.length);
  // The page a sentence's first line is on. (A paragraph's page is only where it starts: paragraphs
  // can run on to the next page.)
  d.boxes?.forEach((bx, i) => { if (bx?.[0]) sentencePage[i] = bx[0].p; });
  for (const b of d.blocks || []) if (b.type === 'p' && b.page !== undefined) for (const i of b.s) sentencePage[i] ??= b.page;
  // Anything left without a page belongs with the text before it.
  if (d.pages?.length) for (let i = 1; i < sentencePage.length; i++) sentencePage[i] ??= sentencePage[i - 1];
}

function showPageTools() {
  const n = doc?.pages?.length || 0;
  $('gotoForm').hidden = n < 2;
  $('pageTotal').textContent = '/ ' + n;
  $('gotoPage').value = '';
}

/** The page box follows the reading position (unless someone is typing in it). */
function showCurrentPage(i) {
  const p = sentencePage[i];
  if (p !== undefined && document.activeElement !== $('gotoPage')) $('gotoPage').value = p + 1;
}

/** Height of the sticky search bar, so jumps don't land underneath it. */
const toolsH = () => ($('docTools').closest('.player') ? 0 : $('docTools').offsetHeight || 0);

/** Scroll so `target` (an element or a Range) sits a little above the middle of the free space. */
function scrollToTarget(target, behavior = 'smooth') {
  const r = target.getBoundingClientRect();
  if (!r.height && !r.width) return;
  const pv = $('pageView');
  if (activeView() === 'page' && pv.scrollWidth > pv.clientWidth + 1) {
    const pr = pv.getBoundingClientRect();
    if (r.left < pr.left || r.right > pr.right) pv.scrollTo({ left: pv.scrollLeft + r.left - pr.left - 16, behavior });
  }
  const top = toolsH();
  const free = window.innerHeight - ($('player').offsetHeight || 0) - top;
  window.scrollTo({ top: Math.max(0, window.scrollY + r.top - top - free / 3), behavior });
}

function goToPage(n) {
  const total = doc?.pages?.length || 0;
  if (!total || !Number.isFinite(n)) return;
  const pi = Math.min(total, Math.max(1, Math.round(n))) - 1;
  $('gotoPage').value = pi + 1;
  // Reading continues from the first sentence on that page (or on the next page with text).
  let i = sentencePage.findIndex((p) => p !== undefined && p >= pi);
  if (i < 0) i = doc.sentences.length - 1;
  if (i >= 0 && sentencePage[i] !== undefined) reader.seek(i);
  // Show the top of the page itself (the sentence may start lower down).
  requestAnimationFrame(() => {
    const el = activeView() === 'page' ? pageEls[pi] : (pageMarks[pi] || spans[i]);
    if (!el) return;
    window.scrollTo({ top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - toolsH() - 10) });
    if (activeView() === 'page') {
      el.classList.remove('page-flash');
      void el.offsetWidth;
      el.classList.add('page-flash');
    }
  });
}

let matches = [];     // { i: sentence, start, end } in reading order
let matchAt = -1;     // the current match
let matchShown = false; // false: the current match is only previewed (reading position not moved yet)
let findMarks = [];   // page-view boxes around the current match's sentence
let foundSpan = null; // fallback marking for browsers without ::highlight
const hasHL = typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function';
const MAX_MATCHES = 5000;

/** Range for characters start..end of a text-view sentence (which may contain figure links). */
function textRange(span, start, end) {
  const w = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  const r = document.createRange();
  let pos = 0;
  let started = false;
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const len = n.data.length;
    if (!started && start < pos + len) { r.setStart(n, start - pos); started = true; }
    if (started && end <= pos + len) { r.setEnd(n, end - pos); return r; }
    pos += len;
  }
  return null;
}

function runSearch() {
  const q = $('findInput').value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  matches = [];
  matchAt = -1;
  matchShown = false;
  if (q && doc) {
    for (let i = 0; i < doc.sentences.length && matches.length < MAX_MATCHES; i++) {
      const hay = doc.sentences[i].replace(/\s/g, ' ').toLocaleLowerCase();
      for (let k = hay.indexOf(q); k >= 0 && matches.length < MAX_MATCHES; k = hay.indexOf(q, k + q.length)) {
        matches.push({ i, start: k, end: k + q.length });
      }
    }
  }
  paintMatches();
  if (matches.length) {
    // Start from the first match at or after where the reader is.
    const at = matches.findIndex((m) => m.i >= reader.index);
    matchAt = at < 0 ? 0 : at;
    paintCurrent();
    // While reading aloud, don't pull the page away from the narration until asked (Enter).
    if (!reader.playing) scrollToMatch();
  } else {
    paintCurrent();
  }
  updateFindCount();
}

function updateFindCount() {
  const q = $('findInput').value.trim();
  const el = $('findCount');
  el.classList.toggle('none', !!q && !matches.length);
  el.textContent = !q ? '' : !matches.length ? 'No matches'
    : `${matchAt + 1} / ${matches.length}${matches.length >= MAX_MATCHES ? '+' : ''}`;
  $('findPrev').disabled = $('findNext').disabled = matches.length === 0;
}

/** Mark every match in text view (ranges are cheap; capped so huge books stay quick). */
function paintMatches() {
  if (!hasHL) return;
  CSS.highlights.delete('find');
  if (!matches.length) return;
  const h = new Highlight();
  for (const m of matches.slice(0, 2000)) {
    const r = spans[m.i] && textRange(spans[m.i], m.start, m.end);
    if (r) h.add(r);
  }
  CSS.highlights.set('find', h);
}

function paintCurrent() {
  for (const el of findMarks) el.remove();
  findMarks = [];
  foundSpan?.classList.remove('found');
  foundSpan = null;
  if (hasHL) CSS.highlights.delete('find-cur');
  const m = matches[matchAt];
  if (!m) return;
  const span = spans[m.i];
  const r = span && textRange(span, m.start, m.end);
  if (hasHL && r) CSS.highlights.set('find-cur', new Highlight(r));
  else if (span) { span.classList.add('found'); foundSpan = span; }
  // Page view only knows where whole lines are, so outline the lines of the sentence.
  for (const g of doc.boxes?.[m.i] || []) {
    const pageEl = pageEls[g.p];
    if (!pageEl) continue;
    for (const [x, y, w, h] of g.r) {
      const el = document.createElement('div');
      el.className = 'find-hl';
      el.style.left = (x - 0.006) * 100 + '%';
      el.style.top = (y - 0.004) * 100 + '%';
      el.style.width = (w + 0.012) * 100 + '%';
      el.style.height = (h + 0.008) * 100 + '%';
      pageEl.appendChild(el);
      findMarks.push(el);
    }
  }
}

function scrollToMatch() {
  const m = matches[matchAt];
  if (!m) return;
  let target;
  if (activeView() === 'page') {
    target = findMarks[0] || pageEls[sentencePage[m.i]];
  } else {
    target = (spans[m.i] && textRange(spans[m.i], m.start, m.end)) || spans[m.i];
  }
  if (target) scrollToTarget(target);
}

/** Go to match k (wrapping around); reading continues from its sentence. */
function gotoMatch(k) {
  if (!matches.length) return;
  matchAt = (k + matches.length) % matches.length;
  matchShown = true;
  paintCurrent();
  updateFindCount();
  reader.seek(matches[matchAt].i);
  requestAnimationFrame(scrollToMatch);
}
function findNext() { gotoMatch(matchShown ? matchAt + 1 : matchAt); }
function findPrev() { gotoMatch(matchAt - 1); }

function clearSearch() {
  $('findInput').value = '';
  runSearch();
}

// Phones: move the page box and search into the controls at the bottom (thumb reach); back to
// the top of the document on wider screens.
const phone = window.matchMedia('(max-width: 600px)');
function placeTools() {
  const tools = $('docTools');
  // The Notes button joins that row too (the controls row has no room left on a phone).
  if (phone.matches) tools.appendChild($('notesBtn'));
  else $('viewBtn').after($('notesBtn'));
  if (phone.matches) {
    if (!tools.closest('.player')) $('player').insertBefore(tools, $('player').querySelector('.seek-row'));
  } else if (!tools.closest('#docSection')) {
    $('docSection').insertBefore(tools, $('docText'));
  }
}

/** While typing in the controls on a phone (search, page box, a note), keep them right above the keyboard. */
function bindTyping() {
  const vv = window.visualViewport;
  const body = document.body.classList;
  const typingField = (el) => (el?.id === 'noteText' ? sheet.matches
    : phone.matches && !!el?.matches?.('#docTools input') && !!el.closest('.player'));
  const lift = () => {
    // Where the browser doesn't shrink the page for the keyboard, raise the controls by hand.
    const kb = vv && body.contains('typing') ? Math.round(window.innerHeight - vv.height - vv.offsetTop) : 0;
    $('player').style.bottom = kb > 60 ? kb + 'px' : '';
    document.documentElement.style.setProperty('--kb', (kb > 60 ? kb : 0) + 'px');
  };
  const update = () => {
    const el = document.activeElement;
    const on = typingField(el);
    body.toggle('typing', on);
    body.toggle('typing-note', on && el.id === 'noteText');
    lift();
  };
  for (const el of [$('player'), $('notesPanel')]) {
    el.addEventListener('focusin', update);
    // Moving between two fields keeps the typing layout, so look once focus has settled.
    el.addEventListener('focusout', () => setTimeout(update, 0));
  }
  vv?.addEventListener('resize', lift);
  vv?.addEventListener('scroll', lift);
}

function bindFind() {
  placeTools();
  phone.addEventListener('change', placeTools);
  bindTyping();
  let t = 0;
  $('findInput').addEventListener('input', () => { clearTimeout(t); t = setTimeout(runSearch, 180); });
  $('findForm').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(t);
    if (matchAt < 0) runSearch();
    findNext();
  });
  $('findInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(t);
      if (matchAt < 0) runSearch();
      if (e.shiftKey) findPrev(); else findNext();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      clearSearch();
      e.target.blur();
    }
  });
  $('findNext').addEventListener('click', findNext);
  $('findPrev').addEventListener('click', findPrev);

  $('gotoForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = parseInt($('gotoPage').value, 10);
    if (Number.isFinite(n)) goToPage(n);
    $('gotoPage').blur();
  });
  $('gotoPage').addEventListener('focus', (e) => e.target.select());
  $('gotoPage').addEventListener('blur', () => { if (lastIdx >= 0) showCurrentPage(lastIdx); });
  $('gotoPage').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.target.blur(); });

  // Ctrl+F searches this document (the browser's own find can't see inside page images),
  // Ctrl+G goes to a page, F3 / Shift+F3 step through matches.
  document.addEventListener('keydown', (e) => {
    if (!doc) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      $('findInput').focus();
      $('findInput').select();
    } else if (mod && e.key.toLowerCase() === 'g' && !$('gotoForm').hidden) {
      e.preventDefault();
      $('gotoPage').focus();
    } else if (e.key === 'F3') {
      e.preventDefault();
      if (e.shiftKey) findPrev(); else findNext();
    }
  });
}

// ---------- Notes ----------
// A note belongs to one sentence of a document. Notes are kept on this device (IndexedDB) under a key
// made from the document's text, so they survive closing the document and come back whenever the
// same file is opened again (on this device; they are not synced between devices).
let notes = [];        // { id, i: sentence, quote, text, created, updated }
let notesKey = null;
let editing = null;    // { id (null for a new note), i } while the editor is open
const QUOTE_LEN = 80;
const NOTE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10l6-6V5a2 2 0 0 0-2-2zM7 7h10v2H7V7zm0 4h10v2H7v-2zm0 4h5v2H7v-2zm7 4.5V14h5.5L14 19.5z"/></svg>';
const EDIT_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>';

/** Key for a document's notes: a hash of its words, ignoring spacing (so re-splitting sentences keeps it). */
function notesKeyOf(d) {
  const s = d.sentences.join('').replace(/\s+/g, '');
  let h = 0x811c9dc5;
  for (let k = 0; k < s.length; k++) { h ^= s.charCodeAt(k); h = Math.imul(h, 0x01000193); }
  return 'notes:' + s.length.toString(36) + ':' + (h >>> 0).toString(36);
}

async function loadNotes(d) {
  const key = notesKeyOf(d);
  notesKey = key;
  const list = (await idb('readonly', (st) => st.get(key)).catch(() => null)) || [];
  if (notesKey !== key || doc !== d) return; // another document was opened meanwhile
  for (const n of list) {
    // Find the sentence again by its words if the numbering changed.
    const q = (n.quote || '').slice(0, 40);
    if (q && !(d.sentences[n.i] || '').startsWith(q)) {
      const k = d.sentences.findIndex((t) => t.startsWith(q));
      if (k >= 0) n.i = k;
    }
    n.i = Math.min(Math.max(0, n.i | 0), d.sentences.length - 1);
  }
  notes = list;
  renderNotes();
}

function storeNotes() {
  const key = notesKey;
  if (!key) return;
  const list = notes.map((n) => ({ ...n }));
  idb('readwrite', (st) => (list.length ? st.put(list, key) : st.delete(key))).catch((e) => {
    console.warn('Could not save notes', e);
    toast('Could not save the note on this device.');
  });
}

const clip = (t, n = 140) => (t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t);
function noteWhere(i) {
  const p = sentencePage[i];
  if (p === undefined || !doc.pages?.length) return '';
  const lbl = doc.pages[p].label;
  return lbl.startsWith('photo') ? lbl : 'Page ' + (p + 1);
}

/** Show the notes: the list in the panel, and (if switched on) cards in text view and pins on the pages. */
function renderNotes() {
  document.querySelectorAll('.note-card, .note-pin').forEach((el) => el.remove());
  document.querySelectorAll('.doc-text .s.has-note').forEach((el) => el.classList.remove('has-note'));
  notes.sort((a, b) => a.i - b.i || a.created - b.created);
  const n = notes.length;
  $('notesBadge').textContent = n > 99 ? '99+' : String(n);
  $('notesBadge').hidden = !n;
  $('notesCount').textContent = n ? `(${n})` : '';
  $('notesMode').value = settings.notesMode;
  renderNotesList();
  if (settings.notesMode === 'off' || !doc) return;
  for (const note of notes) {
    const span = spans[note.i];
    const p = span?.closest('p');
    if (p) {
      span.classList.add('has-note');
      let after = p; // after the paragraph, and after its other notes
      while (after.nextElementSibling?.classList.contains('note-card')) after = after.nextElementSibling;
      const card = document.createElement('aside');
      card.className = 'note-card';
      card.dataset.note = note.id;
      if (sentencePage[note.i] !== undefined) card.dataset.page = sentencePage[note.i];
      card.title = 'Edit note';
      card.innerHTML = NOTE_ICON;
      const body = document.createElement('span');
      body.textContent = note.text;
      card.append(body);
      after.after(card);
    }
    const g = doc.boxes?.[note.i]?.[0];
    const r = g?.r?.[0];
    if (r && pageEls[g.p]) {
      const pin = document.createElement('div');
      pin.className = 'note-pin';
      pin.dataset.note = note.id;
      pin.dataset.page = g.p;
      pin.title = clip(note.text, 200);
      pin.innerHTML = NOTE_ICON;
      // Left of the sentence's first line (kept on the page).
      pin.style.left = Math.max(0.07, r[0]) * 100 + '%';
      pin.style.top = r[1] * 100 + '%';
      pageEls[g.p].appendChild(pin);
    }
  }
  applyNotesPage();
}

/** "Current page only": show just the notes on the page being read (the one in the page box). */
let notesPage;
function applyNotesPage() {
  const cur = currentNotesPage();
  if (cur !== notesPage) listAll = false; // a new page starts with just its own notes
  notesPage = cur;
  renderNotesList();
  const shown = (p) => cur === undefined || p === undefined || p === cur;
  document.querySelectorAll('.note-card, .note-pin').forEach((el) => {
    el.hidden = !shown(el.dataset.page === undefined ? undefined : Number(el.dataset.page));
  });
  if (settings.notesMode === 'off') return;
  for (const note of notes) spans[note.i]?.classList.toggle('has-note', shown(sentencePage[note.i]));
}
/** Called as reading moves on: only does work when the page changes. */
function followNotesPage(i) {
  if (settings.notesMode === 'page' && notes.length && sentencePage[i] !== notesPage) applyNotesPage();
}

let listAll = false; // "Current page only": the list was expanded to every note
const currentNotesPage = () => (settings.notesMode === 'page' && doc?.pages?.length && lastIdx >= 0 ? sentencePage[lastIdx] : undefined);

function renderNotesList() {
  const ol = $('notesList');
  ol.textContent = '';
  $('notesEmpty').hidden = notes.length > 0;
  if (!doc) return;
  // "Hidden" hides them here too (except the one being edited); showing them again is one tap.
  if (settings.notesMode === 'off' && notes.length) {
    const li = document.createElement('li');
    li.className = 'notes-none';
    li.textContent = `${notes.length} ${notes.length === 1 ? 'note is' : 'notes are'} hidden. `;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'notes-show-btn';
    b.textContent = 'Show notes';
    b.addEventListener('click', () => {
      settings.notesMode = 'all';
      listAll = false;
      saveSettings();
      renderNotes();
    });
    li.append(b);
    ol.appendChild(li);
    return;
  }
  // "Current page only" applies to the list too; the rest are one tap away.
  const cur = currentNotesPage();
  const here = cur === undefined || listAll ? notes : notes.filter((n) => sentencePage[n.i] === cur);
  const others = notes.length - here.length;
  if (cur !== undefined && !here.length && notes.length) {
    const li = document.createElement('li');
    li.className = 'notes-none';
    li.textContent = 'No notes on this page.';
    ol.appendChild(li);
  }
  for (const note of here) {
    const li = document.createElement('li');
    li.dataset.note = note.id;
    if (editing?.id === note.id) li.classList.add('editing');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'note-go';
    go.title = 'Go to this place';
    const where = noteWhere(note.i);
    if (where) { const w = document.createElement('span'); w.className = 'note-where'; w.textContent = where; go.append(w); }
    const q = document.createElement('span');
    q.className = 'note-q';
    q.textContent = '“' + clip(doc.sentences[note.i] || note.quote, 120) + '”';
    const t = document.createElement('span');
    t.className = 'note-t';
    t.textContent = note.text;
    go.append(q, t);
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'tool-btn note-edit';
    edit.setAttribute('aria-label', 'Edit note');
    edit.title = 'Edit note';
    edit.innerHTML = EDIT_ICON;
    li.append(go, edit);
    ol.appendChild(li);
  }
  if (cur !== undefined && (others || listAll) && notes.length) {
    const li = document.createElement('li');
    li.className = 'notes-more';
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = listAll ? 'Show only this page\'s notes' : `Show ${others} more ${others === 1 ? 'note' : 'notes'} on other pages`;
    b.addEventListener('click', () => { listAll = !listAll; renderNotesList(); });
    li.append(b);
    ol.appendChild(li);
  }
}

/** The sentence a new note goes on: where a text selection starts, otherwise where the reader is. */
function noteTarget() {
  const sel = window.getSelection();
  const node = sel && !sel.isCollapsed ? sel.anchorNode : null;
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  const s = el?.closest?.('.doc-text .s');
  return s ? Number(s.dataset.i) : Math.max(0, reader.index || 0);
}

function openNoteEditor(note) {
  if (!doc) return;
  if (editing) saveNote();
  const i = note ? note.i : noteTarget();
  editing = { id: note?.id ?? null, i };
  const where = noteWhere(i);
  $('noteQuote').textContent = (where ? where + ' · ' : '') + '“' + clip(doc.sentences[i] || '', 160) + '”';
  $('noteText').value = note?.text || '';
  $('noteDelete').hidden = !note;
  $('noteEditor').hidden = false;
  showNotesPanel(true);
  renderNotesList();
  $('noteText').focus();
}

function closeNoteEditor() {
  editing = null;
  $('noteEditor').hidden = true;
  $('noteText').blur();
  renderNotesList();
}

/** Save what is in the editor (also used when the panel is closed, so nothing typed is lost). */
function saveNote() {
  if (!editing || !doc) return;
  const text = $('noteText').value.trim();
  const e = editing;
  const now = Date.now();
  if (e.id) {
    const n = notes.find((x) => x.id === e.id);
    if (n && text && text !== n.text) { n.text = text; n.updated = now; }
  } else if (text) {
    notes.push({ id: now.toString(36) + Math.random().toString(36).slice(2, 7), i: e.i, quote: (doc.sentences[e.i] || '').slice(0, QUOTE_LEN), text, created: now, updated: now });
    if (settings.notesMode === 'off') toast('Note saved. Notes are hidden: change "Show notes" to see them.');
  }
  closeNoteEditor();
  storeNotes();
  renderNotes();
}

function deleteNote() {
  if (!editing?.id) return;
  if (!confirm('Delete this note?')) return;
  notes = notes.filter((x) => x.id !== editing.id);
  closeNoteEditor();
  storeNotes();
  renderNotes();
}

/** The notes sit in a panel beside the page (a sheet above the controls on phones), in the same
 * place as the figure panel, so only one of the two is open at a time. */
function showNotesPanel(open) {
  if (!open && editing) saveNote();
  if (open === !$('notesPanel').hidden) return;
  if (open) {
    if (panelFig) closeFigure();
    closePopups();
  }
  $('notesPanel').hidden = !open;
  document.body.classList.toggle('panel-open', open);
  document.body.classList.toggle('notes-open', open);
  $('notesBtn').classList.toggle('on', open);
  $('notesBtn').setAttribute('aria-expanded', String(open));
  // The text column got narrower or wider: keep the reading place on screen.
  if (lastIdx >= 0) requestAnimationFrame(() => scrollToSentence(lastIdx, 'auto'));
}

function goToNote(note) {
  reader.seek(note.i);
  if (sheet.matches) showNotesPanel(false); // on phones the sheet covers half the screen
  requestAnimationFrame(() => scrollToSentence(note.i, 'smooth', true));
}

const noteById = (id) => notes.find((n) => n.id === id);
const sheet = window.matchMedia('(max-width: 899px)'); // side panels become bottom sheets

function bindNotes() {
  $('notesBtn').addEventListener('click', () => showNotesPanel($('notesPanel').hidden));
  $('notesClose').addEventListener('click', () => showNotesPanel(false));
  $('addNoteBtn').addEventListener('click', () => openNoteEditor(null));
  // Buttons under the text box: keep the box focused until the click is handled (on phones, losing
  // focus first closes the keyboard and moves the buttons away from under the finger).
  for (const id of ['noteSave', 'noteCancel', 'noteDelete', 'findPrev', 'findNext']) {
    $(id).addEventListener('mousedown', (e) => e.preventDefault());
  }
  $('noteSave').addEventListener('click', saveNote);
  $('noteCancel').addEventListener('click', closeNoteEditor);
  $('noteDelete').addEventListener('click', deleteNote);
  $('noteText').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); saveNote(); }
  });
  $('notesMode').addEventListener('change', (e) => { settings.notesMode = e.target.value; listAll = false; saveSettings(); renderNotes(); });
  $('notesList').addEventListener('click', (e) => {
    const li = e.target.closest('li');
    const note = li && noteById(li.dataset.note);
    if (!note) return;
    if (e.target.closest('.note-edit')) openNoteEditor(note);
    else if (e.target.closest('.note-go')) goToNote(note);
  });
}

// ---------- Voices ----------
function populateLangs() {
  const sel = $('langSelect');
  sel.innerHTML = LANGS.map(([code, name]) => `<option value="${code}">${name}</option>`).join('');
  sel.value = settings.lang;
}

function populateVoices() {
  const sel = $('voiceSelect');
  let list = allVoices.filter((v) => v.lang.toLowerCase().startsWith(settings.lang));
  const fallback = !list.length;
  if (fallback) list = allVoices.slice();
  list.sort((a, b) => voiceScore(b) - voiceScore(a) || a.name.localeCompare(b.name));

  sel.innerHTML = '';
  for (const v of list) {
    const o = document.createElement('option');
    o.value = v.voiceURI;
    o.textContent = (isNaturalVoice(v) ? '★ ' : '') + v.name.replace(/^Microsoft /, '') + ` (${v.lang})`;
    sel.appendChild(o);
  }

  const chosen = list.find((v) => v.voiceURI === settings.voiceURI) || list[0] || null;
  if (chosen) sel.value = chosen.voiceURI;
  if (chosen?.voiceURI !== reader.voice?.voiceURI) reader.setVoice(chosen);

  const hint = $('voiceHint');
  const hasNatural = list.some(isNaturalVoice);
  if (isNative) {
    hint.innerHTML = (fallback ? `No ${LANGS.find((l) => l[0] === settings.lang)[1]} voice is installed, so all voices are listed. ` : '★ marks high-quality voices. ')
      + '<a href="#" id="ttsSettings">Install more voices</a> in Android text-to-speech settings (choose Speech Services by Google).';
    $('ttsSettings').onclick = (e) => { e.preventDefault(); openVoiceSettings(); };
  } else if (!allVoices.length) {
    hint.textContent = 'This browser has no speech voices. Use Microsoft Edge or Chrome.';
  } else if (fallback) {
    hint.textContent = `No ${LANGS.find((l) => l[0] === settings.lang)[1]} voice is installed, so all voices are listed. On Android, add one in Settings → Text-to-speech; on Windows, in Settings → Time & language → Speech.`;
  } else if (!hasNatural) {
    hint.textContent = /android/i.test(navigator.userAgent)
      ? 'For a smoother voice, set Google as the text-to-speech engine in Android settings and download a high-quality voice.'
      : 'For the most natural, soothing voices, open this app in Microsoft Edge (its "Natural" voices are free).';
  } else {
    hint.textContent = '★ marks natural-sounding neural voices.';
  }
}

async function initVoices() {
  if (isNative) {
    allVoices = await getNativeVoices();
    populateVoices();
    // Voices installed in Android settings while the app was in the background.
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible') { allVoices = await getNativeVoices(); populateVoices(); }
    });
    return;
  }
  allVoices = await getVoices();
  populateVoices();
  window.speechSynthesis?.addEventListener?.('voiceschanged', () => {
    allVoices = speechSynthesis.getVoices();
    populateVoices();
  });
}

// ---------- Settings ----------
function applySettingsUI() {
  $('rate').value = settings.rate;
  $('pitch').value = settings.pitch;
  showSpeed();
  $('pitchVal').textContent = Number(settings.pitch).toFixed(2);
  $('sleepSelect').value = String(settings.sleep);
  $('autoFig').checked = !!settings.autoOpenFig;
  $('readCaptions').checked = !!settings.readCaptions;
  $('figPlace').value = settings.figPlace;
  $('sentPause').value = settings.sentencePause;
  $('paraPause').value = settings.paraPause;
  applyPauses();
  $('volume').value = settings.volume;
  showVolume();
  reader.volume = settings.volume;
  reader.rate = settings.rate;
  reader.pitch = settings.pitch;
}

function showSpeed() {
  const r = Number(settings.rate);
  const t = r.toFixed(2) + '×';
  $('rateVal').textContent = t;
  $('speedBtnVal').textContent = t;
  $('rate').style.setProperty('--fill', ((r - 0.5) / 1.5) * 100 + '%');
}

function showVolume() {
  const v = Number(settings.volume);
  $('volume').style.setProperty('--fill', v * 100 + '%');
  $('volVal').textContent = Math.round(v * 100) + '%';
  $('volIcon').innerHTML = v === 0
    ? '<path d="M16.5 12A4.5 4.5 0 0 0 14 8v2.2l2.45 2.45c.03-.2.05-.42.05-.65zM19 12c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/>'
    : v < 0.5
      ? '<path d="M18.5 12A4.5 4.5 0 0 0 16 8v8a4.47 4.47 0 0 0 2.5-4zM5 9v6h4l5 5V4L9 9H5z"/>'
      : '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.47 4.47 0 0 0 2.5-4zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>';
  $('muteBtn').setAttribute('aria-label', v === 0 ? 'Unmute' : 'Mute');
}

const popupsOpen = () => !$('settings').hidden || $('volumeRow').classList.contains('open') || $('speedRow').classList.contains('open');
function closePopups() {
  $('settings').hidden = true;
  $('volumeRow').classList.remove('open');
  $('speedRow').classList.remove('open');
}

function armSleepTimer() {
  clearTimeout(sleepTimer);
  if (settings.sleep > 0) sleepTimer = setTimeout(() => reader.pause(), settings.sleep * 60000);
}

// ---------- Wire up ----------
function bind() {
  $('fileInput').addEventListener('change', (e) => { openFiles(e.target.files); e.target.value = ''; });
  $('cameraInput').addEventListener('change', (e) => { openFiles(e.target.files); e.target.value = ''; });

  const dz = $('dropZone');
  ['dragenter', 'dragover'].forEach((t) => dz.addEventListener(t, (e) => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => dz.addEventListener(t, () => dz.classList.remove('over')));
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer?.files?.length) openFiles(e.dataTransfer.files); });

  $('pasteBtn').addEventListener('click', () => { $('pasteBox').hidden = false; $('pasteText').focus(); });
  $('pasteCancel').addEventListener('click', () => { $('pasteBox').hidden = true; });
  $('pasteRead').addEventListener('click', async () => {
    const t = $('pasteText').value;
    if (!t.trim()) return;
    try {
      const d = docFromText('Pasted text', t, settings.lang);
      $('pasteBox').hidden = true;
      $('pasteText').value = '';
      await saveDoc(d);
      showDoc(d, 0);
    } catch (err) { alert(err.message); }
  });

  $('closeDoc').addEventListener('click', () => {
    // Closing forgets the current document (a long book takes a while to open again), so ask first.
    if (!confirm('Close this document and open another?\nYour place in this one will be lost (its notes are kept).')) return;
    closeFigure();
    closeDoc();
  });
  $('figClose').addEventListener('click', closeFigure);
  $('figGoto').addEventListener('click', () => { if (panelFig) gotoFigurePage(panelFig); });
  $('viewBtn').addEventListener('click', () => {
    settings.view = activeView() === 'page' ? 'text' : 'page';
    saveSettings();
    applyView();
  });
  $('playBtn').addEventListener('click', () => reader.toggle());
  $('prevBtn').addEventListener('click', () => reader.prev());
  $('nextBtn').addEventListener('click', () => reader.next());
  $('back10Btn').addEventListener('click', () => skipSeconds(-10));
  $('fwd10Btn').addEventListener('click', () => skipSeconds(10));
  $('sentPause').addEventListener('input', (e) => { settings.sentencePause = Number(e.target.value); applyPauses(); });
  $('paraPause').addEventListener('input', (e) => { settings.paraPause = Number(e.target.value); applyPauses(); });
  $('sentPause').addEventListener('change', saveSettings);
  $('paraPause').addEventListener('change', saveSettings);
  $('seek').addEventListener('input', (e) => {
    reader.seek(Number(e.target.value));
    scrollToSentence(Number(e.target.value), 'auto');
  });
  $('settingsBtn').addEventListener('click', () => {
    $('settings').hidden = !$('settings').hidden;
  });
  // Tapping anywhere outside the controls closes the settings (and the speed / volume pop-ups).
  // That tap only closes them: it doesn't also start reading from the sentence or open a figure.
  let swallowClick = false;
  document.addEventListener('pointerdown', (e) => {
    swallowClick = false;
    if (!popupsOpen() || e.target.closest('#player')) return;
    closePopups();
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 1000); // a scroll gesture sends no click
  }, true);
  document.addEventListener('click', (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  $('speedBtn').addEventListener('click', () => {
    $('volumeRow').classList.remove('open');
    $('speedRow').classList.toggle('open');
  });

  $('docText').addEventListener('click', (e) => {
    const card = e.target.closest('.note-card');
    if (card) { openNoteEditor(noteById(card.dataset.note)); return; }
    const link = e.target.closest('.figlink');
    if (link) { e.preventDefault(); openFigure(figByLabel.get(link.dataset.label)); return; }
    const fig = e.target.closest('figure');
    if (fig) { openFigure(doc.blocks[Number(fig.dataset.fig)]); return; }
    const s = e.target.closest('.s');
    if (s && !window.getSelection().toString()) reader.play(Number(s.dataset.i));
  });

  // Click on an original page: read from the sentence under the pointer (or the nearest one below it).
  $('pageView').addEventListener('click', (e) => {
    const pin = e.target.closest('.note-pin');
    if (pin) { openNoteEditor(noteById(pin.dataset.note)); return; }
    const el = e.target.closest('.page');
    if (!el) return;
    const p = Number(el.dataset.p);
    const r = el.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
    let best = null, bestDist = Infinity;
    for (const i of pageSentences[p]) {
      for (const g of doc.boxes[i]) {
        if (g.p !== p) continue;
        for (const [x, y, w, h] of g.r) {
          if (fx >= x - 0.01 && fx <= x + w + 0.01 && fy >= y - 0.005 && fy <= y + h + 0.005) { reader.play(i); return; }
          const d = y - fy;
          if (d >= 0 && d < bestDist) { bestDist = d; best = i; }
        }
      }
    }
    if (best !== null) reader.play(best);
  });

  $('langSelect').addEventListener('change', (e) => {
    settings.lang = e.target.value; settings.voiceURI = null; saveSettings(); populateVoices();
  });
  $('voiceSelect').addEventListener('change', (e) => {
    settings.voiceURI = e.target.value; saveSettings();
    reader.setVoice(allVoices.find((v) => v.voiceURI === settings.voiceURI) || null);
  });
  $('rate').addEventListener('input', (e) => {
    settings.rate = Number(e.target.value); showSpeed();
  });
  $('rate').addEventListener('change', () => { saveSettings(); reader.setRate(settings.rate); });
  $('pitch').addEventListener('input', (e) => {
    settings.pitch = Number(e.target.value); $('pitchVal').textContent = settings.pitch.toFixed(2);
  });
  $('pitch').addEventListener('change', () => { saveSettings(); reader.setPitch(settings.pitch); });
  $('sleepSelect').addEventListener('change', (e) => {
    settings.sleep = Number(e.target.value); saveSettings(); if (reader.playing) armSleepTimer();
  });
  $('autoFig').addEventListener('change', (e) => { settings.autoOpenFig = e.target.checked; saveSettings(); });
  $('readCaptions').addEventListener('change', (e) => { settings.readCaptions = e.target.checked; saveSettings(); applyPauses(); });
  $('figChips').addEventListener('click', (e) => {
    const b = e.target.closest('.fig-chip');
    if (!b) return;
    if (panelFig?.label === b.dataset.label) closeFigure();
    else openFigure(figByLabel.get(b.dataset.label));
  });
  $('figPlace').addEventListener('change', (e) => {
    settings.figPlace = e.target.value; saveSettings();
    if (!doc) return;
    buildTextView();
    renderNotes();
    paintMatches();
    paintCurrent();
    const i = lastIdx; lastIdx = -1;
    if (i >= 0) highlight(i);
    if (activeView() === 'text') scrollToSentence(Math.max(0, i), 'auto', true);
  });
  // Volume: live while dragging (applies from the next sentence; the current one is restarted on release).
  let volBefore = settings.volume || 1;
  $('volume').addEventListener('input', (e) => { settings.volume = Number(e.target.value); showVolume(); reader.volume = settings.volume; });
  $('volume').addEventListener('change', () => { saveSettings(); reader.setVolume(settings.volume); });
  const narrow = window.matchMedia('(max-width: 600px)');
  $('muteBtn').addEventListener('click', () => {
    // Where the volume bar is a pop-up (phones, or a side panel is open), the button opens it.
    if (narrow.matches || document.body.classList.contains('panel-open')) { $('speedRow').classList.remove('open'); $('volumeRow').classList.toggle('open'); return; }
    if (settings.volume > 0) { volBefore = settings.volume; settings.volume = 0; } else settings.volume = volBefore || 1;
    $('volume').value = settings.volume; showVolume(); saveSettings(); reader.setVolume(settings.volume);
  });
  $('previewBtn').addEventListener('click', () =>
    reader.preview('Hello. Settle in, get comfortable, and I will read this for you, nice and slowly.'));

  document.addEventListener('keydown', (e) => {
    if (!doc || e.target.closest('input, textarea, select')) return;
    if (e.key === 'Escape' && popupsOpen()) closePopups();
    else if (e.key === 'Escape' && panelFig) closeFigure();
    else if (e.key === 'Escape' && !$('notesPanel').hidden) showNotesPanel(false);
    else if (e.code === 'Space') { e.preventDefault(); reader.toggle(); }
    else if (e.key === 'ArrowRight') reader.next();
    else if (e.key === 'ArrowLeft') reader.prev();
    else if (e.key === 'j' || e.key === 'J') skipSeconds(-10);
    else if (e.key === 'l' || e.key === 'L') skipSeconds(10);
  });

  let deferred = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; $('installBtn').hidden = false; });
  $('installBtn').addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    $('installBtn').hidden = true;
  });
}

async function init() {
  // Track the player's height so the figure sheet (phones) can sit right above it.
  new ResizeObserver(([e]) => {
    document.documentElement.style.setProperty('--player-h', Math.ceil(e.target.getBoundingClientRect().height) + 'px');
  }).observe($('player'));
  if (!isNative && !('speechSynthesis' in window)) {
    alert('This browser cannot speak text. Please use Microsoft Edge or Google Chrome.');
  }
  populateLangs();
  applySettingsUI();
  bind();
  bindZoom();
  bindDragScroll();
  bindFind();
  bindNotes();
  initVoices();

  const saved = await loadDoc();
  if (saved?.v === 2 && saved.sentences?.length) {
    let pos = lsGet(LS.pos, 0);
    // Saved before sentences were kept whole: join the pieces once, keep the reading position.
    if (saved.seg !== 2) {
      const map = joinSplitSentences(saved);
      pos = map[Math.min(pos, map.length - 1)] ?? 0;
      lsSet(LS.pos, pos);
      saveDoc(saved);
    }
    showDoc(saved, pos);
  }

  if (!isNative && 'serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW registration failed', e));
  }
}

init();
