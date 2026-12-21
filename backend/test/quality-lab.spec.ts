import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QualityRepository, REQUIRED_QUALITY_TABLES } from '../src/quality/quality.repository';
import { QualityService } from '../src/quality/quality.service';
import { QualityController } from '../src/quality/quality.controller';
import { QUALITY_DELETED_ADMIN_LABEL, validateRunCreate } from '../src/quality/quality-validation';
import { requiresCsrfProtection, resolveRoutePolicy } from '../src/auth/access-policy';

interface MockUser {
  id: string;
  name: string;
  role: string;
  status: string;
  disabled_at: Date | null;
  trashed_at: Date | null;
}

interface MockQualityState {
  schemaReady: boolean;
  failNextInsertTable: string | null;
  clockMs: number;
  seenUserForShareQueries: string[];
  // Real row-lock simulation for users(id) FOR SHARE vs FOR UPDATE (demotion/Trash)
  userRowLocks: Map<
    string,
    {
      exclusiveHolder: string | null;
      shareHolders: Set<string>;
      waiters: Array<() => void>;
    }
  >;
  waitingForUserShare: Set<string>;
  waitingForCaseLock: Set<string>;
  // Real row-lock simulation for quality_cases(id) FOR UPDATE
  caseRowLocks: Map<
    string,
    {
      holder: string | null;
      waiters: Array<() => void>;
    }
  >;
  // Optional pause hook right after acquiring a case FOR UPDATE lock (for deterministic interleaving)
  pauseAfterCaseLockOnce: { caseId: string; promise: Promise<void> } | null;
  users: Map<string, MockUser>;
  cases: Map<string, Record<string, unknown>>;
  runs: Map<string, Record<string, unknown>>;
  assessments: Map<string, Record<string, unknown>>;
  feedbacks: Map<string, Record<string, unknown>>;
  corrections: Map<string, Record<string, unknown>>;
  comparisons: Map<string, Record<string, unknown>>;
  auditEvents: Array<Record<string, unknown>>;
  idempotencyKeys: Map<string, Record<string, unknown>>;
  // Active uncommitted idempotency key locks (simulates PostgreSQL PK unique index wait)
  pendingKeyLocks: Map<string, { promise: Promise<void>; release: () => void }>;
}

function cloneState(
  s: MockQualityState,
): Pick<
  MockQualityState,
  | 'cases'
  | 'runs'
  | 'assessments'
  | 'feedbacks'
  | 'corrections'
  | 'comparisons'
  | 'auditEvents'
  | 'idempotencyKeys'
> {
  return {
    cases: new Map(Array.from(s.cases.entries()).map(([k, v]) => [k, structuredClone(v)])),
    runs: new Map(Array.from(s.runs.entries()).map(([k, v]) => [k, structuredClone(v)])),
    assessments: new Map(Array.from(s.assessments.entries()).map(([k, v]) => [k, structuredClone(v)])),
    feedbacks: new Map(Array.from(s.feedbacks.entries()).map(([k, v]) => [k, structuredClone(v)])),
    corrections: new Map(Array.from(s.corrections.entries()).map(([k, v]) => [k, structuredClone(v)])),
    comparisons: new Map(Array.from(s.comparisons.entries()).map(([k, v]) => [k, structuredClone(v)])),
    auditEvents: structuredClone(s.auditEvents),
    idempotencyKeys: new Map(Array.from(s.idempotencyKeys.entries()).map(([k, v]) => [k, structuredClone(v)])),
  };
}

function createMockQualityHarness() {
  const adminAId = '11111111-1111-4111-8111-111111111111';
  const adminBId = '22222222-2222-4222-8222-222222222222';
  const regularUserId = '33333333-3333-4333-8333-333333333333';

  const state: MockQualityState = {
    schemaReady: true,
    failNextInsertTable: null,
    clockMs: Date.parse('2026-12-21T08:00:00.000Z'),
    seenUserForShareQueries: [],
    userRowLocks: new Map(),
    waitingForUserShare: new Set(),
    waitingForCaseLock: new Set(),
    caseRowLocks: new Map(),
    pauseAfterCaseLockOnce: null,
    users: new Map<string, MockUser>([
      [adminAId, { id: adminAId, name: 'Admin Satu', role: 'admin', status: 'active', disabled_at: null, trashed_at: null }],
      [adminBId, { id: adminBId, name: 'Admin Dua', role: 'admin', status: 'active', disabled_at: null, trashed_at: null }],
      [regularUserId, { id: regularUserId, name: 'Pengguna Biasa', role: 'user', status: 'active', disabled_at: null, trashed_at: null }],
    ]),
    cases: new Map(),
    runs: new Map(),
    assessments: new Map(),
    feedbacks: new Map(),
    corrections: new Map(),
    comparisons: new Map(),
    auditEvents: [],
    idempotencyKeys: new Map(),
    pendingKeyLocks: new Map(),
  };

  const nextNow = () => {
    state.clockMs += 1000;
    return new Date(state.clockMs);
  };

  const userName = (uid: unknown) => {
    if (!uid) return null;
    return state.users.get(String(uid))?.name ?? null;
  };

  const purgeUserWithSetNull = (userId: string) => {
    state.users.delete(userId);
    for (const c of state.cases.values()) {
      if (c.created_by_user_id === userId) c.created_by_user_id = null;
      if (c.updated_by_user_id === userId) c.updated_by_user_id = null;
      if (c.archived_by_user_id === userId) c.archived_by_user_id = null;
    }
    for (const r of state.runs.values()) {
      if (r.created_by_user_id === userId) r.created_by_user_id = null;
    }
    for (const a of state.assessments.values()) {
      if (a.actor_user_id === userId) a.actor_user_id = null;
    }
    for (const f of state.feedbacks.values()) {
      if (f.actor_user_id === userId) f.actor_user_id = null;
    }
    for (const k of state.corrections.values()) {
      if (k.approved_by_user_id === userId) k.approved_by_user_id = null;
      if (k.revoked_by_user_id === userId) k.revoked_by_user_id = null;
    }
    for (const cmp of state.comparisons.values()) {
      if (cmp.actor_user_id === userId) cmp.actor_user_id = null;
    }
    for (const e of state.auditEvents) {
      if (e.actor_user_id === userId) e.actor_user_id = null;
    }
    for (const idem of state.idempotencyKeys.values()) {
      if (idem.actor_user_id === userId) idem.actor_user_id = null;
    }
  };

  const getUserLock = (uid: string) => {
    let lock = state.userRowLocks.get(uid);
    if (!lock) {
      lock = { exclusiveHolder: null, shareHolders: new Set(), waiters: [] };
      state.userRowLocks.set(uid, lock);
    }
    return lock;
  };

  const acquireUserShareLock = async (uid: string, txId: string) => {
    const lock = getUserLock(uid);
    while (lock.exclusiveHolder && lock.exclusiveHolder !== txId) {
      state.waitingForUserShare.add(uid);
      await new Promise<void>((resolve) => lock.waiters.push(resolve));
    }
    state.waitingForUserShare.delete(uid);
    lock.shareHolders.add(txId);
  };

  const acquireUserExclusiveLock = async (uid: string, txId: string) => {
    const lock = getUserLock(uid);
    while (
      (lock.exclusiveHolder && lock.exclusiveHolder !== txId) ||
      Array.from(lock.shareHolders).some((h) => h !== txId)
    ) {
      await new Promise<void>((resolve) => lock.waiters.push(resolve));
    }
    lock.exclusiveHolder = txId;
  };

  const releaseUserLocksForTx = (txId: string) => {
    for (const lock of state.userRowLocks.values()) {
      let changed = false;
      if (lock.exclusiveHolder === txId) {
        lock.exclusiveHolder = null;
        changed = true;
      }
      if (lock.shareHolders.delete(txId)) {
        changed = true;
      }
      if (changed) {
        const toWake = lock.waiters.splice(0);
        for (const wake of toWake) wake();
      }
    }
  };

  const acquireCaseExclusiveLock = async (caseId: string, txId: string) => {
    let lock = state.caseRowLocks.get(caseId);
    if (!lock) {
      lock = { holder: null, waiters: [] };
      state.caseRowLocks.set(caseId, lock);
    }
    while (lock.holder && lock.holder !== txId) {
      state.waitingForCaseLock.add(caseId);
      await new Promise<void>((resolve) => lock.waiters.push(resolve));
    }
    state.waitingForCaseLock.delete(caseId);
    lock.holder = txId;
    if (state.pauseAfterCaseLockOnce && state.pauseAfterCaseLockOnce.caseId === caseId) {
      const p = state.pauseAfterCaseLockOnce.promise;
      state.pauseAfterCaseLockOnce = null;
      await p;
    }
  };

  const releaseCaseLocksForTx = (txId: string) => {
    for (const lock of state.caseRowLocks.values()) {
      if (lock.holder === txId) {
        lock.holder = null;
        const toWake = lock.waiters.splice(0);
        for (const wake of toWake) wake();
      }
    }
  };

  const executeQuery = async (
    sql: string,
    params: unknown[] = [],
    txOwnedKeys?: Set<string>,
    txId?: string,
  ) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.includes('FROM information_schema.tables')) {
      return {
        rows: state.schemaReady
          ? REQUIRED_QUALITY_TABLES.map((t) => ({ table_name: t }))
          : [],
      };
    }

    if (q.startsWith('SELECT id, name, role, status, disabled_at, trashed_at FROM users')) {
      const uid = String(params[0]);
      if (q.includes('FOR SHARE')) {
        state.seenUserForShareQueries.push(q);
        if (txId) {
          await acquireUserShareLock(uid, txId);
        }
      }
      const u = state.users.get(uid);
      return { rows: u ? [u] : [] };
    }

    if (q.startsWith('INSERT INTO quality_idempotency_keys')) {
      const key = String(params[0]);
      // Simulate PostgreSQL PK index lock wait if another tx is inserting the same key concurrently
      while (state.pendingKeyLocks.has(key) && !txOwnedKeys?.has(key)) {
        await state.pendingKeyLocks.get(key)!.promise;
      }
      if (state.idempotencyKeys.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      state.pendingKeyLocks.set(key, { promise, release });
      txOwnedKeys?.add(key);
      state.idempotencyKeys.set(key, {
        key,
        action: params[1],
        request_hash: params[2],
        response_status: 0,
        response_json: {},
        actor_user_id: params[3],
        created_at: nextNow(),
      });
      return { rows: [{ key }], rowCount: 1 };
    }

    if (q.startsWith('UPDATE quality_idempotency_keys SET response_status')) {
      const key = String(params[0]);
      const hit = state.idempotencyKeys.get(key);
      if (hit) {
        hit.response_status = params[1];
        hit.response_json = JSON.parse(String(params[2]));
      }
      return { rows: [], rowCount: hit ? 1 : 0 };
    }

    if (q.startsWith('SELECT action, request_hash, response_json FROM quality_idempotency_keys')) {
      const key = String(params[0]);
      while (state.pendingKeyLocks.has(key) && !txOwnedKeys?.has(key)) {
        await state.pendingKeyLocks.get(key)!.promise;
      }
      const hit = state.idempotencyKeys.get(key);
      return { rows: hit ? [hit] : [] };
    }

    if (q.startsWith('INSERT INTO quality_audit_events')) {
      if (state.failNextInsertTable === 'quality_audit_events') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction audit insert failure');
      }
      state.auditEvents.push({
        id: randomUUID(),
        case_id: params[0],
        entity_type: params[1],
        entity_id: params[2],
        action: params[3],
        actor_user_id: params[4],
        case_revision: params[5],
        entry_source: params[6],
        metadata_json: JSON.parse(String(params[7])),
        created_at: nextNow(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO quality_cases')) {
      if (state.failNextInsertTable === 'quality_cases') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction case insert failure');
      }
      const id = randomUUID();
      const now = nextNow();
      state.cases.set(id, {
        id,
        title: params[0],
        objective: params[1],
        question: params[2],
        theme: params[3],
        task_type: params[4],
        origin: params[5],
        entry_source: params[6],
        success_criteria_json: JSON.parse(String(params[7])),
        expected_sources_json: JSON.parse(String(params[8])),
        expected_calculator_json: params[9] ? JSON.parse(String(params[9])) : null,
        requires_partial_disclosure: params[10],
        tags_json: JSON.parse(String(params[11])),
        curation_json: JSON.parse(String(params[12])),
        revision: 1,
        schema_version: params[13],
        rubric_version: params[14],
        archived_at: null,
        archived_by_user_id: null,
        archive_reason: null,
        created_by_user_id: params[15],
        updated_by_user_id: params[15],
        created_at: now,
        updated_at: now,
      });
      return { rows: [{ id, revision: 1 }] };
    }

    if (q.startsWith('INSERT INTO quality_runs')) {
      if (state.failNextInsertTable === 'quality_runs') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction run insert failure');
      }
      const id = randomUUID();
      const now = nextNow();
      const p = q.includes('VALUES ( $1, 1,') || q.includes('VALUES ($1, 1,')
        ? [params[0], 1, ...params.slice(1)]
        : params;
      state.runs.set(id, {
        id,
        case_id: p[0],
        run_number: p[1],
        origin: p[2],
        entry_source: p[3],
        request_id: p[4],
        turn_id: p[5],
        room_id: p[6],
        terminal_status: p[7],
        terminal_error: p[8],
        exact_question: p[9],
        selected_context_json: JSON.parse(String(p[10])),
        final_answer: p[11],
        sources_json: JSON.parse(String(p[12])),
        evaluation_trace_json: p[13] ? JSON.parse(String(p[13])) : null,
        evidence_completeness: p[14],
        profile: p[15],
        model: p[16],
        app_version: p[17],
        app_version_provenance: p[18],
        build_id: p[19],
        build_id_provenance: p[20],
        corpus_version: p[21],
        corpus_version_provenance: p[22],
        metadata_json: JSON.parse(String(p[23])),
        automated_checks_json: p[24] ? JSON.parse(String(p[24])) : null,
        schema_version: p[25],
        rubric_version: p[26],
        created_by_user_id: p[27],
        created_at: now,
      });
      return { rows: [{ id }] };
    }

    if (q.startsWith('INSERT INTO quality_assessments')) {
      if (state.failNextInsertTable === 'quality_assessments') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction assessment insert failure');
      }
      const id = randomUUID();
      const now = nextNow();
      state.assessments.set(id, {
        id,
        case_id: params[0],
        run_id: params[1],
        evaluator_id: params[2],
        evaluator_role: params[3],
        evaluator_label: params[4],
        entry_source: params[5],
        version: params[6],
        supersedes_assessment_id: params[7],
        rubric_version: params[8],
        schema_version: params[9],
        verdict: params[10],
        pipeline_status: params[11],
        end_to_end_quality_status: params[12],
        blocked_by_incomplete_corpus: params[13],
        severity: params[14],
        summary: params[15],
        unmapped_notes: params[16],
        import_source: params[17],
        payload_json: JSON.parse(String(params[18])),
        actor_user_id: params[19],
        created_at: now,
      });
      return { rows: [{ id }] };
    }

    if (q.startsWith('INSERT INTO quality_feedbacks')) {
      if (state.failNextInsertTable === 'quality_feedbacks') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction feedback insert failure');
      }
      const id = randomUUID();
      const now = nextNow();
      const hasSupersedes = q.includes('supersedes_feedback_id');
      if (hasSupersedes) {
        state.feedbacks.set(id, {
          id,
          case_id: params[0],
          run_id: params[1],
          entry_source: params[2],
          author_role: params[3],
          author_label: params[4],
          original_narrative: params[5],
          optional_score: params[6],
          ai_interpreted_categories_json: JSON.parse(String(params[7])),
          version: params[8],
          supersedes_feedback_id: params[9],
          schema_version: params[10],
          actor_user_id: params[11],
          created_at: now,
          updated_at: now,
        });
      } else {
        state.feedbacks.set(id, {
          id,
          case_id: params[0],
          run_id: params[1],
          entry_source: params[2],
          author_role: params[3],
          author_label: params[4],
          original_narrative: params[5],
          optional_score: params[6],
          ai_interpreted_categories_json: JSON.parse(String(params[7])),
          version: 1,
          supersedes_feedback_id: null,
          schema_version: params[8],
          actor_user_id: params[9],
          created_at: now,
          updated_at: now,
        });
      }
      return { rows: [{ id }] };
    }

    if (q.startsWith('INSERT INTO quality_corrections')) {
      if (state.failNextInsertTable === 'quality_corrections') {
        state.failNextInsertTable = null;
        throw new Error('Simulated mid-transaction correction insert failure');
      }
      const id = randomUUID();
      const now = nextNow();
      state.corrections.set(id, {
        id,
        case_id: params[0],
        run_id: params[1],
        assessment_id: params[2],
        feedback_id: params[3],
        entry_source: params[4],
        title: params[5],
        description: params[6],
        source_evidence_checked: params[7],
        status: 'approved',
        version: params[8],
        supersedes_correction_id: null,
        approved_by_user_id: params[9],
        approved_at: now,
        revoked_by_user_id: null,
        revoked_at: null,
        revoked_reason: null,
        schema_version: params[10],
        created_at: now,
      });
      return { rows: [{ id }] };
    }

    if (q.startsWith('INSERT INTO quality_comparisons')) {
      const id = randomUUID();
      state.comparisons.set(id, {
        id,
        case_id: params[0],
        baseline_run_id: params[1],
        candidate_run_id: params[2],
        notes: params[3],
        schema_version: params[4],
        actor_user_id: params[5],
        created_at: nextNow(),
      });
      return { rows: [{ id }] };
    }

    if (q.startsWith('SELECT COUNT(*)::text AS total FROM quality_cases c')) {
      const includeArchived = !q.includes('c.archived_at IS NULL');
      const filtered = Array.from(state.cases.values()).filter((c) =>
        includeArchived ? true : c.archived_at == null,
      );
      return { rows: [{ total: String(filtered.length) }] };
    }

    if (q.includes('FROM quality_cases c LEFT JOIN users uc') && q.includes('run_count')) {
      const includeArchived = !q.includes('c.archived_at IS NULL');
      const limit = Number(params[params.length - 2] || 20);
      const offset = Number(params[params.length - 1] || 0);
      const list = Array.from(state.cases.values())
        .filter((c) => (includeArchived ? true : c.archived_at == null))
        .sort((a, b) => (b.updated_at as Date).getTime() - (a.updated_at as Date).getTime())
        .slice(offset, offset + limit)
        .map((c) => {
          const runs = Array.from(state.runs.values())
            .filter((r) => r.case_id === c.id)
            .sort((a, b) => Number(b.run_number) - Number(a.run_number));
          const asmts = Array.from(state.assessments.values()).filter((a) => a.case_id === c.id);
          const fbs = Array.from(state.feedbacks.values()).filter((f) => f.case_id === c.id);
          const corrs = Array.from(state.corrections.values()).filter((k) => k.case_id === c.id);
          const lr = runs[0];
          const la = asmts[asmts.length - 1];
          return {
            ...c,
            created_by_name: userName(c.created_by_user_id),
            updated_by_name: userName(c.updated_by_user_id),
            archived_by_name: userName(c.archived_by_user_id),
            run_count: runs.length,
            assessment_count: asmts.length,
            feedback_count: fbs.length,
            correction_count: corrs.length,
            latest_profile: lr?.profile ?? 'unknown',
            latest_model: lr?.model ?? 'unknown',
            latest_build_id: lr?.build_id ?? 'unknown',
            latest_app_version: lr?.app_version ?? 'unknown',
            latest_run_at: lr?.created_at ?? null,
            latest_verdict: la?.verdict ?? null,
          };
        });
      return { rows: list };
    }

    if (q.startsWith('SELECT id, revision, archived_at FROM quality_cases WHERE id = $1')) {
      const cid = String(params[0]);
      if (q.includes('FOR UPDATE') && txId) {
        await acquireCaseExclusiveLock(cid, txId);
      }
      const c = state.cases.get(cid);
      return { rows: c ? [{ id: c.id, revision: c.revision, archived_at: c.archived_at }] : [] };
    }

    if (q.startsWith('SELECT id, revision FROM quality_cases WHERE id = $1')) {
      const cid = String(params[0]);
      if (q.includes('FOR UPDATE') && txId) {
        await acquireCaseExclusiveLock(cid, txId);
      }
      const c = state.cases.get(cid);
      return { rows: c ? [{ id: c.id, revision: c.revision }] : [] };
    }

    if (q.startsWith('SELECT c.*, uc.name AS created_by_name')) {
      const c = state.cases.get(String(params[0]));
      if (!c) return { rows: [] };
      return {
        rows: [
          {
            ...c,
            created_by_name: userName(c.created_by_user_id),
            updated_by_name: userName(c.updated_by_user_id),
            archived_by_name: userName(c.archived_by_user_id),
          },
        ],
      };
    }

    if (q.startsWith('SELECT r.*, u.name AS created_by_name FROM quality_runs')) {
      const rows = Array.from(state.runs.values())
        .filter((r) => r.case_id === params[0])
        .sort((a, b) => Number(a.run_number) - Number(b.run_number))
        .map((r) => ({ ...r, created_by_name: userName(r.created_by_user_id) }));
      return { rows };
    }

    if (q.startsWith('SELECT a.*, u.name AS actor_name FROM quality_assessments')) {
      const rows = Array.from(state.assessments.values())
        .filter((a) => a.case_id === params[0])
        .sort((a, b) => Number(a.version) - Number(b.version))
        .map((a) => ({ ...a, actor_name: userName(a.actor_user_id) }));
      return { rows };
    }

    if (q.startsWith('SELECT f.*, u.name AS actor_name FROM quality_feedbacks')) {
      const rows = Array.from(state.feedbacks.values())
        .filter((f) => f.case_id === params[0])
        .map((f) => ({ ...f, actor_name: userName(f.actor_user_id) }));
      return { rows };
    }

    if (q.startsWith('SELECT k.*, ua.name AS approved_by_name')) {
      const rows = Array.from(state.corrections.values())
        .filter((k) => k.case_id === params[0])
        .map((k) => ({
          ...k,
          approved_by_name: userName(k.approved_by_user_id),
          revoked_by_name: userName(k.revoked_by_user_id),
        }));
      return { rows };
    }

    if (q.startsWith('SELECT cmp.*, u.name AS actor_name FROM quality_comparisons')) {
      const rows = Array.from(state.comparisons.values())
        .filter((cmp) => cmp.case_id === params[0])
        .map((cmp) => ({ ...cmp, actor_name: userName(cmp.actor_user_id) }));
      return { rows };
    }

    if (q.startsWith('SELECT e.*, u.name AS actor_name FROM quality_audit_events')) {
      const rows = state.auditEvents
        .filter((e) => e.case_id === params[0])
        .slice()
        .reverse()
        .map((e) => ({ ...e, actor_name: userName(e.actor_user_id) }));
      return { rows };
    }

    if (q.startsWith('SELECT COALESCE(MAX(run_number), 0)::int + 1 AS next_num FROM quality_runs')) {
      const max = Array.from(state.runs.values())
        .filter((r) => r.case_id === params[0])
        .reduce((m, r) => Math.max(m, Number(r.run_number)), 0);
      return { rows: [{ next_num: max + 1 }] };
    }

    if (q.startsWith('SELECT id, case_id FROM quality_runs WHERE id = $1')) {
      const r = state.runs.get(String(params[0]));
      return { rows: r ? [{ id: r.id, case_id: r.case_id }] : [] };
    }

    if (q.startsWith('SELECT id FROM quality_runs WHERE case_id = $1 AND id = ANY($2::uuid[])')) {
      const ids = new Set((params[1] as string[]) || []);
      const rows = Array.from(state.runs.values())
        .filter((r) => r.case_id === params[0] && ids.has(String(r.id)))
        .map((r) => ({ id: r.id }));
      return { rows };
    }

    if (q.startsWith('SELECT id, version FROM quality_assessments WHERE run_id = $1 AND evaluator_id = $2')) {
      const rows = Array.from(state.assessments.values())
        .filter((a) => a.run_id === params[0] && a.evaluator_id === params[1])
        .sort((a, b) => Number(b.version) - Number(a.version));
      return { rows: rows.length ? [{ id: rows[0].id, version: rows[0].version }] : [] };
    }

    if (q.startsWith('SELECT COALESCE(MAX(version), 0)::int + 1 AS next_ver FROM quality_corrections')) {
      const max = Array.from(state.corrections.values())
        .filter((k) => k.run_id === params[0])
        .reduce((m, k) => Math.max(m, Number(k.version)), 0);
      return { rows: [{ next_ver: max + 1 }] };
    }

    if (q.startsWith('SELECT id, case_id, run_id, author_role')) {
      const f = state.feedbacks.get(String(params[0]));
      return { rows: f ? [f] : [] };
    }

    if (q.startsWith('SELECT id FROM quality_feedbacks WHERE supersedes_feedback_id = $1')) {
      const hit = Array.from(state.feedbacks.values()).find(
        (f) => f.supersedes_feedback_id === params[0],
      );
      return { rows: hit ? [{ id: hit.id }] : [] };
    }

    if (q.startsWith('SELECT id, case_id, status FROM quality_corrections WHERE id = $1')) {
      const k = state.corrections.get(String(params[0]));
      return { rows: k ? [{ id: k.id, case_id: k.case_id, status: k.status }] : [] };
    }

    if (q.startsWith("UPDATE quality_corrections SET status = 'revoked'")) {
      const k = state.corrections.get(String(params[2]));
      if (!k || k.case_id !== params[3] || k.status === 'revoked') {
        return { rows: [], rowCount: 0 };
      }
      k.status = 'revoked';
      k.revoked_by_user_id = params[0];
      k.revoked_at = nextNow();
      k.revoked_reason = params[1];
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('UPDATE quality_cases SET archived_at = NOW()')) {
      const c = state.cases.get(String(params[2]));
      if (!c || Number(c.revision) !== Number(params[3]) || c.archived_at != null) return { rows: [] };
      c.archived_at = nextNow();
      c.archived_by_user_id = params[0];
      c.archive_reason = params[1];
      c.updated_by_user_id = params[0];
      c.revision = Number(c.revision) + 1;
      c.updated_at = nextNow();
      return { rows: [{ revision: c.revision }] };
    }

    if (q.startsWith('UPDATE quality_cases SET archived_at = NULL')) {
      const c = state.cases.get(String(params[1]));
      if (!c || Number(c.revision) !== Number(params[2]) || c.archived_at == null) return { rows: [] };
      c.archived_at = null;
      c.archived_by_user_id = null;
      c.archive_reason = null;
      c.updated_by_user_id = params[0];
      c.revision = Number(c.revision) + 1;
      c.updated_at = nextNow();
      return { rows: [{ revision: c.revision }] };
    }

    if (q.startsWith('UPDATE quality_cases SET revision = revision + 1, updated_by_user_id = $1')) {
      const c = state.cases.get(String(params[1]));
      if (!c) return { rows: [] };
      if (q.includes('AND revision = $3') && Number(c.revision) !== Number(params[2])) {
        return { rows: [] };
      }
      c.revision = Number(c.revision) + 1;
      c.updated_by_user_id = params[0];
      c.updated_at = nextNow();
      return { rows: [{ revision: c.revision }] };
    }

    if (q.startsWith('UPDATE quality_cases SET ')) {
      const id = String(params[params.length - 2]);
      const expectedRev = Number(params[params.length - 1]);
      const c = state.cases.get(id);
      if (!c || Number(c.revision) !== expectedRev) return { rows: [] };
      const setClause = q.slice('UPDATE quality_cases SET '.length, q.indexOf(' WHERE '));
      for (const assign of setClause.split(',').map((s) => s.trim())) {
        const m = assign.match(/^([a-z_]+)\s*=\s*\$(\d+)/);
        if (!m) continue;
        const col = m[1];
        const val = params[Number(m[2]) - 1];
        c[col] = col.endsWith('_json') && typeof val === 'string' ? JSON.parse(val) : val;
      }
      c.revision = Number(c.revision) + 1;
      c.updated_at = nextNow();
      return { rows: [{ revision: c.revision }] };
    }

    throw new Error(`Unhandled mock SQL: ${q}`);
  };

  const pool = {
    query: vi.fn((sql: string, params?: unknown[]) => executeQuery(sql, params)),
    connect: vi.fn(async () => {
      const txId = randomUUID();
      let snapshot: ReturnType<typeof cloneState> | null = null;
      let txMutatedData = false;
      const ownedKeys = new Set<string>();
      const releaseAllTxLocks = () => {
        for (const k of ownedKeys) {
          const lock = state.pendingKeyLocks.get(k);
          if (lock) {
            state.pendingKeyLocks.delete(k);
            lock.release();
          }
        }
        ownedKeys.clear();
        releaseUserLocksForTx(txId);
        releaseCaseLocksForTx(txId);
      };
      return {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          const cmd = sql.trim().toUpperCase();
          if (cmd === 'BEGIN') {
            snapshot = cloneState(state);
            txMutatedData = false;
            return { rows: [] };
          }
          if (cmd === 'COMMIT') {
            snapshot = null;
            txMutatedData = false;
            releaseAllTxLocks();
            return { rows: [] };
          }
          if (cmd === 'ROLLBACK') {
            if (txMutatedData && snapshot) {
              state.cases = snapshot.cases;
              state.runs = snapshot.runs;
              state.assessments = snapshot.assessments;
              state.feedbacks = snapshot.feedbacks;
              state.corrections = snapshot.corrections;
              state.comparisons = snapshot.comparisons;
              state.auditEvents = snapshot.auditEvents;
              state.idempotencyKeys = snapshot.idempotencyKeys;
            } else {
              // Read-only failed tx (e.g. 409/403 after lock): roll back only its own idempotency key claim
              for (const k of ownedKeys) {
                state.idempotencyKeys.delete(k);
              }
            }
            snapshot = null;
            txMutatedData = false;
            releaseAllTxLocks();
            return { rows: [] };
          }
          if (
            (cmd.startsWith('INSERT INTO ') && !cmd.startsWith('INSERT INTO QUALITY_IDEMPOTENCY_KEYS')) ||
            (cmd.startsWith('UPDATE ') && !cmd.startsWith('UPDATE QUALITY_IDEMPOTENCY_KEYS'))
          ) {
            txMutatedData = true;
          }
          return executeQuery(sql, params, ownedKeys, txId);
        }),
        release: vi.fn(),
      };
    }),
  };

  const repo = new QualityRepository(pool as never);
  const service = new QualityService(repo);
  const controller = new QualityController(service);

  const reqFor = (userId: string, role: 'admin' | 'user' = 'admin') =>
    ({
      authContext: {
        user: { id: userId, role },
      },
    }) as never;

  return {
    adminAId,
    adminBId,
    regularUserId,
    state,
    pool,
    repo,
    service,
    controller,
    reqFor,
    purgeUserWithSetNull,
    acquireUserExclusiveLock,
    releaseUserLocksForTx,
  };
}

describe('Batch 13E — Centralized Team Quality Lab (AC1–AC4, AC6–AC7)', () => {
  it('AC1: Admin A creates case, Admin B reviews/corrects/replays, A sees both runs, audit trail, archive/restore, and no permanent delete', async () => {
    const h = createMockQualityHarness();

    const created = await h.controller.createCase(
      h.reqFor(h.adminAId),
      {
        case_item: {
          title: 'Uji Tarif PBB-P2 Sintetis',
          objective: 'Pastikan tarif dan dasar hukum konsisten',
          question: 'Berapa tarif PBB-P2 untuk NJOP Rp500 juta?',
          theme: 'PBB-P2',
          task_type: 'factual_lookup',
          origin: 'planned_test',
        },
        initial_run: {
          origin: 'explicit_capture',
          room_id: 'eval_test_101',
          terminal_status: 'done',
          exact_question: 'Berapa tarif PBB-P2 untuk NJOP Rp500 juta?',
          final_answer: 'Jawaban sintetis putaran pertama [1].',
          sources: [{ citation_number: 1, title: 'Perda 1/2024', article: 'Pasal 34' }],
          evidence_completeness: 'complete',
          metadata: {
            profile: { value: 'original', provenance: 'user_input' },
            model: { value: 'gemma-4-e4b', provenance: 'user_input' },
          },
        },
      },
      'idem-create-1',
    );

    const caseId = String(created.case_item.id);
    const run1Id = String(created.runs[0].id);
    expect(created.case_item.created_by_label).toBe('Admin Satu');
    expect(created.runs).toHaveLength(1);

    await h.controller.addAssessment(
      h.reqFor(h.adminBId),
      caseId,
      run1Id,
      {
        evaluator_id: 'codex',
        evaluator_role: 'independent_evaluator',
        evaluator_label: 'Codex',
        verdict: 'PASS WITH NOTES',
        severity: 'LOW',
        summary: 'Jawaban cukup jelas, perlu tambah ayat.',
      },
      'idem-asmt-b1',
    );

    await h.controller.addCorrection(
      h.reqFor(h.adminBId),
      caseId,
      run1Id,
      {
        title: 'Tambahkan referensi ayat',
        description: 'Sertakan Pasal 34 ayat (1) Perda 1/2024.',
        source_evidence_checked: true,
      },
      'idem-corr-b1',
    );

    const afterRun2 = await h.controller.addRun(
      h.reqFor(h.adminBId),
      caseId,
      {
        run: {
          origin: 'regression_replay',
          room_id: 'eval_replay_101',
          terminal_status: 'done',
          exact_question: 'Berapa tarif PBB-P2 untuk NJOP Rp500 juta?',
          final_answer: 'Jawaban sintetis putaran kedua dengan Pasal 34 ayat (1) [1].',
          evidence_completeness: 'complete',
          metadata: {
            profile: { value: 'lite', provenance: 'user_input' },
            model: { value: 'qwen3-1.7b', provenance: 'user_input' },
          },
        },
      },
      'idem-run-b2',
    );
    const run2Id = String(afterRun2.runs[1].id);

    await h.controller.addComparison(
      h.reqFor(h.adminBId),
      caseId,
      { baseline_run_id: run1Id, candidate_run_id: run2Id, notes: 'Perbandingan lintas profil' },
      'idem-cmp-b1',
    );

    const reloaded = await h.controller.getCaseDetail(h.reqFor(h.adminAId), caseId);
    expect(reloaded.runs).toHaveLength(2);
    expect(reloaded.assessments).toHaveLength(1);
    expect(reloaded.corrections).toHaveLength(1);
    expect(reloaded.comparisons).toHaveLength(1);
    expect(reloaded.audit_events.length).toBeGreaterThanOrEqual(5);
    expect(reloaded.audit_events.some((e) => e.actor_label === 'Admin Satu' && e.action === 'case_created')).toBe(true);
    expect(reloaded.audit_events.some((e) => e.actor_label === 'Admin Dua' && e.action === 'run_added')).toBe(true);

    // Archive and restore with confirmation + guard against double-archive/double-restore overwrite
    const archived = await h.controller.archiveCase(
      h.reqFor(h.adminBId),
      caseId,
      { expected_revision: Number(reloaded.case_item.revision), confirmed: true, reason: 'Selesai ditinjau' },
      'idem-arch-1',
    );
    expect(archived.case_item.archived_at).toBeTruthy();
    expect(archived.case_item.archived_by_label).toBe('Admin Dua');

    // Second archive by Admin A must fail with 409 and NOT overwrite Admin Dua's archive reason
    await expect(
      h.controller.archiveCase(
        h.reqFor(h.adminAId),
        caseId,
        { expected_revision: Number(archived.case_item.revision), confirmed: true, reason: 'Timpa arsip' },
        'idem-arch-2',
      ),
    ).rejects.toThrow(ConflictException);
    const stillArchived = await h.controller.getCaseDetail(h.reqFor(h.adminAId), caseId);
    expect(stillArchived.case_item.archived_by_label).toBe('Admin Dua');
    expect(stillArchived.case_item.archive_reason).toBe('Selesai ditinjau');

    // Idempotent archive retry returns archived case cleanly
    const archRetry = await h.controller.archiveCase(
      h.reqFor(h.adminBId),
      caseId,
      { expected_revision: Number(reloaded.case_item.revision), confirmed: true, reason: 'Selesai ditinjau' },
      'idem-arch-1',
    );
    expect(archRetry.case_item.archived_by_label).toBe('Admin Dua');

    const activeList = await h.controller.listCases(h.reqFor(h.adminAId));
    expect(activeList.items).toHaveLength(0);
    const withArchived = await h.controller.listCases(h.reqFor(h.adminAId), undefined, undefined, 'true');
    expect(withArchived.items).toHaveLength(1);

    const restored = await h.controller.restoreCase(
      h.reqFor(h.adminAId),
      caseId,
      { expected_revision: Number(archived.case_item.revision), confirmed: true },
      'idem-rest-1',
    );
    expect(restored.case_item.archived_at).toBeNull();

    // Double-restore fails with 409
    await expect(
      h.controller.restoreCase(
        h.reqFor(h.adminBId),
        caseId,
        { expected_revision: Number(restored.case_item.revision), confirmed: true },
        'idem-rest-2',
      ),
    ).rejects.toThrow(ConflictException);

    // No permanent delete handler exists on QualityController
    expect((h.controller as unknown as Record<string, unknown>).deleteCase).toBeUndefined();
  });

  it('AC2: blocks Guest, User, actor spoofing, personal chat links, concurrent demotion/disable/trash via FOR SHARE lock on mutations, and preserves team data as "Admin terhapus" after purge', async () => {
    const h = createMockQualityHarness();

    expect(resolveRoutePolicy('GET', '/api/admin/quality/cases')).toBe('admin');
    expect(resolveRoutePolicy('POST', '/api/admin/quality/cases')).toBe('admin');
    expect(requiresCsrfProtection('POST', '/api/admin/quality/cases')).toBe(true);
    expect(requiresCsrfProtection('PATCH', '/api/admin/quality/cases/123')).toBe(true);

    expect(() => h.controller.listCases({} as never)).toThrow(UnauthorizedException);
    expect(() => h.controller.listCases(h.reqFor(h.regularUserId, 'user'))).toThrow(ForbiddenException);

    // Reject personal chat links (room_id non-isolated, conversation_id, request_id, turn_id, selected_context.message_id)
    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Chat pribadi', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          room_id: '550e8400-e29b-41d4-a716-446655440000',
        },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        conversation_id: '550e8400-e29b-41d4-a716-446655440000',
        case_item: { title: 'Conv link', question: 'Q?' },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Msg link', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          selected_context: [{ message_id: 'msg-private-1', role: 'user', content: 'halo' }],
        },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Turn link', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          turn_id: 'personal-turn-99',
        },
      }),
    ).rejects.toThrow(BadRequestException);

    // Valid creation uses FOR SHARE lock on users row
    const created = await h.controller.createCase(h.reqFor(h.adminAId), {
      case_item: { title: 'Kasus A', question: 'Pertanyaan A?' },
      initial_run: { exact_question: 'Pertanyaan A?', final_answer: 'Jawaban A.' },
    });
    const caseId = String(created.case_item.id);
    const runId = String(created.runs[0].id);
    expect(h.state.seenUserForShareQueries.some((q) => q.includes('FOR SHARE'))).toBe(true);

    // Interleaving test 1 (Demotion holds FOR UPDATE on users -> addFeedback waits on FOR SHARE -> demotion commits -> addFeedback unblocks & fails 403 with 0 rows)
    const demoteTx = 'tx-demote-1';
    await h.acquireUserExclusiveLock(h.adminAId, demoteTx);
    const pendingFeedback = h.controller.addFeedback(h.reqFor(h.adminAId), caseId, runId, {
      original_narrative: 'Mutasi bersamaan saat didemosi',
    });
    // Wait until addFeedback ACTUALLY reaches SELECT ... FROM users WHERE id = $1 FOR SHARE and blocks
    await vi.waitFor(() => expect(h.state.waitingForUserShare.has(h.adminAId)).toBe(true));
    expect(h.state.feedbacks.size).toBe(0);
    // Now commit demotion and release exclusive user row lock
    h.state.users.get(h.adminAId)!.role = 'user';
    h.releaseUserLocksForTx(demoteTx);
    await expect(pendingFeedback).rejects.toThrow(ForbiddenException);
    expect(h.state.feedbacks.size).toBe(0);

    // Interleaving test 2 (Trash holds FOR UPDATE on users -> addRun waits on FOR SHARE -> Trash commits -> addRun unblocks & fails 403 with 0 rows)
    h.state.users.get(h.adminAId)!.role = 'admin';
    const trashTx = 'tx-trash-1';
    await h.acquireUserExclusiveLock(h.adminAId, trashTx);
    const pendingRun = h.controller.addRun(h.reqFor(h.adminAId), caseId, {
      run: { exact_question: 'Q bersamaan Trash', final_answer: 'A' },
    });
    await vi.waitFor(() => expect(h.state.waitingForUserShare.has(h.adminAId)).toBe(true));
    h.state.users.get(h.adminAId)!.trashed_at = new Date();
    h.releaseUserLocksForTx(trashTx);
    await expect(pendingRun).rejects.toThrow(ForbiddenException);
    expect(h.state.runs.size).toBe(1);

    // Also verify disabled Admin is blocked on read & mutation
    h.state.users.get(h.adminAId)!.trashed_at = null;
    h.state.users.get(h.adminAId)!.disabled_at = new Date();
    await expect(h.controller.listCases(h.reqFor(h.adminAId))).rejects.toThrow(ForbiddenException);
    await expect(
      h.controller.addRun(h.reqFor(h.adminAId), caseId, { run: { exact_question: 'Q', final_answer: 'A' } }),
    ).rejects.toThrow(ForbiddenException);

    // Purge Admin A (ON DELETE SET NULL): Admin B retains access; Admin A becomes "Admin terhapus"
    h.purgeUserWithSetNull(h.adminAId);
    const afterPurge = await h.controller.getCaseDetail(h.reqFor(h.adminBId), caseId);
    expect(afterPurge.case_item.title).toBe('Kasus A');
    expect(afterPurge.case_item.created_by_label).toBe(QUALITY_DELETED_ADMIN_LABEL);
    expect(afterPurge.runs[0].created_by_label).toBe(QUALITY_DELETED_ADMIN_LABEL);
    expect(afterPurge.audit_events[0].actor_label).toBe(QUALITY_DELETED_ADMIN_LABEL);
  });

  it('AC3 & AC4: parallel idempotency prevents duplicates, 409 conflicts on edit/feedback/revoke without overwriting evidence, mid-tx rollback across all mutations, payload/trace limits, 503 missing schema, and trace-free list', async () => {
    const h = createMockQualityHarness();

    // PARALLEL concurrent retries with the SAME Idempotency-Key -> exactly ONE case created
    const payload = {
      case_item: { title: 'Kasus Paralel', question: 'Apakah retry paralel aman?' },
      initial_run: { exact_question: 'Apakah retry paralel aman?', final_answer: 'Aman.' },
    };
    const [p1, p2] = await Promise.all([
      h.controller.createCase(h.reqFor(h.adminAId), payload, 'idem-parallel-create'),
      h.controller.createCase(h.reqFor(h.adminBId), payload, 'idem-parallel-create'),
    ]);
    expect(p1.case_item.id).toBe(p2.case_item.id);
    expect(h.state.cases.size).toBe(1);
    expect(h.state.runs.size).toBe(1);

    const caseId = String(p1.case_item.id);
    const run1Id = String(p1.runs[0].id);

    // Parallel retry with same key & different payload -> second fails with 409
    await expect(
      h.controller.createCase(
        h.reqFor(h.adminBId),
        { case_item: { title: 'Berbeda', question: 'Berbeda?' } },
        'idem-parallel-create',
      ),
    ).rejects.toThrow(ConflictException);

    // Parallel concurrent addRun with same Idempotency-Key -> only ONE run #2 created
    const runPayload = { run: { exact_question: 'Q2', final_answer: 'A2' } };
    const [r1, r2] = await Promise.all([
      h.controller.addRun(h.reqFor(h.adminAId), caseId, runPayload, 'idem-parallel-run'),
      h.controller.addRun(h.reqFor(h.adminBId), caseId, runPayload, 'idem-parallel-run'),
    ]);
    expect(r1.runs).toHaveLength(2);
    expect(r2.runs).toHaveLength(2);
    expect(h.state.runs.size).toBe(2);

    // Parallel two-Admin edit on the SAME revision (two-tab conflict serialized via quality_cases FOR UPDATE)
    let releaseCaseLock!: () => void;
    h.state.pauseAfterCaseLockOnce = {
      caseId,
      promise: new Promise<void>((resolve) => {
        releaseCaseLock = resolve;
      }),
    };
    const editA = h.controller.updateCase(
      h.reqFor(h.adminAId),
      caseId,
      { expected_revision: 2, title: 'Judul Pemenang Admin A' },
      'idem-race-edit-a',
    );
    const editB = h.controller.updateCase(
      h.reqFor(h.adminBId),
      caseId,
      { expected_revision: 2, title: 'Judul Kalah Admin B' },
      'idem-race-edit-b',
    );
    await vi.waitFor(() => expect(h.state.waitingForCaseLock.has(caseId)).toBe(true));
    releaseCaseLock();
    const [resA, resB] = await Promise.allSettled([editA, editB]);
    expect(resA.status).toBe('fulfilled');
    expect(resB.status).toBe('rejected');
    expect((resB as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    const afterRace = await h.controller.getCaseDetail(h.reqFor(h.adminBId), caseId);
    expect(afterRace.case_item.title).toBe('Judul Pemenang Admin A');
    expect(afterRace.case_item.revision).toBe(3);

    // Mid-transaction rollback tests for createCase, addAssessment, addFeedback, addCorrection
    h.state.failNextInsertTable = 'quality_runs';
    await expect(
      h.controller.createCase(
        h.reqFor(h.adminAId),
        { case_item: { title: 'Rollback Create', question: 'Q?' }, initial_run: { exact_question: 'Q?', final_answer: 'A' } },
        'idem-rb-create',
      ),
    ).rejects.toThrow('Simulated mid-transaction run insert failure');
    expect(h.state.cases.size).toBe(1);
    expect(h.state.idempotencyKeys.has('idem-rb-create')).toBe(false);

    const asmtCountBefore = h.state.assessments.size;
    h.state.failNextInsertTable = 'quality_audit_events';
    await expect(
      h.controller.addAssessment(
        h.reqFor(h.adminAId),
        caseId,
        run1Id,
        { evaluator_id: 'codex', summary: 'Rollback assessment' },
        'idem-rb-asmt',
      ),
    ).rejects.toThrow('Simulated mid-transaction audit insert failure');
    expect(h.state.assessments.size).toBe(asmtCountBefore);
    expect(h.state.idempotencyKeys.has('idem-rb-asmt')).toBe(false);

    h.state.failNextInsertTable = 'quality_audit_events';
    await expect(
      h.controller.addFeedback(
        h.reqFor(h.adminAId),
        caseId,
        run1Id,
        { original_narrative: 'Rollback feedback' },
        'idem-rb-fb',
      ),
    ).rejects.toThrow('Simulated mid-transaction audit insert failure');
    expect(h.state.feedbacks.size).toBe(0);

    h.state.failNextInsertTable = 'quality_audit_events';
    await expect(
      h.controller.addCorrection(
        h.reqFor(h.adminAId),
        caseId,
        run1Id,
        { title: 'Rollback corr', description: 'Desc', source_evidence_checked: true },
        'idem-rb-corr',
      ),
    ).rejects.toThrow('Simulated mid-transaction audit insert failure');
    expect(h.state.corrections.size).toBe(0);

    // Feedback category update: requires expected_revision, creates v2 superseding v1 (never overwrites v1), supports 409 & idempotency
    const withFb = await h.controller.addFeedback(
      h.reqFor(h.adminAId),
      caseId,
      run1Id,
      { original_narrative: 'Narasi asli tidak boleh berubah.' },
      'idem-fb-1',
    );
    const fb1Id = String(withFb.feedbacks[0].id);
    const fbRev = Number(withFb.case_item.revision);

    await expect(
      h.controller.updateFeedbackCategories(h.reqFor(h.adminBId), caseId, fb1Id, {
        expected_revision: fbRev - 1,
        ai_interpreted_categories: [{ id: 'cat-1', category: 'sitasi', status: 'proposed' }],
      }),
    ).rejects.toThrow(ConflictException);

    const afterCat = await h.controller.updateFeedbackCategories(
      h.reqFor(h.adminBId),
      caseId,
      fb1Id,
      {
        expected_revision: fbRev,
        ai_interpreted_categories: [{ id: 'cat-1', category: 'sitasi', status: 'accepted' }],
      },
      'idem-fb-cat-1',
    );
    expect(afterCat.feedbacks).toHaveLength(2);
    expect(afterCat.feedbacks[0].ai_interpreted_categories).toEqual([]);
    expect(afterCat.feedbacks[1].version).toBe(2);
    expect(afterCat.feedbacks[1].supersedes_feedback_id).toBe(fb1Id);
    expect(afterCat.feedbacks[1].original_narrative).toBe('Narasi asli tidak boleh berubah.');

    // Idempotent retry of updateFeedbackCategories does not create v3
    const catRetry = await h.controller.updateFeedbackCategories(
      h.reqFor(h.adminBId),
      caseId,
      fb1Id,
      {
        expected_revision: fbRev,
        ai_interpreted_categories: [{ id: 'cat-1', category: 'sitasi', status: 'accepted' }],
      },
      'idem-fb-cat-1',
    );
    expect(catRetry.feedbacks).toHaveLength(2);

    // Attempting to update already-superseded v1 even with latest expected_revision MUST fail with 409 (no branching!)
    await expect(
      h.controller.updateFeedbackCategories(
        h.reqFor(h.adminAId),
        caseId,
        fb1Id,
        {
          expected_revision: Number(afterCat.case_item.revision),
          ai_interpreted_categories: [{ id: 'cat-branch', category: 'cabang', status: 'proposed' }],
        },
        'idem-fb-cat-branch',
      ),
    ).rejects.toThrow(ConflictException);
    expect(h.state.feedbacks.size).toBe(2);

    // Correction revoke: requires expected_revision, supports 409 & idempotency, second Admin CANNOT overwrite original revoked_by/reason
    const withCorr = await h.controller.addCorrection(
      h.reqFor(h.adminAId),
      caseId,
      run1Id,
      { title: 'Koreksi 1', description: 'Isi koreksi', source_evidence_checked: true },
      'idem-corr-1',
    );
    const corrId = String(withCorr.corrections[0].id);
    const corrRev = Number(withCorr.case_item.revision);

    await expect(
      h.controller.revokeCorrection(h.reqFor(h.adminBId), caseId, corrId, {
        expected_revision: corrRev - 1,
        reason: 'Revisi basi',
      }),
    ).rejects.toThrow(ConflictException);

    const revoked = await h.controller.revokeCorrection(
      h.reqFor(h.adminBId),
      caseId,
      corrId,
      { expected_revision: corrRev, reason: 'Bukti sudah usang' },
      'idem-rev-corr-1',
    );
    expect(revoked.corrections[0].status).toBe('revoked');
    expect(revoked.corrections[0].revoked_by_label).toBe('Admin Dua');
    expect(revoked.corrections[0].revoked_reason).toBe('Bukti sudah usang');

    // Second Admin attempting to revoke again -> 409 without overwriting Admin Dua's revocation
    await expect(
      h.controller.revokeCorrection(
        h.reqFor(h.adminAId),
        caseId,
        corrId,
        { expected_revision: Number(revoked.case_item.revision), reason: 'Alasan timpa' },
        'idem-rev-corr-2',
      ),
    ).rejects.toThrow(ConflictException);
    const verifyRevokeIntact = await h.controller.getCaseDetail(h.reqFor(h.adminAId), caseId);
    expect(verifyRevokeIntact.corrections[0].revoked_by_label).toBe('Admin Dua');
    expect(verifyRevokeIntact.corrections[0].revoked_reason).toBe('Bukti sudah usang');

    // Oversized payload & oversized trace -> 413
    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Besar', question: 'Q', objective: 'x'.repeat(2_200_000) },
      }),
    ).rejects.toThrow(PayloadTooLargeException);

    await expect(
      h.controller.addRun(h.reqFor(h.adminAId), caseId, {
        run: {
          exact_question: 'Trace besar',
          final_answer: 'OK',
          evaluation_trace: {
            retrieved_hits: Array.from({ length: 25 }, (_, i) => ({ evidence_id: `ev_${i}`, rank: i + 1 })),
          },
        },
      }),
    ).rejects.toThrow(PayloadTooLargeException);

    // Paginated list NEVER returns evaluation_trace or final_answer (AC4)
    const listRes = await h.controller.listCases(h.reqFor(h.adminAId), '1', '10');
    expect(listRes.items).toHaveLength(1);
    expect('evaluation_trace' in (listRes.items[0] as unknown as Record<string, unknown>)).toBe(false);
    expect('final_answer' in (listRes.items[0] as unknown as Record<string, unknown>)).toBe(false);

    // Schema not ready -> /status returns schema_ready: false; data endpoints return 503
    h.state.schemaReady = false;
    const status = await h.controller.getStatus(h.reqFor(h.adminAId));
    expect(status.schema_ready).toBe(false);
    expect(status.learning_enabled).toBe(false);
    expect(status.simulation_enabled).toBe(false);
    await expect(h.controller.listCases(h.reqFor(h.adminAId))).rejects.toThrow(ServiceUnavailableException);
  });

  it('AC6 & AC7: separates antigravity/codex assessments, rejects simulated_user/real_user (nested), rejects client runtime/server provenance on ALL metadata fields, preserves unknown version provenance, and binds late corrections to original run', async () => {
    const h = createMockQualityHarness();

    // Reject client claiming provenance: 'runtime' on profile, model, OR app_version
    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Spoof profile runtime', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          metadata: { profile: { value: 'original', provenance: 'runtime' } },
        },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Spoof model runtime', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          metadata: { model: { value: 'gemma-4-e4b', provenance: 'runtime' } },
        },
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.createCase(h.reqFor(h.adminAId), {
        case_item: { title: 'Spoof app_version runtime', question: 'Q?' },
        initial_run: {
          exact_question: 'Q?',
          final_answer: 'A.',
          metadata: { app_version: { value: 'v2.0.0', provenance: 'runtime' } },
        },
      }),
    ).rejects.toThrow(BadRequestException);

    // Legacy answer without version -> stays unknown after save & reload
    const created = await h.controller.createCase(h.reqFor(h.adminAId), {
      case_item: { title: 'Target Tunggal', question: 'Berapa tarif BPHTB?' },
      initial_run: {
        origin: 'normal_chat_marked',
        exact_question: 'Berapa tarif BPHTB?',
        final_answer: 'Tarif BPHTB 5% sesuai Perda 1/2024 [1].',
        metadata: {
          profile: { value: 'original', provenance: 'user_input' },
          model: { value: 'gemma-4-e4b', provenance: 'user_input' },
        },
      },
    });
    const caseId = String(created.case_item.id);
    const run1Id = String(created.runs[0].id);

    const reloaded = await h.controller.getCaseDetail(h.reqFor(h.adminBId), caseId);
    const run1Meta = reloaded.runs[0].metadata as Record<string, { value: string; provenance: string }>;
    expect(run1Meta.app_version).toEqual({ value: 'unknown', provenance: 'unknown' });
    expect(run1Meta.build_id).toEqual({ value: 'unknown', provenance: 'unknown' });
    expect(run1Meta.corpus_version).toEqual({ value: 'unknown', provenance: 'unknown' });
    expect(run1Meta.profile).toEqual({ value: 'original', provenance: 'user_input' });

    // Two Admins submit antigravity & codex assessments on the same run_id
    await h.controller.addAssessment(h.reqFor(h.adminAId), caseId, run1Id, {
      evaluator_id: 'antigravity',
      evaluator_role: 'self_evaluator',
      evaluator_label: 'Antigravity',
      verdict: 'PASS',
      summary: 'Sesuai dasar hukum.',
    });
    await h.controller.addAssessment(h.reqFor(h.adminBId), caseId, run1Id, {
      evaluator_id: 'codex',
      evaluator_role: 'independent_evaluator',
      evaluator_label: 'Codex',
      verdict: 'PASS WITH NOTES',
      summary: 'Perlu sebutkan NPOPTKP.',
    });
    await h.controller.addAssessment(h.reqFor(h.adminBId), caseId, run1Id, {
      evaluator_id: 'codex',
      evaluator_role: 'independent_evaluator',
      evaluator_label: 'Codex',
      verdict: 'FAIL',
      severity: 'HIGH',
      summary: 'NPOPTKP wajib disebutkan.',
    });

    // Reject simulated_user & real_user claims (top-level & nested) without mutating DB
    const countBefore = h.state.assessments.size;
    await expect(
      h.controller.addAssessment(h.reqFor(h.adminAId), caseId, run1Id, {
        evaluator_id: 'antigravity',
        entry_source: 'simulated_user',
        summary: 'Palsu',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.addFeedback(h.reqFor(h.adminAId), caseId, run1Id, {
        original_narrative: 'Nested real_user',
        ai_interpreted_categories: [{ id: 'c1', category: 'uji', source: 'real_user' }],
      }),
    ).rejects.toThrow(BadRequestException);
    expect(h.state.assessments.size).toBe(countBefore);

    // Manual version on run #2 stays user_input; late correction binds to run #1
    const withRun2 = await h.controller.addRun(h.reqFor(h.adminBId), caseId, {
      run: {
        origin: 'regression_replay',
        exact_question: 'Berapa tarif BPHTB?',
        final_answer: 'Jawaban replay baru.',
        metadata: {
          app_version: { value: 'v2.0.0-manual', provenance: 'user_input' },
          build_id: { value: 'b-manual', provenance: 'user_input' },
          corpus_version: { value: 'c-manual', provenance: 'user_input' },
        },
      },
    });
    const run2Meta = withRun2.runs[1].metadata as Record<string, { value: string; provenance: string }>;
    expect(run2Meta.app_version).toEqual({ value: 'v2.0.0-manual', provenance: 'user_input' });

    const withLateCorr = await h.controller.addCorrection(h.reqFor(h.adminAId), caseId, run1Id, {
      title: 'Koreksi terlambat putaran 1',
      description: 'Tetap terikat pada putaran awal.',
      source_evidence_checked: true,
    });
    expect(withLateCorr.corrections[0].run_id).toBe(run1Id);

    // Purge Admin A: antigravity keeps run_id & entry_source='internal_admin', actor becomes Admin terhapus
    h.purgeUserWithSetNull(h.adminAId);
    const afterPurge = await h.controller.getCaseDetail(h.reqFor(h.adminBId), caseId);
    const agyAfter = afterPurge.assessments.find((a) => a.evaluator_id === 'antigravity');
    expect(agyAfter?.run_id).toBe(run1Id);
    expect(agyAfter?.entry_source).toBe('internal_admin');
    expect(agyAfter?.actor_label).toBe(QUALITY_DELETED_ADMIN_LABEL);
  });

  it('SQL 0015 migration is idempotent, additive, uses ON DELETE SET NULL on users FKs, and never touches documents/pgvector', () => {
    const sqlPath = join(__dirname, '..', 'src', 'db', 'migrations', '0015_quality_lab.sql');
    const sql = readFileSync(sqlPath, 'utf8');
    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    for (const table of REQUIRED_QUALITY_TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    const sqlNoComments = sql.replace(/^--.*$/gm, '');
    expect(sqlNoComments).toContain('uq_quality_feedbacks_supersedes');
    expect(sqlNoComments).toContain('REFERENCES users(id) ON DELETE SET NULL');
    expect(sqlNoComments).not.toMatch(/REFERENCES\s+users\(id\)\s+ON\s+DELETE\s+CASCADE/i);
    expect(sqlNoComments).not.toMatch(/DROP\s+TABLE|TRUNCATE|document_chunks|embedding/i);
  });

  it('1B-1b / AC6: validateRunCreate validates multi-turn selected_context references, rejects forbidden/PII/oversized/user-ref/internal-unconsented inputs, downgrades false complete claims, and keeps legacy compatibility across original & lite', () => {
    for (const profile of ['original', 'lite'] as const) {
      // 1. Valid multi-turn payload with assistant references and complete context_snapshot
      const valid = validateRunCreate({
        exact_question: 'Lanjutkan penjelasan pengurangan PBB untuk pensiunan?',
        origin: 'explicit_capture',
        room_id: `eval_test_${profile}_1`,
        terminal_status: 'done',
        final_answer: 'Pengurangan maksimal 50% sesuai Perda Sintetis [1].',
        selected_context: [
          { role: 'user', content: 'Apa syarat pengurangan PBB?' },
          {
            role: 'assistant',
            content: 'Syarat pengurangan diatur dalam Perda Sintetis [1].',
            references: [
              {
                citation_number: 1,
                document_id: 'doc_perda_1',
                chunk_id: 'chk_perda_1',
                title: 'Perda Sintetis 1/2099',
                page: 12,
                legal_path: 'Pasal 12',
                source_type: 'km_zip',
                excerpt: 'Pengurangan diberikan paling tinggi 50%.',
              },
            ],
            reference_status: 'recorded',
            had_effective_references: true,
          },
        ],
        metadata: {
          profile: { value: profile, provenance: 'user_input' },
          model: { value: profile === 'original' ? 'gemma-4-e4b' : 'gemma-4-lite', provenance: 'user_input' },
          context_snapshot: {
            request_theme: 'PBB-P2',
            request_mode: 'konsultasi',
            original_message_count: 2,
            selected_message_count: 2,
            completeness: 'complete',
            limitations: [],
          },
        },
      });
      expect(valid.selected_context.length).toBe(2);
      const ctxMsg1 = valid.selected_context[1] as Record<string, unknown>;
      expect((ctxMsg1.references as Array<Record<string, unknown>>)[0].chunk_id).toBe('chk_perda_1');
      expect((valid.metadata.context_snapshot as Record<string, unknown>).completeness).toBe('complete');

      // 2. Legacy payload without references or context_snapshot still passes
      const legacy = validateRunCreate({
        exact_question: 'Pertanyaan legacy?',
        selected_context: [
          { role: 'user', content: 'Halo' },
          { role: 'assistant', content: 'Halo, silakan bertanya.' },
        ],
        metadata: {
          profile: { value: profile, provenance: 'user_input' },
        },
      });
      expect(legacy.selected_context.length).toBe(2);
    }

    // 3. Rejects >24 context messages, >4000 char message, >8000 char question (NO silent truncation)
    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: Array.from({ length: 25 }, () => ({ role: 'user', content: 'ok' })),
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [{ role: 'user', content: 'A'.repeat(4001) }],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q'.repeat(8001),
      }),
    ).toThrow(BadRequestException);

    // 4. Rejects user-role references, >12 refs, forbidden ref keys, raw URLs/paths, unredacted PII, message_id
    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          { role: 'user', content: 'Halo', references: [{ citation_number: 1, title: 'Ref' }] },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          {
            role: 'assistant',
            content: 'A',
            references: Array.from({ length: 13 }, (_, i) => ({
              citation_number: i + 1,
              title: `Ref ${i + 1}`,
            })),
          },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          {
            role: 'assistant',
            content: 'A',
            references: [{ citation_number: 1, title: 'Ref', source_url: 'https://example.com' }],
          },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          { role: 'user', content: 'NIK saya 3171012345678901' },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          {
            role: 'assistant',
            content: 'A',
            references: [{ citation_number: 1, title: 'Ref', excerpt: 'Bearer sk_secret_token_123456' }],
          },
        ],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [{ role: 'user', content: 'Halo', message_id: 'priv_msg_9' }],
      }),
    ).toThrow(BadRequestException);

    // 5. Rejects internal snippet without explicit internal_snippets_included consent
    expect(() =>
      validateRunCreate({
        exact_question: 'Q?',
        selected_context: [
          {
            role: 'assistant',
            content: 'A',
            references: [
              {
                citation_number: 1,
                title: 'Excel Internal',
                source_type: 'direct_excel',
                is_internal: true,
                excerpt: 'Cuplikan internal tanpa izin',
              },
            ],
          },
        ],
      }),
    ).toThrow(BadRequestException);

    // 6. Server downgrades fake client completeness='complete' when counts/flags contradict it
    const downgraded = validateRunCreate({
      exact_question: 'Q?',
      selected_context: [{ role: 'user', content: 'Pesan 1' }],
      metadata: {
        context_snapshot: {
          request_theme: 'PBB-P2',
          request_mode: 'konsultasi',
          original_message_count: 4,
          selected_message_count: 1,
          completeness: 'complete',
          limitations: [],
        },
      },
    });
    expect((downgraded.metadata.context_snapshot as Record<string, unknown>).completeness).toBe('partial');
  });
});
