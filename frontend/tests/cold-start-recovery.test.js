import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  computeColdStartDelayMs,
  createSingleFlightCoordinator,
  executeMutationRequest,
  isRemoteHttpsOrigin,
  parseSafeJsonResponse,
  resolveColdStartPolicy,
  runBoundedGetWithColdStartRetry
} from '../src/cold-start.js';
import { createMatchmakingController } from '../src/matchmaking/controller.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const ReactCjs = requireFromPkg('react');
const { createRoot } = (() => {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    if (!globalThis.window || !globalThis.document) {
      const stubDoc = {
        oninput: null,
        onchange: null,
        createElement: () => ({ setAttribute() {}, style: {} })
      };
      globalThis.document = stubDoc;
      globalThis.window = { document: stubDoc };
    }
    return requireFromPkg('react-dom/client');
  } finally {
    if (hadWindow) globalThis.window = prevWin;
    else delete globalThis.window;
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
  }
})();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');

function loadCompiledApp({ viteApiUrl = 'https://api-staging.example.invalid' } = {}) {
  const absPath = path.resolve(FRONTEND_DIR, 'src/App.jsx');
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
      __CHATZY_PROD_API_URL__: JSON.stringify(viteApiUrl)
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports.default;
}

const StagingApp = loadCompiledApp({ viteApiUrl: 'https://api-staging.example.invalid' });

function makeFakeClock(initialNow = 10_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const scheduled = new Map();

  const timers = {
    setTimeout(fn, delayMs = 0) {
      const id = nextId++;
      scheduled.set(id, { id, fn, due: currentNow + Math.max(0, Number(delayMs) || 0) });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    }
  };

  async function flushMicrotasks(turns = 12) {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  async function advance(ms) {
    const target = currentNow + Math.max(0, ms);
    while (true) {
      let nextTask = null;
      for (const task of scheduled.values()) {
        if (task.due <= target && (!nextTask || task.due < nextTask.due || (task.due === nextTask.due && task.id < nextTask.id))) {
          nextTask = task;
        }
      }
      if (!nextTask) break;
      scheduled.delete(nextTask.id);
      currentNow = nextTask.due;
      nextTask.fn();
      await flushMicrotasks();
    }
    currentNow = target;
    await flushMicrotasks();
  }

  return {
    now: () => currentNow,
    timers,
    advance,
    flushMicrotasks,
    pendingCount: () => scheduled.size
  };
}

function makeMiniDomEnv() {
  const prev = {
    actFlag: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    navigator: globalThis.navigator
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
      this.eventPhase = 0;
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
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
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
      const idx = this.childNodes.indexOf(refNode);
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
        event.eventPhase = 1;
        const set = path[i]._cap.get(event.type);
        if (set) for (const handler of [...set]) handler.call(path[i], event);
        if (event.propagationStopped) return !event.defaultPrevented;
      }
      for (let i = 0; i < path.length; i += 1) {
        event.currentTarget = path[i];
        event.eventPhase = i === 0 ? 2 : 3;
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
            if (matchesMiniSelector(child, selector)) matches.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return matches;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  function matchesMiniSelector(el, selector) {
    let rest = String(selector).trim();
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
      this.oninput = null;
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
  class MiniHTMLIFrameElement extends MiniHTMLElement {}
  class MiniSelectElement extends MiniHTMLElement {
    constructor(doc) { super('select', doc); this._value = ''; this.multiple = false; }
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
      for (const opt of this.options) opt.selected = opt.value === this._value;
    }
  }
  class MiniOptionElement extends MiniHTMLElement {
    constructor(doc) { super('option', doc); this.selected = false; this.defaultSelected = false; }
    get value() { return this._attrs.has('value') ? this._attrs.get('value') : this.textContent; }
    set value(v) { this.setAttribute('value', String(v ?? '')); }
  }
  class MiniTextAreaElement extends MiniHTMLElement {
    constructor(doc) { super('textarea', doc); this._value = ''; }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
  }
  class MiniInputElement extends MiniHTMLElement {
    constructor(doc) { super('input', doc); this._checked = false; this._value = ''; this.type = 'text'; }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    click() {
      if (this.disabled) return;
      if (this.type === 'checkbox') this._checked = !this._checked;
      else if (this.type === 'radio') this._checked = true;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true }));
      this.dispatchEvent(new MiniEvent('change', { bubbles: true }));
    }
  }
  class MiniFormElement extends MiniHTMLElement {
    requestSubmit() {
      this.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
    }
  }
  class MiniButtonElement extends MiniHTMLElement {
    get type() { return this._attrs.get('type') ?? 'submit'; }
    set type(v) { this._attrs.set('type', String(v)); }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true }));
      if (this.type === 'submit') {
        let p = this.parentNode;
        while (p && p.tagName !== 'FORM') p = p.parentNode;
        p?.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
      }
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
      if (lower === 'textarea') return new MiniTextAreaElement(this);
      if (lower === 'button') return new MiniButtonElement(tag, this);
      if (lower === 'form') return new MiniFormElement(tag, this);
      if (lower === 'iframe') return new MiniHTMLIFrameElement(tag, this);
      return new MiniHTMLElement(tag, this);
    }
    createElementNS(_ns, tag) { return this.createElement(tag); }
    createTextNode(text) { return new MiniText(text, this); }
    getElementById(id) { return this.querySelector(`#${id}`); }
    hasFocus() { return true; }
  }

  const doc = new MiniDoc();
  doc.defaultView = {
    Event: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniHTMLElement,
    HTMLInputElement: MiniInputElement,
    HTMLSelectElement: MiniSelectElement,
    HTMLIFrameElement: MiniHTMLIFrameElement,
    document: doc,
    navigator: globalThis.navigator
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = MiniNode;
  globalThis.Element = MiniElement;
  globalThis.HTMLElement = MiniHTMLElement;
  globalThis.HTMLInputElement = MiniInputElement;
  globalThis.HTMLSelectElement = MiniSelectElement;
  globalThis.HTMLIFrameElement = MiniHTMLIFrameElement;

  const setInputValue = (el, value) => {
    Object.getOwnPropertyDescriptor(MiniInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new MiniEvent('input', { bubbles: true }));
    el.dispatchEvent(new MiniEvent('change', { bubbles: true }));
  };

  return {
    doc,
    act: ReactCjs.act,
    MiniEvent,
    setInputValue,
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

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
    json: async () => body
  };
}

function htmlResponse(html = '<!doctype html><html><body>Waking up</body></html>', status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
    text: async () => html,
    json: async () => { throw new SyntaxError('Unexpected token <'); }
  };
}

test('1. Cold-start retry policy and capped exponential backoff bounds', () => {
  assert.equal(isRemoteHttpsOrigin('https://api-staging.example.invalid'), true);
  assert.equal(isRemoteHttpsOrigin('http://localhost:4000'), false);
  assert.equal(isRemoteHttpsOrigin('https://localhost.:8443'), false);

  const localPolicy = resolveColdStartPolicy('http://localhost:4000');
  assert.equal(localPolicy.enabled, false);
  assert.equal(localPolicy.maxAttempts, 1);

  const stagingPolicy = resolveColdStartPolicy('https://api-staging.example.invalid');
  assert.equal(stagingPolicy.enabled, true);
  assert.equal(stagingPolicy.maxWaitMs, 65_000);
  assert.equal(stagingPolicy.attemptTimeoutMs, 10_000);

  // Exponential schedule caps per-delay and clamps cleanly inside remaining wake budget.
  assert.equal(computeColdStartDelayMs({ retryIndex: 0, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 50000 }), 1500);
  assert.equal(computeColdStartDelayMs({ retryIndex: 1, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 50000 }), 3000);
  assert.equal(computeColdStartDelayMs({ retryIndex: 2, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 50000 }), 6000);
  assert.equal(computeColdStartDelayMs({ retryIndex: 3, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 50000 }), 12000);
  assert.equal(computeColdStartDelayMs({ retryIndex: 5, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 4200 }), 4200);
  assert.equal(computeColdStartDelayMs({ retryIndex: 0, initialDelayMs: 1500, maxDelayMs: 12000, backoffFactor: 2, remainingMs: 0 }), 0);
});

test('2. Cold-start GET helper recovers across 503/502/network/HTML loading pages and refuses non-GET', async () => {
  await assert.rejects(
    () => runBoundedGetWithColdStartRetry({ method: 'POST', url: 'https://api-staging.example.invalid/api/auth/request-otp' }),
    { code: 'NON_IDEMPOTENT_RETRY_BLOCKED' }
  );

  const clock = makeFakeClock(50_000);
  const attempts = [];
  const retryEvents = [];
  const fetchImpl = async url => {
    attempts.push({ url, at: clock.now() });
    if (attempts.length === 1) return jsonResponse({ error: 'Starting' }, 503);
    if (attempts.length === 2) throw new TypeError('Failed to fetch');
    if (attempts.length === 3) return htmlResponse('<html><body>Render waking</body></html>', 200);
    return jsonResponse({ user: { id: 'u1', displayName: 'Ada', email: 'ada@college.edu' } }, 200);
  };

  const policy = resolveColdStartPolicy('https://api-staging.example.invalid', {
    maxWaitMs: 30_000,
    attemptTimeoutMs: 5_000,
    initialDelayMs: 1_000,
    maxDelayMs: 4_000,
    backoffFactor: 2,
    maxAttempts: 6
  });

  const promise = runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: 'https://api-staging.example.invalid/api/auth/me',
    fetchImpl,
    policy,
    now: clock.now,
    timers: clock.timers,
    onRetry: info => retryEvents.push(info)
  });

  await clock.flushMicrotasks();
  assert.equal(attempts.length, 1);
  await clock.advance(1_000);
  assert.equal(attempts.length, 2);
  await clock.advance(2_000);
  assert.equal(attempts.length, 3);
  await clock.advance(4_000);
  const res = await promise;
  assert.equal(attempts.length, 4);
  assert.equal(retryEvents.length, 3);
  assert.equal(res.body.user.id, 'u1');
  assert.equal(clock.pendingCount(), 0);
});

test('3. Cold-start deadline exhaustion stops cleanly and stops immediately on non-transient 401/403/500 JSON', async () => {
  const clock = makeFakeClock(100_000);
  let calls = 0;
  const policy = resolveColdStartPolicy('https://api-staging.example.invalid', {
    maxWaitMs: 3_500,
    attemptTimeoutMs: 1_000,
    initialDelayMs: 1_500,
    maxDelayMs: 5_000,
    backoffFactor: 2,
    maxAttempts: 10
  });

  const exhaustedPromise = runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: 'https://api-staging.example.invalid/api/auth/me',
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ error: 'Waking' }, 503);
    },
    policy,
    now: clock.now,
    timers: clock.timers
  });
  exhaustedPromise.catch(() => {});

  await clock.advance(10_000);
  await assert.rejects(() => exhaustedPromise, { status: 503 });
  assert.ok(calls >= 2 && calls <= 4, `Expected bounded retries before deadline, got ${calls}`);
  assert.equal(clock.pendingCount(), 0);

  // Non-transient status codes terminate on attempt 1 with zero retries.
  for (const status of [400, 401, 403, 429, 500]) {
    let statusCalls = 0;
    await assert.rejects(
      () => runBoundedGetWithColdStartRetry({
        method: 'GET',
        url: 'https://api-staging.example.invalid/api/auth/me',
        fetchImpl: async () => {
          statusCalls += 1;
          return jsonResponse({ error: status === 500 ? 'Internal server error' : 'Denied' }, status);
        },
        policy,
        now: clock.now,
        timers: clock.timers
      }),
      { status }
    );
    assert.equal(statusCalls, 1, `Status ${status} must not retry automatically`);
  }
});

test('4. HTML and truncated JSON handling on both GET and POST prevent silent sign-out or false success', async () => {
  await assert.rejects(
    () => parseSafeJsonResponse(htmlResponse('<html>Loading</html>', 200), { method: 'GET' }),
    { code: 'NON_JSON_RESPONSE', transient: true }
  );

  await assert.rejects(
    () => parseSafeJsonResponse(htmlResponse('<html>Bad Gateway</html>', 502), { method: 'POST' }),
    err => err.code === 'NON_JSON_RESPONSE' && err.uncertainOutcome === true && !/cancel/i.test(err.message)
  );

  await assert.rejects(
    () => parseSafeJsonResponse({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => null
    }, { method: 'GET' }),
    { code: 'INVALID_JSON_RESPONSE', transient: true }
  );
});

test('5. POST safety executes at most 1 attempt and timeout errors never imply server cancellation', async () => {
  const clock = makeFakeClock(20_000);
  let postCalls = 0;
  let capturedSignal = null;

  const pendingPost = executeMutationRequest({
    url: 'https://api-staging.example.invalid/api/auth/request-otp',
    options: { method: 'POST', body: JSON.stringify({ email: 'a@college.edu' }) },
    timeoutMs: 1_200,
    timers: clock.timers,
    fetchImpl: async (_url, opts) => {
      postCalls += 1;
      capturedSignal = opts.signal;
      return new Promise(() => {});
    }
  });
  pendingPost.catch(() => {});

  await clock.flushMicrotasks();
  assert.equal(postCalls, 1);
  await clock.advance(1_200);

  let caught;
  try {
    await pendingPost;
  } catch (err) {
    caught = err;
  }
  assert.equal(postCalls, 1, 'POST must never auto-retry on timeout');
  assert.equal(capturedSignal?.aborted, true);
  assert.equal(caught?.code, 'MUTATION_TIMEOUT');
  assert.equal(caught?.uncertainOutcome, true);
  assert.match(caught?.message, /may still have been processed/i);
  assert.equal(/cancel/i.test(caught?.message), false);
  assert.equal(clock.pendingCount(), 0);
});

test('6. Controller checkHealth() supports bounded cold-start recovery, deadline exhaustion, and abort on destroy/auth change', async () => {
  // 6a. Health recovers after 503 + HTML wake page into Phase 0 disabled state cleanly.
  const clockA = makeFakeClock(30_000);
  let callsA = 0;
  const ctrlA = createMatchmakingController({
    apiUrl: 'https://api-staging.example.invalid',
    authStatus: 'authenticated',
    userId: '00000000-0000-4000-8000-000000000001',
    coldStartMaxWaitMs: 10_000,
    coldStartAttemptTimeoutMs: 2_000,
    coldStartInitialDelayMs: 500,
    coldStartMaxDelayMs: 2_000,
    coldStartMaxAttempts: 5,
    now: clockA.now,
    timers: clockA.timers,
    fetchImpl: async () => {
      callsA += 1;
      if (callsA === 1) return jsonResponse({ error: 'Booting' }, 503);
      if (callsA === 2) return htmlResponse('<html>Wake</html>', 200);
      return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
    }
  });

  const startPromise = ctrlA.start();
  await clockA.flushMicrotasks();
  assert.equal(ctrlA.getHealth().status, 'checking');
  await clockA.advance(500);
  assert.equal(ctrlA.getHealth().status, 'checking');
  await clockA.advance(1_000);
  const startRes = await startPromise;
  assert.equal(callsA, 3);
  assert.equal(startRes.reason, 'disabled');
  assert.equal(ctrlA.getHealth().status, 'disabled');
  assert.equal(ctrlA.getSocketCount(), 0);
  assert.equal(clockA.pendingCount(), 0);
  ctrlA.destroy();

  // 6b. Destroying controller mid-backoff aborts pending retries with 0 remaining timers.
  const clockB = makeFakeClock(40_000);
  let callsB = 0;
  const ctrlB = createMatchmakingController({
    apiUrl: 'https://api-staging.example.invalid',
    authStatus: 'authenticated',
    userId: '00000000-0000-4000-8000-000000000002',
    coldStartMaxWaitMs: 20_000,
    coldStartAttemptTimeoutMs: 2_000,
    coldStartInitialDelayMs: 1_000,
    coldStartMaxDelayMs: 4_000,
    coldStartMaxAttempts: 6,
    now: clockB.now,
    timers: clockB.timers,
    fetchImpl: async () => {
      callsB += 1;
      return jsonResponse({ error: 'Still booting' }, 503);
    }
  });

  const startB = ctrlB.start();
  await clockB.flushMicrotasks();
  assert.equal(callsB, 1);
  ctrlB.destroy();
  const resB = await startB;
  assert.equal(resB.connected, false);
  await clockB.advance(10_000);
  assert.equal(callsB, 1, 'No further /api/health calls may run after destroy()');
  assert.equal(clockB.pendingCount(), 0);

  // 6c. Exhausted health wake sets unreachable cleanly.
  const clockC = makeFakeClock(50_000);
  let callsC = 0;
  const ctrlC = createMatchmakingController({
    apiUrl: 'https://api-staging.example.invalid',
    authStatus: 'authenticated',
    userId: '00000000-0000-4000-8000-000000000003',
    coldStartMaxWaitMs: 1_200,
    coldStartAttemptTimeoutMs: 400,
    coldStartInitialDelayMs: 500,
    coldStartMaxDelayMs: 500,
    coldStartMaxAttempts: 5,
    now: clockC.now,
    timers: clockC.timers,
    fetchImpl: async () => {
      callsC += 1;
      return jsonResponse({ error: 'Unavailable' }, 503);
    }
  });
  const startC = ctrlC.start();
  await clockC.advance(3_000);
  const resC = await startC;
  assert.equal(resC.connected, false);
  assert.equal(resC.reason, 'unreachable');
  assert.equal(ctrlC.getHealth().status, 'unreachable');
  assert.equal(callsC, 3);
  assert.equal(clockC.pendingCount(), 0);
  ctrlC.destroy();
});

test('7. Single-flight coordinator deduplicates concurrent bootstrap requests and handles partial abort safely', async () => {
  const coord = createSingleFlightCoordinator();
  let started = 0;
  const abortSignals = [];
  let release;
  const ac1 = new AbortController();
  const ac2 = new AbortController();

  const task = sig => {
    started += 1;
    abortSignals.push(sig);
    return new Promise(resolve => { release = resolve; });
  };

  const p1 = coord.run('GET:/api/auth/me', task, { signal: ac1.signal });
  const p2 = coord.run('GET:/api/auth/me', task, { signal: ac2.signal });
  p1.catch(() => {});

  assert.equal(started, 1);
  assert.equal(coord.pendingCount(), 1);

  // Aborting only waiter 1 leaves underlying task alive for waiter 2.
  ac1.abort();
  await assert.rejects(() => p1, { code: 'COLD_START_ABORTED' });
  assert.equal(abortSignals[0].aborted, false);

  release({ user: { id: 'u2' } });
  const res2 = await p2;
  assert.equal(res2.user.id, 'u2');
  assert.equal(coord.pendingCount(), 0);

  // Aborting all waiters aborts the underlying shared AbortController immediately.
  const ac3 = new AbortController();
  const sharedAbort = [];
  const p3 = coord.run('GET:/api/auth/me', sig => {
    sharedAbort.push(sig);
    return new Promise(() => {});
  }, { signal: ac3.signal });
  p3.catch(() => {});
  ac3.abort();
  await assert.rejects(() => p3, { code: 'COLD_START_ABORTED' });
  assert.equal(sharedAbort[0].aborted, true);
  assert.equal(coord.pendingCount(), 0);
});

test('8. Mounted App recovers initial /api/auth/me across cold wake and renders Phase 0 disabled UI cleanly', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(60_000);
  const requests = [];
  let meCalls = 0;

  const fetchImpl = async url => {
    requests.push(url);
    if (url.endsWith('/api/auth/me')) {
      meCalls += 1;
      if (meCalls === 1) return jsonResponse({ error: 'Starting' }, 503);
      if (meCalls === 2) return htmlResponse('<html>Waking</html>', 200);
      return jsonResponse({
        user: { id: '00000000-0000-4000-8000-000000000010', email: 'student@college.edu', displayName: 'Student One' }
      }, 200);
    }
    if (url.endsWith('/api/health')) {
      return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
    }
    return jsonResponse({ error: 'Not found' }, 404);
  };

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl,
        now: clock.now,
        timers: clock.timers,
        coldStartMaxWaitMs: 15_000,
        coldStartAttemptTimeoutMs: 2_000,
        coldStartInitialDelayMs: 400,
        coldStartMaxDelayMs: 1_000,
        coldStartMaxAttempts: 5
      }));
    });

    assert.equal(meCalls, 1);
    await dom.act(async () => { await clock.advance(400); });
    assert.equal(meCalls, 2);
    await dom.act(async () => { await clock.advance(800); });

    assert.equal(meCalls, 3);
    assert.match(container.textContent, /You're connected\./);
    assert.match(container.textContent, /paused on server/);
    assert.ok(container.querySelector('[data-profile-section="discover"]'));
    assert.equal(container.querySelector('[data-screen="disabled"]'), null);
    const chatsBtn = container.querySelectorAll('button').find(b => b.textContent.includes('Chats'));
    assert.ok(chatsBtn);
    await dom.act(async () => { chatsBtn.click(); });
    assert.ok(container.querySelector('[data-screen="disabled"]'));
    assert.equal(clock.pendingCount(), 0);
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('9. Mounted App aborts cold-start /auth/me retries on unmount and keeps separate App roots isolated while sharing explicit tab coordinator safely', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(70_000);
  let meCalls = 0;

  // 9a. Two callers sharing one explicit coordinator deduplicate; unmount aborts all when no waiters remain.
  const sharedCoordinator = createSingleFlightCoordinator();
  const sharedFetch = async () => {
    meCalls += 1;
    return jsonResponse({ error: 'Waking' }, 503);
  };

  const c1 = dom.doc.createElement('div');
  const c2 = dom.doc.createElement('div');
  dom.doc.body.appendChild(c1);
  dom.doc.body.appendChild(c2);
  const r1 = createRoot(c1);
  const r2 = createRoot(c2);

  try {
    await dom.act(async () => {
      const props = {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl: sharedFetch,
        coldStartCoordinator: sharedCoordinator,
        now: clock.now,
        timers: clock.timers,
        coldStartMaxWaitMs: 15_000,
        coldStartAttemptTimeoutMs: 2_000,
        coldStartInitialDelayMs: 1_000,
        coldStartMaxDelayMs: 4_000,
        coldStartMaxAttempts: 5
      };
      r1.render(ReactCjs.createElement(StagingApp, props));
      r2.render(ReactCjs.createElement(StagingApp, props));
    });

    assert.equal(meCalls, 1, 'Explicit shared tab coordinator deduplicates concurrent /auth/me bootstrap');

    await dom.act(async () => {
      r1.unmount();
      r2.unmount();
    });
    await clock.advance(10_000);
    assert.equal(meCalls, 1);
    assert.equal(clock.pendingCount(), 0);

    // 9b. Separate default <App> roots sharing one global fetch helper NEVER leak authentication across users/instances.
    let multiUserSeq = 0;
    let releaseA;
    const multiFetch = async url => {
      if (!url.endsWith('/api/auth/me')) return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
      multiUserSeq += 1;
      if (multiUserSeq === 1) {
        return await new Promise(resolve => { releaseA = resolve; });
      }
      return jsonResponse({
        user: { id: '00000000-0000-4000-8000-0000000000b2', email: 'b@college.edu', displayName: 'Student B' }
      }, 200);
    };

    const ca = dom.doc.createElement('div');
    const cb = dom.doc.createElement('div');
    dom.doc.body.appendChild(ca);
    dom.doc.body.appendChild(cb);
    const ra = createRoot(ca);
    const rb = createRoot(cb);

    await dom.act(async () => {
      ra.render(ReactCjs.createElement(StagingApp, { apiUrl: 'https://api-staging.example.invalid', fetchImpl: multiFetch, now: clock.now, timers: clock.timers }));
      rb.render(ReactCjs.createElement(StagingApp, { apiUrl: 'https://api-staging.example.invalid', fetchImpl: multiFetch, now: clock.now, timers: clock.timers }));
    });
    assert.equal(multiUserSeq, 2, 'Independent App instances must not cross-deduplicate auth responses');
    assert.match(cb.textContent, /Student B/);
    assert.equal(ca.textContent.includes('Student B'), false);
    releaseA(jsonResponse({
      user: { id: '00000000-0000-4000-8000-0000000000a1', email: 'a@college.edu', displayName: 'Student A' }
    }, 200));
    await dom.act(async () => { await clock.flushMicrotasks(); });
    assert.match(ca.textContent, /Student A/);
    assert.match(cb.textContent, /Student B/);

    await dom.act(async () => { ra.unmount(); rb.unmount(); });
  } finally {
    dom.cleanup();
  }
});

test('10. Mounted App enforces single non-retried POSTs, blocks duplicate OTP submits, and preserves verifyCode step-2 GET safety', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(80_000);
  const postCounts = { requestOtp: 0, verifyOtp: 0, logout: 0 };
  let meCalls = 0;
  let verifyFollowupMeCount = 0;
  let mode = 'otp_timeout';

  const fetchImpl = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    if (url.endsWith('/api/auth/me')) {
      meCalls += 1;
      if (meCalls === 1) return jsonResponse({ error: 'Unauthorized' }, 401);
      verifyFollowupMeCount += 1;
      if (verifyFollowupMeCount === 1) return jsonResponse({ error: 'Brief cold blip' }, 503);
      return jsonResponse({
        user: { id: '00000000-0000-4000-8000-000000000020', email: 'test@college.edu', displayName: 'Test User' }
      }, 200);
    }
    if (url.endsWith('/api/ready')) {
      return jsonResponse({ ok: true, ready: true, status: 'DISABLED' }, 200);
    }
    if (url.endsWith('/api/health')) {
      return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
    }
    if (url.endsWith('/api/auth/request-otp') && method === 'POST') {
      postCounts.requestOtp += 1;
      if (mode === 'otp_timeout') {
        return new Promise(() => {});
      }
      return jsonResponse({ message: 'Code sent' }, 200);
    }
    if (url.endsWith('/api/auth/verify-otp') && method === 'POST') {
      postCounts.verifyOtp += 1;
      return jsonResponse({ message: 'Verified' }, 200);
    }
    if (url.endsWith('/api/auth/logout') && method === 'POST') {
      postCounts.logout += 1;
      return new Promise(() => {});
    }
    return jsonResponse({ error: 'Unexpected call' }, 404);
  };

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl,
        now: clock.now,
        timers: clock.timers,
        coldStartMaxWaitMs: 5_000,
        coldStartAttemptTimeoutMs: 1_000,
        coldStartInitialDelayMs: 200,
        coldStartMaxDelayMs: 500,
        coldStartMaxAttempts: 4,
        postTimeoutMs: 1_000
      }));
    });

    // Open sign-in dialog twice quickly: hero-join triggers at most 1 /api/ready pre-warm.
    const heroBtn = container.querySelector('.hero-join');
    await dom.act(async () => { heroBtn.click(); });

    const nameInput = container.querySelector('#displayName');
    const emailInput = container.querySelector('#collegeEmail');
    const checkbox = container.querySelector('input[type="checkbox"]');
    await dom.act(async () => {
      dom.setInputValue(nameInput, 'Test User');
      dom.setInputValue(emailInput, 'test@college.edu');
      checkbox.click();
    });

    // Synchronous double form submit while POST /request-otp hangs must send only 1 POST.
    const form1 = container.querySelector('form');
    await dom.act(async () => {
      form1.requestSubmit();
      form1.requestSubmit();
    });
    assert.equal(postCounts.requestOtp, 1, 'Duplicate synchronous OTP submit must be blocked');

    // POST times out without auto-retrying and surfaces non-cancelling uncertain outcome message.
    await dom.act(async () => { await clock.advance(1_000); });
    assert.equal(postCounts.requestOtp, 1);
    const alertText = container.querySelector('[role="alert"]')?.textContent ?? '';
    assert.match(alertText, /may still have been processed/i);
    assert.equal(/cancel/i.test(alertText), false);

    // Retry manually once OTP request returns 200 -> enter 6-digit code -> /verify-otp runs once even if follow-up /auth/me retries once.
    mode = 'otp_ok';
    await dom.act(async () => { form1.requestSubmit(); });
    assert.equal(postCounts.requestOtp, 2);

    const codeInput = container.querySelector('#verificationCode');
    await dom.act(async () => { dom.setInputValue(codeInput, '123456'); });
    const form2 = container.querySelector('form');
    await dom.act(async () => {
      form2.requestSubmit();
      form2.requestSubmit();
    });
    assert.equal(postCounts.verifyOtp, 1, 'Duplicate OTP verification submit must be blocked');

    await dom.act(async () => { await clock.advance(200); });
    assert.equal(postCounts.verifyOtp, 1, 'Step-2 /auth/me retry must never replay POST /verify-otp');
    assert.equal(verifyFollowupMeCount, 2);
    assert.match(container.textContent, /You're connected\./);
    assert.match(container.textContent, /paused on server/);
    assert.ok(container.querySelector('[data-profile-section="discover"]'));

    // Double-click Sign out fires only 1 POST /api/auth/logout and timeout preserves non-cancelling warning cleanly.
    const signOutBtn = container.querySelector('.matchmaking-signout-btn');
    await dom.act(async () => {
      signOutBtn.click();
      signOutBtn.click();
    });
    assert.equal(postCounts.logout, 1);
    await dom.act(async () => { await clock.advance(1_000); });
    assert.equal(postCounts.logout, 1);
    const logoutAlert = container.querySelector('.matchmaking-account-card')?.querySelector('[role="alert"]')?.textContent ?? '';
    assert.match(logoutAlert, /may still have been processed/i);
    assert.equal(clock.pendingCount(), 0);
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('11. Local loopback origin preserves zero-delay single-attempt behavior and 500 JSON visibility', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(90_000);
  let calls = 0;

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'http://localhost:4000',
        fetchImpl: async () => {
          calls += 1;
          throw new TypeError('ConnectionRefused');
        },
        now: clock.now,
        timers: clock.timers
      }));
    });

    assert.equal(calls, 1, 'Localhost dev/test mode must fail fast in 1 attempt without sleeping');
    assert.equal(clock.pendingCount(), 0);
    await dom.act(async () => {
      container.querySelector('.hero-join')?.click();
    });
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Could not connect/);

    // 500 JSON on remote origin stops cleanly in 1 attempt without misclassifying as anonymous.
    let serverErrCalls = 0;
    const c2 = dom.doc.createElement('div');
    dom.doc.body.appendChild(c2);
    const r2 = createRoot(c2);
    try {
      await dom.act(async () => {
        r2.render(ReactCjs.createElement(StagingApp, {
          apiUrl: 'https://api-staging.example.invalid',
          fetchImpl: async () => {
            serverErrCalls += 1;
            return jsonResponse({ error: 'Internal server error' }, 500);
          },
          now: clock.now,
          timers: clock.timers
        }));
      });
      assert.equal(serverErrCalls, 1);
      await dom.act(async () => { c2.querySelector('.hero-join')?.click(); });
      assert.match(c2.querySelector('[role="alert"]')?.textContent ?? '', /Internal server error/);
    } finally {
      await dom.act(async () => { r2.unmount(); });
    }
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('12. Mounted App surfaces waking status during retries, handles deadline exhaustion, and deduplicates idle /api/ready pre-warm', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(100_000);
  let meCalls = 0;
  let readyCalls = 0;
  let releaseReady;

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    // 12a. Cold wake exhausted -> stops cleanly with alert and zero dangling timers.
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl: async url => {
          if (url.endsWith('/api/auth/me')) {
            meCalls += 1;
            return jsonResponse({ error: 'Starting' }, 503);
          }
          return jsonResponse({ error: 'Not found' }, 404);
        },
        now: clock.now,
        timers: clock.timers,
        coldStartMaxWaitMs: 600,
        coldStartAttemptTimeoutMs: 250,
        coldStartInitialDelayMs: 200,
        coldStartMaxDelayMs: 400,
        coldStartMaxAttempts: 5
      }));
    });

    await dom.act(async () => { await clock.advance(200); });
    await dom.act(async () => { container.querySelector('.hero-join')?.click(); });
    assert.match(container.textContent, /Connecting to campus server/);

    await dom.act(async () => { await clock.advance(1_000); });
    assert.ok(meCalls >= 2 && meCalls <= 4);
    assert.equal(clock.pendingCount(), 0);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Starting/);

    // 12b. Simulate 16-minute idle after anonymous 401 -> opening/closing/reopening modal deduplicates /api/ready pre-warm.
    await dom.act(async () => { root.unmount(); });
  } finally {
    dom.cleanup();
  }

  const dom2 = makeMiniDomEnv();
  const clock2 = makeFakeClock(200_000);
  const c2 = dom2.doc.createElement('div');
  dom2.doc.body.appendChild(c2);
  const r2 = createRoot(c2);
  try {
    await dom2.act(async () => {
      r2.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl: async url => {
          if (url.endsWith('/api/auth/me')) return jsonResponse({ error: 'Unauthorized' }, 401);
          if (url.endsWith('/api/ready')) {
            readyCalls += 1;
            return new Promise(resolve => { releaseReady = resolve; });
          }
          return jsonResponse({}, 404);
        },
        now: clock2.now,
        timers: clock2.timers,
        coldStartMaxWaitMs: 5_000,
        coldStartAttemptTimeoutMs: 2_000,
        coldStartInitialDelayMs: 200,
        coldStartMaxDelayMs: 500,
        coldStartMaxAttempts: 3
      }));
    });

    await clock2.advance(16 * 60 * 1000);
    await dom2.act(async () => {
      c2.querySelector('.hero-join')?.click();
      c2.querySelector('.close-dialog')?.click();
      c2.querySelector('.hero-join')?.click();
    });
    assert.equal(readyCalls, 1, 'Repeated dialog open after idle must deduplicate /api/ready pre-warm');
    releaseReady?.(jsonResponse({ ok: false, ready: false, status: 'STARTING' }, 503));
    await dom2.act(async () => { await clock2.advance(5_000); });
    const countAfterFail = readyCalls;
    assert.ok(countAfterFail <= 2, `Opportunistic /api/ready warm-up must cap attempts cleanly (${countAfterFail})`);

    // Re-opening dialog inside 60s cooldown after failed warm-up fires zero additional wake traffic.
    await clock2.advance(30_000);
    await dom2.act(async () => {
      c2.querySelector('.close-dialog')?.click();
      c2.querySelector('.hero-join')?.click();
    });
    assert.equal(readyCalls, countAfterFail);
    assert.equal(clock2.pendingCount(), 0);
  } finally {
    await dom2.act(async () => { r2.unmount(); });
    dom2.cleanup();
  }
});

test('13. Slow non-cooperative fetch abort, deadline clamping, React StrictMode recovery, and stale-response epoch fencing', async () => {
  // 13a. Slow fetch ignoring AbortSignal settles immediately on caller cancel with zero timer leaks,
  //      and deadline clamping caps final slow attempt inside exact deadlineMs.
  const clockA = makeFakeClock(300_000);
  const cancelAc = new AbortController();
  const abortRacePromise = runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: 'https://api-staging.example.invalid/api/auth/me',
    signal: cancelAc.signal,
    now: clockA.now,
    timers: clockA.timers,
    policy: resolveColdStartPolicy('https://api-staging.example.invalid', { maxWaitMs: 20_000, attemptTimeoutMs: 10_000 }),
    fetchImpl: () => new Promise(() => {}) // ignores signal completely
  });
  abortRacePromise.catch(() => {});
  await clockA.flushMicrotasks();
  assert.equal(clockA.pendingCount(), 1);
  cancelAc.abort();
  await assert.rejects(() => abortRacePromise, { code: 'COLD_START_ABORTED', aborted: true });
  assert.equal(clockA.pendingCount(), 0, 'Aborting mid-slow-fetch must immediately free timers without waiting attemptTimeoutMs');

  const clockB = makeFakeClock(400_000);
  const deadlineCalls = [];
  const deadlineBoundedPromise = runBoundedGetWithColdStartRetry({
    method: 'GET',
    url: 'https://api-staging.example.invalid/api/auth/me',
    now: clockB.now,
    timers: clockB.timers,
    policy: resolveColdStartPolicy('https://api-staging.example.invalid', {
      maxWaitMs: 5_000,
      attemptTimeoutMs: 3_000,
      initialDelayMs: 1_500,
      maxDelayMs: 1_500,
      maxAttempts: 5
    }),
    fetchImpl: () => {
      deadlineCalls.push(clockB.now());
      return new Promise(() => {});
    }
  });
  deadlineBoundedPromise.catch(() => {});
  await clockB.flushMicrotasks();
  await clockB.advance(3_000); // Attempt 1 times out at +3,000ms
  await clockB.advance(1_500); // Attempt 2 starts at +4,500ms with clamped 500ms budget
  await clockB.advance(500);   // Attempt 2 ends at exact +5,000ms deadline
  await assert.rejects(() => deadlineBoundedPromise, { code: 'COLD_START_ATTEMPT_TIMEOUT' });
  assert.deepEqual(deadlineCalls, [400_000, 404_500]);
  assert.equal(clockB.pendingCount(), 0);

  // 13b. React 18 <StrictMode> aborts intermediate mount 1 cleanly and completes mount 2 recovery.
  const dom = makeMiniDomEnv();
  const clockC = makeFakeClock(500_000);
  let strictMeCalls = 0;
  const cStrict = dom.doc.createElement('div');
  dom.doc.body.appendChild(cStrict);
  const rStrict = createRoot(cStrict);
  try {
    await dom.act(async () => {
      rStrict.render(ReactCjs.createElement(
        ReactCjs.StrictMode,
        null,
        ReactCjs.createElement(StagingApp, {
          apiUrl: 'https://api-staging.example.invalid',
          now: clockC.now,
          timers: clockC.timers,
          coldStartMaxWaitMs: 10_000,
          coldStartAttemptTimeoutMs: 2_000,
          coldStartInitialDelayMs: 300,
          coldStartMaxDelayMs: 500,
          coldStartMaxAttempts: 4,
          fetchImpl: async (url, opts = {}) => {
            if (url.endsWith('/api/health')) return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
            if (!url.endsWith('/api/auth/me')) return jsonResponse({}, 404);
            strictMeCalls += 1;
            const callIdx = strictMeCalls;
            return await new Promise((resolve, reject) => {
              opts.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
              if (callIdx >= 2) {
                resolve(jsonResponse({
                  user: { id: '00000000-0000-4000-8000-0000000000s1', email: 'strict@college.edu', displayName: 'Strict User' }
                }, 200));
              }
            });
          }
        })
      ));
    });
    assert.match(cStrict.textContent, /Strict User/);
    assert.match(cStrict.textContent, /paused on server/);
    assert.equal(clockC.pendingCount(), 0);
  } finally {
    await dom.act(async () => { rStrict.unmount(); });
    dom.cleanup();
  }

  // 13c. Stale /api/auth/me revalidation settling AFTER Sign out cannot restore previous session or leave checking=true,
  //      plus standalone controller.logout() timeout enforces non-cancelling uncertain message,
  //      and spoofed 200 {} /api/auth/me JSON cannot falsely clear error state as anonymous.
  const domRace = makeMiniDomEnv();
  const clockD = makeFakeClock(600_000);
  const ctrl = createMatchmakingController({
    apiUrl: 'https://api-staging.example.invalid',
    authStatus: 'authenticated',
    userId: '00000000-0000-4000-8000-0000000000f1',
    now: clockD.now,
    timers: clockD.timers,
    fetchImpl: () => new Promise(() => {})
  });
  const logoutPromise = ctrl.logout();
  await clockD.advance(75_000);
  const standaloneLogoutRes = await logoutPromise;
  assert.equal(standaloneLogoutRes.ok, false);
  assert.match(standaloneLogoutRes.error, /may still have been processed/i);
  assert.equal(clockD.pendingCount(), 0);
  ctrl.destroy();

  await assert.rejects(
    () => runBoundedGetWithColdStartRetry({
      method: 'GET',
      url: 'https://api-staging.example.invalid/api/auth/me',
      now: clockD.now,
      timers: clockD.timers,
      policy: resolveColdStartPolicy('https://api-staging.example.invalid', { maxWaitMs: 2_000, attemptTimeoutMs: 500 }),
      fetchImpl: async () => jsonResponse({ error: 'Rate limit' }, 429)
    }),
    { status: 429 }
  );

  // Verify spoofed empty 200 {} fails cleanly as INVALID_SESSION_PAYLOAD rather than anonymous silent state.
  const cEmpty = domRace.doc.createElement('div');
  domRace.doc.body.appendChild(cEmpty);
  const rEmpty = createRoot(cEmpty);
  try {
    await domRace.act(async () => {
      rEmpty.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        now: clockD.now,
        timers: clockD.timers,
        fetchImpl: async () => jsonResponse({ status: 'proxy-ok' }, 200)
      }));
    });
    await domRace.act(async () => { cEmpty.querySelector('.hero-join')?.click(); });
    assert.match(cEmpty.querySelector('[role="alert"]')?.textContent ?? '', /unexpected session response/i);
  } finally {
    await domRace.act(async () => { rEmpty.unmount(); });
    domRace.cleanup();
  }
});

test('14. Auth dialog enforces Escape close, focus restoration, campus domain guidance, and bounded 60s OTP resend countdown', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(700_000);
  let otpRequests = 0;
  let resendMode = 'ok';

  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/api/auth/me')) return jsonResponse({ error: 'Unauthorized' }, 401);
    if (url.endsWith('/api/auth/request-otp') && opts.method === 'POST') {
      otpRequests += 1;
      if (resendMode === 'rate_limit') {
        return jsonResponse({ error: 'Wait 60 seconds before requesting another code.' }, 429);
      }
      if (resendMode === 'delivery_error') {
        return jsonResponse({ error: 'Verification email could not be sent. Please try later.' }, 503);
      }
      return jsonResponse({ message: 'Code sent.' }, 200);
    }
    return jsonResponse({}, 404);
  };

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl,
        now: clock.now,
        timers: clock.timers
      }));
    });

    const heroBtn = container.querySelector('.hero-join');
    assert.ok(heroBtn);
    await dom.act(async () => { heroBtn.click(); });
    const dialog = container.querySelector('.auth-dialog');
    assert.ok(dialog);
    assert.equal(dom.doc.activeElement, container.querySelector('#displayName'));
    assert.match(container.textContent, /Supported institutional domains/);

    // Escape closes dialog and restores focus back to the landing CTA trigger cleanly.
    await dom.act(async () => {
      const escEvent = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      escEvent.key = 'Escape';
      dialog.dispatchEvent(escEvent);
    });
    assert.equal(container.querySelector('.auth-dialog'), null);
    assert.equal(dom.doc.activeElement, heroBtn);

    // Reopen -> submit initial OTP -> enter verify step with 60s Resend code countdown.
    await dom.act(async () => { heroBtn.click(); });
    await dom.act(async () => {
      dom.setInputValue(container.querySelector('#displayName'), 'Campus Student');
      dom.setInputValue(container.querySelector('#collegeEmail'), 'student@college.edu');
      container.querySelector('input[type="checkbox"]').click();
    });
    await dom.act(async () => {
      container.querySelector('form').requestSubmit();
    });
    assert.equal(otpRequests, 1);
    assert.equal(dom.doc.activeElement, container.querySelector('#verificationCode'));

    const resendBtn = container.querySelector('.resend-button');
    assert.ok(resendBtn);
    assert.equal(resendBtn.disabled, true);
    assert.match(resendBtn.textContent, /Resend code \(60s\)/);

    // Closing dialog stops timer cleanly; reopening 15s later preserves remaining ~45s server cooldown instead of allowing premature resend.
    await dom.act(async () => { container.querySelector('.close-dialog').click(); });
    assert.equal(clock.pendingCount(), 0);
    await clock.advance(15_000);
    await dom.act(async () => { heroBtn.click(); });
    const reopenedResend = container.querySelector('.resend-button');
    assert.equal(reopenedResend.disabled, true);
    assert.match(reopenedResend.textContent, /Resend code \(45s\)/);

    // Advance remaining 45 seconds -> cooldown clears cleanly without leaving dangling timers, enabling single manual resend.
    for (let s = 0; s < 45; s += 1) {
      await dom.act(async () => { await clock.advance(1_000); });
    }
    assert.equal(reopenedResend.disabled, false);
    assert.equal(reopenedResend.textContent, 'Resend code');
    assert.equal(clock.pendingCount(), 0);

    // Server-authoritative 429 or 503 error on resend never displays a fake delivery success notice or starts a fake 60s countdown.
    resendMode = 'rate_limit';
    await dom.act(async () => { reopenedResend.click(); });
    assert.equal(otpRequests, 2);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Wait 60 seconds/);
    assert.equal(container.querySelector('.notice'), null);
    assert.equal(reopenedResend.textContent, 'Resend code');

    resendMode = 'delivery_error';
    await dom.act(async () => { reopenedResend.click(); });
    assert.equal(otpRequests, 3);
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /could not be sent/);
    assert.equal(container.querySelector('.notice'), null);
    assert.equal(reopenedResend.textContent, 'Resend code');

    // Valid resend succeeds cleanly -> restarts 60s countdown -> Change email resets cooldown to 0.
    resendMode = 'ok';
    await dom.act(async () => { reopenedResend.click(); });
    assert.equal(otpRequests, 4);
    assert.match(container.querySelector('.resend-button').textContent, /Resend code \(60s\)/);
    assert.match(container.querySelector('.notice')?.textContent ?? '', /new six-digit code was sent/i);

    await dom.act(async () => { container.querySelector('.back-button').click(); });
    assert.equal(clock.pendingCount(), 0);

    // Closing dialog cleanly cancels active timers.
    await dom.act(async () => { container.querySelector('.close-dialog').click(); });
    assert.equal(clock.pendingCount(), 0);
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});

test('15. Step 1.46: Returning student mode sends email-only OTP request and topbar exposes mobile session controls', async () => {
  const dom = makeMiniDomEnv();
  const clock = makeFakeClock(800_000);
  const otpBodies = [];
  let signedIn = false;

  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/api/auth/me')) {
      return signedIn
        ? jsonResponse({ user: { id: '00000000-0000-4000-8000-0000000000r1', email: 'returning@college.edu', displayName: 'Returning Student', collegeDomain: 'college.edu' } }, 200)
        : jsonResponse({ error: 'Unauthorized' }, 401);
    }
    if (url.endsWith('/api/health')) {
      return jsonResponse({ ok: true, service: 'chatzy-api' }, 200);
    }
    if (url.endsWith('/api/auth/request-otp') && opts.method === 'POST') {
      otpBodies.push(JSON.parse(opts.body));
      return jsonResponse({ message: 'If an eligible verified account exists for this email, a sign-in code has been sent.' }, 200);
    }
    if (url.endsWith('/api/auth/verify-otp') && opts.method === 'POST') {
      signedIn = true;
      return jsonResponse({ message: 'Verified.' }, 200);
    }
    if (url.endsWith('/api/auth/logout') && opts.method === 'POST') {
      signedIn = false;
      return jsonResponse({ message: 'Signed out.' }, 200);
    }
    if (url.endsWith('/api/profile/discover')) {
      return jsonResponse({ profiles: [], hasMore: false, nextOffset: null, participatingColleges: ['college.edu'] });
    }
    return jsonResponse({}, 404);
  };

  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  try {
    await dom.act(async () => {
      root.render(ReactCjs.createElement(StagingApp, {
        apiUrl: 'https://api-staging.example.invalid',
        fetchImpl,
        now: clock.now,
        timers: clock.timers
      }));
    });

    await dom.act(async () => { container.querySelector('.hero-join').click(); });
    const newTab = container.querySelectorAll('[role="tab"]').find(t => t.textContent.includes('New student'));
    const returningTab = container.querySelectorAll('[role="tab"]').find(t => t.textContent.includes('Returning student'));
    assert.ok(newTab && returningTab);
    await dom.act(async () => {
      newTab.focus();
      const rightEv = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      rightEv.key = 'ArrowRight';
      newTab.dispatchEvent(rightEv);
    });

    assert.equal(returningTab.getAttribute('aria-selected'), 'true');
    assert.equal(dom.doc.activeElement === returningTab, true, 'REG-P2-3: ArrowRight must keep focus on the active tab instead of yanking to #collegeEmail');
    await dom.act(async () => {
      const leftEv = new dom.MiniEvent('keydown', { bubbles: true, cancelable: true });
      leftEv.key = 'ArrowLeft';
      returningTab.dispatchEvent(leftEv);
    });
    assert.equal(newTab.getAttribute('aria-selected'), 'true');
    assert.equal(dom.doc.activeElement === newTab, true, 'REG-P2-3: ArrowLeft must return focus back to New student tab');

    await dom.act(async () => {
      returningTab.focus();
      returningTab.click();
    });
    assert.equal(dom.doc.activeElement === returningTab, true, 'REG-P2-3: Tab click must leave focus on tab control');
    assert.equal(container.querySelector('#displayName'), null, 'Returning sign-in must hide displayName');
    assert.equal(container.querySelector('input[type="checkbox"]'), null, 'Returning sign-in must hide age checkbox');

    await dom.act(async () => { dom.setInputValue(container.querySelector('#collegeEmail'), 'returning@college.edu'); });
    await dom.act(async () => { container.querySelector('form').requestSubmit(); });

    assert.deepEqual(otpBodies, [{ email: 'returning@college.edu', mode: 'signin' }]);
    assert.match(container.textContent, /check your inbox/i);

    await dom.act(async () => { dom.setInputValue(container.querySelector('#verificationCode'), '654321'); });
    await dom.act(async () => { container.querySelector('form').requestSubmit(); });

    assert.match(container.querySelector('.topbar-mobile-session')?.textContent ?? '', /Returning Student/);
    assert.match(container.querySelector('.topbar-mobile-session')?.textContent ?? '', /Matching paused/);
    assert.ok(container.querySelector('.topbar-signout-btn'));

    // REG-P3-2: Sign out clears stale email/displayName/18+ inputs from reopened auth modal
    await dom.act(async () => { container.querySelector('.topbar-signout-btn').click(); });
    assert.equal(container.querySelector('#displayName')?.value ?? '', '');
    assert.equal(container.querySelector('#collegeEmail')?.value ?? '', '');
    assert.equal(Boolean(container.querySelector('.checkline input[type="checkbox"]')?.checked), false);
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});
