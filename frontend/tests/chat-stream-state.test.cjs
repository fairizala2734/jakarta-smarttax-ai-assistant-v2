'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const SRC_ROOT = path.resolve(__dirname, '../src');
const streamStateMod = loadFrontendTs('lib/chatStreamState.ts');
const streamReaderMod = loadFrontendTs('lib/chatStreamReader.ts');
const replayMod = loadFrontendTs('lib/qualityReplay.ts');

function createMockStreamResponse(chunks, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader: () => createReader(chunks),
    },
    async json() {
      return {};
    },
  };
}

function loadAdminTestPanelForParity(mockApiFetch) {
  const states = [];
  const refs = [];
  let sIdx = 0;
  let rIdx = 0;
  const mockReact = {
    ...React,
    useState(init) {
      const idx = sIdx++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      return [states[idx], (v) => { states[idx] = typeof v === 'function' ? v(states[idx]) : v; }];
    },
    useRef(init) {
      const idx = rIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect() {},
  };

  const cache = new Map();
  function loadMod(relPath) {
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
    const localRequire = (spec) => {
      if (spec === 'react') return mockReact;
      if (spec === '@/lib/api') return { apiFetch: mockApiFetch };
      if (spec === '@/lib/chatStreamReader') return streamReaderMod;
      if (spec === './EvaluationDialog') {
        return { __esModule: true, default: () => null };
      }
      if (spec.startsWith('@/')) {
        const sub = spec.slice(2);
        for (const ext of ['.tsx', '.ts']) {
          const p = path.join(SRC_ROOT, sub + ext);
          if (fs.existsSync(p)) return loadMod(sub + ext);
        }
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const baseDir = path.dirname(fullPath);
        for (const ext of ['.tsx', '.ts']) {
          const p = path.resolve(baseDir, spec + ext);
          if (fs.existsSync(p)) return loadMod(path.relative(SRC_ROOT, p));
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
    });
    return mod.exports;
  }

  const AdminTestPanel = loadMod('components/AdminTestPanel.tsx').default;
  const render = () => {
    sIdx = 0;
    rIdx = 0;
    return AdminTestPanel({ userKey: 'admin-parity', onCaseSaved: () => {} });
  };
  const findElement = (node, pred) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findElement(child, pred);
        if (hit) return hit;
      }
      return null;
    }
    if (pred(node)) return node;
    return findElement(node.props?.children, pred);
  };
  return { render, findElement, getStates: () => states };
}

function createReader(chunks, hooks = {}) {
  let idx = 0;
  return {
    async read() {
      if (idx >= chunks.length) return { done: true, value: undefined };
      const next = chunks[idx++];
      if (typeof next === 'function') return next();
      return { done: false, value: next };
    },
    async cancel() {
      hooks.onCancel?.();
      idx = chunks.length;
    },
  };
}

function createSessionStore(initialSessions) {
  let sessions = initialSessions;
  return {
    getSessions: () => sessions,
    updateSessions: (updater) => {
      sessions = updater(sessions);
    },
  };
}

function makeBaseSessions() {
  return [
    {
      id: 'room-target',
      updatedAt: 100,
      unread: false,
      messages: [
        { id: 'user-1', role: 'user', content: 'Berapa tarif PBB?' },
        { id: 'assistant-1', role: 'assistant', content: '', statusText: 'Menelaah…', isStreaming: true, theme: 'PBB-P2' },
      ],
    },
    {
      id: 'room-other',
      updatedAt: 50,
      unread: false,
      messages: [
        { id: 'other-u1', role: 'user', content: 'Pesan room lain' },
        { id: 'other-a1', role: 'assistant', content: 'Jawaban room lain tetap utuh', isStreaming: false },
      ],
    },
  ];
}

test('1B-1a / AC1: main chat consumer uses shared reader and matches canonical final answers (override, empty string, and fallback to tokens)', async () => {
  const enc = new TextEncoder();

  // Verify page.tsx delegates to executeMainChatTurn instead of maintaining a duplicate NDJSON loop
  const pageSrc = fs.readFileSync(path.join(__dirname, '../src/app/page.tsx'), 'utf8');
  assert.ok(pageSrc.includes('executeMainChatTurn'), 'page.tsx must call executeMainChatTurn');
  assert.equal(pageSrc.includes('new TextDecoder()'), false, 'page.tsx must not duplicate TextDecoder NDJSON parsing');

  // Case A: done.answer differs from streamed tokens -> identical result between main chat and shared reader
  const chunksOverride = [
    enc.encode(JSON.stringify({ type: 'token', delta: 'Parsial mentah [99]' }) + '\n'),
    enc.encode(JSON.stringify({ type: 'done', answer: 'Jawaban final terverifikasi [1]', references: [{ number: 1, index: 1, document_id: 'd1', chunk_id: 'c1', document_name: 'Perda 1/2024', doc_name: 'Perda 1/2024', title: 'Perda 1/2024', source_type: 'pdf_regulasi', page: 5, page_number: 5, legal_path: 'Pasal 2', text: 'Tarif 0,5%', excerpt: 'Tarif 0,5%' }] }) + '\n'),
  ];
  const storeA = createSessionStore(makeBaseSessions());
  const mainResA = await streamStateMod.consumeChatMainStream({
    reader: createReader(chunksOverride),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    updateSessions: storeA.updateSessions,
  });
  const sharedResA = await streamReaderMod.readChatNdjsonStream(createReader(chunksOverride));
  const msgA = storeA.getSessions()[0].messages[1];
  assert.equal(mainResA.terminal_status, 'done');
  assert.equal(msgA.content, 'Jawaban final terverifikasi [1]');
  assert.equal(msgA.content, streamReaderMod.resolveFinalStreamAnswer(sharedResA.done_event, sharedResA.accumulated_tokens));
  assert.equal(msgA.references.length, 1);
  assert.equal(msgA.failed, false);
  assert.equal(msgA.isStreaming, false);

  // Case B: intentional empty string `done.answer === ""` is preserved (not overwritten by partial tokens)
  const storeB = createSessionStore(makeBaseSessions());
  const resB = await streamStateMod.consumeChatMainStream({
    reader: createReader([
      enc.encode(JSON.stringify({ type: 'token', delta: 'Token sementara' }) + '\n'),
      enc.encode(JSON.stringify({ type: 'done', answer: '', references: [] })),
    ]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    updateSessions: storeB.updateSessions,
  });
  assert.equal(resB.terminal_status, 'done');
  assert.equal(storeB.getSessions()[0].messages[1].content, '');
  assert.equal(storeB.getSessions()[0].messages[1].failed, false);

  // Case C: `done.answer` omitted -> accumulated streamed tokens are preserved
  const storeC = createSessionStore(makeBaseSessions());
  const resC = await streamStateMod.consumeChatMainStream({
    reader: createReader([
      enc.encode(JSON.stringify({ type: 'token', delta: 'Halo ' }) + '\n'),
      enc.encode(JSON.stringify({ type: 'token', delta: 'Jakarta' }) + '\n'),
      enc.encode(JSON.stringify({ type: 'done', references: [] }) + '\n'),
    ]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    updateSessions: storeC.updateSessions,
  });
  assert.equal(resC.terminal_status, 'done');
  assert.equal(storeC.getSessions()[0].messages[1].content, 'Halo Jakarta');
});

test('1B-1a / AC2: handles split UTF-8, heartbeat, done-then-error, error-then-done, open connection after done, deferred RAF cancellation, and room isolation', async () => {
  const enc = new TextEncoder();

  // Split 3-byte UTF-8 em-dash `—` (E2 80 94) + heartbeat + context + sources + done-then-error without newline + open connection
  const lineTok = JSON.stringify({ type: 'token', delta: 'Tarif — 0,5%' }) + '\n';
  const tokBytes = enc.encode(lineTok);
  const splitAt = tokBytes.indexOf(0xe2) + 1;

  let cancelled = false;
  let contextPolicySeen = null;
  const queuedFrames = new Map();
  let nextFrameId = 1;
  const cancelledFrames = [];
  const manualScheduler = {
    schedule: (cb) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      return id;
    },
    cancel: (id) => {
      cancelledFrames.push(id);
      queuedFrames.delete(id);
    },
  };

  const store = createSessionStore(makeBaseSessions());
  const res = await streamStateMod.consumeChatMainStream({
    reader: createReader(
      [
        enc.encode(JSON.stringify({ type: 'context', policy: { limit: 8192, systemReserve: 1200, sourceReserve: 2600, replyReserve: 1400, roomBudget: 6792, estimated: true } }) + '\n'),
        enc.encode(JSON.stringify({ type: 'status', text: 'Mencari sumber…' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'heartbeat' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'thinking', delta: 'Menelaah…' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'sources', suggested_theme: 'BPHTB' }) + '\n'),
        tokBytes.slice(0, splitAt),
        tokBytes.slice(splitAt),
        enc.encode(
          JSON.stringify({
            type: 'done',
            answer: 'Tarif final — 0,5% [1]',
            references: [{ number: 1, index: 1, document_id: 'd1', chunk_id: 'c1', document_name: 'Doc 1', doc_name: 'Doc 1', title: 'Doc 1', source_type: 'pdf_regulasi', page: 2, page_number: 2, legal_path: 'Pasal 1', text: 'Isi', excerpt: 'Isi' }],
            suggested_themes: ['BPHTB'],
            follow_ups: ['Lanjut tanya?'],
          }) +
            '\n' +
            JSON.stringify({ type: 'error', text: 'Late error must be ignored' }),
        ),
        () => new Promise(() => {
          /* open connection after done */
        }),
      ],
      { onCancel: () => { cancelled = true; } },
    ),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    idleTimeoutMs: 500,
    updateSessions: store.updateSessions,
    onContextPolicy: (p) => { contextPolicySeen = p; },
    isRoomUnreadOnDone: () => true,
    scheduler: manualScheduler,
    now: () => 9999,
  });

  // Even if any stale RAF callback were somehow invoked late, none remains queued and answer stays intact
  assert.equal(queuedFrames.size, 0);
  assert.ok(cancelledFrames.length >= 1);
  assert.equal(cancelled, true);
  assert.equal(res.terminal_status, 'done');
  assert.equal(res.events_after_terminal_ignored, 1);
  assert.equal(contextPolicySeen.limit, 8192);

  const [targetRoom, otherRoom] = store.getSessions();
  const msg = targetRoom.messages[1];
  assert.equal(msg.content, 'Tarif final — 0,5% [1]');
  assert.equal(msg.failed, false);
  assert.equal(msg.isStreaming, false);
  assert.equal(msg.references.length, 1);
  assert.deepEqual(msg.suggestedThemes, ['BPHTB']);
  assert.deepEqual(msg.followUps, ['Lanjut tanya?']);
  assert.equal(targetRoom.unread, true);
  assert.equal(targetRoom.updatedAt, 9999);
  // Isolation: other room and user message untouched
  assert.equal(targetRoom.messages[0].content, 'Berapa tarif PBB?');
  assert.equal(otherRoom.messages[1].content, 'Jawaban room lain tetap utuh');

  // Error followed by late done -> stays failed, late done ignored
  const errStore = createSessionStore(makeBaseSessions());
  const errRes = await streamStateMod.consumeChatMainStream({
    reader: createReader([
      enc.encode(
        JSON.stringify({ type: 'error', text: 'Layanan AI gagal' }) +
          '\n' +
          JSON.stringify({ type: 'done', answer: 'Terlambat' }) +
          '\n',
      ),
    ]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    updateSessions: errStore.updateSessions,
  });
  assert.equal(errRes.terminal_status, 'error');
  assert.equal(errRes.events_after_terminal_ignored, 1);
  assert.equal(errStore.getSessions()[0].messages[1].failed, true);
  assert.equal(errStore.getSessions()[0].messages[1].content, 'Layanan AI gagal');
});

test('1B-1a / AC2: distinguishes manual abort (not failed) from premature EOF and idle timeout (failed)', async () => {
  const enc = new TextEncoder();

  // 1. Manual abort -> failed MUST be false (never a false failure)
  const ac = new AbortController();
  const abortStore = createSessionStore(makeBaseSessions());
  const abortRes = await streamStateMod.consumeChatMainStream({
    reader: createReader([
      enc.encode(JSON.stringify({ type: 'token', delta: 'Sebagian jawaban' }) + '\n'),
      () => {
        ac.abort();
        return new Promise(() => {});
      },
    ]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    signal: ac.signal,
    updateSessions: abortStore.updateSessions,
  });
  const abortedMsg = abortStore.getSessions()[0].messages[1];
  assert.equal(abortRes.terminal_status, 'aborted');
  assert.equal(abortedMsg.failed, false);
  assert.equal(abortedMsg.isStreaming, false);
  assert.ok(abortedMsg.content.includes('Sebagian jawaban'));
  assert.ok(abortedMsg.content.includes('Respons dihentikan oleh pengguna.'));

  // 2. Premature EOF -> failed MUST be true
  const eofStore = createSessionStore(makeBaseSessions());
  const eofRes = await streamStateMod.consumeChatMainStream({
    reader: createReader([
      enc.encode(JSON.stringify({ type: 'token', delta: 'Terpotong' }) + '\n'),
    ]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    updateSessions: eofStore.updateSessions,
  });
  const eofMsg = eofStore.getSessions()[0].messages[1];
  assert.equal(eofRes.terminal_status, 'incomplete_eof');
  assert.equal(eofMsg.failed, true);
  assert.equal(eofMsg.isStreaming, false);

  // 3. Idle timeout -> failed MUST be true
  const timeoutStore = createSessionStore(makeBaseSessions());
  const timeoutRes = await streamStateMod.consumeChatMainStream({
    reader: createReader([() => new Promise(() => {})]),
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    idleTimeoutMs: 25,
    updateSessions: timeoutStore.updateSessions,
  });
  const timeoutMsg = timeoutStore.getSessions()[0].messages[1];
  assert.equal(timeoutRes.terminal_status, 'timeout');
  assert.equal(timeoutMsg.failed, true);
  assert.equal(timeoutMsg.isStreaming, false);
});

test('1B-1a / AC1: all three production consumers (main chat, AdminTestPanel Live LLM, and qualityReplay) produce identical final answers for identical NDJSON streams', async () => {
  const enc = new TextEncoder();
  const scenarios = [
    {
      name: 'done.answer overrides partial tokens',
      makeChunks: () => [
        enc.encode(JSON.stringify({ type: 'token', delta: 'Parsial mentah [99]' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'done', answer: 'Jawaban final bersih [1]', references: [] }) + '\n'),
      ],
      expectedAnswer: 'Jawaban final bersih [1]',
    },
    {
      name: 'intentional empty string done.answer',
      makeChunks: () => [
        enc.encode(JSON.stringify({ type: 'token', delta: 'Token sementara' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'done', answer: '', references: [] })),
      ],
      expectedAnswer: '',
    },
    {
      name: 'done.answer omitted falls back to accumulated tokens',
      makeChunks: () => [
        enc.encode(JSON.stringify({ type: 'token', delta: 'Halo ' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'token', delta: 'Jakarta' }) + '\n'),
        enc.encode(JSON.stringify({ type: 'done', references: [] }) + '\n'),
      ],
      expectedAnswer: 'Halo Jakarta',
    },
    {
      name: 'done followed by spurious late error',
      makeChunks: () => [
        enc.encode(
          JSON.stringify({ type: 'token', delta: 'Awal' }) +
            '\n' +
            JSON.stringify({ type: 'done', answer: 'Final aman', references: [] }) +
            '\n' +
            JSON.stringify({ type: 'error', text: 'Spurious error after done' }),
        ),
      ],
      expectedAnswer: 'Final aman',
    },
  ];

  const scenarioFixture = createSyntheticCaseScenario();

  for (const sc of scenarios) {
    // 1. Main chat consumer (executeMainChatTurn)
    const mainStore = createSessionStore(makeBaseSessions());
    const mainOutcome = await streamStateMod.executeMainChatTurn({
      targetSessionId: 'room-target',
      assistantMsgId: 'assistant-1',
      effectiveTheme: 'PBB-P2',
      requestBody: { message: 'Tes paritas' },
      controller: new AbortController(),
      cooldownMs: 0,
      apiFetchImpl: async () => createMockStreamResponse(sc.makeChunks()),
      updateSessions: mainStore.updateSessions,
    });
    const mainAnswer = mainStore.getSessions()[0].messages[1].content;

    // 2. Replay consumer (replayCaseViaActualChat)
    const replayRes = await replayMod.replayCaseViaActualChat(
      scenarioFixture.caseItem,
      scenarioFixture.runs[0],
      {
        apiFetchImpl: async () => createMockStreamResponse(sc.makeChunks()),
        persistRun: async (run) => run,
      },
    );
    const replayAnswer = replayRes.run.final_answer;

    // 3. AdminTestPanel Uji Live LLM consumer
    const panel = loadAdminTestPanelForParity(async () => createMockStreamResponse(sc.makeChunks()));
    let tree = panel.render();
    const inputEl = panel.findElement(tree, (n) => n.type === 'input');
    inputEl.props.onChange({ target: { value: 'Pertanyaan uji paritas' } });
    tree = panel.render();
    const formEl = panel.findElement(tree, (n) => n.type === 'form');
    await formEl.props.onSubmit({ preventDefault() {} });
    const liveState = panel.getStates().find((s) => s && typeof s === 'object' && 'question' in s && 'answer' in s);
    const adminAnswer = liveState.answer;

    assert.equal(mainOutcome.completed, true, sc.name);
    assert.equal(replayRes.run.terminal_status, 'done', sc.name);
    assert.equal(mainAnswer, sc.expectedAnswer, `main chat: ${sc.name}`);
    assert.equal(replayAnswer, sc.expectedAnswer, `replay: ${sc.name}`);
    assert.equal(adminAnswer, sc.expectedAnswer, `AdminTestPanel: ${sc.name}`);
  }
});

test('1B-1a / AC2: executeMainChatTurn covers pre-stream abort, in-flight abort, 409 context limit, HTTP 503/400, and finally cleanup/sync', async () => {
  const enc = new TextEncoder();

  // 1. Abort during cooldown before apiFetch is ever called -> failed: false, "Respons dihentikan oleh pengguna."
  let fetchCalled = false;
  let released = false;
  let syncedRef = null;
  const acCooldown = new AbortController();
  const storeCooldown = createSessionStore(makeBaseSessions());
  const cooldownPromise = streamStateMod.executeMainChatTurn({
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    requestBody: { message: 'Halo' },
    controller: acCooldown,
    cooldownMs: 200,
    apiFetchImpl: async () => {
      fetchCalled = true;
      return createMockStreamResponse([]);
    },
    updateSessions: storeCooldown.updateSessions,
    onReleaseController: () => { released = true; },
    onSyncSessionsRef: (next) => { syncedRef = next; },
  });
  acCooldown.abort();
  const cooldownOutcome = await cooldownPromise;
  const cooldownMsg = storeCooldown.getSessions()[0].messages[1];
  assert.equal(fetchCalled, false);
  assert.equal(released, true);
  assert.ok(Array.isArray(syncedRef));
  assert.equal(cooldownOutcome.aborted, true);
  assert.equal(cooldownOutcome.streamHandled, false);
  assert.equal(cooldownMsg.failed, false);
  assert.equal(cooldownMsg.isStreaming, false);
  assert.equal(cooldownMsg.content, 'Respons dihentikan oleh pengguna.');

  // 2. Abort while apiFetch is in flight (throws AbortError) -> failed: false, not a false failure
  const acFetch = new AbortController();
  const storeFetchAbort = createSessionStore(makeBaseSessions());
  const fetchAbortOutcome = await streamStateMod.executeMainChatTurn({
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    requestBody: { message: 'Halo' },
    controller: acFetch,
    cooldownMs: 0,
    apiFetchImpl: async () => {
      acFetch.abort();
      throw new DOMException('Dibatalkan', 'AbortError');
    },
    updateSessions: storeFetchAbort.updateSessions,
  });
  const fetchAbortMsg = storeFetchAbort.getSessions()[0].messages[1];
  assert.equal(fetchAbortOutcome.aborted, true);
  assert.equal(fetchAbortMsg.failed, false);
  assert.equal(fetchAbortMsg.content, 'Respons dihentikan oleh pengguna.');

  // 3. HTTP 409 room_context_limit -> updates policy, marks contextLimitReached, failed: true
  let seenPolicy = null;
  let seenLimitBudget = null;
  const store409 = createSessionStore(makeBaseSessions());
  const outcome409 = await streamStateMod.executeMainChatTurn({
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    requestBody: { message: 'Halo' },
    controller: new AbortController(),
    cooldownMs: 0,
    apiFetchImpl: async () => ({
      ok: false,
      status: 409,
      body: null,
      async json() {
        return {
          detail: {
            code: 'room_context_limit',
            message: 'Batas konteks tercapai.',
            context_policy: { limit: 8192, systemReserve: 1200, sourceReserve: 2600, replyReserve: 1400, roomBudget: 6792, estimated: true },
          },
        };
      },
    }),
    updateSessions: store409.updateSessions,
    onContextPolicy: (p) => { seenPolicy = p; },
    onContextLimitReached: (b) => { seenLimitBudget = b; },
  });
  assert.equal(outcome409.completed, false);
  assert.equal(outcome409.aborted, false);
  assert.equal(seenPolicy.roomBudget, 6792);
  assert.equal(seenLimitBudget, 6792);
  assert.equal(store409.getSessions()[0].messages[1].failed, true);
  assert.equal(store409.getSessions()[0].messages[1].content, 'Batas konteks tercapai.');

  // 4. HTTP 503 non-OK -> failed: true with user-safe busy message
  const store503 = createSessionStore(makeBaseSessions());
  await streamStateMod.executeMainChatTurn({
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    requestBody: { message: 'Halo' },
    controller: new AbortController(),
    cooldownMs: 0,
    apiFetchImpl: async () => ({ ok: false, status: 503, body: null, async json() { return {}; } }),
    updateSessions: store503.updateSessions,
  });
  assert.equal(store503.getSessions()[0].messages[1].failed, true);
  assert.equal(store503.getSessions()[0].messages[1].content, 'Layanan sedang sibuk. Coba lagi sebentar.');

  // 5. Completed stream (`streamHandled = true`) -> finally skips fallback overwrite and syncs ref cleanly
  let doneSynced = null;
  const storeDone = createSessionStore(makeBaseSessions());
  const doneOutcome = await streamStateMod.executeMainChatTurn({
    targetSessionId: 'room-target',
    assistantMsgId: 'assistant-1',
    effectiveTheme: 'PBB-P2',
    requestBody: { message: 'Halo' },
    controller: new AbortController(),
    cooldownMs: 0,
    apiFetchImpl: async () =>
      createMockStreamResponse([
        enc.encode(JSON.stringify({ type: 'done', answer: '', references: [] })),
      ]),
    updateSessions: storeDone.updateSessions,
    onSyncSessionsRef: (next) => { doneSynced = next; },
  });
  assert.equal(doneOutcome.completed, true);
  assert.equal(doneOutcome.streamHandled, true);
  assert.equal(storeDone.getSessions()[0].messages[1].content, '');
  assert.equal(storeDone.getSessions()[0].messages[1].failed, false);
  assert.equal(doneSynced[0].messages[1].content, '');
});
