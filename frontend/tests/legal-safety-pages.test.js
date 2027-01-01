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
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://localhost:4000' })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const legalMod = loadModule('src/legal/LegalSafetyPages.jsx');
const {
  LEGAL_SECTIONS,
  legalHashFor,
  normalizeLegalSection,
  readLegalHash,
  renderLegalSafetyView
} = legalMod;
const AppMod = loadModule('src/App.jsx');
const App = AppMod.default;

test('Step 1.60 Phase E1: legal hash helpers normalize and validate all five legal and safety sections cleanly', () => {
  assert.deepEqual(
    LEGAL_SECTIONS.map(item => item.key),
    ['privacy-policy', 'terms', 'guidelines', 'eligibility', 'grievance']
  );
  for (const item of LEGAL_SECTIONS) {
    assert.equal(normalizeLegalSection(item.key), item.key);
    assert.equal(legalHashFor(item.key), `#legal/${item.key}`);
    assert.equal(readLegalHash(`#legal/${item.key}`), item.key);
  }
  assert.equal(readLegalHash('#legal/Privacy-Policy'), 'privacy-policy');
  assert.equal(readLegalHash('#legal/unknown'), null);
  assert.equal(readLegalHash('#moderation'), null);
  assert.equal(legalHashFor('javascript:alert(1)'), '');
});

test('Step 1.60 Phase E2: all five legal/safety pages render truthful content, Indian context, placeholders, and zero banned claims', () => {
  const combinedHtml = LEGAL_SECTIONS.map(section => renderToStaticMarkup(
    renderLegalSafetyView({
      section: section.key,
      matchingEnabled: false,
      isSignedIn: false,
      onBack: () => {}
    })
  )).join('\n');

  // Must cover all 5 subjects and separate chat content from moderation retention.
  assert.match(combinedHtml, /Digital Personal Data Protection Act, 2023/);
  assert.match(combinedHtml, /Information Technology Act, 2000/);
  assert.match(combinedHtml, /Never stored in the database/);
  assert.match(combinedHtml, /does not record or store call audio or video/i);
  assert.match(combinedHtml, /30 days after match end/);
  assert.match(combinedHtml, /90 days from creation/);
  assert.match(combinedHtml, /24 hours after an observed match ends/);
  assert.match(combinedHtml, /suspected underage/i);

  // Truthfulness disclosures: no identity guarantee, no absolute anonymity/security, explicit placeholders.
  assert.match(combinedHtml, /do NOT establish legal identity/i);
  assert.match(combinedHtml, /does not promise absolute anonymity or absolute security/i);
  assert.match(combinedHtml, /\[OPERATOR \/ LEGAL ENTITY NAME — PLACEHOLDER PENDING VERIFICATION\]/);
  assert.match(combinedHtml, /\[GRIEVANCE OFFICER NAME — PLACEHOLDER PENDING APPOINTMENT\]/);
  assert.match(combinedHtml, /\[GRIEVANCE CONTACT EMAIL — PLACEHOLDER PENDING VERIFIED DOMAIN SETUP\]/);

  // Zero forbidden phrasing or fabricated org registrations / PII leaks.
  assert.equal(/verified student|verified 18\+/i.test(combinedHtml), false);
  assert.equal(/\bRESEND_API_KEY\b|\bchatzy-db\b|\.env\b|password123|jwtSecret|\bCIN:|\bLLPIN:/.test(combinedHtml), false);
  assert.equal(/\bdangerouslySetInnerHTML\b/.test(fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'legal', 'LegalSafetyPages.jsx'), 'utf8')), false);
});

test('Step 1.60 Phase E3: App landing page and auth footer expose accessible navigation links for all five legal/safety pages', () => {
  const html = renderToStaticMarkup(React.createElement(App, { apiUrl: 'http://localhost:4000' }));
  const decoded = html.replaceAll('&amp;', '&');
  for (const item of LEGAL_SECTIONS) {
    assert.match(html, new RegExp(`href="#legal/${item.key}"`));
    assert.ok(decoded.includes(item.label), `Missing footer legal link label: ${item.label}`);
  }
  assert.match(html, /aria-label="Legal and safety information"/);
});

test('Step 1.62 AUD-61-03..06: runtime-accurate retention copy, CSS token validity, and ARIA tab/tabpanel semantics hold', () => {
  const disabledHtml = renderToStaticMarkup(
    renderLegalSafetyView({ section: 'privacy-policy', matchingEnabled: false, isSignedIn: false })
  );
  const enabledHtml = renderToStaticMarkup(
    renderLegalSafetyView({ section: 'privacy-policy', matchingEnabled: true, isSignedIn: true })
  );
  assert.match(disabledHtml, /automated background database retention sweeps are inactive on this server/i);
  assert.match(disabledHtml, /operates only when full matchmaking\/safety worker mode is enabled/i);
  assert.match(enabledHtml, /Live matching mode is enabled on this server: automated background retention sweeps run on a bounded schedule/i);
  assert.match(disabledHtml, /id="legal-tab-privacy-policy"/);
  assert.match(disabledHtml, /aria-controls="legal-panel-privacy-policy"/);
  assert.match(disabledHtml, /role="tabpanel"/);
  assert.match(disabledHtml, /aria-labelledby="legal-tab-privacy-policy"/);

  const cssSource = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'styles.css'), 'utf8');
  assert.equal(/--accent-border\b/.test(cssSource), false, 'styles.css must not reference undefined --accent-border');
  assert.match(cssSource, /border-color:\s*var\(--accent-soft-border\);/);
});
