import { describe, expect, it } from 'vitest';
import {
  bootstrapFirstAdminTransactional,
  inspectEnvironmentReadOnly,
  maskIdentifier,
  verifyTargetDatabaseMetadata,
} from '../src/auth/account-setup.service';
import { runAccountSetupCli } from '../src/auth/account-setup.cli';
import type { QueryableClient } from '../src/conversations/legacy-history-transfer';

interface MockDbState {
  systemId: string | null;
  dbOid: string | null;
  dbName: string;
  port: number | null;
  embeddingColType: string | null;
  tables: string[];
  userCols: string[];
  sessionCols: string[];
  indexes: string[];
  users: Array<{
    id: string;
    email: string;
    email_normalized: string;
    username: string;
    username_normalized: string;
    name: string;
    unit_kerja: string | null;
    password_hash: string | null;
    role: string;
    status: string;
    approved_by: string | null;
    approved_at: string | null;
    created_at: string;
  }>;
  preferences: Array<{
    user_id: string;
    theme: string;
    font_size: string;
    privacy_contribution: string;
    privacy_version: string;
    terms_accepted_at: string | null;
  }>;
  historyRows: Record<string, { revision: number; sessions_json: unknown[] }>;
  conversations: Array<{ id: string; account_id: string }>;
  roomMemories: Array<{ conversation_id: string }>;
  activeJobs: number;
  failOnPreferenceUpsert?: boolean;
  readOnlyViolation?: boolean;
  lockHeld?: boolean;
}

function createReadyState(overrides: Partial<MockDbState> = {}): MockDbState {
  return {
    systemId: '7340192837465512345',
    dbOid: '16384',
    dbName: 'jst_v2_lite',
    port: 5432,
    embeddingColType: 'vector(384)',
    tables: [
      'documents',
      'document_chunks',
      'conversations',
      'messages',
      'room_memories',
      'users',
      'sessions',
      'account_history_state',
      'user_preferences',
      'user_consent_history',
      'account_invitations',
      'account_action_tokens',
    ],
    userCols: [
      'id',
      'email',
      'username',
      'username_normalized',
      'email_normalized',
      'unit_kerja',
      'password_hash',
      'status',
      'approved_by',
      'approved_at',
    ],
    sessionCols: [
      'id',
      'user_id',
      'token_hash',
      'idle_expires_at',
      'revoked_at',
      'user_agent',
      'ip_hint',
      'last_seen_at',
    ],
    indexes: [
      'idx_users_email_normalized_unique',
      'idx_users_username_normalized_unique',
    ],
    users: [],
    preferences: [],
    historyRows: {},
    conversations: [],
    roomMemories: [],
    activeJobs: 0,
    ...overrides,
  };
}

function createMockTxClient(state: MockDbState): QueryableClient & {
  queries: string[];
  committed: number;
  rolledBack: number;
} {
  let inTx = false;
  let readOnly = false;
  let snapshot: { users: MockDbState['users']; preferences: MockDbState['preferences'] } | null =
    null;
  const queries: string[] = [];
  let committed = 0;
  let rolledBack = 0;

  return {
    queries,
    get committed() {
      return committed;
    },
    get rolledBack() {
      return rolledBack;
    },
    async query<T = Record<string, unknown>>(text: string, values: unknown[] = []) {
      const res = await (async (): Promise<{ rows: unknown[]; rowCount?: number }> => {
      const sql = text.trim();
      queries.push(sql);

      if (/^BEGIN TRANSACTION READ ONLY/i.test(sql)) {
        inTx = true;
        readOnly = true;
        return { rows: [] };
      }
      if (/^BEGIN\b/i.test(sql)) {
        inTx = true;
        readOnly = false;
        snapshot = null;
        return { rows: [] };
      }
      if (/^COMMIT\b/i.test(sql)) {
        inTx = false;
        readOnly = false;
        snapshot = null;
        committed += 1;
        return { rows: [] };
      }
      if (/^ROLLBACK\b/i.test(sql)) {
        if (inTx && !readOnly && snapshot) {
          state.users = snapshot.users;
          state.preferences = snapshot.preferences;
        }
        inTx = false;
        readOnly = false;
        snapshot = null;
        rolledBack += 1;
        return { rows: [] };
      }

      if (readOnly && /^(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql)) {
        state.readOnlyViolation = true;
        throw new Error('cannot execute write in a read-only transaction');
      }

      if (sql.includes('pg_advisory_xact_lock')) {
        // Simple cooperative lock serialization for concurrency tests
        while (state.lockHeld) {
          await new Promise((r) => setTimeout(r, 2));
        }
        state.lockHeld = true;
        return { rows: [{ pg_advisory_xact_lock: '' }] };
      }

      if (sql.includes('current_database()')) {
        return {
          rows: [
            {
              system_id: state.systemId,
              db_oid: state.dbOid,
              db_name: state.dbName,
              server_port: state.port,
            },
          ],
        };
      }
      if (sql.includes('information_schema.tables')) {
        return { rows: state.tables.map((t) => ({ table_name: t })) };
      }
      if (sql.includes('pg_attribute')) {
        return {
          rows: state.embeddingColType ? [{ col_type: state.embeddingColType }] : [],
        };
      }
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [
            ...state.userCols.map((c) => ({ table_name: 'users', column_name: c })),
            ...state.sessionCols.map((c) => ({ table_name: 'sessions', column_name: c })),
          ],
        };
      }
      if (sql.includes('pg_indexes')) {
        return { rows: state.indexes.map((i) => ({ indexname: i })) };
      }
      if (sql.includes("to_regclass('pgboss.job')")) {
        return { rows: [{ exists: true }] };
      }
      if (sql.includes('FROM pgboss.job')) {
        return { rows: [{ c: String(state.activeJobs) }] };
      }
      if (sql.includes('FROM users') && sql.includes('has_password')) {
        return {
          rows: state.users.map((u) => ({
            id: u.id,
            username: u.username,
            email: u.email,
            role: u.role,
            status: u.status,
            has_password: Boolean(u.password_hash),
          })),
        };
      }
      if (sql.includes('dup_emails')) {
        return { rows: [{ dup_emails: '0', dup_usernames: '0' }] };
      }
      if (sql.includes('FROM account_history_state WHERE account_id = $1')) {
        const row = state.historyRows[String(values[0])];
        return { rows: row ? [row] : [] };
      }
      if (sql.includes('FROM conversations WHERE account_id = $1')) {
        const c = state.conversations.filter((x) => x.account_id === values[0]).length;
        return { rows: [{ c: String(c) }] };
      }
      if (sql.includes('FROM room_memories rm')) {
        const convIds = new Set(
          state.conversations.filter((x) => x.account_id === values[0]).map((x) => x.id),
        );
        const c = state.roomMemories.filter((m) => convIds.has(m.conversation_id)).length;
        return { rows: [{ c: String(c) }] };
      }
      if (sql.includes("WHERE role = 'admin' AND status = 'active'")) {
        const c = state.users.filter((u) => u.role === 'admin' && u.status === 'active').length;
        return { rows: [{ c: String(c) }] };
      }
      if (sql.includes('WHERE email_normalized = $1')) {
        const u = state.users.find((x) => x.email_normalized === values[0]);
        return { rows: u ? [u] : [] };
      }
      if (sql.includes('WHERE username_normalized = $1')) {
        const u = state.users.find((x) => x.username_normalized === values[0]);
        return { rows: u ? [u] : [] };
      }
      if (sql.startsWith('INSERT INTO users')) {
        if (inTx && !snapshot) {
          snapshot = {
            users: structuredClone(state.users),
            preferences: structuredClone(state.preferences),
          };
        }
        const created = {
          id: `00000000-0000-4000-8000-${String(state.users.length + 1).padStart(12, '0')}`,
          email: String(values[0]),
          email_normalized: String(values[1]),
          username: String(values[2]),
          username_normalized: String(values[3]),
          name: String(values[4]),
          unit_kerja: (values[5] as string | null) ?? null,
          password_hash: String(values[6]),
          role: String(values[7]),
          status: String(values[8]),
          approved_by: (values[9] as string | null) ?? null,
          approved_at: (values[10] as string | null) ?? null,
          created_at: new Date().toISOString(),
        };
        state.users.push(created);
        return { rows: [created] };
      }
      if (sql.startsWith('INSERT INTO user_preferences')) {
        if (state.failOnPreferenceUpsert) {
          throw new Error('simulated_preferences_insert_failure');
        }
        const pref = {
          user_id: String(values[0]),
          theme: String(values[1]),
          font_size: String(values[2]),
          privacy_contribution: String(values[3]),
          privacy_version: String(values[4]),
          terms_accepted_at: (values[5] as string | null) ?? null,
        };
        state.preferences.push(pref);
        return { rows: [pref] };
      }

      return { rows: [] };
      })();
      return res as { rows: T[]; rowCount?: number };
    },
  };
}

describe('Operator Account Setup CLI & Transactional Bootstrap (AC1–AC2)', () => {
  it('AC1: --help and empty args print help and exit 0 with ZERO database connections', async () => {
    const out: string[] = [];
    const err: string[] = [];
    let connectCalled = false;

    const code1 = await runAccountSetupCli(['--help'], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      env: {},
      createClient: async () => {
        connectCalled = true;
        throw new Error('must not connect');
      },
    });
    const code2 = await runAccountSetupCli([], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      env: {},
      createClient: async () => {
        connectCalled = true;
        throw new Error('must not connect');
      },
    });

    expect(code1).toBe(0);
    expect(code2).toBe(0);
    expect(connectCalled).toBe(false);
    expect(err).toEqual([]);
    expect(out[0]).toContain('inspect');
    expect(out[0]).toContain('bootstrap-admin');
    expect(out[0]).toContain('plan-history');
    expect(out[0]).toContain('apply-history');
    expect(out[0]).toContain('verify');
  });

  it('AC1: rejects secret flags in argv and refuses to connect without explicit JST_OPERATOR_DATABASE_URL', async () => {
    const err1: string[] = [];
    const code1 = await runAccountSetupCli(
      ['bootstrap-admin', '--password', 'secret12345', '--profile', 'lite', '--confirm-target', 'jst_v2'],
      { stderr: (s) => err1.push(s), env: {} },
    );
    expect(code1).toBe(2);
    expect(err1.join(' ')).toContain('--password');

    const err2: string[] = [];
    const code2 = await runAccountSetupCli(
      ['inspect', '--profile', 'lite', '--confirm-target', 'jst_v2', '--expected-port', '5432'],
      { stderr: (s) => err2.push(s), env: {} },
    );
    expect(code2).toBe(1);
    expect(err2.join(' ')).toContain('JST_OPERATOR_DATABASE_URL');

    // Missing required --expected-port is rejected before connecting
    const err3: string[] = [];
    const code3 = await runAccountSetupCli(
      ['inspect', '--profile', 'lite', '--confirm-target', 'jst_v2'],
      { stderr: (s) => err3.push(s), env: { JST_OPERATOR_DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/jst_v2' } },
    );
    expect(code3).toBe(1);
    expect(err3.join(' ')).toContain('--expected-port');
  });

  it('AC1: inspect executes strictly READ ONLY, masks identities, and detects profile dimension mismatch & schema states', async () => {
    const state = createReadyState({
      dbName: 'jst_v2_lite',
      embeddingColType: 'vector(384)',
      users: [
        {
          id: 'aaaaaaaa-1111-4111-8111-111111111111',
          email: 'rahasia.admin@jakarta.go.id',
          email_normalized: 'rahasia.admin@jakarta.go.id',
          username: 'admin.rahasia',
          username_normalized: 'admin.rahasia',
          name: 'Admin Rahasia',
          unit_kerja: 'Bidang TI',
          password_hash: 'hash',
          role: 'admin',
          status: 'active',
          approved_by: null,
          approved_at: null,
          created_at: '2026-12-18T00:00:00.000Z',
        },
      ],
      historyRows: {
        'local-developer': {
          revision: 4,
          sessions_json: [
            { id: 'session-1', title: 'JUDUL RAHASIA PAJAK', pinned: true, messages: [{ role: 'user', content: 'ISI RAHASIA' }] },
          ],
        },
        'local-default': {
          revision: 1,
          sessions_json: [],
        },
      },
    });
    const client = createMockTxClient(state);

    const report = await inspectEnvironmentReadOnly(client, {
      profile: 'lite',
      expectedDbName: 'jst_v2_lite',
      expectedPort: 5432,
    });

    expect(state.readOnlyViolation).toBeFalsy();
    expect(report.target.ok).toBe(true);
    expect(report.target.schema_state).toBe('ready');
    expect(report.account_counts.active_admins).toBe(1);
    expect(report.legacy_sources['local-developer'].room_count).toBe(1);
    expect(report.legacy_sources['local-default'].room_count).toBe(0);

    // Zero raw emails, usernames, chat titles, or chat contents in JSON report
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('rahasia.admin@jakarta.go.id');
    expect(serialized).not.toContain('admin.rahasia');
    expect(serialized).not.toContain('JUDUL RAHASIA PAJAK');
    expect(serialized).not.toContain('ISI RAHASIA');
    expect(maskIdentifier('rahasia.admin@jakarta.go.id')).toContain('***');

    // Cross-profile mismatch (original expects 1024, DB has 384) must fail closed
    const mismatch = await verifyTargetDatabaseMetadata(client, {
      profile: 'original',
      expectedDbName: 'jst_v2_lite',
      expectedPort: 5432,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.join(' ')).toContain('vector(1024)');

    // Null server_port (ambiguous Unix socket / unverified port) must fail closed
    const nullPortCheck = await verifyTargetDatabaseMetadata(
      createMockTxClient(createReadyState({ port: null })),
      { profile: 'lite', expectedDbName: 'jst_v2_lite', expectedPort: 5432 },
    );
    expect(nullPortCheck.ok).toBe(false);
    expect(nullPortCheck.errors.join(' ')).toContain('inet_server_port()');

    // Two different PostgreSQL volumes with identical dbName & port produce DISTINCT instance_fingerprint
    const volA = await verifyTargetDatabaseMetadata(
      createMockTxClient(createReadyState({ systemId: '1111111111111111111', dbOid: '16384' })),
      { profile: 'lite', expectedDbName: 'jst_v2_lite', expectedPort: 5432 },
    );
    const volB = await verifyTargetDatabaseMetadata(
      createMockTxClient(createReadyState({ systemId: '2222222222222222222', dbOid: '16384' })),
      { profile: 'lite', expectedDbName: 'jst_v2_lite', expectedPort: 5432 },
    );
    expect(volA.ok).toBe(true);
    expect(volB.ok).toBe(true);
    expect(volA.instance_fingerprint).not.toBe(volB.instance_fingerprint);

    // Partial 0013 detection
    const partialState = createReadyState({
      tables: [
        'documents',
        'document_chunks',
        'conversations',
        'messages',
        'room_memories',
        'users',
        'sessions',
        'account_history_state',
        'user_preferences',
      ],
    });
    const partialCheck = await verifyTargetDatabaseMetadata(createMockTxClient(partialState), {
      profile: 'lite',
      expectedDbName: 'jst_v2_lite',
      expectedPort: 5432,
    });
    expect(partialCheck.ok).toBe(false);
    expect(partialCheck.schema_state).toBe('partial_0013');
  });

  it('AC2: concurrent bootstrapFirstAdminTransactional produces at most 1 Admin and rolls back atomically on preferences error', async () => {
    // 1. Atomic rollback when preferences insert fails -> zero orphan users
    const failState = createReadyState({ failOnPreferenceUpsert: true });
    const failClient = createMockTxClient(failState);
    await expect(
      bootstrapFirstAdminTransactional(failClient, {
        name: 'Admin Pertama',
        username: 'admin.pertama',
        email: 'admin.pertama@example.local',
        password: 'KataSandiKuat2026!',
      }),
    ).rejects.toThrow(/simulated_preferences_insert_failure/);
    expect(failState.users.length).toBe(0);
    expect(failState.preferences.length).toBe(0);
    expect(failClient.rolledBack).toBe(1);

    // 2. Concurrent bootstrap interleaving -> advisory lock serializes so exactly 1 succeeds and 1 fails
    const raceState = createReadyState();
    const wrapUnlock = (c: ReturnType<typeof createMockTxClient>): QueryableClient => ({
      async query<T = Record<string, unknown>>(sql: string, values?: unknown[]) {
        const res = await c.query<T>(sql, values);
        if (/^(COMMIT|ROLLBACK)\b/i.test(sql.trim())) {
          raceState.lockHeld = false;
        }
        return res;
      },
    });

    const [r1, r2] = await Promise.allSettled([
      bootstrapFirstAdminTransactional(wrapUnlock(createMockTxClient(raceState)), {
        name: 'Admin Satu',
        username: 'admin.satu',
        email: 'admin.satu@example.local',
        password: 'KataSandiKuat2026!',
      }),
      bootstrapFirstAdminTransactional(wrapUnlock(createMockTxClient(raceState)), {
        name: 'Admin Dua',
        username: 'admin.dua',
        email: 'admin.dua@example.local',
        password: 'KataSandiKuat2026!',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(raceState.users.length).toBe(1);
    expect(raceState.preferences.length).toBe(1);
    // Zero fabricated terms acceptance
    expect(raceState.preferences[0].privacy_version).toBe('unaccepted');
    expect(raceState.preferences[0].terms_accepted_at).toBeNull();
  });
});
