// Read-aloud engine built on the Web Speech API.
// Speaks one sentence at a time: this avoids Chrome's cut-off on long utterances,
// enables highlighting, and makes pause/resume reliable on Android.

// ---------- Voices ----------
const WARM_VOICES = /aria|jenny|emma|ava|sonia|libby|natasha|neerja|swara|shruti|michelle|ana\b|clara|aditi|kajal|heera|serena|samantha|karen|moira|tessa/i;

export function voiceScore(v) {
  // Android voices from the native plugin carry Android's quality rating (500 very high, 400 high).
  if (typeof v.quality === 'number') return (v.quality >= 400 ? 100 : 30) + (v.network ? 0 : 5) + (v.default ? 3 : 0);
  const n = v.name;
  let s = 0;
  if (/natural/i.test(n)) s += 100;          // Microsoft Edge neural voices
  if (/neural|premium|enhanced|wavenet/i.test(n)) s += 80;
  if (/google/i.test(n)) s += 45;            // Google voices (Chrome / Android)
  if (WARM_VOICES.test(n)) s += 15;
  if (/desktop|espeak|robot|novelty|zarvox|whisper|bad news|bells|bubbles|cellos|organ/i.test(n)) s -= 60;
  if (v.default) s += 3;
  return s;
}

const shortName = (v) => v.name.replace(/^Microsoft /, '').replace(/ Online \(Natural\).*$/, '').replace(/ - .*$/, '');

// Longest text spoken in one utterance; longer sentences are split at a pause in the text.
const PIECE = 220;
function pieceLength(t) {
  if (t.length <= PIECE) return t.length;
  const win = t.slice(0, PIECE);
  let cut = Math.max(win.lastIndexOf(', '), win.lastIndexOf('; '), win.lastIndexOf(': '), win.lastIndexOf(' – '), win.lastIndexOf(' — '));
  if (cut < PIECE * 0.4) cut = win.lastIndexOf(' ');
  return cut <= 0 ? PIECE : cut + 1;
}

export function isNaturalVoice(v) { return voiceScore(v) >= 45; }

export function getVoices() {
  return new Promise((resolve) => {
    const synth = window.speechSynthesis;
    if (!synth) return resolve([]);
    let voices = synth.getVoices();
    if (voices.length) return resolve(voices);
    const done = () => { synth.removeEventListener('voiceschanged', done); resolve(synth.getVoices()); };
    synth.addEventListener('voiceschanged', done);
    setTimeout(done, 2500); // some browsers never fire the event
  });
}

// ---------- Player ----------
export class Reader {
  constructor({ onSentence = () => {}, onState = () => {}, onEnd = () => {}, onVoiceNotice = () => {} } = {}) {
    this.synth = window.speechSynthesis;
    this.sentences = [];
    this.index = 0;
    this.playing = false;
    this.voice = null;
    this.rate = 0.95;
    this.pitch = 1;
    this.volume = 1;
    this.gen = 0;          // increments on every start/stop so stale callbacks are ignored
    this.current = null;   // keep a reference: Chrome can garbage-collect utterances mid-speech
    this.gaps = [];        // gaps[i]: milliseconds of silence after sentence i (sentence / paragraph pauses)
    this.skip = [];        // skip[i]: not read aloud while reading on (figure captions)
    this.onSentence = onSentence;
    this.onState = onState;
    this.onEnd = onEnd;
    this.onVoiceNotice = onVoiceNotice;
    // Online voices (Edge "Natural", Chrome "Google") are streamed from the internet. When they
    // fail, read with the best voice installed on this device until the connection is back.
    this.onlineVoiceFailed = false;
    window.addEventListener('online', () => {
      if (!this.onlineVoiceFailed) return;
      this.onlineVoiceFailed = false;
      if (this.voice) this.onVoiceNotice(`Back online: reading with ${shortName(this.voice)} again.`);
    });
    window.addEventListener('offline', () => {
      const v = this.voice;
      if (v && v.localService === false) {
        const f = this.localVoice(v);
        this.onVoiceNotice(f ? `No internet: reading with ${shortName(f)} until the connection is back.`
          : 'No internet, and no offline voice is installed for this language.');
      }
    });
  }

  get supported() { return !!this.synth; }

  /** Best voice installed on this device for the same language as v (null if none). */
  localVoice(v) {
    const lang = (v?.lang || '').toLowerCase().split(/[-_]/)[0];
    const all = this.synth.getVoices().filter((x) => x.localService !== false);
    const same = all.filter((x) => x.lang.toLowerCase().split(/[-_]/)[0] === lang);
    const exact = same.filter((x) => x.lang.toLowerCase() === (v?.lang || '').toLowerCase());
    const pool = exact.length ? exact : same;
    return pool.sort((a, b) => voiceScore(b) - voiceScore(a))[0] || null;
  }

  /** The voice to speak with now: the chosen one, or an installed one while offline. */
  activeVoice() {
    const v = this.voice;
    if (v && v.localService === false && (this.onlineVoiceFailed || navigator.onLine === false)) return this.localVoice(v) || v;
    return v;
  }

  // An online voice failed: switch to an installed voice. Returns false if there is none to switch to.
  fallBackFromOnline(voice) {
    if (!voice || voice.localService !== false || this.onlineVoiceFailed) return false;
    const f = this.localVoice(voice);
    if (!f) return false;
    this.onlineVoiceFailed = Date.now();
    this.onVoiceNotice(`${shortName(voice)} needs the internet and is not responding. Reading with ${shortName(f)} for now.`);
    return true;
  }

  load(sentences, startAt = 0) {
    this.stop();
    this.sentences = sentences;
    this.index = Math.min(Math.max(0, startAt), Math.max(0, sentences.length - 1));
    this.offset = 0;
    this.onSentence(this.index);
  }

  // play() starts the sentence at `from` from its beginning.
  // resume() continues the current sentence from the word where it was paused.
  play(from = this.index, offset = 0) {
    if (!this.sentences.length || !this.synth) return;
    // The 'online' event never fires if the connection never dropped (the voice server had a hiccup):
    // try the chosen online voice again a minute later.
    if (this.onlineVoiceFailed && navigator.onLine !== false && Date.now() - this.onlineVoiceFailed > 60000) this.onlineVoiceFailed = false;
    this.index = Math.min(Math.max(0, from), this.sentences.length - 1);
    this.offset = offset;
    this.playing = true;
    this.onState(true);
    this.synth.cancel();
    const gen = ++this.gen;
    // A short delay after cancel() avoids a Chrome/Edge bug where the next speak() is dropped.
    setTimeout(() => { if (gen === this.gen) this.speakCurrent(gen); }, 80);
  }

  resume() { this.play(this.index, this.offset || 0); }

  speakCurrent(gen, retry = 0) {
    const full = this.sentences[this.index];
    const base = Math.min(this.offset || 0, full.length);
    // Chrome stops an utterance after about 15 seconds, so a long sentence is spoken in pieces
    // (cut at a comma or similar), one right after the other. The whole sentence stays highlighted.
    const cut = pieceLength(full.slice(base));
    const text = full.slice(base, base + cut);
    const pieceEnd = base + cut;
    this.onSentence(this.index);
    const u = new SpeechSynthesisUtterance(text);
    const voice = this.activeVoice();
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.volume = this.volume;
    let started = false;
    u.onstart = () => { started = true; };
    // Remember how far we got, so pause → play continues from this word, not the sentence start.
    u.onboundary = (e) => {
      started = true;
      if (gen === this.gen && e.name !== 'sentence') this.offset = base + e.charIndex;
    };
    u.onend = () => {
      if (gen !== this.gen) return;
      if (pieceEnd < full.length) {
        let o = pieceEnd;
        while (o < full.length && /\s/.test(full[o])) o++;
        this.offset = o;
        this.speakCurrent(gen);
        return;
      }
      this.advance(gen);
    };
    u.onerror = (e) => {
      if (gen !== this.gen) return;
      if (e.error === 'interrupted' || e.error === 'canceled') {
        // Not cancelled by us (that bumps gen first): the system stopped speech
        // (screen lock, another app, Edge dropping it). Show it as paused so the
        // button state matches what you hear and one tap resumes.
        this.gen++;
        this.playing = false;
        this.onState(false);
        return;
      }
      console.warn('Speech error', e.error, 'on sentence', this.index);
      // An online voice that can't reach its server: say the same sentence again with an installed voice.
      if (!started && this.fallBackFromOnline(voice)) {
        setTimeout(() => { if (gen === this.gen) this.speakCurrent(gen); }, 80);
        return;
      }
      this.advance(gen);
    };
    this.current = u;
    this.synth.speak(u);
    // Watchdog: Edge's online "Natural" voices sometimes silently drop an utterance after
    // cancel(). If nothing started within a few seconds, speak it again (once or twice).
    setTimeout(() => {
      if (gen !== this.gen || started || this.current !== u) return;
      // Online voices also drop an utterance now and then: retry once before giving up on them.
      if ((retry >= 1 || navigator.onLine === false) && this.fallBackFromOnline(voice)) {
        this.synth.cancel();
        setTimeout(() => { if (gen === this.gen) this.speakCurrent(gen); }, 80);
        return;
      }
      if (retry >= 2) { console.warn('Speech did not start'); this.pause(); return; }
      this.synth.cancel();
      setTimeout(() => { if (gen === this.gen) this.speakCurrent(gen, retry + 1); }, 80);
    }, 4000);
  }

  // Next sentence to read after i, passing over skipped ones (sentences.length if none).
  nextReadable(i) {
    let k = i + 1;
    while (k < this.sentences.length && this.skip[k]) k++;
    return k;
  }

  advance(gen) {
    this.offset = 0;
    const next = this.nextReadable(this.index);
    if (next < this.sentences.length) {
      // Pause after this sentence; across a skipped caption, the longest pause on the way (a paragraph pause).
      let gap = 0;
      for (let k = this.index; k < next; k++) gap = Math.max(gap, this.gaps[k] ?? 120);
      this.index = next;
      // Natural pause between sentences, longer at the end of a paragraph.
      setTimeout(() => { if (gen === this.gen) this.speakCurrent(gen); }, gap);
    } else {
      this.playing = false;
      this.gen++;
      this.onState(false);
      this.onEnd();
    }
  }

  // cancel() instead of speechSynthesis.pause(): pause() is broken on Android Chrome
  // and unreliable with Edge's online voices. The word offset makes resume seamless anyway.
  pause() {
    if (!this.playing) return;
    this.gen++;
    this.playing = false;
    this.synth.cancel();
    // Back up to the start of the word that was being spoken.
    const t = this.sentences[this.index] || '';
    let o = Math.min(this.offset || 0, t.length);
    while (o > 0 && !/\s/.test(t[o - 1])) o--;
    this.offset = o;
    this.onState(false);
  }

  stop() {
    this.gen++;
    this.playing = false;
    if (this.synth) this.synth.cancel();
    this.onState(false);
  }

  toggle() { this.playing ? this.pause() : this.resume(); }

  seek(i) {
    i = Math.min(Math.max(0, i), this.sentences.length - 1);
    if (this.playing) this.play(i);
    else { this.index = i; this.offset = 0; this.onSentence(i); }
  }

  // Jump to a character offset inside sentence i (used by the 10-second skip buttons).
  seekTo(i, offset = 0) {
    i = Math.min(Math.max(0, i), this.sentences.length - 1);
    if (this.playing) this.play(i, offset);
    else { this.index = i; this.offset = offset; this.onSentence(i); }
  }

  setGaps(g, skip) { this.gaps = g || []; this.skip = skip || []; }

  next() { this.seek(this.nextReadable(this.index)); }
  prev() {
    let k = this.index - 1;
    while (k > 0 && this.skip[k]) k--;
    this.seek(k);
  }

  // Settings changes take effect from the current sentence.
  setVoice(v) { this.voice = v; this.restartIfPlaying(); }
  setRate(r) { this.rate = r; this.restartIfPlaying(); }
  setPitch(p) { this.pitch = p; this.restartIfPlaying(); }
  setVolume(v) { this.volume = v; this.restartIfPlaying(); }
  restartIfPlaying() { if (this.playing) this.play(this.index, this.offset || 0); }

  preview(text) {
    this.pause();
    const u = new SpeechSynthesisUtterance(text);
    const voice = this.activeVoice();
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.rate = this.rate; u.pitch = this.pitch; u.volume = this.volume;
    this.current = u;
    this.synth.speak(u);
  }
}
