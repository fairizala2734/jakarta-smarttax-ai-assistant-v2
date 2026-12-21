import {
  AiCategoryProposal,
  ContextMessageSnapshot,
  ContextSnapshotMeta,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  HumanFeedback,
  QualityCaseDetail,
  QualityCaseListResponse,
  QualityTeamStatus,
  VerifiedCorrection,
} from '../types/responseQuality';
import { apiFetch } from './api';
import {
  MAX_CONTEXT_QUESTION_CHARS,
  validateContextSnapshotForPersistence,
} from './qualityContext';

export const QUALITY_TEAM_AUDIENCE_NOTICE =
  'Mode Tim Admin (PostgreSQL bersama): seluruh Admin aktif saat ini maupun Admin baru di masa mendatang pada instance JST ini dapat membaca kasus, bukti sumber, penilaian, dan catatan yang disimpan di sini.';

export const QUALITY_SENSITIVE_DATA_WARNING =
  'Hanya simpan pengujian internal yang dipilih secara eksplisit. Jangan masukkan data sensitif (NIK, NOP, NPWP, kontak pribadi, kredensial) atau tautan ke chat pribadi pengguna.';

export type QualityServerErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'conflict'
  | 'unavailable'
  | 'payload_too_large'
  | 'validation'
  | 'not_found'
  | 'network'
  | 'unknown';

export class QualityServerError extends Error {
  readonly status: number;
  readonly code: QualityServerErrorCode;

  constructor(message: string, status: number, code: QualityServerErrorCode) {
    super(message);
    this.name = 'QualityServerError';
    this.status = status;
    this.code = code;
  }
}

export type QualityFetchImpl = (path: string, options?: RequestInit) => Promise<Response>;

export interface QualityRequestOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface QualityCaseListQuery {
  page?: number;
  pageSize?: number;
  includeArchived?: boolean;
  search?: string;
  theme?: string;
  origin?: string;
  profile?: string;
  model?: string;
  buildId?: string;
  verdict?: string;
  fromDate?: string;
  toDate?: string;
}

export function createIdempotencyKey(prefix = 'qlab'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function classifyHttpError(status: number): QualityServerErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  if (status === 503) return 'unavailable';
  if (status === 400 || status === 422) return 'validation';
  return 'unknown';
}

const ISOLATED_EVAL_ROOM_RE = /^eval_(?:test|replay)_[a-zA-Z0-9_-]{1,64}$/;

function sanitizeClientProvenanceField(
  field: unknown,
): { value: unknown; provenance: 'user_input' | 'imported' | 'unknown' } {
  if (!field || typeof field !== 'object' || Array.isArray(field)) {
    return { value: 'unknown', provenance: 'unknown' };
  }
  const obj = field as { value?: unknown; provenance?: unknown };
  const val = obj.value;
  const isEmpty =
    val === undefined ||
    val === null ||
    (typeof val === 'string' && (!val.trim() || val.trim().toLowerCase() === 'unknown'));
  if (isEmpty) {
    return { value: typeof val === 'string' ? 'unknown' : null, provenance: 'unknown' };
  }
  return {
    value: typeof val === 'string' ? val.trim() : val,
    provenance: obj.provenance === 'imported' ? 'imported' : 'user_input',
  };
}

function normalizeRunForServer(run: Partial<EvaluationRun>): Record<string, unknown> {
  const meta = (run.metadata || {}) as Record<string, unknown>;
  const safeMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && 'provenance' in v) {
      safeMeta[k] = sanitizeClientProvenanceField(v);
    } else {
      safeMeta[k] = v;
    }
  }
  safeMeta.app_version = sanitizeClientProvenanceField(meta.app_version);
  safeMeta.build_id = sanitizeClientProvenanceField(meta.build_id);
  safeMeta.corpus_version = sanitizeClientProvenanceField(meta.corpus_version);

  const safeRoomId =
    typeof run.room_id === 'string' && ISOLATED_EVAL_ROOM_RE.test(run.room_id.trim())
      ? run.room_id.trim()
      : null;

  // Never send personal chat links (room_id non-isolated, request_id, turn_id, message_id)
  const rawQuestion = run.exact_question || '';
  if (rawQuestion.trim().length > MAX_CONTEXT_QUESTION_CHARS) {
    throw new QualityServerError(
      `Pertanyaan melebihi batas maksimal ${MAX_CONTEXT_QUESTION_CHARS} karakter (${rawQuestion.trim().length}).`,
      400,
      'validation',
    );
  }

  const safeContext: ContextMessageSnapshot[] = Array.isArray(run.selected_context)
    ? run.selected_context.map((m) => {
        const entry: ContextMessageSnapshot = {
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
          ...(m.timestamp ? { timestamp: m.timestamp } : {}),
          ...(m.references !== undefined ? { references: m.references } : {}),
          ...(m.reference_status !== undefined ? { reference_status: m.reference_status } : {}),
          ...(typeof m.had_effective_references === 'boolean'
            ? { had_effective_references: m.had_effective_references }
            : {}),
          ...(typeof m.evidence_altered === 'boolean'
            ? { evidence_altered: m.evidence_altered }
            : {}),
        };
        return entry;
      })
    : [];

  const ctxCheck = validateContextSnapshotForPersistence(
    safeContext,
    (meta.context_snapshot as ContextSnapshotMeta | null | undefined) ?? null,
    { forbidMessageId: true },
  );
  if (!ctxCheck.ok) {
    throw new QualityServerError(
      `Konteks percakapan tidak memenuhi validasi Tim Admin: ${ctxCheck.errors[0]}`,
      400,
      'validation',
    );
  }

  return {
    origin: run.origin || 'explicit_capture',
    request_id: null,
    turn_id: null,
    room_id: safeRoomId,
    terminal_status: run.terminal_status || 'done',
    terminal_error: run.terminal_error ?? null,
    exact_question: run.exact_question || '',
    selected_context: safeContext,
    final_answer: run.final_answer || '',
    sources: Array.isArray(run.sources) ? run.sources : [],
    evaluation_trace: run.evaluation_trace ?? null,
    evidence_completeness: run.evidence_completeness || 'missing_trace',
    metadata: safeMeta,
    automated_checks: run.automated_checks ?? null,
  };
}

function normalizeCaseForServer(caseItem: Partial<EvaluationCase>): Record<string, unknown> {
  return {
    title: caseItem.title || '',
    objective: caseItem.objective || '',
    question: caseItem.question || '',
    theme: caseItem.theme || 'PBB-P2',
    task_type: caseItem.task_type || 'factual_lookup',
    origin: caseItem.origin || 'planned_test',
    success_criteria: Array.isArray(caseItem.success_criteria) ? caseItem.success_criteria : [],
    expected_sources: Array.isArray(caseItem.expected_sources) ? caseItem.expected_sources : [],
    expected_calculator: caseItem.expected_calculator ?? null,
    requires_partial_disclosure: Boolean(caseItem.requires_partial_disclosure),
    tags: Array.isArray(caseItem.tags) ? caseItem.tags : [],
    curation: caseItem.curation,
  };
}

function normalizeFeedbackForServer(fb: Partial<HumanFeedback>): Record<string, unknown> {
  return {
    author_role: fb.author_role || 'developer',
    author_label: fb.author_label || 'Pengembang',
    original_narrative: fb.original_narrative || '',
    optional_score: fb.optional_score ?? null,
    ai_interpreted_categories: Array.isArray(fb.ai_interpreted_categories)
      ? fb.ai_interpreted_categories
      : [],
  };
}

function normalizeAssessmentForServer(asmt: Partial<EvaluatorAssessment>): Record<string, unknown> {
  return {
    evaluator_id: asmt.evaluator_id,
    evaluator_role: asmt.evaluator_role || 'independent_evaluator',
    evaluator_label: asmt.evaluator_label || asmt.evaluator_id || 'Evaluator',
    dimension_scores: asmt.dimension_scores || {},
    claim_findings: Array.isArray(asmt.claim_findings) ? asmt.claim_findings : [],
    measurable_metrics: asmt.measurable_metrics,
    verdict: asmt.verdict || 'UNVERIFIED',
    pipeline_status: asmt.pipeline_status || asmt.verdict || 'UNVERIFIED',
    end_to_end_quality_status: asmt.end_to_end_quality_status || asmt.verdict || 'UNVERIFIED',
    blocked_by_incomplete_corpus: Boolean(asmt.blocked_by_incomplete_corpus),
    severity: asmt.severity || 'NONE',
    root_cause_hypotheses: Array.isArray(asmt.root_cause_hypotheses)
      ? asmt.root_cause_hypotheses
      : [],
    verified_diagnoses: Array.isArray(asmt.verified_diagnoses) ? asmt.verified_diagnoses : [],
    summary: asmt.summary || '',
    unmapped_notes: asmt.unmapped_notes,
    import_source: asmt.import_source || 'manual_form',
  };
}

/**
 * Typed HTTP client for `/api/admin/quality/*` (Batch 13E Team Admin mode).
 * Never silently falls back to local IndexedDB on error.
 */
export class QualityServerClient {
  private readonly fetchImpl: QualityFetchImpl;

  constructor(fetchImpl: QualityFetchImpl = apiFetch) {
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts?: QualityRequestOptions,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (opts?.idempotencyKey) {
      headers.set('Idempotency-Key', opts.idempotencyKey);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(path, {
        ...init,
        headers,
        signal: opts?.signal ?? init.signal,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new QualityServerError(
        err instanceof Error
          ? `Gagal menghubungi server Quality Lab Tim Admin: ${err.message}`
          : 'Gagal menghubungi server Quality Lab Tim Admin.',
        0,
        'network',
      );
    }

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const msgObj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const rawMsg = Array.isArray(msgObj.message)
        ? msgObj.message.join(' ')
        : typeof msgObj.message === 'string'
          ? msgObj.message
          : `Permintaan Quality Lab Tim Admin gagal (HTTP ${response.status}).`;
      throw new QualityServerError(rawMsg, response.status, classifyHttpError(response.status));
    }

    return body as T;
  }

  getStatus(signal?: AbortSignal): Promise<QualityTeamStatus> {
    return this.request<QualityTeamStatus>('/api/admin/quality/status', { method: 'GET' }, { signal });
  }

  listCases(
    query: QualityCaseListQuery = {},
    signal?: AbortSignal,
  ): Promise<QualityCaseListResponse> {
    const params = new URLSearchParams();
    if (query.page) params.set('page', String(query.page));
    if (query.pageSize) params.set('page_size', String(query.pageSize));
    if (query.includeArchived) params.set('include_archived', 'true');
    if (query.search?.trim()) params.set('search', query.search.trim());
    if (query.theme && query.theme !== 'ALL') params.set('theme', query.theme);
    if (query.origin && query.origin !== 'ALL') params.set('origin', query.origin);
    if (query.profile && query.profile !== 'ALL') params.set('profile', query.profile);
    if (query.model && query.model !== 'ALL') params.set('model', query.model);
    if (query.buildId && query.buildId !== 'ALL') params.set('build_id', query.buildId);
    if (query.verdict && query.verdict !== 'ALL') params.set('verdict', query.verdict);
    if (query.fromDate) params.set('from_date', query.fromDate);
    if (query.toDate) params.set('to_date', query.toDate);
    const qs = params.toString();
    return this.request<QualityCaseListResponse>(
      `/api/admin/quality/cases${qs ? `?${qs}` : ''}`,
      { method: 'GET' },
      { signal },
    );
  }

  getCaseDetail(caseId: string, signal?: AbortSignal): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}`,
      { method: 'GET' },
      { signal },
    );
  }

  createCase(
    payload: {
      caseItem: Partial<EvaluationCase>;
      initialRun?: Partial<EvaluationRun> | null;
      initialFeedback?: Partial<HumanFeedback> | null;
    },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      '/api/admin/quality/cases',
      {
        method: 'POST',
        body: JSON.stringify({
          case_item: normalizeCaseForServer(payload.caseItem),
          initial_run: payload.initialRun ? normalizeRunForServer(payload.initialRun) : undefined,
          initial_feedback: payload.initialFeedback
            ? normalizeFeedbackForServer(payload.initialFeedback)
            : undefined,
        }),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('create-case'),
        signal: opts?.signal,
      },
    );
  }

  updateCase(
    caseId: string,
    patch: {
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
      curation?: EvaluationCase['curation'];
    },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('update-case'),
        signal: opts?.signal,
      },
    );
  }

  archiveCase(
    caseId: string,
    payload: { expected_revision: number; confirmed: boolean; reason?: string },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/archive`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('archive-case'),
        signal: opts?.signal,
      },
    );
  }

  restoreCase(
    caseId: string,
    payload: { expected_revision: number; confirmed: boolean; reason?: string },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('restore-case'),
        signal: opts?.signal,
      },
    );
  }

  addRun(
    caseId: string,
    payload: {
      run: Partial<EvaluationRun>;
      initialFeedback?: Partial<HumanFeedback> | null;
    },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          run: normalizeRunForServer(payload.run),
          initial_feedback: payload.initialFeedback
            ? normalizeFeedbackForServer(payload.initialFeedback)
            : undefined,
        }),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('add-run'),
        signal: opts?.signal,
      },
    );
  }

  addAssessment(
    caseId: string,
    runId: string,
    assessment: Partial<EvaluatorAssessment>,
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/runs/${encodeURIComponent(runId)}/assessments`,
      {
        method: 'POST',
        body: JSON.stringify(normalizeAssessmentForServer(assessment)),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('add-asmt'),
        signal: opts?.signal,
      },
    );
  }

  addFeedback(
    caseId: string,
    runId: string,
    feedback: Partial<HumanFeedback>,
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/runs/${encodeURIComponent(runId)}/feedbacks`,
      {
        method: 'POST',
        body: JSON.stringify(normalizeFeedbackForServer(feedback)),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('add-fb'),
        signal: opts?.signal,
      },
    );
  }

  updateFeedbackCategories(
    caseId: string,
    feedbackId: string,
    payload: { expected_revision: number; ai_interpreted_categories: AiCategoryProposal[] },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/feedbacks/${encodeURIComponent(feedbackId)}/categories`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('upd-fb-cat'),
        signal: opts?.signal,
      },
    );
  }

  addCorrection(
    caseId: string,
    runId: string,
    correction: Pick<VerifiedCorrection, 'title' | 'description' | 'source_evidence_checked'> & {
      assessment_id?: string | null;
      feedback_id?: string | null;
    },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/runs/${encodeURIComponent(runId)}/corrections`,
      {
        method: 'POST',
        body: JSON.stringify(correction),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('add-corr'),
        signal: opts?.signal,
      },
    );
  }

  revokeCorrection(
    caseId: string,
    correctionId: string,
    payload: { expected_revision: number; reason: string },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/corrections/${encodeURIComponent(correctionId)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('rev-corr'),
        signal: opts?.signal,
      },
    );
  }

  addComparison(
    caseId: string,
    payload: { baseline_run_id: string; candidate_run_id: string; notes?: string },
    opts?: QualityRequestOptions,
  ): Promise<QualityCaseDetail> {
    return this.request<QualityCaseDetail>(
      `/api/admin/quality/cases/${encodeURIComponent(caseId)}/comparisons`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      {
        idempotencyKey: opts?.idempotencyKey ?? createIdempotencyKey('add-cmp'),
        signal: opts?.signal,
      },
    );
  }
}
