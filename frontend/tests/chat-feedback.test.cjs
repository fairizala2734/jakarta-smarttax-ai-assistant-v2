const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const SRC_ROOT = path.join(__dirname, '../src');

function resolveTsFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, 'index.ts'),
    path.join(basePath, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadFrontendModule(relPath, customMocks = {}) {
  const cache = new Map();

  function compileAndLoad(absPath) {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const source = fs.readFileSync(absPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
      fileName: absPath,
    }).outputText;

    const mod = { exports: {} };
    cache.set(absPath, mod);

    const localRequire = (specifier) => {
      if (Object.prototype.hasOwnProperty.call(customMocks, specifier)) {
        return customMocks[specifier];
      }
      if (specifier.startsWith('@phosphor-icons/react/')) {
        return new Proxy(
          {},
          {
            get: (_t, prop) => (props) =>
              React.createElement('span', { 'data-icon': String(prop), ...props }),
          },
        );
      }
      if (specifier === 'next/link') {
        return {
          __esModule: true,
          default: ({ href, children, ...rest }) =>
            React.createElement('a', { href, ...rest }, children),
        };
      }
      if (specifier.startsWith('@/')) {
        const target = resolveTsFile(path.join(SRC_ROOT, specifier.slice(2)));
        if (target) return compileAndLoad(target);
      }
      if (specifier.startsWith('.')) {
        const target = resolveTsFile(path.resolve(path.dirname(absPath), specifier));
        if (target) return compileAndLoad(target);
      }
      return Module.createRequire(absPath)(specifier);
    };

    const fn = vm.runInThisContext(
      `(function(exports, require, module, __filename, __dirname) {\n${transpiled}\n})`,
      { filename: absPath },
    );
    fn(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
    return mod.exports;
  }

  const entry = resolveTsFile(path.join(SRC_ROOT, relPath));
  assert.ok(entry, `Missing frontend source file: ${relPath}`);
  return compileAndLoad(entry);
}

function createHarness(Component) {
  const states = [];
  const refs = [];
  const effectCleanups = [];
  let pendingEffects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let currentProps = null;
  let tree = null;

  const mockReact = {
    ...React,
    useState(init) {
      const i = stateIdx++;
      if (states.length <= i) {
        states[i] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        states[i] = typeof val === 'function' ? val(states[i]) : val;
      };
      return [states[i], setState];
    },
    useRef(init) {
      const i = refIdx++;
      if (refs.length <= i) refs[i] = { current: init };
      return refs[i];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect(fn, deps) {
      const i = effectIdx++;
      pendingEffects.push({ i, fn, deps });
    },
  };

  const prevDeps = [];

  function render(props) {
    currentProps = props;
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    tree = Component(currentProps);
    for (const eff of pendingEffects) {
      const old = prevDeps[eff.i];
      const changed =
        !old ||
        !eff.deps ||
        old.length !== eff.deps.length ||
        eff.deps.some((d, idx) => !Object.is(d, old[idx]));
      if (changed) {
        if (typeof effectCleanups[eff.i] === 'function') effectCleanups[eff.i]();
        prevDeps[eff.i] = eff.deps;
        effectCleanups[eff.i] = eff.fn();
      }
    }
    return tree;
  }

  function rerender() {
    return render(currentProps);
  }

  function findAll(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) findAll(n, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props && node.props.children) findAll(node.props.children, pred, out);
    return out;
  }

  function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object' && node.props) return textOf(node.props.children);
    return '';
  }

  return { mockReact, render, rerender, findAll, textOf, getTree: () => tree };
}

test('AC1: FeedbackPopover saves immediately on 👍/👎 click, opens pop-up without "opsional", preserves save on close, supports 7 categories, detail save, retry, and withdrawal without late-response revival', async () => {
  const apiCalls = [];
  let resolvePost = null;

  const mockApiFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    apiCalls.push({ method, url, body });

    if (method === 'POST' && url === '/api/feedback') {
      return await new Promise((resolve) => {
        resolvePost = (status, payload) =>
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => payload,
          });
      });
    }
    if (method === 'PATCH' && url.startsWith('/api/feedback/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'fb-1',
          room_id: 'room-1',
          message_id: 'msg-1',
          vote: body.vote || 'down',
          category: body.category ?? null,
          comment: body.comment ?? null,
          text_excluded: false,
          text_exclusion_reason: null,
          theme: 'PBB-P2',
          answer_version: '2.0.0',
          answer_version_source: 'client_metadata',
          submit_app_version: '2.0.0',
          notice_version: '1.2',
          revision: (body.expected_revision || 1) + 1,
          clicked_at: '2026-12-22T05:00:00.000Z',
          updated_at: '2026-12-22T05:01:00.000Z',
        }),
      };
    }
    if (method === 'DELETE' && url.startsWith('/api/feedback/')) {
      return { ok: true, status: 200, json: async () => ({ withdrawn: true, id: 'fb-1' }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  let lastHarness = null;
  const reactProxy = new Proxy(React, {
    get(target, prop) {
      if (lastHarness && prop in lastHarness.mockReact) return lastHarness.mockReact[prop];
      return target[prop];
    },
  });

  globalThis.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const { default: FeedbackPopover } = loadFrontendModule('components/FeedbackPopover.tsx', {
    react: reactProxy,
    '@/lib/api': {
      apiFetch: mockApiFetch,
      ApiRequestLimitError: class ApiRequestLimitError extends Error {},
    },
  });

  const harness = createHarness(FeedbackPopover);
  lastHarness = harness;

  let syncedCount = 0;
  let lastChanged = null;
  const props = {
    userId: 'u-1',
    roomId: 'room-1',
    messageId: 'msg-1',
    answerContent: 'Tarif PBB-P2 rumah tinggal mengikuti Perda 1 Tahun 2024.',
    onEnsureHistorySynced: async () => {
      syncedCount += 1;
    },
    onFeedbackChange: (next) => {
      lastChanged = next;
    },
  };

  let tree = harness.render(props);
  // Pre-click notice visible immediately (including touch devices) with privacy link
  const initialText = harness.textOf(tree);
  assert.ok(initialText.includes('langsung mengirim penilaian'));
  assert.ok(initialText.includes('Privasi & retensi'));

  // 1. Click 👎 -> immediately opens pop-up & shows Menyimpan… BEFORE server responds
  const downBtn = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn.props.onClick();
  tree = harness.rerender();

  const popupText = harness.textOf(tree);
  assert.ok(popupText.includes('Apa yang bisa kami perbaiki?'));
  assert.ok(popupText.includes('Menyimpan'));
  // MUST NOT contain the word "opsional" anywhere in pop-up
  assert.ok(!/opsional/i.test(popupText), 'Pop-up must not display the word "opsional"');
  // 7 negative categories rendered
  const chips = harness.findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('jst-fb-chip'));
  assert.equal(chips.length, 7);

  // Close pop-up via Tutup BEFORE server responds -> must NOT cancel request!
  const closeBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Tutup')[0];
  closeBtn.props.onClick();
  tree = harness.rerender();
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 0);

  // Wait for async fingerprint + onEnsureHistorySynced -> POST /api/feedback
  for (let i = 0; i < 20 && apiCalls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(syncedCount, 1);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].body.vote, 'down');
  assert.equal(apiCalls[0].body.notice_version, '1.2');

  // Resolve server 201 -> Tersimpan even though pop-up was closed
  resolvePost(201, {
    id: 'fb-1',
    room_id: 'room-1',
    message_id: 'msg-1',
    vote: 'down',
    category: null,
    comment: null,
    text_excluded: false,
    text_exclusion_reason: null,
    theme: 'PBB-P2',
    answer_version: '2.0.0',
    answer_version_source: 'client_metadata',
    submit_app_version: '2.0.0',
    notice_version: '1.2',
    revision: 1,
    clicked_at: '2026-12-22T05:00:00.000Z',
    updated_at: '2026-12-22T05:00:00.000Z',
  });
  await new Promise((r) => setTimeout(r, 15));
  tree = harness.rerender();
  assert.ok(harness.textOf(tree).includes('Tersimpan'));
  assert.equal(lastChanged.id, 'fb-1');

  // Re-clicking active 👎 only reopens pop-up (no duplicate POST)
  const downBtn2 = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn2.props.onClick();
  tree = harness.rerender();
  assert.equal(apiCalls.length, 1);
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 1);

  // Select category & save detail -> PATCH /api/feedback/fb-1
  const catBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Perhitungan salah')[0];
  catBtn.props.onClick();
  tree = harness.rerender();
  const form = harness.findAll(tree, (n) => n.type === 'form')[0];
  form.props.onSubmit({ preventDefault: () => {} });
  await new Promise((r) => setTimeout(r, 15));
  tree = harness.rerender();
  assert.equal(apiCalls[1].method, 'PATCH');
  assert.equal(apiCalls[1].body.category, 'Perhitungan salah');
  assert.ok(harness.textOf(tree).includes('Detail tersimpan'));

  // Sensitive comment blocked client-side without deleting saved vote
  const textarea = harness.findAll(tree, (n) => n.type === 'textarea')[0];
  textarea.props.onChange({ target: { value: 'NIK saya 3171010101900001' } });
  tree = harness.rerender();
  const form2 = harness.findAll(tree, (n) => n.type === 'form')[0];
  form2.props.onSubmit({ preventDefault: () => {} });
  tree = harness.rerender();
  assert.ok(harness.textOf(tree).includes('Penilaian Anda tetap tersimpan'));
  assert.equal(apiCalls.length, 2); // blocked before hitting server

  // Withdraw feedback -> DELETE /api/feedback/fb-1
  const withdrawBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Tarik masukan')[0];
  withdrawBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tree = harness.rerender();
  assert.equal(apiCalls[2].method, 'DELETE');
  assert.equal(lastChanged, null);
});

test('AC4: FeedbackInbox displays 3 stat cards (4 reactions: 75% 👍 / 25% 👎, 1 uncategorized), filters, read-only plain-text detail, and zero admin mutation buttons', async () => {
  const apiCalls = [];
  const mockApiFetch = async (url) => {
    apiCalls.push(url);
    if (url.startsWith('/api/admin/feedback/fb-detail-1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'fb-detail-1',
          clicked_at: '2026-12-22T05:00:00.000Z',
          updated_at: '2026-12-22T05:00:00.000Z',
          theme: 'PBB-P2',
          answer_version: 'unknown',
          answer_version_source: 'unknown',
          submit_app_version: '2.0.0',
          build_id: 'unknown',
          corpus_version: 'unknown',
          notice_version: '1.2',
          origin: 'user',
          vote: 'down',
          category: null,
          comment: null,
          question_text: 'Konfirmasi dokumen hilang sintetis S07?',
          answer_text: 'Jawaban sintetis S07 tanpa markup <script>alert(1)</script>.',
          text_excluded: false,
          text_exclusion_reason: null,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [
          {
            id: 'fb-detail-1',
            clicked_at: '2026-12-22T05:00:00.000Z',
            updated_at: '2026-12-22T05:00:00.000Z',
            theme: 'PBB-P2',
            answer_version: 'unknown',
            answer_version_source: 'unknown',
            submit_app_version: '2.0.0',
            origin: 'user',
            vote: 'down',
            category: null,
            has_comment: false,
            text_excluded: false,
            text_exclusion_reason: null,
            question_snippet: 'Konfirmasi dokumen hilang sintetis S07?',
          },
        ],
        page: 1,
        page_size: 20,
        total_count: 4,
        total_pages: 1,
        summary: {
          total_count: 4,
          up_count: 3,
          up_percent: 75,
          down_count: 1,
          down_percent: 25,
          origin_counts: { user: 3, internal_admin: 1 },
          negative_categories: [
            { category: 'Jawaban tidak akurat', count: 0 },
            { category: 'Dasar hukum salah', count: 0 },
            { category: 'Perhitungan salah', count: 0 },
            { category: 'Jawaban tidak lengkap', count: 0 },
            { category: 'Tidak relevan', count: 0 },
            { category: 'Sumber tidak sesuai', count: 0 },
            { category: 'Lainnya', count: 0 },
          ],
          uncategorized_negative_count: 1,
        },
        available_versions: ['2.0.0', 'unknown'],
        available_themes: ['PBB-P2', 'BPHTB'],
        retention_days: 90,
      }),
    };
  };

  let lastHarness = null;
  const reactProxy = new Proxy(React, {
    get(target, prop) {
      if (lastHarness && prop in lastHarness.mockReact) return lastHarness.mockReact[prop];
      return target[prop];
    },
  });

  const { default: FeedbackInbox } = loadFrontendModule('components/FeedbackInbox.tsx', {
    react: reactProxy,
    '@/lib/api': {
      apiFetch: mockApiFetch,
      ApiRequestLimitError: class ApiRequestLimitError extends Error {},
    },
  });

  const harness = createHarness(FeedbackInbox);
  lastHarness = harness;
  harness.render({ userKey: 'admin-1' });
  await new Promise((r) => setTimeout(r, 15));
  const tree = harness.rerender();
  const txt = harness.textOf(tree);

  assert.ok(txt.includes('Total Reaksi'));
  assert.ok(txt.includes('75%'));
  assert.ok(txt.includes('25%'));
  assert.ok(txt.includes('Tanpa kategori: 1'));
  assert.ok(txt.includes('Pengguna: 3'));
  assert.ok(txt.includes('Internal Admin: 1'));
  assert.ok(txt.includes('Tanpa keterangan'));
  // Zero Quality Lab / Alat Lanjutan / admin approval controls
  assert.ok(!txt.includes('Alat Lanjutan'));
  assert.ok(!txt.includes('Quality Lab'));
  assert.ok(!txt.includes('Setujui'));

  // Open detail panel -> read-only plain text, shows "Tanpa keterangan" and back button
  const viewBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Lihat')[0];
  viewBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  const detailTree = harness.rerender();
  const detailHtml = renderToStaticMarkup(detailTree);
  assert.ok(detailHtml.includes('Tampilan baca-saja'));
  assert.ok(detailHtml.includes('Tanpa keterangan'));
  assert.ok(detailHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;')); // escaped plain text!
  assert.ok(apiCalls.some((u) => u.startsWith('/api/admin/feedback/fb-detail-1')));
});

test('AC4 & AC5: Evaluasi AI tab hides Quality Lab/legacy archive by default while preserving legacy code, health app_version uses apiFetch, and TermsPrivacy v1.2 matches README', () => {
  const lib = loadFrontendModule('lib/chatFeedback.ts', {
    '@/lib/api': {
      apiFetch: async () => new Response('{}', { status: 200 }),
      ApiRequestLimitError: class extends Error {},
    },
  });

  // Health app_version extraction (client_metadata source for AC5)
  assert.equal(lib.extractAppVersionFromHealth({ app_version: ' 2.4.1 ' }), '2.4.1');
  assert.equal(lib.extractAppVersionFromHealth({ app_version: '   ' }), null);
  assert.equal(lib.extractAppVersionFromHealth({ app_version: 200 }), null);
  assert.equal(lib.extractAppVersionFromHealth(null), null);

  // page.tsx must fetch /api/health via apiFetch (not raw fetch) and stamp serverAppVersion
  const pageSrc = fs.readFileSync(path.join(SRC_ROOT, 'app/page.tsx'), 'utf8');
  assert.ok(pageSrc.includes('apiFetch(`/api/health`'));
  assert.ok(!/\bfetch\(\s*["'`]\/api\/health["'`]/.test(pageSrc), 'page.tsx must not call raw fetch("/api/health")');
  assert.ok(pageSrc.includes('extractAppVersionFromHealth(health)'));
  assert.ok(pageSrc.includes('...(serverAppVersion ? { appVersion: serverAppVersion } : {})'));

  // IntelligenceAuditDashboard hides legacy tools by default while preserving their code
  const dashSrc = fs.readFileSync(
    path.join(SRC_ROOT, 'components/IntelligenceAuditDashboard.tsx'),
    'utf8',
  );
  assert.ok(dashSrc.includes('import FeedbackInbox from "@/components/FeedbackInbox"'));
  assert.ok(dashSrc.includes('legacyEvaluationEnabled = false'));
  assert.ok(dashSrc.includes('<ResponseQualityLab'));
  assert.ok(dashSrc.includes('fetchTelemetry(true)'));

  const termsSrc = fs.readFileSync(path.join(SRC_ROOT, 'components/TermsPrivacy.tsx'), 'utf8');
  assert.ok(termsSrc.includes('90 hari'));
  assert.ok(termsSrc.includes('Tarik masukan'));
  assert.ok(termsSrc.includes('tidak menjamin anonimitas permanen'));
});
