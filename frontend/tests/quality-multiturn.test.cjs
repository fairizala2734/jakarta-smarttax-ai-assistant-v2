const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const SRC_ROOT = path.join(__dirname, '..', 'src');

function loadTsModule(relPath, customMocks = {}) {
  const cache = new Map();
  function resolveAndLoad(rel) {
    const fullPath = path.join(SRC_ROOT, rel);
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
    const localRequire = (spec) => {
      if (spec in customMocks) return customMocks[spec];
      if (spec === 'react') return React;
      if (spec.startsWith('@/')) {
        const sub = spec.slice(2);
        for (const ext of ['.tsx', '.ts']) {
          const p = path.join(SRC_ROOT, sub + ext);
          if (fs.existsSync(p)) return resolveAndLoad(sub + ext);
        }
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const baseDir = path.dirname(fullPath);
        for (const ext of ['.tsx', '.ts']) {
          const p = path.resolve(baseDir, spec + ext);
          if (fs.existsSync(p)) return resolveAndLoad(path.relative(SRC_ROOT, p));
        }
      }
      return require(spec);
    };
    vm.runInNewContext(transpiled.outputText, {
      module: mod,
      exports: mod.exports,
      require: localRequire,
      __filename: fullPath,
      __dirname: path.dirname(fullPath),
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      TextEncoder,
      TextDecoder,
      DOMException,
      Date,
      Map,
      Set,
      Promise,
      Response,
      Headers,
      Request,
      URLSearchParams,
      process,
      window: { addEventListener() {}, removeEventListener() {} },
      crypto: globalThis.crypto,
    });
    return mod.exports;
  }
  return resolveAndLoad(relPath);
}

function createHookHarness(componentRelPath, extraMocks = {}) {
  let states = [];
  let refs = [];
  let effects = [];
  let sIdx = 0;
  let rIdx = 0;
  let eIdx = 0;

  const mockReact = {
    ...React,
    useState(init) {
      const i = sIdx++;
      if (states.length <= i) {
        states.push(typeof init === 'function' ? init() : init);
      }
      const setter = (val) => {
        states[i] = typeof val === 'function' ? val(states[i]) : val;
      };
      return [states[i], setter];
    },
    useRef(init) {
      const i = rIdx++;
      if (refs.length <= i) refs.push({ current: init });
      return refs[i];
    },
    useEffect(fn, deps) {
      const i = eIdx++;
      const prev = effects[i];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = fn();
        effects[i] = { deps, cleanup };
      }
    },
    useMemo(fn) {
      return fn();
    },
    useCallback(fn) {
      return fn;
    },
  };

  const Component = loadTsModule(componentRelPath, {
    react: mockReact,
    ...extraMocks,
  }).default;

  const render = (props = {}) => {
    sIdx = 0;
    rIdx = 0;
    eIdx = 0;
    return Component(props);
  };

  const unmount = () => {
    for (const eff of effects) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    }
    effects = [];
  };

  const findElements = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) findElements(n, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props && node.props.children) {
      findElements(node.props.children, pred, out);
    }
    return out;
  };

  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object' && node.props && node.props.children) {
      return textOf(node.props.children);
    }
    return '';
  };

  return { render, unmount, findElements, textOf, getStates: () => states };
}

function makeNdjsonResponse(events) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(enc.encode(`${JSON.stringify(ev)}\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
}

const historyMod = loadTsModule('lib/chatRequestHistory.ts');
const contextMod = loadTsModule('lib/qualityContext.ts');
const repoMod = loadTsModule('lib/qualityRepository.ts');
const serverMod = loadTsModule('lib/qualityServer.ts');
const replayMod = loadTsModule('lib/qualityReplay.ts');
const cmpMod = loadTsModule('lib/qualityComparison.ts');
const exchangeMod = loadTsModule('lib/qualityExchange.ts');

test('AC1 (both profiles): AdminTestPanel single-turn default, independent Retrieval, 3-turn continuation (0/2/4 history), Uji baru reset, theme/account isolation, and failed/empty/cancel/double-click guards', async () => {
  for (const profile of ['original', 'lite']) {
    const requests = [];
    let nextStreamBuilder = null;

    const mockApiFetch = async (url, init = {}) => {
      const parsedBody = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, body: parsedBody, signal: init.signal });
      if (url === '/api/rag/search') {
        return new Response(
          JSON.stringify({
            hits: [
              {
                chunk_id: `chk_ret_${profile}`,
                document_id: `doc_ret_${profile}`,
                title: 'Perda Sintetis Retrieval',
                content: 'Cuplikan retrieval independen.',
                page_number: 5,
                legal_path: 'Pasal 5',
                scores: { final: 0.9 },
              },
            ],
            timings_ms: { total: 25 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (nextStreamBuilder) {
        const fn = nextStreamBuilder;
        nextStreamBuilder = null;
        return fn(parsedBody, init.signal);
      }
      const turnNo = requests.filter((r) => r.url === '/api/chat/stream').length;
      return makeNdjsonResponse([
        { type: 'token', content: `Jawaban ${profile} #${turnNo}` },
        {
          type: 'done',
          answer: `Jawaban ${profile} #${turnNo} sesuai Perda Sintetis [1].`,
          model_used: profile === 'original' ? 'gemma-4-e4b-local' : 'gemma-4-lite-cpu',
          references: [
            {
              citation_number: 1,
              document_id: `doc_${profile}_${turnNo}`,
              chunk_id: `chk_${profile}_${turnNo}`,
              document_name: `Perda Sintetis ${turnNo}/2099`,
              page: 10 + turnNo,
              legal_path: `Pasal ${turnNo}`,
              excerpt: `Bukti sintetis giliran ${turnNo}.`,
            },
          ],
          timings: { first_token_ms: 120, total_ms: 480 },
          evaluation_trace: {
            schema_version: '1.0.0',
            capture_mode: 'explicit_opt_in',
            retrieved_hits: [],
            model_context_evidence: [],
            final_citations: [],
            marker_mapping: [],
            incomplete_mapping: false,
            truncated: false,
            max_hits_limit: 24,
            max_bytes_limit: 131072,
            trace_bytes: 120,
            profile,
          },
        },
      ]);
    };

    const MockEvaluationDialog = () => null;
    const harness = createHookHarness('components/AdminTestPanel.tsx', {
      '@/lib/api': { apiFetch: mockApiFetch },
      './EvaluationDialog': {
        __esModule: true,
        default: MockEvaluationDialog,
      },
    });

    const baseProps = {
      userKey: `admin_${profile}_1`,
      workspaceKey: 'ws_1',
      storageMode: 'device',
      onCaseSaved: () => {},
    };

    let tree = harness.render(baseProps);
    const getInput = () => harness.findElements(tree, (n) => n.type === 'input')[0];
    const getSelect = () => harness.findElements(tree, (n) => n.type === 'select')[0];
    const getForm = () => harness.findElements(tree, (n) => n.type === 'form')[0];
    const findBtn = (label) =>
      harness.findElements(tree, (n) => n.type === 'button' && harness.textOf(n).includes(label))[0];

    const flush = async () => {
      await new Promise((r) => setTimeout(r, 20));
    };

    // 1. Run Uji Retrieval first — must NEVER feed Live LLM session
    getInput().props.onChange({ target: { value: 'Cek retrieval PBB' } });
    tree = harness.render(baseProps);
    findBtn('Uji Retrieval').props.onClick();
    await flush();
    tree = harness.render(baseProps);
    assert.equal(findBtn('Lanjutkan percakapan'), undefined, 'Retrieval must not start Live session');

    // 2. Turn 1 (default single-turn): history = 0
    getInput().props.onChange({ target: { value: 'Pertanyaan 1 PBB' } });
    tree = harness.render(baseProps);
    await getForm().props.onSubmit({ preventDefault() {} });
    await flush();
    tree = harness.render(baseProps);
    const liveReqs1 = requests.filter((r) => r.url === '/api/chat/stream');
    assert.equal(liveReqs1.length, 1);
    assert.equal(liveReqs1[0].body.history.length, 0);
    const sessionRoom1 = liveReqs1[0].body.room_id;
    assert.match(sessionRoom1, /^eval_test_/);

    // 3. Turn 2 via explicit "Lanjutkan percakapan": history = 2, same room_id
    getInput().props.onChange({ target: { value: 'Pertanyaan lanjutan 2' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    await flush();
    tree = harness.render(baseProps);
    const liveReqs2 = requests.filter((r) => r.url === '/api/chat/stream');
    assert.equal(liveReqs2.length, 2);
    assert.equal(liveReqs2[1].body.room_id, sessionRoom1);
    assert.equal(liveReqs2[1].body.history.length, 2);
    assert.equal(liveReqs2[1].body.history[0].role, 'user');
    assert.equal(liveReqs2[1].body.history[1].role, 'assistant');
    assert.equal(liveReqs2[1].body.history[1].references.length, 1);

    // 4. Failed HTTP 500 and premature EOF and empty answer must NOT pollute sessionTurns
    nextStreamBuilder = async () => new Response('err', { status: 500 });
    getInput().props.onChange({ target: { value: 'Pertanyaan gagal 500' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    await flush();
    tree = harness.render(baseProps);

    nextStreamBuilder = async () => makeNdjsonResponse([{ type: 'token', content: 'Parsial tanpa done' }]);
    getInput().props.onChange({ target: { value: 'Pertanyaan EOF parsial' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    await flush();
    tree = harness.render(baseProps);

    nextStreamBuilder = async () => makeNdjsonResponse([{ type: 'done', answer: '' }]);
    getInput().props.onChange({ target: { value: 'Pertanyaan jawaban kosong' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    await flush();
    tree = harness.render(baseProps);

    // 5. Turn 3 via "Lanjutkan percakapan": history MUST still be 4 (only the 2 successful turns!)
    getInput().props.onChange({ target: { value: 'Pertanyaan lanjutan 3' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    await flush();
    tree = harness.render(baseProps);
    const lastLiveReq = requests.filter((r) => r.url === '/api/chat/stream').at(-1);
    assert.equal(lastLiveReq.body.room_id, sessionRoom1);
    assert.equal(lastLiveReq.body.history.length, 4);
    assert.deepEqual(
      Array.from(lastLiveReq.body.history.map((h) => h.role)),
      ['user', 'assistant', 'user', 'assistant'],
    );

    // 6. Same-tick double-click guard: two synchronous clicks before re-render must send ONLY 1 request
    let resolveDoubleClick;
    nextStreamBuilder = () =>
      new Promise((resolve) => {
        resolveDoubleClick = resolve;
      });
    const reqCountBeforeDouble = requests.filter((r) => r.url === '/api/chat/stream').length;
    getInput().props.onChange({ target: { value: 'Pertanyaan klik ganda' } });
    tree = harness.render(baseProps);
    const continueBtn = findBtn('Lanjutkan percakapan');
    continueBtn.props.onClick();
    continueBtn.props.onClick(); // second synchronous click in same tick before re-render!
    assert.equal(
      requests.filter((r) => r.url === '/api/chat/stream').length,
      reqCountBeforeDouble + 1,
      'Same-tick double click must only fire 1 request',
    );
    // Cancel mid-flight while that request is still pending, then resolve stale response later
    tree = harness.render(baseProps);
    const inFlightCancelSignal = requests.filter((r) => r.url === '/api/chat/stream').at(-1).signal;
    findBtn('Batalkan Uji').props.onClick();
    assert.equal(inFlightCancelSignal.aborted, true, 'Cancel mid-flight must abort signal');
    resolveDoubleClick(
      makeNdjsonResponse([
        { type: 'done', answer: 'Respons terlambat setelah batal — tidak boleh masuk sesi!' },
      ]),
    );
    await flush();
    tree = harness.render(baseProps);

    // 7. Stream idle timeout must NOT append a false turn to session context
    nextStreamBuilder = async () =>
      new Response(
        new ReadableStream({
          start() {
            // intentionally stalled stream to trigger real idleTimeoutMs
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
      );
    getInput().props.onChange({ target: { value: 'Pertanyaan timeout stream' } });
    tree = harness.render({ ...baseProps, idleTimeoutMs: 25 });
    findBtn('Lanjutkan percakapan').props.onClick();
    await new Promise((r) => setTimeout(r, 60));
    tree = harness.render({ ...baseProps, idleTimeoutMs: 25 });
    // Session must STILL have exactly 3 turns (6 messages) — neither cancel nor timeout added a turn
    assert.match(renderToStaticMarkup(tree), /3<\/strong> giliran sukses/);

    // 8. Open EvaluationDialog on Turn 3 -> priorMessages has 4 items, does not include Turn 3 question
    findBtn('Simpan ke Quality Lab').props.onClick();
    tree = harness.render(baseProps);
    const dlgEl = harness.findElements(tree, (n) => n.type === MockEvaluationDialog)[0];
    assert.ok(dlgEl, 'EvaluationDialog element should be rendered');
    const dlg = dlgEl.props;
    assert.equal(dlg.priorMessages.length, 4);
    assert.equal(dlg.pairedUserMessage.content, 'Pertanyaan lanjutan 3');

    // 9. Late response arriving AFTER "Uji baru" must be aborted and ignored
    let resolveStaleNew;
    nextStreamBuilder = () =>
      new Promise((resolve) => {
        resolveStaleNew = resolve;
      });
    getInput().props.onChange({ target: { value: 'Pertanyaan sebelum uji baru' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    const staleNewSignal = requests.filter((r) => r.url === '/api/chat/stream').at(-1).signal;
    findBtn('Uji baru').props.onClick();
    assert.equal(staleNewSignal.aborted, true, 'Uji baru must abort in-flight request');
    resolveStaleNew(
      makeNdjsonResponse([{ type: 'done', answer: 'Respons basi setelah Uji baru!' }]),
    );
    await flush();
    tree = harness.render(baseProps);
    assert.equal(findBtn('Lanjutkan percakapan'), undefined, 'Stale response after Uji baru must not create a turn');

    // Start fresh session after Uji baru -> history = 0 and a NEW eval_test_* room_id
    getInput().props.onChange({ target: { value: 'Pertanyaan sesi baru' } });
    tree = harness.render(baseProps);
    await getForm().props.onSubmit({ preventDefault() {} });
    await flush();
    tree = harness.render(baseProps);
    const afterNewReq = requests.filter((r) => r.url === '/api/chat/stream').at(-1);
    assert.equal(afterNewReq.body.history.length, 0);
    assert.notEqual(afterNewReq.body.room_id, sessionRoom1);

    // 10. Late response arriving AFTER theme switch must be aborted and ignored
    let resolveStaleTheme;
    nextStreamBuilder = () =>
      new Promise((resolve) => {
        resolveStaleTheme = resolve;
      });
    getInput().props.onChange({ target: { value: 'Pertanyaan sebelum ganti tema' } });
    tree = harness.render(baseProps);
    findBtn('Lanjutkan percakapan').props.onClick();
    const staleThemeSignal = requests.filter((r) => r.url === '/api/chat/stream').at(-1).signal;
    getSelect().props.onChange({ target: { value: 'BPHTB' } });
    assert.equal(staleThemeSignal.aborted, true, 'Theme switch must abort in-flight request');
    resolveStaleTheme(
      makeNdjsonResponse([{ type: 'done', answer: 'Respons basi lintas tema!' }]),
    );
    await flush();
    tree = harness.render(baseProps);
    assert.equal(findBtn('Lanjutkan percakapan'), undefined, 'Stale response after theme switch must not create a turn');

    // 11. Late response arriving AFTER account switch must be aborted, ignored, and clear input
    let resolveStaleAcct;
    nextStreamBuilder = () =>
      new Promise((resolve) => {
        resolveStaleAcct = resolve;
      });
    getInput().props.onChange({ target: { value: 'Pertanyaan akun 1' } });
    tree = harness.render(baseProps);
    getForm().props.onSubmit({ preventDefault() {} });
    const staleAcctSignal = requests.filter((r) => r.url === '/api/chat/stream').at(-1).signal;
    harness.render({ ...baseProps, userKey: `admin_${profile}_2` });
    tree = harness.render({ ...baseProps, userKey: `admin_${profile}_2` });
    assert.equal(staleAcctSignal.aborted, true, 'Account switch must abort in-flight request');
    assert.equal(getInput().props.value, '');
    resolveStaleAcct(
      makeNdjsonResponse([{ type: 'done', answer: 'Respons basi akun 1!' }]),
    );
    await flush();
    tree = harness.render({ ...baseProps, userKey: `admin_${profile}_2` });
    assert.equal(findBtn('Lanjutkan percakapan'), undefined, 'Stale response from account 1 must never appear in account 2');

    harness.unmount();
  }
});

test('AC2: 6+ valid messages with 2 different sources and interspersed failed/streaming/empty messages produce identical effective history & 4-msg reference window across main chat, Live LLM, and Replay', async () => {
  const refA = {
    citation_number: 1,
    document_id: 'doc_perda_a',
    chunk_id: 'chk_a1',
    document_name: 'Perda Sintetis A',
    title: 'Perda Sintetis A',
    page: 4,
    legal_path: 'Pasal 4',
    excerpt: 'Tarif PBB sintetis maksimal 0,5%.',
  };
  const refB = {
    citation_number: 1,
    document_id: 'doc_pergub_b',
    chunk_id: 'chk_b2',
    document_name: 'Pergub Sintetis B',
    title: 'Pergub Sintetis B',
    page: 9,
    legal_path: 'Pasal 9',
    excerpt: 'Pengurangan diberikan hingga 50%.',
  };

  // 6 valid messages + 3 invalid interspersed (streaming, failed, empty)
  const rawConversation = [
    { id: 'orig_u1', role: 'user', content: 'Q1: Apa tarif dasar PBB?' },
    { id: 'orig_a1', role: 'assistant', content: 'A1: Tarif dasar 0,5%.', references: [refA] }, // valid idx 1 (OUTSIDE last 4 valid: valid length=6 -> window starts at idx 2)
    { id: 'bad_stream', role: 'assistant', content: 'Sedang mengetik…', isStreaming: true, references: [refA] },
    { id: 'orig_u2', role: 'user', content: 'Q2: Bagaimana syarat pengurangan?' }, // valid idx 2
    { id: 'bad_fail', role: 'assistant', content: 'Gagal jaringan', failed: true, references: [refB] },
    { id: 'orig_a2', role: 'assistant', content: 'A2: Syarat pengurangan ada di Pasal 9.', references: [refB] }, // valid idx 3 (INSIDE last 4)
    { id: 'bad_empty', role: 'user', content: '   ' },
    { id: 'orig_u3', role: 'user', content: 'Q3: Apakah berlaku untuk pensiunan?' }, // valid idx 4
    { id: 'orig_a3', role: 'assistant', content: 'A3: Ya, untuk pensiunan sesuai Perda A.', references: [refA] }, // valid idx 5 (INSIDE last 4)
  ];

  // 1. Main chat path (keeps original IDs)
  const mainChatHistory = historyMod.buildChatRequestHistory(rawConversation);
  assert.equal(mainChatHistory.length, 6);
  assert.deepEqual(
    mainChatHistory.map((m) => m.id),
    ['orig_u1', 'orig_a1', 'orig_u2', 'orig_a2', 'orig_u3', 'orig_a3'],
  );
  // Independent expectation: idx 1 (orig_a1) has NO references; idx 3 (orig_a2) has refB; idx 5 (orig_a3) has refA
  assert.equal(mainChatHistory[1].references, undefined);
  assert.equal(mainChatHistory[3].references[0].chunk_id, 'chk_b2');
  assert.equal(mainChatHistory[5].references[0].chunk_id, 'chk_a1');

  // 2. Live LLM synthetic-ID path
  const liveHistory = historyMod.buildChatRequestHistory(rawConversation, {
    syntheticIds: true,
    syntheticIdPrefix: 'eval_test_ctx',
  });
  assert.equal(liveHistory.length, 6);
  assert.ok(liveHistory.every((m, i) => m.id === `eval_test_ctx_${i + 1}`));
  assert.deepEqual(
    liveHistory.map((m) => ({
      role: m.role,
      content: m.content,
      chunks: (m.references || []).map((r) => r.chunk_id),
    })),
    mainChatHistory.map((m) => ({
      role: m.role,
      content: m.content,
      chunks: (m.references || []).map((r) => r.chunk_id),
    })),
  );

  // 3. Replay path from stored ContextMessageSnapshot
  const validOnly = rawConversation.filter((m) => m.content.trim() && !m.isStreaming && !m.failed);
  const snapshot = contextMod.buildPreTargetContextSnapshot({
    priorMessages: validOnly.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.role === 'assistant' && m.references ? { references: m.references } : {}),
    })),
    selectedIndices: [0, 1, 2, 3, 4, 5],
    requestTheme: 'PBB-P2',
    requestMode: 'konsultasi',
  });
  const replayHistory = contextMod.buildReplayHistoryFromContext(snapshot.selected_context);
  assert.equal(replayHistory.length, 6);
  assert.ok(replayHistory.every((m, i) => m.id === `eval_replay_ctx_${i + 1}`));
  assert.equal(replayHistory[1].references, undefined);
  assert.equal(replayHistory[3].references[0].chunk_id, 'chk_b2');
  assert.equal(replayHistory[3].references[0].text, 'Pengurangan diberikan hingga 50%.');
  assert.equal(replayHistory[5].references[0].chunk_id, 'chk_a1');

  // Control: no-reference conversation keeps references undefined
  const noRefHist = historyMod.buildChatRequestHistory([
    { id: 'u1', role: 'user', content: 'Halo' },
    { id: 'a1', role: 'assistant', content: 'Halo, ada yang bisa dibantu?' },
  ]);
  assert.equal(noRefHist[1].references, undefined);
});

test('AC3: EvaluationDialog shows all >6 messages, defaults chronological, reverse selection stays chronological, partial selection warns & never restores excluded refs, blocks theme mismatch, and round-trips local + Team Admin', async () => {
  const prior8 = Array.from({ length: 8 }, (_, idx) =>
    idx % 2 === 0
      ? { role: 'user', content: `Pertanyaan konteks #${idx + 1}` }
      : {
          role: 'assistant',
          content: `Jawaban konteks #${idx + 1}`,
          references: [
            {
              citation_number: 1,
              document_id: `doc_${idx + 1}`,
              chunk_id: `chk_${idx + 1}`,
              title: `Perda Sintetis ${idx + 1}`,
              page: idx + 1,
              legal_path: `Pasal ${idx + 1}`,
              excerpt: `Cuplikan bukti #${idx + 1}.`,
            },
          ],
        },
  );

  // Reverse click order [7, 5, 1] -> output must be strictly chronological [1, 5, 7]
  // AND index 1 was outside the original last-4 window (indices 4..7), so its refs must NOT be restored!
  const partialSnap = contextMod.buildPreTargetContextSnapshot({
    priorMessages: prior8,
    selectedIndices: [7, 5, 1],
    requestTheme: 'PBB-P2',
    requestMode: 'konsultasi',
  });
  assert.equal(partialSnap.selected_context.length, 3);
  assert.deepEqual(
    Array.from(partialSnap.selected_context.map((m) => m.content)),
    ['Jawaban konteks #2', 'Jawaban konteks #6', 'Jawaban konteks #8'],
  );
  assert.equal(partialSnap.selected_context[0].references, undefined, 'Must not restore refs outside original 4-msg window');
  assert.equal(partialSnap.selected_context[1].references[0].chunk_id, 'chk_6');
  assert.equal(partialSnap.selected_context[2].references[0].chunk_id, 'chk_8');
  assert.equal(partialSnap.context_snapshot.completeness, 'partial');
  assert.ok(partialSnap.warnings.some((w) => /sebagian/i.test(w)));

  // Real QualityServerClient (runs production normalizeRunForServer & validation) backed by mock Team Admin API
  const serverStore = new Map();
  const wireBodies = [];
  const mockTeamFetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'GET' && url.startsWith('/api/admin/quality/cases')) {
      if (url === '/api/admin/quality/cases/srv_case_1') {
        return new Response(JSON.stringify(serverStore.get('srv_case_1')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          items: [{ id: 'case_other_theme', title: 'Kasus BPHTB', theme: 'BPHTB' }],
          total: 1,
          page: 1,
          page_size: 50,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (method === 'POST' && url === '/api/admin/quality/cases') {
      const parsed = JSON.parse(init.body);
      wireBodies.push(parsed);
      const savedDetail = {
        case_item: { ...parsed.case_item, id: 'srv_case_1', revision: 1 },
        runs: [{ ...parsed.initial_run, id: 'srv_run_1', case_id: 'srv_case_1', run_number: 1 }],
        feedbacks: parsed.initial_feedback ? [{ ...parsed.initial_feedback, id: 'srv_fb_1' }] : [],
        assessments: [],
        corrections: [],
        audit_events: [],
      };
      serverStore.set('srv_case_1', savedDetail);
      return new Response(JSON.stringify(savedDetail), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ message: `Unexpected ${method} ${url}` }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const realServerClient = new serverMod.QualityServerClient(mockTeamFetch);

  let savedResult = null;
  const dlgHarness = createHookHarness('components/EvaluationDialog.tsx');
  const dlgProps = {
    open: true,
    onClose: () => {},
    userKey: 'admin_1',
    workspaceKey: 'ws_1',
    storageMode: 'team_admin',
    serverClient: realServerClient,
    roomId: 'eval_test_123',
    theme: 'PBB-P2',
    requestMode: 'konsultasi',
    assistantMessage: {
      id: 'a_target',
      role: 'assistant',
      content: 'Jawaban target multi-turn.',
      references: [],
      model_used: 'gemma-4-e4b-local',
    },
    pairedUserMessage: {
      id: 'u_target',
      role: 'user',
      content: 'Pertanyaan target lanjutan?',
    },
    candidateUserMessages: [{ id: 'u_target', role: 'user', content: 'Pertanyaan target lanjutan?' }],
    priorMessages: prior8,
    capturedTrace: {
      schema_version: '1.0.0',
      capture_mode: 'explicit_opt_in',
      retrieved_hits: [],
      model_context_evidence: [],
      final_citations: [],
      marker_mapping: [],
      incomplete_mapping: false,
      truncated: false,
      max_hits_limit: 24,
      max_bytes_limit: 131072,
      trace_bytes: 100,
      profile: 'original',
    },
    onSaved: (res) => {
      savedResult = res;
    },
  };

  let tree = dlgHarness.render(dlgProps);
  await new Promise((r) => setTimeout(r, 20)); // allow listCases() promise to resolve
  tree = dlgHarness.render(dlgProps);

  const html = renderToStaticMarkup(tree);
  // All 8 prior messages must be rendered (not sliced to 6)
  assert.match(html, /#1 Pengguna:/);
  assert.match(html, /#8 Asisten:/);
  assert.match(html, /Pratinjau Simpan:/);

  // Verify theme mismatch against existing BPHTB case disables save button and blocks submission
  const targetRadios = dlgHarness.findElements(
    tree,
    (n) => n.type === 'input' && n.props.type === 'radio' && n.props.name === 'eval-target-mode',
  );
  assert.equal(targetRadios.length, 2, 'Both eval-target-mode radios should exist');
  const [radioNew, radioExisting] = targetRadios;
  assert.equal(radioExisting.props.disabled, false, 'Existing case radio should be enabled once listCases resolves');
  radioExisting.props.onChange();
  tree = dlgHarness.render(dlgProps);
  const mismatchHtml = renderToStaticMarkup(tree);
  assert.match(mismatchHtml, /Tema kasus terpilih \(BPHTB\) berbeda dengan tema pengujian saat ini \(PBB-P2\)/);
  const blockedSaveBtn = dlgHarness.findElements(
    tree,
    (n) => n.type === 'button' && dlgHarness.textOf(n).includes('Simpan ke Tim Admin'),
  )[0];
  assert.equal(blockedSaveBtn.props.disabled, true, 'Save button must be disabled on theme mismatch');
  await blockedSaveBtn.props.onClick();
  assert.equal(wireBodies.length, 0, 'Theme mismatch must not send any POST request');

  // Switch back to new case and save via real QualityServerClient -> normalizeRunForServer
  radioNew.props.onChange();
  tree = dlgHarness.render(dlgProps);
  const saveBtn = dlgHarness.findElements(
    tree,
    (n) => n.type === 'button' && dlgHarness.textOf(n).includes('Simpan ke Tim Admin'),
  )[0];
  assert.equal(saveBtn.props.disabled, false);
  await saveBtn.props.onClick();

  // Verify actual wire payload serialized by real QualityServerClient / normalizeRunForServer
  assert.equal(wireBodies.length, 1);
  assert.equal(wireBodies[0].case_item.task_type, 'multi_turn');
  assert.equal(wireBodies[0].initial_run.selected_context.length, 8);
  assert.equal(wireBodies[0].initial_run.selected_context[7].references[0].chunk_id, 'chk_8');
  assert.equal(wireBodies[0].initial_run.selected_context[7].message_id, undefined, 'message_id must be stripped for Team Admin');
  assert.equal(wireBodies[0].initial_run.metadata.context_snapshot.completeness, 'complete');
  assert.equal(wireBodies[0].initial_run.metadata.context_snapshot.request_theme, 'PBB-P2');
  assert.equal(wireBodies[0].initial_run.metadata.context_snapshot.request_mode, 'konsultasi');
  assert.ok(savedResult);

  // Read back from simulated Team Admin server via real QualityServerClient.getCaseDetail
  const reloadedFromTeam = await realServerClient.getCaseDetail('srv_case_1');
  assert.equal(reloadedFromTeam.case_item.theme, 'PBB-P2');
  assert.equal(reloadedFromTeam.runs[0].selected_context.length, 8);
  assert.equal(reloadedFromTeam.runs[0].selected_context[7].references[0].chunk_id, 'chk_8');
  assert.equal(reloadedFromTeam.runs[0].selected_context[7].references[0].document_id, 'doc_8');
  assert.equal(reloadedFromTeam.runs[0].metadata.context_snapshot.request_theme, 'PBB-P2');
  assert.equal(reloadedFromTeam.runs[0].metadata.context_snapshot.request_mode, 'konsultasi');
  assert.equal(reloadedFromTeam.runs[0].metadata.context_snapshot.completeness, 'complete');

  // Round-trip through local QualityRepository memory adapter as well
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  await repo.saveCase(reloadedFromTeam.case_item);
  await repo.saveRun(reloadedFromTeam.runs[0]);
  const reloadedRuns = await repo.listRuns(reloadedFromTeam.case_item.id);
  assert.equal(reloadedRuns[0].selected_context.length, 8);
  assert.equal(reloadedRuns[0].selected_context[7].references[0].chunk_id, 'chk_8');
  assert.equal(reloadedRuns[0].metadata.context_snapshot.request_theme, 'PBB-P2');

  dlgHarness.unmount();
});

test('AC4 (both profiles): Single and sequential replay send approved history with refs to /api/chat/stream, isolate rooms, and flag legacy missing-evidence cases', async () => {
  for (const profile of ['original', 'lite']) {
    const calledBodies = [];
    const mockFetch = async (url, init) => {
      assert.equal(url, '/api/chat/stream');
      const body = JSON.parse(init.body);
      calledBodies.push(body);
      return makeNdjsonResponse([
        {
          type: 'done',
          answer: `Replay ${profile}: jawaban untuk ${body.message}`,
          model_used: profile === 'original' ? 'gemma-4-e4b-local' : 'gemma-4-lite-cpu',
          references: [],
          evaluation_trace: {
            schema_version: '1.0.0',
            capture_mode: 'explicit_opt_in',
            retrieved_hits: [],
            model_context_evidence: [],
            final_citations: [],
            marker_mapping: [],
            incomplete_mapping: false,
            truncated: false,
            max_hits_limit: 24,
            max_bytes_limit: 131072,
            trace_bytes: 100,
            profile,
          },
        },
      ]);
    };

    const caseComplete = {
      id: `case_mt_${profile}`,
      title: 'Multi-turn Lengkap',
      objective: 'Uji replay',
      question: 'Berapa persen pengurangannya?',
      theme: 'PBB-P2',
      task_type: 'multi_turn',
      origin: 'planned_test',
      success_criteria: [],
      expected_sources: [],
      expected_calculator: null,
      requires_partial_disclosure: false,
      tags: ['PBB-P2', 'multi_turn'],
      curation: { collections: [], approval_history: [] },
      revision: 1,
      created_at: '2026-12-21T00:00:00.000Z',
      updated_at: '2026-12-21T00:00:00.000Z',
      schema_version: '1.0.0',
    };
    const runComplete = {
      id: `run_base_${profile}`,
      case_id: caseComplete.id,
      run_number: 1,
      origin: 'explicit_capture',
      request_id: null,
      turn_id: null,
      room_id: 'eval_test_orig',
      terminal_status: 'done',
      exact_question: caseComplete.question,
      selected_context: [
        { role: 'user', content: 'Apa syarat pengurangan PBB?' },
        {
          role: 'assistant',
          content: 'Syarat pengurangan diatur dalam Perda Sintetis 1/2099 [1].',
          references: [
            {
              citation_number: 1,
              document_id: 'doc_1',
              chunk_id: 'chk_1',
              title: 'Perda Sintetis 1/2099',
              page: 12,
              legal_path: 'Pasal 12',
              excerpt: 'Pengurangan maksimal 50% bagi pensiunan.',
            },
          ],
          reference_status: 'recorded',
          had_effective_references: true,
        },
      ],
      final_answer: 'Maksimal 50%.',
      sources: [],
      evaluation_trace: null,
      evidence_completeness: 'complete',
      metadata: {
        profile: { value: profile, provenance: 'runtime' },
        model: { value: profile === 'original' ? 'gemma-4-e4b-local' : 'gemma-4-lite-cpu', provenance: 'runtime' },
        app_version: { value: 'v2.0.0-old', provenance: 'user_input' },
        build_id: { value: 'old-build', provenance: 'user_input' },
        corpus_version: { value: 'corpus-v1', provenance: 'user_input' },
        mode: { value: 'konsultasi', provenance: 'runtime' },
        route: { value: 'rag', provenance: 'runtime' },
        started_at: { value: '2026-12-21T00:00:00.000Z', provenance: 'runtime' },
        completed_at: { value: '2026-12-21T00:00:01.000Z', provenance: 'runtime' },
        ttft_ms: { value: 100, provenance: 'runtime' },
        total_ms: { value: 500, provenance: 'runtime' },
        context_snapshot: {
          request_theme: 'PBB-P2',
          request_mode: 'konsultasi',
          original_message_count: 2,
          selected_message_count: 2,
          completeness: 'complete',
          limitations: [],
        },
      },
      created_at: '2026-12-21T00:00:01.000Z',
      schema_version: '1.0.0',
      rubric_version: '1.0.0',
    };

    const caseLegacy = {
      ...caseComplete,
      id: `case_legacy_${profile}`,
      title: 'Multi-turn Lama Tanpa Ref',
    };
    const runLegacy = {
      ...runComplete,
      id: `run_legacy_${profile}`,
      case_id: caseLegacy.id,
      selected_context: [
        { role: 'user', content: 'Pertanyaan lama' },
        { role: 'assistant', content: 'Jawaban lama tanpa referensi terekam' },
      ],
      metadata: { ...runComplete.metadata, context_snapshot: undefined },
    };

    const results = await replayMod.replayMultipleCasesSequentially(
      [
        { caseItem: caseComplete, baselineRun: runComplete },
        { caseItem: caseLegacy, baselineRun: runLegacy },
      ],
      {
        apiFetchImpl: mockFetch,
        persistRun: async (r) => r,
      },
    );

    assert.equal(results.length, 2);
    assert.notEqual(results[0].isolated_room_id, results[1].isolated_room_id);
    assert.match(results[0].isolated_room_id, /^eval_replay_/);
    assert.equal(calledBodies[0].history.length, 2);
    assert.equal(calledBodies[0].history[1].references[0].chunk_id, 'chk_1');
    assert.equal(calledBodies[0].history[1].references[0].text, 'Pengurangan maksimal 50% bagi pensiunan.');
    assert.equal(results[0].run.metadata.app_version.value, 'unknown', 'Never copy baseline app_version');
    assert.equal(results[0].run.metadata.build_id.value, 'unknown', 'Never copy baseline build_id');
    assert.equal(results[0].context_limitation_note, null);

    // Legacy case must surface limitation note & legacy_unrecorded completeness
    assert.ok(results[1].context_limitation_note);
    assert.match(results[1].context_limitation_note, /referensi|lama/i);
    assert.equal(results[1].run.metadata.context_snapshot.completeness, 'legacy_unrecorded');
  }
});

test('AC5: Comparability allows identical complete multi-turn context (ignoring temp IDs/timestamps), rejects chunk/doc/excerpt/order/theme diffs, partial/legacy/unknown context, and stateful calculator follow-up', () => {
  const makeRun = (overrides = {}) => ({
    id: overrides.id || 'run_1',
    case_id: 'case_cmp',
    run_number: overrides.run_number || 1,
    origin: 'explicit_capture',
    request_id: null,
    turn_id: null,
    room_id: 'eval_test_1',
    terminal_status: overrides.terminal_status || 'done',
    exact_question: 'Lanjutkan penjelasan tarif?',
    selected_context: overrides.selected_context || [
      { message_id: overrides.msgId1 || 'tmp_1', role: 'user', content: 'Apa tarif PBB?', timestamp: overrides.ts1 || '2026-12-21T01:00:00Z' },
      {
        message_id: overrides.msgId2 || 'tmp_2',
        role: 'assistant',
        content: 'Tarif maksimal 0,5% [1].',
        timestamp: overrides.ts2 || '2026-12-21T01:00:05Z',
        references: [
          {
            citation_number: 1,
            document_id: overrides.docId || 'doc_1',
            chunk_id: overrides.chunkId || 'chk_1',
            title: 'Perda 1/2024',
            page: 10,
            legal_path: 'Pasal 10',
            excerpt: overrides.excerpt || 'Tarif maksimal 0,5%.',
          },
        ],
        reference_status: 'recorded',
        had_effective_references: true,
      },
    ],
    final_answer: 'Tarif maksimal 0,5% [1].',
    sources: [],
    evaluation_trace: null,
    evidence_completeness: 'complete',
    metadata: {
      profile: { value: 'original', provenance: 'runtime' },
      model: { value: 'gemma-4-e4b-local', provenance: 'runtime' },
      build_id: { value: overrides.buildId || 'build-1', provenance: 'user_input' },
      corpus_version: { value: 'corpus-v1', provenance: 'user_input' },
      mode: { value: overrides.mode || 'konsultasi', provenance: 'runtime' },
      route: { value: overrides.route || 'rag', provenance: 'runtime' },
      started_at: { value: '2026-12-21T01:00:00Z', provenance: 'runtime' },
      completed_at: { value: '2026-12-21T01:00:02Z', provenance: 'runtime' },
      ttft_ms: { value: 100, provenance: 'runtime' },
      total_ms: { value: 400, provenance: 'runtime' },
      context_snapshot:
        overrides.context_snapshot !== undefined
          ? overrides.context_snapshot
          : {
              request_theme: overrides.theme || 'PBB-P2',
              request_mode: overrides.mode || 'konsultasi',
              original_message_count: 2,
              selected_message_count: 2,
              completeness: overrides.completeness || 'complete',
              limitations: [],
              ...(overrides.serverState ? { server_state_unrecoverable: true } : {}),
            },
    },
    created_at: '2026-12-21T01:00:02Z',
    schema_version: '1.0.0',
    rubric_version: '1.0.0',
  });

  // 1. Control: identical effective context with different temp IDs & timestamps -> comparable = true
  const base = makeRun({ id: 'r1', buildId: 'b1', msgId1: 'a1', ts1: '2026-12-21T01:00:00Z' });
  const candSame = makeRun({ id: 'r2', buildId: 'b2', msgId1: 'z9', ts1: '2026-12-21T09:00:00Z' });
  assert.equal(cmpMod.checkRunComparability(base, candSame, null, null, { task_type: 'multi_turn', theme: 'PBB-P2' }).comparable, true);

  // 2. Same text, different chunk_id -> comparable = false
  const candDiffChunk = makeRun({ id: 'r3', buildId: 'b2', chunkId: 'chk_999' });
  const cmpChunk = cmpMod.checkRunComparability(base, candDiffChunk, null, null, { task_type: 'multi_turn', theme: 'PBB-P2' });
  assert.equal(cmpChunk.comparable, false);
  assert.ok(cmpChunk.reasons.some((r) => /chunk|dokumen/i.test(r)));

  // 3. Same text & IDs, different excerpt -> comparable = false
  const candDiffExcerpt = makeRun({ id: 'r4', buildId: 'b2', excerpt: 'Tarif berbeda 0,3%.' });
  assert.equal(cmpMod.checkRunComparability(base, candDiffExcerpt).comparable, false);

  // 4. Different theme -> comparable = false
  const candDiffTheme = makeRun({ id: 'r5', buildId: 'b2', theme: 'BPHTB' });
  assert.equal(cmpMod.checkRunComparability(base, candDiffTheme).comparable, false);

  // 5. Partial context -> comparable = false
  const candPartial = makeRun({ id: 'r6', buildId: 'b2', completeness: 'partial' });
  assert.equal(cmpMod.checkRunComparability(base, candPartial).comparable, false);

  // 6. Legacy multi_turn with empty context -> comparable = false
  const emptyBase = makeRun({ id: 'r7', selected_context: [], context_snapshot: null });
  const emptyCand = makeRun({ id: 'r8', selected_context: [], context_snapshot: null });
  assert.equal(
    cmpMod.checkRunComparability(emptyBase, emptyCand, null, null, { task_type: 'multi_turn', theme: 'PBB-P2' }).comparable,
    false,
  );

  // 7. Calculator follow-up dependent on server room cache -> comparable = false (no false improvement/regression)
  const calcBase = makeRun({ id: 'r9', mode: 'kalkulator', route: 'calculator', serverState: true });
  const calcCand = makeRun({ id: 'r10', mode: 'kalkulator', route: 'calculator', serverState: true });
  const cmpCalc = cmpMod.compareRuns(calcBase, calcCand, [], [], undefined, {
    task_type: 'dual_scenario_simulation',
    theme: 'PBB-P2',
  });
  assert.equal(cmpCalc.comparability.comparable, false);
  assert.equal(cmpCalc.dimension_deltas, null);
  assert.ok(cmpCalc.comparability.reasons.some((r) => /state server|kalkulator/i.test(r)));
});

test('AC6: Redacts synthetic PII BEFORE truncation, withholds internal snippets without consent, rejects invalid/oversized/user-ref/forbidden payloads, preserves 503 no-fallback, and keeps evaluator export free of raw context refs', async () => {
  // 1. PII spanning 400-char boundary must be redacted BEFORE truncation
  const boundaryPii = `${'A'.repeat(392)}3171012345678901 extra`;
  const sanitized = contextMod.sanitizeContextReferences([
    {
      citation_number: 1,
      document_id: 'doc_pii',
      chunk_id: 'chk_pii',
      title: 'Dokumen Uji email@example.com https://internal.local/secret',
      excerpt: boundaryPii,
    },
  ]);
  assert.equal(sanitized.altered, true);
  assert.equal(sanitized.reference_status, 'truncated_or_redacted');
  assert.doesNotMatch(sanitized.references[0].excerpt, /3171012345678901/);
  assert.doesNotMatch(sanitized.references[0].title, /email@example\.com|https:\/\//);

  // 2. Internal snippet withheld by default, included only with explicit consent
  const internalRef = [
    {
      citation_number: 1,
      document_id: 'doc_int',
      chunk_id: 'chk_int',
      title: 'Excel Internal',
      source_format: 'direct_excel',
      excerpt: 'Baris internal rahasia.',
    },
  ];
  const withoutConsent = contextMod.sanitizeContextReferences(internalRef, { allowInternalSnippets: false });
  assert.equal(withoutConsent.reference_status, 'omitted_internal');
  assert.equal(withoutConsent.references[0].excerpt, undefined);

  const withConsent = contextMod.sanitizeContextReferences(internalRef, { allowInternalSnippets: true });
  assert.equal(withConsent.references[0].excerpt, 'Baris internal rahasia.');

  // 3. Client validator rejects user-role references, >24 messages, >4000 chars, raw PII, and message_id
  assert.equal(
    contextMod.validateContextSnapshotForPersistence([
      { role: 'user', content: 'Halo', references: [{ citation_number: 1, title: 'Ref' }] },
    ]).ok,
    false,
  );
  assert.equal(
    contextMod.validateContextSnapshotForPersistence(
      Array.from({ length: 25 }, () => ({ role: 'user', content: 'ok' })),
    ).ok,
    false,
  );
  assert.equal(
    contextMod.validateContextSnapshotForPersistence([
      { role: 'user', content: 'X'.repeat(4001) },
    ]).ok,
    false,
  );
  assert.equal(
    contextMod.validateContextSnapshotForPersistence([
      { role: 'user', content: 'NIK saya 3171012345678901' },
    ]).ok,
    false,
  );
  assert.equal(
    contextMod.validateContextSnapshotForPersistence(
      [{ role: 'user', content: 'ok', message_id: 'priv_msg_1' }],
      null,
      { forbidMessageId: true },
    ).ok,
    false,
  );

  // 4. QualityServerClient rejects 503 without falling back
  const client503 = new serverMod.QualityServerClient(async () =>
    new Response(JSON.stringify({ message: 'Quality Lab unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  await assert.rejects(() => client503.listCases(), (err) => err.status === 503 && err.code === 'unavailable');

  // 5. Evaluator export packet does NOT leak raw selected_context references
  const exported = exchangeMod.buildEvaluatorPacketPreview(
    {
      id: 'case_exp',
      title: 'Kasus Ekspor',
      objective: 'Uji ekspor',
      question: 'Pertanyaan uji',
      theme: 'PBB-P2',
      task_type: 'multi_turn',
      origin: 'planned_test',
      success_criteria: [],
      expected_sources: [],
      expected_calculator: null,
      requires_partial_disclosure: false,
      tags: [],
      curation: { collections: [], approval_history: [] },
      revision: 1,
      created_at: '2026-12-21T00:00:00Z',
      updated_at: '2026-12-21T00:00:00Z',
      schema_version: '1.0.0',
    },
    {
      id: 'run_exp',
      case_id: 'case_exp',
      run_number: 1,
      origin: 'explicit_capture',
      request_id: null,
      turn_id: null,
      room_id: 'eval_test_1',
      terminal_status: 'done',
      exact_question: 'Pertanyaan uji',
      selected_context: [
        { role: 'user', content: 'Pertanyaan 1' },
        {
          role: 'assistant',
          content: 'Jawaban 1',
          references: [
            {
              citation_number: 1,
              document_id: 'doc_secret_raw',
              chunk_id: 'chk_secret_raw',
              title: 'Dokumen Mentah Konteks',
              excerpt: 'Cuplikan mentah konteks tidak boleh ikut ekspor.',
            },
          ],
        },
      ],
      final_answer: 'Jawaban akhir.',
      sources: [],
      evaluation_trace: null,
      evidence_completeness: 'missing_trace',
      metadata: {
        profile: { value: 'original', provenance: 'runtime' },
        model: { value: 'gemma-4', provenance: 'runtime' },
        build_id: { value: 'b1', provenance: 'user_input' },
        corpus_version: { value: 'c1', provenance: 'user_input' },
        mode: { value: 'konsultasi', provenance: 'runtime' },
        route: { value: 'rag', provenance: 'runtime' },
        started_at: { value: '2026-12-21T00:00:00Z', provenance: 'runtime' },
        completed_at: { value: '2026-12-21T00:00:01Z', provenance: 'runtime' },
        ttft_ms: { value: 100, provenance: 'runtime' },
        total_ms: { value: 300, provenance: 'runtime' },
      },
      created_at: '2026-12-21T00:00:01Z',
      schema_version: '1.0.0',
      rubric_version: '1.0.0',
    },
  );
  const exportedJson = exported.json;
  assert.doesNotMatch(exportedJson, /Cuplikan mentah konteks tidak boleh ikut ekspor/);
  assert.doesNotMatch(exportedJson, /chk_secret_raw/);
});
