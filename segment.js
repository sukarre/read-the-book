// Sentence segmentation with character offsets, so sentences can be mapped back to word positions on the page.

// Sentences are kept whole: the web reader speaks long ones in pieces itself (reader.js), and
// Android speaks them in one go. Only runaway text without full stops (some OCR) is cut.
const MAX_CHUNK = 1500;

// Words with a full stop that don't end a sentence when a capitalised word follows ("Dr. Rao").
// Case-sensitive on purpose: "I said no." ends a sentence, "No. 5" never splits (a digit follows).
const ABBREV = /(?:^|[\s(“"'‘])(?:Mr|Mrs|Ms|Mx|Dr|Drs|Prof|Sr|Jr|St|Mt|Ft|Rev|Hon|Gen|Col|Capt|Cdr|Lt|Sgt|Cpl|Maj|Brig|Gov|Sen|Rep|Pres|Supt|Insp|Smt|Shri|Sri|Messrs|Mmes?|Fig|Figs|Vol|Vols|Ch|Chap|Sec|Art|Eq|Eqs|Ref|vs|cf|viz|approx|ca|al)\.$/;
// A person's initial: "J. K. Rowling", "John F. Kennedy" (not I, V, X: "World War I.").
const INITIAL = /(?:^|\s)(?:[A-Z]\.\s?)*[A-HJ-UWYZ]\.$/;

/** True if text ends with an abbreviation or initial rather than the end of a sentence. */
export function endsWithAbbrev(text) { return ABBREV.test(text) || INITIAL.test(text); }

/** True if text ends like a sentence: . ! ? … । possibly followed by closing quotes or brackets. */
export function endsSentence(text) { return /[.!?…।]["'”’»)\]]*$/.test(text) && !endsWithAbbrev(text); }

/** @returns {Array<[number, number]>} [start, end) ranges of sentences in text, trimmed, very long ones split */
export function sentenceRanges(text, lang = 'en') {
  let raw;
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter(lang, { granularity: 'sentence' });
    raw = [...seg.segment(text)].map((s) => [s.index, s.index + s.segment.length]);
  } else {
    raw = [...text.matchAll(/[^.!?।]+[.!?।]+["'”’)\]]*\s*|[^.!?।]+$/g)].map((m) => [m.index, m.index + m[0].length]);
  }
  // Trim, then join pieces the segmenter split after an abbreviation ("Dr." | "Rao arrived.").
  const joined = [];
  for (let [a, b] of raw) {
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (a >= b) continue;
    const prev = joined[joined.length - 1];
    if (prev && endsWithAbbrev(text.slice(prev[0], prev[1]))) prev[1] = b;
    else joined.push([a, b]);
  }
  const out = [];
  for (const [a, b] of joined) splitLong(text, a, b, out);
  return out;
}

function splitLong(text, a, b, out) {
  while (b - a > MAX_CHUNK) {
    const win = text.slice(a, a + MAX_CHUNK);
    let cut = Math.max(win.lastIndexOf(', '), win.lastIndexOf('; '), win.lastIndexOf(': '), win.lastIndexOf(' – '), win.lastIndexOf(' — '));
    if (cut < MAX_CHUNK * 0.4) cut = win.lastIndexOf(' ');
    if (cut <= 0) cut = MAX_CHUNK - 1;
    let end = a + cut + 1;
    let e = end;
    while (e > a && /\s/.test(text[e - 1])) e--;
    out.push([a, e]);
    a = end;
    while (a < b && /\s/.test(text[a])) a++;
  }
  if (a < b) out.push([a, b]);
}

/**
 * Documents saved before sentences were kept whole: join the pieces of long sentences and
 * sentences split after an abbreviation, within each paragraph. Changes d in place.
 * @returns {number[]} old sentence index -> new index
 */
export function joinSplitSentences(d) {
  const map = new Array(d.sentences.length);
  const sentences = [], boxes = [];
  const inBlock = new Array(d.sentences.length).fill(-1);
  (d.blocks || []).forEach((b, bi) => { if (b.type === 'p') for (const i of b.s) inBlock[i] = bi; });
  for (let i = 0; i < d.sentences.length; i++) {
    const t = d.sentences[i];
    const last = sentences.length - 1;
    const prevOld = i - 1;
    const canJoin = last >= 0 && inBlock[i] >= 0 && inBlock[i] === inBlock[prevOld] && map[prevOld] === last
      && !endsSentence(sentences[last]) && sentences[last].length + t.length < MAX_CHUNK;
    if (canJoin) {
      sentences[last] += ' ' + t;
      const a = boxes[last], b = d.boxes?.[i];
      boxes[last] = a && b ? a.concat(b) : (a || b || null);
    } else {
      sentences.push(t);
      boxes.push(d.boxes?.[i] ?? null);
    }
    map[i] = sentences.length - 1;
  }
  for (const b of d.blocks || []) if (b.type === 'p') b.s = [...new Set(b.s.map((i) => map[i]))];
  d.sentences = sentences;
  if (d.boxes) d.boxes = boxes;
  d.seg = 2;
  return map;
}
