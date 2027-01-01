import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ADMIN_PAGE_LIMITS,
  ADMIN_REPORT_FILTERS,
  MODERATION_ACTIONS,
  buildAdminReportsUrl,
  createOperationUuid,
  fetchAdminReports,
  formatAdminErrorMessage,
  isActionAllowedForStatus,
  isUuidV4,
  submitAdminReview,
  validateAdminListParams,
  validateAdminReviewInput
} from '../src/safety/admin-api.js';
import { resolveColdStartPolicy } from '../src/cold-start.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const ReactCjs = requireFromPkg('react');
const { createRoot } = requireFromPkg('react-dom/client');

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
      __CHATZY_PROD_API_URL__: JSON.stringify('https://api-staging.example.invalid'),
      'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://127.0.0.1:4000' })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const { default: AdminModerationPanel, renderAdminModerationView } = loadModule('src/safety/AdminModerationPanel.jsx');
const { default: App } = loadModule('src/App.jsx');

const REPORT_1 = '11111111-1111-4111-8111-111111111111';
const REPORT_2 = '22222222-2222-4222-8222-222222222222';
const MATCH_1 = '33333333-3333-4333-8333-333333333333';
const MATCH_2 = '44444444-4444-4444-8444-444444444444';

function sampleReport(overrides = {}) {
  return {
    reportId: REPORT_1,
    matchId: MATCH_1,
    category: 'harassment',
    status: 'OPEN',
    createdAt: 1735000000000,
    reviewedAt: null,
    resolution: null,
    reviewVersion: 0,
    ...overrides
  };
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function htmlRes(html = '<html><body>Starting</body></html>', status = 502) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html' }
  });
}

function makeDomEnv() {
  const prev = {
    actFlag: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement
  };

  class MiniEvent {
    constructor(type, { bubbles = true, cancelable = true } = {}) {
      this.type = type;
      this.bubbles = Boolean(bubbles);
      this.cancelable = Boolean(cancelable);
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
    stopImmediatePropagation() { this.propagationStopped = true; }
  }

  class MiniNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._cap = new Map();
      this._bub = new Map();
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, refNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (!refNode) { this.childNodes.push(child); return child; }
      const idx = this.parentNode ? this.childNodes.indexOf(refNode) : this.childNodes.indexOf(refNode);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    addEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const map = cap ? this._cap : this._bub;
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    }
    removeEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      (cap ? this._cap : this._bub).get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      if (!event.target) event.target = this;
      const path = [];
      let c = this;
      while (c) { path.push(c); c = c.parentNode; }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        event.currentTarget = path[i];
        const set = path[i]._cap.get(event.type);
        if (set) for (const handler of [...set]) handler.call(path[i], event);
        if (event.propagationStopped) return !event.defaultPrevented;
      }
      for (let i = 0; i < path.length; i += 1) {
        event.currentTarget = path[i];
        const set = path[i]._bub.get(event.type);
        if (set) for (const handler of [...set]) handler.call(path[i], event);
        if (event.propagationStopped || !event.bubbles) break;
      }
      return !event.defaultPrevented;
    }
    querySelectorAll(selector) {
      const matches = [];
      const visit = node => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (matchesSelector(child, selector)) matches.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return matches;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  function matchesSelector(el, selector) {
    const raw = String(selector).trim();
    if (!raw) return false;
    if (raw.includes(',')) {
      return raw.split(',').some(part => matchesSelector(el, part));
    }
    let rest = raw;
    const negations = [];
    rest = rest.replace(/:not\(([^)]+)\)/g, (_m, inner) => {
      negations.push(inner.trim());
      return '';
    });
    for (const neg of negations) {
      if (matchesSelector(el, neg)) return false;
    }
    const tagMatch = /^([a-zA-Z0-9*]+)/.exec(rest);
    if (tagMatch) {
      if (tagMatch[1] !== '*' && el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const idMatch = /^#([a-zA-Z0-9_-]+)/.exec(rest);
    if (idMatch) {
      if (el.getAttribute('id') !== idMatch[1]) return false;
      rest = rest.slice(idMatch[0].length);
    }
    for (const clsMatch of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
      const classes = String(el.className || '').split(/\s+/).filter(Boolean);
      if (!classes.includes(clsMatch[1])) return false;
    }
    for (const [, attr, expected] of rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)) {
      const actual = attr === 'type' ? el.type : el.getAttribute(attr);
      if (actual === null || actual === undefined) return false;
      if (expected !== undefined && actual !== expected) return false;
    }
    return true;
  }

  class MiniText extends MiniNode {
    constructor(text, doc) { super(3, doc); this._data = String(text ?? ''); }
    get nodeValue() { return this._data; }
    set nodeValue(v) { this._data = String(v ?? ''); }
    get textContent() { return this._data; }
    set textContent(v) { this._data = String(v ?? ''); }
  }

  class MiniElement extends MiniNode {
    constructor(tag, doc) {
      super(1, doc);
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._attrs = new Map();
      this._disabled = false;
      this.style = { setProperty() {}, removeProperty() {} };
      this.onchange = null;
      this.onclick = null;
    }
    get textContent() { return this.childNodes.map(c => c.textContent ?? '').join(''); }
    set textContent(v) {
      while (this.childNodes.length) this.removeChild(this.childNodes[0]);
      if (v !== '' && v != null) this.appendChild(new MiniText(String(v), this.ownerDocument));
    }
    get className() { return this._attrs.get('class') ?? ''; }
    set className(v) { this.setAttribute('class', v); }
    setAttribute(k, v) {
      const key = String(k);
      this._attrs.set(key, String(v));
      if (key === 'disabled') this._disabled = true;
    }
    getAttribute(k) { return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null; }
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'disabled') this._disabled = false;
    }
    hasAttribute(k) { return this._attrs.has(String(k)); }
    get disabled() { return Boolean(this._disabled); }
    set disabled(v) {
      this._disabled = Boolean(v);
      if (this._disabled) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }
    get type() { return this._attrs.get('type') ?? ''; }
    set type(v) { this._attrs.set('type', String(v)); }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  }

  class MiniHTMLElement extends MiniElement {}
  class MiniInputElement extends MiniHTMLElement {
    constructor(doc) { super('input', doc); this._checked = false; this._value = ''; this.type = 'text'; }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
  }
  class MiniSelectElement extends MiniHTMLElement {
    constructor(doc) {
      super('select', doc);
      this._value = '';
      this.multiple = false;
    }
    get type() { return this.multiple ? 'select-multiple' : 'select-one'; }
    get options() {
      const list = [];
      const visit = node => {
        for (const child of node.childNodes) {
          if (child.tagName === 'OPTION') list.push(child);
          visit(child);
        }
      };
      visit(this);
      return list;
    }
    get selectedIndex() {
      const opts = this.options;
      const idx = opts.findIndex(opt => opt.value === this._value || opt.selected);
      return idx >= 0 ? idx : (opts.length > 0 ? 0 : -1);
    }
    set selectedIndex(idx) {
      const opts = this.options;
      opts.forEach((opt, i) => { opt.selected = i === idx; });
      if (opts[idx]) this._value = opts[idx].value;
    }
    get value() { return this._value; }
    set value(v) {
      this._value = String(v ?? '');
      for (const opt of this.options) {
        opt.selected = opt.value === this._value;
      }
    }
  }
  class MiniOptionElement extends MiniHTMLElement {
    constructor(doc) {
      super('option', doc);
      this.selected = false;
      this.defaultSelected = false;
    }
    get value() { return this._attrs.has('value') ? this._attrs.get('value') : this.textContent; }
    set value(v) { this.setAttribute('value', String(v ?? '')); }
  }
  class MiniButtonElement extends MiniHTMLElement {
    get type() { return this._attrs.get('type') ?? 'submit'; }
    set type(v) { this._attrs.set('type', String(v)); }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    }
  }
  class MiniDoc extends MiniNode {
    constructor() {
      super(9, null);
      this.ownerDocument = this;
      this.activeElement = null;
      this.body = new MiniElement('body', this);
      this.onchange = null;
      this.oninput = null;
    }
    createElement(tag) {
      const lower = String(tag).toLowerCase();
      if (lower === 'input') return new MiniInputElement(this);
      if (lower === 'select') return new MiniSelectElement(this);
      if (lower === 'option') return new MiniOptionElement(this);
      if (lower === 'button') return new MiniButtonElement(tag, this);
      return new MiniHTMLElement(tag, this);
    }
    createElementNS(_ns, tag) { return this.createElement(tag); }
    createTextNode(text) { return new MiniText(text, this); }
    getElementById(id) { return this.querySelector(`#${id}`); }
    hasFocus() { return true; }
  }

  const doc = new MiniDoc();
  const hashListeners = new Set();
  doc.defaultView = {
    Event: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniHTMLElement,
    HTMLInputElement: MiniInputElement,
    HTMLSelectElement: MiniSelectElement,
    HTMLIFrameElement: MiniHTMLElement,
    location: { hash: '' },
    history: {
      replaceState(_s, _t, _u) {
        doc.defaultView.location.hash = '';
      }
    },
    addEventListener(type, fn) {
      if (type === 'hashchange') hashListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'hashchange') hashListeners.delete(fn);
    },
    dispatchHashChange(nextHash) {
      doc.defaultView.location.hash = nextHash;
      for (const fn of [...hashListeners]) fn();
    },
    document: doc
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = MiniNode;
  globalThis.Element = MiniElement;
  globalThis.HTMLElement = MiniHTMLElement;
  globalThis.HTMLInputElement = MiniInputElement;
  globalThis.HTMLSelectElement = MiniSelectElement;
  globalThis.HTMLIFrameElement = MiniHTMLElement;

  return {
    doc,
    MiniEvent,
    act: ReactCjs.act,
    dispatchHashChange: nextHash => doc.defaultView.dispatchHashChange(nextHash),
    setSelectValue(el, value) {
      Object.getOwnPropertyDescriptor(MiniSelectElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new MiniEvent('change', { bubbles: true }));
    },
    cleanup() {
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.actFlag;
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.Node = prev.Node;
      globalThis.Element = prev.Element;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.HTMLInputElement = prev.HTMLInputElement;
      globalThis.HTMLSelectElement = prev.HTMLSelectElement;
      globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    }
  };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

test('admin-api validation, URL encoding, UUIDv4 generation, and action state rules', () => {
  assert.deepEqual(ADMIN_REPORT_FILTERS, ['ALL', 'OPEN', 'REVIEWING', 'RESOLVED', 'DISMISSED']);
  assert.deepEqual(ADMIN_PAGE_LIMITS, [10, 25]);
  assert.equal(isUuidV4(REPORT_1), true);
  assert.equal(isUuidV4('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase()), false);
  assert.equal(isUuidV4('not-a-uuid'), false);

  const generated = createOperationUuid();
  assert.equal(isUuidV4(generated), true);
  assert.throws(() => createOperationUuid({}), /Web Crypto/);

  assert.equal(validateAdminListParams({ limit: 0 }).ok, false);
  assert.equal(validateAdminListParams({ limit: 26 }).ok, false);
  assert.equal(validateAdminListParams({ status: 'UNKNOWN' }).ok, false);
  assert.equal(validateAdminListParams({ cursor: 'bad cursor' }).ok, false);

  assert.equal(
    buildAdminReportsUrl('https://api.chatzy.test/', { limit: 10, status: 'ALL', cursor: null }),
    'https://api.chatzy.test/api/admin/safety/reports?limit=10'
  );
  assert.equal(
    buildAdminReportsUrl('https://api.chatzy.test', { limit: 25, status: 'OPEN', cursor: 'cur_123' }),
    'https://api.chatzy.test/api/admin/safety/reports?limit=25&status=OPEN&cursor=cur_123'
  );

  const validReview = validateAdminReviewInput({
    reportId: REPORT_1,
    operationId: generated,
    expectedReviewVersion: 0,
    status: 'RESOLVED',
    resolution: 'account_suspended',
    extraIgnored: 'should-not-leak'
  });
  assert.equal(validReview.ok, true);
  assert.deepEqual(Object.keys(validReview.payload).sort(), ['expectedReviewVersion', 'operationId', 'resolution', 'status']);

  assert.equal(validateAdminReviewInput({ reportId: 'bad', operationId: generated, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }).ok, false);
  assert.equal(validateAdminReviewInput({ reportId: REPORT_1, operationId: generated, expectedReviewVersion: 0, status: 'RESOLVED', resolution: null }).ok, false);
  assert.equal(validateAdminReviewInput({ reportId: REPORT_1, operationId: generated, expectedReviewVersion: -1, status: 'DISMISSED', resolution: 'dismissed' }).ok, false);

  const startAction = MODERATION_ACTIONS.find(a => a.key === 'start_review');
  const suspendAction = MODERATION_ACTIONS.find(a => a.key === 'resolve_suspend');
  assert.equal(isActionAllowedForStatus(startAction, 'OPEN'), true);
  assert.equal(isActionAllowedForStatus(startAction, 'REVIEWING'), false);
  assert.equal(isActionAllowedForStatus(suspendAction, 'REVIEWING'), true);
  assert.equal(isActionAllowedForStatus(suspendAction, 'RESOLVED'), false);
});

test('admin-api fails closed without retrying 401/403/404 and never auto-retries POST mutations', async () => {
  for (const [status, code, expectedMsg] of [
    [401, 'UNAUTHORIZED_SESSION', /Sign in again/i],
    [403, 'ADMIN_FORBIDDEN', /access denied/i],
    [404, null, /unavailable/i]
  ]) {
    let calls = 0;
    await assert.rejects(
      () => fetchAdminReports({
        baseUrl: 'https://api.example.invalid',
        policy: resolveColdStartPolicy('https://api.example.invalid', { maxWaitMs: 5000, maxAttempts: 4, initialDelayMs: 1 }),
        fetchImpl: async () => {
          calls += 1;
          return status === 404
            ? jsonRes({ error: 'Not found' }, 404)
            : jsonRes({ ok: false, code, message: 'Server message' }, status);
        }
      }),
      err => {
        assert.equal(err.status, status);
        if (code) assert.equal(err.serverCode, code);
        assert.match(err.message, expectedMsg);
        return true;
      }
    );
    assert.equal(calls, 1, `status ${status} must not cold-start retry`);
  }

  // GET retries cold-start HTML once and succeeds
  let getAttempts = 0;
  const listResult = await fetchAdminReports({
    baseUrl: 'https://api.example.invalid',
    policy: resolveColdStartPolicy('https://api.example.invalid', { maxWaitMs: 5000, maxAttempts: 3, initialDelayMs: 1, attemptTimeoutMs: 500 }),
    fetchImpl: async () => {
      getAttempts += 1;
      if (getAttempts === 1) return htmlRes();
      return jsonRes({ ok: true, code: 'REPORTS_LISTED', reports: [sampleReport()], nextCursor: null }, 200);
    }
  });
  assert.equal(getAttempts, 2);
  assert.equal(listResult.reports.length, 1);

  // POST sends strictly once and marks WRITE_OUTCOME_UNKNOWN / 409 codes accurately
  let postAttempts = 0;
  const opId = createOperationUuid();
  await assert.rejects(
    () => submitAdminReview({
      baseUrl: 'https://api.example.invalid',
      reportId: REPORT_1,
      operationId: opId,
      expectedReviewVersion: 0,
      status: 'RESOLVED',
      resolution: 'account_suspended',
      fetchImpl: async () => {
        postAttempts += 1;
        return jsonRes({ ok: false, code: 'WRITE_OUTCOME_UNKNOWN', message: 'The result is not yet confirmed.' }, 503);
      }
    }),
    err => err.status === 503 && err.serverCode === 'WRITE_OUTCOME_UNKNOWN' && err.uncertainOutcome === true
  );
  assert.equal(postAttempts, 1, 'POST moderation action must never auto-retry');

  assert.match(
    formatAdminErrorMessage({ status: 409, serverCode: 'SELF_SUSPENSION_NOT_ALLOWED' }),
    /Self-suspension is blocked/
  );
});

test('renderAdminModerationView renders access barriers, empty queue, details, confirmation, and zero leaks', () => {
  const user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', displayName: 'Admin One', collegeDomain: 'college.test' };

  // Unauthorized & Forbidden views never leak queue items
  const forbiddenHtml = renderToStaticMarkup(React.createElement(renderAdminModerationView, {
    user,
    queueState: { status: 'forbidden', reports: [sampleReport()], nextCursor: null, error: 'Moderation access denied.' }
  }));
  assert.match(forbiddenHtml, /Administrator access required/);
  assert.equal(forbiddenHtml.includes(REPORT_1), false);

  // Ready empty filtered state
  const emptyHtml = renderToStaticMarkup(React.createElement(renderAdminModerationView, {
    user,
    filters: { status: 'DISMISSED', limit: 10 },
    queueState: { status: 'ready', reports: [], nextCursor: null, error: '' }
  }));
  assert.match(emptyHtml, /No dismissed reports/);

  // Destructive confirmation view without banned phrases or email exposure
  const confirmHtml = renderToStaticMarkup(React.createElement(renderAdminModerationView, {
    user,
    queueState: { status: 'ready', reports: [sampleReport()], nextCursor: 'cur_2', pageIndex: 0, canGoPrev: false, error: '' },
    selectedReportId: REPORT_1,
    pendingConfirm: { actionKey: 'resolve_suspend', reportId: REPORT_1, operationId: '55555555-5555-4555-8555-555555555555' }
  }));
  assert.match(confirmHtml, /High-consequence account suspension/);
  assert.match(confirmHtml, /Confirm Resolve · Suspend account/);
  assert.equal(/verified student|verified 18\+|@college\.test/i.test(confirmHtml), false);
});

test('Mounted AdminModerationPanel enforces auth/forbidden/disabled states, pagination, confirmations, duplicate guard, and idempotent retry', async () => {
  const dom = makeDomEnv();
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);
  const user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', displayName: 'Admin One', collegeDomain: 'college.test' };

  try {
    // 1. Forbidden non-admin sees clean access error and zero report controls
    await dom.act(async () => {
      root.render(ReactCjs.createElement(AdminModerationPanel, {
        user,
        apiUrl: 'http://127.0.0.1:4000',
        fetchImpl: async () => jsonRes({ ok: false, code: 'ADMIN_FORBIDDEN', message: 'Action unavailable.' }, 403)
      }));
      await flush();
    });
    assert.match(container.textContent, /Administrator access required/);
    assert.equal(container.querySelectorAll('.admin-report-row').length, 0);

    // 2. Disabled matchmaking runtime (404) renders clean unavailable state
    await dom.act(async () => {
      root.render(ReactCjs.createElement(AdminModerationPanel, {
        user: { ...user, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
        apiUrl: 'http://127.0.0.1:4000',
        fetchImpl: async () => jsonRes({ error: 'Not found' }, 404)
      }));
      await flush();
    });
    assert.match(container.textContent, /Moderation endpoint unavailable/);

    // 3. Full interactive workflow: page 1 -> next -> prev -> filter -> confirm suspend -> duplicate guard -> 503 same operationId retry -> 409 conflict
    const requests = [];
    let deferredResolve = null;
    let mode = 'normal';

    const interactiveFetch = async (url, init = {}) => {
      requests.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if ((init.method || 'GET') === 'GET') {
        const parsed = new URL(url);
        const status = parsed.searchParams.get('status');
        const cursor = parsed.searchParams.get('cursor');
        if (cursor === 'page2_cursor') {
          return jsonRes({
            ok: true,
            code: 'REPORTS_LISTED',
            reports: [sampleReport({ reportId: REPORT_2, matchId: MATCH_2, category: 'spam', status: 'REVIEWING', reviewVersion: 1 })],
            nextCursor: null
          });
        }
        if (status === 'OPEN') {
          return jsonRes({
            ok: true,
            code: 'REPORTS_LISTED',
            reports: [sampleReport({ reviewVersion: mode === 'conflict_updated' ? 2 : 0 })],
            nextCursor: null
          });
        }
        return jsonRes({
          ok: true,
          code: 'REPORTS_LISTED',
          reports: [sampleReport({ reviewVersion: mode === 'conflict_updated' ? 2 : 0 })],
          nextCursor: 'page2_cursor'
        });
      }

      if (mode === 'deferred') {
        return await new Promise(resolve => { deferredResolve = resolve; });
      }
      if (mode === 'uncertain_once') {
        mode = 'normal';
        return jsonRes({ ok: false, code: 'WRITE_OUTCOME_UNKNOWN', message: 'The result is not yet confirmed.' }, 503);
      }
      if (mode === 'self_suspend') {
        mode = 'normal';
        return jsonRes({ ok: false, code: 'SELF_SUSPENSION_NOT_ALLOWED', message: 'Another administrator must review this action.' }, 409);
      }
      if (mode === 'conflict') {
        mode = 'conflict_updated';
        return jsonRes({ ok: false, code: 'REVIEW_CONFLICT', message: 'Review state changed.' }, 409);
      }
      return jsonRes({
        ok: true,
        code: 'REVIEW_APPLIED',
        applied: true,
        operationId: JSON.parse(init.body).operationId,
        report: sampleReport({
          status: JSON.parse(init.body).status,
          resolution: JSON.parse(init.body).resolution,
          reviewedAt: 1735000010000,
          reviewVersion: JSON.parse(init.body).expectedReviewVersion + 1
        })
      });
    };

    const btnByText = text => container.querySelectorAll('button').find(b => b.textContent.includes(text));

    await dom.act(async () => {
      root.render(ReactCjs.createElement(AdminModerationPanel, {
        user: { ...user, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
        apiUrl: 'http://127.0.0.1:4000',
        fetchImpl: interactiveFetch
      }));
      await flush();
    });
    assert.match(container.textContent, new RegExp(REPORT_1));
    assert.match(container.textContent, new RegExp(MATCH_1));

    // Pagination forward & back
    await dom.act(async () => { btnByText('Next page').click(); await flush(); });
    assert.match(container.textContent, new RegExp(REPORT_2));
    assert.match(container.textContent, /Page 2/);
    await dom.act(async () => { btnByText('Previous page').click(); await flush(); });
    assert.match(container.textContent, new RegExp(REPORT_1));
    assert.match(container.textContent, /Page 1/);

    // Filter to OPEN
    await dom.act(async () => { btnByText('Open').click(); await flush(); });
    assert.ok(requests.some(r => r.url.includes('status=OPEN')));

    // Page size select triggers limit=25
    const limitSelect = container.querySelector('.admin-limit-select');
    await dom.act(async () => { dom.setSelectValue(limitSelect, '25'); await flush(); });
    assert.ok(requests.some(r => r.url.includes('limit=25')));

    // Confirmation renders after action grid in DOM order, separates button variants, traps Tab/Escape, and restores focus cleanly.
    const beforeConfirmPosts = requests.filter(r => r.method === 'POST').length;
    const resolveNoActionBtn = btnByText('Resolve · No action');
    const dismissBtn = btnByText('Dismiss report');
    const suspendBtn = btnByText('Resolve · Suspend account');
    assert.equal(resolveNoActionBtn.className.includes('ui-btn--secondary'), true);
    assert.equal(dismissBtn.className.includes('ui-btn--ghost'), true);
    assert.equal(suspendBtn.className.includes('ui-btn--danger'), true);

    await dom.act(async () => { suspendBtn.focus(); suspendBtn.click(); });
    const confirmBox = container.querySelector('.admin-confirm-box');
    const actionsGrid = container.querySelector('.admin-action-grid');
    assert.ok(confirmBox && actionsGrid);
    const allNodes = container.querySelectorAll('*');
    assert.ok(allNodes.indexOf(confirmBox) > allNodes.indexOf(actionsGrid), 'Confirmation dialog must render after action grid in DOM order');
    assert.match(container.textContent, /High-consequence account suspension/);
    assert.equal(requests.filter(r => r.method === 'POST').length, beforeConfirmPosts);

    const cancelConfirmBtn = btnByText('Cancel');
    const confirmApplyBtn = btnByText('Confirm Resolve · Suspend account');
    assert.equal(dom.doc.activeElement === cancelConfirmBtn, true, 'Opening destructive confirmation must focus safe Cancel button');
    // Cancel is the last focusable button: Tab wraps forward to Confirm, then Shift+Tab wraps back to Cancel
    await dom.act(async () => {
      const e = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      e.key = 'Tab';
      e.shiftKey = false;
      confirmBox.dispatchEvent(e);
    });
    assert.equal(dom.doc.activeElement === confirmApplyBtn, true, 'Tab from Cancel (last) must wrap focus to Confirm (first)');
    await dom.act(async () => {
      const e = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      e.key = 'Tab';
      e.shiftKey = true;
      confirmBox.dispatchEvent(e);
    });
    assert.equal(dom.doc.activeElement === cancelConfirmBtn, true, 'Shift+Tab from Confirm (first) must wrap focus back to Cancel (last)');
    // Escape closes confirmation box and restores focus back to triggering Suspend button
    await dom.act(async () => {
      const esc = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      esc.key = 'Escape';
      confirmBox.dispatchEvent(esc);
    });
    assert.equal(container.querySelector('.admin-confirm-box'), null);
    assert.equal(dom.doc.activeElement === suspendBtn, true, 'Escape must restore focus back to triggering Suspend button');

    // Self-suspension restriction surfaces cleanly and restores focus to surviving trigger button (REG-P3-1)
    mode = 'self_suspend';
    await dom.act(async () => { btnByText('Resolve · Suspend account').click(); });
    await dom.act(async () => { btnByText('Confirm Resolve · Suspend account').click(); await flush(); });
    assert.match(container.textContent, /Self-suspension is blocked/);
    assert.equal(dom.doc.activeElement === btnByText('Resolve · Suspend account'), true, 'REG-P3-1: Failed non-terminal confirm must restore focus to triggering action');

    // Uncertain 503 retains exact same operationId and focuses Retry control (REG-P3-1)
    mode = 'uncertain_once';
    await dom.act(async () => { btnByText('Resolve · No action').click(); });
    await dom.act(async () => { btnByText('Confirm Resolve · No action').click(); await flush(); });
    assert.match(container.textContent, /Pending operation ID/);
    const retryBtn = btnByText('Retry with same operation ID');
    assert.equal(dom.doc.activeElement === retryBtn, true, 'REG-P3-1: Uncertain 503 outcome must focus Retry button');
    const postsAfter503 = requests.filter(r => r.method === 'POST');
    const firstOpId = postsAfter503.at(-1).body.operationId;
    assert.equal(isUuidV4(firstOpId), true);

    await dom.act(async () => { retryBtn.click(); await flush(); });
    const retriedPost = requests.filter(r => r.method === 'POST').at(-1);
    assert.equal(retriedPost.body.operationId, firstOpId);
    assert.match(container.textContent, /This report has already been finalized as RESOLVED/);
    assert.equal(Boolean(dom.doc.activeElement && dom.doc.activeElement !== dom.doc.body), true, 'REG-P3-1: Terminal confirmation must restore focus to a logical surviving control');

    // Duplicate click protection while deferred mutation is in-flight
    await dom.act(async () => {
      root.render(ReactCjs.createElement(AdminModerationPanel, {
        user: { ...user, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
        apiUrl: 'http://127.0.0.1:4000',
        fetchImpl: interactiveFetch
      }));
      await flush();
    });
    mode = 'deferred';
    const postCountBefore = requests.filter(r => r.method === 'POST').length;
    await dom.act(async () => { btnByText('Start review').click(); });
    // Second click while in-flight must not emit a duplicate POST
    await dom.act(async () => {
      btnByText('Applying').click();
      btnByText('Resolve · No action').click();
    });
    assert.equal(requests.filter(r => r.method === 'POST').length, postCountBefore + 1);
    await dom.act(async () => {
      deferredResolve(jsonRes({
        ok: true,
        code: 'REVIEW_APPLIED',
        applied: true,
        operationId: requests.at(-1).body.operationId,
        report: sampleReport({ status: 'REVIEWING', reviewVersion: 1 })
      }));
      await flush();
    });
    assert.match(container.textContent, /Start review applied/);

    // Stale review conflict refreshes queue and keeps error visible
    mode = 'conflict';
    await dom.act(async () => { btnByText('Dismiss report').click(); });
    await dom.act(async () => { btnByText('Confirm Dismiss report').click(); await flush(); });
    assert.match(container.textContent, /stale review version/);
    assert.match(container.textContent, /v2/);
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('App.jsx hides Moderation from student nav, never fetches /api/admin/safety on mount, opens only on #moderation, and resets on sign-out', async () => {
  const dom = makeDomEnv();
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);
  const requestedUrls = [];

  const fetchImpl = async (url, init = {}) => {
    requestedUrls.push(String(url));
    if (String(url).endsWith('/api/auth/me')) {
      return jsonRes({
        user: {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          email: 'mod@college.test',
          displayName: 'Mod One',
          collegeDomain: 'college.test'
        }
      });
    }
    if (String(url).endsWith('/api/health')) {
      return jsonRes({ ok: true, service: 'chatzy-api' });
    }
    if (String(url).startsWith('http://127.0.0.1:4000/api/profile/discover')) {
      return jsonRes({ profiles: [], hasMore: false, nextOffset: null, participatingColleges: ['college.test'] });
    }
    if (String(url).includes('/api/admin/safety/reports')) {
      return jsonRes({ ok: true, code: 'REPORTS_LISTED', reports: [sampleReport()], nextCursor: null });
    }
    if (String(url).endsWith('/api/auth/logout') && init.method === 'POST') {
      return jsonRes({ ok: true });
    }
    return jsonRes({ error: 'Not found' }, 404);
  };

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(App, {
        apiUrl: 'http://127.0.0.1:4000',
        fetchImpl
      }));
      await flush();
    });

    assert.equal(
      requestedUrls.some(u => u.includes('/api/admin/safety')),
      false,
      'Initial App sign-in mount must never fire unsolicited admin requests'
    );
    assert.equal(
      container.querySelectorAll('button').some(b => b.textContent.trim() === 'Moderation'),
      false,
      'Standard student navigation must not expose the Moderation entry'
    );

    await dom.act(async () => {
      dom.dispatchHashChange('#moderation');
      await flush();
    });

    assert.equal(requestedUrls.some(u => u.includes('/api/admin/safety/reports')), true);
    assert.match(container.textContent, /Moderation report queue/);
    assert.match(container.textContent, new RegExp(REPORT_1));

    const signOutBtn = container.querySelectorAll('button').find(b => b.textContent.includes('Sign out'));
    await dom.act(async () => {
      signOutBtn.click();
      await flush();
    });
    assert.equal(container.querySelector('.admin-moderation-workspace'), null);
    assert.equal(dom.doc.defaultView.location.hash, '');
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('admin-api executes real loopback HTTP GET & POST requests cleanly', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.url?.startsWith('/api/admin/safety/reports?') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, code: 'REPORTS_LISTED', reports: [sampleReport()], nextCursor: null }));
      return;
    }
    if (req.url === `/api/admin/safety/reports/${REPORT_1}/review` && req.method === 'POST') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          code: 'REVIEW_APPLIED',
          applied: true,
          operationId: body.operationId,
          report: sampleReport({ status: body.status, resolution: body.resolution, reviewVersion: 1 })
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const listed = await fetchAdminReports({ baseUrl, limit: 10, status: 'OPEN' });
  assert.equal(listed.reports.length, 1);

  const opId = createOperationUuid();
  const reviewed = await submitAdminReview({
    baseUrl,
    reportId: REPORT_1,
    operationId: opId,
    expectedReviewVersion: 0,
    status: 'DISMISSED',
    resolution: 'dismissed'
  });
  assert.equal(reviewed.applied, true);
  assert.equal(reviewed.report.status, 'DISMISSED');
  assert.equal(seen.length, 2);
});
