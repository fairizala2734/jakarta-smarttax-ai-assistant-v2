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

export function validateRunCreate(raw: unknown): ValidatedRunCreate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('Data putaran uji harus berupa objek JSON.');
  }
  const obj = raw as Record<string, unknown>;
  const exactQuestion = asTrimmedString(obj.exact_question, 8000);
  if (!exactQuestion) throw new BadRequestException('exact_question pada putaran uji wajib diisi.');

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

  const selectedContext = Array.isArray(obj.selected_context)
    ? obj.selected_context.slice(0, 24).map((item) => {
        const m = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        const rawMsgId = typeof m.message_id === 'string' ? m.message_id.trim() : '';
        if (rawMsgId) {
          throw new BadRequestException(
            'selected_context.message_id (tautan pesan chat pribadi) tidak diizinkan pada Quality Lab Tim Admin.',
          );
        }
        return {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: asTrimmedString(m.content, 4000),
          timestamp: typeof m.timestamp === 'string' ? m.timestamp.slice(0, 64) : undefined,
        };
      })
    : [];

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
