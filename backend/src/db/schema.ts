import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  text,
  integer,
  doublePrecision,
  boolean,
  timestamp,
  jsonb,
  customType,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { loadAppConfig } from '../config/env';

const vectorType = customType<{ data: number[] | null; driverData: string | null }>({
  dataType() {
    const dim = loadAppConfig().embeddingDim;
    return `vector(${dim})`;
  },
  toDriver(value: number[] | null): string | null {
    if (!value) return null;
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string | null): number[] | null {
    if (!value) return null;
    return value
      .replace(/^\[|\]$/g, '')
      .split(',')
      .filter(Boolean)
      .map(Number);
  },
});

const tsvectorType = customType<{ data: string | null; driverData: string | null }>({
  dataType() {
    return 'tsvector';
  },
});

export const documents = pgTable(
  'documents',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentKey: text('document_key').notNull().unique(),
    externalDocId: text('external_doc_id'),
    themeCode: text('theme_code').notNull().default('PBB-P2'),
    title: text('title').notNull(),
    sourceType: text('source_type').notNull().default('pdf_regulasi'),
    sourceFormat: text('source_format').notNull().default('km_zip'),
    contributor: text('contributor').notNull().default('Knowledge Management'),
    status: text('status').notNull().default('active'),
    sourceUrl: text('source_url'),
    pdfUrl: text('pdf_url'),
    portalLabel: text('portal_label'),
    pdfMode: text('pdf_mode'),
    kmRevision: text('km_revision'),
    kmRevisionAt: timestamp('km_revision_at', { withTimezone: true }),
    kmPackage: text('km_package'),
    legalStatus: text('legal_status'),
    supersedesId: uuid('supersedes_id'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_documents_theme_status').on(table.themeCode, table.status),
    index('idx_documents_external_doc_id').on(table.externalDocId),
  ],
);

export const documentChunks = pgTable(
  'document_chunks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    kmRecordId: text('km_record_id'),
    chunkIndex: integer('chunk_index').notNull().default(0),
    pageNumber: integer('page_number'),
    legalPath: text('legal_path'),
    scopeContext: text('scope_context'),
    content: text('content').notNull(),
    tsv: tsvectorType('tsv'),
    embedding: vectorType('embedding'),
    evidenceRefsJson: jsonb('evidence_refs_json').$type<unknown[]>(),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_chunks_document_id').on(table.documentId),
    index('idx_chunks_km_record_id').on(table.kmRecordId),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    accountId: text('account_id').notNull().default('local-default'),
    themeCode: text('theme_code').notNull().default('PBB-P2'),
    title: text('title').notNull().default('Percakapan Baru'),
    isPinned: boolean('is_pinned').notNull().default(false),
    isSaved: boolean('is_saved').notNull().default(false),
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_conversations_account').on(table.accountId, table.updatedAt)],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    referencesJson: jsonb('references_json').$type<unknown[]>(),
    timingsJson: jsonb('timings_json').$type<Record<string, unknown>>(),
    modelUsed: text('model_used'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_messages_conversation').on(table.conversationId, table.createdAt)],
);

export const roomMemories = pgTable('room_memories', {
  conversationId: uuid('conversation_id')
    .primaryKey()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  summaryText: text('summary_text').notNull().default(''),
  factsJson: jsonb('facts_json').$type<Record<string, unknown>>(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const ingestionJobs = pgTable(
  'ingestion_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    jobType: text('job_type').notNull(),
    status: text('status').notNull(),
    fileName: text('file_name').notNull(),
    fingerprint: text('fingerprint'),
    domain: text('domain').notNull().default('PBB-P2'),
    statsJson: jsonb('stats_json').$type<Record<string, unknown>>(),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_ingestion_jobs_status').on(table.status, table.createdAt)],
);

// Skema Akun Lokal & Sesi (Batch 13A–13B, aditif di atas tabel users & sessions lama)
export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull().unique(),
    emailNormalized: text('email_normalized'),
    username: text('username'),
    usernameNormalized: text('username_normalized'),
    name: text('name').notNull(),
    unitKerja: text('unit_kerja'),
    passwordHash: text('password_hash'),
    role: text('role').notNull().default('user'),
    status: text('status').notNull().default('locked_legacy'),
    emailVerified: boolean('email_verified').notNull().default(false),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    trashedAt: timestamp('trashed_at', { withTimezone: true }),
    trashPurgeAfter: timestamp('trash_purge_after', { withTimezone: true }),
    trashPreviousStatus: text('trash_previous_status'),
    trashedBy: uuid('trashed_by'),
    trashCycleId: uuid('trash_cycle_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_users_role_status').on(table.role, table.status),
    index('idx_users_trash_purge_after').on(table.trashPurgeAfter).where(sql`${table.trashedAt} IS NOT NULL`),
    index('idx_users_trash_cycle_id').on(table.trashCycleId).where(sql`${table.trashCycleId} IS NOT NULL`),
  ],
);

export const sessions = pgTable('sessions', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  csrfTokenHash: text('csrf_token_hash'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  userAgent: text('user_agent'),
  ipHint: text('ip_hint'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const userPreferences = pgTable('user_preferences', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  theme: text('theme').notNull().default('system'),
  fontSize: text('font_size').notNull().default('normal'),
  privacyContribution: text('privacy_contribution').notNull().default('none'),
  privacyVersion: text('privacy_version').notNull().default('1.0'),
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const userConsentHistory = pgTable(
  'user_consent_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    consentType: text('consent_type').notNull(),
    choice: text('choice').notNull(),
    policyVersion: text('policy_version').notNull().default('1.0'),
    actorUserId: uuid('actor_user_id'),
    changedAt: timestamp('changed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_user_consent_history_user').on(table.userId, table.changedAt)],
);

export const accountInvitations = pgTable(
  'account_invitations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull(),
    emailNormalized: text('email_normalized').notNull(),
    role: text('role').notNull().default('user'),
    tokenHash: text('token_hash').notNull().unique(),
    createdBy: uuid('created_by'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    usedBy: uuid('used_by'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index('idx_account_invitations_email').on(table.emailNormalized, table.expiresAt)],
);

export const accountActionTokens = pgTable(
  'account_action_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    createdBy: uuid('created_by'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('idx_account_action_tokens_user_purpose').on(
      table.userId,
      table.purpose,
      table.expiresAt,
    ),
  ],
);

export const sharedConversations = pgTable('shared_conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  shareToken: text('share_token').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Skema Quality Lab Terpusat Tim Admin (Batch 13E, Opsi B — tanpa aktivasi pembelajaran)
export const qualityCases = pgTable(
  'quality_cases',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    title: text('title').notNull(),
    objective: text('objective').notNull().default(''),
    question: text('question').notNull(),
    theme: text('theme').notNull().default('PBB-P2'),
    taskType: text('task_type').notNull().default('factual_lookup'),
    origin: text('origin').notNull().default('planned_test'),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    successCriteriaJson: jsonb('success_criteria_json').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    expectedSourcesJson: jsonb('expected_sources_json').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    expectedCalculatorJson: jsonb('expected_calculator_json').$type<Record<string, unknown> | null>(),
    requiresPartialDisclosure: boolean('requires_partial_disclosure').notNull().default(false),
    tagsJson: jsonb('tags_json').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    curationJson: jsonb('curation_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{"collections":[],"reference_run_id":null,"preference_pair":null,"approval_history":[]}'::jsonb`),
    revision: integer('revision').notNull().default(1),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    rubricVersion: text('rubric_version').notNull().default('1.0.0'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    archivedByUserId: uuid('archived_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    archiveReason: text('archive_reason'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    updatedByUserId: uuid('updated_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_quality_cases_archived_updated').on(table.archivedAt, table.updatedAt),
    index('idx_quality_cases_theme_task').on(table.theme, table.taskType),
    index('idx_quality_cases_origin').on(table.origin),
  ],
);

export const qualityRuns = pgTable(
  'quality_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    runNumber: integer('run_number').notNull(),
    origin: text('origin').notNull().default('explicit_capture'),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    requestId: text('request_id'),
    turnId: text('turn_id'),
    roomId: text('room_id'),
    terminalStatus: text('terminal_status').notNull().default('done'),
    terminalError: text('terminal_error'),
    exactQuestion: text('exact_question').notNull(),
    selectedContextJson: jsonb('selected_context_json').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    finalAnswer: text('final_answer').notNull().default(''),
    sourcesJson: jsonb('sources_json').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    evaluationTraceJson: jsonb('evaluation_trace_json').$type<Record<string, unknown> | null>(),
    evidenceCompleteness: text('evidence_completeness').notNull().default('missing_trace'),
    profile: text('profile').notNull().default('unknown'),
    model: text('model').notNull().default('unknown'),
    appVersion: text('app_version').notNull().default('unknown'),
    appVersionProvenance: text('app_version_provenance').notNull().default('unknown'),
    buildId: text('build_id').notNull().default('unknown'),
    buildIdProvenance: text('build_id_provenance').notNull().default('unknown'),
    corpusVersion: text('corpus_version').notNull().default('unknown'),
    corpusVersionProvenance: text('corpus_version_provenance').notNull().default('unknown'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    automatedChecksJson: jsonb('automated_checks_json').$type<Record<string, unknown> | null>(),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    rubricVersion: text('rubric_version').notNull().default('1.0.0'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_quality_runs_case_number').on(table.caseId, table.runNumber),
    index('idx_quality_runs_case_number').on(table.caseId, table.runNumber),
    index('idx_quality_runs_profile_created').on(table.profile, table.createdAt),
  ],
);

export const qualityAssessments = pgTable(
  'quality_assessments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => qualityRuns.id, { onDelete: 'cascade' }),
    evaluatorId: text('evaluator_id').notNull(),
    evaluatorRole: text('evaluator_role').notNull().default('independent_evaluator'),
    evaluatorLabel: text('evaluator_label').notNull(),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    version: integer('version').notNull().default(1),
    supersedesAssessmentId: uuid('supersedes_assessment_id'),
    rubricVersion: text('rubric_version').notNull().default('1.0.0'),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    verdict: text('verdict').notNull().default('UNVERIFIED'),
    pipelineStatus: text('pipeline_status').notNull().default('UNVERIFIED'),
    endToEndQualityStatus: text('end_to_end_quality_status').notNull().default('UNVERIFIED'),
    blockedByIncompleteCorpus: boolean('blocked_by_incomplete_corpus').notNull().default(false),
    severity: text('severity').notNull().default('NONE'),
    summary: text('summary').notNull().default(''),
    unmappedNotes: text('unmapped_notes'),
    importSource: text('import_source').notNull().default('manual_form'),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_quality_assessments_run_eval_ver').on(table.runId, table.evaluatorId, table.version),
    index('idx_quality_assessments_case_run').on(table.caseId, table.runId, table.createdAt),
  ],
);

export const qualityFeedbacks = pgTable(
  'quality_feedbacks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => qualityRuns.id, { onDelete: 'cascade' }),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    authorRole: text('author_role').notNull().default('developer'),
    authorLabel: text('author_label').notNull().default('Pengembang'),
    originalNarrative: text('original_narrative').notNull(),
    optionalScore: doublePrecision('optional_score'),
    aiInterpretedCategoriesJson: jsonb('ai_interpreted_categories_json')
      .$type<unknown[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    version: integer('version').notNull().default(1),
    supersedesFeedbackId: uuid('supersedes_feedback_id'),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_quality_feedbacks_case_run').on(table.caseId, table.runId, table.createdAt),
    uniqueIndex('uq_quality_feedbacks_supersedes')
      .on(table.supersedesFeedbackId)
      .where(sql`${table.supersedesFeedbackId} IS NOT NULL`),
  ],
);

export const qualityCorrections = pgTable(
  'quality_corrections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => qualityRuns.id, { onDelete: 'cascade' }),
    assessmentId: uuid('assessment_id').references(() => qualityAssessments.id, { onDelete: 'set null' }),
    feedbackId: uuid('feedback_id').references(() => qualityFeedbacks.id, { onDelete: 'set null' }),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    title: text('title').notNull(),
    description: text('description').notNull(),
    sourceEvidenceChecked: boolean('source_evidence_checked').notNull().default(false),
    status: text('status').notNull().default('approved'),
    version: integer('version').notNull().default(1),
    supersedesCorrectionId: uuid('supersedes_correction_id'),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_quality_corrections_case_run').on(table.caseId, table.runId, table.createdAt)],
);

export const qualityComparisons = pgTable(
  'quality_comparisons',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    baselineRunId: uuid('baseline_run_id')
      .notNull()
      .references(() => qualityRuns.id, { onDelete: 'cascade' }),
    candidateRunId: uuid('candidate_run_id')
      .notNull()
      .references(() => qualityRuns.id, { onDelete: 'cascade' }),
    notes: text('notes'),
    schemaVersion: text('schema_version').notNull().default('1.0.0'),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_quality_comparisons_case').on(table.caseId, table.createdAt)],
);

export const qualityAuditEvents = pgTable(
  'quality_audit_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => qualityCases.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    action: text('action').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    caseRevision: integer('case_revision').notNull().default(1),
    entrySource: text('entry_source').notNull().default('internal_admin'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_quality_audit_events_case_created').on(table.caseId, table.createdAt)],
);

export const qualityIdempotencyKeys = pgTable(
  'quality_idempotency_keys',
  {
    key: text('key').primaryKey(),
    action: text('action').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull().default(200),
    responseJson: jsonb('response_json').$type<Record<string, unknown>>().notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_quality_idempotency_created').on(table.createdAt)],
);

export const chatFeedbackItems = pgTable(
  'chat_feedback_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    vote: text('vote').notNull(),
    category: text('category'),
    comment: text('comment'),
    questionText: text('question_text'),
    answerText: text('answer_text'),
    textExcluded: boolean('text_excluded').notNull().default(false),
    textExclusionReason: text('text_exclusion_reason'),
    theme: text('theme').notNull().default('PBB-P2'),
    origin: text('origin').notNull(),
    answerVersion: text('answer_version').notNull().default('unknown'),
    answerVersionSource: text('answer_version_source').notNull().default('unknown'),
    submitAppVersion: text('submit_app_version').notNull().default('unknown'),
    buildId: text('build_id').notNull().default('unknown'),
    corpusVersion: text('corpus_version').notNull().default('unknown'),
    noticeVersion: text('notice_version').notNull().default('1.2'),
    revision: integer('revision').notNull().default(1),
    clickedAt: timestamp('clicked_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_chat_feedback_items_clicked_at').on(table.clickedAt),
    index('idx_chat_feedback_items_filters').on(
      table.theme,
      table.vote,
      table.answerVersion,
      table.origin,
      table.clickedAt,
    ),
  ],
);

export const chatFeedbackLinks = pgTable(
  'chat_feedback_links',
  {
    feedbackId: uuid('feedback_id')
      .primaryKey()
      .references(() => chatFeedbackItems.id, { onDelete: 'cascade' }),
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roomId: text('room_id').notNull(),
    messageId: text('message_id').notNull(),
    messageContentHash: text('message_content_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uq_chat_feedback_links_owner_room_msg').on(
      table.ownerUserId,
      table.roomId,
      table.messageId,
    ),
    index('idx_chat_feedback_links_owner_created').on(table.ownerUserId, table.createdAt),
  ],
);
