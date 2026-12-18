import {
  ContextMessageSnapshot,
  EvaluationRun,
  EvaluationSourceRef,
  EvaluationTrace,
  QUALITY_RUBRIC_VERSION,
  QUALITY_SCHEMA_VERSION,
  RunMetadata,
  RuntimeProfile,
  TerminalStatus,
} from '../types/responseQuality';
import { createStableQualityId, createUnknownRunMetadata } from './qualityRubric';

export const MISSING_TRACE_NOTICE = 'Jejak retrieval tidak tersedia';

export interface CaptureArmState {
  armed: boolean;
  room_id: string | null;
  case_id: string | null;
  label: string | null;
  armed_at: string | null;
  consumed_turn_keys: string[];
}

export function createCaptureArmState(): CaptureArmState {
  return {
    armed: false,
    room_id: null,
    case_id: null,
    label: null,
    armed_at: null,
    consumed_turn_keys: [],
  };
}

export function armNextCapture(
  state: CaptureArmState,
  params: { roomId: string; caseId?: string | null; label?: string | null },
): CaptureArmState {
  return {
    ...state,
    armed: true,
    room_id: params.roomId,
    case_id: params.caseId ?? null,
    label: params.label ?? null,
    armed_at: new Date().toISOString(),
  };
}

export function disarmCapture(state: CaptureArmState): CaptureArmState {
  return {
    ...state,
    armed: false,
    room_id: null,
    case_id: null,
    label: null,
    armed_at: null,
  };
}

export interface ConsumeCaptureResult {
  should_capture: boolean;
  reason?: 'not_armed' | 'room_mismatch' | 'duplicate_turn';
  bound_case_id: string | null;
  next_state: CaptureArmState;
}

/**
 * Consumes a one-shot armed capture for a specific room and turnKey.
 * - Prevents wrong-room capture when user switched rooms after arming.
 * - Deduplicates rapid double-clicks on the same turnKey.
 * - Auto-disarms immediately once consumed.
 */
export function consumeArmedCapture(
  state: CaptureArmState,
  params: { roomId: string; turnKey: string },
): ConsumeCaptureResult {
  if (!state.armed) {
    return { should_capture: false, reason: 'not_armed', bound_case_id: null, next_state: state };
  }
  if (state.room_id !== params.roomId) {
    return {
      should_capture: false,
      reason: 'room_mismatch',
      bound_case_id: null,
      next_state: disarmCapture(state),
    };
  }
  if (state.consumed_turn_keys.includes(params.turnKey)) {
    return {
      should_capture: false,
      reason: 'duplicate_turn',
      bound_case_id: null,
      next_state: disarmCapture(state),
    };
  }

  const nextConsumed = [...state.consumed_turn_keys.slice(-63), params.turnKey];
  return {
    should_capture: true,
    bound_case_id: state.case_id,
    next_state: {
      armed: false,
      room_id: null,
      case_id: null,
      label: null,
      armed_at: null,
      consumed_turn_keys: nextConsumed,
    },
  };
}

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

/**
 * Recursively strips any forbidden keys (system prompts, reasoning, cookies, tokens,
 * raw histories) from a captured evaluation trace object before saving.
 */
export function stripForbiddenCaptureFields<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenCaptureFields(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_TRACE_KEYS.has(k)) continue;
    out[k] = stripForbiddenCaptureFields(v);
  }
  return out as T;
}

export interface ChatTurnMessageLike {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  references?: Array<Record<string, unknown>>;
  model_used?: string;
  request_id?: string;
  turn_id?: string;
  mode_kapabilitas?: string;
  timings?: {
    first_token_ms?: number | null;
    total_ms?: number | null;
  };
  evaluation_trace?: EvaluationTrace | null;
}

export function normalizeChatReferences(
  refs?: Array<Record<string, unknown>>,
): EvaluationSourceRef[] {
  if (!Array.isArray(refs)) return [];
  return refs.map((r, idx) => ({
    citation_number:
      typeof r.citation_number === 'number'
        ? r.citation_number
        : typeof r.index === 'number'
          ? r.index
          : idx + 1,
    document_id: typeof r.document_id === 'string' ? r.document_id : undefined,
    title: String(r.document_name || r.doc_name || r.title || `Sumber ${idx + 1}`),
    article: typeof r.legal_path === 'string' ? r.legal_path : undefined,
    page:
      typeof r.page === 'number' || typeof r.page === 'string'
        ? r.page
        : typeof r.page_number === 'number'
          ? r.page_number
          : null,
    source_format: typeof r.source_format === 'string' ? r.source_format : undefined,
    portal_label: typeof r.portal_label === 'string' ? r.portal_label : undefined,
    source_url: typeof r.source_url === 'string' ? r.source_url : undefined,
    pdf_url: typeof r.pdf_url === 'string' ? r.pdf_url : undefined,
    legal_path: typeof r.legal_path === 'string' ? r.legal_path : undefined,
    snippet: typeof r.snippet === 'string' ? r.snippet : undefined,
    is_internal: r.source_format === 'direct_pdf' || r.source_format === 'direct_excel',
  }));
}

export interface MarkNormalTurnInput {
  caseId: string;
  runNumber: number;
  roomId: string | null;
  assistantMessage: ChatTurnMessageLike;
  pairedUserMessage?: ChatTurnMessageLike | null;
  candidateUserMessages?: ChatTurnMessageLike[];
  selectedContext?: ContextMessageSnapshot[];
  metadataOverrides?: Partial<RunMetadata>;
}

export type MarkNormalTurnResult =
  | {
      ok: true;
      run: EvaluationRun;
      trace_notice: string;
    }
  | {
      ok: false;
      needs_question_selection: true;
      candidate_questions: Array<{ id: string; content: string }>;
    };

/**
 * Builds an EvaluationRun when marking a normal chat answer after the fact.
 * Never fabricates retrieval traces; explicitly marks `missing_trace` and notice.
 */
export function buildRunFromMarkedTurn(input: MarkNormalTurnInput): MarkNormalTurnResult {
  const question = input.pairedUserMessage?.content?.trim() || '';
  if (!question) {
    return {
      ok: false,
      needs_question_selection: true,
      candidate_questions: (input.candidateUserMessages || [])
        .filter((m) => m.role === 'user' && m.content.trim().length > 0)
        .map((m) => ({ id: m.id, content: m.content })),
    };
  }

  const nowIso = new Date().toISOString();
  const baseMeta = createUnknownRunMetadata({
    ...(input.assistantMessage.model_used
      ? { model: { value: input.assistantMessage.model_used, provenance: 'runtime' } }
      : {}),
    ...(input.assistantMessage.mode_kapabilitas
      ? { mode: { value: input.assistantMessage.mode_kapabilitas, provenance: 'runtime' } }
      : {}),
    ...(typeof input.assistantMessage.timings?.first_token_ms === 'number'
      ? { ttft_ms: { value: input.assistantMessage.timings.first_token_ms, provenance: 'runtime' } }
      : {}),
    ...(typeof input.assistantMessage.timings?.total_ms === 'number'
      ? { total_ms: { value: input.assistantMessage.timings.total_ms, provenance: 'runtime' } }
      : {}),
    completed_at: { value: nowIso, provenance: 'user_input' },
    ...input.metadataOverrides,
  });

  const run: EvaluationRun = {
    id: createStableQualityId('run'),
    case_id: input.caseId,
    run_number: input.runNumber,
    origin: 'normal_chat_marked',
    request_id: input.assistantMessage.request_id ?? null,
    turn_id: input.assistantMessage.turn_id ?? input.assistantMessage.id ?? null,
    room_id: input.roomId,
    terminal_status: 'done',
    exact_question: question,
    selected_context: input.selectedContext ?? [],
    final_answer: input.assistantMessage.content,
    sources: normalizeChatReferences(input.assistantMessage.references),
    evaluation_trace: null,
    evidence_completeness: 'missing_trace',
    metadata: baseMeta,
    created_at: nowIso,
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
  };

  return {
    ok: true,
    run,
    trace_notice: MISSING_TRACE_NOTICE,
  };
}

export interface CapturedStreamInput {
  caseId: string;
  runNumber: number;
  origin: 'explicit_capture' | 'regression_replay';
  roomId: string | null;
  question: string;
  selectedContext?: ContextMessageSnapshot[];
  terminalStatus: TerminalStatus;
  terminalError?: string | null;
  donePayload?: {
    answer?: string;
    references?: Array<Record<string, unknown>>;
    model_used?: string;
    mode_kapabilitas?: string;
    request_id?: string;
    turn_id?: string;
    timings?: {
      first_token_ms?: number | null;
      total_ms?: number | null;
    };
    evaluation_trace?: EvaluationTrace | null;
  } | null;
  startedAtIso: string;
  completedAtIso?: string;
  metadataOverrides?: Partial<RunMetadata>;
}

/**
 * Captures an EvaluationRun from an opted-in stream execution ONLY after a valid
 * terminal state is reached. Strips forbidden fields and preserves truncation markers.
 */
export function buildRunFromCapturedStream(input: CapturedStreamInput): EvaluationRun {
  const completedAt = input.completedAtIso || new Date().toISOString();
  const cleanTrace = input.donePayload?.evaluation_trace
    ? stripForbiddenCaptureFields(input.donePayload.evaluation_trace)
    : null;

  const traceProfile: RuntimeProfile =
    cleanTrace?.profile === 'original' || cleanTrace?.profile === 'lite'
      ? cleanTrace.profile
      : 'unknown';

  const metadata = createUnknownRunMetadata({
    profile: {
      value: traceProfile,
      provenance: traceProfile !== 'unknown' ? 'runtime' : 'unknown',
    },
    model: input.donePayload?.model_used
      ? { value: input.donePayload.model_used, provenance: 'runtime' }
      : cleanTrace?.model
        ? { value: cleanTrace.model, provenance: 'runtime' }
        : { value: 'unknown', provenance: 'unknown' },
    mode: input.donePayload?.mode_kapabilitas
      ? { value: input.donePayload.mode_kapabilitas, provenance: 'runtime' }
      : cleanTrace?.mode
        ? { value: cleanTrace.mode, provenance: 'runtime' }
        : { value: 'unknown', provenance: 'unknown' },
    route: cleanTrace?.route
      ? { value: cleanTrace.route, provenance: 'runtime' }
      : { value: 'unknown', provenance: 'unknown' },
    hit_set_hash: {
      value: cleanTrace?.hit_set_hash ?? null,
      provenance: cleanTrace?.hit_set_hash ? 'runtime' : 'unknown',
    },
    started_at: { value: input.startedAtIso, provenance: 'runtime' },
    completed_at: { value: completedAt, provenance: 'runtime' },
    ttft_ms: {
      value:
        typeof input.donePayload?.timings?.first_token_ms === 'number'
          ? input.donePayload.timings.first_token_ms
          : null,
      provenance:
        typeof input.donePayload?.timings?.first_token_ms === 'number' ? 'runtime' : 'unknown',
    },
    total_ms: {
      value:
        typeof input.donePayload?.timings?.total_ms === 'number'
          ? input.donePayload.timings.total_ms
          : null,
      provenance:
        typeof input.donePayload?.timings?.total_ms === 'number' ? 'runtime' : 'unknown',
    },
    ...input.metadataOverrides,
  });

  const evidenceCompleteness =
    !cleanTrace
      ? 'missing_trace'
      : cleanTrace.truncated || cleanTrace.incomplete_mapping
        ? 'partial'
        : 'complete';

  return {
    id: createStableQualityId('run'),
    case_id: input.caseId,
    run_number: input.runNumber,
    origin: input.origin,
    request_id: input.donePayload?.request_id ?? null,
    turn_id: input.donePayload?.turn_id ?? null,
    room_id: input.roomId,
    terminal_status: input.terminalStatus,
    terminal_error: input.terminalError ?? null,
    exact_question: input.question,
    selected_context: input.selectedContext ?? [],
    final_answer: input.donePayload?.answer ?? '',
    sources: normalizeChatReferences(input.donePayload?.references),
    evaluation_trace: cleanTrace,
    evidence_completeness: evidenceCompleteness,
    metadata,
    created_at: completedAt,
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
  };
}
