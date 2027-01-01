import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadModule(relPath) {
  const absPath = path.resolve(FRONTEND_DIR, relPath);
  const built = esbuild.buildSync({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent'
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const { ChatZyLogoMark, ChatZyWordmark } = loadModule('src/components/brand/ChatZyBrand.jsx');
const { default: HeroBrandPreview } = loadModule('src/components/brand/HeroBrandPreview.jsx');

test('Brand SVG asset uses Obsidian Scholar palette with zero legacy purple gradients', () => {
  const svg = fs.readFileSync(path.join(FRONTEND_DIR, 'public', 'chatzy-symbol.svg'), 'utf8');
  assert.match(svg, /^<svg\b[^>]*viewBox="0 0 64 64"/);
  assert.match(svg, /#0e1524/i);
  assert.match(svg, /#6de3cf/i);
  assert.match(svg, /#38bdf8/i);
  assert.equal(/#A778FF|#6A5CF6|#20D3DA/i.test(svg), false);
  assert.equal(fs.existsSync(path.join(FRONTEND_DIR, 'public', 'chatzy-home.png')), false);
});

test('index.html preconnects Google Fonts safely and preserves favicon and chatZy title', () => {
  const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');
  assert.match(html, /<meta name="theme-color" content="#090d16" \/>/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/fonts\.googleapis\.com" \/>/);
  assert.match(html, /<link rel="preconnect" href="https:\/\/fonts\.gstatic\.com" crossorigin \/>/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/chatzy-symbol\.svg" \/>/);
  assert.match(html, /<title>chatZy \| Your campus, connected<\/title>/);
});

test('styles.css configures Obsidian Scholar tokens, trimmed weights, selective mono, and reduced motion', () => {
  const css = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'styles.css'), 'utf8');
  assert.match(css, /DM\+Sans:wght@400;500;600;700/);
  assert.match(css, /JetBrains\+Mono:wght@500;600/);
  assert.match(css, /Manrope:wght@600;700;800/);
  assert.match(css, /display=swap/);
  assert.match(css, /--bg-canvas:\s*#090d16;/);
  assert.match(css, /--surface-1:\s*#0e1524;/);
  assert.match(css, /--surface-2:\s*#131d31;/);
  assert.match(css, /--font-mono:\s*'JetBrains Mono'/);
  assert.match(css, /\.otp-input[\s\S]*font-family:\s*var\(--font-mono\)/);
  assert.match(css, /\.workspace-nav-label-desktop[\s\S]*display:\s*inline/);
  assert.match(css, /\.workspace-nav-label-mobile[\s\S]*display:\s*none/);
  assert.match(css, /@media \(max-width: 860px\)[\s\S]*\.workspace-nav-label-desktop\s*\{\s*display:\s*none;\s*\}[\s\S]*\.workspace-nav-label-mobile\s*\{\s*display:\s*inline;\s*\}/);
  assert.match(css, /\.discovery-card\s*\{[\s\S]*min-width:\s*0;[\s\S]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /\.discovery-bio\s*\{[\s\S]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test('ChatZyBrand supports dark and light surfaces in SSR with unique SVG defs and accessible roles', () => {
  const dualHtml = renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(ChatZyWordmark, { size: 'md', surface: 'dark' }),
      React.createElement(ChatZyLogoMark, { size: 44, surface: 'light', decorative: false, label: 'chatZy emblem' })
    )
  );
  assert.match(dualHtml, /class="brand brand-md"/);
  assert.match(dualHtml, /class="brand-crest-svg is-light-surface"/);
  assert.match(dualHtml, /role="img" aria-label="chatZy emblem"/);
  assert.match(dualHtml, /#0e1524/);
  assert.match(dualHtml, /#0f766e/);
  assert.equal(/dangerouslySetInnerHTML/.test(fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'components', 'brand', 'ChatZyBrand.jsx'), 'utf8')), false);

  const gradIds = [...dualHtml.matchAll(/id="(czTeal-[^"]+)"/g)].map(m => m[1]);
  assert.equal(gradIds.length, 2);
  assert.notEqual(gradIds[0], gradIds[1], 'Concurrent SVG marks must avoid duplicate gradient IDs');
});

test('HeroBrandPreview renders vector/DOM artwork cleanly without banned copy or external images', () => {
  const heroHtml = renderToStaticMarkup(React.createElement(HeroBrandPreview));
  assert.match(heroHtml, /class="hero-art hero-brand-stage"/);
  assert.match(heroHtml, /data-preview-mode="discover"/);
  assert.match(heroHtml, /aria-pressed="true"/);
  assert.match(heroHtml, /aria-controls="[^"]+"/);
  assert.match(heroHtml, /role="region" aria-label="Discover preview"/);
  assert.equal(/<img\b/i.test(heroHtml), false);
  assert.equal(/chatzy-home\.png/.test(heroHtml), false);
  assert.equal(/verified student|verified 18\+/i.test(heroHtml), false);

  // Confirm no UI source modules reference the retired raster asset (hosting build-config.js retains inert _headers rule unchanged)
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(ent => {
    const p = path.join(dir, ent.name);
    return ent.isDirectory() ? walk(p) : [p];
  });
  for (const file of walk(path.join(FRONTEND_DIR, 'src'))) {
    if (file.endsWith(`${path.sep}build-config.js`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('chatzy-home.png'), false, `Stale hero PNG reference in ${file}`);
  }
});
