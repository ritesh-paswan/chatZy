import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { backendDirectory, pause } from './live-auth.js';

export async function authBrowser(h) {
  if (typeof WebSocket === 'undefined') throw new Error('Browser integration requires Node.js 22 or newer.');
  const frontendDirectory = path.resolve(backendDirectory, '../frontend');
  const envPath = path.join(frontendDirectory, '.env');
  const envBefore = fs.existsSync(envPath) ? fs.readFileSync(envPath) : null;
  const port = new URL(h.origin).port;
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', port, '--strictPort'], { cwd: frontendDirectory, windowsHide: true, stdio: 'ignore', env: { ...process.env, VITE_API_URL: h.base } });
  const chromePath = process.env.CHATZY_CHROME_PATH || ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(candidate => fs.existsSync(candidate));
  if (!chromePath) { vite.kill(); throw new Error('No existing Chrome/Edge browser found; set CHATZY_CHROME_PATH.'); }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chatzy-auth-browser-'));
  const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let ws;
  let send;
  const pending = new Map();
  const events = [];
  const listeners = new Map();
  async function close() {
    if (send && ws?.readyState === WebSocket.OPEN) { try { await send('Browser.close', {}, 1000); } catch {} }
    if (ws) ws.close();
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    if (chrome.exitCode === null) chrome.kill();
    if (vite.exitCode === null) vite.kill();
    await pause(500);
    if (envBefore ? !fs.readFileSync(envPath).equals(envBefore) : fs.existsSync(envPath)) throw new Error('Original frontend environment changed unexpectedly.');
    const resolved = fs.realpathSync(profile);
    if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('chatzy-auth-browser-')) throw new Error('Temporary browser cleanup path is outside the intended directory.');
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { if ((await fetch(h.origin, { signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch {}
      await pause(100);
    }
    if (!ready) throw new Error('Isolated frontend did not start.');
    if (vite.exitCode !== null || !(await (await fetch(h.origin + '/src/App.jsx')).text()).includes(h.base)) throw new Error('Frontend is not using the isolated backend.');
    const activePortFile = path.join(profile, 'DevToolsActivePort');
    for (let attempt = 0; !fs.existsSync(activePortFile) && attempt < 100; attempt++) await pause(100);
    if (!fs.existsSync(activePortFile)) throw new Error('Temporary browser did not start.');
    const debugPort = Number(fs.readFileSync(activePortFile, 'utf8').split('\n')[0]);
    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', () => reject(new Error('Browser connection failed.')), { once: true }); });
    let nextId = 0;
    send = (method, params = {}, timeout = 15000) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Browser command timed out: ' + method)); }, timeout);
      pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id) { const entry = pending.get(message.id); if (!entry) return; clearTimeout(entry.timer); pending.delete(message.id); message.error ? entry.reject(new Error('Browser command failed.')) : entry.resolve(message.result); }
      else {
        events.push(message);
        for (const listener of listeners.get(message.method) || []) listener(message.params || {});
      }
    });
    for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable']) await send(method);
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error('Browser evaluation failed; values suppressed.');
      return result.result.value;
    }
    async function wait(expression, timeout = 60000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) { if (await evaluate(expression)) return; await pause(100); }
      throw new Error('Expected browser state was not reached; values suppressed.');
    }
    async function fill(selector, value) {
      await evaluate(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    }
    async function openAuthentication() {
      // Preserve the existing auth assertions with the user's pre-existing dialog UI.
      // Exercise its actual entry control after navigation/refresh; no frontend edits.
      await wait('Boolean(document.querySelector(".hero-join") || document.querySelector(".login-card") || document.querySelector(".matchmaking-account-card"))');
      await evaluate('if (!document.querySelector("[role=dialog]") && !document.querySelector(".matchmaking-account-card")) document.querySelector(".hero-join")?.click()');
    }
    async function reload() {
      const eventStart = events.length;
      await send('Page.reload');
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        if (events.slice(eventStart).some(event => event.method === 'Page.domContentEventFired')) { await openAuthentication(); return; }
        await pause(20);
      }
      throw new Error('Browser reload did not reach a fresh document.');
    }
    await send('Page.navigate', { url: h.origin });
    await openAuthentication();
    await wait('Boolean(document.querySelector("#displayName"))');
    function on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(listener);
    }
    return { evaluate, wait, fill, reload, send, events, on, close };
  } catch (error) { await close(); throw error; }
}
