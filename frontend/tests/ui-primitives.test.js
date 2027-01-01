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

const ui = loadModule('src/components/ui/index.js');
const { BREAKPOINTS } = loadModule('src/styles/breakpoints.js');

function collectElements(node, matchFn, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, matchFn, out);
    return out;
  }
  if (matchFn(node)) out.push(node);
  if (node.props?.children) collectElements(node.props.children, matchFn, out);
  return out;
}

test('styles.css exposes complete Obsidian Scholar tokens matching breakpoints module', () => {
  const css = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'styles.css'), 'utf8');
  for (const token of [
    '--bg-canvas:',
    '--surface-0:',
    '--surface-1:',
    '--surface-2:',
    '--surface-3:',
    '--surface-overlay:',
    '--border-hairline:',
    '--border-subtle:',
    '--border-strong:',
    '--focus-ring:',
    '--disabled-primary-bg:',
    '--disabled-primary-text:',
    '--disabled-surface-bg:',
    '--disabled-danger-bg:',
    '--size-touch-min:',
    '--dur-fast:',
    '--dur-base:',
    '--ease-out:',
    '--z-overlay:',
    '--z-modal:',
    '.ui-btn--primary',
    '.ui-input',
    '.ui-card--surface',
    '.ui-badge--accent',
    '.ui-tabs',
    '.ui-spinner'
  ]) {
    assert.equal(css.includes(token), true, `Missing required token/primitive CSS rule: ${token}`);
  }
  assert.deepEqual(BREAKPOINTS, {
    XS: 360,
    SM: 520,
    MD: 600,
    TABLET: 768,
    NAV: 860,
    SPLIT: 1024,
    DESKTOP: 1280
  });
});

test('Button renders variants, disabled state, and loading busy semantics safely in SSR', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(ui.Button, { variant: 'primary', size: 'lg', block: true }, 'Join'),
      React.createElement(ui.Button, { variant: 'danger', size: 'compact', loading: true, loadingLabel: 'Sending…' }, 'Send')
    )
  );
  assert.match(html, /class="ui-btn ui-btn--primary ui-btn--lg ui-btn--block"/);
  assert.match(html, /class="ui-btn ui-btn--danger ui-btn--compact"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /ui-spinner/);
  assert.match(html, /Sending…/);
});

test('Field, TextInput, OtpInput, TextArea, and SelectField preserve ARIA describedby and validation states', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      'form',
      null,
      React.createElement(
        ui.Field,
        { id: 'emailInp', label: 'College email', hint: 'Institutional domain', error: 'Invalid address' },
        React.createElement(ui.TextInput, { id: 'emailInp', invalid: true, describedBy: 'emailInp-hint emailInp-error' })
      ),
      React.createElement(ui.OtpInput, { id: 'otpInp' }),
      React.createElement(ui.TextArea, { id: 'bioInp', rows: 3 }),
      React.createElement(
        ui.SelectField,
        { id: 'yrInp' },
        React.createElement('option', { value: '2027' }, 'Class of 2027')
      )
    )
  );
  assert.match(html, /for="emailInp"/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /aria-describedby="emailInp-hint emailInp-error"/);
  assert.match(html, /role="alert">Invalid address/);
  assert.match(html, /class="ui-input otp-input"/);
  assert.match(html, /inputMode="numeric"|inputmode="numeric"/);
  assert.match(html, /autocomplete="one-time-code"|autoComplete="one-time-code"/);
  assert.match(html, /ui-textarea/);
  assert.match(html, /ui-select/);
});

test('Card, Badge, Alert, EmptyState, and LoadingState preserve contracts cleanly', () => {
  const html = renderToStaticMarkup(
    React.createElement(
      ui.Card,
      { variant: 'elevated', padding: 'sm' },
      React.createElement(ui.Badge, { tone: 'success', dot: true }, 'Live'),
      React.createElement(ui.Alert, { variant: 'notice', tone: 'info' }, 'Preserved notice contract'),
      React.createElement(ui.EmptyState, { title: 'Empty view', description: 'No records.' }),
      React.createElement(ui.LoadingState, { message: 'Loading queue…', detail: 'Please wait.' })
    )
  );
  assert.match(html, /ui-card--elevated ui-card--pad-sm/);
  assert.match(html, /ui-badge--success/);
  assert.match(html, /ui-badge-dot/);
  assert.match(html, /class="matchmaking-notice matchmaking-notice-info"/);
  assert.match(html, /class="profile-empty-card ui-empty-state"/);
  assert.match(html, /ui-loading-state/);
  assert.match(html, /Loading queue…/);
});

test('TabGroup handles roving Arrow/Home/End keyboard selection in tablist mode and toggle group aria-pressed', () => {
  let selected = 'one';
  const tree = ui.TabGroup({
    mode: 'tablist',
    ariaLabel: 'Sample tabs',
    value: selected,
    onChange: next => { selected = next; },
    items: [
      { key: 'one', label: 'First' },
      { key: 'two', label: 'Second', disabled: true },
      { key: 'three', label: 'Third' }
    ]
  });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /role="tablist"/);
  assert.match(html, /aria-selected="true"/);

  const buttons = collectElements(tree, n => n.type === 'button');
  assert.equal(buttons.length, 3);
  let prevented = false;
  buttons[0].props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(selected, 'three', 'ArrowRight skips disabled middle tab');

  buttons[2].props.onKeyDown({ key: 'Home', preventDefault: () => {} });
  assert.equal(selected, 'one');
  buttons[0].props.onKeyDown({ key: 'End', preventDefault: () => {} });
  assert.equal(selected, 'three');
});

test('Modal renders accessible dialog attributes, Escape handler, and Tab trap cleanly', () => {
  const closedHtml = renderToStaticMarkup(React.createElement(ui.Modal, { open: false, ariaLabel: 'Hidden' }, 'Body'));
  assert.equal(closedHtml, '');

  let closed = 0;
  const openEl = ui.Modal({
    open: true,
    onClose: () => { closed += 1; },
    ariaLabel: 'Auth modal',
    closeAriaLabel: 'Dismiss dialog',
    children: 'Inner body'
  });
  const openHtml = renderToStaticMarkup(openEl);
  assert.match(openHtml, /role="dialog" aria-modal="true" aria-label="Auth modal"/);
  assert.match(openHtml, /class="overlay-backdrop"/);
  assert.match(openHtml, /aria-hidden="true"/);
  assert.match(openHtml, /tabindex="-1"/i);
  assert.equal((openHtml.match(/aria-label="Dismiss dialog"/g) || []).length, 1);
  assert.match(openHtml, /Inner body/);

  let escPrevented = false;
  let escStopped = false;
  openEl.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => { escPrevented = true; },
    stopPropagation: () => { escStopped = true; }
  });
  assert.equal(escPrevented, true);
  assert.equal(escStopped, true);
  assert.equal(closed, 1);

  // Fallback dialog selector ignores outside .overlay-backdrop even without dialogRef
  const backdropBtn = { disabled: false, classList: { contains: c => c === 'overlay-backdrop' }, getAttribute: () => null, focused: 0, focus() { this.focused += 1; } };
  const firstBtn = { disabled: false, getAttribute: () => null, focused: 0, focus() { this.focused += 1; } };
  const lastBtn = { disabled: false, getAttribute: () => null, focused: 0, focus() { this.focused += 1; } };
  const innerDialog = {
    ownerDocument: { activeElement: lastBtn },
    querySelectorAll: () => [firstBtn, lastBtn]
  };
  const overlayEl = {
    querySelector: sel => (sel === '.ui-modal-dialog' ? innerDialog : null),
    querySelectorAll: () => [backdropBtn, firstBtn, lastBtn]
  };
  let tabPrevented = false;
  openEl.props.onKeyDown({
    key: 'Tab',
    shiftKey: false,
    currentTarget: overlayEl,
    preventDefault: () => { tabPrevented = true; }
  });
  assert.equal(tabPrevented, true);
  assert.equal(firstBtn.focused, 1);
  assert.equal(backdropBtn.focused, 0);

  // Single focusable element prevents Tab escape
  const loneBtn = { disabled: false, getAttribute: () => null, focused: 0, focus() { this.focused += 1; } };
  const loneDialog = {
    ownerDocument: { activeElement: loneBtn },
    querySelectorAll: () => [loneBtn]
  };
  let lonePrevented = false;
  openEl.props.onKeyDown({
    key: 'Tab',
    shiftKey: false,
    currentTarget: { querySelector: () => loneDialog },
    preventDefault: () => { lonePrevented = true; }
  });
  assert.equal(lonePrevented, true);
  assert.equal(loneBtn.focused, 1);

  // External activeElement snaps back into dialog bounds cleanly
  const strayEl = { id: 'outside' };
  const recoveryDialog = {
    ownerDocument: { activeElement: strayEl },
    querySelectorAll: () => [firstBtn, lastBtn]
  };
  firstBtn.focused = 0;
  lastBtn.focused = 0;
  openEl.props.onKeyDown({
    key: 'Tab',
    shiftKey: true,
    currentTarget: { querySelector: () => recoveryDialog },
    preventDefault: () => {}
  });
  assert.equal(lastBtn.focused, 1);
});

test('Step 1.44 regressions: TabGroup roving tabindex/nav mode, Alert role suppression, and styles.css remediation rules', () => {
  const tablistHtml = renderToStaticMarkup(ui.TabGroup({
    mode: 'tablist',
    ariaLabel: 'Profile tabs',
    value: 'two',
    items: [
      { key: 'one', id: 'tab-one', label: 'One' },
      { key: 'two', id: 'tab-two', label: 'Two', ariaControls: 'panel-two' },
      { key: 'three', id: 'tab-three', label: 'Three', disabled: true }
    ]
  }));
  assert.match(tablistHtml, /id="tab-one" type="button" role="tab" tabindex="-1" aria-selected="false"/i);
  assert.match(tablistHtml, /id="tab-two" type="button" role="tab" tabindex="0" aria-selected="true"[^>]*aria-controls="panel-two"/i);

  const navHtml = renderToStaticMarkup(ui.TabGroup({
    mode: 'nav',
    ariaLabel: 'Workspace',
    value: 'discover',
    items: [
      { key: 'discover', label: 'Discover', currentPage: true },
      { key: 'chats', label: 'Chats', currentPage: true }
    ]
  }));
  assert.equal(/role="tab"|role="group"|aria-pressed/.test(navHtml), false);
  assert.match(navHtml, /aria-current="page"/);

  const silentBannerHtml = renderToStaticMarkup(React.createElement(ui.Alert, {
    variant: 'banner',
    tone: 'info',
    role: null,
    ariaLive: 'off'
  }, 'Cooldown timer'));
  assert.equal(/role="/.test(silentBannerHtml), false);
  assert.match(silentBannerHtml, /aria-live="off"/);

  const css = fs.readFileSync(path.join(FRONTEND_DIR, 'src', 'styles.css'), 'utf8');
  assert.equal(css.includes('.brand-mark'), false, 'Dead .brand-mark CSS must remain removed');
  assert.match(css, /@media \(max-width: 860px\), \(pointer: coarse\)/);
  assert.match(css, /\.profile-interest-chip button\s*\{[\s\S]*min-width:\s*var\(--size-touch-min\)/);
  assert.match(css, /\.profile-suggested-btn:disabled[\s\S]*var\(--disabled-surface-bg\)/);
  assert.match(css, /\.matchmaking-chat-input:disabled[\s\S]*var\(--disabled-surface-bg\)/);
  assert.match(css, /grid-template-areas:\s*'nav primary'\s*'account primary'/);
});

test('No inbox or conversation history concepts exist in standardized frontend components', () => {
  const componentFiles = [
    'src/App.jsx',
    'src/matchmaking/MatchmakingPanel.jsx',
    'src/matchmaking/SafetyActions.jsx',
    'src/components/brand/HeroBrandPreview.jsx'
  ];
  for (const rel of componentFiles) {
    const src = fs.readFileSync(path.join(FRONTEND_DIR, rel), 'utf8');
    assert.equal(/conversation history|recent chats|last-seen|previous partner list|restore ended match/i.test(src), false, `Forbidden inbox copy in ${rel}`);
  }
});
