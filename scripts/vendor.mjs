// Copies the PDF, OCR and Word libraries from node_modules into vendor/, so the app loads them
// from itself and works offline (the browser on this PC, the installed laptop app and the APK).
// Runs after `npm install` and before every APK build. vendor/ is not committed: a copy of the
// site without it (GitHub Pages) falls back to the CDN.
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const nm = 'node_modules/';
const out = 'vendor/';
rmSync(out, { recursive: true, force: true });
mkdirSync(out + 'pdfjs', { recursive: true });
mkdirSync(out + 'tesseract/core', { recursive: true });
mkdirSync(out + 'tesseract/lang', { recursive: true });

// pdf.js: library, worker, character maps (CJK and other encodings) and the 14 standard PDF fonts.
for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) cpSync(nm + 'pdfjs-dist/build/' + f, out + 'pdfjs/' + f);
cpSync(nm + 'pdfjs-dist/cmaps', out + 'pdfjs/cmaps', { recursive: true });
cpSync(nm + 'pdfjs-dist/standard_fonts', out + 'pdfjs/standard_fonts', { recursive: true });

// Tesseract OCR: library, worker, the LSTM engine (with and without SIMD) and English language data.
for (const f of ['tesseract.min.js', 'worker.min.js']) cpSync(nm + 'tesseract.js/dist/' + f, out + 'tesseract/' + f);
for (const f of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js']) {
  cpSync(nm + 'tesseract.js-core/' + f, out + 'tesseract/core/' + f);
}
cpSync(nm + '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', out + 'tesseract/lang/eng.traineddata.gz');

// Word (.docx) reader.
cpSync(nm + 'mammoth/mammoth.browser.min.js', out + 'mammoth.browser.min.js');

// Capacitor bridge (used only inside the Android app).
cpSync(nm + '@capacitor/core/dist/index.js', out + 'capacitor-core.js');

console.log('vendor/ ready');
