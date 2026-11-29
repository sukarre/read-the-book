// Copies the web app into www/ for the Android build (Capacitor's webDir).
// The repo root itself stays the GitHub Pages site.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import './vendor.mjs';

const FILES = ['index.html', 'styles.css', 'app.js', 'extract.js', 'reader.js', 'segment.js', 'native.js',
  'manifest.webmanifest', 'icons'];
rmSync('www', { recursive: true, force: true });
mkdirSync('www', { recursive: true });
for (const f of FILES) cpSync(f, `www/${f}`, { recursive: true });
cpSync('vendor', 'www/vendor', { recursive: true }); // made by scripts/vendor.mjs
console.log('www/ ready');
