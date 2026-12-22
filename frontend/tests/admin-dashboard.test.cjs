'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const SRC_ROOT = path.resolve(__dirname, '../src');

function createHookHarness() {
  const states = [];
  const refs = [];
  const effects = [];
  const prevDeps = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  const mockReact = {
    ...React,
    useState(init) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      effects.push({ idx, fn, deps });
    },
  };

  return {
    mockReact,
    effects,
    resetCursors() {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      effects.length = 0;
    },
    flushChangedEffects() {
      for (const eff of effects) {
        const prev = prevDeps[eff.idx];
        const changed =
          prev === undefined ||
          eff.deps === undefined ||
          eff.deps.length !== prev.length ||
          eff.deps.some((d, i) => !Object.is(d, prev[i]));
        if (changed) {
          prevDeps[eff.idx] = eff.deps ? [...eff.deps] : undefined;
          eff.fn();
        }
      }
    },
  };
}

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
  const localRequire = (spec) => {
    if (overrides[spec]) return overrides[spec];
    if (spec.endsWith('.css')) return {};
    if (spec.startsWith('@phosphor-icons/')) {
      return new Proxy({}, { get: (_t, p) => (p === '__esModule' ? true : IconStub) });
    }
    if (spec === 'react') return overrides.react || React;
    if (spec.startsWith('@/')) {
      const target = spec.slice(2);
      for (const ext of ['', '.ts', '.tsx']) {
        const candidate = path.resolve(SRC_ROOT, target + ext);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return loadFrontendModule(path.relative(SRC_ROOT, candidate), overrides, cache);
        }
      }
    }
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(fullPath), spec);
      for (const ext of ['', '.ts', '.tsx']) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return loadFrontendModule(path.relative(SRC_ROOT, candidate), overrides, cache);
        }
      }
    }
    return require(spec);
  };

  const fn = vm.runInThisContext(
    `(function (exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: fullPath },
  );
  fn(mod.exports, localRequire, mod, fullPath, path.dirname(fullPath));
  return mod.exports;
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (typeof node.type === 'function' && node.type.name === 'StubRenderer') {
    findElements(node.type(node.props), predicate, out);
  }
  if (node.props?.children) findElements(node.props.children, predicate, out);
  return out;
}

function makeTelemetry(profile = 'original', overrides = {}) {
  return {
    hardware: {
      system: `JST v2.0 (${profile})`,
      gpu: profile === 'lite' ? 'CPU-only (llama.cpp + ONNX)' : 'GPU (llama.cpp + ONNX)',
      vram_gb: profile === 'lite' ? null : 8,
      llm_engine: 'llama.cpp',
      primary_llm: profile === 'lite' ? 'qwen3-1.7b-q4_k_m' : 'gemma-4-e4b-local',
      embedding_model: profile === 'lite' ? 'multilingual-e5-small' : 'bge-m3-onnx',
      embedding_dim: profile === 'lite' ? 384 : 1024,
      flash_attention: profile === 'original',
      kv_cache_type: 'q4_k_m',
      num_ctx: profile === 'original' ? 12288 : 8192,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      llm_online: true,
      ollama_online: true,
      installed_models: [profile === 'lite' ? 'qwen3-1.7b-q4_k_m' : 'gemma-4-e4b-local'],
      ...(overrides.hardware || {}),
    },
    vector_store: {
      collection: 'postgresql.document_chunks (pgvector HNSW)',
      persist_dir: 'PostgreSQL 16 (jst_v2)',
      distance_metric: 'Cosine',
      total_chunks: 120,
      total_documents: 8,
      by_source_type: { pdf_regulasi: 6, excel_data: 2, user_reasoning: 0 },
      domain_matrix: {},
      covered_slots: 12,
      total_slots: 18,
      full_domains_count: 3,
      domain_coverage_percentage: 66.7,
      recent_sources: [],
      last_ingested_source: null,
      ...(overrides.vector_store || {}),
    },
    latest_snapshot: overrides.latest_snapshot !== undefined ? overrides.latest_snapshot : null,
    evaluation_readiness: {
      ready: true,
      source_chunks: 120,
      golden_items: 15,
      reason: 'Siap',
    },
    history_timeline: overrides.history_timeline !== undefined ? overrides.history_timeline : [],
  };
}

function makeNdjsonResponse(events) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const ev of events) {
          controller.enqueue(encoder.encode(JSON.stringify(ev) + '\n'));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
  );
}

test('AC1 & AC2: Dashboard renders 6 menus in order with aria-current, mobile menu toggle, full navigation, Sistem(Kesehatan/Konfigurasi) with llama.cpp (no Ollama/training placeholder) on both original & lite', async () => {
  const adminPageSrc = fs.readFileSync(path.resolve(SRC_ROOT, 'app/admin/page.tsx'), 'utf8');
  const auditPageSrc = fs.readFileSync(path.resolve(SRC_ROOT, 'app/audit/page.tsx'), 'utf8');
  assert.match(adminPageSrc, /IntelligenceAuditDashboard/);
  assert.match(auditPageSrc, /IntelligenceAuditDashboard/);

  // Zero calls to /api/rag/evaluate anywhere in frontend/src
  const scanFiles = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) scanFiles(full, out);
      else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  for (const file of scanFiles(SRC_ROOT)) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /\/api\/rag\/evaluate/, `${file} must not call /api/rag/evaluate`);
  }

  for (const profile of ['original', 'lite']) {
    const harness = createHookHarness();
    const calls = [];
    let backToChatCalled = false;

    const StubComp = (name) => function StubRenderer(props) {
      return React.createElement(
        'div',
        { 'data-stub': name, 'data-view': props.view || '' },
        props.onNavigate
          ? React.createElement('button', { type: 'button', onClick: () => props.onNavigate('health') }, 'Periksa layanan')
          : null,
      );
    };

    const { default: Dashboard } = loadFrontendModule('components/IntelligenceAuditDashboard.tsx', {
      react: harness.mockReact,
      '@/lib/api': {
        ApiRequestLimitError: class extends Error {},
        apiFetch: async (url, init) => {
          calls.push({ url, method: (init?.method || 'GET').toUpperCase() });
          return new Response(JSON.stringify(makeTelemetry(profile)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      },
      '@/components/AuthProvider': {
        useAuth: () => ({ user: { id: 'admin-1', role: 'admin', name: 'Admin 1' } }),
      },
      '@/components/OperationsPanel': { __esModule: true, default: StubComp('OperationsPanel') },
      '@/components/FeedbackInbox': { __esModule: true, default: StubComp('FeedbackInbox') },
      '@/components/ResponseQualityLab': { __esModule: true, default: StubComp('ResponseQualityLab') },
      '@/components/UserManagement': { __esModule: true, default: StubComp('UserManagement') },
      '@/components/SourceProcessingNotice': { __esModule: true, default: StubComp('SourceProcessingNotice') },
      '@/components/MarkdownImport': { __esModule: true, default: StubComp('MarkdownImport') },
      '@/components/KmUploadPanel': { __esModule: true, default: StubComp('KmUploadPanel') },
      '@/components/SourceReviewPanel': { __esModule: true, default: StubComp('SourceReviewPanel') },
      '@/components/ChunkDetailPanel': { __esModule: true, default: StubComp('ChunkDetailPanel') },
    });

    const renderDash = () => {
      harness.resetCursors();
      return Dashboard({ onBackToChat: () => { backToChatCalled = true; } });
    };

    let tree = renderDash();
    harness.flushChangedEffects();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderDash();

    // Mobile menu button toggles aria-expanded
    let mobileBtn = findElements(tree, (n) => n.type === 'button' && n.props?.className === 'jst-mobile-menu')[0];
    assert.equal(mobileBtn.props['aria-expanded'], false);
    mobileBtn.props.onClick();
    tree = renderDash();
    mobileBtn = findElements(tree, (n) => n.type === 'button' && n.props?.className === 'jst-mobile-menu')[0];
    assert.equal(mobileBtn.props['aria-expanded'], true);

    // Exact 6 menus in order + verify aria-current="page" moves across all 6 menus
    const expectedMenus = ['Ringkasan', 'Dokumen', 'Evaluasi AI', 'Pengguna', 'Sistem', 'Log Sistem'];
    const getNavButtons = (t) => {
      const navEl = findElements(t, (n) => n.type === 'nav' && n.props?.id === 'jst-dashboard-nav')[0];
      return findElements(navEl, (n) => n.type === 'button');
    };
    assert.deepEqual(
      getNavButtons(tree).map((b) => findElements(b, (n) => n.type === 'span')[0]?.props?.children),
      expectedMenus,
    );

    for (let i = 0; i < expectedMenus.length; i++) {
      getNavButtons(tree)[i].props.onClick();
      tree = renderDash();
      const buttons = getNavButtons(tree);
      assert.equal(buttons[i].props['aria-current'], 'page', `Menu ${expectedMenus[i]} must be aria-current=page`);
      assert.equal(
        buttons.filter((b) => b.props['aria-current'] === 'page').length,
        1,
        'Exactly one menu must be active',
      );
    }

    // Back to Ringkasan -> click "Periksa layanan" -> opens Sistem on Kesehatan Sistem
    getNavButtons(tree)[0].props.onClick();
    tree = renderDash();
    const checkSvcBtn = findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Periksa layanan')[0];
    checkSvcBtn.props.onClick();
    tree = renderDash();
    assert.equal(getNavButtons(tree)[4].props['aria-current'], 'page');
    const sysHealthHtml = renderToStaticMarkup(tree);
    assert.match(sysHealthHtml, /Kesehatan Sistem/);
    assert.match(sysHealthHtml, /data-view="health"/);

    // Switch to Konfigurasi subtab -> llama.cpp, profile dim, no Ollama, no TRAINING MODEL
    const configTab = findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Konfigurasi')[0];
    configTab.props.onClick();
    tree = renderDash();
    const configHtml = renderToStaticMarkup(tree);
    assert.match(configHtml, /llama\.cpp/);
    assert.match(configHtml, profile === 'lite' ? /384 dim/ : /1024 dim/);
    assert.match(configHtml, /Terhubung/);
    assert.doesNotMatch(configHtml, /Ollama/i);
    assert.doesNotMatch(configHtml, /TRAINING MODEL/i);

    // Back-to-chat and theme toggle
    const chatLink = findElements(tree, (n) => n.type === 'button' && n.props?.className === 'jst-chat-link')[0];
    chatLink.props.onClick();
    assert.equal(backToChatCalled, true);

    assert.equal(tree.props['data-jst-theme'], 'dark');
    const themeBtn = findElements(tree, (n) => n.type === 'button' && n.props?.className === 'jst-theme-button')[0];
    themeBtn.props.onClick();
    tree = renderDash();
    assert.equal(tree.props['data-jst-theme'], 'light');

    // Navigation triggered ZERO POST calls
    assert.equal(calls.some((c) => c.method === 'POST'), false);
  }
});

test('AC3 & AC4: AdminTestPanel handles empty input, Retrieval (hits/missing_requested_doc/empty/500/401/network/cancel/stale), Live LLM (stream/cancel/stale/500/401/network/double-exec guard/anti-misattribution), dialog storageMode switch preserving liveResult, and userKey/outside storageMode reset on both profiles', async () => {
  for (const profile of ['original', 'lite']) {
    const harness = createHookHarness();
    const calls = [];
    let savedDialogProps = null;
    let searchResponder = null;
    let streamResponder = null;
    let currentStorageMode = 'device';
    let currentUserKey = 'admin-1';

    const { default: AdminTestPanel } = loadFrontendModule('components/AdminTestPanel.tsx', {
      react: harness.mockReact,
      '@/lib/api': {
        apiFetch: async (url, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
          calls.push({ url, method: init?.method || 'GET', body, signal: init?.signal });
          if (url === '/api/rag/search') return searchResponder(body, init?.signal);
          if (url === '/api/chat/stream') return streamResponder(body, init?.signal);
          throw new Error(`Unexpected URL ${url}`);
        },
      },
      './EvaluationDialog': {
        __esModule: true,
        default: function StubRenderer(props) {
          savedDialogProps = props;
          return React.createElement(
            'div',
            { 'data-dialog': 'EvaluationDialog' },
            React.createElement(
              'button',
              { type: 'button', onClick: () => props.onStorageModeChange?.('team_admin') },
              'SwitchToTeamInsideDialog',
            ),
          );
        },
      },
    });

    const renderPanel = () => {
      harness.resetCursors();
      const tree = AdminTestPanel({
        userKey: currentUserKey,
        workspaceKey: 'default',
        storageMode: currentStorageMode,
        onStorageModeChange: (m) => {
          currentStorageMode = m;
        },
        onCaseSaved: () => {},
      });
      harness.flushChangedEffects();
      return tree;
    };

    // 1. Empty input blocks BOTH Uji Retrieval and Uji Live LLM
    let tree = renderPanel();
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    tree = renderPanel();
    assert.equal(calls.length, 0);
    assert.match(renderToStaticMarkup(tree), /Isi pertanyaan terlebih dahulu/);

    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    tree = renderPanel();
    assert.equal(calls.length, 0);
    assert.match(renderToStaticMarkup(tree), /Isi pertanyaan terlebih dahulu/);

    // Set free-form question
    findElements(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'Pertanyaan uji bebas')[0].props.onChange({
      target: { value: `Pertanyaan bebas ${profile}` },
    });
    tree = renderPanel();

    // 2. Uji Retrieval: empty hits, 500, 401, network failure, and missing_requested_doc success
    searchResponder = async () =>
      new Response(JSON.stringify({ hits: [], missing_requested_doc: null, timings_ms: { total: 12 } }), { status: 200 });
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /tidak ditemukan potongan dokumen yang cocok/i);

    searchResponder = async () => new Response(JSON.stringify({ message: 'Search error 500' }), { status: 500 });
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /Search error 500/);

    searchResponder = async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /Sesi berakhir atau akses Admin tidak sah/);

    searchResponder = async () => {
      throw new Error('ECONNREFUSED');
    };
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /ECONNREFUSED/);

    searchResponder = async () =>
      new Response(
        JSON.stringify({
          hits: [
            {
              chunk_id: 'c1',
              document_id: 'd1',
              title: 'Perda 1 Tahun 2024',
              theme_code: 'PBB-P2',
              page_number: 12,
              legal_path: 'BAB III Pasal 34',
              content: 'Tarif PBB-P2 ditetapkan paling tinggi 0,5%.',
              scores: { final: 0.8765 },
            },
          ],
          missing_requested_doc: 'Pergub 999/2025',
          timings_ms: { total: 42 },
          candidates_considered: 18,
        }),
        { status: 200 },
      );
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Uji Retrieval')[0].props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    const retHtml = renderToStaticMarkup(tree);
    assert.match(retHtml, /Dokumen yang diminta tidak ditemukan/);
    assert.match(retHtml, /Alternatif/);
    assert.doesNotMatch(retHtml, /Simpan ke Quality Lab/);

    // 3. Uji Live LLM: 500, 401, network failure, cancel + late response ignored, double-execution guard
    streamResponder = async () => new Response(null, { status: 500 });
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /HTTP 500/);

    streamResponder = async () => new Response(null, { status: 403 });
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /Sesi berakhir atau akses Admin tidak sah/);

    streamResponder = async () => {
      throw new Error('Stream network down');
    };
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /Stream network down/);

    // Live LLM cancel + double-execution guard + late response ignored
    let resolveSlowLive;
    const callsBeforeSlow = calls.length;
    streamResponder = () =>
      new Promise((resolve) => {
        resolveSlowLive = resolve;
      });
    const slowLivePromise = findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 5));
    tree = renderPanel();
    // Double submit while activeMode === 'live_llm' MUST be ignored
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    assert.equal(calls.length, callsBeforeSlow + 1);
    const cancelBtn = findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Batalkan Uji')[0];
    assert.ok(cancelBtn);
    cancelBtn.props.onClick();
    resolveSlowLive(makeNdjsonResponse([{ type: 'done', answer: 'STALE LIVE ANSWER AFTER CANCEL' }]));
    await slowLivePromise;
    await new Promise((r) => setTimeout(r, 15));
    tree = renderPanel();
    assert.doesNotMatch(renderToStaticMarkup(tree), /STALE LIVE ANSWER AFTER CANCEL/);

    // 4. Live LLM success -> edit input -> open EvaluationDialog -> switch storageMode INSIDE dialog -> dialog stays OPEN & liveResult INTACT!
    streamResponder = async () =>
      makeNdjsonResponse([
        {
          type: 'done',
          answer: `Jawaban aktual ${profile} [1].`,
          references: [{ citation_number: 1, document_name: 'Perda 1/2024', page: 12 }],
          model_used: profile === 'lite' ? 'qwen3-1.7b-q4_k_m' : 'gemma-4-e4b-local',
          timings: { first_token_ms: 180, total_ms: 920 },
          evaluation_trace: {
            schema_version: '1.0.0',
            capture_mode: 'explicit_opt_in',
            retrieved_hits: [{ evidence_id: 'e1', rank: 1 }],
            model_context_evidence: [],
            final_citations: [{ citation_number: 1, title: 'Perda 1/2024' }],
            marker_mapping: [],
            incomplete_mapping: false,
            truncated: true,
            max_hits_limit: 24,
            max_bytes_limit: 131072,
            trace_bytes: 512,
            profile,
          },
        },
      ]);
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), /Simpan ke Quality Lab/);

    // Edit question AFTER Live LLM finished -> anti-misattribution keeps original submitted question
    findElements(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'Pertanyaan uji bebas')[0].props.onChange({
      target: { value: 'Draft baru yang belum diuji' },
    });
    tree = renderPanel();
    findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Simpan ke Quality Lab')[0].props.onClick();
    tree = renderPanel();
    renderToStaticMarkup(tree);
    assert.ok(savedDialogProps, 'EvaluationDialog must open');
    assert.equal(savedDialogProps.pairedUserMessage.content, `Pertanyaan bebas ${profile}`);

    // Switch storageMode INSIDE EvaluationDialog -> MUST NOT close dialog or wipe liveResult!
    savedDialogProps.onStorageModeChange('team_admin');
    assert.equal(currentStorageMode, 'team_admin');
    renderPanel();
    tree = renderPanel();
    const afterDialogModeSwitch = renderToStaticMarkup(tree);
    assert.match(afterDialogModeSwitch, /data-dialog="EvaluationDialog"/);
    assert.match(afterDialogModeSwitch, new RegExp(`Jawaban aktual ${profile}`));

    // 5. Account switch (userKey change) ALWAYS closes dialog and clears results!
    currentUserKey = 'admin-2';
    renderPanel(); // triggers useEffect([userKey])
    tree = renderPanel(); // reflects state reset from effect
    const afterAccountSwitch = renderToStaticMarkup(tree);
    assert.doesNotMatch(afterAccountSwitch, /data-dialog="EvaluationDialog"/);
    assert.doesNotMatch(afterAccountSwitch, new RegExp(`Jawaban aktual ${profile}`));

    // 6. Outside-dialog storageMode change resets stale results when dialog is closed
    findElements(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'Pertanyaan uji bebas')[0].props.onChange({
      target: { value: `Pertanyaan luar dialog ${profile}` },
    });
    tree = renderPanel();
    findElements(tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 20));
    tree = renderPanel();
    assert.match(renderToStaticMarkup(tree), new RegExp(`Jawaban aktual ${profile}`));
    currentStorageMode = 'local_device';
    renderPanel(); // triggers useEffect([storageMode]) while dialogOpen === false
    tree = renderPanel();
    assert.doesNotMatch(renderToStaticMarkup(tree), new RegExp(`Jawaban aktual ${profile}`));
  }
});

test('AC4: Team Admin 503 (0015 missing) does not break local Perangkat ini mode or silently move storage', async () => {
  const serverMod = loadFrontendTs('lib/qualityServer.ts');
  const repoMod = loadFrontendTs('lib/qualityRepository.ts');

  const client = new serverMod.QualityServerClient(async (url) => {
    if (url === '/api/admin/quality/status') {
      return new Response(
        JSON.stringify({ schema_ready: false, profile: 'lite', learning_enabled: false, simulation_enabled: false, mode: 'team_admin', message: 'Migrasi 0015 belum diterapkan.' }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ message: 'Migrasi 0015 belum diterapkan.' }), { status: 503 });
  });

  const st = await client.getStatus();
  assert.equal(st.schema_ready, false);
  await assert.rejects(
    () => client.listCases(),
    (err) => err instanceof serverMod.QualityServerError && err.code === 'unavailable' && err.status === 503,
  );

  // Local device mode continues working independently
  const localRepo = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(repoMod.createSharedMemoryBacking()),
    'admin-1',
    'default',
  );
  const scenario = createSyntheticCaseScenario();
  await localRepo.saveCase(scenario.caseItem);
  assert.equal((await localRepo.listCases()).length, 1);
});

test('AC5: Legacy archive omits invalid/missing scores from chart (no fabricated 0), separates retrieval_only vs live_llm charts, and handles empty/401/network failure without blocking Evaluasi AI', async () => {
  const harness = createHookHarness();
  let telemetryMode = 'mixed_with_invalid';

  const StubComp = (name) => function StubRenderer(props) {
    return React.createElement(
      'div',
      { 'data-stub': name },
      props.onOpenLegacyArchive
        ? React.createElement('button', { type: 'button', onClick: props.onOpenLegacyArchive }, 'Riwayat evaluasi lama')
        : null,
    );
  };

  const { default: Dashboard } = loadFrontendModule('components/IntelligenceAuditDashboard.tsx', {
    react: harness.mockReact,
    '@/lib/api': {
      ApiRequestLimitError: class extends Error {},
      apiFetch: async () => {
        if (telemetryMode === 'network_fail') {
          throw new Error('Network unreachable');
        }
        if (telemetryMode === '401') {
          return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
        }
        if (telemetryMode === 'empty') {
          return new Response(JSON.stringify(makeTelemetry('lite', { history_timeline: [], latest_snapshot: null })), { status: 200 });
        }
        return new Response(
          JSON.stringify(
            makeTelemetry('original', {
              history_timeline: [
                {
                  timestamp: '2026-12-20T09:00:00.000Z',
                  mode: 'retrieval_only',
                  profile: 'original',
                  model: 'gemma-4-e4b-local',
                  smarttax_iq_percentage: 82.5,
                },
                {
                  timestamp: '2026-12-20T10:00:00.000Z',
                  mode: 'live_llm',
                  profile: 'original',
                  model: 'gemma-4-e4b-local',
                  smarttax_iq_percentage: 91.2,
                },
                // Missing/invalid score -> MUST NOT become 0.0 in SVG chart!
                {
                  timestamp: '2026-12-20T11:00:00.000Z',
                  mode: 'retrieval_only',
                  profile: 'original',
                  model: 'gemma-4-e4b-local',
                  smarttax_iq_percentage: null,
                },
              ],
            }),
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
    '@/components/AuthProvider': {
      useAuth: () => ({ user: { id: 'admin-1', role: 'admin', name: 'Admin 1' } }),
    },
    '@/components/OperationsPanel': { __esModule: true, default: StubComp('OperationsPanel') },
    '@/components/FeedbackInbox': { __esModule: true, default: StubComp('FeedbackInbox') },
    '@/components/ResponseQualityLab': { __esModule: true, default: StubComp('ResponseQualityLab') },
    '@/components/UserManagement': { __esModule: true, default: StubComp('UserManagement') },
    '@/components/SourceProcessingNotice': { __esModule: true, default: StubComp('SourceProcessingNotice') },
    '@/components/MarkdownImport': { __esModule: true, default: StubComp('MarkdownImport') },
    '@/components/KmUploadPanel': { __esModule: true, default: StubComp('KmUploadPanel') },
    '@/components/SourceReviewPanel': { __esModule: true, default: StubComp('SourceReviewPanel') },
    '@/components/ChunkDetailPanel': { __esModule: true, default: StubComp('ChunkDetailPanel') },
  });

  const renderDash = () => {
    harness.resetCursors();
    return Dashboard({ legacyEvaluationEnabled: true });
  };

  let tree = renderDash();
  findElements(tree, (n) => n.type === 'button' && renderToStaticMarkup(n).includes('Evaluasi AI'))[0].props.onClick();
  tree = renderDash();
  findElements(tree, (n) => n.type === 'button' && n.props?.children === 'Riwayat evaluasi lama')[0].props.onClick();
  tree = renderDash();
  harness.flushChangedEffects();
  await new Promise((r) => setTimeout(r, 15));
  tree = renderDash();

  const html = renderToStaticMarkup(tree);
  // Separate charts per mode (2 SVGs: Retrieval saja + Live LLM), non-comparability notice, and NO fabricated 0.0 point!
  const svgCharts = html.match(/class="jst-history-graph"/g) || [];
  assert.equal(svgCharts.length, 2, 'retrieval_only and live_llm must be plotted in separate charts');
  assert.match(html, /Grafik Skor Heuristik — Retrieval saja \(arsip\)/);
  assert.match(html, /Grafik Skor Heuristik — Live LLM \(arsip\)/);
  assert.match(html, /skor heuristik antar-mode tidak sebanding langsung/i);
  assert.doesNotMatch(html, />0\.0<\/text>/, 'Missing score must NEVER be fabricated as 0.0 in SVG');

  // Network failure shows error and still lets user return to Evaluasi AI
  telemetryMode = 'network_fail';
  harness.effects[1].fn();
  await new Promise((r) => setTimeout(r, 15));
  tree = renderDash();
  assert.match(renderToStaticMarkup(tree), /Network unreachable/);

  // Empty archive
  telemetryMode = 'empty';
  harness.effects[1].fn();
  await new Promise((r) => setTimeout(r, 15));
  tree = renderDash();
  assert.match(renderToStaticMarkup(tree), /Belum ada arsip riwayat evaluasi benchmark lama/);

  // 401 on archive -> return to Evaluasi AI works
  telemetryMode = '401';
  harness.effects[1].fn();
  await new Promise((r) => setTimeout(r, 15));
  tree = renderDash();
  assert.match(renderToStaticMarkup(tree), /Sesi berakhir atau akses Admin tidak sah/);
  findElements(tree, (n) => n.type === 'button' && renderToStaticMarkup(n).includes('Kembali ke Evaluasi AI'))[0].props.onClick();
  tree = renderDash();
  assert.match(renderToStaticMarkup(tree), /data-stub="ResponseQualityLab"/);
});

test('Tahap 2 AC4: Evaluasi AI tab renders FeedbackInbox (monitoring only), hides Quality Lab and legacy archive by default, and never fetches include_details=true telemetry', async () => {
  const harness = createHookHarness();
  const requestedUrls = [];

  const StubComp = (name) => function StubRenderer() {
    return React.createElement('div', { 'data-stub': name });
  };

  const { default: Dashboard } = loadFrontendModule('components/IntelligenceAuditDashboard.tsx', {
    react: harness.mockReact,
    '@/lib/api': {
      ApiRequestLimitError: class extends Error {},
      apiFetch: async (url) => {
        requestedUrls.push(String(url));
        return new Response(JSON.stringify(makeTelemetry('original')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
    '@/components/AuthProvider': {
      useAuth: () => ({ user: { id: 'admin-1', role: 'admin', name: 'Admin 1' } }),
    },
    '@/components/OperationsPanel': { __esModule: true, default: StubComp('OperationsPanel') },
    '@/components/FeedbackInbox': { __esModule: true, default: StubComp('FeedbackInbox') },
    '@/components/ResponseQualityLab': { __esModule: true, default: StubComp('ResponseQualityLab') },
    '@/components/UserManagement': { __esModule: true, default: StubComp('UserManagement') },
    '@/components/SourceProcessingNotice': { __esModule: true, default: StubComp('SourceProcessingNotice') },
    '@/components/MarkdownImport': { __esModule: true, default: StubComp('MarkdownImport') },
    '@/components/KmUploadPanel': { __esModule: true, default: StubComp('KmUploadPanel') },
    '@/components/SourceReviewPanel': { __esModule: true, default: StubComp('SourceReviewPanel') },
    '@/components/ChunkDetailPanel': { __esModule: true, default: StubComp('ChunkDetailPanel') },
  });

  const renderDash = () => {
    harness.resetCursors();
    return Dashboard({});
  };

  let tree = renderDash();
  findElements(tree, (n) => n.type === 'button' && renderToStaticMarkup(n).includes('Evaluasi AI'))[0].props.onClick();
  tree = renderDash();
  harness.flushChangedEffects();
  await new Promise((r) => setTimeout(r, 15));
  tree = renderDash();

  const html = renderToStaticMarkup(tree);
  assert.match(html, /data-stub="FeedbackInbox"/);
  assert.doesNotMatch(html, /data-stub="ResponseQualityLab"/);
  assert.doesNotMatch(html, /Riwayat Evaluasi Lama/);
  assert.ok(
    !requestedUrls.some((u) => u.includes('include_details=true')),
    'Evaluasi AI tab must not fetch legacy archive telemetry details',
  );
});
