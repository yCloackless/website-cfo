import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

function createBackgroundHarness(initialStorage: Record<string, any> = {}, fetcher?: (...args: any[]) => Promise<any>) {
  const storage: Record<string, any> = { ...initialStorage };
  const fetchCalls: Array<{ url: string; options: any }> = [];
  let onMessage: Function = () => {};
  let onConnect: Function = () => {};
  const noop = () => {};

  const context = vm.createContext({
    console,
    Date,
    URL,
    setInterval: noop,
    clearInterval: noop,
    setTimeout,
    clearTimeout,
    fetch: async (url: string, options: any = {}) => {
      fetchCalls.push({ url, options });
      if (fetcher) return fetcher(url, options);
      return { ok: true, status: 200, json: async () => ({}) };
    },
    chrome: {
      storage: {
        local: {
          get: (_keys: any, cb: Function) => cb({ ...storage }),
          set: (values: Record<string, any>, cb?: Function) => {
            Object.assign(storage, values);
            cb?.();
          },
        },
        onChanged: { addListener: noop },
      },
      runtime: {
        id: 'ext-id-trusted',
        onInstalled: { addListener: noop },
        onStartup: { addListener: noop },
        onConnect: { addListener: (fn: Function) => { onConnect = fn; } },
        onMessage: { addListener: (fn: Function) => { onMessage = fn; } },
      },
      action: { setBadgeText: noop, setTitle: noop, setBadgeBackgroundColor: noop },
      alarms: { get: (_name: string, cb: Function) => cb({}), onAlarm: { addListener: noop } },
      tabs: { query: (_q: any, cb: Function) => cb([]) },
    },
  });

  vm.runInContext(read('extension/background.js'), context);
  return {
    storage,
    fetchCalls,
    sendMessage: (msg: any, sender: any) => new Promise((resolve) => {
      const ret = onMessage(msg, sender, resolve);
      if (!ret) resolve(undefined);
    }),
    connectPort: (name: string, sender: any) => {
      let disconnected = false;
      let msgListener: Function = noop;
      const port = {
        name,
        sender,
        disconnected: false,
        disconnect: () => { disconnected = true; port.disconnected = true; },
        onDisconnect: { addListener: noop },
        onMessage: { addListener: (fn: Function) => { msgListener = fn; } },
        postMessage: noop,
      };
      onConnect(port);
      return { port, disconnected: () => disconnected, emit: (m: any) => msgListener(m) };
    },
    poll: () => vm.runInContext('pollServerStatus()', context),
  };
}

test('SWARM-EXT-01: background.js rejects untrusted runtime messages, bridge ports, and CRLF tokens', async () => {
  const h = createBackgroundHarness({
    cfo_ext_settings: { serverUrl: 'http://localhost:3000', token: 'valid-token' },
  });

  // Untrusted origin on AUTH_SESSION_UPDATE & WEB_TIMER_UPDATE
  const authRes: any = await h.sendMessage(
    { type: 'AUTH_SESSION_UPDATE', payload: { token: 'evil', serverUrl: 'https://evil.example' } },
    { id: 'ext-id-trusted', url: 'https://evil.example/page', tab: { id: 1, url: 'https://evil.example/page' } }
  );
  assert.equal(authRes?.error, 'UNTRUSTED_ORIGIN');
  assert.equal(h.storage.cfo_ext_settings.token, 'valid-token');

  const timerRes: any = await h.sendMessage(
    { type: 'WEB_TIMER_UPDATE', payload: { status: 'RUNNING' } },
    { id: 'other-extension-id' }
  );
  assert.equal(timerRes?.error, 'UNTRUSTED_ORIGIN');

  // Untrusted port on cfo-web-bridge is disconnected immediately
  const badPort = h.connectPort('cfo-web-bridge', {
    id: 'ext-id-trusted',
    url: 'https://phishing.example/',
    tab: { id: 9, url: 'https://phishing.example/' },
  });
  assert.equal(badPort.disconnected(), true);

  // Token with CR/LF injection is ignored even from trusted origin
  await h.sendMessage(
    { type: 'AUTH_SESSION_UPDATE', payload: { token: 'abc\r\nX-Injected: 1', serverUrl: 'http://localhost:3000' } },
    { id: 'ext-id-trusted', url: 'http://localhost:3000/', tab: { id: 2, url: 'http://localhost:3000/' } }
  );
  assert.equal(h.storage.cfo_ext_settings.token, 'valid-token');

  // Null/non-object message does not crash listener
  const nullRes = await h.sendMessage(null, { id: 'ext-id-trusted' });
  assert.equal(nullRes, undefined);

  // AUTH_SESSION_CLEAR from untrusted origin is rejected; from trusted origin clears token
  const badClear: any = await h.sendMessage(
    { type: 'AUTH_SESSION_CLEAR', payload: { serverUrl: 'http://localhost:3000' } },
    { id: 'ext-id-trusted', url: 'https://evil.example/', tab: { id: 1, url: 'https://evil.example/' } }
  );
  assert.equal(badClear?.error, 'UNTRUSTED_ORIGIN');
  assert.equal(h.storage.cfo_ext_settings.token, 'valid-token');

  const okClear: any = await h.sendMessage(
    { type: 'AUTH_SESSION_CLEAR', payload: { serverUrl: 'http://localhost:3000' } },
    { id: 'ext-id-trusted', url: 'http://localhost:3000/', tab: { id: 2, url: 'http://localhost:3000/' } }
  );
  assert.equal(okClear?.success, true);
  assert.equal(h.storage.cfo_ext_settings.token, '');
});

test('SWARM-EXT-02: background.js authenticated fetches disable redirects, cache, and ambient cookies', async () => {
  const h = createBackgroundHarness({
    cfo_ext_timer: { status: 'STOPPED', accumulatedMs: 0, startTime: null },
    cfo_ext_settings: { serverUrl: 'https://cfo-oficial-agorasim.onrender.com', token: 'tok-123' },
  });

  h.poll();
  await new Promise((r) => setImmediate(r));
  await h.sendMessage({ type: 'TIMER_START', payload: {} }, { id: 'ext-id-trusted' });
  await new Promise((r) => setImmediate(r));

  assert.ok(h.fetchCalls.length >= 2);
  for (const call of h.fetchCalls) {
    assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.cache, 'no-store');
    assert.equal(call.options.credentials, 'omit');
  }
});

test('SWARM-EXT-03: content.js ignores postMessage with mismatched or null origin', () => {
  const windowListeners: Record<string, Function> = {};
  const portMessages: any[] = [];
  const context = vm.createContext({
    Date,
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async () => ({ ok: false, json: async () => null }),
    window: {
      location: { origin: 'https://cfo-oficial-agorasim.onrender.com', protocol: 'https:', hostname: 'cfo-oficial-agorasim.onrender.com' },
      localStorage: { getItem: () => null },
      addEventListener: (type: string, fn: Function) => { windowListeners[type] = fn; },
    },
    document: { addEventListener: () => {}, dispatchEvent: () => {} },
    CustomEvent: function () {},
    chrome: {
      runtime: {
        id: 'ext-id',
        connect: () => ({
          postMessage: (m: any) => portMessages.push(m),
          onMessage: { addListener: () => {} },
          onDisconnect: { addListener: () => {} },
        }),
        sendMessage: () => {},
        onMessage: { addListener: () => {} },
      },
    },
  });
  vm.runInContext(read('extension/content.js'), context);

  windowListeners.message({
    source: context.window,
    origin: 'null',
    data: { source: 'cfo-web', type: 'TIMER_SYNC_FROM_WEB', payload: { status: 'RUNNING' } },
  });
  windowListeners.message({
    source: context.window,
    origin: 'https://attacker.example',
    data: { source: 'cfo-web', type: 'TIMER_SYNC_FROM_WEB', payload: { status: 'RUNNING' } },
  });
  assert.equal(portMessages.filter((m) => m.type === 'WEB_TIMER_UPDATE').length, 0);

  windowListeners.message({
    source: context.window,
    origin: 'https://cfo-oficial-agorasim.onrender.com',
    data: { source: 'cfo-web', type: 'TIMER_SYNC_FROM_WEB', payload: { status: 'RUNNING' } },
  });
  assert.equal(portMessages.filter((m) => m.type === 'WEB_TIMER_UPDATE').length, 1);

  // Storage logout event triggers AUTH_SESSION_CLEAR
  windowListeners.storage({ key: 'cfo_terminal_session', oldValue: 'cookie', newValue: null });
  windowListeners.message({
    source: context.window,
    origin: 'https://cfo-oficial-agorasim.onrender.com',
    data: { source: 'cfo-web', type: 'AUTH_SESSION_CLEAR' },
  });
  assert.equal(portMessages.filter((m) => m.type === 'AUTH_SESSION_CLEAR').length, 2);
});

test('SWARM-EXT-04: public/sw.js never caches /API/, /uploads/, /backups/, /sw.js, Authorization, or private/no-store responses', async () => {
  const listeners: Record<string, Function> = {};
  const cachePuts: string[] = [];
  const fakeCache = {
    addAll: async () => {},
    match: async () => undefined,
    put: async (req: any) => { cachePuts.push(req.url); },
  };
  let nextResponse = {
    status: 200,
    type: 'basic',
    headers: new Map<string, string>(),
    clone() { return this; },
  };

  const context = vm.createContext({
    URL,
    Promise,
    self: {
      location: { origin: 'https://cfo-oficial-agorasim.onrender.com' },
      addEventListener: (name: string, fn: Function) => { listeners[name] = fn; },
      skipWaiting: () => {},
      clients: { claim: async () => {} },
    },
    caches: {
      open: async () => fakeCache,
      keys: async () => [],
      delete: async () => true,
      match: async () => undefined,
    },
    fetch: async () => nextResponse,
  });
  vm.runInContext(read('public/sw.js'), context);

  const dispatchFetch = async (url: string, headersObj: Record<string, string> = {}, mode = 'cors') => {
    let respondedWith: Promise<any> | null = null;
    const reqHeaders = new Map(Object.entries(headersObj).map(([k, v]) => [k.toLowerCase(), v]));
    listeners.fetch({
      request: {
        url,
        method: 'GET',
        mode,
        headers: {
          has: (k: string) => reqHeaders.has(k.toLowerCase()),
          get: (k: string) => reqHeaders.get(k.toLowerCase()) || null,
        },
      },
      respondWith: (p: Promise<any>) => { respondedWith = p; },
    });
    if (respondedWith) await respondedWith;
    return Boolean(respondedWith);
  };

  // Sensitive paths must bypass SW completely (network-only)
  assert.equal(await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/API/auth/me'), false);
  assert.equal(await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/uploads/doc.pdf'), false);
  assert.equal(await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/backups/dump.gz'), false);
  assert.equal(await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/sw.js'), false);
  assert.equal(await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/some-data', { authorization: 'Bearer secret' }), false);

  // Third-party font origins must bypass SW completely
  assert.equal(await dispatchFetch('https://fonts.googleapis.com/css2?family=Inter'), false);
  assert.equal(await dispatchFetch('https://fonts.gstatic.com/s/inter/v1/font.woff2'), false);

  // Responses with non-basic type (e.g. cors), private, no-store, or Set-Cookie must never be written to CacheStorage
  nextResponse = {
    status: 200,
    type: 'cors',
    headers: new Map(),
    clone() { return this; },
  };
  await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/assets/logo.png');

  nextResponse = {
    status: 200,
    type: 'basic',
    headers: new Map([['cache-control', 'private, max-age=3600']]),
    clone() { return this; },
  };
  await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/assets/secret.png');

  nextResponse = {
    status: 200,
    type: 'basic',
    headers: new Map([['cache-control', 'no-store']]),
    clone() { return this; },
  };
  await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/index.html', { accept: 'text/html' }, 'navigate');

  nextResponse = {
    status: 200,
    type: 'basic',
    headers: new Map([['set-cookie', 'sid=123; HttpOnly']]),
    clone() { return this; },
  };
  await dispatchFetch('https://cfo-oficial-agorasim.onrender.com/app.css');

  assert.equal(cachePuts.length, 0, 'Private/no-store/Set-Cookie responses must never be cached');
});

test('SWARM-EXT-05: infra scripts enforce safe defaults, quoting, and error exit codes', () => {
  const ipScript = read('scripts/audit-ip-leak.sh');
  assert.match(ipScript, /ISSUES=\$\(\(ISSUES \+ 1\)\)/, 'Must avoid ((ISSUES++)) exiting non-zero under set -e');
  assert.match(ipScript, /10#\$i1/, 'Must parse IPv4 octets in base 10');
  assert.match(ipScript, /<<< "\$MX_RECORDS"/, 'Must avoid subshell pipe losing ISSUES increments');

  const restoreScript = read('scripts/restore-render-dump.mjs');
  assert.match(restoreScript, /process\.env\.RENDER_DUMP_DIR/, 'Dump directory must be configurable via env');
  assert.match(restoreScript, /quoteIdent/, 'Table and column identifiers must be validated and quoted');
  assert.match(restoreScript, /process\.exitCode = 1;/, 'Restore errors must propagate non-zero exit code');

  const supabaseAudit = read('scripts/audit-supabase-security.mjs');
  assert.match(supabaseAudit, /process\.exitCode = 1;/, 'Audit failures must exit non-zero');
});
