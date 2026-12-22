import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../db/database.module';
import {
  MAX_QUALITY_PAGE_SIZE,
  QUALITY_DELETED_ADMIN_LABEL,
  QUALITY_INTERNAL_ENTRY_SOURCE,
  QUALITY_SCHEMA_VERSION,
  type ValidatedAssessmentCreate,
  type ValidatedCaseCreate,
  type ValidatedCasePatch,
  type ValidatedCorrectionCreate,
  type ValidatedFeedbackCreate,
  type ValidatedRunCreate,
  sanitizeAuditMetadata,
} from './quality-validation';

export const REQUIRED_QUALITY_TABLES = [
  'quality_cases',
  'quality_runs',
  'quality_assessments',
  'quality_feedbacks',
  'quality_corrections',
  'quality_comparisons',
  'quality_audit_events',
  'quality_idempotency_keys',
] as const;

export interface QualityCaseSummaryDto {
  id: string;
  title: string;
  objective: string;
  question: string;
  theme: string;
  task_type: string;
  origin: string;
  entry_source: string;
  tags: string[];
  curation: Record<string, unknown>;
  revision: number;
  schema_version: string;
  rubric_version: string;
  archived_at: string | null;
  archive_reason: string | null;
  created_by_label: string;
  updated_by_label: string;
  archived_by_label: string | null;
  created_at: string;
  updated_at: string;
  run_count: number;
  assessment_count: number;
  feedback_count: number;
  correction_count: number;
  latest_profile: string;
  latest_model: string;
  latest_build_id: string;
  latest_app_version: string;
  latest_verdict: string | null;
  latest_run_at: string | null;
}

export interface QualityAuditEventDto {
  id: string;
  case_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  actor_label: string;
  case_revision: number;
  entry_source: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface QualityCaseDetailDto {
  case_item: Record<string, unknown>;
  runs: Array<Record<string, unknown>>;
  assessments: Array<Record<string, unknown>>;
  feedbacks: Array<Record<string, unknown>>;
  corrections: Array<Record<string, unknown>>;
  comparisons: Array<Record<string, unknown>>;
  audit_events: QualityAuditEventDto[];
}

export interface ListCasesFilter {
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

export interface ListCasesResult {
  items: QualityCaseSummaryDto[];
  page: number;
  page_size: number;
  total: number;
  has_more: boolean;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  return toIso(value);
}

function resolveActorLabel(
  name: unknown,
  _userId: unknown,
  requireNonNull = true,
): string | null {
  if (typeof name === 'string' && name.trim()) return name.trim();
  return requireNonNull ? QUALITY_DELETED_ADMIN_LABEL : null;
}

@Injectable()
export class QualityRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async isSchemaReady(): Promise<boolean> {
    try {
      const res = await this.pool.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])`,
        [Array.from(REQUIRED_QUALITY_TABLES)],
      );
      const present = new Set(res.rows.map((r) => String(r.table_name)));
      return REQUIRED_QUALITY_TABLES.every((t) => present.has(t));
    } catch {
      return false;
    }
  }

  async assertSchemaReady(): Promise<void> {
    const ready = await this.isSchemaReady();
    if (!ready) {
      throw new ServiceUnavailableException(
        'Quality Lab Tim Admin belum tersedia karena migrasi basis data 0015_quality_lab.sql belum diterapkan. Gunakan mode Perangkat ini atau jalankan migrasi secara manual terlebih dahulu.',
      );
    }
  }

  async verifyActiveAdmin(actorUserId: string): Promise<{ id: string; name: string }> {
    return this.assertActiveAdmin(this.pool, actorUserId, false);
  }

  async assertActiveAdmin(
    queryable: Pick<PoolClient, 'query'>,
    actorUserId: string,
    lockForMutation = false,
  ): Promise<{ id: string; name: string }> {
    const res = await queryable.query<{
      id: string;
      name: string;
      role: string;
      status: string;
      disabled_at: unknown;
      trashed_at: unknown;
    }>(
      `SELECT id, name, role, status, disabled_at, trashed_at
       FROM users
       WHERE id = $1${lockForMutation ? ' FOR SHARE' : ''}`,
      [actorUserId],
    );
    const row = res.rows[0];
    if (
      !row ||
      String(row.role || '').toLowerCase() !== 'admin' ||
      String(row.status || '').toLowerCase() !== 'active' ||
      row.disabled_at != null ||
      row.trashed_at != null
    ) {
      throw new ForbiddenException(
        'Akses Quality Lab Tim Admin ditolak: akun bukan Administrator aktif.',
      );
    }
    return { id: String(row.id), name: String(row.name || 'Admin') };
  }

  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Concurrency-safe idempotency claim inside an active transaction.
   * Inserts a placeholder row under the primary key lock so parallel retries with the
   * same key serialize on the PK index instead of racing past a missing-row SELECT.
   */
  private async claimIdempotency(
    client: PoolClient,
    idempotencyKey: string | null,
    action: string,
    requestHash: string,
    actorUserId: string,
  ): Promise<Record<string, unknown> | null> {
    if (!idempotencyKey) return null;
    const ins = await client.query<{ key: string }>(
      `INSERT INTO quality_idempotency_keys (key, action, request_hash, response_status, response_json, actor_user_id)
       VALUES ($1, $2, $3, 0, '{}'::jsonb, $4)
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [idempotencyKey, action, requestHash, actorUserId],
    );
    if (ins.rows.length === 1) {
      // This transaction exclusively owns the idempotency key until COMMIT/ROLLBACK
      return null;
    }
    const res = await client.query<{
      action: string;
      request_hash: string;
      response_json: Record<string, unknown>;
    }>(
      `SELECT action, request_hash, response_json
       FROM quality_idempotency_keys
       WHERE key = $1
       FOR UPDATE`,
      [idempotencyKey],
    );
    const existing = res.rows[0];
    if (!existing) {
      throw new ConflictException('Konflik kunci idempoten bersamaan. Coba ulangi permintaan.');
    }
    if (existing.action !== action || existing.request_hash !== requestHash) {
      throw new ConflictException(
        'Idempotency-Key sudah pernah digunakan untuk operasi atau payload yang berbeda.',
      );
    }
    return existing.response_json || {};
  }

  private async finalizeIdempotency(
    client: PoolClient,
    idempotencyKey: string | null,
    status: number,
    pointerJson: Record<string, unknown>,
  ): Promise<void> {
    if (!idempotencyKey) return;
    await client.query(
      `UPDATE quality_idempotency_keys
       SET response_status = $2, response_json = $3::jsonb
       WHERE key = $1`,
      [idempotencyKey, status, JSON.stringify(pointerJson)],
    );
  }

  private async recordAuditEvent(
    client: PoolClient,
    params: {
      caseId: string;
      entityType: string;
      entityId: string;
      action: string;
      actorUserId: string;
      caseRevision: number;
      metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const safeMeta = sanitizeAuditMetadata(params.metadata || {});
    await client.query(
      `INSERT INTO quality_audit_events (case_id, entity_type, entity_id, action, actor_user_id, case_revision, entry_source, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        params.caseId,
        params.entityType,
        params.entityId,
        params.action,
        params.actorUserId,
        params.caseRevision,
        QUALITY_INTERNAL_ENTRY_SOURCE,
        JSON.stringify(safeMeta),
      ],
    );
  }

  async listCases(actorUserId: string, filter: ListCasesFilter): Promise<ListCasesResult> {
    await this.assertSchemaReady();
    await this.assertActiveAdmin(this.pool, actorUserId);

    const page = Math.max(1, Math.floor(filter.page || 1));
    const pageSize = Math.max(1, Math.min(MAX_QUALITY_PAGE_SIZE, Math.floor(filter.pageSize || 20)));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = [];
    const params: unknown[] = [];
    const pushParam = (val: unknown) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (!filter.includeArchived) {
      conditions.push('c.archived_at IS NULL');
    }
    if (filter.theme && filter.theme !== 'ALL') {
      conditions.push(`c.theme = ${pushParam(filter.theme)}`);
    }
    if (filter.origin && filter.origin !== 'ALL') {
      conditions.push(`c.origin = ${pushParam(filter.origin)}`);
    }
    if (filter.search && filter.search.trim()) {
      const p = pushParam(`%${filter.search.trim().toLowerCase()}%`);
      conditions.push(
        `(LOWER(c.title) LIKE ${p} OR LOWER(c.question) LIKE ${p} OR LOWER(c.objective) LIKE ${p})`,
      );
    }
    if (filter.profile && filter.profile !== 'ALL') {
      conditions.push(
        `EXISTS (SELECT 1 FROM quality_runs r WHERE r.case_id = c.id AND r.profile = ${pushParam(filter.profile)})`,
      );
    }
    if (filter.model && filter.model !== 'ALL') {
      conditions.push(
        `EXISTS (SELECT 1 FROM quality_runs r WHERE r.case_id = c.id AND r.model = ${pushParam(filter.model)})`,
      );
    }
    if (filter.buildId && filter.buildId !== 'ALL') {
      conditions.push(
        `EXISTS (SELECT 1 FROM quality_runs r WHERE r.case_id = c.id AND r.build_id = ${pushParam(filter.buildId)})`,
      );
    }
    if (filter.verdict && filter.verdict !== 'ALL') {
      if (filter.verdict === 'AWAITING') {
        conditions.push(
          `NOT EXISTS (SELECT 1 FROM quality_assessments a WHERE a.case_id = c.id)`,
        );
      } else {
        conditions.push(
          `EXISTS (SELECT 1 FROM quality_assessments a WHERE a.case_id = c.id AND a.verdict = ${pushParam(filter.verdict)})`,
        );
      }
    }
    if (filter.fromDate) {
      conditions.push(`c.created_at >= ${pushParam(filter.fromDate)}::timestamptz`);
    }
    if (filter.toDate) {
      conditions.push(`c.created_at <= (${pushParam(filter.toDate)}::date + INTERVAL '1 day')`);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.pool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM quality_cases c ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const limitPlaceholder = pushParam(pageSize);
    const offsetPlaceholder = pushParam(offset);

    // Compact summary query: NEVER fetches evaluation_trace_json, final_answer, or selected_context_json
    const listRes = await this.pool.query<Record<string, unknown>>(
      `SELECT
         c.id, c.title, c.objective, c.question, c.theme, c.task_type, c.origin, c.entry_source,
         c.tags_json, c.curation_json, c.revision, c.schema_version, c.rubric_version,
         c.archived_at, c.archive_reason, c.created_at, c.updated_at,
         c.created_by_user_id, c.updated_by_user_id, c.archived_by_user_id,
         uc.name AS created_by_name,
         uu.name AS updated_by_name,
         ua.name AS archived_by_name,
         (SELECT COUNT(*)::int FROM quality_runs r WHERE r.case_id = c.id) AS run_count,
         (SELECT COUNT(*)::int FROM quality_assessments a WHERE a.case_id = c.id) AS assessment_count,
         (SELECT COUNT(*)::int FROM quality_feedbacks f WHERE f.case_id = c.id) AS feedback_count,
         (SELECT COUNT(*)::int FROM quality_corrections k WHERE k.case_id = c.id) AS correction_count,
         lr.profile AS latest_profile,
         lr.model AS latest_model,
         lr.build_id AS latest_build_id,
         lr.app_version AS latest_app_version,
         lr.created_at AS latest_run_at,
         la.verdict AS latest_verdict
       FROM quality_cases c
       LEFT JOIN users uc ON uc.id = c.created_by_user_id
       LEFT JOIN users uu ON uu.id = c.updated_by_user_id
       LEFT JOIN users ua ON ua.id = c.archived_by_user_id
       LEFT JOIN LATERAL (
         SELECT profile, model, build_id, app_version, created_at
         FROM quality_runs
         WHERE case_id = c.id
         ORDER BY run_number DESC
         LIMIT 1
       ) lr ON TRUE
       LEFT JOIN LATERAL (
         SELECT verdict
         FROM quality_assessments
         WHERE case_id = c.id
         ORDER BY created_at DESC
         LIMIT 1
       ) la ON TRUE
       ${whereSql}
       ORDER BY c.updated_at DESC, c.created_at DESC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      params,
    );

    const items: QualityCaseSummaryDto[] = listRes.rows.map((r) => ({
      id: String(r.id),
      title: String(r.title || ''),
      objective: String(r.objective || ''),
      question: String(r.question || ''),
      theme: String(r.theme || 'PBB-P2'),
      task_type: String(r.task_type || 'factual_lookup'),
      origin: String(r.origin || 'planned_test'),
      entry_source: String(r.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
      tags: Array.isArray(r.tags_json) ? (r.tags_json as string[]) : [],
      curation: (r.curation_json && typeof r.curation_json === 'object'
        ? r.curation_json
        : { collections: [], reference_run_id: null, preference_pair: null, approval_history: [] }) as Record<string, unknown>,
      revision: Number(r.revision || 1),
      schema_version: String(r.schema_version || QUALITY_SCHEMA_VERSION),
      rubric_version: String(r.rubric_version || QUALITY_SCHEMA_VERSION),
      archived_at: toIsoOrNull(r.archived_at),
      archive_reason: r.archive_reason ? String(r.archive_reason) : null,
      created_by_label: resolveActorLabel(r.created_by_name, r.created_by_user_id, true)!,
      updated_by_label: resolveActorLabel(r.updated_by_name, r.updated_by_user_id, true)!,
      archived_by_label: r.archived_at
        ? resolveActorLabel(r.archived_by_name, r.archived_by_user_id, true)
        : null,
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
      run_count: Number(r.run_count || 0),
      assessment_count: Number(r.assessment_count || 0),
      feedback_count: Number(r.feedback_count || 0),
      correction_count: Number(r.correction_count || 0),
      latest_profile: String(r.latest_profile || 'unknown'),
      latest_model: String(r.latest_model || 'unknown'),
      latest_build_id: String(r.latest_build_id || 'unknown'),
      latest_app_version: String(r.latest_app_version || 'unknown'),
      latest_verdict: r.latest_verdict ? String(r.latest_verdict) : null,
      latest_run_at: toIsoOrNull(r.latest_run_at),
    }));

    return {
      items,
      page,
      page_size: pageSize,
      total,
      has_more: offset + items.length < total,
    };
  }

  async getCaseDetail(actorUserId: string, caseId: string): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    await this.assertActiveAdmin(this.pool, actorUserId);
    return this.loadCaseDetailWithQueryable(this.pool, caseId);
  }

  private async loadCaseDetailWithQueryable(
    db: Pick<PoolClient, 'query'>,
    caseId: string,
  ): Promise<QualityCaseDetailDto> {
    const caseRes = await db.query<Record<string, unknown>>(
      `SELECT c.*,
              uc.name AS created_by_name,
              uu.name AS updated_by_name,
              ua.name AS archived_by_name
       FROM quality_cases c
       LEFT JOIN users uc ON uc.id = c.created_by_user_id
       LEFT JOIN users uu ON uu.id = c.updated_by_user_id
       LEFT JOIN users ua ON ua.id = c.archived_by_user_id
       WHERE c.id = $1`,
      [caseId],
    );
    const c = caseRes.rows[0];
    if (!c) {
      throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
    }

    const runsRes = await db.query<Record<string, unknown>>(
      `SELECT r.*, u.name AS created_by_name
       FROM quality_runs r
       LEFT JOIN users u ON u.id = r.created_by_user_id
       WHERE r.case_id = $1
       ORDER BY r.run_number ASC`,
      [caseId],
    );

    const assessmentsRes = await db.query<Record<string, unknown>>(
      `SELECT a.*, u.name AS actor_name
       FROM quality_assessments a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.case_id = $1
       ORDER BY a.created_at ASC, a.version ASC`,
      [caseId],
    );

    const feedbacksRes = await db.query<Record<string, unknown>>(
      `SELECT f.*, u.name AS actor_name
       FROM quality_feedbacks f
       LEFT JOIN users u ON u.id = f.actor_user_id
       WHERE f.case_id = $1
       ORDER BY f.created_at ASC`,
      [caseId],
    );

    const correctionsRes = await db.query<Record<string, unknown>>(
      `SELECT k.*,
              ua.name AS approved_by_name,
              ur.name AS revoked_by_name
       FROM quality_corrections k
       LEFT JOIN users ua ON ua.id = k.approved_by_user_id
       LEFT JOIN users ur ON ur.id = k.revoked_by_user_id
       WHERE k.case_id = $1
       ORDER BY k.created_at ASC`,
      [caseId],
    );

    const comparisonsRes = await db.query<Record<string, unknown>>(
      `SELECT cmp.*, u.name AS actor_name
       FROM quality_comparisons cmp
       LEFT JOIN users u ON u.id = cmp.actor_user_id
       WHERE cmp.case_id = $1
       ORDER BY cmp.created_at DESC`,
      [caseId],
    );

    const auditRes = await db.query<Record<string, unknown>>(
      `SELECT e.*, u.name AS actor_name
       FROM quality_audit_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.case_id = $1
       ORDER BY e.created_at DESC
       LIMIT 100`,
      [caseId],
    );

    const caseItem = {
      id: String(c.id),
      title: String(c.title || ''),
      objective: String(c.objective || ''),
      question: String(c.question || ''),
      theme: String(c.theme || 'PBB-P2'),
      task_type: String(c.task_type || 'factual_lookup'),
      origin: String(c.origin || 'planned_test'),
      entry_source: String(c.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
      success_criteria: Array.isArray(c.success_criteria_json) ? c.success_criteria_json : [],
      expected_sources: Array.isArray(c.expected_sources_json) ? c.expected_sources_json : [],
      expected_calculator: c.expected_calculator_json ?? null,
      requires_partial_disclosure: Boolean(c.requires_partial_disclosure),
      tags: Array.isArray(c.tags_json) ? c.tags_json : [],
      curation: c.curation_json || {
        collections: [],
        reference_run_id: null,
        preference_pair: null,
        approval_history: [],
      },
      revision: Number(c.revision || 1),
      archived_at: toIsoOrNull(c.archived_at),
      archive_reason: c.archive_reason ? String(c.archive_reason) : null,
      created_by_label: resolveActorLabel(c.created_by_name, c.created_by_user_id, true)!,
      updated_by_label: resolveActorLabel(c.updated_by_name, c.updated_by_user_id, true)!,
      archived_by_label: c.archived_at
        ? resolveActorLabel(c.archived_by_name, c.archived_by_user_id, true)
        : null,
      created_at: toIso(c.created_at),
      updated_at: toIso(c.updated_at),
      schema_version: String(c.schema_version || QUALITY_SCHEMA_VERSION),
      rubric_version: String(c.rubric_version || QUALITY_SCHEMA_VERSION),
    };

    const runs = runsRes.rows.map((r) => {
      const baseMeta = (r.metadata_json && typeof r.metadata_json === 'object'
        ? r.metadata_json
        : {}) as Record<string, unknown>;
      return {
        id: String(r.id),
        case_id: String(r.case_id),
        run_number: Number(r.run_number || 1),
        origin: String(r.origin || 'explicit_capture'),
        entry_source: String(r.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
        request_id: r.request_id ? String(r.request_id) : null,
        turn_id: r.turn_id ? String(r.turn_id) : null,
        room_id: r.room_id ? String(r.room_id) : null,
        terminal_status: String(r.terminal_status || 'done'),
        terminal_error: r.terminal_error ? String(r.terminal_error) : null,
        exact_question: String(r.exact_question || ''),
        selected_context: Array.isArray(r.selected_context_json) ? r.selected_context_json : [],
        final_answer: String(r.final_answer || ''),
        sources: Array.isArray(r.sources_json) ? r.sources_json : [],
        evaluation_trace: r.evaluation_trace_json ?? null,
        evidence_completeness: String(r.evidence_completeness || 'missing_trace'),
        metadata: {
          ...baseMeta,
          profile: baseMeta.profile || { value: String(r.profile || 'unknown'), provenance: 'unknown' },
          model: baseMeta.model || { value: String(r.model || 'unknown'), provenance: 'unknown' },
          app_version: {
            value: String(r.app_version || 'unknown'),
            provenance: String(r.app_version_provenance || 'unknown'),
          },
          build_id: {
            value: String(r.build_id || 'unknown'),
            provenance: String(r.build_id_provenance || 'unknown'),
          },
          corpus_version: {
            value: String(r.corpus_version || 'unknown'),
            provenance: String(r.corpus_version_provenance || 'unknown'),
          },
        },
        automated_checks: r.automated_checks_json ?? null,
        created_by_label: resolveActorLabel(r.created_by_name, r.created_by_user_id, true)!,
        created_at: toIso(r.created_at),
        schema_version: String(r.schema_version || QUALITY_SCHEMA_VERSION),
        rubric_version: String(r.rubric_version || QUALITY_SCHEMA_VERSION),
      };
    });

    const assessments = assessmentsRes.rows.map((a) => {
      const p = (a.payload_json && typeof a.payload_json === 'object'
        ? a.payload_json
        : {}) as Record<string, unknown>;
      return {
        id: String(a.id),
        case_id: String(a.case_id),
        run_id: String(a.run_id),
        evaluator_id: String(a.evaluator_id),
        evaluator_role: String(a.evaluator_role || 'independent_evaluator'),
        evaluator_label: String(a.evaluator_label || a.evaluator_id),
        entry_source: String(a.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
        actor_label: resolveActorLabel(a.actor_name, a.actor_user_id, true)!,
        version: Number(a.version || 1),
        supersedes_assessment_id: a.supersedes_assessment_id ? String(a.supersedes_assessment_id) : null,
        rubric_version: String(a.rubric_version || QUALITY_SCHEMA_VERSION),
        schema_version: String(a.schema_version || QUALITY_SCHEMA_VERSION),
        dimension_scores: p.dimension_scores || {},
        claim_findings: Array.isArray(p.claim_findings) ? p.claim_findings : [],
        measurable_metrics: p.measurable_metrics,
        verdict: String(a.verdict || 'UNVERIFIED'),
        pipeline_status: String(a.pipeline_status || 'UNVERIFIED'),
        end_to_end_quality_status: String(a.end_to_end_quality_status || 'UNVERIFIED'),
        blocked_by_incomplete_corpus: Boolean(a.blocked_by_incomplete_corpus),
        severity: String(a.severity || 'NONE'),
        root_cause_hypotheses: Array.isArray(p.root_cause_hypotheses) ? p.root_cause_hypotheses : [],
        verified_diagnoses: Array.isArray(p.verified_diagnoses) ? p.verified_diagnoses : [],
        summary: String(a.summary || ''),
        unmapped_notes: a.unmapped_notes ? String(a.unmapped_notes) : undefined,
        import_source: String(a.import_source || 'manual_form'),
        created_at: toIso(a.created_at),
      };
    });

    const feedbacks = feedbacksRes.rows.map((f) => ({
      id: String(f.id),
      case_id: String(f.case_id),
      run_id: String(f.run_id),
      entry_source: String(f.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
      author_role: String(f.author_role || 'developer'),
      author_label: String(f.author_label || 'Pengembang'),
      actor_label: resolveActorLabel(f.actor_name, f.actor_user_id, true)!,
      original_narrative: String(f.original_narrative || ''),
      optional_score: f.optional_score != null ? Number(f.optional_score) : null,
      ai_interpreted_categories: Array.isArray(f.ai_interpreted_categories_json)
        ? f.ai_interpreted_categories_json
        : [],
      version: Number(f.version || 1),
      supersedes_feedback_id: f.supersedes_feedback_id ? String(f.supersedes_feedback_id) : null,
      created_at: toIso(f.created_at),
      schema_version: String(f.schema_version || QUALITY_SCHEMA_VERSION),
    }));

    const corrections = correctionsRes.rows.map((k) => ({
      id: String(k.id),
      case_id: String(k.case_id),
      run_id: String(k.run_id),
      assessment_id: k.assessment_id ? String(k.assessment_id) : null,
      feedback_id: k.feedback_id ? String(k.feedback_id) : null,
      entry_source: String(k.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
      title: String(k.title || ''),
      description: String(k.description || ''),
      approved_by: resolveActorLabel(k.approved_by_name, k.approved_by_user_id, true)!,
      approved_at: toIso(k.approved_at),
      revoked_by_label: k.revoked_at
        ? resolveActorLabel(k.revoked_by_name, k.revoked_by_user_id, true)
        : null,
      revoked_at: toIsoOrNull(k.revoked_at),
      revoked_reason: k.revoked_reason ? String(k.revoked_reason) : null,
      source_evidence_checked: Boolean(k.source_evidence_checked),
      status: String(k.status || 'approved'),
      version: Number(k.version || 1),
      supersedes_correction_id: k.supersedes_correction_id ? String(k.supersedes_correction_id) : null,
      created_at: toIso(k.created_at),
      schema_version: String(k.schema_version || QUALITY_SCHEMA_VERSION),
    }));

    const comparisons = comparisonsRes.rows.map((cmp) => ({
      id: String(cmp.id),
      case_id: String(cmp.case_id),
      baseline_run_id: String(cmp.baseline_run_id),
      candidate_run_id: String(cmp.candidate_run_id),
      notes: cmp.notes ? String(cmp.notes) : undefined,
      actor_label: resolveActorLabel(cmp.actor_name, cmp.actor_user_id, true)!,
      created_at: toIso(cmp.created_at),
      schema_version: String(cmp.schema_version || QUALITY_SCHEMA_VERSION),
    }));

    const audit_events: QualityAuditEventDto[] = auditRes.rows.map((e) => ({
      id: String(e.id),
      case_id: String(e.case_id),
      entity_type: String(e.entity_type || 'case'),
      entity_id: String(e.entity_id || ''),
      action: String(e.action || ''),
      actor_label: resolveActorLabel(e.actor_name, e.actor_user_id, true)!,
      case_revision: Number(e.case_revision || 1),
      entry_source: String(e.entry_source || QUALITY_INTERNAL_ENTRY_SOURCE),
      metadata: (e.metadata_json && typeof e.metadata_json === 'object'
        ? e.metadata_json
        : {}) as Record<string, unknown>,
      created_at: toIso(e.created_at),
    }));

    return {
      case_item: caseItem,
      runs,
      assessments,
      feedbacks,
      corrections,
      comparisons,
      audit_events,
    };
  }

  async createCaseAtomic(params: {
    actorUserId: string;
    caseData: ValidatedCaseCreate;
    initialRun?: ValidatedRunCreate | null;
    initialFeedback?: ValidatedFeedbackCreate | null;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        'create_case',
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const c = params.caseData;
      const caseRes = await client.query<{ id: string; revision: number }>(
        `INSERT INTO quality_cases (
           title, objective, question, theme, task_type, origin, entry_source,
           success_criteria_json, expected_sources_json, expected_calculator_json,
           requires_partial_disclosure, tags_json, curation_json, revision,
           schema_version, rubric_version, created_by_user_id, updated_by_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12::jsonb, $13::jsonb, 1, $14, $15, $16, $16)
         RETURNING id, revision`,
        [
          c.title,
          c.objective,
          c.question,
          c.theme,
          c.task_type,
          c.origin,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          JSON.stringify(c.success_criteria),
          JSON.stringify(c.expected_sources),
          c.expected_calculator ? JSON.stringify(c.expected_calculator) : null,
          c.requires_partial_disclosure,
          JSON.stringify(c.tags),
          JSON.stringify(c.curation),
          c.schema_version,
          c.rubric_version,
          params.actorUserId,
        ],
      );
      const caseId = String(caseRes.rows[0].id);

      await this.recordAuditEvent(client, {
        caseId,
        entityType: 'case',
        entityId: caseId,
        action: 'case_created',
        actorUserId: params.actorUserId,
        caseRevision: 1,
        metadata: { theme: c.theme, origin: c.origin },
      });

      let createdRunId: string | null = null;
      if (params.initialRun) {
        const r = params.initialRun;
        const runRes = await client.query<{ id: string }>(
          `INSERT INTO quality_runs (
             case_id, run_number, origin, entry_source, request_id, turn_id, room_id,
             terminal_status, terminal_error, exact_question, selected_context_json,
             final_answer, sources_json, evaluation_trace_json, evidence_completeness,
             profile, model, app_version, app_version_provenance,
             build_id, build_id_provenance, corpus_version, corpus_version_provenance,
             metadata_json, automated_checks_json, schema_version, rubric_version, created_by_user_id
           )
           VALUES (
             $1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
             $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23::jsonb, $24::jsonb, $25, $26, $27
           )
           RETURNING id`,
          [
            caseId,
            r.origin,
            QUALITY_INTERNAL_ENTRY_SOURCE,
            r.request_id,
            r.turn_id,
            r.room_id,
            r.terminal_status,
            r.terminal_error,
            r.exact_question,
            JSON.stringify(r.selected_context),
            r.final_answer,
            JSON.stringify(r.sources),
            r.evaluation_trace ? JSON.stringify(r.evaluation_trace) : null,
            r.evidence_completeness,
            r.profile,
            r.model,
            r.app_version.value,
            r.app_version.provenance,
            r.build_id.value,
            r.build_id.provenance,
            r.corpus_version.value,
            r.corpus_version.provenance,
            JSON.stringify(r.metadata),
            r.automated_checks ? JSON.stringify(r.automated_checks) : null,
            r.schema_version,
            r.rubric_version,
            params.actorUserId,
          ],
        );
        createdRunId = String(runRes.rows[0].id);

        await this.recordAuditEvent(client, {
          caseId,
          entityType: 'run',
          entityId: createdRunId,
          action: 'run_added',
          actorUserId: params.actorUserId,
          caseRevision: 1,
          metadata: { run_number: 1, profile: r.profile, origin: r.origin },
        });
      }

      if (params.initialFeedback) {
        if (!createdRunId) {
          throw new BadRequestException('initial_feedback memerlukan initial_run.');
        }
        const fb = params.initialFeedback;
        const fbRes = await client.query<{ id: string }>(
          `INSERT INTO quality_feedbacks (
             case_id, run_id, entry_source, author_role, author_label,
             original_narrative, optional_score, ai_interpreted_categories_json,
             version, schema_version, actor_user_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 1, $9, $10)
           RETURNING id`,
          [
            caseId,
            createdRunId,
            QUALITY_INTERNAL_ENTRY_SOURCE,
            fb.author_role,
            fb.author_label,
            fb.original_narrative,
            fb.optional_score,
            JSON.stringify(fb.ai_interpreted_categories),
            fb.schema_version,
            params.actorUserId,
          ],
        );
        await this.recordAuditEvent(client, {
          caseId,
          entityType: 'feedback',
          entityId: String(fbRes.rows[0].id),
          action: 'feedback_added',
          actorUserId: params.actorUserId,
          caseRevision: 1,
          metadata: { author_role: fb.author_role },
        });
      }

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: caseId },
      );

      return this.loadCaseDetailWithQueryable(client, caseId);
    });
  }

  async updateCase(params: {
    actorUserId: string;
    caseId: string;
    patch: ValidatedCasePatch;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        `update_case:${params.caseId}`,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip. Pulihkan kasus terlebih dahulu sebelum mengubah.');
      }
      if (Number(current.revision) !== params.patch.expected_revision) {
        throw new ConflictException(
          `Konflik versi: kasus berada pada revisi ${current.revision}, bukan ${params.patch.expected_revision}. Muat ulang data terbaru.`,
        );
      }

      const sets: string[] = [];
      const values: unknown[] = [];
      const addSet = (col: string, val: unknown, cast = '') => {
        values.push(val);
        sets.push(`${col} = $${values.length}${cast}`);
      };

      const p = params.patch;
      if (p.title !== undefined) addSet('title', p.title);
      if (p.objective !== undefined) addSet('objective', p.objective);
      if (p.question !== undefined) addSet('question', p.question);
      if (p.theme !== undefined) addSet('theme', p.theme);
      if (p.task_type !== undefined) addSet('task_type', p.task_type);
      if (p.success_criteria !== undefined) addSet('success_criteria_json', JSON.stringify(p.success_criteria), '::jsonb');
      if (p.expected_sources !== undefined) addSet('expected_sources_json', JSON.stringify(p.expected_sources), '::jsonb');
      if (p.expected_calculator !== undefined) {
        addSet('expected_calculator_json', p.expected_calculator ? JSON.stringify(p.expected_calculator) : null, '::jsonb');
      }
      if (p.requires_partial_disclosure !== undefined) addSet('requires_partial_disclosure', p.requires_partial_disclosure);
      if (p.tags !== undefined) addSet('tags_json', JSON.stringify(p.tags), '::jsonb');
      if (p.curation !== undefined) addSet('curation_json', JSON.stringify(p.curation), '::jsonb');

      addSet('updated_by_user_id', params.actorUserId);
      sets.push('revision = revision + 1');
      sets.push('updated_at = NOW()');

      values.push(params.caseId);
      const idIdx = values.length;
      values.push(p.expected_revision);
      const revIdx = values.length;

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET ${sets.join(', ')}
         WHERE id = $${idIdx} AND revision = $${revIdx}
         RETURNING revision`,
        values,
      );
      if (updRes.rows.length !== 1) {
        throw new ConflictException('Konflik versi saat menyimpan perubahan kasus.');
      }
      const nextRev = Number(updRes.rows[0].revision);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'case',
        entityId: params.caseId,
        action: 'case_updated',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { changed_fields: Object.keys(p).filter((k) => k !== 'expected_revision').join(',') },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        200,
        { case_id: params.caseId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async archiveOrRestoreCase(params: {
    actorUserId: string;
    caseId: string;
    mode: 'archive' | 'restore';
    expectedRevision: number;
    confirmed: boolean;
    reason?: string;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    if (!params.confirmed) {
      throw new BadRequestException(
        `Konfirmasi eksplisit (confirmed=true) wajib untuk ${params.mode === 'archive' ? 'mengarsipkan' : 'memulihkan'} kasus tim.`,
      );
    }
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `${params.mode}_case:${params.caseId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (Number(current.revision) !== params.expectedRevision) {
        throw new ConflictException(
          `Konflik versi: kasus berada pada revisi ${current.revision}, bukan ${params.expectedRevision}.`,
        );
      }
      if (params.mode === 'archive' && current.archived_at != null) {
        throw new ConflictException('Kasus sudah dalam status arsip dan tidak dapat ditimpa.');
      }
      if (params.mode === 'restore' && current.archived_at == null) {
        throw new ConflictException('Kasus sudah dalam status aktif.');
      }

      const cleanReason = typeof params.reason === 'string' ? params.reason.trim().slice(0, 400) || null : null;
      const updRes =
        params.mode === 'archive'
          ? await client.query<{ revision: number }>(
              `UPDATE quality_cases
               SET archived_at = NOW(),
                   archived_by_user_id = $1,
                   archive_reason = $2,
                   updated_by_user_id = $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE id = $3 AND revision = $4 AND archived_at IS NULL
               RETURNING revision`,
              [params.actorUserId, cleanReason, params.caseId, params.expectedRevision],
            )
          : await client.query<{ revision: number }>(
              `UPDATE quality_cases
               SET archived_at = NULL,
                   archived_by_user_id = NULL,
                   archive_reason = NULL,
                   updated_by_user_id = $1,
                   revision = revision + 1,
                   updated_at = NOW()
               WHERE id = $2 AND revision = $3 AND archived_at IS NOT NULL
               RETURNING revision`,
              [params.actorUserId, params.caseId, params.expectedRevision],
            );

      if (updRes.rows.length !== 1) {
        throw new ConflictException('Konflik versi saat mengubah status arsip kasus.');
      }
      const nextRev = Number(updRes.rows[0].revision);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'case',
        entityId: params.caseId,
        action: params.mode === 'archive' ? 'case_archived' : 'case_restored',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: cleanReason ? { reason: cleanReason } : {},
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        200,
        { case_id: params.caseId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async addRun(params: {
    actorUserId: string;
    caseId: string;
    runData: ValidatedRunCreate;
    initialFeedback?: ValidatedFeedbackCreate | null;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `add_run:${params.caseId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip. Pulihkan kasus terlebih dahulu sebelum menambah putaran.');
      }

      const maxRes = await client.query<{ next_num: number }>(
        `SELECT COALESCE(MAX(run_number), 0)::int + 1 AS next_num FROM quality_runs WHERE case_id = $1`,
        [params.caseId],
      );
      const nextRunNumber = Number(maxRes.rows[0]?.next_num || 1);

      const r = params.runData;
      const runRes = await client.query<{ id: string }>(
        `INSERT INTO quality_runs (
           case_id, run_number, origin, entry_source, request_id, turn_id, room_id,
           terminal_status, terminal_error, exact_question, selected_context_json,
           final_answer, sources_json, evaluation_trace_json, evidence_completeness,
           profile, model, app_version, app_version_provenance,
           build_id, build_id_provenance, corpus_version, corpus_version_provenance,
           metadata_json, automated_checks_json, schema_version, rubric_version, created_by_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb,
           $12, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19,
           $20, $21, $22, $23, $24::jsonb, $25::jsonb, $26, $27, $28
         )
         RETURNING id`,
        [
          params.caseId,
          nextRunNumber,
          r.origin,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          r.request_id,
          r.turn_id,
          r.room_id,
          r.terminal_status,
          r.terminal_error,
          r.exact_question,
          JSON.stringify(r.selected_context),
          r.final_answer,
          JSON.stringify(r.sources),
          r.evaluation_trace ? JSON.stringify(r.evaluation_trace) : null,
          r.evidence_completeness,
          r.profile,
          r.model,
          r.app_version.value,
          r.app_version.provenance,
          r.build_id.value,
          r.build_id.provenance,
          r.corpus_version.value,
          r.corpus_version.provenance,
          JSON.stringify(r.metadata),
          r.automated_checks ? JSON.stringify(r.automated_checks) : null,
          r.schema_version,
          r.rubric_version,
          params.actorUserId,
        ],
      );
      const runId = String(runRes.rows[0].id);

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING revision`,
        [params.actorUserId, params.caseId],
      );
      const nextRev = Number(updRes.rows[0]?.revision || current.revision + 1);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'run',
        entityId: runId,
        action: 'run_added',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { run_number: nextRunNumber, profile: r.profile, origin: r.origin },
      });

      if (params.initialFeedback) {
        const fb = params.initialFeedback;
        const fbRes = await client.query<{ id: string }>(
          `INSERT INTO quality_feedbacks (
             case_id, run_id, entry_source, author_role, author_label,
             original_narrative, optional_score, ai_interpreted_categories_json,
             version, schema_version, actor_user_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 1, $9, $10)
           RETURNING id`,
          [
            params.caseId,
            runId,
            QUALITY_INTERNAL_ENTRY_SOURCE,
            fb.author_role,
            fb.author_label,
            fb.original_narrative,
            fb.optional_score,
            JSON.stringify(fb.ai_interpreted_categories),
            fb.schema_version,
            params.actorUserId,
          ],
        );
        await this.recordAuditEvent(client, {
          caseId: params.caseId,
          entityType: 'feedback',
          entityId: String(fbRes.rows[0].id),
          action: 'feedback_added',
          actorUserId: params.actorUserId,
          caseRevision: nextRev,
          metadata: { author_role: fb.author_role, run_number: nextRunNumber },
        });
      }

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: params.caseId, run_id: runId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async addAssessment(params: {
    actorUserId: string;
    caseId: string;
    runId: string;
    assessment: ValidatedAssessmentCreate;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `add_assessment:${params.caseId}:${params.runId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip. Pulihkan kasus terlebih dahulu.');
      }

      const runRes = await client.query<{ id: string; case_id: string }>(
        `SELECT id, case_id FROM quality_runs WHERE id = $1`,
        [params.runId],
      );
      if (!runRes.rows[0] || String(runRes.rows[0].case_id) !== params.caseId) {
        throw new BadRequestException('Referensi silang ditolak: putaran uji tidak termasuk dalam kasus ini.');
      }

      // Separate versioning per (run_id, evaluator_id) — never overwrites prior version or another evaluator
      const prevRes = await client.query<{ id: string; version: number }>(
        `SELECT id, version
         FROM quality_assessments
         WHERE run_id = $1 AND evaluator_id = $2
         ORDER BY version DESC
         LIMIT 1`,
        [params.runId, params.assessment.evaluator_id],
      );
      const prev = prevRes.rows[0];
      const nextVersion = prev ? Number(prev.version) + 1 : 1;
      const supersedesId = prev ? String(prev.id) : null;

      const a = params.assessment;
      const insRes = await client.query<{ id: string }>(
        `INSERT INTO quality_assessments (
           case_id, run_id, evaluator_id, evaluator_role, evaluator_label,
           entry_source, version, supersedes_assessment_id, rubric_version, schema_version,
           verdict, pipeline_status, end_to_end_quality_status, blocked_by_incomplete_corpus,
           severity, summary, unmapped_notes, import_source, payload_json, actor_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20
         )
         RETURNING id`,
        [
          params.caseId,
          params.runId,
          a.evaluator_id,
          a.evaluator_role,
          a.evaluator_label,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          nextVersion,
          supersedesId,
          a.rubric_version,
          a.schema_version,
          a.verdict,
          a.pipeline_status,
          a.end_to_end_quality_status,
          a.blocked_by_incomplete_corpus,
          a.severity,
          a.summary,
          a.unmapped_notes,
          a.import_source,
          JSON.stringify(a.payload_json),
          params.actorUserId,
        ],
      );
      const assessmentId = String(insRes.rows[0].id);

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING revision`,
        [params.actorUserId, params.caseId],
      );
      const nextRev = Number(updRes.rows[0]?.revision || current.revision + 1);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'assessment',
        entityId: assessmentId,
        action: 'assessment_added',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: {
          evaluator_id: a.evaluator_id,
          version: nextVersion,
          verdict: a.verdict,
        },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: params.caseId, assessment_id: assessmentId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async addFeedback(params: {
    actorUserId: string;
    caseId: string;
    runId: string;
    feedback: ValidatedFeedbackCreate;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `add_feedback:${params.caseId}:${params.runId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip. Pulihkan kasus terlebih dahulu.');
      }

      const runRes = await client.query<{ id: string; case_id: string }>(
        `SELECT id, case_id FROM quality_runs WHERE id = $1`,
        [params.runId],
      );
      if (!runRes.rows[0] || String(runRes.rows[0].case_id) !== params.caseId) {
        throw new BadRequestException('Referensi silang ditolak: putaran uji tidak termasuk dalam kasus ini.');
      }

      const fb = params.feedback;
      const insRes = await client.query<{ id: string }>(
        `INSERT INTO quality_feedbacks (
           case_id, run_id, entry_source, author_role, author_label,
           original_narrative, optional_score, ai_interpreted_categories_json,
           version, schema_version, actor_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 1, $9, $10)
         RETURNING id`,
        [
          params.caseId,
          params.runId,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          fb.author_role,
          fb.author_label,
          fb.original_narrative,
          fb.optional_score,
          JSON.stringify(fb.ai_interpreted_categories),
          fb.schema_version,
          params.actorUserId,
        ],
      );
      const feedbackId = String(insRes.rows[0].id);

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING revision`,
        [params.actorUserId, params.caseId],
      );
      const nextRev = Number(updRes.rows[0]?.revision || current.revision + 1);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'feedback',
        entityId: feedbackId,
        action: 'feedback_added',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { author_role: fb.author_role },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: params.caseId, feedback_id: feedbackId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async updateFeedbackCategories(params: {
    actorUserId: string;
    caseId: string;
    feedbackId: string;
    expectedRevision: number;
    categories: unknown[];
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `update_feedback_categories:${params.caseId}:${params.feedbackId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip.');
      }
      if (Number(current.revision) !== params.expectedRevision) {
        throw new ConflictException(
          `Konflik versi: kasus berada pada revisi ${current.revision}, bukan ${params.expectedRevision}.`,
        );
      }

      const fbRes = await client.query<{
        id: string;
        case_id: string;
        run_id: string;
        author_role: string;
        author_label: string;
        original_narrative: string;
        optional_score: number | null;
        version: number;
        schema_version: string;
      }>(
        `SELECT id, case_id, run_id, author_role, author_label, original_narrative, optional_score, version, schema_version
         FROM quality_feedbacks
         WHERE id = $1`,
        [params.feedbackId],
      );
      const prev = fbRes.rows[0];
      if (!prev || String(prev.case_id) !== params.caseId) {
        throw new BadRequestException('Referensi silang ditolak: feedback tidak termasuk dalam kasus ini.');
      }

      // Guard against branching: reject updating a feedback version that has already been superseded
      const supersededRes = await client.query<{ id: string }>(
        `SELECT id FROM quality_feedbacks WHERE supersedes_feedback_id = $1 LIMIT 1`,
        [params.feedbackId],
      );
      if (supersededRes.rows.length > 0) {
        throw new ConflictException(
          'Versi feedback ini sudah digantikan oleh revisi lebih baru. Muat ulang data terbaru.',
        );
      }

      // Append a new versioned feedback row superseding the prior version — NEVER overwrites original evidence
      const nextVersion = Number(prev.version || 1) + 1;
      const insRes = await client.query<{ id: string }>(
        `INSERT INTO quality_feedbacks (
           case_id, run_id, entry_source, author_role, author_label,
           original_narrative, optional_score, ai_interpreted_categories_json,
           version, supersedes_feedback_id, schema_version, actor_user_id
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)
         RETURNING id`,
        [
          params.caseId,
          prev.run_id,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          prev.author_role,
          prev.author_label,
          prev.original_narrative,
          prev.optional_score,
          JSON.stringify(params.categories),
          nextVersion,
          prev.id,
          prev.schema_version || QUALITY_SCHEMA_VERSION,
          params.actorUserId,
        ],
      );
      const newFeedbackId = String(insRes.rows[0].id);

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2 AND revision = $3
         RETURNING revision`,
        [params.actorUserId, params.caseId, params.expectedRevision],
      );
      if (updRes.rows.length !== 1) {
        throw new ConflictException('Konflik versi saat memperbarui kategori feedback.');
      }
      const nextRev = Number(updRes.rows[0].revision);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'feedback',
        entityId: newFeedbackId,
        action: 'feedback_categories_updated',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { version: nextVersion, category_count: params.categories.length },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        200,
        { case_id: params.caseId, feedback_id: newFeedbackId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async addCorrection(params: {
    actorUserId: string;
    caseId: string;
    runId: string;
    correction: ValidatedCorrectionCreate;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `add_correction:${params.caseId}:${params.runId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip.');
      }

      const runRes = await client.query<{ id: string; case_id: string }>(
        `SELECT id, case_id FROM quality_runs WHERE id = $1`,
        [params.runId],
      );
      if (!runRes.rows[0] || String(runRes.rows[0].case_id) !== params.caseId) {
        throw new BadRequestException('Referensi silang ditolak: putaran uji tidak termasuk dalam kasus ini.');
      }

      if (params.correction.assessment_id) {
        const aRes = await client.query<{ case_id: string; run_id: string }>(
          `SELECT case_id, run_id FROM quality_assessments WHERE id = $1`,
          [params.correction.assessment_id],
        );
        if (
          !aRes.rows[0] ||
          String(aRes.rows[0].case_id) !== params.caseId ||
          String(aRes.rows[0].run_id) !== params.runId
        ) {
          throw new BadRequestException('Referensi silang ditolak: assessment_id tidak cocok dengan kasus/putaran.');
        }
      }
      if (params.correction.feedback_id) {
        const fRes = await client.query<{ case_id: string; run_id: string }>(
          `SELECT case_id, run_id FROM quality_feedbacks WHERE id = $1`,
          [params.correction.feedback_id],
        );
        if (
          !fRes.rows[0] ||
          String(fRes.rows[0].case_id) !== params.caseId ||
          String(fRes.rows[0].run_id) !== params.runId
        ) {
          throw new BadRequestException('Referensi silang ditolak: feedback_id tidak cocok dengan kasus/putaran.');
        }
      }

      const verRes = await client.query<{ next_ver: number }>(
        `SELECT COALESCE(MAX(version), 0)::int + 1 AS next_ver FROM quality_corrections WHERE run_id = $1`,
        [params.runId],
      );
      const nextVer = Number(verRes.rows[0]?.next_ver || 1);

      const k = params.correction;
      const insRes = await client.query<{ id: string }>(
        `INSERT INTO quality_corrections (
           case_id, run_id, assessment_id, feedback_id, entry_source,
           title, description, source_evidence_checked, status, version,
           approved_by_user_id, schema_version
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', $9, $10, $11)
         RETURNING id`,
        [
          params.caseId,
          params.runId,
          k.assessment_id,
          k.feedback_id,
          QUALITY_INTERNAL_ENTRY_SOURCE,
          k.title,
          k.description,
          k.source_evidence_checked,
          nextVer,
          params.actorUserId,
          k.schema_version,
        ],
      );
      const correctionId = String(insRes.rows[0].id);

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2
         RETURNING revision`,
        [params.actorUserId, params.caseId],
      );
      const nextRev = Number(updRes.rows[0]?.revision || current.revision + 1);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'correction',
        entityId: correctionId,
        action: 'correction_added',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { version: nextVer, source_evidence_checked: k.source_evidence_checked },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: params.caseId, correction_id: correctionId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async revokeCorrection(params: {
    actorUserId: string;
    caseId: string;
    correctionId: string;
    expectedRevision: number;
    reason: string;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `revoke_correction:${params.caseId}:${params.correctionId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number; archived_at: unknown }>(
        `SELECT id, revision, archived_at FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');
      if (current.archived_at != null) {
        throw new ConflictException('Kasus dalam status arsip.');
      }
      if (Number(current.revision) !== params.expectedRevision) {
        throw new ConflictException(
          `Konflik versi: kasus berada pada revisi ${current.revision}, bukan ${params.expectedRevision}.`,
        );
      }

      const corrRes = await client.query<{ id: string; case_id: string; status: string }>(
        `SELECT id, case_id, status FROM quality_corrections WHERE id = $1`,
        [params.correctionId],
      );
      if (!corrRes.rows[0] || String(corrRes.rows[0].case_id) !== params.caseId) {
        throw new BadRequestException('Referensi silang ditolak: koreksi tidak termasuk dalam kasus ini.');
      }
      if (String(corrRes.rows[0].status) === 'revoked') {
        throw new ConflictException(
          'Koreksi sudah dicabut sebelumnya; bukti pencabutan asli tidak dapat ditimpa.',
        );
      }

      const cleanReason = params.reason.trim().slice(0, 400) || 'Dicabut oleh Admin.';
      const revCorrRes = await client.query(
        `UPDATE quality_corrections
         SET status = 'revoked',
             revoked_by_user_id = $1,
             revoked_at = NOW(),
             revoked_reason = $2
         WHERE id = $3 AND case_id = $4 AND status <> 'revoked'`,
        [params.actorUserId, cleanReason, params.correctionId, params.caseId],
      );
      if ((revCorrRes.rowCount ?? 0) !== 1) {
        throw new ConflictException('Koreksi sudah dicabut oleh Admin lain.');
      }

      const updRes = await client.query<{ revision: number }>(
        `UPDATE quality_cases
         SET revision = revision + 1, updated_by_user_id = $1, updated_at = NOW()
         WHERE id = $2 AND revision = $3
         RETURNING revision`,
        [params.actorUserId, params.caseId, params.expectedRevision],
      );
      if (updRes.rows.length !== 1) {
        throw new ConflictException('Konflik versi saat mencabut koreksi.');
      }
      const nextRev = Number(updRes.rows[0].revision);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'correction',
        entityId: params.correctionId,
        action: 'correction_revoked',
        actorUserId: params.actorUserId,
        caseRevision: nextRev,
        metadata: { reason: cleanReason },
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        200,
        { case_id: params.caseId, correction_id: params.correctionId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }

  async addComparison(params: {
    actorUserId: string;
    caseId: string;
    baselineRunId: string;
    candidateRunId: string;
    notes?: string;
    idempotencyKey: string | null;
    requestHash: string;
  }): Promise<QualityCaseDetailDto> {
    await this.assertSchemaReady();
    if (params.baselineRunId === params.candidateRunId) {
      throw new BadRequestException('baseline_run_id dan candidate_run_id harus berbeda.');
    }
    return this.withTransaction(async (client) => {
      await this.assertActiveAdmin(client, params.actorUserId, true);

      const actionKey = `add_comparison:${params.caseId}`;
      const cached = await this.claimIdempotency(
        client,
        params.idempotencyKey,
        actionKey,
        params.requestHash,
        params.actorUserId,
      );
      if (cached && typeof cached.case_id === 'string') {
        return this.loadCaseDetailWithQueryable(client, cached.case_id);
      }

      const lockRes = await client.query<{ id: string; revision: number }>(
        `SELECT id, revision FROM quality_cases WHERE id = $1 FOR UPDATE`,
        [params.caseId],
      );
      const current = lockRes.rows[0];
      if (!current) throw new NotFoundException('Kasus evaluasi tidak ditemukan.');

      const runsRes = await client.query<{ id: string }>(
        `SELECT id FROM quality_runs WHERE case_id = $1 AND id = ANY($2::uuid[])`,
        [params.caseId, [params.baselineRunId, params.candidateRunId]],
      );
      if (runsRes.rows.length !== 2) {
        throw new BadRequestException('Referensi silang ditolak: kedua putaran perbandingan harus milik kasus ini.');
      }

      const notes = typeof params.notes === 'string' ? params.notes.trim().slice(0, 2000) || null : null;
      const insRes = await client.query<{ id: string }>(
        `INSERT INTO quality_comparisons (case_id, baseline_run_id, candidate_run_id, notes, schema_version, actor_user_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          params.caseId,
          params.baselineRunId,
          params.candidateRunId,
          notes,
          QUALITY_SCHEMA_VERSION,
          params.actorUserId,
        ],
      );
      const cmpId = String(insRes.rows[0].id);

      await this.recordAuditEvent(client, {
        caseId: params.caseId,
        entityType: 'comparison',
        entityId: cmpId,
        action: 'comparison_added',
        actorUserId: params.actorUserId,
        caseRevision: Number(current.revision),
        metadata: {},
      });

      await this.finalizeIdempotency(
        client,
        params.idempotencyKey,
        201,
        { case_id: params.caseId, comparison_id: cmpId },
      );

      return this.loadCaseDetailWithQueryable(client, params.caseId);
    });
  }
}
