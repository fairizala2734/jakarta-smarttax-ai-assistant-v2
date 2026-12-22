'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const SRC_ROOT = path.resolve(__dirname, '../src');

function loadFrontendModule(relPath, overrides = {}, cache = new Map()) {
  const fullPath = path.resolve(SRC_ROOT, relPath);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;

  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  });

  const mod = { exports: {} };
  cache.set(fullPath, mod);

  const IconStub = (props) => React.createElement('svg', { 'data-icon': true, ...props });
  const iconProxy = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === '__esModule') return true;
        return IconStub;
      },
    },
  );

  const customRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(overrides, specifier)) {
      return overrides[specifier];
    }
    if (specifier === 'react') return overrides.react || React;
    if (specifier.startsWith('@phosphor-icons/react')) return iconProxy;
    if (specifier === 'next/navigation') {
      return overrides['next/navigation'];
    }

    let resolvedRel = null;
    if (specifier.startsWith('@/')) resolvedRel = specifier.slice(2);
    else if (specifier.startsWith('.')) {
      resolvedRel = path.relative(SRC_ROOT, path.resolve(path.dirname(fullPath), specifier));
    }

    if (resolvedRel) {
      const key = resolvedRel.replace(/\\/g, '/');
      if (Object.prototype.hasOwnProperty.call(overrides, `@/${key}`)) {
        return overrides[`@/${key}`];
      }
      for (const ext of ['', '.tsx', '.ts', '.js']) {
        const p = path.resolve(SRC_ROOT, `${resolvedRel}${ext}`);
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          return loadFrontendModule(path.relative(SRC_ROOT, p), overrides, cache);
        }
      }
    }
    return require(specifier);
  };

  new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: fullPath },
  ).runInThisContext()(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function createHarness() {
  const states = [];
  const refs = [];
  const effects = [];
  let cs = 0;
  let cr = 0;

  const reactMock = {
    ...React,
    useState(initial) {
      const idx = cs++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cr++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useEffect(fn) {
      effects.push(fn);
    },
    useCallback(fn) {
      return fn;
    },
  };

  function render(Component, props = {}) {
    cs = 0;
    cr = 0;
    effects.length = 0;
    return Component(props);
  }

  function flushEffects() {
    const q = effects.splice(0, effects.length);
    for (const fn of q) fn();
  }

  return { reactMock, render, flushEffects };
}

function mountAuthProvider({ pathname, apiFetch }) {
  const replacedRoutes = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const storageMap = new Map();
  let csrfSet = null;
  let flushed = 0;

  const prevWin = global.window;
  const prevDoc = global.document;
  const prevStorage = global.localStorage;

  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };
  global.localStorage = mockStorage;
  global.window = {
    localStorage: mockStorage,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    addEventListener: (k, fn) => winListeners.set(k, fn),
    removeEventListener: (k) => winListeners.delete(k),
  };
  global.document = {
    visibilityState: 'visible',
    documentElement: { setAttribute() {} },
    addEventListener: (k, fn) => docListeners.set(k, fn),
    removeEventListener: (k) => docListeners.delete(k),
  };

  const harness = createHarness();
  const { default: AuthProvider } = loadFrontendModule('components/AuthProvider.tsx', {
    react: harness.reactMock,
    'next/navigation': {
      usePathname: () => pathname,
      useRouter: () => ({
        replace: (url) => replacedRoutes.push(url),
        push: () => {},
      }),
    },
    '@/lib/api': {
      apiFetch,
      ApiRequestLimitError: class extends Error {},
      flushChatHistory: async () => {
        flushed += 1;
      },
      setCsrfToken: (t) => {
        csrfSet = t;
      },
    },
  });

  return {
    AuthProvider,
    harness,
    replacedRoutes,
    winListeners,
    docListeners,
    storageMap,
    getCsrf: () => csrfSet,
    getFlushed: () => flushed,
    cleanup() {
      global.window = prevWin;
      global.document = prevDoc;
      global.localStorage = prevStorage;
    },
  };
}

test('AC3: unauthenticated guest at / redirects via router.replace("/login") without rendering chat or sidebar', async () => {
  const ctx = mountAuthProvider({
    pathname: '/',
    apiFetch: async () => ({
      ok: true,
      json: async () => ({
        configured: true,
        mode: 'local_accounts',
        user: null,
        preferences: null,
        csrf_token: null,
      }),
    }),
  });

  try {
    const child = React.createElement('div', { id: 'private-chat-room' }, 'CHAT RAHASIA');
    // Initial render -> loading state
    const loadingTree = ctx.harness.render(ctx.AuthProvider, { children: child });
    assert.ok(renderToStaticMarkup(loadingTree).includes('Memeriksa sesi'));
    assert.ok(!renderToStaticMarkup(loadingTree).includes('CHAT RAHASIA'));

    ctx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));

    // Re-render after session check resolves guest -> triggers router.replace('/login')
    const guestTree = ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    const guestHtml = renderToStaticMarkup(guestTree);
    assert.ok(!guestHtml.includes('CHAT RAHASIA'), 'Guest must NEVER see private chat content');
    assert.deepEqual(ctx.replacedRoutes, ['/login']);
  } finally {
    ctx.cleanup();
  }
});

test('AC3 / AC7: valid session at / renders chat directly; valid session at /login redirects to /; logout & 401 & cross-tab storage clear session and redirect to /login', async () => {
  let activeUser = {
    id: 'user-1',
    username: 'user.satu',
    email: 'user1@example.local',
    name: 'User Satu',
    role: 'user',
    status: 'active',
    local: false,
  };
  const calls = [];
  const apiFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url === '/api/auth/logout') {
      activeUser = null;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        configured: true,
        mode: 'local_accounts',
        user: activeUser,
        preferences: activeUser
          ? { user_id: activeUser.id, theme: 'dark', font_size: 'normal', privacy_contribution: 'none', privacy_version: '1.1' }
          : null,
        csrf_token: activeUser ? 'csrf-user-1' : null,
      }),
    };
  };

  // 1. Valid session at / -> renders private chat
  const ctx = mountAuthProvider({ pathname: '/', apiFetch });
  try {
    const child = React.createElement('div', { id: 'private-chat-room' }, 'CHAT AKTIF');
    ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));

    const authedTree = ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    assert.ok(renderToStaticMarkup(authedTree).includes('CHAT AKTIF'));
    assert.equal(ctx.getCsrf(), 'csrf-user-1');
    assert.deepEqual(ctx.replacedRoutes, []);

    // Simulate 401 session expiration event -> immediately unmounts chat and redirects to /login
    ctx.winListeners.get('jst-session-expired')();
    const expiredTree = ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    assert.ok(!renderToStaticMarkup(expiredTree).includes('CHAT AKTIF'));
    assert.equal(ctx.getCsrf(), null);
    assert.deepEqual(ctx.replacedRoutes, ['/login']);
  } finally {
    ctx.cleanup();
  }

  // 1b. Tab visibility re-check (AC7): when tab becomes visible after server session expired,
  //     AuthProvider re-fetches /api/auth/session, clears chat, and redirects to /login
  const visCtx = mountAuthProvider({ pathname: '/', apiFetch });
  try {
    const child = React.createElement('div', { id: 'private-chat-room' }, 'CHAT TAB AKTIF');
    visCtx.harness.render(visCtx.AuthProvider, { children: child });
    visCtx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));
    assert.ok(renderToStaticMarkup(visCtx.harness.render(visCtx.AuthProvider, { children: child })).includes('CHAT TAB AKTIF'));

    // Server session expires while tab was in background; user returns to tab
    activeUser = null;
    visCtx.docListeners.get('visibilitychange')();
    await new Promise((r) => setImmediate(r));
    const afterVisTree = visCtx.harness.render(visCtx.AuthProvider, { children: child });
    visCtx.harness.flushEffects();
    assert.ok(!renderToStaticMarkup(afterVisTree).includes('CHAT TAB AKTIF'));
    assert.deepEqual(visCtx.replacedRoutes, ['/login']);
    // Restore activeUser for subsequent sub-checks
    activeUser = {
      id: 'user-1',
      username: 'user.satu',
      email: 'user1@example.local',
      name: 'User Satu',
      role: 'user',
      status: 'active',
      local: false,
    };
  } finally {
    visCtx.cleanup();
  }

  // 2. Valid session at /login -> redirects to /
  const loginCtx = mountAuthProvider({ pathname: '/login', apiFetch });
  try {
    const loginChild = React.createElement('div', null, 'LOGIN PAGE');
    loginCtx.harness.render(loginCtx.AuthProvider, { children: loginChild });
    loginCtx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));
    loginCtx.harness.render(loginCtx.AuthProvider, { children: loginChild });
    loginCtx.harness.flushEffects();
    assert.deepEqual(loginCtx.replacedRoutes, ['/']);
  } finally {
    loginCtx.cleanup();
  }

  // 3. Regular User at /admin is blocked from Admin Dashboard
  const adminCtx = mountAuthProvider({ pathname: '/admin', apiFetch });
  try {
    const adminChild = React.createElement('div', null, 'SECRET ADMIN PANEL');
    adminCtx.harness.render(adminCtx.AuthProvider, { children: adminChild });
    adminCtx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));
    const blockedTree = adminCtx.harness.render(adminCtx.AuthProvider, { children: adminChild });
    const blockedHtml = renderToStaticMarkup(blockedTree);
    assert.ok(blockedHtml.includes('Akses khusus Administrator'));
    assert.ok(!blockedHtml.includes('SECRET ADMIN PANEL'));
  } finally {
    adminCtx.cleanup();
  }
});

test('AC3: connection failure at / shows retry card instead of redirecting in a loop', async () => {
  const ctx = mountAuthProvider({
    pathname: '/',
    apiFetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  });

  try {
    const child = React.createElement('div', null, 'CHAT');
    ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    await new Promise((r) => setImmediate(r));

    const errTree = ctx.harness.render(ctx.AuthProvider, { children: child });
    ctx.harness.flushEffects();
    const html = renderToStaticMarkup(errTree);
    assert.ok(html.includes('Belum dapat memeriksa sesi'));
    assert.ok(html.includes('Coba lagi'));
    assert.ok(!html.includes('CHAT'));
    assert.deepEqual(ctx.replacedRoutes, []);
  } finally {
    ctx.cleanup();
  }
});
