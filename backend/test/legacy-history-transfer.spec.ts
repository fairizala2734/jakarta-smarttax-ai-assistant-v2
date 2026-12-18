import { describe, expect, it } from 'vitest';
import {
  applyLegacyHistoryTransfer,
  type HistorySessionRecord,
  planLegacyHistoryTransfer,
  type QueryableClient,
  verifyLegacyHistoryTransfer,
} from '../src/conversations/legacy-history-transfer';

interface MockTransferDb {
  users: Array<{ id: string; role: string; status: string }>;
  history: Record<
    string,
    { revision: number; active_session_id: string | null; sessions_json: HistorySessionRecord[] }
  >;
  conversations: Array<{ id: string; account_id: string; title: string }>;
  messages: Array<{ id: string; conversation_id: string; content: string }>;
  roomMemories: Array<{
    conversation_id: string;
    summary_text: string;
    facts_json: Record<string, unknown>;
  }>;
  activeMemoryJobs: number;
  faultAt?: 'after_target_upsert' | 'after_conv_update' | 'corrupt_target_verify';
}

const ADMIN_UUID = '11111111-1111-4111-8111-111111111111';
const USER_UUID = '22222222-2222-4222-8222-222222222222';
const THIRD_UUID = '33333333-3333-4333-8333-333333333333';
const LEGACY_UUID_ROOM = '44444444-4444-4444-8444-444444444444';

function createFixtureDb(overrides: Partial<MockTransferDb> = {}): MockTransferDb {
  return {
    users: [
      { id: ADMIN_UUID, role: 'admin', status: 'active' },
      { id: USER_UUID, role: 'user', status: 'active' },
      { id: THIRD_UUID, role: 'user', status: 'active' },
    ],
    history: {
      'local-developer': {
        revision: 7,
        active_session_id: 'session-text-1',
        sessions_json: [
          {
            id: 'session-text-1',
            title: 'Tarif PBB-P2 2024',
            theme: 'PBB-P2',
            pinned: true,
            saved: true,
            updatedAt: 1700000500000,
            messagesLoaded: true,
            messages: [
              { id: 'm1', role: 'user', content: 'Berapa tarif PBB-P2?' },
              {
                id: 'm2',
                role: 'assistant',
                content: 'Tarif tertinggi 0,5% [1].',
                references: [{ number: 1, title: 'Perda 1/2024', page: 12 }],
              },
            ],
            continuationMeta: { continuedFrom: 'session-old' },
          },
          {
            id: LEGACY_UUID_ROOM,
            title: 'Simulasi BPHTB',
            theme: 'BPHTB',
            pinned: false,
            saved: true,
            updatedAt: 1700000300000,
            messagesLoaded: true,
            messages: [
              { id: 'm3', role: 'user', content: 'Hitung BPHTB' },
              { id: 'm4', role: 'assistant', content: 'Hasil BPHTB Rp 5.000.000.' },
            ],
          },
        ],
      },
      'local-default': {
        revision: 2,
        active_session_id: null,
        sessions_json: [
          {
            id: 'session-default-other',
            title: 'Sisa local-default terpisah',
            updatedAt: 1700000100000,
            messagesLoaded: true,
            messages: [{ id: 'md1', role: 'user', content: 'Tes default' }],
          },
        ],
      },
      [ADMIN_UUID]: {
        revision: 3,
        active_session_id: 'session-admin-existing',
        sessions_json: [
          {
            id: 'session-admin-existing',
            title: 'Chat Baru Admin',
            theme: 'PBJT',
            pinned: false,
            saved: false,
            updatedAt: 1700000900000,
            messagesLoaded: true,
            messages: [{ id: 'ma1', role: 'user', content: 'Halo Admin' }],
          },
        ],
      },
      [USER_UUID]: {
        revision: 5,
        active_session_id: 'session-user-1',
        sessions_json: [
          {
            id: 'session-user-1',
            title: 'Chat Pribadi User',
            updatedAt: 1700000800000,
            messagesLoaded: true,
            messages: [{ id: 'mu1', role: 'user', content: 'Privasi User' }],
          },
        ],
      },
      [THIRD_UUID]: {
        revision: 1,
        active_session_id: 'session-third-1',
        sessions_json: [
          {
            id: 'session-third-1',
            title: 'Chat Akun Ketiga',
            updatedAt: 1700000700000,
            messagesLoaded: true,
            messages: [{ id: 'mt1', role: 'user', content: 'Privasi Ketiga' }],
          },
        ],
      },
    },
    conversations: [
      { id: LEGACY_UUID_ROOM, account_id: 'local-developer', title: 'Simulasi BPHTB' },
    ],
    messages: [
      { id: 'msg-rel-1', conversation_id: LEGACY_UUID_ROOM, content: 'Hitung BPHTB' },
    ],
    roomMemories: [
      {
        conversation_id: LEGACY_UUID_ROOM,
        summary_text: 'Ringkasan BPHTB',
        facts_json: { account_id: 'local-developer', topic: 'BPHTB' },
      },
    ],
    activeMemoryJobs: 0,
    ...overrides,
  };
}

function createMockPgClient(db: MockTransferDb): QueryableClient & {
  rolledBack: number;
  committed: number;
} {
  let snapshot: MockTransferDb | null = null;
  let readOnly = false;
  let rolledBack = 0;
  let committed = 0;

  return {
    get rolledBack() {
      return rolledBack;
    },
    get committed() {
      return committed;
    },
    async query<T = Record<string, unknown>>(text: string, values: unknown[] = []) {
      const res = await (async (): Promise<{ rows: unknown[]; rowCount?: number }> => {
      const sql = text.trim();
      if (/^BEGIN TRANSACTION READ ONLY/i.test(sql)) {
        readOnly = true;
        return { rows: [] };
      }
      if (/^BEGIN\b/i.test(sql)) {
        readOnly = false;
        snapshot = structuredClone(db);
        return { rows: [] };
      }
      if (/^COMMIT\b/i.test(sql)) {
        snapshot = null;
        readOnly = false;
        committed += 1;
        return { rows: [] };
      }
      if (/^ROLLBACK\b/i.test(sql)) {
        if (!readOnly && snapshot) {
          db.users = snapshot.users;
          db.history = snapshot.history;
          db.conversations = snapshot.conversations;
          db.messages = snapshot.messages;
          db.roomMemories = snapshot.roomMemories;
        }
        snapshot = null;
        readOnly = false;
        rolledBack += 1;
        return { rows: [] };
      }
      if (readOnly && /^(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
        throw new Error('read-only transaction violation');
      }
      if (sql.includes('pg_advisory_xact_lock') || sql.includes('FOR UPDATE')) {
        return { rows: [] };
      }
      if (sql.includes('FROM users WHERE id = $1')) {
        const u = db.users.find((x) => x.id === values[0]);
        return { rows: u ? [u] : [] };
      }
      if (sql.includes("to_regclass('pgboss.job')")) {
        return { rows: [{ exists: true }] };
      }
      if (sql.includes('FROM pgboss.job')) {
        return { rows: [{ c: String(db.activeMemoryJobs) }] };
      }
      if (sql.includes('FROM account_history_state WHERE account_id = $1')) {
        const row = db.history[String(values[0])];
        if (!row) return { rows: [] };
        const castToText = sql.includes('sessions_json::text');
        const rawVal =
          db.faultAt === 'corrupt_target_verify' && values[0] === ADMIN_UUID && row.revision > 3
            ? row.sessions_json.slice(0, 1)
            : row.sessions_json;
        // Mimic real pg driver: only return raw JSON text when SQL explicitly casts sessions_json::text;
        // otherwise return parsed JS object (where >15-digit integers would already have lost precision).
        const sessionsVal = castToText
          ? typeof rawVal === 'string'
            ? rawVal
            : JSON.stringify(rawVal)
          : typeof rawVal === 'string'
            ? JSON.parse(rawVal)
            : structuredClone(rawVal);
        return {
          rows: [
            {
              account_id: String(values[0]),
              revision: row.revision,
              active_session_id: row.active_session_id,
              sessions_json: sessionsVal,
            },
          ],
        };
      }
      if (sql.includes('FROM account_history_state') && sql.includes('NOT IN')) {
        const excluded = new Set(values.map(String));
        const count = Object.keys(db.history).filter((k) => !excluded.has(k)).length;
        return { rows: [{ c: String(count) }] };
      }
      if (sql.includes('FROM conversations') && sql.includes('account_id <> $2')) {
        const ids = new Set((values[0] as string[]) || []);
        const rows = db.conversations
          .filter((c) => ids.has(c.id) && c.account_id !== values[1])
          .map((c) => ({ id: c.id, account_id: c.account_id }));
        return { rows };
      }
      if (sql.includes('COUNT(*)::text AS c FROM conversations WHERE account_id = $1')) {
        const count = db.conversations.filter((c) => c.account_id === values[0]).length;
        return { rows: [{ c: String(count) }] };
      }
      if (sql.includes('FROM conversations') && sql.includes('WHERE account_id = $1')) {
        const rows = db.conversations
          .filter((c) => c.account_id === values[0])
          .map((c) => ({ id: c.id, account_id: c.account_id }));
        return { rows };
      }
      if (sql.includes('FROM messages WHERE conversation_id = ANY')) {
        const ids = new Set((values[0] as string[]) || []);
        const c = db.messages.filter((m) => ids.has(m.conversation_id)).length;
        return { rows: [{ c: String(c) }] };
      }
      if (sql.includes('FROM room_memories') && sql.includes('COUNT(*)::text AS c')) {
        const ids = new Set((values[0] as string[]) || []);
        const expectedOwner = String(values[1]);
        const c = db.roomMemories.filter(
          (m) => ids.has(m.conversation_id) && m.facts_json?.account_id === expectedOwner,
        ).length;
        return { rows: [{ c: String(c) }] };
      }
      if (sql.includes('FROM room_memories') && sql.includes('facts_account_id')) {
        const ids = new Set((values[0] as string[]) || []);
        const rows = db.roomMemories
          .filter((m) => ids.has(m.conversation_id))
          .map((m) => ({
            conversation_id: m.conversation_id,
            facts_account_id: (m.facts_json?.account_id as string) ?? null,
          }));
        return { rows };
      }
      if (sql.startsWith('INSERT INTO account_history_state')) {
        const acctId = String(values[0]);
        db.history[acctId] = {
          revision: Number(values[1]),
          active_session_id: (values[2] as string | null) ?? null,
          sessions_json: JSON.parse(String(values[3])),
        };
        if (db.faultAt === 'after_target_upsert') {
          throw new Error('injected_fault_after_target_upsert');
        }
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE conversations')) {
        const targetId = String(values[0]);
        const ids = new Set((values[1] as string[]) || []);
        const srcId = String(values[2]);
        let count = 0;
        for (const c of db.conversations) {
          if (ids.has(c.id) && c.account_id === srcId) {
            c.account_id = targetId;
            count += 1;
          }
        }
        if (db.faultAt === 'after_conv_update') {
          throw new Error('injected_fault_after_conv_update');
        }
        return { rows: [], rowCount: count };
      }
      if (sql.startsWith('UPDATE room_memories')) {
        const targetId = String(values[0]);
        const ids = new Set((values[1] as string[]) || []);
        let count = 0;
        for (const m of db.roomMemories) {
          if (ids.has(m.conversation_id)) {
            m.facts_json = { ...m.facts_json, account_id: targetId };
            count += 1;
          }
        }
        return { rows: [], rowCount: count };
      }
      if (sql.startsWith('UPDATE account_history_state')) {
        const rev = Number(values[0]);
        const acctId = String(values[1]);
        db.history[acctId] = {
          revision: rev,
          active_session_id: null,
          sessions_json: [],
        };
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
      })();
      return res as { rows: T[]; rowCount?: number };
    },
  };
}

describe('Legacy History Transfer (AC4 & AC5)', () => {
  it('AC4: transfers mixed text + UUID rooms preserving exact content, citations, pinned/saved, activeSessionId, memories, while leaving User, third account, and local-default untouched', async () => {
    const db = createFixtureDb();
    const userBefore = structuredClone(db.history[USER_UUID]);
    const thirdBefore = structuredClone(db.history[THIRD_UUID]);
    const defaultBefore = structuredClone(db.history['local-default']);

    const client = createMockPgClient(db);
    const plan = await planLegacyHistoryTransfer({
      client,
      instanceFingerprint: 'inst-lite-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });

    expect(plan.can_apply).toBe(true);
    expect(plan.source.room_count).toBe(2);
    expect(plan.source.text_room_count).toBe(1);
    expect(plan.source.uuid_room_count).toBe(1);
    expect(plan.source.message_count).toBe(4);
    expect(plan.target.room_count).toBe(1);
    expect(plan.target.message_count).toBe(1);
    expect(plan.merged_preview.expected_room_count).toBe(3);
    expect(plan.merged_preview.expected_message_count).toBe(5);
    expect(plan.merged_preview.active_session_id_strategy).toBe('keep_admin');
    expect(plan.out_of_scope_counts.other_legacy_source_rooms).toBe(1);

    const applied = await applyLegacyHistoryTransfer({
      client,
      instanceFingerprint: 'inst-lite-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
      expectedPlanFingerprint: plan.plan_fingerprint,
      backupVerified: true,
      writesFrozenConfirmed: true,
    });

    expect(applied.applied).toBe(true);
    expect(applied.idempotent_noop).toBe(false);
    expect(applied.final_target_rooms).toBe(3);
    expect(applied.final_target_messages).toBe(5);
    expect(applied.transferred_conversations).toBe(1);
    expect(applied.updated_room_memories).toBe(1);
    expect(applied.target_revision_after).toBe(4);
    expect(applied.source_revision_after).toBe(8);

    // Pinned room stays first; admin active session preserved; room_memories owner updated without losing topic
    expect(db.history[ADMIN_UUID].sessions_json[0].id).toBe('session-text-1');
    expect(db.history[ADMIN_UUID].active_session_id).toBe('session-admin-existing');
    expect(db.history['local-developer'].sessions_json).toEqual([]);
    expect(db.conversations[0].account_id).toBe(ADMIN_UUID);
    expect(db.roomMemories[0].facts_json).toEqual({ account_id: ADMIN_UUID, topic: 'BPHTB' });

    // User, third account, and separate local-default candidate are byte-for-byte untouched
    expect(db.history[USER_UUID]).toEqual(userBefore);
    expect(db.history[THIRD_UUID]).toEqual(thirdBefore);
    expect(db.history['local-default']).toEqual(defaultBefore);

    // Post-commit verify on a fresh read-only connection passes
    const verifyClient = createMockPgClient(db);
    const verified = await verifyLegacyHistoryTransfer({
      client: verifyClient,
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
      expectedTargetRooms: 3,
      expectedTargetMessages: 5,
      expectedTargetRevision: 4,
    });
    expect(verified.verified).toBe(true);
    expect(verified.issues).toEqual([]);

    // Re-running on now-empty source is a safe idempotent no-op without bumping revisions
    const plan2 = await planLegacyHistoryTransfer({
      client: createMockPgClient(db),
      instanceFingerprint: 'inst-lite-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });
    const noop = await applyLegacyHistoryTransfer({
      client: createMockPgClient(db),
      instanceFingerprint: 'inst-lite-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
      expectedPlanFingerprint: plan2.plan_fingerprint,
      backupVerified: true,
      writesFrozenConfirmed: true,
    });
    expect(noop.applied).toBe(false);
    expect(noop.idempotent_noop).toBe(true);
    expect(noop.target_revision_after).toBe(4);
    expect(noop.source_revision_after).toBe(8);
  });

  it('AC5: rejects stale fingerprint, non-admin target, room collisions, incomplete rooms, active jobs, and rolls back completely on mid-transaction faults', async () => {
    // 1. Stale fingerprint rejected with zero mutations
    const db1 = createFixtureDb();
    const snap1 = structuredClone(db1);
    const client1 = createMockPgClient(db1);
    const plan1 = await planLegacyHistoryTransfer({
      client: client1,
      instanceFingerprint: 'inst-orig-1',
      profile: 'original',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });
    // Mutate state after dry-run
    db1.history['local-developer'].revision = 99;
    await expect(
      applyLegacyHistoryTransfer({
        client: client1,
        instanceFingerprint: 'inst-orig-1',
        profile: 'original',
        sourceAccountId: 'local-developer',
        targetAdminId: ADMIN_UUID,
        expectedPlanFingerprint: plan1.plan_fingerprint,
        backupVerified: true,
        writesFrozenConfirmed: true,
      }),
    ).rejects.toThrow(/plan fingerprint tidak cocok/i);
    expect(db1.history[ADMIN_UUID]).toEqual(snap1.history[ADMIN_UUID]);

    // 2. Target is non-Admin User -> blocked
    const planNonAdmin = await planLegacyHistoryTransfer({
      client: createMockPgClient(createFixtureDb()),
      instanceFingerprint: 'inst-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: USER_UUID,
    });
    expect(planNonAdmin.can_apply).toBe(false);
    expect(planNonAdmin.blockers.join(' ')).toContain('bukan Admin aktif');

    // 3. Active room-memory-summarize job -> blocked
    const planActiveJob = await planLegacyHistoryTransfer({
      client: createMockPgClient(createFixtureDb({ activeMemoryJobs: 2 })),
      instanceFingerprint: 'inst-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });
    expect(planActiveJob.can_apply).toBe(false);
    expect(planActiveJob.blockers.join(' ')).toContain('room-memory-summarize');

    // 4. Incomplete room (messagesLoaded: false) + room ID collision -> blocked
    const dbBad = createFixtureDb();
    dbBad.history['local-developer'].sessions_json.push({
      id: 'session-admin-existing',
      title: 'Collision',
      messagesLoaded: false,
      messages: [],
    });
    const planBad = await planLegacyHistoryTransfer({
      client: createMockPgClient(dbBad),
      instanceFingerprint: 'inst-1',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });
    expect(planBad.can_apply).toBe(false);
    expect(planBad.blockers.some((b) => b.includes('Konflik ID room'))).toBe(true);
    expect(planBad.blockers.some((b) => b.includes('tidak lengkap'))).toBe(true);

    // 5. Fault injection at 3 points inside transaction -> full ROLLBACK with zero partial changes
    for (const faultAt of [
      'after_target_upsert',
      'after_conv_update',
      'corrupt_target_verify',
    ] as const) {
      const dbFault = createFixtureDb({ faultAt });
      const before = structuredClone(dbFault);
      const c = createMockPgClient(dbFault);
      const p = await planLegacyHistoryTransfer({
        client: c,
        instanceFingerprint: 'inst-fault',
        profile: 'original',
        sourceAccountId: 'local-developer',
        targetAdminId: ADMIN_UUID,
      });
      await expect(
        applyLegacyHistoryTransfer({
          client: c,
          instanceFingerprint: 'inst-fault',
          profile: 'original',
          sourceAccountId: 'local-developer',
          targetAdminId: ADMIN_UUID,
          expectedPlanFingerprint: p.plan_fingerprint,
          backupVerified: true,
          writesFrozenConfirmed: true,
        }),
      ).rejects.toThrow();

      expect(c.rolledBack).toBeGreaterThanOrEqual(1);
      expect(dbFault.history).toEqual(before.history);
      expect(dbFault.conversations).toEqual(before.conversations);
      expect(dbFault.roomMemories).toEqual(before.roomMemories);
    }

    // 6. Precision-unsafe 16+-digit integer literal in raw JSON string is blocked before mutation
    const dbUnsafe = createFixtureDb();
    (dbUnsafe.history['local-developer'] as unknown as { sessions_json: unknown }).sessions_json =
      '[{"id":"session-precision-1","updatedAt":9007199254740993,"messagesLoaded":true,"messages":[]}]';
    const planUnsafe = await planLegacyHistoryTransfer({
      client: createMockPgClient(dbUnsafe),
      instanceFingerprint: 'inst-prec',
      profile: 'lite',
      sourceAccountId: 'local-developer',
      targetAdminId: ADMIN_UUID,
    });
    expect(planUnsafe.can_apply).toBe(false);
    expect(planUnsafe.blockers.join(' ')).toContain('kehilangan presisi');
  });
});
