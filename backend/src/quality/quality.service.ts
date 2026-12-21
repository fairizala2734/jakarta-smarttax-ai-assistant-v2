import { BadRequestException, Injectable } from '@nestjs/common';
import { loadAppConfig } from '../config/env';
import {
  type ListCasesFilter,
  type ListCasesResult,
  type QualityCaseDetailDto,
  QualityRepository,
} from './quality.repository';
import {
  assertNoForbiddenActorOrSourceClaims,
  assertPayloadSize,
  assertUuid,
  computeRequestHash,
  normalizeIdempotencyKey,
  stripForbiddenTraceKeys,
  validateAssessmentCreate,
  validateCaseCreate,
  validateCasePatch,
  validateCorrectionCreate,
  validateFeedbackCreate,
  validateRunCreate,
} from './quality-validation';

export interface QualityTeamStatusDto {
  schema_ready: boolean;
  profile: 'original' | 'lite';
  learning_enabled: false;
  simulation_enabled: false;
  mode: 'team_admin';
  message: string;
}

@Injectable()
export class QualityService {
  constructor(private readonly repo: QualityRepository) {}

  async getStatus(actorUserId: string): Promise<QualityTeamStatusDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    await this.repo.verifyActiveAdmin(actor);
    const schemaReady = await this.repo.isSchemaReady();
    const cfg = loadAppConfig();
    const profile: 'original' | 'lite' = cfg.aiProfile === 'lite' ? 'lite' : 'original';
    return {
      schema_ready: schemaReady,
      profile,
      learning_enabled: false,
      simulation_enabled: false,
      mode: 'team_admin',
      message: schemaReady
        ? 'Wadah Quality Lab Tim Admin siap digunakan (tanpa aktivasi pembelajaran).'
        : 'Migrasi basis data 0015_quality_lab.sql belum diterapkan. Gunakan mode Perangkat ini sampai migrasi dijalankan secara manual.',
    };
  }

  async listCases(
    actorUserId: string,
    filter: ListCasesFilter,
  ): Promise<ListCasesResult & { profile: 'original' | 'lite' }> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const result = await this.repo.listCases(actor, filter);
    const cfg = loadAppConfig();
    return {
      ...result,
      profile: cfg.aiProfile === 'lite' ? 'lite' : 'original',
    };
  }

  async getCaseDetail(actorUserId: string, caseId: string): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    return this.repo.getCaseDetail(actor, safeCaseId);
  }

  async createCase(
    actorUserId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const casePayload = body.case_item !== undefined ? body.case_item : body;
    const caseData = validateCaseCreate(casePayload);
    const initialRun =
      body.initial_run !== undefined && body.initial_run !== null
        ? validateRunCreate(body.initial_run)
        : null;
    const initialFeedback =
      body.initial_feedback !== undefined && body.initial_feedback !== null
        ? validateFeedbackCreate(body.initial_feedback)
        : null;

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash('create_case', {
      caseData,
      initialRun,
      initialFeedback,
    });

    return this.repo.createCaseAtomic({
      actorUserId: actor,
      caseData,
      initialRun,
      initialFeedback,
      idempotencyKey,
      requestHash,
    });
  }

  async updateCase(
    actorUserId: string,
    caseId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const patch = validateCasePatch(rawBody);
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(`update_case:${safeCaseId}`, patch);

    return this.repo.updateCase({
      actorUserId: actor,
      caseId: safeCaseId,
      patch,
      idempotencyKey,
      requestHash,
    });
  }

  async archiveCase(
    actorUserId: string,
    caseId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    return this.toggleArchive(actorUserId, caseId, 'archive', rawBody, rawIdempotencyKey);
  }

  async restoreCase(
    actorUserId: string,
    caseId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    return this.toggleArchive(actorUserId, caseId, 'restore', rawBody, rawIdempotencyKey);
  }

  private async toggleArchive(
    actorUserId: string,
    caseId: string,
    mode: 'archive' | 'restore',
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const expectedRevision = Number(body.expected_revision);
    const confirmed = body.confirmed === true;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 400) : undefined;

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(`${mode}_case:${safeCaseId}`, {
      expectedRevision,
      confirmed,
      reason: reason || null,
    });

    return this.repo.archiveOrRestoreCase({
      actorUserId: actor,
      caseId: safeCaseId,
      mode,
      expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : 0,
      confirmed,
      reason,
      idempotencyKey,
      requestHash,
    });
  }

  async addRun(
    actorUserId: string,
    caseId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const runPayload = body.run !== undefined ? body.run : body;
    const runData = validateRunCreate(runPayload);
    const initialFeedback =
      body.initial_feedback !== undefined && body.initial_feedback !== null
        ? validateFeedbackCreate(body.initial_feedback)
        : null;

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(`add_run:${safeCaseId}`, {
      runData,
      initialFeedback,
    });

    return this.repo.addRun({
      actorUserId: actor,
      caseId: safeCaseId,
      runData,
      initialFeedback,
      idempotencyKey,
      requestHash,
    });
  }

  async addAssessment(
    actorUserId: string,
    caseId: string,
    runId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    const safeRunId = assertUuid(runId, 'run_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const assessment = validateAssessmentCreate(rawBody);
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(
      `add_assessment:${safeCaseId}:${safeRunId}`,
      assessment,
    );

    return this.repo.addAssessment({
      actorUserId: actor,
      caseId: safeCaseId,
      runId: safeRunId,
      assessment,
      idempotencyKey,
      requestHash,
    });
  }

  async addFeedback(
    actorUserId: string,
    caseId: string,
    runId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    const safeRunId = assertUuid(runId, 'run_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const feedback = validateFeedbackCreate(rawBody);
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(
      `add_feedback:${safeCaseId}:${safeRunId}`,
      feedback,
    );

    return this.repo.addFeedback({
      actorUserId: actor,
      caseId: safeCaseId,
      runId: safeRunId,
      feedback,
      idempotencyKey,
      requestHash,
    });
  }

  async updateFeedbackCategories(
    actorUserId: string,
    caseId: string,
    feedbackId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    const safeFeedbackId = assertUuid(feedbackId, 'feedback_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const expectedRevision = Number(body.expected_revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new BadRequestException('expected_revision wajib berupa bilangan bulat >= 1.');
    }
    const categories = Array.isArray(body.ai_interpreted_categories)
      ? stripForbiddenTraceKeys(body.ai_interpreted_categories.slice(0, 40))
      : [];

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(
      `update_feedback_categories:${safeCaseId}:${safeFeedbackId}`,
      { expectedRevision, categories },
    );

    return this.repo.updateFeedbackCategories({
      actorUserId: actor,
      caseId: safeCaseId,
      feedbackId: safeFeedbackId,
      expectedRevision,
      categories,
      idempotencyKey,
      requestHash,
    });
  }

  async addCorrection(
    actorUserId: string,
    caseId: string,
    runId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    const safeRunId = assertUuid(runId, 'run_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const correction = validateCorrectionCreate(rawBody);
    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(
      `add_correction:${safeCaseId}:${safeRunId}`,
      correction,
    );

    return this.repo.addCorrection({
      actorUserId: actor,
      caseId: safeCaseId,
      runId: safeRunId,
      correction,
      idempotencyKey,
      requestHash,
    });
  }

  async revokeCorrection(
    actorUserId: string,
    caseId: string,
    correctionId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    const safeCorrectionId = assertUuid(correctionId, 'correction_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const expectedRevision = Number(body.expected_revision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new BadRequestException('expected_revision wajib berupa bilangan bulat >= 1.');
    }
    const reason = typeof body.reason === 'string' ? body.reason : 'Dicabut oleh Admin.';

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(
      `revoke_correction:${safeCaseId}:${safeCorrectionId}`,
      { expectedRevision, reason },
    );

    return this.repo.revokeCorrection({
      actorUserId: actor,
      caseId: safeCaseId,
      correctionId: safeCorrectionId,
      expectedRevision,
      reason,
      idempotencyKey,
      requestHash,
    });
  }

  async addComparison(
    actorUserId: string,
    caseId: string,
    rawBody: unknown,
    rawIdempotencyKey?: unknown,
  ): Promise<QualityCaseDetailDto> {
    const actor = assertUuid(actorUserId, 'actor_user_id');
    const safeCaseId = assertUuid(caseId, 'case_id');
    assertPayloadSize(rawBody);
    assertNoForbiddenActorOrSourceClaims(rawBody);

    const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? rawBody
      : {}) as Record<string, unknown>;
    const baselineRunId = assertUuid(body.baseline_run_id, 'baseline_run_id');
    const candidateRunId = assertUuid(body.candidate_run_id, 'candidate_run_id');
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : undefined;

    const idempotencyKey = normalizeIdempotencyKey(rawIdempotencyKey);
    const requestHash = computeRequestHash(`add_comparison:${safeCaseId}`, {
      baselineRunId,
      candidateRunId,
      notes: notes || null,
    });

    return this.repo.addComparison({
      actorUserId: actor,
      caseId: safeCaseId,
      baselineRunId,
      candidateRunId,
      notes,
      idempotencyKey,
      requestHash,
    });
  }
}
