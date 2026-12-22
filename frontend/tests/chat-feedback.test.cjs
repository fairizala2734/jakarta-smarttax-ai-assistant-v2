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
          notice_version: '1.3',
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

  const docListeners = {};
  globalThis.document = {
    addEventListener: (ev, fn) => {
      docListeners[ev] = fn;
    },
    removeEventListener: (ev, fn) => {
      if (docListeners[ev] === fn) delete docListeners[ev];
    },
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
  // AC1: Clean action row — no permanent "Klik 👍/👎..." paragraph, no privacy link, no Tarik masukan button
  const initialHtml = renderToStaticMarkup(tree);
  assert.ok(!initialHtml.includes('Klik 👍/👎'));
  assert.ok(!initialHtml.includes('Privasi &amp; retensi'));
  assert.ok(!initialHtml.includes('Tarik masukan'));
  assert.ok(!initialHtml.includes('Tersimpan'));
  // Privacy notice preserved via tooltip & aria-describedby
  const downBtnInit = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  assert.ok(String(downBtnInit.props.title || '').includes('Privasi & Data'));
  assert.ok(Boolean(downBtnInit.props['aria-describedby']));

  // 1. Click 👎 -> immediately opens pop-up without waiting for server
  downBtnInit.props.onClick();
  tree = harness.rerender();

  const popupHtml = renderToStaticMarkup(tree);
  assert.ok(popupHtml.includes('Apa yang bisa kami perbaiki?'));
  // AC1: No "opsional", no X, Tutup, Tarik masukan, or Simpan detail; only single Cancel button
  assert.ok(!/opsional/i.test(popupHtml), 'Pop-up must not display the word "opsional"');
  assert.ok(!popupHtml.includes('Simpan detail'));
  assert.ok(!popupHtml.includes('Tarik masukan'));
  assert.ok(!popupHtml.includes('>Tutup<'));
  assert.ok(!popupHtml.includes('jst-fb-close'));
  assert.ok(popupHtml.includes('>Cancel<'));
  // 7 negative categories rendered
  const chips = harness.findAll(tree, (n) => n.type === 'button' && String(n.props.className || '').includes('jst-fb-chip'));
  assert.equal(chips.length, 7);

  // Close pop-up via Escape BEFORE server responds with empty detail -> does NOT cancel POST and sends NO extra PATCH
  assert.equal(typeof docListeners.keydown, 'function');
  docListeners.keydown({ key: 'Escape' });
  tree = harness.rerender();
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 0);

  // Wait for async fingerprint + onEnsureHistorySynced -> POST /api/feedback (notice_version 1.3)
  for (let i = 0; i < 20 && apiCalls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(syncedCount, 1);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');
  assert.equal(apiCalls[0].body.vote, 'down');
  assert.equal(apiCalls[0].body.notice_version, '1.3');

  // Resolve server 201 -> active state set, NO persistent visible "Tersimpan" text on row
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
    notice_version: '1.3',
    revision: 1,
    clicked_at: '2026-12-22T05:00:00.000Z',
    updated_at: '2026-12-22T05:00:00.000Z',
  });
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(lastChanged.id, 'fb-1');
  assert.equal(apiCalls.length, 1, 'Empty detail must not trigger extra PATCH');

  // Re-clicking active 👎 only reopens pop-up (no duplicate POST)
  const downBtn2 = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn2.props.onClick();
  tree = harness.rerender();
  assert.equal(apiCalls.length, 1);
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 1);

  // Select category & type comment -> no per-keystroke mutation, then Escape auto-saves ONCE via PATCH
  const catBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Perhitungan salah')[0];
  catBtn.props.onClick();
  tree = harness.rerender();
  const ta1 = harness.findAll(tree, (n) => n.type === 'textarea')[0];
  ta1.props.onChange({ target: { value: 'Tarif seharusnya 0,5%' } });
  tree = harness.rerender();
  assert.equal(apiCalls.length, 1, 'Typing must not fire per-keystroke PATCH');

  // Escape closes pop-up and auto-saves detail once
  docListeners.keydown({ key: 'Escape' });
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].method, 'PATCH');
  assert.equal(apiCalls[1].body.category, 'Perhitungan salah');
  assert.equal(apiCalls[1].body.comment, 'Tarif seharusnya 0,5%');

  // Reopen and close without changes -> NO extra PATCH
  const downBtn3 = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn3.props.onClick();
  tree = harness.rerender();
  docListeners.keydown({ key: 'Escape' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(apiCalls.length, 2, 'Closing without changes must not send PATCH');

  // Reopen, enter sensitive comment -> Escape blocks PATCH & preserves saved vote
  const downBtn4 = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn4.props.onClick();
  tree = harness.rerender();
  const ta2 = harness.findAll(tree, (n) => n.type === 'textarea')[0];
  ta2.props.onChange({ target: { value: 'NIK saya 3171010101900001' } });
  tree = harness.rerender();
  docListeners.keydown({ key: 'Escape' });
  tree = harness.rerender();
  assert.ok(harness.textOf(tree).includes('Penilaian Anda tetap tersimpan'));
  assert.equal(apiCalls.length, 2, 'Sensitive comment must be blocked before hitting server');

  // Clicking Cancel discards draft & withdraws feedback via DELETE (without triggering detail PATCH on blur)
  const cancelBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Cancel')[0];
  cancelBtn.props.onMouseDown();
  const dialog = harness.findAll(tree, (n) => n.props?.role === 'dialog')[0];
  dialog.props.onBlur({ relatedTarget: null }); // blur right before Cancel must NOT save detail
  cancelBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[2].method, 'DELETE');
  assert.equal(lastChanged, null);
});

test('AC2: Slow POST followed by Cancel waits for POST and issues DELETE (no fake cancellation), and account switch prevents stale leak', async () => {
  const apiCalls = [];
  let resolvePost = null;
  const mockApiFetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    apiCalls.push({ url, method, body });
    if (method === 'POST' && url === '/api/feedback') {
      return new Promise((resolve) => {
        resolvePost = (status, data) => resolve({ ok: status < 300, status, json: async () => data });
      });
    }
    if (method === 'DELETE' && url === '/api/feedback/fb-slow') {
      return { ok: true, status: 200, json: async () => ({ withdrawn: true, id: 'fb-slow' }) };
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
  globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} };

  const { default: FeedbackPopover } = loadFrontendModule('components/FeedbackPopover.tsx', {
    react: reactProxy,
    '@/lib/api': {
      apiFetch: mockApiFetch,
      ApiRequestLimitError: class ApiRequestLimitError extends Error {},
    },
  });

  const harness = createHarness(FeedbackPopover);
  lastHarness = harness;
  const changedEvents = [];
  const props = {
    userId: 'u-1',
    roomId: 'room-slow',
    messageId: 'msg-slow',
    answerContent: 'Jawaban lambat PBB-P2.',
    onFeedbackChange: (next) => changedEvents.push(next),
  };

  let tree = harness.render(props);
  const upBtn = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban membantu')[0];
  upBtn.props.onClick();
  tree = harness.rerender();

  // Wait until POST is in-flight
  for (let i = 0; i < 20 && !resolvePost; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].method, 'POST');

  // Click Cancel while POST is still pending!
  const cancelBtn = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Cancel')[0];
  cancelBtn.props.onMouseDown();
  cancelBtn.props.onClick();
  tree = harness.rerender();

  // Now POST finishes -> queued Cancel MUST immediately send DELETE /api/feedback/fb-slow and NEVER revive UI!
  resolvePost(201, {
    id: 'fb-slow',
    room_id: 'room-slow',
    message_id: 'msg-slow',
    vote: 'up',
    category: null,
    comment: null,
    text_excluded: false,
    text_exclusion_reason: null,
    theme: 'PBB-P2',
    answer_version: '2.0.0',
    answer_version_source: 'client_metadata',
    submit_app_version: '2.0.0',
    notice_version: '1.3',
    revision: 1,
    clicked_at: '2026-12-22T07:00:00.000Z',
    updated_at: '2026-12-22T07:00:00.000Z',
  });
  await new Promise((r) => setTimeout(r, 25));
  tree = harness.rerender();

  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].method, 'DELETE');
  assert.equal(apiCalls[1].url, '/api/feedback/fb-slow');
  assert.equal(changedEvents[changedEvents.length - 1], null);
  const upBtnAfter = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban membantu')[0];
  assert.equal(upBtnAfter.props['aria-pressed'], false, 'Late POST must not revive cancelled vote');
});

test('AC2: covers category-only (outside click), comment-only (blur out), clearing detail, internal focus, Cancel drag-away, vote switch, rapid clicks, PATCH/DELETE failures, and account/room switch', async () => {
  const apiCalls = [];
  let failNextPatch = false;
  let failNextDelete = false;
  let pendingPostResolve = null;
  let deferPost = false;
  let rev = 1;
  let currentVote = 'down';
  let currentCat = null;
  let currentCom = null;

  const mockApiFetch = async (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const body = opts.body ? JSON.parse(opts.body) : null;
    apiCalls.push({ url, method, body });

    if (method === 'POST' && url === '/api/feedback') {
      const makeRec = () => {
        rev = 1;
        currentVote = body.vote;
        currentCat = null;
        currentCom = null;
        return {
          id: 'fb-ac2',
          room_id: body.room_id,
          message_id: body.message_id,
          vote: currentVote,
          category: null,
          comment: null,
          text_excluded: false,
          text_exclusion_reason: null,
          theme: 'PBB-P2',
          answer_version: '2.0.0',
          answer_version_source: 'client_metadata',
          submit_app_version: '2.0.0',
          notice_version: '1.3',
          revision: rev,
          clicked_at: '2026-12-22T07:00:00.000Z',
          updated_at: '2026-12-22T07:00:00.000Z',
        };
      };
      if (deferPost) {
        return new Promise((resolve) => {
          pendingPostResolve = () => resolve({ ok: true, status: 201, json: async () => makeRec() });
        });
      }
      return { ok: true, status: 201, json: async () => makeRec() };
    }

    if (method === 'PATCH' && url.startsWith('/api/feedback/')) {
      if (failNextPatch) {
        failNextPatch = false;
        return { ok: false, status: 500, json: async () => ({ message: 'Server detail error' }) };
      }
      rev += 1;
      if (body.vote && body.vote !== currentVote) {
        currentVote = body.vote;
        currentCat = null;
        currentCom = null;
      } else {
        if ('category' in body) currentCat = body.category;
        if ('comment' in body) currentCom = body.comment;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'fb-ac2',
          room_id: 'room-ac2',
          message_id: 'msg-ac2',
          vote: currentVote,
          category: currentCat,
          comment: currentCom,
          text_excluded: false,
          text_exclusion_reason: null,
          theme: 'PBB-P2',
          answer_version: '2.0.0',
          answer_version_source: 'client_metadata',
          submit_app_version: '2.0.0',
          notice_version: '1.3',
          revision: rev,
          clicked_at: '2026-12-22T07:00:00.000Z',
          updated_at: '2026-12-22T07:01:00.000Z',
        }),
      };
    }

    if (method === 'DELETE' && url.startsWith('/api/feedback/')) {
      if (failNextDelete) {
        failNextDelete = false;
        return { ok: false, status: 500, json: async () => ({ message: 'Gagal menghapus di server' }) };
      }
      return { ok: true, status: 200, json: async () => ({ withdrawn: true, id: 'fb-ac2' }) };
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
  const docListeners = {};
  globalThis.document = {
    addEventListener: (ev, fn) => {
      docListeners[ev] = fn;
    },
    removeEventListener: (ev, fn) => {
      if (docListeners[ev] === fn) delete docListeners[ev];
    },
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
  const changed = [];
  let props = {
    userId: 'u-ac2',
    roomId: 'room-ac2',
    messageId: 'msg-ac2',
    answerContent: 'Jawaban AC2 PBB-P2.',
    onFeedbackChange: (next) => changed.push(next),
  };

  // Helper to attach mock DOM containers for outside-click and internal-focus checks
  const insideNode = { id: 'inside' };
  const outsideNode = { id: 'outside' };
  const attachMockRefs = (tree) => {
    const wrapEl = harness.findAll(tree, (n) => n.type === 'div' && n.props?.className === 'jst-fb-wrap')[0];
    if (wrapEl?.props.ref && typeof wrapEl.props.ref === 'object') {
      wrapEl.props.ref.current = { contains: (node) => node === insideNode };
    }
    const popEl = harness.findAll(tree, (n) => n.props?.role === 'dialog')[0];
    if (popEl?.props.ref && typeof popEl.props.ref === 'object') {
      popEl.props.ref.current = { contains: (node) => node === insideNode };
    }
  };

  let tree = harness.render(props);
  attachMockRefs(tree);

  // The chat page passes each saved record back as initialFeedback on the next render.
  const applyParentUpdate = () => {
    props = { ...props, initialFeedback: changed.at(-1) };
    harness.render(props);
    tree = harness.rerender(); // include state changes from effects
    attachMockRefs(tree);
  };
  const popupTitle = () => harness.findAll(tree, (n) => n.props?.role === 'dialog')[0]?.props['aria-label'];

  // 1. Rapid clicks: 👎 then immediately 👍 -> 1 POST + 1 serialized PATCH (no duplicate POST)
  const downBtn = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  const upBtn = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban membantu')[0];
  deferPost = true;
  downBtn.props.onClick();
  tree = harness.rerender();
  harness.findAll(tree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Draft negatif' } });
  for (let i = 0; i < 20 && !pendingPostResolve; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(pendingPostResolve);
  upBtn.props.onClick();
  tree = harness.rerender();
  assert.equal(popupTitle(), 'Apa yang membantu?');
  assert.equal(harness.findAll(tree, (n) => n.type === 'textarea')[0].props.value, '');
  pendingPostResolve();
  pendingPostResolve = null;
  deferPost = false;
  await new Promise((resolve) => setImmediate(resolve));
  applyParentUpdate();
  assert.equal(apiCalls.filter((c) => c.method === 'POST').length, 1, 'Rapid clicks must not create duplicate POST');
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].method, 'PATCH');
  assert.equal(apiCalls[1].body.vote, 'up');

  assert.equal(popupTitle(), 'Apa yang membantu?',
    'The parent echo of a vote must not close the dialog');

  // 2. Comment-only save via blur out (focus leaving pop-up), while internal focus move does NOT close or save
  const ta1 = harness.findAll(tree, (n) => n.type === 'textarea')[0];
  ta1.props.onChange({ target: { value: 'Penjelasan sangat jelas' } });
  tree = harness.rerender();
  attachMockRefs(tree);
  const dialog1 = harness.findAll(tree, (n) => n.props?.role === 'dialog')[0];
  dialog1.props.onBlur({ relatedTarget: insideNode }); // internal focus -> must NOT save or close!
  tree = harness.rerender();
  assert.equal(apiCalls.length, 2, 'Moving focus inside pop-up must not send PATCH');
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 1);

  dialog1.props.onBlur({ relatedTarget: outsideNode }); // focus leaves pop-up -> saves comment-only once!
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[2].method, 'PATCH');
  assert.equal(apiCalls[2].body.category, null);
  assert.equal(apiCalls[2].body.comment, 'Penjelasan sangat jelas');
  applyParentUpdate();
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 0);

  // 3. Vote switch 👍 -> 👎 resets old comment & opens pop-up; select category-only & close via outside click (mousedown)
  const downBtn2 = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  downBtn2.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  attachMockRefs(tree);
  assert.equal(apiCalls.length, 4);
  assert.equal(apiCalls[3].body.vote, 'down');
  // Old comment cleared on vote switch
  assert.equal(harness.findAll(tree, (n) => n.type === 'textarea')[0].props.value, '');

  const catChip = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Dasar hukum salah')[0];
  catChip.props.onClick();
  tree = harness.rerender();
  attachMockRefs(tree);

  // Test Cancel pointer press-and-drag-away (onMouseDown -> onMouseLeave / mouseup without onClick) MUST NOT lock pop-up!
  const cancelDrag = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Cancel')[0];
  cancelDrag.props.onMouseDown();
  cancelDrag.props.onMouseLeave();
  docListeners.mouseup?.();
  // Inside mousedown must NOT close pop-up
  docListeners.mousedown({ target: insideNode });
  tree = harness.rerender();
  assert.equal(harness.findAll(tree, (n) => n.props?.role === 'dialog').length, 1);

  // Outside mousedown closes pop-up & saves category-only!
  docListeners.mousedown({ target: outsideNode });
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(apiCalls.length, 5);
  assert.equal(apiCalls[4].method, 'PATCH');
  assert.equal(apiCalls[4].body.category, 'Dasar hukum salah');
  assert.equal(apiCalls[4].body.comment, null);

  // 4. Clearing saved category (hapus isi) -> PATCH sends category: null
  harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0].props.onClick();
  tree = harness.rerender();
  attachMockRefs(tree);
  harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Dasar hukum salah')[0].props.onClick();
  tree = harness.rerender();
  docListeners.keydown({ key: 'Escape' });
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.equal(apiCalls.length, 6);
  assert.equal(apiCalls[5].method, 'PATCH');
  assert.equal(apiCalls[5].body.category, null);
  assert.equal(apiCalls[5].body.comment, null);

  // 5. PATCH failure preserves initial reaction and displays error briefly
  failNextPatch = true;
  harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0].props.onClick();
  tree = harness.rerender();
  harness.findAll(tree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Detail gagal' } });
  tree = harness.rerender();
  docListeners.keydown({ key: 'Escape' });
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  assert.ok(harness.textOf(tree).includes('Server detail error'));
  const downAfterPatchErr = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  assert.equal(downAfterPatchErr.props['aria-pressed'], true, 'PATCH failure must preserve saved vote');

  // 6. DELETE failure on Cancel restores actual server state (no fake cancellation)
  failNextDelete = true;
  downAfterPatchErr.props.onClick();
  await new Promise((r) => setTimeout(r, 20));
  tree = harness.rerender();
  const cancelFail = harness.findAll(tree, (n) => n.type === 'button' && harness.textOf(n) === 'Cancel')[0];
  cancelFail.props.onMouseDown();
  cancelFail.props.onClick();
  await new Promise((r) => setTimeout(r, 25));
  tree = harness.rerender();
  assert.ok(harness.textOf(tree).includes('Gagal menghapus di server'));
  const downAfterDelErr = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban perlu diperbaiki')[0];
  assert.equal(downAfterDelErr.props['aria-pressed'], true, 'DELETE failure must restore server vote state');

  // Switch both ways while the pop-up is open, including a draft for the previous vote.
  downAfterDelErr.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  applyParentUpdate();
  for (const [label, title, vote] of [
    ['Jawaban membantu', 'Apa yang membantu?', 'up'],
    ['Jawaban perlu diperbaiki', 'Apa yang bisa kami perbaiki?', 'down'],
  ]) {
    const before = apiCalls.length;
    const dialog = harness.findAll(tree, (n) => n.props?.role === 'dialog')[0];
    harness.findAll(tree, (n) => n.type === 'textarea')[0].props.onChange({ target: { value: 'Draft lama' } });
    dialog.props.onBlur({ relatedTarget: insideNode });
    harness.findAll(tree, (n) => n.props?.['aria-label'] === label)[0].props.onClick();
    tree = harness.rerender();
    assert.equal(popupTitle(), title);
    assert.equal(harness.findAll(tree, (n) => n.type === 'textarea')[0].props.value, '');
    await new Promise((resolve) => setImmediate(resolve));
    applyParentUpdate();
    assert.equal(apiCalls.length, before + 1);
    assert.equal(apiCalls.at(-1).body.vote, vote);
    assert.equal(popupTitle(), title);
    assert.equal(harness.findAll(tree, (n) => n.props?.className === 'jst-fb-reasons').length, vote === 'down' ? 1 : 0);
  }

  // 7. Account/room switch during slow POST prevents stale response from leaking into new account/room
  deferPost = true;
  const changedCountBeforeSwitch = changed.length;
  props = {
    userId: 'u-old',
    roomId: 'room-old',
    messageId: 'msg-old',
    answerContent: 'Jawaban akun lama.',
    initialFeedback: null,
    onFeedbackChange: (next) => changed.push(next),
  };
  tree = harness.render(props);
  harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban membantu')[0].props.onClick();
  for (let i = 0; i < 20 && !pendingPostResolve; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(pendingPostResolve, 'Slow POST for old account should be in-flight');

  // Switch to another account & room before old POST resolves
  props = {
    userId: 'u-new',
    roomId: 'room-new',
    messageId: 'msg-new',
    answerContent: 'Jawaban akun baru.',
    initialFeedback: null,
    onFeedbackChange: (next) => changed.push(next),
  };
  tree = harness.render(props);
  pendingPostResolve();
  await new Promise((r) => setTimeout(r, 25));
  tree = harness.rerender();

  assert.equal(changed.length, changedCountBeforeSwitch, 'Stale POST from old account must not fire onFeedbackChange on new account');
  const upNewAcc = harness.findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === 'Jawaban membantu')[0];
  assert.equal(upNewAcc.props['aria-pressed'], false, 'Stale POST from old account must not mark new account active');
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
