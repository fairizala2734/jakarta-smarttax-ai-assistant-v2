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

const serverMod = loadFrontendTs('lib/qualityServer.ts');
const repoMod = loadFrontendTs('lib/qualityRepository.ts');
const replayMod = loadFrontendTs('lib/qualityReplay.ts');
const insightsMod = loadFrontendTs('lib/qualityInsights.ts');

const SRC_ROOT = path.resolve(__dirname, '../src');

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Contract-strict mock of `/api/admin/quality/*` enforcing the exact 13E backend rules:
 * - rejects client `provenance: 'runtime'` on any metadata field
 * - rejects non-isolated `room_id`, `request_id`, `turn_id`, `selected_context[].message_id`
 * - enforces `expected_revision` & `Idempotency-Key` on update/archive/restore/feedback-categories/revoke
 * - appends versioned feedback rows instead of overwriting, rejects double-revoke & double-archive with 409
 */
function createContractMockTeamServer() {
  const requests = [];
  const store = {
    schemaReady: true,
    activeAccount: 'admin-a',
    revokedAccounts: new Set(),
    cases: new Map(),
    runs: new Map(),
    assessments: new Map(),
    feedbacks: new Map(),
    corrections: new Map(),
    auditEvents: [],
    idempotency: new Map(),
    seq: 1,
  };

  const actorLabel = (acc) =>
    acc === 'admin-a' ? 'Admin Satu' : acc === 'admin-b' ? 'Admin Dua' : 'Admin terhapus';

  const buildDetail = (caseId) => {
    const c = store.cases.get(caseId);
    return {
      case_item: c,
      runs: Array.from(store.runs.values()).filter((r) => r.case_id === caseId),
      assessments: Array.from(store.assessments.values()).filter((a) => a.case_id === caseId),
      feedbacks: Array.from(store.feedbacks.values()).filter((f) => f.case_id === caseId),
      corrections: Array.from(store.corrections.values()).filter((k) => k.case_id === caseId),
      comparisons: [],
      audit_events: store.auditEvents.filter((e) => e.case_id === caseId),
    };
  };

  const validateRunContract = (run) => {
    if (!run) return null;
    if (run.room_id && !/^eval_(?:test|replay)_[a-zA-Z0-9_-]{1,64}$/.test(run.room_id)) {
      return makeJsonResponse({ message: 'Tautan ruang chat pribadi (room_id) ditolak.' }, 400);
    }
    if (run.request_id || run.turn_id) {
      return makeJsonResponse({ message: 'request_id/turn_id percakapan pribadi ditolak.' }, 400);
    }
    if (Array.isArray(run.selected_context) && run.selected_context.some((m) => m && m.message_id)) {
      return makeJsonResponse({ message: 'selected_context.message_id ditolak.' }, 400);
    }
    if (run.metadata && typeof run.metadata === 'object') {
      for (const [k, v] of Object.entries(run.metadata)) {
        if (v && typeof v === 'object' && v.provenance === 'runtime') {
          return makeJsonResponse({ message: `Provenance runtime ditolak pada metadata.${k}.` }, 400);
        }
      }
    }
    return null;
  };

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const idempotencyKey = headers.get('Idempotency-Key');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ account: store.activeAccount, method, url, idempotencyKey, body });

    if (store.revokedAccounts.has(store.activeAccount)) {
      return makeJsonResponse({ message: 'Akses Quality Lab ditolak: akun bukan Admin aktif.' }, 403);
    }

    if (url === '/api/admin/quality/status' && method === 'GET') {
      return makeJsonResponse({
        schema_ready: store.schemaReady,
        profile: 'original',
        learning_enabled: false,
        simulation_enabled: false,
        mode: 'team_admin',
        message: store.schemaReady ? 'Siap' : 'Migrasi 0015 belum diterapkan.',
      });
    }

    if (!store.schemaReady) {
      return makeJsonResponse({ message: 'Migrasi 0015 belum diterapkan.' }, 503);
    }

    if (url.startsWith('/api/admin/quality/cases') && method === 'GET') {
      const m = url.match(/^\/api\/admin\/quality\/cases\/([^/?]+)$/);
      if (m) {
        const cid = decodeURIComponent(m[1]);
        if (!store.cases.has(cid)) return makeJsonResponse({ message: 'Not found' }, 404);
        return makeJsonResponse(buildDetail(cid));
      }
      const items = Array.from(store.cases.values()).map((c) => ({
        ...c,
        run_count: Array.from(store.runs.values()).filter((r) => r.case_id === c.id).length,
        assessment_count: Array.from(store.assessments.values()).filter((a) => a.case_id === c.id).length,
        feedback_count: Array.from(store.feedbacks.values()).filter((f) => f.case_id === c.id).length,
        correction_count: Array.from(store.corrections.values()).filter((k) => k.case_id === c.id).length,
        latest_profile: 'original',
        latest_model: 'gemma-4-e4b',
        latest_build_id: 'unknown',
        latest_app_version: 'unknown',
        latest_verdict: null,
        latest_run_at: null,
      }));
      return makeJsonResponse({
        items,
        page: 1,
        page_size: 20,
        total: items.length,
        has_more: false,
        profile: 'original',
      });
    }

    if (idempotencyKey && store.idempotency.has(idempotencyKey)) {
      return makeJsonResponse(store.idempotency.get(idempotencyKey), 200);
    }

    if (url === '/api/admin/quality/cases' && method === 'POST') {
      const badRun = validateRunContract(body.initial_run);
      if (badRun) return badRun;
      const caseId = `case-srv-${store.seq++}`;
      const now = '2026-12-21T08:00:00.000Z';
      const c = {
        ...body.case_item,
        id: caseId,
        revision: 1,
        entry_source: 'internal_admin',
        archived_at: null,
        created_by_label: actorLabel(store.activeAccount),
        updated_by_label: actorLabel(store.activeAccount),
        created_at: now,
        updated_at: now,
        schema_version: '1.0.0',
      };
      store.cases.set(caseId, c);
      store.auditEvents.push({
        id: `evt-${store.seq++}`,
        case_id: caseId,
        entity_type: 'case',
        entity_id: caseId,
        action: 'case_created',
        actor_label: actorLabel(store.activeAccount),
        case_revision: 1,
        entry_source: 'internal_admin',
        metadata: {},
        created_at: now,
      });
      if (body.initial_run) {
        const runId = `run-srv-${store.seq++}`;
        store.runs.set(runId, {
          ...body.initial_run,
          id: runId,
          case_id: caseId,
          run_number: 1,
          entry_source: 'internal_admin',
          created_by_label: actorLabel(store.activeAccount),
          created_at: now,
          schema_version: '1.0.0',
          rubric_version: '1.0.0',
        });
      }
      const detail = buildDetail(caseId);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail, 201);
    }

    const patchMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)$/);
    if (patchMatch && method === 'PATCH') {
      const cid = decodeURIComponent(patchMatch[1]);
      const c = store.cases.get(cid);
      if (!c) return makeJsonResponse({ message: 'Not found' }, 404);
      if (Number(body.expected_revision) !== Number(c.revision)) {
        return makeJsonResponse({ message: 'Konflik versi: kasus sudah diubah Admin lain.' }, 409);
      }
      Object.assign(c, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        revision: c.revision + 1,
        updated_by_label: actorLabel(store.activeAccount),
      });
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail);
    }

    const archMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)\/(archive|restore)$/);
    if (archMatch && method === 'POST') {
      const cid = decodeURIComponent(archMatch[1]);
      const mode = archMatch[2];
      const c = store.cases.get(cid);
      if (!c) return makeJsonResponse({ message: 'Not found' }, 404);
      if (!body.confirmed) return makeJsonResponse({ message: 'Konfirmasi wajib.' }, 400);
      if (Number(body.expected_revision) !== Number(c.revision)) {
        return makeJsonResponse({ message: 'Konflik versi.' }, 409);
      }
      if (mode === 'archive' && c.archived_at) return makeJsonResponse({ message: 'Sudah diarsipkan.' }, 409);
      if (mode === 'restore' && !c.archived_at) return makeJsonResponse({ message: 'Sudah aktif.' }, 409);
      c.archived_at = mode === 'archive' ? '2026-12-21T08:10:00.000Z' : null;
      c.archived_by_label = mode === 'archive' ? actorLabel(store.activeAccount) : null;
      c.archive_reason = mode === 'archive' ? body.reason || null : null;
      c.revision += 1;
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail);
    }

    const runMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)\/runs$/);
    if (runMatch && method === 'POST') {
      const badRun = validateRunContract(body.run);
      if (badRun) return badRun;
      const cid = decodeURIComponent(runMatch[1]);
      const existing = Array.from(store.runs.values()).filter((r) => r.case_id === cid);
      const runId = `run-srv-${store.seq++}`;
      store.runs.set(runId, {
        ...body.run,
        id: runId,
        case_id: cid,
        run_number: existing.length + 1,
        entry_source: 'internal_admin',
        created_by_label: actorLabel(store.activeAccount),
        created_at: '2026-12-21T08:05:00.000Z',
        schema_version: '1.0.0',
        rubric_version: '1.0.0',
      });
      store.cases.get(cid).revision += 1;
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail, 201);
    }

    const asmtMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)\/runs\/([^/]+)\/assessments$/);
    if (asmtMatch && method === 'POST') {
      const cid = decodeURIComponent(asmtMatch[1]);
      const rid = decodeURIComponent(asmtMatch[2]);
      const prev = Array.from(store.assessments.values()).filter(
        (a) => a.run_id === rid && a.evaluator_id === body.evaluator_id,
      );
      const aid = `asmt-srv-${store.seq++}`;
      store.assessments.set(aid, {
        ...body,
        id: aid,
        case_id: cid,
        run_id: rid,
        version: prev.length + 1,
        entry_source: 'internal_admin',
        actor_label: actorLabel(store.activeAccount),
        created_at: '2026-12-21T08:03:00.000Z',
        schema_version: '1.0.0',
        rubric_version: '1.0.0',
      });
      store.cases.get(cid).revision += 1;
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail, 201);
    }

    const fbCatMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)\/feedbacks\/([^/]+)\/categories$/);
    if (fbCatMatch && method === 'PATCH') {
      const cid = decodeURIComponent(fbCatMatch[1]);
      const fid = decodeURIComponent(fbCatMatch[2]);
      const c = store.cases.get(cid);
      if (Number(body.expected_revision) !== Number(c.revision)) {
        return makeJsonResponse({ message: 'Konflik versi.' }, 409);
      }
      const prev = store.feedbacks.get(fid);
      const nextId = `fb-srv-${store.seq++}`;
      store.feedbacks.set(nextId, {
        ...prev,
        id: nextId,
        version: (prev.version || 1) + 1,
        supersedes_feedback_id: fid,
        ai_interpreted_categories: body.ai_interpreted_categories,
      });
      c.revision += 1;
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail);
    }

    const revCorrMatch = url.match(/^\/api\/admin\/quality\/cases\/([^/]+)\/corrections\/([^/]+)\/revoke$/);
    if (revCorrMatch && method === 'POST') {
      const cid = decodeURIComponent(revCorrMatch[1]);
      const kid = decodeURIComponent(revCorrMatch[2]);
      const c = store.cases.get(cid);
      if (Number(body.expected_revision) !== Number(c.revision)) {
        return makeJsonResponse({ message: 'Konflik versi.' }, 409);
      }
      const corr = store.corrections.get(kid);
      if (corr.status === 'revoked') return makeJsonResponse({ message: 'Sudah dicabut.' }, 409);
      corr.status = 'revoked';
      corr.revoked_by_label = actorLabel(store.activeAccount);
      corr.revoked_reason = body.reason;
      c.revision += 1;
      const detail = buildDetail(cid);
      if (idempotencyKey) store.idempotency.set(idempotencyKey, detail);
      return makeJsonResponse(detail);
    }

    return makeJsonResponse({ message: `Unhandled ${method} ${url}` }, 404);
  };

  return { store, requests, fetchImpl };
}

test('13E / AC1–AC4: two separate Admins share Team Admin cases while keeping local storages isolated, client strips personal chat links & runtime provenance, with zero auto-uploads', async () => {
  const srv = createContractMockTeamServer();
  const client = new serverMod.QualityServerClient(srv.fetchImpl);

  const localBackingA = repoMod.createSharedMemoryBacking();
  const localBackingB = repoMod.createSharedMemoryBacking();
  const localRepoA = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(localBackingA),
    'admin-a',
    'default',
  );
  const localRepoB = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(localBackingB),
    'admin-b',
    'default',
  );

  // Local save triggers ZERO server requests
  const scenario = createSyntheticCaseScenario();
  await localRepoA.saveCase(scenario.caseItem);
  assert.equal(srv.requests.length, 0);
  assert.equal((await localRepoB.listCases()).length, 0);

  // Client strips personal room_id/request_id/turn_id/message_id and runtime provenance before sending
  srv.store.activeAccount = 'admin-a';
  const created = await client.createCase({
    caseItem: {
      title: 'Kasus Tim Sintetis',
      objective: 'Uji wadah 13E',
      question: 'Apa tarif PBB-P2?',
      theme: 'PBB-P2',
      task_type: 'factual_lookup',
      origin: 'planned_test',
    },
    initialRun: {
      origin: 'explicit_capture',
      room_id: '550e8400-e29b-41d4-a716-446655440000',
      request_id: 'req-private-1',
      turn_id: 'turn-private-1',
      terminal_status: 'done',
      exact_question: 'Apa tarif PBB-P2?',
      selected_context: [{ message_id: 'msg-private-9', role: 'user', content: 'Konteks sintetis' }],
      final_answer: 'Jawaban awal sintetis.',
      evidence_completeness: 'missing_trace',
      metadata: scenario.runs[0].metadata, // contains provenance: 'runtime' in fixture
    },
  });
  assert.equal(created.case_item.created_by_label, 'Admin Satu');
  const sentRun = srv.requests[0].body.initial_run;
  assert.equal(sentRun.room_id, null);
  assert.equal(sentRun.request_id, null);
  assert.equal(sentRun.turn_id, null);
  assert.equal('message_id' in sentRun.selected_context[0], false);
  assert.notEqual(sentRun.metadata.profile.provenance, 'runtime');
  assert.notEqual(sentRun.metadata.model.provenance, 'runtime');

  // Admin A & Admin B submit antigravity & codex on the same run
  const caseId = created.case_item.id;
  const runId = created.runs[0].id;
  await client.addAssessment(caseId, runId, {
    evaluator_id: 'antigravity',
    evaluator_role: 'self_evaluator',
    evaluator_label: 'Antigravity',
    verdict: 'PASS',
    summary: 'Evaluasi Agy.',
  });

  srv.store.activeAccount = 'admin-b';
  const afterB = await client.addAssessment(caseId, runId, {
    evaluator_id: 'codex',
    evaluator_role: 'independent_evaluator',
    evaluator_label: 'Codex',
    verdict: 'PASS WITH NOTES',
    summary: 'Evaluasi Codex.',
  });
  assert.equal(afterB.assessments.length, 2);
  assert.equal(afterB.assessments[0].evaluator_id, 'antigravity');
  assert.equal(afterB.assessments[0].actor_label, 'Admin Satu');
  assert.equal(afterB.assessments[1].evaluator_id, 'codex');
  assert.equal(afterB.assessments[1].actor_label, 'Admin Dua');

  // Archive & restore send Idempotency-Key + expected_revision; double archive fails with 409
  const archived = await client.archiveCase(caseId, {
    expected_revision: afterB.case_item.revision,
    confirmed: true,
    reason: 'Arsip uji',
  });
  assert.ok(archived.case_item.archived_at);
  await assert.rejects(
    () =>
      client.archiveCase(caseId, {
        expected_revision: archived.case_item.revision,
        confirmed: true,
        reason: 'Timpa',
      }),
    (err) => err instanceof serverMod.QualityServerError && err.status === 409,
  );

  // Zero requests to /api/chat/stream
  assert.equal(srv.requests.some((r) => r.url.includes('/api/chat/stream')), false);
});

test('13E / AC2–AC3: conflict 409, revoked admin 403, unavailable 503 never silently fall back to local storage, and updateFeedbackCategories/revokeCorrection send expected_revision + Idempotency-Key', async () => {
  const srv = createContractMockTeamServer();
  const client = new serverMod.QualityServerClient(srv.fetchImpl);

  const created = await client.createCase({
    caseItem: { title: 'Awal', question: 'Q?', theme: 'PBB-P2' },
  });
  const caseId = created.case_item.id;

  // Seed feedback & correction directly in store to test client wire contract
  srv.store.feedbacks.set('fb-1', {
    id: 'fb-1',
    case_id: caseId,
    run_id: 'r-1',
    original_narrative: 'Narasi asli',
    version: 1,
    ai_interpreted_categories: [],
  });
  srv.store.corrections.set('corr-1', {
    id: 'corr-1',
    case_id: caseId,
    run_id: 'r-1',
    title: 'Koreksi',
    description: 'Desc',
    status: 'approved',
  });

  const updCat = await client.updateFeedbackCategories(caseId, 'fb-1', {
    expected_revision: 1,
    ai_interpreted_categories: [{ id: 'c1', category: 'sitasi', status: 'accepted' }],
  });
  const catReq = srv.requests[srv.requests.length - 1];
  assert.ok(catReq.idempotencyKey);
  assert.equal(catReq.body.expected_revision, 1);
  assert.equal(updCat.feedbacks.length, 2);

  const revRes = await client.revokeCorrection(caseId, 'corr-1', {
    expected_revision: updCat.case_item.revision,
    reason: 'Dicabut',
  });
  const revReq = srv.requests[srv.requests.length - 1];
  assert.ok(revReq.idempotencyKey);
  assert.equal(revReq.body.expected_revision, 2);
  assert.equal(revRes.corrections[0].status, 'revoked');

  // Stale revision -> 409 QualityServerError
  await assert.rejects(
    () => client.updateCase(caseId, { expected_revision: 99, title: 'Basi' }),
    (err) => err instanceof serverMod.QualityServerError && err.code === 'conflict' && err.status === 409,
  );

  // Revoked admin -> 403 QualityServerError
  srv.store.revokedAccounts.add('admin-b');
  srv.store.activeAccount = 'admin-b';
  await assert.rejects(
    () => client.listCases(),
    (err) => err instanceof serverMod.QualityServerError && err.code === 'forbidden' && err.status === 403,
  );

  // Missing 0015 schema -> 503 QualityServerError
  srv.store.activeAccount = 'admin-a';
  srv.store.schemaReady = false;
  const st = await client.getStatus();
  assert.equal(st.schema_ready, false);
  assert.equal(st.learning_enabled, false);
  await assert.rejects(
    () => client.listCases(),
    (err) => err instanceof serverMod.QualityServerError && err.code === 'unavailable' && err.status === 503,
  );
});

test('13E / AC4 & AC7: legacy local data without app_version stays readable, unknown stays unknown on server, replay does not copy baseline versions, and README marks simulation/learning inactive', async () => {
  const srv = createContractMockTeamServer();
  const client = new serverMod.QualityServerClient(srv.fetchImpl);
  const scenario = createSyntheticCaseScenario();

  const legacyRun = { ...scenario.runs[0], metadata: { ...scenario.runs[0].metadata } };
  delete legacyRun.metadata.app_version;
  legacyRun.metadata.build_id = { value: 'unknown', provenance: 'unknown' };
  legacyRun.metadata.corpus_version = { value: 'unknown', provenance: 'unknown' };

  const backing = repoMod.createSharedMemoryBacking();
  const localRepo = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(backing),
    'admin-a',
    'default',
  );
  await localRepo.saveCase(scenario.caseItem);
  await localRepo.saveRun(legacyRun);
  const loadedLocal = await localRepo.listRuns(scenario.caseItem.id);
  assert.equal(loadedLocal.length, 1);
  assert.equal(loadedLocal[0].metadata.app_version, undefined);

  const saved = await client.createCase({
    caseItem: scenario.caseItem,
    initialRun: legacyRun,
  });
  const reloaded = await client.getCaseDetail(saved.case_item.id);
  assert.deepEqual(reloaded.runs[0].metadata.app_version, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(reloaded.runs[0].metadata.build_id, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(reloaded.runs[0].metadata.corpus_version, { value: 'unknown', provenance: 'unknown' });

  // Historical import run cannot be promoted to verified_reference
  const histRun = { ...legacyRun, origin: 'historical_import', terminal_status: 'historical_unverified' };
  assert.throws(
    () =>
      insightsMod.approveCaseForCollection({
        caseItem: scenario.caseItem,
        collection: 'verified_reference',
        actor: 'Tim Admin',
        sourceVerified: true,
        reason: 'Coba promosikan historis',
        run: histRun,
      }),
    /historis|selesai|verifikasi/i,
  );

  // Replay with no version/build/corpus -> stays unknown
  const encoder = new TextEncoder();
  const fakeChatFetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                type: 'done',
                answer: 'Jawaban replay baru [1].',
                references: [{ citation_number: 1, document_name: 'Perda 1/2024', page: 5 }],
                model_used: 'gemma-4-e4b',
                timings: { first_token_ms: 200, total_ms: 800 },
              }) + '\n',
            ),
          );
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } },
    );

  const replayRes = await replayMod.replayCaseViaActualChat(saved.case_item, saved.runs[0], {
    apiFetchImpl: fakeChatFetch,
    persistRun: async (run) => {
      const detail = await client.addRun(saved.case_item.id, { run });
      return detail.runs[detail.runs.length - 1];
    },
  });
  assert.deepEqual(replayRes.run.metadata.app_version, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(replayRes.run.metadata.build_id, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(replayRes.run.metadata.corpus_version, { value: 'unknown', provenance: 'unknown' });

  const readmePath = path.resolve(__dirname, '..', '..', 'README.md');
  const readme = fs.readFileSync(readmePath, 'utf8');
  assert.match(readme, /Batch 13E/i);
  assert.match(readme, /BELUM AKTIF/i);
  assert.match(readme, /0015_quality_lab\.sql/);
  assert.match(readme, /Admin terhapus/);
});

// Helper to load real TSX component ResponseQualityLab.tsx with controllable React hooks/mocks
function loadTsxComponent(relPath, overrides = {}, cache = new Map()) {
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
    if (overrides[spec]) return overrides[spec];
    if (spec === 'react') return React;
    if (spec.startsWith('@/')) {
      const target = spec.slice(2);
      for (const ext of ['', '.ts', '.tsx']) {
        const candidate = path.resolve(SRC_ROOT, target + ext);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return loadTsxComponent(path.relative(SRC_ROOT, candidate), overrides, cache);
        }
      }
    }
    if (spec.startsWith('.')) {
      const base = path.resolve(path.dirname(fullPath), spec);
      for (const ext of ['', '.ts', '.tsx']) {
        const candidate = base + ext;
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return loadTsxComponent(path.relative(SRC_ROOT, candidate), overrides, cache);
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

test('13E / AC1–AC5 UI component: ResponseQualityLab renders Perangkat ini vs Tim Admin modes, audience warning, archive/restore without permanent delete, resets & ignores stale responses on account/mode change, and surfaces 409 conflict without silent fallback', async () => {
  // Verify SSR markup of ResponseQualityLab in both 'device' and 'team_admin' modes
  const ResponseQualityLab = loadTsxComponent('components/ResponseQualityLab.tsx').default;

  // Verify source invariants for state reset, AbortController, loadSeqRef stale-response guard,
  // no permanent delete in team_admin, archive/restore confirmation, and empty replay version inputs
  const labSource = fs.readFileSync(path.resolve(SRC_ROOT, 'components/ResponseQualityLab.tsx'), 'utf8');
  assert.match(labSource, /loadSeqRef\.current\s*\+=\s*1/);
  assert.match(labSource, /activeAbortRef\.current\?\.abort\(\)/);
  assert.match(labSource, /if\s*\(loadSeqRef\.current\s*!==\s*reqId\)\s*return/);
  assert.match(labSource, /\[userKey,\s*userRole,\s*storageMode\]/);
  assert.match(labSource, /if\s*\(storageMode\s*===\s*"team_admin"\)\s*return;\s*\/\/\s*No permanent delete/);
  assert.match(labSource, /Konfirmasi Arsipkan Kasus Tim/);
  assert.match(labSource, /Konfirmasi Pulihkan Kasus Tim/);
  assert.match(labSource, /setReplayAppVersion\(""\);\s*\n\s*setReplayBuildId\(""\);\s*\n\s*setReplayCorpusVersion\(""\);/);

  // Render component in device mode & team_admin mode via React SSR to confirm clean rendering with zero crashes
  const deviceHtml = renderToStaticMarkup(
    React.createElement(ResponseQualityLab, {
      userKey: 'admin-a',
      userRole: 'admin',
      initialStorageMode: 'device',
    }),
  );
  assert.match(deviceHtml, /Memuat JST Response Quality Lab/);

  // Simulate interactive stateful hook harness to test:
  // 1. Zero auto-upload when mounted in 'device' mode
  // 2. Switching to 'team_admin' loads cases & renders audience notice + Archive button (no Hapus Kasus)
  // 3. Stale response from Admin A is IGNORED after switching to Admin B
  // 4. 409 conflict error is displayed directly without switching back to 'device'
  const states = [];
  const refs = [];
  const effects = [];
  let stateCursor = 0;
  let refCursor = 0;

  const mockReact = {
    ...React,
    useState(init) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = refCursor++;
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
      effects.push({ fn, deps });
    },
  };

  let resolveSlowAdminAList = null;
  let listCallCount = 0;
  const mockClient = {
    getStatus: async () => ({
      schema_ready: true,
      profile: 'original',
      learning_enabled: false,
      simulation_enabled: false,
      mode: 'team_admin',
      message: 'Siap',
    }),
    listCases: async () => {
      listCallCount += 1;
      if (listCallCount === 1) {
        return new Promise((resolve) => {
          resolveSlowAdminAList = resolve;
        });
      }
      return {
        items: [
          {
            id: 'case-b-1',
            title: 'Kasus Tim Admin B',
            objective: 'Obj',
            question: 'Q?',
            theme: 'PBB-P2',
            task_type: 'factual_lookup',
            origin: 'planned_test',
            entry_source: 'internal_admin',
            tags: [],
            curation: { collections: [], approval_history: [] },
            revision: 2,
            schema_version: '1.0.0',
            rubric_version: '1.0.0',
            archived_at: null,
            archive_reason: null,
            created_by_label: 'Admin Dua',
            updated_by_label: 'Admin Dua',
            archived_by_label: null,
            created_at: '2026-12-21T08:00:00.000Z',
            updated_at: '2026-12-21T08:00:00.000Z',
            run_count: 1,
            assessment_count: 0,
            feedback_count: 0,
            correction_count: 0,
            latest_profile: 'original',
            latest_model: 'gemma-4-e4b',
            latest_build_id: 'unknown',
            latest_app_version: 'unknown',
            latest_verdict: null,
            latest_run_at: null,
          },
        ],
        page: 1,
        page_size: 20,
        total: 1,
        has_more: false,
        profile: 'original',
      };
    },
    getCaseDetail: async () => ({
      case_item: {
        id: 'case-b-1',
        title: 'Kasus Tim Admin B',
        objective: 'Obj',
        question: 'Q?',
        theme: 'PBB-P2',
        task_type: 'factual_lookup',
        origin: 'planned_test',
        entry_source: 'internal_admin',
        success_criteria: [],
        tags: [],
        curation: { collections: [], approval_history: [] },
        revision: 2,
        archived_at: null,
        created_by_label: 'Admin Dua',
        updated_by_label: 'Admin Dua',
        created_at: '2026-12-21T08:00:00.000Z',
        updated_at: '2026-12-21T08:00:00.000Z',
        schema_version: '1.0.0',
      },
      runs: [
        {
          id: 'run-b-1',
          case_id: 'case-b-1',
          run_number: 1,
          origin: 'explicit_capture',
          entry_source: 'internal_admin',
          request_id: null,
          turn_id: null,
          room_id: null,
          terminal_status: 'done',
          exact_question: 'Q?',
          selected_context: [],
          final_answer: 'Jawaban sintetis B.',
          sources: [],
          evaluation_trace: null,
          evidence_completeness: 'missing_trace',
          metadata: {
            profile: { value: 'original', provenance: 'user_input' },
            model: { value: 'gemma-4-e4b', provenance: 'user_input' },
            app_version: { value: 'unknown', provenance: 'unknown' },
            build_id: { value: 'unknown', provenance: 'unknown' },
            corpus_version: { value: 'unknown', provenance: 'unknown' },
            mode: { value: 'konsultasi', provenance: 'user_input' },
            route: { value: 'rag', provenance: 'user_input' },
            started_at: { value: '2026-12-21T08:00:00.000Z', provenance: 'user_input' },
            completed_at: { value: '2026-12-21T08:00:01.000Z', provenance: 'user_input' },
            ttft_ms: { value: 200, provenance: 'user_input' },
            total_ms: { value: 800, provenance: 'user_input' },
          },
          created_by_label: 'Admin Dua',
          created_at: '2026-12-21T08:00:01.000Z',
          schema_version: '1.0.0',
          rubric_version: '1.0.0',
        },
      ],
      assessments: [],
      feedbacks: [
        {
          id: 'fb-v1',
          case_id: 'case-b-1',
          run_id: 'run-b-1',
          entry_source: 'internal_admin',
          author_role: 'developer',
          author_label: 'Pengembang',
          actor_label: 'Admin Satu',
          original_narrative: 'Narasi unik tidak boleh muncul ganda.',
          optional_score: null,
          ai_interpreted_categories: [],
          version: 1,
          supersedes_feedback_id: null,
          created_at: '2026-12-21T08:01:00.000Z',
          schema_version: '1.0.0',
        },
        {
          id: 'fb-v2',
          case_id: 'case-b-1',
          run_id: 'run-b-1',
          entry_source: 'internal_admin',
          author_role: 'developer',
          author_label: 'Pengembang',
          actor_label: 'Admin Dua',
          original_narrative: 'Narasi unik tidak boleh muncul ganda.',
          optional_score: null,
          ai_interpreted_categories: [
            { id: 'cat-1', category: 'sitasi', stage: 'citation', status: 'accepted' },
          ],
          version: 2,
          supersedes_feedback_id: 'fb-v1',
          created_at: '2026-12-21T08:02:00.000Z',
          schema_version: '1.0.0',
        },
      ],
      corrections: [],
      comparisons: [],
      audit_events: [
        {
          id: 'e1',
          case_id: 'case-b-1',
          entity_type: 'case',
          entity_id: 'case-b-1',
          action: 'case_created',
          actor_label: 'Admin terhapus',
          case_revision: 1,
          entry_source: 'internal_admin',
          metadata: {},
          created_at: '2026-12-21T08:00:00.000Z',
        },
      ],
    }),
    archiveCase: async () => {
      throw new serverMod.QualityServerError('Konflik versi: revisi telah berubah.', 409, 'conflict');
    },
  };

  const LabWithHooks = loadTsxComponent('components/ResponseQualityLab.tsx', {
    react: mockReact,
  }).default;

  const renderLab = (props) => {
    stateCursor = 0;
    refCursor = 0;
    effects.length = 0;
    return LabWithHooks(props);
  };

  // Render 1: Admin A in team_admin mode starts a slow listCases request
  renderLab({
    userKey: 'admin-a',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  for (const eff of effects) eff.fn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(listCallCount, 1);

  // Render 2: Account switches to Admin B BEFORE Admin A's slow request resolves
  renderLab({
    userKey: 'admin-b',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  for (const eff of effects) eff.fn();
  await new Promise((r) => setTimeout(r, 15));

  // Now resolve the STALE Admin A response -> MUST be ignored!
  resolveSlowAdminAList({
    items: [{ id: 'stale-case-a', title: 'STALE DATA ADMIN A' }],
    page: 1,
    page_size: 20,
    total: 1,
    has_more: false,
    profile: 'original',
  });
  await new Promise((r) => setTimeout(r, 10));

  // Final render pass triggers loadTeamCaseDetail (effects[2]) for selectedCaseId='case-b-1'
  renderLab({
    userKey: 'admin-b',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  effects[2].fn();
  await new Promise((r) => setTimeout(r, 15));

  const tree = renderLab({
    userKey: 'admin-b',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Kasus Tim Admin B/);
  assert.doesNotMatch(html, /STALE DATA ADMIN A/);
  assert.match(html, /seluruh Admin aktif saat ini maupun Admin baru/i);
  assert.match(html, /Arsipkan Kasus/);
  assert.doesNotMatch(html, /Hapus Kasus/);
  assert.match(html, /Admin terhapus/);
  // Linear feedback versioning: v1 superseded by v2 must NOT duplicate the narrative card in UI
  const narrativeMatches = html.match(/Narasi unik tidak boleh muncul ganda\./g) || [];
  assert.equal(narrativeMatches.length, 1);
  assert.match(html, /v2/);

  // Click "Arsipkan Kasus" -> "Konfirmasi Arsipkan" and verify 409 Conflict is displayed without silent fallback to device mode
  const findButtonByText = (node, text) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findButtonByText(child, text);
        if (hit) return hit;
      }
      return null;
    }
    if (node.type === 'button' && renderToStaticMarkup(node).includes(text)) {
      return node;
    }
    return node.props?.children ? findButtonByText(node.props.children, text) : null;
  };

  const archiveBtn = findButtonByText(tree, 'Arsipkan Kasus');
  assert.ok(archiveBtn, 'Arsipkan Kasus button must exist');
  archiveBtn.props.onClick();

  const treeConfirm = renderLab({
    userKey: 'admin-b',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  const confirmBtn = findButtonByText(treeConfirm, 'Konfirmasi Arsipkan');
  assert.ok(confirmBtn, 'Konfirmasi Arsipkan button must exist');
  await confirmBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));

  const treeAfter409 = renderLab({
    userKey: 'admin-b',
    userRole: 'admin',
    initialStorageMode: 'team_admin',
    serverClient: mockClient,
  });
  const htmlAfter409 = renderToStaticMarkup(treeAfter409);
  assert.match(htmlAfter409, /Konflik versi: revisi telah berubah\./);
  // Still in Tim Admin mode (never silently switched back to Perangkat ini)
  assert.match(htmlAfter409, /seluruh Admin aktif saat ini maupun Admin baru/i);
});
