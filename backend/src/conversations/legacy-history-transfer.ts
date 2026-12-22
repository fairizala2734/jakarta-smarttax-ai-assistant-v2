import * as crypto from 'node:crypto';

export type LegacySourceId = 'local-developer' | 'local-default';

export const ALLOWED_LEGACY_SOURCES: readonly LegacySourceId[] = [
  'local-developer',
  'local-default',
] as const;

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount?: number | null;
}

export interface QueryableClient {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResultLike<T>>;
}

export interface HistorySessionRecord {
  id: string;
  title?: string;
  theme?: string;
  pinned?: boolean;
  saved?: boolean;
  updatedAt?: number;
  messageCount?: number;
  preview?: string;
  messagesLoaded?: boolean;
  messages?: unknown[];
  [key: string]: unknown;
}

export interface SourceHistoryInventory {
  account_id: string;
  exists: boolean;
  revision: number;
  active_session_id: string | null;
  room_count: number;
  text_room_count: number;
  uuid_room_count: number;
  message_count: number;
  pinned_count: number;
  saved_count: number;
  conversations_count: number;
  messages_table_count: number;
  room_memories_count: number;
  incomplete_rooms: number;
  duplicate_room_ids: number;
  malformed_json: boolean;
}

export interface TransferPlanSummary {
  instance_fingerprint: string;
  profile: 'lite' | 'original';
  source_account_id: LegacySourceId;
  target_admin_id: string;
  plan_fingerprint: string;
  can_apply: boolean;
  idempotent_empty_source: boolean;
  blockers: string[];
  warnings: string[];
  source: SourceHistoryInventory;
  target: {
    admin_id: string;
    exists_history_row: boolean;
    revision: number;
    active_session_id: string | null;
    room_count: number;
    message_count: number;
  };
  merged_preview: {
    expected_room_count: number;
    expected_message_count: number;
    expected_conversations_transferred: number;
    expected_memories_updated: number;
    active_session_id_strategy: 'keep_admin' | 'adopt_source' | 'none';
  };
  out_of_scope_counts: {
    other_legacy_source_rooms: number;
    other_account_history_rows: number;
  };
}

export interface ApplyTransferInput {
  client: QueryableClient;
  instanceFingerprint: string;
  profile: 'lite' | 'original';
  sourceAccountId: LegacySourceId;
  targetAdminId: string;
  expectedPlanFingerprint: string;
  backupVerified: boolean;
  writesFrozenConfirmed: boolean;
}

export interface ApplyTransferResult {
  applied: boolean;
  idempotent_noop: boolean;
  source_account_id: LegacySourceId;
  target_admin_id: string;
  plan_fingerprint: string;
  source_revision_before: number;
  source_revision_after: number;
  target_revision_before: number;
  target_revision_after: number;
  transferred_rooms: number;
  transferred_messages: number;
  transferred_conversations: number;
  updated_room_memories: number;
  final_target_rooms: number;
  final_target_messages: number;
}

export interface VerifyTransferInput {
  client: QueryableClient;
  sourceAccountId: LegacySourceId;
  targetAdminId: string;
  expectedTargetRooms: number;
  expectedTargetMessages: number;
  expectedTargetRevision?: number;
}

export interface VerifyTransferResult {
  verified: boolean;
  issues: string[];
  source_remaining_rooms: number;
  source_remaining_conversations: number;
  target_rooms: number;
  target_messages: number;
  target_revision: number;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function isAllowedLegacySource(value: string): value is LegacySourceId {
  return (ALLOWED_LEGACY_SOURCES as readonly string[]).includes(value);
}

/**
 * Deterministic canonical JSON serialization (sorted object keys, preserves arrays and numbers).
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys
      .map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`)
      .join(',') +
    '}'
  );
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function advisoryLockKeyPair(a: string, b: string): [number, number] {
  const hash = crypto.createHash('sha256').update(`${a}|${b}`, 'utf8').digest();
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}

/**
 * Detects numeric literals outside JSON string values that exceed JS IEEE-754 safe integer
 * precision (16+ integer digits), preventing silent precision corruption on JSON.parse/stringify.
 */
function hasPrecisionUnsafeNumericLiteral(rawJson: string): boolean {
  let inString = false;
  let escaped = false;
  let digitRun = 0;
  let inFractionOrExp = false;

  for (let i = 0; i < rawJson.length; i++) {
    const ch = rawJson[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      digitRun = 0;
      inFractionOrExp = false;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      if (!inFractionOrExp) {
        digitRun += 1;
        if (digitRun >= 16) return true;
      }
    } else if (ch === '.' || ch === 'e' || ch === 'E') {
      inFractionOrExp = true;
    } else {
      digitRun = 0;
      inFractionOrExp = false;
    }
  }
  return false;
}

function parseSessionsJson(raw: unknown): {
  valid: boolean;
  precisionUnsafe: boolean;
  sessions: HistorySessionRecord[];
  duplicateIds: string[];
  incompleteIds: string[];
  invalidShapeCount: number;
} {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (hasPrecisionUnsafeNumericLiteral(raw)) {
      return {
        valid: false,
        precisionUnsafe: true,
        sessions: [],
        duplicateIds: [],
        incompleteIds: [],
        invalidShapeCount: 1,
      };
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        valid: false,
        precisionUnsafe: false,
        sessions: [],
        duplicateIds: [],
        incompleteIds: [],
        invalidShapeCount: 1,
      };
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      valid: false,
      precisionUnsafe: false,
      sessions: [],
      duplicateIds: [],
      incompleteIds: [],
      invalidShapeCount: 1,
    };
  }

  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  const incompleteIds: string[] = [];
  let invalidShapeCount = 0;
  const sessions: HistorySessionRecord[] = [];

  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidShapeCount += 1;
      continue;
    }
    const rec = item as HistorySessionRecord;
    if (typeof rec.id !== 'string' || !rec.id.trim()) {
      invalidShapeCount += 1;
      continue;
    }
    if (seen.has(rec.id)) {
      duplicateIds.push(rec.id);
    } else {
      seen.add(rec.id);
    }
    if (rec.messagesLoaded === false || !Array.isArray(rec.messages)) {
      incompleteIds.push(rec.id);
    }
    sessions.push(rec);
  }

  return {
    valid: invalidShapeCount === 0,
    precisionUnsafe: false,
    sessions,
    duplicateIds,
    incompleteIds,
    invalidShapeCount,
  };
}

function countMessagesInSessions(sessions: HistorySessionRecord[]): number {
  let total = 0;
  for (const room of sessions) {
    if (Array.isArray(room.messages)) {
      total += room.messages.length;
    }
  }
  return total;
}

/**
 * Preserves relative order and sidebar rules (pinned rooms first, then updatedAt desc,
 * deterministic tie-break by id) without modifying any room payload.
 */
export function mergeHistorySessionsPreservingOrder(
  adminSessions: HistorySessionRecord[],
  sourceSessions: HistorySessionRecord[],
): HistorySessionRecord[] {
  const combined = [...adminSessions, ...sourceSessions];
  return combined
    .map((room, originalIndex) => ({ room, originalIndex }))
    .sort((a, b) => {
      const aPinned = a.room.pinned ? 1 : 0;
      const bPinned = b.room.pinned ? 1 : 0;
      if (aPinned !== bPinned) return bPinned - aPinned;
      const aTime = typeof a.room.updatedAt === 'number' ? a.room.updatedAt : 0;
      const bTime = typeof b.room.updatedAt === 'number' ? b.room.updatedAt : 0;
      if (aTime !== bTime) return bTime - aTime;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.room);
}

interface InternalPlanContext {
  summary: TransferPlanSummary;
  sourceSessions: HistorySessionRecord[];
  targetSessions: HistorySessionRecord[];
  sourceUuidConversationIds: string[];
  sourceMemoryConversationIds: string[];
  mergedActiveSessionId: string | null;
}

async function countActiveMemoryJobs(client: QueryableClient): Promise<number> {
  const tableCheck = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('pgboss.job') IS NOT NULL AS exists`,
  );
  if (!tableCheck.rows[0]?.exists) return 0;
  const res = await client.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM pgboss.job
     WHERE name = 'room-memory-summarize'
       AND state IN ('created', 'retry', 'active')`,
  );
  return Number(res.rows[0]?.c || 0);
}

async function computePlanInternal(params: {
  client: QueryableClient;
  instanceFingerprint: string;
  profile: 'lite' | 'original';
  sourceAccountId: string;
  targetAdminId: string;
}): Promise<InternalPlanContext> {
  const blockers: string[] = [];
  const warnings: string[] = [];

  if (!isAllowedLegacySource(params.sourceAccountId)) {
    blockers.push(
      `Sumber "${params.sourceAccountId}" ditolak: hanya sumber legacy terkonfirmasi (${ALLOWED_LEGACY_SOURCES.join(' atau ')}) yang diizinkan.`,
    );
  }
  if (!isUuid(params.targetAdminId)) {
    blockers.push('Target Admin ID harus berupa UUID yang valid.');
  }
  if (params.sourceAccountId === params.targetAdminId) {
    blockers.push('Sumber dan tujuan tidak boleh sama.');
  }

  // Validate target admin user status & role
  if (isUuid(params.targetAdminId)) {
    const adminRes = await params.client.query<{
      id: string;
      role: string;
      status: string;
    }>(`SELECT id, role, status FROM users WHERE id = $1 LIMIT 1`, [
      params.targetAdminId,
    ]);
    const adminRow = adminRes.rows[0];
    if (!adminRow) {
      blockers.push('Akun Admin tujuan tidak ditemukan di tabel users.');
    } else if (adminRow.role !== 'admin' || adminRow.status !== 'active') {
      blockers.push(
        `Akun tujuan bukan Admin aktif (role=${adminRow.role}, status=${adminRow.status}).`,
      );
    }
  }

  // Check active pg-boss room-memory-summarize jobs
  const activeJobsCount = await countActiveMemoryJobs(params.client);
  if (activeJobsCount > 0) {
    blockers.push(
      `Masih terdapat ${activeJobsCount} job room-memory-summarize aktif/antri. Selesaikan antrean sebelum transfer.`,
    );
  }

  // Read source and target account_history_state rows
  const [srcHistoryRes, tgtHistoryRes] = await Promise.all([
    params.client.query<{
      account_id: string;
      revision: number;
      active_session_id: string | null;
      sessions_json: string;
    }>(
      `SELECT account_id, revision, active_session_id, sessions_json::text AS sessions_json
       FROM account_history_state WHERE account_id = $1`,
      [params.sourceAccountId],
    ),
    params.client.query<{
      account_id: string;
      revision: number;
      active_session_id: string | null;
      sessions_json: string;
    }>(
      `SELECT account_id, revision, active_session_id, sessions_json::text AS sessions_json
       FROM account_history_state WHERE account_id = $1`,
      [params.targetAdminId],
    ),
  ]);

  const srcRow = srcHistoryRes.rows[0];
  const tgtRow = tgtHistoryRes.rows[0];

  const srcParsed = srcRow
    ? parseSessionsJson(srcRow.sessions_json)
    : {
        valid: true,
        precisionUnsafe: false,
        sessions: [] as HistorySessionRecord[],
        duplicateIds: [] as string[],
        incompleteIds: [] as string[],
        invalidShapeCount: 0,
      };
  const tgtParsed = tgtRow
    ? parseSessionsJson(tgtRow.sessions_json)
    : {
        valid: true,
        precisionUnsafe: false,
        sessions: [] as HistorySessionRecord[],
        duplicateIds: [] as string[],
        incompleteIds: [] as string[],
        invalidShapeCount: 0,
      };

  if (srcParsed.precisionUnsafe) {
    blockers.push(
      'sessions_json sumber mengandung bilangan bulat >15 digit yang berisiko kehilangan presisi saat serialisasi JSON JS.',
    );
  } else if (!srcParsed.valid) {
    blockers.push('sessions_json pada sumber rusak atau bukan array room yang valid.');
  }
  if (tgtParsed.precisionUnsafe) {
    blockers.push(
      'sessions_json Admin tujuan mengandung bilangan bulat >15 digit yang berisiko kehilangan presisi saat serialisasi JSON JS.',
    );
  } else if (!tgtParsed.valid) {
    blockers.push('sessions_json pada Admin tujuan rusak atau bukan array room yang valid.');
  }
  if (srcParsed.duplicateIds.length > 0) {
    blockers.push(
      `Ditemukan ${srcParsed.duplicateIds.length} duplikat ID room di sumber.`,
    );
  }
  if (tgtParsed.duplicateIds.length > 0) {
    blockers.push(
      `Ditemukan ${tgtParsed.duplicateIds.length} duplikat ID room di Admin tujuan.`,
    );
  }
  if (srcParsed.incompleteIds.length > 0) {
    blockers.push(
      `Ditemukan ${srcParsed.incompleteIds.length} room sumber dengan isi pesan tidak lengkap (messagesLoaded=false atau messages bukan array).`,
    );
  }

  // Detect room ID collisions between source and target
  const targetRoomIds = new Set(tgtParsed.sessions.map((s) => s.id));
  const collidingIds = srcParsed.sessions
    .map((s) => s.id)
    .filter((id) => targetRoomIds.has(id));
  if (collidingIds.length > 0) {
    blockers.push(
      `Konflik ID room antara sumber dan Admin tujuan (${collidingIds.length} room bertabrakan).`,
    );
  }

  // Classify source rooms into text IDs vs UUIDs
  const sourceUuidIds = srcParsed.sessions
    .map((s) => s.id)
    .filter((id) => isUuid(id));
  const textRoomCount = srcParsed.sessions.length - sourceUuidIds.length;

  // Inspect relational conversations, messages, and room_memories for sourceAccountId
  const convRes = await params.client.query<{
    id: string;
    account_id: string;
  }>(
    `SELECT id::text AS id, account_id
     FROM conversations
     WHERE account_id = $1
     ORDER BY id`,
    [params.sourceAccountId],
  );
  const sourceConvIds = convRes.rows.map((r) => r.id);
  const sourceJsonUuidSet = new Set(sourceUuidIds);

  // Any relational conversation owned by sourceAccountId that is NOT in source sessions_json
  const unpairedConvIds = sourceConvIds.filter((id) => !sourceJsonUuidSet.has(id));
  if (unpairedConvIds.length > 0) {
    blockers.push(
      `Ditemukan ${unpairedConvIds.length} baris conversations milik sumber tanpa pasangan di sessions_json.`,
    );
  }

  // Check cross-owner collisions on UUID room IDs in conversations table
  if (sourceUuidIds.length > 0) {
    const crossOwnerRes = await params.client.query<{
      id: string;
      account_id: string;
    }>(
      `SELECT id::text AS id, account_id
       FROM conversations
       WHERE id = ANY($1::uuid[]) AND account_id <> $2`,
      [sourceUuidIds, params.sourceAccountId],
    );
    if (crossOwnerRes.rows.length > 0) {
      blockers.push(
        `Ditemukan ${crossOwnerRes.rows.length} UUID room di sumber yang dimiliki akun lain pada tabel conversations.`,
      );
    }
  }

  // Count messages in relational table for source conversations
  let messagesTableCount = 0;
  if (sourceConvIds.length > 0) {
    const msgCountRes = await params.client.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM messages WHERE conversation_id = ANY($1::uuid[])`,
      [sourceConvIds],
    );
    messagesTableCount = Number(msgCountRes.rows[0]?.c || 0);
  }

  // Inspect room_memories for source conversations and check facts_json owner marker conflicts
  let sourceMemoryConversationIds: string[] = [];
  if (sourceConvIds.length > 0) {
    const memRes = await params.client.query<{
      conversation_id: string;
      facts_account_id: string | null;
    }>(
      `SELECT conversation_id::text AS conversation_id,
              facts_json->>'account_id' AS facts_account_id
       FROM room_memories
       WHERE conversation_id = ANY($1::uuid[])
       ORDER BY conversation_id`,
      [sourceConvIds],
    );
    for (const row of memRes.rows) {
      if (
        row.facts_account_id &&
        row.facts_account_id !== params.sourceAccountId
      ) {
        blockers.push(
          'Ditemukan konflik penanda pemilik pada room_memories.facts_json yang tidak cocok dengan sumber.',
        );
      }
    }
    sourceMemoryConversationIds = memRes.rows.map((r) => r.conversation_id);
  }

  // Report out-of-scope findings (other legacy source and other accounts) without touching them
  const otherLegacySource: LegacySourceId =
    params.sourceAccountId === 'local-developer'
      ? 'local-default'
      : 'local-developer';
  const [otherLegacyRes, otherAccountsRes] = await Promise.all([
    params.client.query<{ sessions_json: string }>(
      `SELECT sessions_json::text AS sessions_json FROM account_history_state WHERE account_id = $1`,
      [otherLegacySource],
    ),
    params.client.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM account_history_state
       WHERE account_id NOT IN ($1, $2, $3)`,
      [params.sourceAccountId, params.targetAdminId, otherLegacySource],
    ),
  ]);
  const otherLegacyParsed = otherLegacyRes.rows[0]
    ? parseSessionsJson(otherLegacyRes.rows[0].sessions_json)
    : { sessions: [] as HistorySessionRecord[] };
  const otherLegacyRooms = otherLegacyParsed.sessions.length;
  const otherAccountRows = Number(otherAccountsRes.rows[0]?.c || 0);
  if (otherLegacyRooms > 0) {
    warnings.push(
      `Kandidat legacy lain (${otherLegacySource}) memiliki ${otherLegacyRooms} room dan tidak ikut dipindahkan pada operasi ini.`,
    );
  }

  // Active session resolution
  const mergedSessions = mergeHistorySessionsPreservingOrder(
    tgtParsed.sessions,
    srcParsed.sessions,
  );
  const mergedRoomIdSet = new Set(mergedSessions.map((r) => r.id));
  let activeStrategy: 'keep_admin' | 'adopt_source' | 'none' = 'none';
  let mergedActiveSessionId: string | null = null;
  if (tgtRow?.active_session_id && mergedRoomIdSet.has(tgtRow.active_session_id)) {
    activeStrategy = 'keep_admin';
    mergedActiveSessionId = tgtRow.active_session_id;
  } else if (
    srcRow?.active_session_id &&
    mergedRoomIdSet.has(srcRow.active_session_id)
  ) {
    activeStrategy = 'adopt_source';
    mergedActiveSessionId = srcRow.active_session_id;
  }

  const sourceMessageCount = countMessagesInSessions(srcParsed.sessions);
  const targetMessageCount = countMessagesInSessions(tgtParsed.sessions);

  const fingerprintPayload = canonicalStringify({
    instance_fingerprint: params.instanceFingerprint,
    profile: params.profile,
    source_account_id: params.sourceAccountId,
    target_admin_id: params.targetAdminId,
    source_revision: srcRow?.revision ?? 0,
    target_revision: tgtRow?.revision ?? 0,
    source_active: srcRow?.active_session_id ?? null,
    target_active: tgtRow?.active_session_id ?? null,
    source_hash: sha256Hex(canonicalStringify(srcParsed.sessions)),
    target_hash: sha256Hex(canonicalStringify(tgtParsed.sessions)),
    conversations_hash: sha256Hex(canonicalStringify(sourceConvIds)),
    memories_hash: sha256Hex(canonicalStringify(sourceMemoryConversationIds)),
    active_jobs_count: activeJobsCount,
  });
  const planFingerprint = sha256Hex(fingerprintPayload);

  const idempotentEmptySource =
    srcParsed.sessions.length === 0 && sourceConvIds.length === 0;

  const summary: TransferPlanSummary = {
    instance_fingerprint: params.instanceFingerprint,
    profile: params.profile,
    source_account_id: (isAllowedLegacySource(params.sourceAccountId)
      ? params.sourceAccountId
      : 'local-developer') as LegacySourceId,
    target_admin_id: params.targetAdminId,
    plan_fingerprint: planFingerprint,
    can_apply: blockers.length === 0,
    idempotent_empty_source: idempotentEmptySource,
    blockers,
    warnings,
    source: {
      account_id: params.sourceAccountId,
      exists: Boolean(srcRow),
      revision: srcRow?.revision ?? 0,
      active_session_id: srcRow?.active_session_id ?? null,
      room_count: srcParsed.sessions.length,
      text_room_count: textRoomCount,
      uuid_room_count: sourceUuidIds.length,
      message_count: sourceMessageCount,
      pinned_count: srcParsed.sessions.filter((r) => Boolean(r.pinned)).length,
      saved_count: srcParsed.sessions.filter((r) => Boolean(r.saved)).length,
      conversations_count: sourceConvIds.length,
      messages_table_count: messagesTableCount,
      room_memories_count: sourceMemoryConversationIds.length,
      incomplete_rooms: srcParsed.incompleteIds.length,
      duplicate_room_ids: srcParsed.duplicateIds.length,
      malformed_json: !srcParsed.valid,
    },
    target: {
      admin_id: params.targetAdminId,
      exists_history_row: Boolean(tgtRow),
      revision: tgtRow?.revision ?? 0,
      active_session_id: tgtRow?.active_session_id ?? null,
      room_count: tgtParsed.sessions.length,
      message_count: targetMessageCount,
    },
    merged_preview: {
      expected_room_count: tgtParsed.sessions.length + srcParsed.sessions.length,
      expected_message_count: targetMessageCount + sourceMessageCount,
      expected_conversations_transferred: sourceConvIds.length,
      expected_memories_updated: sourceMemoryConversationIds.length,
      active_session_id_strategy: activeStrategy,
    },
    out_of_scope_counts: {
      other_legacy_source_rooms: otherLegacyRooms,
      other_account_history_rows: otherAccountRows,
    },
  };

  return {
    summary,
    sourceSessions: srcParsed.sessions,
    targetSessions: tgtParsed.sessions,
    sourceUuidConversationIds: sourceConvIds,
    sourceMemoryConversationIds,
    mergedActiveSessionId,
  };
}

/**
 * Read-only dry-run simulation for transferring one confirmed legacy source to an active Admin.
 * Executes inside BEGIN TRANSACTION READ ONLY; NEVER writes, creates rows, or mutates state.
 */
export async function planLegacyHistoryTransfer(params: {
  client: QueryableClient;
  instanceFingerprint: string;
  profile: 'lite' | 'original';
  sourceAccountId: string;
  targetAdminId: string;
}): Promise<TransferPlanSummary> {
  await params.client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const ctx = await computePlanInternal(params);
    await params.client.query('COMMIT');
    return ctx.summary;
  } catch (err) {
    await params.client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * Transactional, single-connection transfer of one confirmed legacy source to an active Admin.
 * Enforces backup confirmation, write-freeze confirmation, state fingerprint match,
 * deterministic advisory + row locks, exact per-room equality verification before COMMIT,
 * full ROLLBACK on any failure, and safe idempotent no-op when source is already empty.
 */
export async function applyLegacyHistoryTransfer(
  input: ApplyTransferInput,
): Promise<ApplyTransferResult> {
  if (!input.backupVerified) {
    throw new Error(
      'Transfer ditolak: konfirmasi backup terverifikasi (--backup-verified) wajib disertakan.',
    );
  }
  if (!input.writesFrozenConfirmed) {
    throw new Error(
      'Transfer ditolak: konfirmasi jendela tanpa penulisan (--writes-frozen) wajib disertakan.',
    );
  }
  if (!input.expectedPlanFingerprint || input.expectedPlanFingerprint.length !== 64) {
    throw new Error(
      'Transfer ditolak: sidik keadaan simulasi (--plan-fingerprint) 64 karakter SHA-256 wajib valid.',
    );
  }

  await input.client.query('BEGIN');
  try {
    // 1. Deterministic transaction-scoped advisory lock (covers empty target row case too)
    const [k1, k2] = advisoryLockKeyPair(
      input.sourceAccountId,
      input.targetAdminId,
    );
    await input.client.query('SELECT pg_advisory_xact_lock($1, $2)', [k1, k2]);

    // 2. Lock existing rows in deterministic order
    if (isUuid(input.targetAdminId)) {
      await input.client.query(
        `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
        [input.targetAdminId],
      );
    }
    const sortedAccounts = [input.sourceAccountId, input.targetAdminId].sort();
    await input.client.query(
      `SELECT account_id FROM account_history_state WHERE account_id = ANY($1::text[]) ORDER BY account_id FOR UPDATE`,
      [sortedAccounts],
    );
    await input.client.query(
      `SELECT id FROM conversations WHERE account_id = $1 ORDER BY id FOR UPDATE`,
      [input.sourceAccountId],
    );

    // 3. Re-compute plan inside transaction lock and verify fingerprint & blockers
    const ctx = await computePlanInternal({
      client: input.client,
      instanceFingerprint: input.instanceFingerprint,
      profile: input.profile,
      sourceAccountId: input.sourceAccountId,
      targetAdminId: input.targetAdminId,
    });

    if (!ctx.summary.can_apply) {
      throw new Error(
        `Transfer dibatalkan karena syarat tidak terpenuhi: ${ctx.summary.blockers.join(' ')}`,
      );
    }

    if (ctx.summary.plan_fingerprint !== input.expectedPlanFingerprint) {
      throw new Error(
        'Transfer dibatalkan: keadaan data berubah sejak simulasi (plan fingerprint tidak cocok). Jalankan plan-history ulang.',
      );
    }

    // 4. Safe idempotent no-op when source is already empty (no revision bump)
    if (ctx.summary.idempotent_empty_source) {
      await input.client.query('COMMIT');
      return {
        applied: false,
        idempotent_noop: true,
        source_account_id: input.sourceAccountId,
        target_admin_id: input.targetAdminId,
        plan_fingerprint: ctx.summary.plan_fingerprint,
        source_revision_before: ctx.summary.source.revision,
        source_revision_after: ctx.summary.source.revision,
        target_revision_before: ctx.summary.target.revision,
        target_revision_after: ctx.summary.target.revision,
        transferred_rooms: 0,
        transferred_messages: 0,
        transferred_conversations: 0,
        updated_room_memories: 0,
        final_target_rooms: ctx.summary.target.room_count,
        final_target_messages: ctx.summary.target.message_count,
      };
    }

    // 5. Merge JSONB rooms preserving exact room content & sidebar ordering
    const mergedSessions = mergeHistorySessionsPreservingOrder(
      ctx.targetSessions,
      ctx.sourceSessions,
    );
    const nextTargetRevision = ctx.summary.target.revision + 1;
    const nextSourceRevision = ctx.summary.source.revision + 1;

    await input.client.query(
      `INSERT INTO account_history_state (account_id, revision, active_session_id, sessions_json, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())
       ON CONFLICT (account_id)
       DO UPDATE SET
         revision = EXCLUDED.revision,
         active_session_id = EXCLUDED.active_session_id,
         sessions_json = EXCLUDED.sessions_json,
         updated_at = NOW()`,
      [
        input.targetAdminId,
        nextTargetRevision,
        ctx.mergedActiveSessionId,
        JSON.stringify(mergedSessions),
      ],
    );

    // 6. Transfer matching relational conversations and room_memories owner marker
    let transferredConversations = 0;
    let updatedRoomMemories = 0;
    if (ctx.sourceUuidConversationIds.length > 0) {
      const updConv = await input.client.query(
        `UPDATE conversations
         SET account_id = $1
         WHERE id = ANY($2::uuid[]) AND account_id = $3`,
        [
          input.targetAdminId,
          ctx.sourceUuidConversationIds,
          input.sourceAccountId,
        ],
      );
      transferredConversations =
        typeof updConv.rowCount === 'number'
          ? updConv.rowCount
          : ctx.sourceUuidConversationIds.length;

      if (ctx.sourceMemoryConversationIds.length > 0) {
        const updMem = await input.client.query(
          `UPDATE room_memories
           SET facts_json = jsonb_set(COALESCE(facts_json, '{}'::jsonb), '{account_id}', to_jsonb($1::text), true)
           WHERE conversation_id = ANY($2::uuid[])`,
          [input.targetAdminId, ctx.sourceMemoryConversationIds],
        );
        updatedRoomMemories =
          typeof updMem.rowCount === 'number'
            ? updMem.rowCount
            : ctx.sourceMemoryConversationIds.length;
      }
    }

    // 7. Clear ONLY transferred source state, keeping row with incremented revision
    await input.client.query(
      `UPDATE account_history_state
       SET revision = $1,
           active_session_id = NULL,
           sessions_json = '[]'::jsonb,
           updated_at = NOW()
       WHERE account_id = $2`,
      [nextSourceRevision, input.sourceAccountId],
    );

    // 8. Re-read and verify per-room content equality, exact JSON totals, AND relational counts BEFORE COMMIT
    if (transferredConversations !== ctx.sourceUuidConversationIds.length) {
      throw new Error(
        `Verifikasi pra-commit gagal: conversations dipindahkan (${transferredConversations}) tidak sama dengan rencana (${ctx.sourceUuidConversationIds.length}).`,
      );
    }
    if (updatedRoomMemories !== ctx.sourceMemoryConversationIds.length) {
      throw new Error(
        `Verifikasi pra-commit gagal: room_memories diperbarui (${updatedRoomMemories}) tidak sama dengan rencana (${ctx.sourceMemoryConversationIds.length}).`,
      );
    }
    const remainingSrcConvRes = await input.client.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM conversations WHERE account_id = $1`,
      [input.sourceAccountId],
    );
    const remainingSrcConvs = Number(remainingSrcConvRes.rows[0]?.c || 0);
    if (remainingSrcConvs !== 0) {
      throw new Error(
        `Verifikasi pra-commit gagal: masih tersisa ${remainingSrcConvs} baris conversations pada sumber.`,
      );
    }
    if (ctx.sourceMemoryConversationIds.length > 0) {
      const memOwnerCheckRes = await input.client.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c
         FROM room_memories
         WHERE conversation_id = ANY($1::uuid[])
           AND facts_json->>'account_id' = $2`,
        [ctx.sourceMemoryConversationIds, input.targetAdminId],
      );
      const ownedMemories = Number(memOwnerCheckRes.rows[0]?.c || 0);
      if (ownedMemories !== ctx.sourceMemoryConversationIds.length) {
        throw new Error(
          `Verifikasi pra-commit gagal: penanda pemilik room_memories (${ownedMemories}) tidak sesuai rencana (${ctx.sourceMemoryConversationIds.length}).`,
        );
      }
    }

    const verifyTgtRes = await input.client.query<{
      revision: number;
      sessions_json: string;
    }>(
      `SELECT revision, sessions_json::text AS sessions_json
       FROM account_history_state WHERE account_id = $1`,
      [input.targetAdminId],
    );
    const persistedTgt = parseSessionsJson(verifyTgtRes.rows[0]?.sessions_json);
    const expectedMap = new Map<string, string>();
    for (const room of [...ctx.targetSessions, ...ctx.sourceSessions]) {
      expectedMap.set(room.id, canonicalStringify(room));
    }
    const persistedMap = new Map<string, string>();
    for (const room of persistedTgt.sessions) {
      persistedMap.set(room.id, canonicalStringify(room));
    }
    if (
      !persistedTgt.valid ||
      persistedMap.size !== expectedMap.size ||
      countMessagesInSessions(persistedTgt.sessions) !==
        ctx.summary.merged_preview.expected_message_count
    ) {
      throw new Error(
        'Verifikasi pra-commit gagal: jumlah room atau pesan hasil gabungan tidak sesuai ekspektasi.',
      );
    }
    for (const [roomId, expectedJson] of expectedMap.entries()) {
      if (persistedMap.get(roomId) !== expectedJson) {
        throw new Error(
          `Verifikasi pra-commit gagal: isi room "${roomId}" tidak identik setelah penggabungan.`,
        );
      }
    }

    await input.client.query('COMMIT');

    return {
      applied: true,
      idempotent_noop: false,
      source_account_id: input.sourceAccountId,
      target_admin_id: input.targetAdminId,
      plan_fingerprint: ctx.summary.plan_fingerprint,
      source_revision_before: ctx.summary.source.revision,
      source_revision_after: nextSourceRevision,
      target_revision_before: ctx.summary.target.revision,
      target_revision_after: nextTargetRevision,
      transferred_rooms: ctx.summary.source.room_count,
      transferred_messages: ctx.summary.source.message_count,
      transferred_conversations: transferredConversations,
      updated_room_memories: updatedRoomMemories,
      final_target_rooms: persistedTgt.sessions.length,
      final_target_messages: countMessagesInSessions(persistedTgt.sessions),
    };
  } catch (err) {
    await input.client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * Post-commit read-only verification on a fresh connection/transaction.
 */
export async function verifyLegacyHistoryTransfer(
  input: VerifyTransferInput,
): Promise<VerifyTransferResult> {
  await input.client.query('BEGIN TRANSACTION READ ONLY');
  try {
    const [srcRes, tgtRes, srcConvRes] = await Promise.all([
      input.client.query<{ sessions_json: string }>(
        `SELECT sessions_json::text AS sessions_json FROM account_history_state WHERE account_id = $1`,
        [input.sourceAccountId],
      ),
      input.client.query<{ revision: number; sessions_json: string }>(
        `SELECT revision, sessions_json::text AS sessions_json FROM account_history_state WHERE account_id = $1`,
        [input.targetAdminId],
      ),
      input.client.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM conversations WHERE account_id = $1`,
        [input.sourceAccountId],
      ),
    ]);

    const srcParsed = srcRes.rows[0]
      ? parseSessionsJson(srcRes.rows[0].sessions_json)
      : { valid: true, sessions: [] as HistorySessionRecord[] };
    const tgtParsed = tgtRes.rows[0]
      ? parseSessionsJson(tgtRes.rows[0].sessions_json)
      : { valid: true, sessions: [] as HistorySessionRecord[] };

    const srcRemainingRooms = srcParsed.sessions.length;
    const srcRemainingConvs = Number(srcConvRes.rows[0]?.c || 0);
    const targetRooms = tgtParsed.sessions.length;
    const targetMessages = countMessagesInSessions(tgtParsed.sessions);
    const targetRevision = tgtRes.rows[0]?.revision ?? 0;

    const issues: string[] = [];
    if (srcRemainingRooms > 0) {
      issues.push(`Sumber masih menyisakan ${srcRemainingRooms} room di account_history_state.`);
    }
    if (srcRemainingConvs > 0) {
      issues.push(`Sumber masih menyisakan ${srcRemainingConvs} baris di conversations.`);
    }
    if (targetRooms !== input.expectedTargetRooms) {
      issues.push(
        `Jumlah room Admin (${targetRooms}) tidak sama dengan ekspektasi (${input.expectedTargetRooms}).`,
      );
    }
    if (targetMessages !== input.expectedTargetMessages) {
      issues.push(
        `Jumlah pesan Admin (${targetMessages}) tidak sama dengan ekspektasi (${input.expectedTargetMessages}).`,
      );
    }
    if (
      typeof input.expectedTargetRevision === 'number' &&
      targetRevision < input.expectedTargetRevision
    ) {
      issues.push(
        `Revisi Admin (${targetRevision}) lebih kecil dari ekspektasi (${input.expectedTargetRevision}).`,
      );
    }

    await input.client.query('COMMIT');
    return {
      verified: issues.length === 0,
      issues,
      source_remaining_rooms: srcRemainingRooms,
      source_remaining_conversations: srcRemainingConvs,
      target_rooms: targetRooms,
      target_messages: targetMessages,
      target_revision: targetRevision,
    };
  } catch (err) {
    await input.client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}
