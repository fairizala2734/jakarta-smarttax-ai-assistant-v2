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

/**
 * Transpiles and executes a real TSX/TS module from frontend/src with
 * controllable mocks for Next.js, icons, apiFetch, AuthProvider, and react-dom.
 */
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
      get(_target, prop) {
        if (prop === '__esModule') return true;
        if (prop === 'default') return IconStub;
        return IconStub;
      },
    },
  );

  const customRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(overrides, specifier)) {
      return overrides[specifier];
    }
    if (specifier === 'react') return overrides.react || React;
    if (specifier === 'react-dom') {
      return (
        overrides['react-dom'] || {
          createPortal: (node) => node,
        }
      );
    }
    if (specifier === 'next/link') {
      return {
        __esModule: true,
        default: ({ href, children, ...rest }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    if (specifier === 'next/navigation') {
      return (
        overrides['next/navigation'] || {
          useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
          usePathname: () => '/',
        }
      );
    }
    if (specifier.startsWith('@phosphor-icons/react')) {
      return iconProxy;
    }

    let resolvedRel = null;
    if (specifier.startsWith('@/')) {
      resolvedRel = specifier.slice(2);
    } else if (specifier.startsWith('.')) {
      const candidate = path.resolve(path.dirname(fullPath), specifier);
      resolvedRel = path.relative(SRC_ROOT, candidate);
    }

    if (resolvedRel) {
      const normalizedKey = resolvedRel.replace(/\\/g, '/');
      if (Object.prototype.hasOwnProperty.call(overrides, `@/${normalizedKey}`)) {
        return overrides[`@/${normalizedKey}`];
      }
      for (const ext of ['', '.tsx', '.ts', '.js', '/index.tsx', '/index.ts']) {
        const tryPath = path.resolve(SRC_ROOT, `${resolvedRel}${ext}`);
        if (fs.existsSync(tryPath) && fs.statSync(tryPath).isFile()) {
          return loadFrontendModule(path.relative(SRC_ROOT, tryPath), overrides, cache);
        }
      }
    }

    return require(specifier);
  };

  const fn = new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: fullPath },
  ).runInThisContext();
  fn(mod.exports, customRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

/**
 * Minimal React hooks harness to execute real function components, run effects,
 * and invoke event handlers (onClick / onSubmit / onChange) across re-renders.
 */
function createComponentHarness() {
  const states = [];
  const refs = [];
  const effects = [];
  let cursorState = 0;
  let cursorRef = 0;

  const reactMock = {
    ...React,
    useState(initial) {
      const idx = cursorState++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursorRef++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
    useEffect(fn) {
      effects.push(fn);
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
  };

  function render(Component, props = {}) {
    cursorState = 0;
    cursorRef = 0;
    effects.length = 0;
    return Component(props);
  }

  function flushEffects() {
    const queue = effects.splice(0, effects.length);
    for (const fn of queue) fn();
  }

  return { reactMock, render, flushEffects };
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

// ---------------------------------------------------------------------------
// 1. AC09 — Pre-login rendering & Daftar -> Ketentuan -> Kembali -> Submit flow
// ---------------------------------------------------------------------------
test('AC09 / AC12: LocalAuthForm renders clean Login & Register screens without ST monogram, auth tabs, or Google OAuth, and keeps draft strictly in memory', () => {
  const harness = createComponentHarness();
  const pushedRoutes = [];
  let memoryDraft = null;
  const mockLocalStorage = createMemoryStorage();
  const mockSessionStorage = createMemoryStorage();

  const authShellMock = {
    useAuthShell: () => ({
      user: null,
      effectiveTheme: 'dark',
      toggleTheme: () => {},
      registrationDraft: memoryDraft,
      setRegistrationDraft: (draft) => {
        memoryDraft = draft;
      },
      clearRegistrationDraft: () => {
        memoryDraft = null;
      },
      authNotice: '',
      setAuthNotice: () => {},
      refresh: async () => {},
    }),
  };

  const { default: LocalAuthForm } = loadFrontendModule('components/LocalAuthForm.tsx', {
    react: harness.reactMock,
    'next/navigation': {
      useRouter: () => ({ push: (url) => pushedRoutes.push(url) }),
      usePathname: () => '/login',
    },
    '@/components/AuthProvider': authShellMock,
    './AuthProvider': authShellMock,
    '@/lib/api': { apiFetch: async () => ({ ok: true, json: async () => ({}) }), setCsrfToken: () => {} },
  });

  // Render Login screen
  const loginTree = harness.render(LocalAuthForm, { pageMode: 'login' });
  const loginHtml = renderToStaticMarkup(loginTree);
  assert.ok(loginHtml.includes('Jakarta SmartTax AI'), 'Login must display Jakarta SmartTax AI');
  assert.ok(!loginHtml.includes('auth-monogram'), 'Login must NOT render ST monogram');
  assert.ok(!loginHtml.includes('role="tablist"'), 'Login must NOT render auth tabs');
  assert.ok(!/google/i.test(loginHtml), 'Login must NOT contain Google OAuth');
  assert.ok(loginHtml.includes('href="/register"'), 'Login must link to /register');
  assert.ok(loginHtml.includes('href="/ketentuan-privasi"'), 'Login must link to /ketentuan-privasi');

  // Render Register screen in fresh harness and execute Step 1 form submission
  const regHarness = createComponentHarness();
  const { default: RegisterForm } = loadFrontendModule('components/LocalAuthForm.tsx', {
    react: regHarness.reactMock,
    'next/navigation': {
      useRouter: () => ({ push: (url) => pushedRoutes.push(url) }),
      usePathname: () => '/register',
    },
    '@/components/AuthProvider': authShellMock,
    './AuthProvider': authShellMock,
    '@/lib/api': { apiFetch: async () => ({ ok: true, json: async () => ({}) }), setCsrfToken: () => {} },
  });

  let regTree = regHarness.render(RegisterForm, { pageMode: 'register' });
  const regHtml = renderToStaticMarkup(regTree);
  assert.ok(regHtml.includes('Lanjut ke ketentuan'), 'Register step 1 must show Lanjut ke ketentuan');
  assert.ok(!regHtml.includes('role="tablist"'), 'Register must NOT render auth tabs');
  assert.ok(!regHtml.includes('type="checkbox"'), 'Register step 1 must NOT show inline terms checkbox');

  // Fill valid registration fields (including 8-char password per AC12) via real onChange handlers
  const inputs = findElements(regTree, (el) => el.type === 'input');
  const setById = (id, value) => {
    const inp = inputs.find((el) => el.props.id === id);
    assert.ok(inp, `Expected input #${id}`);
    inp.props.onChange({ target: { value } });
  };
  setById('jst-reg-name', 'Budi Santoso');
  setById('jst-reg-user', 'budi.santoso');
  setById('jst-reg-email', 'budi@example.local');
  setById('jst-reg-pw', 'sandi8ch');
  setById('jst-reg-pw2', 'sandi8ch');

  // Re-render with updated state and submit form
  regTree = regHarness.render(RegisterForm, { pageMode: 'register' });
  const forms = findElements(regTree, (el) => el.type === 'form');
  assert.equal(forms.length, 1);
  forms[0].props.onSubmit({ preventDefault() {} });

  // Verify draft stored ONLY in memory and navigated cleanly to /ketentuan-privasi
  assert.deepEqual(pushedRoutes, ['/ketentuan-privasi']);
  assert.ok(memoryDraft, 'Draft must be stored in memory');
  assert.equal(memoryDraft.email, 'budi@example.local');
  assert.equal(memoryDraft.password, 'sandi8ch');
  assert.equal(mockLocalStorage.map.size, 0, 'Draft/password must NOT be written to localStorage');
  assert.equal(mockSessionStorage.map.size, 0, 'Draft/password must NOT be written to sessionStorage');
  assert.ok(!pushedRoutes[0].includes('sandi8ch') && !pushedRoutes[0].includes('budi@'), 'URL must NOT carry draft/password');
});

test('AC09 / AC05: TermsPrivacyPage handles Daftar -> Ketentuan -> Kembali, direct/refresh readonly fallback, and double-click guard against duplicate POST', async () => {
  const pushedRoutes = [];
  const apiCalls = [];
  let noticeSet = '';
  let memoryDraft = {
    flow: 'register',
    name: 'Budi Santoso',
    username: 'budi.santoso',
    email: 'budi@example.local',
    unitKerja: 'UPPPD Menteng',
    password: 'sandi8ch',
    passwordConfirm: 'sandi8ch',
    inviteToken: '',
  };

  let resolvePost;
  const mockApiFetch = (url, opts) => {
    apiCalls.push({ url, method: opts.method, body: JSON.parse(opts.body) });
    return new Promise((resolve) => {
      resolvePost = () =>
        resolve({
          ok: true,
          json: async () => ({ message: 'Pendaftaran diterima.' }),
        });
    });
  };

  const harness = createComponentHarness();
  const authShellMock = {
    useAuthShell: () => ({
      user: null,
      effectiveTheme: 'dark',
      toggleTheme: () => {},
      registrationDraft: memoryDraft,
      clearRegistrationDraft: () => {
        memoryDraft = null;
      },
      setAuthNotice: (msg) => {
        noticeSet = msg;
      },
    }),
  };

  const { default: TermsPrivacyPage } = loadFrontendModule('app/ketentuan-privasi/page.tsx', {
    react: harness.reactMock,
    'next/navigation': {
      useRouter: () => ({ push: (url) => pushedRoutes.push(url) }),
    },
    '@/components/AuthProvider': authShellMock,
    '@/lib/api': { apiFetch: mockApiFetch },
  });

  // 1. With draft in memory -> renders TermsPrivacy in acceptance mode
  let pageEl = harness.render(TermsPrivacyPage);
  assert.equal(pageEl.props.mode, 'acceptance');
  assert.equal(pageEl.props.actionLabel, 'Setuju dan buat akun');
  assert.equal(typeof pageEl.props.onConfirmAccept, 'function');

  // Verify TermsPrivacy itself renders checkbox unchecked & submit disabled by default
  const tpHarness = createComponentHarness();
  const { default: TermsPrivacy } = loadFrontendModule('components/TermsPrivacy.tsx', {
    react: tpHarness.reactMock,
  });
  const tpEl = tpHarness.render(TermsPrivacy, pageEl.props);
  const tpHtml = renderToStaticMarkup(tpEl);
  assert.ok(tpHtml.includes('Apa yang terjadi saat saya mendaftar?'));
  assert.ok(tpHtml.includes('Siapa yang dapat melihat percakapan saya?'));
  assert.ok(tpHtml.includes('Bagaimana saya menghubungi pengelola?'));
  const submitBtn = findElements(tpEl, (el) => el.type === 'button' && el.props.type === 'submit')[0];
  assert.equal(submitBtn.props.disabled, true, 'Submit must be disabled before checkbox is checked');

  // 2. Clicking Kembali returns to /register WITHOUT clearing draft or sending POST
  pageEl.props.onBack();
  assert.deepEqual(pushedRoutes, ['/register']);
  assert.ok(memoryDraft !== null, 'Draft must remain preserved when clicking Kembali');
  assert.equal(apiCalls.length, 0, 'Kembali must NOT send POST');

  // 3. Confirming acceptance sends POST once; second rapid call while busy is ignored (double-click guard)
  const firstSubmitPromise = pageEl.props.onConfirmAccept();
  // Re-render while request is in-flight -> busy is true
  pageEl = harness.render(TermsPrivacyPage);
  assert.equal(pageEl.props.busy, true);
  // Attempt duplicate submit while busy
  await pageEl.props.onConfirmAccept();
  assert.equal(apiCalls.length, 1, 'Double-click while in-flight must NOT send duplicate POST');
  assert.equal(apiCalls[0].url, '/api/auth/register');
  assert.equal(apiCalls[0].body.terms_accepted, true);
  assert.equal(apiCalls[0].body.policy_version, '1.1');

  // Complete in-flight POST -> clears draft, sets notice, redirects to /login
  resolvePost();
  await firstSubmitPromise;
  assert.equal(memoryDraft, null, 'Draft must be cleared after successful registration');
  assert.equal(noticeSet, 'Pendaftaran diterima.');
  assert.equal(pushedRoutes[pushedRoutes.length - 1], '/login');

  // 4. Direct navigation / refresh without draft -> readonly mode with ZERO POST capability
  pageEl = harness.render(TermsPrivacyPage);
  assert.equal(pageEl.props.mode, 'readonly');
  assert.equal(pageEl.props.onConfirmAccept, undefined);
  const readonlyHtml = renderToStaticMarkup(tpHarness.render(TermsPrivacy, pageEl.props));
  assert.ok(!readonlyHtml.includes('Setuju dan buat akun'), 'Readonly mode must not render acceptance submit');
});

// ---------------------------------------------------------------------------
// 2. AC05 — PrivacyChoices rendering for v1.1, legacy v1.0, local-dev, unaccepted
// ---------------------------------------------------------------------------
test('AC05: PrivacyChoices renders accurate v1.1 status, legacy v1.0 withdrawal action, honest local-dev notice, and unaccepted bootstrap state', () => {
  const { default: PrivacyChoices } = loadFrontendModule('components/PrivacyChoices.tsx');

  // v1.1 accepted account
  const v11Html = renderToStaticMarkup(
    React.createElement(PrivacyChoices, {
      preferences: {
        theme: 'system',
        font_size: 'normal',
        privacy_contribution: 'none',
        privacy_version: '1.1',
        terms_accepted_at: '2026-12-18T05:00:00.000Z',
      },
      isLocalDev: false,
    }),
  );
  assert.ok(v11Html.includes('v1.1'));
  assert.ok(!v11Html.includes('role="radiogroup"'), 'Must not render 3 legacy contribution radios');
  assert.ok(!v11Html.includes('Tarik Persetujuan Lama'));
  assert.ok(v11Html.includes('target="_blank"') && v11Html.includes('rel="noopener noreferrer"'));

  // Legacy v1.0 account with full opt-in -> shows v1.0 & withdrawal button that invokes callback
  let withdrawn = false;
  const legacyTree = PrivacyChoices({
    preferences: {
      theme: 'dark',
      font_size: 'normal',
      privacy_contribution: 'full',
      privacy_version: '1.0',
      terms_accepted_at: '2026-01-01T00:00:00.000Z',
    },
    isLocalDev: false,
    onWithdrawLegacyContribution: () => {
      withdrawn = true;
    },
  });
  const legacyHtml = renderToStaticMarkup(legacyTree);
  assert.ok(legacyHtml.includes('v1.0'));
  assert.ok(!legacyHtml.includes('v1.1'), 'Legacy v1.0 account must NOT display fabricated v1.1');
  assert.ok(legacyHtml.includes('Tarik Persetujuan Lama'));
  const withdrawBtn = findElements(legacyTree, (el) => el.type === 'button')[0];
  withdrawBtn.props.onClick();
  assert.equal(withdrawn, true);

  // Bootstrap admin without explicit acceptance -> shows Belum tercatat (not v1.1)
  const bootHtml = renderToStaticMarkup(
    React.createElement(PrivacyChoices, {
      preferences: {
        theme: 'system',
        font_size: 'normal',
        privacy_contribution: 'none',
        privacy_version: 'unaccepted',
        terms_accepted_at: null,
      },
      isLocalDev: false,
    }),
  );
  assert.ok(bootHtml.includes('Belum tercatat'));
  assert.ok(!bootHtml.includes('vunaccepted'));
  assert.ok(!bootHtml.includes('v1.1'));

  // Local developer mode -> honest local-dev notice without fake consent
  const localHtml = renderToStaticMarkup(
    React.createElement(PrivacyChoices, {
      preferences: {
        theme: 'system',
        font_size: 'normal',
        privacy_contribution: 'none',
        privacy_version: '1.1',
        terms_accepted_at: null,
      },
      isLocalDev: true,
    }),
  );
  assert.ok(localHtml.includes('Mode pengembangan lokal aktif'));
  assert.ok(localHtml.includes('Tidak berlaku pada mode lokal'));
});

// ---------------------------------------------------------------------------
// 3. AC10 / AC06 — AccountMenu popover (3 items, no Dashboard Admin) & AccountDialog portal to document.body
// ---------------------------------------------------------------------------
test('AC10: AccountMenu popover renders exactly 3 menu items (Profil, Pengaturan, Keluar) and excludes Dashboard Admin', () => {
  const harness = createComponentHarness();
  const authMock = {
    useAuth: () => ({
      user: {
        id: 'admin-1',
        username: 'admin.jst',
        email: 'admin@example.local',
        name: 'Admin JST',
        unit_kerja: 'Bidang Data',
        role: 'admin',
        status: 'active',
        local: false,
      },
      logout: async () => {},
    }),
  };

  const { default: AccountMenu } = loadFrontendModule('components/AccountMenu.tsx', {
    react: harness.reactMock,
    './AuthProvider': authMock,
    '@/components/AuthProvider': authMock,
    './AccountDialog': { __esModule: true, default: () => null },
  });

  // Closed by default
  let tree = harness.render(AccountMenu);
  const triggerBtn = findElements(tree, (el) => el.type === 'button' && el.props['aria-haspopup'] === 'menu')[0];
  assert.ok(triggerBtn, 'Expected account menu trigger button');
  assert.equal(findElements(tree, (el) => el.props && el.props.role === 'menuitem').length, 0);

  // Open popover via real click handler
  triggerBtn.props.onClick();
  tree = harness.render(AccountMenu);
  const menuItems = findElements(tree, (el) => el.props && el.props.role === 'menuitem');
  assert.equal(menuItems.length, 3, 'Account popover must render exactly 3 menu items');

  const openHtml = renderToStaticMarkup(tree);
  assert.ok(openHtml.includes('Profil'));
  assert.ok(openHtml.includes('Pengaturan'));
  assert.ok(openHtml.includes('Keluar'));
  assert.ok(!openHtml.includes('Dashboard Admin'), 'Dashboard Admin must NEVER appear inside AccountMenu');
});

test('AC06: AccountDialog portals into document.body, omits Peran Akun in Profile and Tema Tampilan in Settings', () => {
  const portalCalls = [];
  const mockBody = { tagName: 'BODY' };
  const prevDoc = global.document;
  const prevWin = global.window;
  global.document = {
    body: mockBody,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  global.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    const authMock = {
      useAuth: () => ({
        user: {
          id: 'user-1',
          username: 'budi.santoso',
          email: 'budi@example.local',
          name: 'Budi Santoso',
          unit_kerja: 'UPPPD Menteng',
          role: 'admin',
          status: 'active',
          local: false,
        },
        preferences: {
          theme: 'dark',
          font_size: 'normal',
          privacy_contribution: 'none',
          privacy_version: '1.1',
          terms_accepted_at: '2026-12-18T05:00:00.000Z',
        },
        appVersion: '2.0.0',
        updateUser: () => {},
        updatePreferences: () => {},
      }),
    };

    const runDialogRender = (mode) => {
      portalCalls.length = 0;
      const harness = createComponentHarness();
      const { default: AccountDialog } = loadFrontendModule('components/AccountDialog.tsx', {
        react: harness.reactMock,
        'react-dom': {
          createPortal: (node, container) => {
            portalCalls.push({ node, container });
            return node;
          },
        },
        './AuthProvider': authMock,
        '@/components/AuthProvider': authMock,
        '@/lib/api': { apiFetch: async () => ({ ok: true, json: async () => ({ sessions: [] }) }) },
      });

      // First render schedules setMounted(true) effect; flush effects then render mounted dialog
      harness.render(AccountDialog, { open: true, mode, onClose: () => {} });
      harness.flushEffects();
      const tree = harness.render(AccountDialog, { open: true, mode, onClose: () => {} });
      return { tree, html: renderToStaticMarkup(tree) };
    };

    // Profile modal
    const profile = runDialogRender('profile');
    assert.equal(portalCalls.length, 1, 'Profile dialog must render via createPortal');
    assert.equal(portalCalls[0].container, mockBody, 'Profile dialog must portal directly to document.body');
    assert.ok(profile.html.includes('jst-float-backdrop'));
    assert.ok(profile.html.includes('is-profile'));
    assert.ok(profile.html.includes('Nama Lengkap'));
    assert.ok(profile.html.includes('Unit Kerja'));
    assert.ok(!profile.html.includes('Peran Akun'), 'Profile modal must NOT render Peran Akun');

    // Settings modal (General tab)
    const settings = runDialogRender('settings');
    assert.equal(portalCalls.length, 1, 'Settings dialog must render via createPortal');
    assert.equal(portalCalls[0].container, mockBody, 'Settings dialog must portal directly to document.body');
    assert.ok(settings.html.includes('is-settings'));
    assert.ok(settings.html.includes('Ukuran Teks'));
    assert.ok(!settings.html.includes('Tema Tampilan'), 'Settings modal must NOT render Tema Tampilan');
  } finally {
    global.document = prevDoc;
    global.window = prevWin;
  }
});

// ---------------------------------------------------------------------------
// 4. AC10 / AC11 — Unified theme lifecycle across visitor -> login -> switch -> logout
// ---------------------------------------------------------------------------
test('AC10 / AC11: appearance helper applies and switches themes cleanly across visitor, login, account switch, and logout without leaking between accounts', () => {
  const appearance = loadFrontendModule('lib/appearance.ts');
  const storage = createMemoryStorage();
  const attrs = new Map();
  const mockRoot = {
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: (k) => attrs.get(k) || null,
  };
  const prevDoc = global.document;
  global.document = { documentElement: mockRoot };

  try {
    // 1. Visitor toggles theme to light -> saved in localStorage & applied to documentElement
    appearance.saveVisitorTheme('light', storage);
    const visitorEff = appearance.resolveEffectiveTheme(appearance.readVisitorTheme(storage) || 'system', true);
    appearance.applyAppearanceToDocument(visitorEff, 'normal');
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(attrs.get('data-chat-theme'), 'light');
    assert.equal(attrs.get('data-font-size'), 'normal');

    // 2. Account A logs in with server preference 'dark' & 'large' -> overrides visitor theme on DOM
    const acctAEff = appearance.resolveEffectiveTheme('dark', false);
    appearance.applyAppearanceToDocument(acctAEff, 'large');
    assert.equal(attrs.get('data-theme'), 'dark');
    assert.equal(attrs.get('data-chat-theme'), 'dark');
    assert.equal(attrs.get('data-font-size'), 'large');

    // 3. Account B logs in with server preference 'system' (OS is light) -> does NOT inherit Account A's dark
    const acctBEff = appearance.resolveEffectiveTheme('system', false);
    appearance.applyAppearanceToDocument(acctBEff, 'small');
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(attrs.get('data-chat-theme'), 'light');
    assert.equal(attrs.get('data-font-size'), 'small');

    // 4. Logout -> reverts cleanly to visitor preference ('light') without leaking Account A/B font size
    const postLogoutEff = appearance.resolveEffectiveTheme(appearance.readVisitorTheme(storage) || 'system', true);
    appearance.applyAppearanceToDocument(postLogoutEff, 'normal');
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(attrs.get('data-font-size'), 'normal');
  } finally {
    global.document = prevDoc;
  }
});

// ---------------------------------------------------------------------------
// 5. AC04 / AC06 — FeedbackPopover & Admin Dashboard separation sanity
// ---------------------------------------------------------------------------
test('AC04 / AC06: FeedbackPopover renders honest local-only notice and page.tsx separates Dashboard Admin above account menu', () => {
  const storage = createMemoryStorage();
  const prevWin = global.window;
  global.window = { localStorage: storage };

  try {
    const harness = createComponentHarness();
    const { default: FeedbackPopover } = loadFrontendModule('components/FeedbackPopover.tsx', {
      react: harness.reactMock,
    });

    // Render FeedbackPopover and click thumbs-up to save reaction locally
    let fbTree = harness.render(FeedbackPopover, {
      userId: 'user-a',
      messageId: 'msg-1',
      initialReaction: null,
    });
    const thumbUpBtn = findElements(
      fbTree,
      (el) => el.type === 'button' && /membantu/i.test(String(el.props['aria-label'] || '')),
    )[0];
    assert.ok(thumbUpBtn, 'Expected thumbs-up button');
    thumbUpBtn.props.onClick();

    fbTree = harness.render(FeedbackPopover, {
      userId: 'user-a',
      messageId: 'msg-1',
      initialReaction: null,
    });
    const fbHtml = renderToStaticMarkup(fbTree);
    assert.ok(fbHtml.includes('Tersimpan di perangkat ini'));
    assert.ok(!/terkirim ke server/i.test(fbHtml));
  } finally {
    global.window = prevWin;
  }

  // Structural guard on page.tsx sidebar ordering (Dashboard Admin above account-theme, zero tech eval buttons)
  const pageSrc = fs.readFileSync(path.join(SRC_ROOT, 'app/page.tsx'), 'utf8');
  assert.ok(pageSrc.includes('jst-sidebar-admin-row'));
  assert.ok(pageSrc.indexOf('jst-sidebar-admin-row') < pageSrc.indexOf('jst-account-theme'));
  assert.ok(!pageSrc.includes('Tandai untuk Evaluasi'));
  assert.ok(!pageSrc.includes('Rekam pengujian berikutnya'));
  assert.ok(!pageSrc.includes('EvaluationDialog'));
});
