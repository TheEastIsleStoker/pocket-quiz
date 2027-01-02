#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function copyOfflineKatex() {
  const katexDist = path.join(rootDir, 'node_modules', 'katex', 'dist');
  const vendorDir = path.join(rootDir, 'assets', 'vendor', 'katex');
  const fontsSrc = path.join(katexDist, 'fonts');
  const fontsDst = path.join(vendorDir, 'fonts');

  const mhchem = path.join(katexDist, 'contrib', 'mhchem.min.js');
  if (!fs.existsSync(mhchem)) {
    throw new Error(`[build-app] Required offline KaTeX extension missing: ${mhchem}`);
  }

  fs.mkdirSync(fontsDst, { recursive: true });
  fs.copyFileSync(path.join(katexDist, 'katex.min.js'), path.join(vendorDir, 'katex.min.js'));
  fs.copyFileSync(mhchem, path.join(vendorDir, 'mhchem.min.js'));

  // Rewrite katex.min.css to only reference .woff2 fonts so package stays lightweight & offline-friendly
  const rawCss = fs.readFileSync(path.join(katexDist, 'katex.min.css'), 'utf8');
  fs.writeFileSync(path.join(vendorDir, 'katex.min.css'), rawCss, 'utf8');

  let copiedFonts = 0;
  for (const fn of fs.readdirSync(fontsSrc)) {
    if (fn.endsWith('.woff2')) {
      fs.copyFileSync(path.join(fontsSrc, fn), path.join(fontsDst, fn));
      copiedFonts++;
    }
  }
  console.log(`[build-app] Synced offline KaTeX (katex.min.js, mhchem.min.js, katex.min.css, ${copiedFonts} woff2 fonts)`);
}

async function bundleApp() {
  const entry = path.join(rootDir, 'src', 'main.ts');
  const outfile = path.join(rootDir, 'assets', 'app.bundle.js');

  if (!fs.existsSync(entry)) {
    console.log('[build-app] src/main.ts not found yet, skipping bundle step.');
    return;
  }

  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    target: ['es2020'],
    outfile,
    sourcemap: false,
    minify: false,
    charset: 'utf8',
    banner: {
      js: '/* Pocket Quiz v2.0 — Bundled IIFE for zero-server file:// and HTTP usage */'
    }
  });

  const kb = (fs.statSync(outfile).size / 1024).toFixed(1);
  console.log(`[build-app] Built assets/app.bundle.js (${kb} KB)`);
}

copyOfflineKatex();
await bundleApp();
