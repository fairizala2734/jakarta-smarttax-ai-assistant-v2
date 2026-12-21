import {
  BadRequestException,
  ForbiddenException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';

export const QUALITY_SCHEMA_VERSION = '1.0.0' as const;
export const QUALITY_RUBRIC_VERSION = '1.0.0' as const;
export const QUALITY_DELETED_ADMIN_LABEL = 'Admin terhapus' as const;
export const QUALITY_INTERNAL_ENTRY_SOURCE = 'internal_admin' as const;

export const MAX_QUALITY_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_QUALITY_TRACE_BYTES = 128 * 1024; // 128 KiB
export const MAX_QUALITY_TRACE_HITS = 24;
export const MAX_QUALITY_PAGE_SIZE = 50;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FORBIDDEN_ACTOR_KEYS = new Set([
  'actor_user_id',
  'created_by_user_id',
  'updated_by_user_id',
  'archived_by_user_id',
  'approved_by_user_id',
  'revoked_by_user_id',
  'account_id',
  'owner_id',
  'impersonate_user_id',
  'spoofed_actor',
  'user_id',
]);

const FORBIDDEN_INSTANCE_KEYS = new Set([
  'instance_id',
  'source_instance_id',
  'target_instance_id',
  'workspace_instance_id',
]);

const FORBIDDEN_CHAT_LINK_KEYS = new Set([
  'conversation_id',
  'personal_room_id',
  'chat_room_id',
  'source_conversation_id',
  'source_message_id',
]);

const ISOLATED_EVAL_ROOM_RE = /^eval_(?:test|replay)_[a-zA-Z0-9_-]{1,64}$/;
const ISOLATED_EVAL_ID_RE = /^eval_[a-zA-Z0-9_-]{1,64}$/;

const FORBIDDEN_TRACE_KEYS = new Set([
  'system_prompt',
  'systemPrompt',
  'reasoning',
  'thinking',
  'cookie',
  'cookies',
  'access_token',
  'accessToken',
  'authorization',
  'csrf_token',
  'raw_history',
  'full_history',
]);

const SOURCE_CLAIM_KEYS = new Set([
  'entry_source',
  'source',
  'feedback_source',
  'evaluation_source',
  'data_source',
  'actor_source',
  'label_source',
  'origin',
  'import_source',
  'provenance',
  'source_type',
]);

const FORBIDDEN_SOURCE_VALUES = new Set(['simulated_user', 'real_user']);

const ALLOWED_TASK_TYPES = new Set([
  'factual_lookup',
  'cross_chapter_summary',
  'table_narrative_conflict',
  'partial_source',
  'missing_source',
  'multi_turn',
  'dual_scenario_simulation',
  'catalog',
  'greeting',
  'procedural',
  'other',
]);

const ALLOWED_CASE_ORIGINS = new Set([
  'normal_chat',
  'planned_test',
  'historical_import',
  'regression_replay',
  'leader_session',
]);

const ALLOWED_RUN_ORIGINS = new Set([
  'normal_chat_marked',
  'explicit_capture',
  'historical_import',
  'regression_replay',
]);

const ALLOWED_TERMINAL_STATUSES = new Set([
  'done',
  'error',
  'aborted',
  'timeout',
  'incomplete_eof',
  'historical_unverified',
]);

const ALLOWED_EVIDENCE_COMPLETENESS = new Set([
  'complete',
  'partial',
  'missing_trace',
  'historical_limited',
]);

const ALLOWED_PROFILES = new Set(['original', 'lite', 'unknown']);

const ALLOWED_EVALUATOR_IDS = new Set([
  'antigravity',
  'codex',
  'chatgpt_web',
  'other_ai',
]);

const ALLOWED_EVALUATOR_ROLES = new Set([
  'self_evaluator',
  'independent_evaluator',
]);

const ALLOWED_VERDICTS = new Set([
  'PASS',
  'PASS WITH NOTES',
  'FAIL',
  'UNVERIFIED',
]);

const ALLOWED_SEVERITIES = new Set([
  'NONE',
  'LOW',
  'MEDIUM',
  'HIGH',
  'CRITICAL',
]);

const ALLOWED_IMPORT_SOURCES = new Set([
  'manual_form',
  'json_import',
  'markdown_import',
  'paste_import',
  'historical_import',
]);

const ALLOWED_HUMAN_AUTHOR_ROLES = new Set([
  'developer',
  'supervisor',
  'tester',
]);

const ALLOWED_CURATION_COLLECTIONS = new Set([
  'verified_reference',
  'failure_case',
  'preference_pair',
  'regression_suite',
]);

const SERVER_PROVENANCE_CLAIMS = new Set([
  'runtime',
  'server',
  'server_verified',
  'verified',
  'system',
]);

export interface ProvenancedString {
  value: string;
  provenance: 'user_input' | 'imported' | 'unknown';
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function assertUuid(value: unknown, fieldName: string): string {
  if (!isUuid(value)) {
    throw new BadRequestException(`Format UUID tidak valid untuk ${fieldName}.`);
  }
  return value.trim().toLowerCase();
}

export function assertPayloadSize(payload: unknown): void {
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(JSON.stringify(payload ?? null), 'utf8');
  } catch {
    throw new BadRequestException('Payload JSON tidak dapat diserialisasi.');
  }
  if (bytes > MAX_QUALITY_PAYLOAD_BYTES) {
    throw new PayloadTooLargeException(
      `Ukuran payload Quality Lab melebihi batas maksimal (${Math.round(MAX_QUALITY_PAYLOAD_BYTES / 1024)} KiB).`,
    );
  }
}

/**
 * Recursively rejects spoofed actor IDs, cross-instance references, and any claim
 * of `simulated_user` or `real_user` anywhere in the payload (including nested structures).
 */
export function assertNoForbiddenActorOrSourceClaims(
  value: unknown,
  depth = 0,
): void {
  if (depth > 20 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenActorOrSourceClaims(item, depth + 1);
    }
    return;
  }
  if (typeof value !== 'object') return;

  for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase();
    if (FORBIDDEN_ACTOR_KEYS.has(key) && rawVal !== undefined && rawVal !== null && rawVal !== '') {
      throw new BadRequestException(
        `Kolom identitas aktor (${rawKey}) ditetapkan oleh server dari sesi aktif dan tidak boleh dikirim klien.`,
      );
    }
    if (FORBIDDEN_INSTANCE_KEYS.has(key) && rawVal !== undefined && rawVal !== null && rawVal !== '') {
      throw new ForbiddenException(
        'Referensi lintas instance tidak diizinkan pada ruang Quality Lab ini.',
      );
    }
    if (FORBIDDEN_CHAT_LINK_KEYS.has(key) && rawVal !== undefined && rawVal !== null && rawVal !== '') {
      throw new BadRequestException(
        `Tautan ke percakapan pribadi (${rawKey}) tidak diizinkan pada Quality Lab Tim Admin.`,
      );
    }
    if (typeof rawVal === 'string') {
      const normalized = rawVal.trim().toLowerCase();
      if (
        FORBIDDEN_SOURCE_VALUES.has(normalized) &&
        (SOURCE_CLAIM_KEYS.has(key) || key.includes('source') || key.includes('origin'))
      ) {
        throw new BadRequestException(
          `Klaim sumber "${normalized}" ditolak pada API Tim Admin (Batch 13E). Server menetapkan asal internal_admin.`,
        );
      }
      if (
        key === 'entry_source' &&
        normalized !== '' &&
        normalized !== QUALITY_INTERNAL_ENTRY_SOURCE
      ) {
        throw new BadRequestException(
          'Kolom entry_source ditetapkan oleh server sebagai internal_admin.',
        );
      }
    }
    assertNoForbiddenActorOrSourceClaims(rawVal, depth + 1);
  }
}

export function stripForbiddenTraceKeys<T>(value: T, depth = 0): T {
  if (depth > 20 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenTraceKeys(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_TRACE_KEYS.has(k)) continue;
    out[k] = stripForbiddenTraceKeys(v, depth + 1);
  }
  return out as T;
}

export function validateAndSanitizeTrace(
  rawTrace: unknown,
): Record<string, unknown> | null {
  if (rawTrace === null || rawTrace === undefined) return null;
  if (typeof rawTrace !== 'object' || Array.isArray(rawTrace)) {
    throw new BadRequestException('evaluation_trace harus berupa objek atau null.');
  }
  const cleaned = stripForbiddenTraceKeys(rawTrace as Record<string, unknown>);
  const retrievedHits = Array.isArray(cleaned.retrieved_hits) ? cleaned.retrieved_hits : [];
  if (retrievedHits.length > MAX_QUALITY_TRACE_HITS) {
    throw new PayloadTooLargeException(
      `Jumlah retrieved_hits pada evaluation_trace melebihi batas maksimal (${MAX_QUALITY_TRACE_HITS}).`,
    );
  }
  const traceBytes = Buffer.byteLength(JSON.stringify(cleaned), 'utf8');
  if (traceBytes > MAX_QUALITY_TRACE_BYTES) {
    throw new PayloadTooLargeException(
      `Ukuran evaluation_trace melebihi batas maksimal (${Math.round(MAX_QUALITY_TRACE_BYTES / 1024)} KiB).`,
    );
  }
  return cleaned;
}

/**
 * Validates and normalizes release/build/corpus metadata provenance per run.
 * - Rejects client attempts to claim server/runtime provenance for version fields.
 * - Missing/empty/unknown values stay `{ value: 'unknown', provenance: 'unknown' }`.
 * - Manual client input stays `'user_input'` (or `'imported'`), never promoted to server-verified.
 */
export function normalizeClientVersionProvenance(
  rawField: unknown,
  fieldLabel: string,
): ProvenancedString {
  if (rawField === undefined || rawField === null) {
    return { value: 'unknown', provenance: 'unknown' };
  }
  if (typeof rawField === 'string') {
    const trimmed = rawField.trim();
    if (!trimmed || trimmed.toLowerCase() === 'unknown') {
      return { value: 'unknown', provenance: 'unknown' };
    }
    return { value: trimmed.slice(0, 128), provenance: 'user_input' };
  }
  if (typeof rawField !== 'object' || Array.isArray(rawField)) {
    throw new BadRequestException(`Format metadata ${fieldLabel} tidak valid.`);
  }
  const obj = rawField as Record<string, unknown>;
  const rawProv = typeof obj.provenance === 'string' ? obj.provenance.trim().toLowerCase() : '';
  if (SERVER_PROVENANCE_CLAIMS.has(rawProv)) {
    throw new BadRequestException(
      `Klien tidak diperbolehkan mengklaim bukti server (${rawProv}) untuk ${fieldLabel}.`,
    );
  }
  const rawVal = typeof obj.value === 'string' ? obj.value.trim() : '';
  if (!rawVal || rawVal.toLowerCase() === 'unknown') {
    return { value: 'unknown', provenance: 'unknown' };
  }
  const provenance: 'user_input' | 'imported' =
    rawProv === 'imported' ? 'imported' : 'user_input';
  return { value: rawVal.slice(0, 128), provenance };
}

function asTrimmedString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function asStringArray(value: unknown, maxItems = 40, maxItemLen = 200): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === 'string' ? item.trim().slice(0, maxItemLen) : ''))
    .filter(Boolean)
    .slice(0, maxItems);
}

export function sanitizeCurationState(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      collections: [],
      reference_run_id: null,
      preference_pair: null,
      approval_history: [],
    };
  }
  const obj = raw as Record<string, unknown>;
  const collections = Array.isArray(obj.collections)
    ? [...new Set(obj.collections.filter((c): c is string => typeof c === 'string' && ALLOWED_CURATION_COLLECTIONS.has(c)))]
    : [];
  const referenceRunId =
    typeof obj.reference_run_id === 'string' && obj.reference_run_id.trim()
      ? obj.reference_run_id.trim().slice(0, 128)
      : null;
  let preferencePair: { preferred_run_id: string; rejected_run_id: string } | null = null;
  if (obj.preference_pair && typeof obj.preference_pair === 'object' && !Array.isArray(obj.preference_pair)) {
    const pp = obj.preference_pair as Record<string, unknown>;
    const pref = asTrimmedString(pp.preferred_run_id, 128);
    const rej = asTrimmedString(pp.rejected_run_id, 128);
    if (pref && rej && pref !== rej) {
      preferencePair = { preferred_run_id: pref, rejected_run_id: rej };
    }
  }
  const history = Array.isArray(obj.approval_history)
    ? obj.approval_history.slice(0, 100).map((evt) => {
        const e = (evt && typeof evt === 'object' ? evt : {}) as Record<string, unknown>;
        const rawActor = asTrimmedString(e.actor, 80);
        // Never persist account UUIDs or emails inside JSON curation history
        const safeActor =
          !rawActor || UUID_RE.test(rawActor) || rawActor.includes('@')
            ? 'Tim Admin'
            : rawActor;
        return {
          id: asTrimmedString(e.id, 80) || 'cur_evt',
          collection: ALLOWED_CURATION_COLLECTIONS.has(String(e.collection || ''))
            ? String(e.collection)
            : 'failure_case',
          action:
            e.action === 'approved' || e.action === 'revoked' || e.action === 'updated'
              ? e.action
              : 'updated',
          actor: safeActor,
          timestamp: asTrimmedString(e.timestamp, 64) || new Date().toISOString(),
          source_verified: Boolean(e.source_verified),
          run_id: typeof e.run_id === 'string' ? e.run_id.slice(0, 128) : null,
          preferred_run_id: typeof e.preferred_run_id === 'string' ? e.preferred_run_id.slice(0, 128) : null,
          rejected_run_id: typeof e.rejected_run_id === 'string' ? e.rejected_run_id.slice(0, 128) : null,
          reason: asTrimmedString(e.reason, 400),
        };
      })
    : [];

  return {
    collections,
    reference_run_id: referenceRunId,
    preference_pair: preferencePair,
    approval_history: history,
  };
}

export interface ValidatedCaseCreate {
  title: string;
  objective: string;
  question: string;
  theme: string;
  task_type: string;
  origin: string;
  success_criteria: string[];
  expected_sources: string[];
  expected_calculator: Record<string, unknown> | null;
  requires_partial_disclosure: boolean;
  tags: string[];
  curation: Record<string, unknown>;
  schema_version: string;
  rubric_version: string;
}

export function validateCaseCreate(raw: unknown): ValidatedCaseCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data kasus harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const title = asTrimmedString(obj.title, 240);
  const question = asTrimmedString(obj.question, 8000);
  if (!title) throw new BadRequestException('Judul kasus wajib diisi.');
  if (!question) throw new BadRequestException('Pertanyaan kasus wajib diisi.');

  const theme = asTrimmedString(obj.theme, 64) || 'PBB-P2';
  const taskType = asTrimmedString(obj.task_type, 64) || 'factual_lookup';
  if (!ALLOWED_TASK_TYPES.has(taskType)) {
    throw new BadRequestException(`Tipe tugas tidak dikenal: ${taskType}.`);
  }
  const origin = asTrimmedString(obj.origin, 64) || 'planned_test';
  if (!ALLOWED_CASE_ORIGINS.has(origin)) {
    throw new BadRequestException(`Asal kasus tidak dikenal: ${origin}.`);
  }

  let expectedCalculator: Record<string, unknown> | null = null;
  if (obj.expected_calculator && typeof obj.expected_calculator === 'object' && !Array.isArray(obj.expected_calculator)) {
    const c = obj.expected_calculator as Record<string, unknown>;
    const clean: Record<string, string> = {};
    for (const k of ['pokok', 'denda', 'total', 'unit']) {
      if (typeof c[k] === 'string' && c[k].trim()) clean[k] = c[k].trim().slice(0, 64);
    }
    expectedCalculator = Object.keys(clean).length > 0 ? clean : null;
  }

  return {
    title,
    objective: asTrimmedString(obj.objective, 1000),
    question,
    theme,
    task_type: taskType,
    origin,
    success_criteria: asStringArray(obj.success_criteria, 20, 300),
    expected_sources: asStringArray(obj.expected_sources, 20, 200),
    expected_calculator: expectedCalculator,
    requires_partial_disclosure: Boolean(obj.requires_partial_disclosure),
    tags: asStringArray(obj.tags, 20, 64),
    curation: sanitizeCurationState(obj.curation),
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
  };
}

export interface ValidatedCasePatch {
  expected_revision: number;
  title?: string;
  objective?: string;
  question?: string;
  theme?: string;
  task_type?: string;
  success_criteria?: string[];
  expected_sources?: string[];
  expected_calculator?: Record<string, unknown> | null;
  requires_partial_disclosure?: boolean;
  tags?: string[];
  curation?: Record<string, unknown>;
}

export function validateCasePatch(raw: unknown): ValidatedCasePatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Payload pembaruan kasus tidak valid.');
  }
  const obj = raw as Record<string, unknown>;
  const expectedRevision = Number(obj.expected_revision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    throw new BadRequestException('expected_revision wajib berupa bilangan bulat >= 1.');
  }
  const out: ValidatedCasePatch = { expected_revision: expectedRevision };
  if (obj.title !== undefined) {
    const title = asTrimmedString(obj.title, 240);
    if (!title) throw new BadRequestException('Judul kasus tidak boleh kosong.');
    out.title = title;
  }
  if (obj.objective !== undefined) out.objective = asTrimmedString(obj.objective, 1000);
  if (obj.question !== undefined) {
    const q = asTrimmedString(obj.question, 8000);
    if (!q) throw new BadRequestException('Pertanyaan kasus tidak boleh kosong.');
    out.question = q;
  }
  if (obj.theme !== undefined) out.theme = asTrimmedString(obj.theme, 64) || 'PBB-P2';
  if (obj.task_type !== undefined) {
    const tt = asTrimmedString(obj.task_type, 64);
    if (!ALLOWED_TASK_TYPES.has(tt)) throw new BadRequestException(`Tipe tugas tidak dikenal: ${tt}.`);
    out.task_type = tt;
  }
  if (obj.success_criteria !== undefined) out.success_criteria = asStringArray(obj.success_criteria, 20, 300);
  if (obj.expected_sources !== undefined) out.expected_sources = asStringArray(obj.expected_sources, 20, 200);
  if (obj.expected_calculator !== undefined) {
    if (obj.expected_calculator === null) {
      out.expected_calculator = null;
    } else if (typeof obj.expected_calculator === 'object' && !Array.isArray(obj.expected_calculator)) {
      const c = obj.expected_calculator as Record<string, unknown>;
      const clean: Record<string, string> = {};
      for (const k of ['pokok', 'denda', 'total', 'unit']) {
        if (typeof c[k] === 'string' && c[k].trim()) clean[k] = c[k].trim().slice(0, 64);
      }
      out.expected_calculator = Object.keys(clean).length > 0 ? clean : null;
    }
  }
  if (obj.requires_partial_disclosure !== undefined) {
    out.requires_partial_disclosure = Boolean(obj.requires_partial_disclosure);
  }
  if (obj.tags !== undefined) out.tags = asStringArray(obj.tags, 20, 64);
  if (obj.curation !== undefined) out.curation = sanitizeCurationState(obj.curation);
  return out;
}

export interface ValidatedRunCreate {
  origin: string;
  request_id: string | null;
  turn_id: string | null;
  room_id: string | null;
  terminal_status: string;
  terminal_error: string | null;
  exact_question: string;
  selected_context: unknown[];
  final_answer: string;
  sources: unknown[];
  evaluation_trace: Record<string, unknown> | null;
  evidence_completeness: string;
  profile: string;
  model: string;
  app_version: ProvenancedString;
  build_id: ProvenancedString;
  corpus_version: ProvenancedString;
  metadata: Record<string, unknown>;
  automated_checks: Record<string, unknown> | null;
  schema_version: string;
  rubric_version: string;
}

const ALLOWED_CONTEXT_REF_STATUSES = new Set([
  'recorded',
  'none_in_original',
  'omitted_internal',
  'truncated_or_redacted',
  'legacy_unrecorded',
]);

const ALLOWED_CONTEXT_COMPLETENESS = new Set([
  'complete',
  'partial',
  'legacy_unrecorded',
  'unknown',
]);

const ALLOWED_CONTEXT_REF_KEYS = new Set([
  'citation_number',
  'document_id',
  'chunk_id',
  'title',
  'page',
  'legal_path',
  'source_type',
  'excerpt',
  'is_internal',
]);

const ALLOWED_CONTEXT_MSG_KEYS = new Set([
  'role',
  'content',
  'timestamp',
  'message_id',
  'references',
  'reference_status',
  'had_effective_references',
  'evidence_altered',
]);

const INTERNAL_CONTEXT_SOURCE_TYPES = new Set(['direct_pdf', 'direct_excel']);

const MAX_CONTEXT_MESSAGES = 24;
const MAX_CONTEXT_MESSAGE_CHARS = 4000;
const MAX_CONTEXT_QUESTION_CHARS = 8000;
const MAX_CONTEXT_REFERENCES_PER_MESSAGE = 12;
const MAX_CONTEXT_EXCERPT_CHARS = 400;
const MAX_CONTEXT_TITLE_CHARS = 300;
const MAX_CONTEXT_LEGAL_PATH_CHARS = 300;
const MAX_CONTEXT_ID_CHARS = 128;
const MAX_CONTEXT_PAGE_CHARS = 32;
const MAX_CONTEXT_SOURCE_TYPE_CHARS = 64;

const CONTEXT_NOP_RE = /\b\d{2}\.\d{2}\.\d{3}\.\d{3}\.\d{3}-\d{4}\.\d\b|\b\d{18}\b/;
const CONTEXT_NPWP_RE = /\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b|\b\d{15}\b/;
const CONTEXT_NIK_RE = /\b\d{16}\b/;
const CONTEXT_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const CONTEXT_CREDENTIAL_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}|(?:api[_-]?key|access[_-]?token|password|passwd|secret|cookie|authorization)\s*[:=]\s*[^\s,;'"`]{4,})/i;
const CONTEXT_RAW_URL_RE = /\b(?:https?:\/\/|file:\/\/)[^\s<>'")]+/i;
const CONTEXT_WIN_PATH_RE = /\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*[^\\\s:*?"<>|]*/;
const CONTEXT_UNIX_PATH_RE = /(?:^|[\s(])(\/(?:Users|home|var|etc|root)\/[^\s)'"]+)/;

function findSensitiveContextViolations(
  value: string,
  checkUrlsAndPaths: boolean,
): string[] {
  const hits: string[] = [];
  if (CONTEXT_NOP_RE.test(value)) hits.push('NOP');
  if (CONTEXT_NIK_RE.test(value)) hits.push('NIK');
  if (CONTEXT_NPWP_RE.test(value)) hits.push('NPWP');
  if (CONTEXT_EMAIL_RE.test(value)) hits.push('email');
  if (CONTEXT_CREDENTIAL_RE.test(value)) hits.push('kredensial');
  if (checkUrlsAndPaths) {
    if (CONTEXT_RAW_URL_RE.test(value)) hits.push('URL mentah');
    if (CONTEXT_WIN_PATH_RE.test(value) || CONTEXT_UNIX_PATH_RE.test(value)) {
      hits.push('path lokal');
    }
  }
  return hits;
}

function validateAndNormalizeContextSnapshotMeta(
  raw: unknown,
  selectedContext: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('metadata.context_snapshot harus berupa objek.');
  }
  const obj = raw as Record<string, unknown>;
  const reqTheme =
    obj.request_theme === undefined || obj.request_theme === null
      ? null
      : typeof obj.request_theme === 'string'
        ? obj.request_theme.trim().slice(0, 64) || null
        : (() => {
            throw new BadRequestException('metadata.context_snapshot.request_theme harus string.');
          })();
  const reqMode =
    obj.request_mode === undefined || obj.request_mode === null
      ? null
      : typeof obj.request_mode === 'string'
        ? obj.request_mode.trim().slice(0, 64) || null
        : (() => {
            throw new BadRequestException('metadata.context_snapshot.request_mode harus string.');
          })();

  const origCount =
    typeof obj.original_message_count === 'number' &&
    Number.isInteger(obj.original_message_count) &&
    obj.original_message_count >= 0
      ? obj.original_message_count
      : selectedContext.length;
  const selCount =
    typeof obj.selected_message_count === 'number' &&
    Number.isInteger(obj.selected_message_count) &&
    obj.selected_message_count >= 0
      ? obj.selected_message_count
      : selectedContext.length;

  const rawComp =
    typeof obj.completeness === 'string' ? obj.completeness.trim() : 'unknown';
  if (!ALLOWED_CONTEXT_COMPLETENESS.has(rawComp)) {
    throw new BadRequestException(
      `metadata.context_snapshot.completeness tidak valid: ${rawComp}.`,
    );
  }

  const limitations: string[] = Array.isArray(obj.limitations)
    ? obj.limitations
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 20)
        .map((x) => x.trim().slice(0, 300))
    : [];

  const evidenceAltered = Boolean(obj.evidence_altered);
  const serverStateUnrecoverable = Boolean(obj.server_state_unrecoverable);
  const internalSnippetsIncluded = Boolean(obj.internal_snippets_included);

  // Server NEVER blindly trusts client 'complete' claim when structure contradicts it.
  const refWindowStart = Math.max(0, selectedContext.length - 4);
  const hasAlteredOrLegacyAssistant = selectedContext.some((msg, idx) => {
    if (msg.evidence_altered === true) return true;
    if (msg.role === 'assistant' && idx >= refWindowStart) {
      const status = typeof msg.reference_status === 'string' ? msg.reference_status : '';
      if (
        status === 'omitted_internal' ||
        status === 'truncated_or_redacted' ||
        status === 'legacy_unrecorded'
      ) {
        return true;
      }
    }
    return false;
  });

  let effectiveCompleteness = rawComp;
  if (
    effectiveCompleteness === 'complete' &&
    (selCount !== selectedContext.length ||
      origCount !== selectedContext.length ||
      evidenceAltered ||
      serverStateUnrecoverable ||
      hasAlteredOrLegacyAssistant)
  ) {
    effectiveCompleteness = 'partial';
    limitations.push(
      'Server menurunkan status konteks menjadi partial karena struktur/jumlah pesan atau bukti tidak utuh.',
    );
  }

  return {
    request_theme: reqTheme,
    request_mode: reqMode,
    original_message_count: Math.max(origCount, selectedContext.length),
    selected_message_count: selectedContext.length,
    completeness: effectiveCompleteness,
    limitations: [...new Set(limitations)],
    ...(evidenceAltered || hasAlteredOrLegacyAssistant ? { evidence_altered: true } : {}),
    ...(serverStateUnrecoverable ? { server_state_unrecoverable: true } : {}),
    ...(internalSnippetsIncluded ? { internal_snippets_included: true } : {}),
  };
}

export function validateRunCreate(raw: unknown): ValidatedRunCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data putaran uji harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const rawQuestion = typeof obj.exact_question === 'string' ? obj.exact_question.trim() : '';
  if (!rawQuestion) throw new BadRequestException('exact_question pada putaran uji wajib diisi.');
  if (rawQuestion.length > MAX_CONTEXT_QUESTION_CHARS) {
    throw new BadRequestException(
      `exact_question melebihi batas maksimal ${MAX_CONTEXT_QUESTION_CHARS} karakter (${rawQuestion.length}).`,
    );
  }
  const exactQuestion = rawQuestion;

  const origin = asTrimmedString(obj.origin, 64) || 'explicit_capture';
  if (!ALLOWED_RUN_ORIGINS.has(origin)) {
    throw new BadRequestException(`Asal putaran tidak dikenal: ${origin}.`);
  }
  const terminalStatus = asTrimmedString(obj.terminal_status, 64) || 'done';
  if (!ALLOWED_TERMINAL_STATUSES.has(terminalStatus)) {
    throw new BadRequestException(`Status terminal tidak dikenal: ${terminalStatus}.`);
  }
  const evidenceCompleteness =
    asTrimmedString(obj.evidence_completeness, 64) || 'missing_trace';
  if (!ALLOWED_EVIDENCE_COMPLETENESS.has(evidenceCompleteness)) {
    throw new BadRequestException(`evidence_completeness tidak dikenal: ${evidenceCompleteness}.`);
  }

  const rawMeta =
    obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>)
      : {};

  // Reject client claims of server/runtime provenance on ANY metadata field (Step 5 & AC6/AC7)
  for (const [metaKey, metaVal] of Object.entries(rawMeta)) {
    if (metaVal && typeof metaVal === 'object' && !Array.isArray(metaVal)) {
      const rawProv =
        typeof (metaVal as Record<string, unknown>).provenance === 'string'
          ? String((metaVal as Record<string, unknown>).provenance).trim().toLowerCase()
          : '';
      if (SERVER_PROVENANCE_CLAIMS.has(rawProv)) {
        throw new BadRequestException(
          `Klien tidak diperbolehkan mengklaim bukti server (${rawProv}) pada metadata.${metaKey}.`,
        );
      }
    }
  }

  // Enforce no personal chat links in room_id, request_id, turn_id, or selected_context.message_id
  const rawRoomId = typeof obj.room_id === 'string' ? obj.room_id.trim() : '';
  if (rawRoomId && !ISOLATED_EVAL_ROOM_RE.test(rawRoomId)) {
    throw new BadRequestException(
      'Tautan ke ruang chat pribadi (room_id non-isolasi) tidak diizinkan pada Quality Lab Tim Admin.',
    );
  }
  const rawRequestId = typeof obj.request_id === 'string' ? obj.request_id.trim() : '';
  if (rawRequestId && !ISOLATED_EVAL_ID_RE.test(rawRequestId)) {
    throw new BadRequestException(
      'request_id percakapan pribadi tidak diizinkan pada Quality Lab Tim Admin.',
    );
  }
  const rawTurnId = typeof obj.turn_id === 'string' ? obj.turn_id.trim() : '';
  if (rawTurnId && !ISOLATED_EVAL_ID_RE.test(rawTurnId)) {
    throw new BadRequestException(
      'turn_id percakapan pribadi tidak diizinkan pada Quality Lab Tim Admin.',
    );
  }

  const appVersion = normalizeClientVersionProvenance(rawMeta.app_version, 'app_version');
  const buildId = normalizeClientVersionProvenance(rawMeta.build_id, 'build_id');
  const corpusVersion = normalizeClientVersionProvenance(rawMeta.corpus_version, 'corpus_version');

  const rawProfileObj =
    rawMeta.profile && typeof rawMeta.profile === 'object' && !Array.isArray(rawMeta.profile)
      ? (rawMeta.profile as Record<string, unknown>)
      : {};
  const profileVal = asTrimmedString(rawProfileObj.value, 32).toLowerCase() || 'unknown';
  const profile = ALLOWED_PROFILES.has(profileVal) ? profileVal : 'unknown';

  const rawModelObj =
    rawMeta.model && typeof rawMeta.model === 'object' && !Array.isArray(rawMeta.model)
      ? (rawMeta.model as Record<string, unknown>)
      : {};
  const model = asTrimmedString(rawModelObj.value, 160) || 'unknown';

  const sanitizedTrace = validateAndSanitizeTrace(obj.evaluation_trace ?? null);

  // Preserve metadata structure with client-honest provenances (never 'runtime'/server-verified from client)
  const normalizedMetadata: Record<string, unknown> = {
    ...stripForbiddenTraceKeys(rawMeta),
    profile: {
      value: profile,
      provenance:
        profile === 'unknown'
          ? 'unknown'
          : rawProfileObj.provenance === 'imported'
            ? 'imported'
            : 'user_input',
    },
    model: {
      value: model,
      provenance:
        model === 'unknown'
          ? 'unknown'
          : rawModelObj.provenance === 'imported'
            ? 'imported'
            : 'user_input',
    },
    app_version: appVersion,
    build_id: buildId,
    corpus_version: corpusVersion,
  };

  const rawContextSnapshot =
    rawMeta.context_snapshot && typeof rawMeta.context_snapshot === 'object' && !Array.isArray(rawMeta.context_snapshot)
      ? (rawMeta.context_snapshot as Record<string, unknown>)
      : null;
  const internalSnippetsAllowed = rawContextSnapshot?.internal_snippets_included === true;

  if (obj.selected_context !== undefined && !Array.isArray(obj.selected_context)) {
    throw new BadRequestException('selected_context harus berupa array.');
  }
  const rawSelectedContext = Array.isArray(obj.selected_context) ? obj.selected_context : [];
  if (rawSelectedContext.length > MAX_CONTEXT_MESSAGES) {
    throw new BadRequestException(
      `selected_context melebihi batas maksimal ${MAX_CONTEXT_MESSAGES} pesan (${rawSelectedContext.length}).`,
    );
  }

  const selectedContext = rawSelectedContext.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestException(`selected_context[${idx}] harus berupa objek.`);
    }
    const m = item as Record<string, unknown>;
    for (const k of Object.keys(m)) {
      if (!ALLOWED_CONTEXT_MSG_KEYS.has(k)) {
        throw new BadRequestException(
          `Field "${k}" tidak diizinkan pada selected_context[${idx}].`,
        );
      }
    }
    const rawMsgId = typeof m.message_id === 'string' ? m.message_id.trim() : '';
    if (rawMsgId) {
      throw new BadRequestException(
        'selected_context.message_id (tautan pesan chat pribadi) tidak diizinkan pada Quality Lab Tim Admin.',
      );
    }
    if (m.role !== 'user' && m.role !== 'assistant') {
      throw new BadRequestException(`selected_context[${idx}].role harus "user" atau "assistant".`);
    }
    if (typeof m.content !== 'string' || !m.content.trim()) {
      throw new BadRequestException(`selected_context[${idx}].content wajib diisi.`);
    }
    const content = m.content.trim();
    if (content.length > MAX_CONTEXT_MESSAGE_CHARS) {
      throw new BadRequestException(
        `selected_context[${idx}].content melebihi batas maksimal ${MAX_CONTEXT_MESSAGE_CHARS} karakter (${content.length}).`,
      );
    }
    const contentPii = findSensitiveContextViolations(content, false);
    if (contentPii.length > 0) {
      throw new BadRequestException(
        `selected_context[${idx}].content mengandung data sensitif yang belum disaring (${contentPii.join(', ')}).`,
      );
    }

    const entry: Record<string, unknown> = {
      role: m.role,
      content,
      ...(typeof m.timestamp === 'string' ? { timestamp: m.timestamp.slice(0, 64) } : {}),
    };

    if (m.references !== undefined) {
      if (m.role === 'user') {
        throw new BadRequestException(
          `selected_context[${idx}] dengan role "user" tidak diperbolehkan membawa references.`,
        );
      }
      if (!Array.isArray(m.references)) {
        throw new BadRequestException(`selected_context[${idx}].references harus berupa array.`);
      }
      if (m.references.length > MAX_CONTEXT_REFERENCES_PER_MESSAGE) {
        throw new BadRequestException(
          `selected_context[${idx}].references melebihi batas maksimal ${MAX_CONTEXT_REFERENCES_PER_MESSAGE}.`,
        );
      }
      const validatedRefs = m.references.map((rawRef, rIdx) => {
        if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
          throw new BadRequestException(
            `selected_context[${idx}].references[${rIdx}] harus berupa objek.`,
          );
        }
        const r = rawRef as Record<string, unknown>;
        for (const rk of Object.keys(r)) {
          if (!ALLOWED_CONTEXT_REF_KEYS.has(rk)) {
            throw new BadRequestException(
              `Field "${rk}" tidak diizinkan pada selected_context[${idx}].references[${rIdx}].`,
            );
          }
        }
        if (
          typeof r.citation_number !== 'number' ||
          !Number.isInteger(r.citation_number) ||
          r.citation_number < 1 ||
          r.citation_number > 999
        ) {
          throw new BadRequestException(
            `selected_context[${idx}].references[${rIdx}].citation_number tidak valid.`,
          );
        }
        if (typeof r.title !== 'string' || !r.title.trim()) {
          throw new BadRequestException(
            `selected_context[${idx}].references[${rIdx}].title wajib diisi.`,
          );
        }
        const title = r.title.trim();
        if (title.length > MAX_CONTEXT_TITLE_CHARS) {
          throw new BadRequestException(
            `selected_context[${idx}].references[${rIdx}].title melebihi batas ${MAX_CONTEXT_TITLE_CHARS} karakter.`,
          );
        }
        const titleViolations = findSensitiveContextViolations(title, true);
        if (titleViolations.length > 0) {
          throw new BadRequestException(
            `selected_context[${idx}].references[${rIdx}].title mengandung data terlarang (${titleViolations.join(', ')}).`,
          );
        }

        let documentId: string | undefined;
        if (r.document_id !== undefined && r.document_id !== null) {
          if (typeof r.document_id !== 'string' || r.document_id.trim().length > MAX_CONTEXT_ID_CHARS) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].document_id tidak valid.`,
            );
          }
          documentId = r.document_id.trim() || undefined;
        }

        let chunkId: string | undefined;
        if (r.chunk_id !== undefined && r.chunk_id !== null) {
          if (typeof r.chunk_id !== 'string' || r.chunk_id.trim().length > MAX_CONTEXT_ID_CHARS) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].chunk_id tidak valid.`,
            );
          }
          chunkId = r.chunk_id.trim() || undefined;
        }

        let legalPath: string | undefined;
        if (r.legal_path !== undefined && r.legal_path !== null) {
          if (typeof r.legal_path !== 'string' || r.legal_path.trim().length > MAX_CONTEXT_LEGAL_PATH_CHARS) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].legal_path tidak valid.`,
            );
          }
          const lp = r.legal_path.trim();
          const lpViolations = findSensitiveContextViolations(lp, true);
          if (lpViolations.length > 0) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].legal_path mengandung data terlarang (${lpViolations.join(', ')}).`,
            );
          }
          legalPath = lp || undefined;
        }

        let page: number | string | null | undefined;
        if (r.page !== undefined && r.page !== null) {
          if (typeof r.page === 'number') {
            if (!Number.isFinite(r.page)) {
              throw new BadRequestException(
                `selected_context[${idx}].references[${rIdx}].page tidak valid.`,
              );
            }
            page = r.page;
          } else if (typeof r.page === 'string') {
            if (r.page.trim().length > MAX_CONTEXT_PAGE_CHARS) {
              throw new BadRequestException(
                `selected_context[${idx}].references[${rIdx}].page melebihi batas ${MAX_CONTEXT_PAGE_CHARS} karakter.`,
              );
            }
            page = r.page.trim() || null;
          } else {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].page harus angka atau string.`,
            );
          }
        }

        let sourceType: string | undefined;
        if (r.source_type !== undefined && r.source_type !== null) {
          if (typeof r.source_type !== 'string' || r.source_type.trim().length > MAX_CONTEXT_SOURCE_TYPE_CHARS) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].source_type tidak valid.`,
            );
          }
          sourceType = r.source_type.trim() || undefined;
        }

        const isInternal =
          r.is_internal === true ||
          (sourceType ? INTERNAL_CONTEXT_SOURCE_TYPES.has(sourceType.toLowerCase()) : false);

        let excerpt: string | undefined;
        if (r.excerpt !== undefined && r.excerpt !== null) {
          if (typeof r.excerpt !== 'string') {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].excerpt harus string.`,
            );
          }
          const ex = r.excerpt.trim();
          if (ex.length > MAX_CONTEXT_EXCERPT_CHARS) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].excerpt melebihi batas ${MAX_CONTEXT_EXCERPT_CHARS} karakter.`,
            );
          }
          if (isInternal && ex.length > 0 && !internalSnippetsAllowed) {
            throw new BadRequestException(
              `Cuplikan sumber internal pada selected_context[${idx}].references[${rIdx}] memerlukan persetujuan khusus.`,
            );
          }
          const exViolations = findSensitiveContextViolations(ex, true);
          if (exViolations.length > 0) {
            throw new BadRequestException(
              `selected_context[${idx}].references[${rIdx}].excerpt mengandung data sensitif/terlarang (${exViolations.join(', ')}).`,
            );
          }
          excerpt = ex || undefined;
        }

        return {
          citation_number: r.citation_number,
          ...(documentId ? { document_id: documentId } : {}),
          ...(chunkId ? { chunk_id: chunkId } : {}),
          title,
          ...(page !== undefined ? { page } : {}),
          ...(legalPath ? { legal_path: legalPath } : {}),
          ...(sourceType ? { source_type: sourceType } : {}),
          ...(excerpt ? { excerpt } : {}),
          ...(isInternal ? { is_internal: true } : {}),
        };
      });
      entry.references = validatedRefs;
    }

    if (m.reference_status !== undefined) {
      if (typeof m.reference_status !== 'string' || !ALLOWED_CONTEXT_REF_STATUSES.has(m.reference_status)) {
        throw new BadRequestException(`selected_context[${idx}].reference_status tidak valid.`);
      }
      entry.reference_status = m.reference_status;
    }
    if (typeof m.had_effective_references === 'boolean') {
      entry.had_effective_references = m.had_effective_references;
    }
    if (typeof m.evidence_altered === 'boolean') {
      entry.evidence_altered = m.evidence_altered;
    }
    return entry;
  });

  if (rawMeta.context_snapshot !== undefined) {
    const validatedCtxMeta = validateAndNormalizeContextSnapshotMeta(
      rawMeta.context_snapshot,
      selectedContext,
    );
    if (validatedCtxMeta) {
      normalizedMetadata.context_snapshot = validatedCtxMeta;
    } else {
      delete normalizedMetadata.context_snapshot;
    }
  }

  const sources = Array.isArray(obj.sources)
    ? stripForbiddenTraceKeys(obj.sources.slice(0, 50))
    : [];

  const automatedChecks =
    obj.automated_checks && typeof obj.automated_checks === 'object' && !Array.isArray(obj.automated_checks)
      ? stripForbiddenTraceKeys(obj.automated_checks as Record<string, unknown>)
      : null;

  return {
    origin,
    request_id: rawRequestId || null,
    turn_id: rawTurnId || null,
    room_id: rawRoomId || null,
    terminal_status: terminalStatus,
    terminal_error: typeof obj.terminal_error === 'string' ? obj.terminal_error.trim().slice(0, 500) || null : null,
    exact_question: exactQuestion,
    selected_context: selectedContext,
    final_answer: typeof obj.final_answer === 'string' ? obj.final_answer.slice(0, 60000) : '',
    sources,
    evaluation_trace: sanitizedTrace,
    evidence_completeness: evidenceCompleteness,
    profile,
    model,
    app_version: appVersion,
    build_id: buildId,
    corpus_version: corpusVersion,
    metadata: normalizedMetadata,
    automated_checks: automatedChecks,
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
  };
}

export interface ValidatedAssessmentCreate {
  evaluator_id: string;
  evaluator_role: string;
  evaluator_label: string;
  verdict: string;
  pipeline_status: string;
  end_to_end_quality_status: string;
  blocked_by_incomplete_corpus: boolean;
  severity: string;
  summary: string;
  unmapped_notes: string | null;
  import_source: string;
  payload_json: Record<string, unknown>;
  rubric_version: string;
  schema_version: string;
}

export function validateAssessmentCreate(raw: unknown): ValidatedAssessmentCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data penilaian evaluator harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const evaluatorId = asTrimmedString(obj.evaluator_id, 64);
  if (!ALLOWED_EVALUATOR_IDS.has(evaluatorId)) {
    throw new BadRequestException(`evaluator_id tidak dikenal: ${evaluatorId || '(kosong)'}.`);
  }
  const evaluatorRole = asTrimmedString(obj.evaluator_role, 64) || 'independent_evaluator';
  if (!ALLOWED_EVALUATOR_ROLES.has(evaluatorRole)) {
    throw new BadRequestException(`evaluator_role tidak dikenal: ${evaluatorRole}.`);
  }
  const evaluatorLabel = asTrimmedString(obj.evaluator_label, 120) || evaluatorId;
  const verdict = asTrimmedString(obj.verdict, 32) || 'UNVERIFIED';
  if (!ALLOWED_VERDICTS.has(verdict)) {
    throw new BadRequestException(`verdict tidak dikenal: ${verdict}.`);
  }
  const pipelineStatus = asTrimmedString(obj.pipeline_status, 32) || verdict;
  const e2eStatus = asTrimmedString(obj.end_to_end_quality_status, 32) || verdict;
  if (!ALLOWED_VERDICTS.has(pipelineStatus) || !ALLOWED_VERDICTS.has(e2eStatus)) {
    throw new BadRequestException('Status pipeline atau end-to-end tidak valid.');
  }
  const severity = asTrimmedString(obj.severity, 32) || 'NONE';
  if (!ALLOWED_SEVERITIES.has(severity)) {
    throw new BadRequestException(`severity tidak dikenal: ${severity}.`);
  }
  const importSource = asTrimmedString(obj.import_source, 64) || 'manual_form';
  if (!ALLOWED_IMPORT_SOURCES.has(importSource)) {
    throw new BadRequestException(`import_source tidak dikenal: ${importSource}.`);
  }

  const payloadJson: Record<string, unknown> = {
    dimension_scores:
      obj.dimension_scores && typeof obj.dimension_scores === 'object' && !Array.isArray(obj.dimension_scores)
        ? stripForbiddenTraceKeys(obj.dimension_scores)
        : {},
    claim_findings: Array.isArray(obj.claim_findings)
      ? stripForbiddenTraceKeys(obj.claim_findings.slice(0, 100))
      : [],
    measurable_metrics:
      obj.measurable_metrics && typeof obj.measurable_metrics === 'object' && !Array.isArray(obj.measurable_metrics)
        ? stripForbiddenTraceKeys(obj.measurable_metrics)
        : undefined,
    root_cause_hypotheses: Array.isArray(obj.root_cause_hypotheses)
      ? stripForbiddenTraceKeys(obj.root_cause_hypotheses.slice(0, 50))
      : [],
    verified_diagnoses: Array.isArray(obj.verified_diagnoses)
      ? stripForbiddenTraceKeys(obj.verified_diagnoses.slice(0, 50))
      : [],
  };

  return {
    evaluator_id: evaluatorId,
    evaluator_role: evaluatorRole,
    evaluator_label: evaluatorLabel,
    verdict,
    pipeline_status: pipelineStatus,
    end_to_end_quality_status: e2eStatus,
    blocked_by_incomplete_corpus: Boolean(obj.blocked_by_incomplete_corpus),
    severity,
    summary: asTrimmedString(obj.summary, 4000),
    unmapped_notes: typeof obj.unmapped_notes === 'string' ? obj.unmapped_notes.trim().slice(0, 4000) || null : null,
    import_source: importSource,
    payload_json: payloadJson,
    rubric_version: QUALITY_RUBRIC_VERSION,
    schema_version: QUALITY_SCHEMA_VERSION,
  };
}

export interface ValidatedFeedbackCreate {
  author_role: string;
  author_label: string;
  original_narrative: string;
  optional_score: number | null;
  ai_interpreted_categories: unknown[];
  schema_version: string;
}

export function validateFeedbackCreate(raw: unknown): ValidatedFeedbackCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data masukan naratif harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const narrative = asTrimmedString(obj.original_narrative, 8000);
  if (!narrative) {
    throw new BadRequestException('original_narrative wajib diisi dan tidak boleh kosong.');
  }
  const authorRole = asTrimmedString(obj.author_role, 32) || 'developer';
  if (!ALLOWED_HUMAN_AUTHOR_ROLES.has(authorRole)) {
    throw new BadRequestException(`author_role tidak dikenal: ${authorRole}.`);
  }
  const rawLabel = asTrimmedString(obj.author_label, 80);
  const safeLabel =
    !rawLabel || UUID_RE.test(rawLabel) || rawLabel.includes('@')
      ? authorRole === 'supervisor'
        ? 'Atasan'
        : authorRole === 'tester'
          ? 'Penguji'
          : 'Pengembang'
      : rawLabel;

  let optionalScore: number | null = null;
  if (obj.optional_score !== undefined && obj.optional_score !== null && obj.optional_score !== '') {
    const n = Number(obj.optional_score);
    if (!Number.isFinite(n) || n < 0 || n > 10) {
      throw new BadRequestException('optional_score harus berupa angka 0 hingga 10 atau null.');
    }
    optionalScore = n;
  }

  const categories = Array.isArray(obj.ai_interpreted_categories)
    ? stripForbiddenTraceKeys(obj.ai_interpreted_categories.slice(0, 40))
    : [];

  return {
    author_role: authorRole,
    author_label: safeLabel,
    original_narrative: narrative,
    optional_score: optionalScore,
    ai_interpreted_categories: categories,
    schema_version: QUALITY_SCHEMA_VERSION,
  };
}

export interface ValidatedCorrectionCreate {
  assessment_id: string | null;
  feedback_id: string | null;
  title: string;
  description: string;
  source_evidence_checked: boolean;
  schema_version: string;
}

export function validateCorrectionCreate(raw: unknown): ValidatedCorrectionCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data koreksi terverifikasi harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const title = asTrimmedString(obj.title, 240);
  const description = asTrimmedString(obj.description, 8000);
  if (!title) throw new BadRequestException('Judul koreksi wajib diisi.');
  if (!description) throw new BadRequestException('Deskripsi koreksi wajib diisi.');

  const assessmentId =
    obj.assessment_id !== undefined && obj.assessment_id !== null && obj.assessment_id !== ''
      ? assertUuid(obj.assessment_id, 'assessment_id')
      : null;
  const feedbackId =
    obj.feedback_id !== undefined && obj.feedback_id !== null && obj.feedback_id !== ''
      ? assertUuid(obj.feedback_id, 'feedback_id')
      : null;

  return {
    assessment_id: assessmentId,
    feedback_id: feedbackId,
    title,
    description,
    source_evidence_checked: Boolean(obj.source_evidence_checked),
    schema_version: QUALITY_SCHEMA_VERSION,
  };
}

export function normalizeIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128 || !/^[a-zA-Z0-9_.:-]+$/.test(trimmed)) {
    throw new BadRequestException('Format header Idempotency-Key tidak valid.');
  }
  return trimmed;
}

function canonicalSort(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalSort);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    out[k] = canonicalSort((value as Record<string, unknown>)[k]);
  }
  return out;
}

export function computeRequestHash(action: string, payload: unknown): string {
  const canonical = JSON.stringify({ action, payload: canonicalSort(payload) });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function sanitizeAuditMetadata(
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    const lk = k.toLowerCase();
    if (
      FORBIDDEN_ACTOR_KEYS.has(lk) ||
      lk.includes('token') ||
      lk.includes('password') ||
      lk.includes('email') ||
      lk.includes('name')
    ) {
      continue;
    }
    if (typeof v === 'string') {
      if (UUID_RE.test(v)) continue;
      out[k] = v.slice(0, 200);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
  }
  return out;
}
