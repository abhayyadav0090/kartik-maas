const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const jwt = require('jsonwebtoken');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { JSDOM, VirtualConsole } = require('jsdom');

const execFileAsync = promisify(execFile);
const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'site', 'kartik.html'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'site', 'kartik.css'), 'utf8');
const CLIENT_JS = fs.readFileSync(path.join(ROOT, 'site', 'kartik.js'), 'utf8');
const SW_JS = fs.readFileSync(path.join(ROOT, 'site', 'sw.js'), 'utf8');

function createSwHarness() {
  const listeners = new Map();
  const cacheStore = new Map();
  const fetchCalls = [];
  let skippedWaiting = false;
  let claimedClients = false;

  const cloneRes = (res) => ({
    ...res,
    clone() { return cloneRes(res); },
    async text() { return res.body; },
  });

  const caches = {
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async put(req, res) {
          const key = typeof req === 'string' ? req : req.url;
          bucket.set(key, cloneRes(res));
        },
        async match(req) {
          const key = typeof req === 'string' ? req : req.url;
          return bucket.get(key) || null;
        },
      };
    },
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      for (const bucket of cacheStore.values()) {
        if (bucket.has(key)) return bucket.get(key);
        const pathKey = key.startsWith('https://kartik-maas.onrender.com')
          ? key.slice('https://kartik-maas.onrender.com'.length)
          : null;
        if (pathKey && bucket.has(pathKey)) return bucket.get(pathKey);
      }
      return null;
    },
    async keys() { return [...cacheStore.keys()]; },
    async delete(name) { return cacheStore.delete(name); },
  };

  let fetchImpl = async (req, init = {}) => {
    const url = typeof req === 'string' ? req : req.url;
    fetchCalls.push({ url, cache: (req && req.cache) || (init && init.cache) });
    return cloneRes({ ok: true, status: 200, type: 'basic', body: `fresh:${url}` });
  };

  const self = {
    location: { origin: 'https://kartik-maas.onrender.com' },
    registration: { showNotification: async () => {} },
    clients: {
      async claim() { claimedClients = true; },
      async matchAll() { return []; },
    },
    async skipWaiting() { skippedWaiting = true; },
    addEventListener(type, fn) { listeners.set(type, fn); },
  };

  const context = {
    self,
    caches,
    URL,
    Request: class Request {
      constructor(url, init = {}) {
        this.url = url;
        this.cache = init.cache || 'default';
        this.method = init.method || 'GET';
        this.mode = init.mode || 'same-origin';
      }
    },
    fetch: (req, init) => fetchImpl(req, init),
  };

  vm.runInNewContext(SW_JS, context);

  return {
    listeners,
    cacheStore,
    fetchCalls,
    get skippedWaiting() { return skippedWaiting; },
    get claimedClients() { return claimedClients; },
    setFetchImpl(fn) { fetchImpl = fn; },
    async dispatchLifecycle(type) {
      const pending = [];
      listeners.get(type)({ waitUntil(p) { pending.push(p); } });
      await Promise.all(pending);
    },
    async dispatchFetch(req) {
      let respondedWith = null;
      const waitTasks = [];
      listeners.get('fetch')({
        request: req,
        respondWith(p) { respondedWith = p; },
        waitUntil(p) { waitTasks.push(p); },
      });
      const response = respondedWith ? await respondedWith : undefined;
      await Promise.all(waitTasks);
      return { intercepted: respondedWith !== null, response };
    },
  };
}

function makeCachedState(overrides = {}) {
  return {
    v: 2,
    lang: 'en',
    address: 'PrabhuJi',
    goal: 16,
    vows: [
      { id: 'v0', t: 'Wake up during Brahma Muhurta', on: true, core: true, reminder: { enabled: false, hour: 4, minute: 30 } },
      { id: 'v1', t: 'Read Srila Prabhupada’s books', on: true, core: true, reminder: { enabled: false, hour: 20, minute: 0 } },
    ],
    log: {
      '2026-10-26': { c: { v0: true }, j: 16, n: 'Jaya Damodara!' },
    },
    ...overrides,
  };
}

function mountClientDom({ seedStorage, fetchMock }) {
  let activeDom = null;
  let reloadCalls = 0;
  const alertsMessages = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => {
    if (!/Not implemented: navigation/.test(String(e && e.message))) console.error(e);
  });
  const dom = new JSDOM(HTML.replace(/<script src="\/kartik\.js[^"]*"><\/script>/, ''), {
    url: 'https://kartik-maas.onrender.com/kartik',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = (m) => { alertsMessages.push(m); };
      w.confirm = () => true;
      w.Notification = { permission: 'default', requestPermission: async () => 'default' };
      try {
        Object.defineProperty(w.navigator, 'serviceWorker', {
          configurable: true,
          value: { register: async () => ({ pushManager: { getSubscription: async () => null } }), ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }) },
        });
      } catch (_) {}
      try {
        Object.defineProperty(w, 'PushManager', { configurable: true, value: function PushManager() {} });
      } catch (_) {}
      w.fetch = (url, o = {}) => fetchMock(String(url), o);
      if (seedStorage) {
        for (const [k, v] of Object.entries(seedStorage)) {
          w.localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        }
      }
      activeDom = w;
    },
  });
  // Spy on #out reload cleanly by intercepting reload attempts without breaking subsequent tests.
  try {
    Object.defineProperty(dom.window.location, 'reload', {
      configurable: true,
      value() { reloadCalls += 1; },
    });
  } catch (_) {}

  const scriptEl = dom.window.document.createElement('script');
  scriptEl.textContent = CLIENT_JS;
  dom.window.document.body.appendChild(scriptEl);

  return {
    dom,
    w: dom.window,
    d: dom.window.document,
    get reloadCalls() { return reloadCalls; },
    alertsMessages,
    async waitMs(ms = 40) {
      await new Promise((r) => setTimeout(r, ms));
    },
  };
}

test('service worker precaches shell + artwork, cleans old caches, skips API/GSI, and uses SWR + Cache-First', async () => {
  const sw = createSwHarness();
  await sw.dispatchLifecycle('install');
  assert.equal(sw.skippedWaiting, true);

  const shellBucket = sw.cacheStore.get('kartik-shell-v121');
  assert.ok(shellBucket, 'kartik-shell-v121 cache should exist');
  for (const url of [
    '/kartik',
    '/kartik.css?v=20261025-tabs',
    '/kartik.js?v=20261025-tabs',
    '/kartik-manifest.json',
    '/kartik-icon-192.png',
    '/kartik-icon-512.png',
    '/kartik-share-26-oct-2026.png',
    '/kartik-assets/darshan-banner.webp',
    '/kartik-assets/darshan-side.webp',
  ]) {
    assert.ok(shellBucket.has(url), `precache missing ${url}`);
  }
  assert.ok(sw.fetchCalls.every((c) => c.cache === 'reload'));

  // Old caches get deleted during activate; active caches stay.
  sw.cacheStore.set('kartik-shell-old', new Map([['/kartik', { body: 'stale' }]]));
  sw.cacheStore.set('kartik-fonts-old', new Map([['font', { body: 'stale' }]]));
  sw.cacheStore.set('kartik-fonts-v1', new Map([['https://fonts.googleapis.com/css', { ok: true, status: 200, type: 'cors', body: 'font-css' }]]));
  await sw.dispatchLifecycle('activate');
  assert.equal(sw.claimedClients, true);
  assert.equal(sw.cacheStore.has('kartik-shell-old'), false);
  assert.equal(sw.cacheStore.has('kartik-fonts-old'), false);
  assert.equal(sw.cacheStore.has('kartik-shell-v121'), true);
  assert.equal(sw.cacheStore.has('kartik-fonts-v1'), true);

  // Never intercepts API routes, /sw.js, POST requests, or Google Sign-In origin.
  for (const req of [
    { url: 'https://kartik-maas.onrender.com/api/bootstrap', method: 'GET', mode: 'cors' },
    { url: 'https://kartik-maas.onrender.com/api/kartik', method: 'PUT', mode: 'cors' },
    { url: 'https://kartik-maas.onrender.com/sw.js', method: 'GET', mode: 'same-origin' },
    { url: 'https://accounts.google.com/gsi/client', method: 'GET', mode: 'no-cors' },
  ]) {
    const res = await sw.dispatchFetch(req);
    assert.equal(res.intercepted, false, `should bypass ${req.url}`);
  }

  // Navigation uses Stale-While-Revalidate: returns cached HTML immediately and refreshes in background.
  sw.fetchCalls.length = 0;
  shellBucket.set('/kartik', { ok: true, status: 200, type: 'basic', body: 'cached-shell', text() { return this.body; }, clone() { return this; } });
  const navRes = await sw.dispatchFetch({
    url: 'https://kartik-maas.onrender.com/kartik',
    method: 'GET',
    mode: 'navigate',
  });
  assert.equal(navRes.intercepted, true);
  assert.equal(await navRes.response.text(), 'cached-shell');
  assert.deepEqual(sw.fetchCalls, [{ url: '/kartik', cache: 'no-cache' }]);
  assert.equal(await shellBucket.get('/kartik').text(), 'fresh:/kartik');

  // Versioned JS asset uses Cache-First (0 network fetches).
  sw.fetchCalls.length = 0;
  const jsRes = await sw.dispatchFetch({
    url: 'https://kartik-maas.onrender.com/kartik.js?v=20261025-tabs',
    method: 'GET',
    mode: 'no-cors',
  });
  assert.equal(jsRes.intercepted, true);
  assert.equal(sw.fetchCalls.length, 0);

  // Offline navigation fallback returns cached /kartik when network fails.
  sw.setFetchImpl(async () => { throw new Error('offline'); });
  const offlineNav = await sw.dispatchFetch({
    url: 'https://kartik-maas.onrender.com/kartik',
    method: 'GET',
    mode: 'navigate',
  });
  assert.equal(offlineNav.intercepted, true);
  assert.equal(await offlineNav.response.text(), 'fresh:/kartik');
});

test('server emits NexOS-style Cache-Control headers in production', async () => {
  const probeScript = `
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'cache-header-test-secret';
    const app = require('./server');
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port;
        const base = 'http://127.0.0.1:' + port;
        const checks = {};
        for (const u of ['/kartik', '/sw.js', '/kartik.js?v=20261025-tabs', '/kartik.css?v=20261025-tabs', '/kartik-assets/darshan-banner.webp', '/api/config', '/api/bootstrap']) {
          const r = await fetch(base + u);
          checks[u] = { status: r.status, cc: r.headers.get('cache-control') };
        }
        console.log(JSON.stringify(checks));
      } finally {
        server.close();
      }
    });
  `;
  const { stdout } = await execFileAsync(process.execPath, ['-e', probeScript], {
    cwd: ROOT,
    env: { ...process.env, PORT: '' },
  });
  const out = JSON.parse(stdout.trim().split('\n').pop());
  assert.equal(out['/kartik'].status, 200);
  assert.match(out['/kartik'].cc, /stale-while-revalidate=300/);
  assert.equal(out['/sw.js'].status, 200);
  assert.equal(out['/sw.js'].cc, 'no-cache');
  assert.equal(out['/kartik.js?v=20261025-tabs'].cc, 'public, max-age=31536000, immutable');
  assert.equal(out['/kartik.css?v=20261025-tabs'].cc, 'public, max-age=31536000, immutable');
  assert.match(out['/kartik-assets/darshan-banner.webp'].cc, /max-age=604800/);
  assert.equal(out['/api/config'].status, 200);
  assert.equal(out['/api/config'].cc, 'private, no-store');
  assert.equal(out['/api/bootstrap'].status, 503);
  assert.equal(out['/api/bootstrap'].cc, 'private, no-store');
});

test('GET /api/bootstrap returns combined user, state, revision, alerts, and push payload', async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'bootstrap-test-secret';
  const app = require('../server');
  const { identityConn, kartikConn } = app.internals.connections;
  const { User, KartikState, KartikAlert, PushSubscription } = app.internals.models;

  const savedProps = [
    [identityConn, 'readyState', Object.getOwnPropertyDescriptor(identityConn, 'readyState')],
    [kartikConn, 'readyState', Object.getOwnPropertyDescriptor(kartikConn, 'readyState')],
    [User, 'exists', Object.getOwnPropertyDescriptor(User, 'exists')],
    [User, 'findById', Object.getOwnPropertyDescriptor(User, 'findById')],
    [KartikState, 'findOne', Object.getOwnPropertyDescriptor(KartikState, 'findOne')],
    [KartikAlert, 'findOne', Object.getOwnPropertyDescriptor(KartikAlert, 'findOne')],
    [PushSubscription, 'countDocuments', Object.getOwnPropertyDescriptor(PushSubscription, 'countDocuments')],
  ];

  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    Object.defineProperty(identityConn, 'readyState', { value: 1, configurable: true, writable: true });
    Object.defineProperty(kartikConn, 'readyState', { value: 1, configurable: true, writable: true });

    const userId = '507f1f77bcf86cd799439011';
    User.exists = async () => ({ _id: userId });
    User.findById = () => ({
      select: () => ({ lean: async () => ({ _id: userId, name: 'Radhika Dasi', email: 'radhika@example.com' }) }),
    });
    KartikState.findOne = () => ({
      lean: async () => ({ userId, data: makeCachedState(), revision: 9 }),
    });
    KartikAlert.findOne = () => ({
      lean: async () => ({ userId, enabled: true, hour: 5, minute: 15, tz: 'Asia/Kolkata' }),
    });
    PushSubscription.countDocuments = async () => 2;

    const unauth = await fetch(`${base}/api/bootstrap`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('cache-control'), 'private, no-store');

    const token = jwt.sign({ id: userId }, process.env.JWT_SECRET);
    const okRes = await fetch(`${base}/api/bootstrap`, {
      headers: { Cookie: `token=${token}` },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'private, no-store');
    const body = await okRes.json();
    assert.equal(body.user.email, 'radhika@example.com');
    assert.equal(body.revision, 9);
    assert.equal(body.state.goal, 16);
    assert.deepEqual(body.alerts, {
      configured: false,
      enabled: true,
      hour: 5,
      minute: 15,
      tz: 'Asia/Kolkata',
      devices: 2,
    });
    assert.deepEqual(body.push, { enabled: false, publicKey: '' });
  } finally {
    server.closeAllConnections?.();
    server.close();
    for (const [obj, key, desc] of savedProps) {
      if (desc) Object.defineProperty(obj, key, desc);
      else delete obj[key];
    }
  }
});

test('optimistic cached startup renders workspace immediately while Render wakes up and avoids false conflicts', async () => {
  assert.match(CSS, /html\.kv-optimistic-auth\s+#authV\{display:none!important\}/);
  let releaseBootstrap;
  const bootstrapBarrier = new Promise((r) => { releaseBootstrap = r; });
  const pushCalls = [];
  const subscribeCalls = [];

  const env = mountClientDom({
    seedStorage: {
      kv_last_user_v1: { name: 'Abhay Das', email: 'devotee@example.com', savedAt: Date.now() },
      'kv_cache_devotee@example.com': makeCachedState({ goal: 18 }),
      'kv_rev_devotee@example.com': 5,
      'kv_alerts_devotee@example.com': { configured: true, enabled: true, hour: 19, minute: 30 },
    },
    fetchMock: async (url, o) => {
      if (url === '/api/bootstrap') {
        await bootstrapBarrier;
        return new Response(JSON.stringify({
          user: { name: 'Abhay Das', email: 'devotee@example.com' },
          state: makeCachedState({ goal: 18 }),
          revision: 5,
          alerts: { configured: true, enabled: true, hour: 19, minute: 30, tz: 'Asia/Kolkata' },
        }), { status: 200 });
      }
      if (url === '/api/kartik' && o.method === 'PUT') {
        const body = JSON.parse(o.body);
        pushCalls.push(body);
        return new Response(JSON.stringify({ revision: 6, state: body.state }), { status: 200 });
      }
      if (url === '/api/push/subscribe') {
        subscribeCalls.push(url);
      }
      return new Response('{}', { status: 404 });
    },
  });

  try {
    // Immediately before /api/bootstrap responds, workspace is visible and pre-auth isn't blocking.
    await env.waitMs(25);
    assert.equal(env.d.getElementById('authV').classList.contains('hide'), true);
    assert.equal(env.d.getElementById('appV').classList.contains('hide'), false);
    assert.match(env.d.getElementById('sync').textContent, /Showing cached data/);
    assert.equal(env.d.getElementById('alertTime').value, '19:30');
    assert.equal(subscribeCalls.length, 0);

    // User switches to My Vows tab and updates japa goal BEFORE Render finishes waking!
    env.d.querySelector('.tabs [data-t="vows"]').click();
    const goalInput = env.d.getElementById('goal');
    goalInput.value = '24';
    goalInput.dispatchEvent(new env.w.Event('change', { bubbles: true }));
    await env.waitMs(25);
    const pending = JSON.parse(env.w.localStorage.getItem('kv_pending_devotee@example.com'));
    assert.equal(pending.baseRevision, 5);
    assert.equal(pending.state.goal, 24);

    // Now Render responds with revision 5 -> must reconcile with baseRevision 5 without conflict and push revision 6!
    releaseBootstrap();
    await env.waitMs(450);
    assert.equal(env.d.getElementById('conflictPane').classList.contains('hide'), true);
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].revision, 5);
    assert.equal(pushCalls[0].state.goal, 24);
    assert.equal(env.w.localStorage.getItem('kv_rev_devotee@example.com'), '6');
    assert.match(env.d.getElementById('sync').textContent, /Saved to your account/);
  } finally {
    releaseBootstrap?.();
    env.dom.window.close();
  }
});

test('optimistic startup keeps cached data during 503 Render cold-start errors and protects unsynced work on 401', async () => {
  // 1) 503 Server waking up: stay in #appV, retain kv_last_user_v1.
  const offlineEnv = mountClientDom({
    seedStorage: {
      kv_last_user_v1: { name: 'Abhay Das', email: 'devotee@example.com', savedAt: Date.now() },
      'kv_cache_devotee@example.com': makeCachedState(),
      'kv_rev_devotee@example.com': 4,
    },
    fetchMock: async (url) => {
      if (url === '/api/bootstrap') return new Response('{"error":"starting"}', { status: 503 });
      return new Response('{}', { status: 404 });
    },
  });
  try {
    await offlineEnv.waitMs(40);
    assert.equal(offlineEnv.d.getElementById('appV').classList.contains('hide'), false);
    assert.match(offlineEnv.d.getElementById('sync').textContent, /Offline/);
    assert.ok(offlineEnv.w.localStorage.getItem('kv_last_user_v1'));
  } finally {
    offlineEnv.dom.window.close();
  }

  // 2) 401 with unsynced pending edits: clears kv_last_user_v1 for next load AND keeps #appV + conflict backup pane visible.
  const dirtyAuthEnv = mountClientDom({
    seedStorage: {
      kv_last_user_v1: { name: 'Abhay Das', email: 'devotee@example.com', savedAt: Date.now() },
      'kv_cache_devotee@example.com': makeCachedState(),
      'kv_pending_devotee@example.com': { baseRevision: 4, state: makeCachedState({ goal: 20 }) },
    },
    fetchMock: async (url) => {
      if (url === '/api/bootstrap') return new Response('{"error":"expired"}', { status: 401 });
      return new Response('{}', { status: 404 });
    },
  });
  try {
    await dirtyAuthEnv.waitMs(40);
    assert.equal(dirtyAuthEnv.w.localStorage.getItem('kv_last_user_v1'), null);
    assert.equal(dirtyAuthEnv.d.getElementById('appV').classList.contains('hide'), false);
    assert.equal(dirtyAuthEnv.d.getElementById('conflictPane').classList.contains('hide'), false);
  } finally {
    dirtyAuthEnv.dom.window.close();
  }

  // 3) Clean 401 (no pending edits): clears kv_last_user_v1 and switches to #authV for Google Sign-In.
  const cleanAuthEnv = mountClientDom({
    seedStorage: {
      kv_last_user_v1: { name: 'Abhay Das', email: 'devotee@example.com', savedAt: Date.now() },
      'kv_cache_devotee@example.com': makeCachedState(),
    },
    fetchMock: async (url) => {
      if (url === '/api/bootstrap') return new Response('{"error":"expired"}', { status: 401 });
      if (url === '/api/config') return new Response('{"googleClientId":"cid"}', { status: 200 });
      return new Response('{}', { status: 404 });
    },
  });
  try {
    await cleanAuthEnv.waitMs(40);
    assert.equal(cleanAuthEnv.w.localStorage.getItem('kv_last_user_v1'), null);
    assert.equal(cleanAuthEnv.d.getElementById('authV').classList.contains('hide'), false);
    assert.equal(cleanAuthEnv.d.getElementById('appV').classList.contains('hide'), true);
  } finally {
    cleanAuthEnv.dom.window.close();
  }

  // 4) Explicit logout clears kv_last_user_v1 and hits POST /api/auth/logout.
  let logoutPosted = false;
  const logoutEnv = mountClientDom({
    seedStorage: {
      kv_last_user_v1: { name: 'Abhay Das', email: 'devotee@example.com', savedAt: Date.now() },
      'kv_cache_devotee@example.com': makeCachedState(),
    },
    fetchMock: async (url) => {
      if (url === '/api/bootstrap') {
        return new Response(JSON.stringify({ user: { name: 'Abhay Das', email: 'devotee@example.com' }, state: makeCachedState(), revision: 4 }), { status: 200 });
      }
      if (url === '/api/auth/logout') {
        logoutPosted = true;
        return new Response('{"ok":true}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  try {
    await logoutEnv.waitMs(40);
    try {
      await logoutEnv.d.getElementById('out').onclick();
    } catch (err) {
      if (!/Not implemented: navigation/.test(String(err))) throw err;
    }
    assert.equal(logoutPosted, true);
    assert.equal(logoutEnv.w.localStorage.getItem('kv_last_user_v1'), null);
  } finally {
    logoutEnv.dom.window.close();
  }
});
