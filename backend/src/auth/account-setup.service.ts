import * as crypto from 'node:crypto';
import type {
  UserPreferencesRecord,
  UserRecord,
} from './auth.repository';
import {
  type BootstrapAdminRepositoryPort,
  bootstrapInitialAdmin,
  type BootstrapInitialAdminInput,
  type BootstrapInitialAdminResult,
} from './bootstrap-admin';
import { isArgon2Available } from './password';
import {
  ALLOWED_LEGACY_SOURCES,
  type LegacySourceId,
  type QueryableClient,
  sha256Hex,
} from '../conversations/legacy-history-transfer';

export type TargetProfile = 'lite' | 'original';

export type SchemaReadinessState =
  | 'base_missing'
  | 'migration_0013_missing'
  | 'partial_0013'
  | 'ready';

export interface TargetMetadataCheck {
  ok: boolean;
  database_name: string;
  server_port: number | null;
  profile: TargetProfile;
  expected_embedding_dim: number;
  actual_embedding_dim: number | null;
  instance_fingerprint: string;
  schema_state: SchemaReadinessState;
  missing_base_tables: string[];
  missing_0013_columns: string[];
  missing_0013_tables: string[];
  missing_0013_indexes: string[];
  errors: string[];
}

export interface MaskedAccountCandidate {
  id_prefix: string;
  role: string;
  status: string;
  masked_username: string;
  masked_email: string;
  has_password: boolean;
}

export interface LegacySourceQuickStats {
  account_id: LegacySourceId;
  has_history_row: boolean;
  revision: number;
  room_count: number;
  text_room_count: number;
  uuid_room_count: number;
  message_count: number;
  pinned_count: number;
  saved_count: number;
  conversations_count: number;
  room_memories_count: number;
  incomplete_rooms: number;
  duplicate_room_ids: number;
  malformed_json: boolean;
}

export interface EnvironmentInspectReport {
  target: TargetMetadataCheck;
  argon2_available: boolean;
  identity_conflicts: {
    duplicate_emails_ci: number;
    duplicate_usernames_ci: number;
  };
  account_counts: {
    total: number;
    active_admins: number;
    active_users: number;
    by_role_status: Record<string, number>;
  };
  masked_candidates: MaskedAccountCandidate[];
  legacy_sources: Record<LegacySourceId, LegacySourceQuickStats>;
  active_memory_jobs: number;
  operator_guidance: string[];
}

const REQUIRED_BASE_TABLES = [
  'documents',
  'document_chunks',
  'conversations',
  'messages',
  'room_memories',
  'users',
  'sessions',
  'account_history_state',
];

const REQUIRED_0013_USER_COLUMNS = [
  'username',
  'username_normalized',
  'email_normalized',
  'unit_kerja',
  'password_hash',
  'status',
  'approved_by',
  'approved_at',
];

const REQUIRED_0013_SESSION_COLUMNS = [
  'idle_expires_at',
  'revoked_at',
  'user_agent',
  'ip_hint',
  'last_seen_at',
];

const REQUIRED_0013_TABLES = [
  'user_preferences',
  'user_consent_history',
  'account_invitations',
  'account_action_tokens',
];

const REQUIRED_0013_INDEXES = [
  'idx_users_email_normalized_unique',
  'idx_users_username_normalized_unique',
];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function maskIdentifier(raw: string | null | undefined): string {
  const s = (raw || '').trim();
  if (!s) return '***';
  if (s.includes('@')) {
    const [local, domain] = s.split('@');
    const maskedLocal =
      local.length <= 2 ? `${local[0] || '*'}*` : `${local.slice(0, 2)}***`;
    const domainParts = (domain || '').split('.');
    const maskedDomain =
      domainParts.length >= 2
        ? `${domainParts[0].slice(0, 2)}***.${domainParts.slice(1).join('.')}`
        : '***';
    return `${maskedLocal}@${maskedDomain}`;
  }
  if (s.length <= 3) return `${s[0]}**`;
  return `${s.slice(0, 2)}***${s.slice(-1)}`;
}

function parseEmbeddingDim(pgType: string | null | undefined): number | null {
  if (!pgType) return null;
  const m = String(pgType).match(/^vector\((\d+)\)$/i);
  return m ? Number(m[1]) : null;
}

/**
 * Read-only target database validation:
 * confirms JST v2 tables, database name, port, profile embedding dimension (lite=384, original=1024),
 * and 0013 migration readiness without executing any DDL or mutations.
 */
export async function verifyTargetDatabaseMetadata(
  client: QueryableClient,
  expected: {
    profile: TargetProfile;
    expectedDbName: string;
    expectedPort: number;
  },
): Promise<TargetMetadataCheck> {
  const errors: string[] = [];
  const expectedDim = expected.profile === 'original' ? 1024 : 384;

  const metaRes = await client.query<{
    system_id: string | null;
    db_oid: string | null;
    db_name: string;
    server_port: number | null;
  }>(
    `SELECT
       (SELECT system_identifier::text FROM pg_control_system()) AS system_id,
       (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS db_oid,
       current_database() AS db_name,
       inet_server_port() AS server_port`,
  );
  const systemId = metaRes.rows[0]?.system_id ? String(metaRes.rows[0].system_id) : null;
  const dbOid = metaRes.rows[0]?.db_oid ? String(metaRes.rows[0].db_oid) : null;
  const dbName = String(metaRes.rows[0]?.db_name || '');
  const serverPort =
    metaRes.rows[0]?.server_port != null
      ? Number(metaRes.rows[0].server_port)
      : null;

  if (!systemId || !dbOid) {
    errors.push(
      'Identitas instance PostgreSQL (system_identifier / db_oid) tidak dapat dipastikan. Operasi dihentikan karena target ambigu.',
    );
  }
  if (dbName !== expected.expectedDbName) {
    errors.push(
      `Nama database tidak cocok: aktual "${dbName}", diharapkan "${expected.expectedDbName}".`,
    );
  }
  if (serverPort === null) {
    errors.push(
      `Port server PostgreSQL tidak terbaca (inet_server_port() bernilai null; diharapkan ${expected.expectedPort}). Pastikan koneksi TCP eksplisit ke instance target.`,
    );
  } else if (serverPort !== expected.expectedPort) {
    errors.push(
      `Port PostgreSQL tidak cocok: aktual ${serverPort}, diharapkan ${expected.expectedPort}.`,
    );
  }

  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  const existingTables = new Set(tablesRes.rows.map((r) => r.table_name));
  const missingBaseTables = REQUIRED_BASE_TABLES.filter(
    (t) => !existingTables.has(t),
  );
  const missing0013Tables = REQUIRED_0013_TABLES.filter(
    (t) => !existingTables.has(t),
  );

  // Check embedding column dimension on document_chunks to guard against cross-profile mismatch
  let actualEmbeddingDim: number | null = null;
  if (existingTables.has('document_chunks')) {
    const dimRes = await client.query<{ col_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'document_chunks'
         AND a.attname = 'embedding'
         AND NOT a.attisdropped
       LIMIT 1`,
    );
    actualEmbeddingDim = parseEmbeddingDim(dimRes.rows[0]?.col_type);
    if (actualEmbeddingDim === null) {
      errors.push('Kolom vector document_chunks.embedding tidak ditemukan (bukan skema JST v2).');
    } else if (actualEmbeddingDim !== expectedDim) {
      errors.push(
        `Dimensi vektor tidak cocok dengan profil "${expected.profile}": aktual vector(${actualEmbeddingDim}), diharapkan vector(${expectedDim}).`,
      );
    }
  } else {
    errors.push('Tabel inti JST v2 (document_chunks) tidak ditemukan pada target database.');
  }

  // Check 0013 columns on users & sessions
  const colsRes = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name IN ('users', 'sessions')`,
  );
  const userCols = new Set(
    colsRes.rows.filter((r) => r.table_name === 'users').map((r) => r.column_name),
  );
  const sessionCols = new Set(
    colsRes.rows.filter((r) => r.table_name === 'sessions').map((r) => r.column_name),
  );
  const missing0013Columns = [
    ...REQUIRED_0013_USER_COLUMNS.filter((c) => !userCols.has(c)).map((c) => `users.${c}`),
    ...REQUIRED_0013_SESSION_COLUMNS.filter((c) => !sessionCols.has(c)).map(
      (c) => `sessions.${c}`,
    ),
  ];

  // Check 0013 unique indexes
  const idxRes = await client.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
  );
  const existingIndexes = new Set(idxRes.rows.map((r) => r.indexname));
  const missing0013Indexes = REQUIRED_0013_INDEXES.filter(
    (idx) => !existingIndexes.has(idx),
  );

  let schemaState: SchemaReadinessState;
  const total0013Required =
    REQUIRED_0013_TABLES.length +
    REQUIRED_0013_USER_COLUMNS.length +
    REQUIRED_0013_SESSION_COLUMNS.length +
    REQUIRED_0013_INDEXES.length;
  const total0013Missing =
    missing0013Tables.length +
    missing0013Columns.length +
    missing0013Indexes.length;

  if (missingBaseTables.length > 0) {
    schemaState = 'base_missing';
    errors.push(`Tabel dasar belum lengkap: ${missingBaseTables.join(', ')}.`);
  } else if (total0013Missing === 0) {
    schemaState = 'ready';
  } else if (total0013Missing === total0013Required) {
    schemaState = 'migration_0013_missing';
  } else {
    schemaState = 'partial_0013';
    errors.push(
      'Skema 0013 diterapkan secara parsial. Hentikan operasi dan periksa migrasi 0013 secara manual.',
    );
  }

  const instanceFingerprint = sha256Hex(
    `${systemId ?? 'unknown'}|${dbOid ?? 'unknown'}|${dbName}|${serverPort ?? 'null'}|${expected.profile}|${actualEmbeddingDim ?? 'none'}`,
  );

  return {
    ok: errors.length === 0,
    database_name: dbName,
    server_port: serverPort,
    profile: expected.profile,
    expected_embedding_dim: expectedDim,
    actual_embedding_dim: actualEmbeddingDim,
    instance_fingerprint: instanceFingerprint,
    schema_state: schemaState,
    missing_base_tables: missingBaseTables,
    missing_0013_columns: missing0013Columns,
    missing_0013_tables: missing0013Tables,
    missing_0013_indexes: missing0013Indexes,
    errors,
  };
}

function summarizeLegacyRow(
  accountId: LegacySourceId,
  row: { revision: number; sessions_json: unknown } | undefined,
  conversationsCount: number,
  roomMemoriesCount: number,
): LegacySourceQuickStats {
  if (!row) {
    return {
      account_id: accountId,
      has_history_row: false,
      revision: 0,
      room_count: 0,
      text_room_count: 0,
      uuid_room_count: 0,
      message_count: 0,
      pinned_count: 0,
      saved_count: 0,
      conversations_count: conversationsCount,
      room_memories_count: roomMemoriesCount,
      incomplete_rooms: 0,
      duplicate_room_ids: 0,
      malformed_json: false,
    };
  }

  let parsed: unknown = row.sessions_json;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return {
        account_id: accountId,
        has_history_row: true,
        revision: row.revision,
        room_count: 0,
        text_room_count: 0,
        uuid_room_count: 0,
        message_count: 0,
        pinned_count: 0,
        saved_count: 0,
        conversations_count: conversationsCount,
        room_memories_count: roomMemoriesCount,
        incomplete_rooms: 0,
        duplicate_room_ids: 0,
        malformed_json: true,
      };
    }
  }

  if (!Array.isArray(parsed)) {
    return {
      account_id: accountId,
      has_history_row: true,
      revision: row.revision,
      room_count: 0,
      text_room_count: 0,
      uuid_room_count: 0,
      message_count: 0,
      pinned_count: 0,
      saved_count: 0,
      conversations_count: conversationsCount,
      room_memories_count: roomMemoriesCount,
      incomplete_rooms: 0,
      duplicate_room_ids: 0,
      malformed_json: true,
    };
  }

  const seen = new Set<string>();
  let duplicates = 0;
  let incomplete = 0;
  let uuidRooms = 0;
  let messageCount = 0;
  let pinnedCount = 0;
  let savedCount = 0;

  for (const item of parsed) {
    const rec = item as Record<string, unknown>;
    const id = typeof rec?.id === 'string' ? rec.id : '';
    if (id) {
      if (seen.has(id)) duplicates += 1;
      else seen.add(id);
      if (UUID_REGEX.test(id)) uuidRooms += 1;
    }
    if (rec?.messagesLoaded === false || !Array.isArray(rec?.messages)) {
      incomplete += 1;
    } else {
      messageCount += rec.messages.length;
    }
    if (rec?.pinned) pinnedCount += 1;
    if (rec?.saved) savedCount += 1;
  }

  return {
    account_id: accountId,
    has_history_row: true,
    revision: row.revision,
    room_count: parsed.length,
    text_room_count: parsed.length - uuidRooms,
    uuid_room_count: uuidRooms,
    message_count: messageCount,
    pinned_count: pinnedCount,
    saved_count: savedCount,
    conversations_count: conversationsCount,
    room_memories_count: roomMemoriesCount,
    incomplete_rooms: incomplete,
    duplicate_room_ids: duplicates,
    malformed_json: false,
  };
}

/**
 * Strict READ ONLY environment inspection.
 * Never prints chat titles, message contents, raw emails, or passwords.
 */
export async function inspectEnvironmentReadOnly(
  client: QueryableClient,
  expected: {
    profile: TargetProfile;
    expectedDbName: string;
    expectedPort: number;
  },
): Promise<EnvironmentInspectReport> {
  await client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const target = await verifyTargetDatabaseMetadata(client, expected);

    const byRoleStatus: Record<string, number> = {};
    let totalAccounts = 0;
    let activeAdmins = 0;
    let activeUsers = 0;
    let dupEmailsCi = 0;
    let dupUsernamesCi = 0;
    const maskedCandidates: MaskedAccountCandidate[] = [];

    if (target.schema_state === 'ready') {
      const usersRes = await client.query<{
        id: string;
        username: string | null;
        email: string;
        role: string;
        status: string;
        has_password: boolean;
      }>(
        `SELECT id::text AS id, username, email, role, status, (password_hash IS NOT NULL) AS has_password
         FROM users
         ORDER BY created_at ASC`,
      );
      totalAccounts = usersRes.rows.length;
      for (const u of usersRes.rows) {
        const key = `${u.role}:${u.status}`;
        byRoleStatus[key] = (byRoleStatus[key] || 0) + 1;
        if (u.role === 'admin' && u.status === 'active') activeAdmins += 1;
        if (u.role === 'user' && u.status === 'active') activeUsers += 1;
        maskedCandidates.push({
          id_prefix: u.id.slice(0, 8),
          role: u.role,
          status: u.status,
          masked_username: maskIdentifier(u.username),
          masked_email: maskIdentifier(u.email),
          has_password: Boolean(u.has_password),
        });
      }

      const conflictRes = await client.query<{
        dup_emails: string;
        dup_usernames: string;
      }>(
        `SELECT
          (SELECT COUNT(*)::text FROM (SELECT lower(trim(email)) FROM users GROUP BY 1 HAVING COUNT(*) > 1) e) AS dup_emails,
          (SELECT COUNT(*)::text FROM (SELECT lower(trim(username)) FROM users WHERE username IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1) u) AS dup_usernames`,
      );
      dupEmailsCi = Number(conflictRes.rows[0]?.dup_emails || 0);
      dupUsernamesCi = Number(conflictRes.rows[0]?.dup_usernames || 0);
    }

    const legacySources = {} as Record<LegacySourceId, LegacySourceQuickStats>;
    for (const srcId of ALLOWED_LEGACY_SOURCES) {
      if (target.missing_base_tables.includes('account_history_state')) {
        legacySources[srcId] = summarizeLegacyRow(srcId, undefined, 0, 0);
        continue;
      }
      const [hRes, cRes, mRes] = await Promise.all([
        client.query<{ revision: number; sessions_json: unknown }>(
          `SELECT revision, sessions_json FROM account_history_state WHERE account_id = $1`,
          [srcId],
        ),
        client.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM conversations WHERE account_id = $1`,
          [srcId],
        ),
        client.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c
           FROM room_memories rm
           JOIN conversations c ON c.id = rm.conversation_id
           WHERE c.account_id = $1`,
          [srcId],
        ),
      ]);
      legacySources[srcId] = summarizeLegacyRow(
        srcId,
        hRes.rows[0],
        Number(cRes.rows[0]?.c || 0),
        Number(mRes.rows[0]?.c || 0),
      );
    }

    let activeMemoryJobs = 0;
    const bossCheck = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('pgboss.job') IS NOT NULL AS exists`,
    );
    if (bossCheck.rows[0]?.exists) {
      const jobRes = await client.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c
         FROM pgboss.job
         WHERE name = 'room-memory-summarize' AND state IN ('created', 'retry', 'active')`,
      );
      activeMemoryJobs = Number(jobRes.rows[0]?.c || 0);
    }

    const guidance: string[] = [];
    if (target.schema_state === 'migration_0013_missing') {
      guidance.push(
        'Migrasi 0013_local_accounts.sql belum diterapkan. Buat backup penuh terlebih dahulu sebelum menerapkan 0013 atas izin operator.',
      );
    } else if (target.schema_state === 'ready') {
      if (activeAdmins === 0) {
        guidance.push(
          'Belum ada Admin aktif. Jalankan subperintah bootstrap-admin secara interaktif setelah backup terverifikasi.',
        );
      } else if (activeAdmins === 1) {
        guidance.push(
          'Terdapat 1 Admin aktif. Ambil UUID tujuan secara lokal melalui psql read-only (tanpa menaruh identitas di log) lalu jalankan plan-history.',
        );
      } else {
        guidance.push(
          `Terdapat ${activeAdmins} Admin aktif. Pilih 1 UUID Admin tujuan secara eksplisit; CLI tidak memilih otomatis.`,
        );
      }
    }

    await client.query('COMMIT');
    return {
      target,
      argon2_available: isArgon2Available(),
      identity_conflicts: {
        duplicate_emails_ci: dupEmailsCi,
        duplicate_usernames_ci: dupUsernamesCi,
      },
      account_counts: {
        total: totalAccounts,
        active_admins: activeAdmins,
        active_users: activeUsers,
        by_role_status: byRoleStatus,
      },
      masked_candidates: maskedCandidates,
      legacy_sources: legacySources,
      active_memory_jobs: activeMemoryJobs,
      operator_guidance: guidance,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * Single-client transactional AuthRepositoryPort subset used exclusively for atomic
 * initial Admin bootstrap (users + user_preferences in one PostgreSQL transaction).
 */
function createBootstrapTxRepository(client: QueryableClient): BootstrapAdminRepositoryPort {
  return {
    async countActiveAdmins(): Promise<number> {
      const res = await client.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM users WHERE role = 'admin' AND status = 'active'`,
      );
      return Number(res.rows[0]?.c || 0);
    },
    async findUserByEmailNormalized(emailNorm: string): Promise<UserRecord | null> {
      const res = await client.query<UserRecord>(
        `SELECT * FROM users WHERE email_normalized = $1 LIMIT 1`,
        [emailNorm],
      );
      return res.rows[0] ?? null;
    },
    async findUserByUsernameNormalized(usernameNorm: string): Promise<UserRecord | null> {
      const res = await client.query<UserRecord>(
        `SELECT * FROM users WHERE username_normalized = $1 LIMIT 1`,
        [usernameNorm],
      );
      return res.rows[0] ?? null;
    },
    async createUser(input): Promise<UserRecord> {
      const res = await client.query<UserRecord>(
        `INSERT INTO users (
           email, email_normalized, username, username_normalized,
           name, unit_kerja, password_hash, role, status, approved_by, approved_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          input.email,
          input.email_normalized,
          input.username,
          input.username_normalized,
          input.name,
          input.unit_kerja,
          input.password_hash,
          input.role,
          input.status,
          input.approved_by ?? null,
          input.approved_at ?? null,
        ],
      );
      return res.rows[0];
    },
    async upsertPreferences(
      userId: string,
      patch: Partial<UserPreferencesRecord>,
    ): Promise<UserPreferencesRecord> {
      const res = await client.query<UserPreferencesRecord>(
        `INSERT INTO user_preferences (
           user_id, theme, font_size, privacy_contribution, privacy_version, terms_accepted_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (user_id)
         DO UPDATE SET
           theme = EXCLUDED.theme,
           font_size = EXCLUDED.font_size,
           privacy_contribution = EXCLUDED.privacy_contribution,
           privacy_version = EXCLUDED.privacy_version,
           terms_accepted_at = EXCLUDED.terms_accepted_at,
           updated_at = NOW()
         RETURNING *`,
        [
          userId,
          patch.theme ?? 'system',
          patch.font_size ?? 'normal',
          patch.privacy_contribution ?? 'none',
          patch.privacy_version ?? 'unaccepted',
          patch.terms_accepted_at ?? null,
        ],
      );
      return res.rows[0];
    },
  };
}

const BOOTSTRAP_LOCK_KEYS: [number, number] = (() => {
  const h = crypto.createHash('sha256').update('jst_v2_bootstrap_initial_admin').digest();
  return [h.readInt32BE(0), h.readInt32BE(4)];
})();

/**
 * Atomic, race-safe initial Admin bootstrap inside a single PostgreSQL client transaction.
 * Uses pg_advisory_xact_lock so concurrent invocations produce at most 1 Admin,
 * and rolls back both users and user_preferences on any error.
 */
export async function bootstrapFirstAdminTransactional(
  client: QueryableClient,
  input: BootstrapInitialAdminInput,
): Promise<BootstrapInitialAdminResult> {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', BOOTSTRAP_LOCK_KEYS);
    const txRepo = createBootstrapTxRepository(client);
    const result = await bootstrapInitialAdmin(txRepo, input);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}
