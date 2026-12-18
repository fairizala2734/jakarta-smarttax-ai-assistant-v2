/**
 * JST Response Quality Lab — Canonical Data Contracts (Batch 12A)
 *
 * Immutable, versioned types for cases, runs, multi-evaluator assessments,
 * human narrative feedback, verified corrections, comparisons, and curation.
 */

export const QUALITY_SCHEMA_VERSION = '1.0.0' as const;
export const QUALITY_RUBRIC_VERSION = '1.0.0' as const;

export type QualitySchemaVersion = typeof QUALITY_SCHEMA_VERSION;
export type QualityRubricVersion = typeof QUALITY_RUBRIC_VERSION;

export type TaskType =
  | 'factual_lookup'
  | 'cross_chapter_summary'
  | 'table_narrative_conflict'
  | 'partial_source'
  | 'missing_source'
  | 'multi_turn'
  | 'dual_scenario_simulation'
  | 'catalog'
  | 'greeting'
  | 'procedural'
  | 'other';

export type CaseOrigin =
  | 'normal_chat'
  | 'planned_test'
  | 'historical_import'
  | 'regression_replay'
  | 'leader_session';

export type RunOrigin =
  | 'normal_chat_marked'
  | 'explicit_capture'
  | 'historical_import'
  | 'regression_replay';

export type TerminalStatus =
  | 'done'
  | 'error'
  | 'aborted'
  | 'timeout'
  | 'incomplete_eof'
  | 'historical_unverified';

export type EvidenceCompleteness =
  | 'complete'
  | 'partial'
  | 'missing_trace'
  | 'historical_limited';

export type MetadataProvenance = 'runtime' | 'user_input' | 'imported' | 'unknown';

export interface ProvenancedValue<T> {
  value: T;
  provenance: MetadataProvenance;
}

export type RuntimeProfile = 'original' | 'lite' | 'unknown';

export type RubricDimensionKey =
  | 'intent_understanding'
  | 'answer_relevance'
  | 'answer_correctness'
  | 'answer_completeness'
  | 'context_coverage'
  | 'groundedness'
  | 'citation_accuracy'
  | 'hallucination_risk'
  | 'answer_synthesis'
  | 'instruction_following'
  | 'clarity_readability'
  | 'redundancy'
  | 'response_latency'
  | 'regression_risk';

export type DimensionKind = 'qualitative' | 'measurable';

export interface RubricDimensionSpec {
  key: RubricDimensionKey;
  order: number;
  label: string;
  label_id: string;
  description: string;
  kind: DimensionKind;
  applicable_task_types: TaskType[];
  anchors: {
    0: string;
    5: string;
    10: string;
  };
}

export type ScoreStatus = 'scored' | 'na' | 'unverified';

export interface DimensionScoreEntry {
  score: number | null;
  status: ScoreStatus;
  rationale?: string;
  evidence_refs?: string[];
}

export type AuditVerdict = 'PASS' | 'PASS WITH NOTES' | 'FAIL' | 'UNVERIFIED';
export type FindingSeverity = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type ClaimConflictType =
  | 'legal_substance_error'
  | 'narrative_table_conflict'
  | 'numeric_mismatch'
  | 'unit_mismatch'
  | 'condition_omission'
  | 'fabricated_citation'
  | 'scope_misleading'
  | 'hallucination'
  | 'other';

export type FindingVerificationStatus = 'proven' | 'disputed' | 'unverified';

export interface ClaimFinding {
  id: string;
  claim_excerpt: string;
  conflict_type: ClaimConflictType;
  severity: FindingSeverity;
  verification_status: FindingVerificationStatus;
  evidence_location?: string;
  details: string;
}

export type EvaluatorId = 'antigravity' | 'codex' | 'chatgpt_web' | 'other_ai';
export type EvaluatorRole = 'self_evaluator' | 'independent_evaluator';

export type FailureStage =
  | 'extraction_ingest'
  | 'corpus_coverage'
  | 'retrieval'
  | 'reranking'
  | 'context_selection'
  | 'synthesis'
  | 'citation'
  | 'calculator'
  | 'transport'
  | 'uncertain';

export interface RootCauseEntry {
  id: string;
  stage: FailureStage;
  description: string;
  evidence_refs: string[];
  verified: boolean;
  confidence?: 'low' | 'medium' | 'high';
}

export interface MeasurableMetrics {
  ttft_ms?: number | null;
  total_ms?: number | null;
  citation_count?: number | null;
  marker_panel_consistent?: boolean | null;
  calculator_exact_match?: boolean | null;
  token_count?: number | null;
}

export interface EvaluatorAssessment {
  id: string;
  case_id: string;
  run_id: string;
  evaluator_id: EvaluatorId;
  evaluator_role: EvaluatorRole;
  evaluator_label: string;
  version: number;
  supersedes_assessment_id: string | null;
  rubric_version: string;
  schema_version: string;
  dimension_scores: Partial<Record<RubricDimensionKey, DimensionScoreEntry>>;
  claim_findings: ClaimFinding[];
  measurable_metrics?: MeasurableMetrics;
  verdict: AuditVerdict;
  pipeline_status: AuditVerdict;
  end_to_end_quality_status: AuditVerdict;
  blocked_by_incomplete_corpus: boolean;
  severity: FindingSeverity;
  root_cause_hypotheses: RootCauseEntry[];
  verified_diagnoses: RootCauseEntry[];
  summary: string;
  unmapped_notes?: string;
  import_source?: 'manual_form' | 'json_import' | 'markdown_import' | 'paste_import' | 'historical_import';
  created_at: string;
}

export type HumanAuthorRole = 'developer' | 'supervisor' | 'tester';

export interface AiCategoryProposal {
  id: string;
  category: string;
  stage?: FailureStage;
  status: 'proposed' | 'accepted' | 'corrected' | 'rejected';
  corrected_category?: string;
  corrected_at?: string;
}

export interface HumanFeedback {
  id: string;
  case_id: string;
  run_id: string;
  author_role: HumanAuthorRole;
  author_label: string;
  /** Immutable original user/supervisor narrative — never overwritten by AI. */
  original_narrative: string;
  /** Completely optional; never inferred from narrative. */
  optional_score: number | null;
  /** AI-interpreted categories kept strictly separate from original_narrative. */
  ai_interpreted_categories: AiCategoryProposal[];
  version: number;
  supersedes_feedback_id: string | null;
  created_at: string;
  schema_version: string;
}

export interface VerifiedCorrection {
  id: string;
  case_id: string;
  run_id: string;
  assessment_id?: string | null;
  feedback_id?: string | null;
  title: string;
  description: string;
  approved_by: string;
  approved_at: string;
  revoked_at?: string | null;
  revoked_reason?: string | null;
  source_evidence_checked: boolean;
  status: 'approved' | 'revoked' | 'superseded';
  version: number;
  supersedes_correction_id: string | null;
  created_at: string;
  schema_version: string;
}

export interface ContextMessageSnapshot {
  message_id?: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
}

export interface EvaluationSourceRef {
  citation_number?: number;
  document_id?: string;
  title: string;
  regulation_ref?: string;
  article?: string;
  page?: number | string | null;
  sheet?: string | null;
  row?: number | string | null;
  source_format?: string;
  portal_label?: string;
  source_url?: string;
  pdf_url?: string;
  legal_path?: string;
  revision?: string;
  snippet?: string;
  is_internal?: boolean;
}

export interface TraceEvidenceItem {
  evidence_id: string;
  chunk_id?: string;
  document_id?: string;
  rank: number;
  score?: number | null;
  rerank_score?: number | null;
  title?: string;
  article?: string;
  page?: number | string | null;
  sheet?: string | null;
  row?: number | string | null;
  revision?: string;
  snippet?: string;
  is_internal?: boolean;
}

export interface MarkerEvidenceMapping {
  prompt_marker: number | null;
  answer_marker: number | null;
  evidence_id: string;
  document_id?: string;
  complete: boolean;
}

export interface EvaluationTrace {
  schema_version: string;
  capture_mode: 'explicit_opt_in';
  retrieved_hits: TraceEvidenceItem[];
  model_context_evidence: TraceEvidenceItem[];
  final_citations: EvaluationSourceRef[];
  marker_mapping: MarkerEvidenceMapping[];
  incomplete_mapping: boolean;
  truncated: boolean;
  truncation_reason?: string | null;
  max_hits_limit: number;
  max_bytes_limit: number;
  trace_bytes: number;
  hit_set_hash?: string | null;
  profile?: RuntimeProfile;
  model?: string;
  mode?: string;
  route?: string;
}

export interface RunMetadata {
  profile: ProvenancedValue<RuntimeProfile>;
  model: ProvenancedValue<string>;
  build_id: ProvenancedValue<string>;
  /** Explicit corpus version; hit_set_hash MUST NOT be substituted for this. */
  corpus_version: ProvenancedValue<string>;
  hit_set_hash?: ProvenancedValue<string | null>;
  mode: ProvenancedValue<string>;
  route: ProvenancedValue<string>;
  started_at: ProvenancedValue<string>;
  completed_at: ProvenancedValue<string>;
  ttft_ms: ProvenancedValue<number | null>;
  total_ms: ProvenancedValue<number | null>;
}

export interface AutomatedCheckItem {
  key:
    | 'expected_sources'
    | 'marker_panel_consistency'
    | 'calculator_exact'
    | 'location_metadata'
    | 'scope_disclosure'
    | 'latency_budget';
  label: string;
  status: 'pass' | 'fail' | 'na' | 'unverified';
  mandatory: boolean;
  details: string;
}

export interface AutomatedCheckSummary {
  checked_at: string;
  overall_mechanical_status: 'pass' | 'fail' | 'partial';
  checks: AutomatedCheckItem[];
  awaiting_evaluator_assessment: boolean;
}

export interface EvaluationRun {
  id: string;
  case_id: string;
  run_number: number;
  origin: RunOrigin;
  request_id: string | null;
  turn_id: string | null;
  room_id: string | null;
  terminal_status: TerminalStatus;
  terminal_error?: string | null;
  exact_question: string;
  selected_context: ContextMessageSnapshot[];
  final_answer: string;
  sources: EvaluationSourceRef[];
  evaluation_trace: EvaluationTrace | null;
  evidence_completeness: EvidenceCompleteness;
  metadata: RunMetadata;
  automated_checks?: AutomatedCheckSummary | null;
  created_at: string;
  schema_version: string;
  rubric_version: string;
}

export type CurationCollection =
  | 'verified_reference'
  | 'failure_case'
  | 'preference_pair'
  | 'regression_suite';

export interface CurationApprovalEvent {
  id: string;
  collection: CurationCollection;
  action: 'approved' | 'revoked' | 'updated';
  actor: string;
  timestamp: string;
  source_verified: boolean;
  run_id?: string | null;
  preferred_run_id?: string | null;
  rejected_run_id?: string | null;
  reason: string;
}

export interface CaseCurationState {
  collections: CurationCollection[];
  reference_run_id?: string | null;
  preference_pair?: {
    preferred_run_id: string;
    rejected_run_id: string;
  } | null;
  approval_history: CurationApprovalEvent[];
}

export interface ExpectedCalculatorCheck {
  pokok?: string;
  denda?: string;
  total?: string;
  unit?: string;
}

export interface EvaluationCase {
  id: string;
  title: string;
  objective: string;
  question: string;
  theme: string;
  task_type: TaskType;
  origin: CaseOrigin;
  success_criteria: string[];
  expected_sources?: string[];
  expected_calculator?: ExpectedCalculatorCheck | null;
  requires_partial_disclosure?: boolean;
  tags: string[];
  curation: CaseCurationState;
  revision: number;
  created_at: string;
  updated_at: string;
  schema_version: string;
}

export interface RunComparisonRecord {
  id: string;
  case_id: string;
  baseline_run_id: string;
  candidate_run_id: string;
  notes?: string;
  created_at: string;
  schema_version: string;
}

export interface QualityWorkspaceBundle {
  bundle_type: 'jst_quality_backup';
  schema_version: string;
  rubric_version: string;
  exported_at: string;
  workspace_key: string;
  user_key: string;
  cases: EvaluationCase[];
  runs: EvaluationRun[];
  assessments: EvaluatorAssessment[];
  feedbacks: HumanFeedback[];
  corrections: VerifiedCorrection[];
  comparisons: RunComparisonRecord[];
}
