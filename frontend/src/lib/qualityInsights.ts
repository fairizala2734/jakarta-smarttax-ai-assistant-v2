import {
  CurationApprovalEvent,
  CurationCollection,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  FailureStage,
  HumanFeedback,
} from '../types/responseQuality';
import { createStableQualityId, evaluateVerdictGuardrails } from './qualityRubric';

export const FAILURE_STAGE_LABELS: Record<FailureStage, string> = {
  extraction_ingest: 'Ekstraksi / Ingest',
  corpus_coverage: 'Cakupan Korpus',
  retrieval: 'Retrieval',
  reranking: 'Reranking',
  context_selection: 'Pemilihan Konteks',
  synthesis: 'Sintesis Jawaban',
  citation: 'Sitasi & Marker',
  calculator: 'Kalkulator Deterministik',
  transport: 'Transport / Stream',
  uncertain: 'Tahap Belum Dapat Dipastikan',
};

const STAGE_IMPACT_WEIGHT: Record<FailureStage, number> = {
  calculator: 5,
  citation: 4,
  synthesis: 4,
  corpus_coverage: 4,
  extraction_ingest: 4,
  retrieval: 3,
  reranking: 3,
  context_selection: 3,
  transport: 3,
  uncertain: 1,
};

const STAGE_ACTION_TEMPLATES: Record<FailureStage, string> = {
  extraction_ingest: 'Periksa hasil ekstraksi teks/tabel dan kelengkapan halaman pada tahap ingest sumber terkait.',
  corpus_coverage: 'Verifikasi kelengkapan dokumen/BAB pada korpus resmi dan pastikan pengungkapan cakupan parsial jelas.',
  retrieval: 'Tinjau query hybrid search, cakupan lintas-BAB, dan representasi potongan yang terambil.',
  reranking: 'Periksa apakah bukti relevan terbuang pada tahap ONNX reranking di profil terkait.',
  context_selection: 'Evaluasi pemangkasan konteks model dan urutan potongan yang dikirim ke LLM.',
  synthesis: 'Perbaiki ketepatan sintesis syarat, pengecualian, serta penanganan konflik tabel–narasi.',
  citation: 'Audit pemetaan marker [n] terhadap Panel Sumber dan verifikasi setiap referensi klaim.',
  calculator: 'Verifikasi parser skenario dan hasil eksak Decimal pada kalkulator pajak.',
  transport: 'Periksa kestabilan NDJSON stream, timeout, dan penanganan terminal akhir.',
  uncertain: 'Tambahkan bukti retrieval atau tinjauan evaluator sebelum menentukan perbaikan pipeline.',
};

export interface FailurePatternGroup {
  stage: FailureStage;
  stage_label: string;
  unique_case_count: number;
  denominator_cases: number;
  unique_case_ids: string[];
  run_ids: string[];
  evidence_refs: string[];
  confidence: 'high' | 'medium' | 'low';
  uncertain: boolean;
}

export interface ActionRecommendation {
  id: string;
  stage: FailureStage;
  stage_label: string;
  priority_score: number;
  action_summary: string;
  unique_case_count: number;
  denominator_cases: number;
  confidence: 'high' | 'medium' | 'low';
  traceable_case_ids: string[];
  traceable_run_ids: string[];
  traceable_evidence_refs: string[];
}

function deduplicateLatestAssessments(assessments: EvaluatorAssessment[]): EvaluatorAssessment[] {
  const map = new Map<string, EvaluatorAssessment>();
  for (const a of assessments) {
    const key = `${a.run_id}::${a.evaluator_id}`;
    const prev = map.get(key);
    if (!prev || a.version > prev.version) {
      map.set(key, a);
    }
  }
  return [...map.values()];
}

function inferStageFromConflictType(conflictType: string): FailureStage {
  switch (conflictType) {
    case 'fabricated_citation':
      return 'citation';
    case 'numeric_mismatch':
    case 'unit_mismatch':
      return 'calculator';
    case 'narrative_table_conflict':
    case 'condition_omission':
    case 'legal_substance_error':
    case 'hallucination':
      return 'synthesis';
    case 'scope_misleading':
      return 'corpus_coverage';
    default:
      return 'uncertain';
  }
}

/**
 * Groups failures across canonical pipeline stages by unique case count,
 * deduplicating evaluator revisions so revising an assessment never double-counts.
 */
export function analyzeFailurePatterns(
  cases: EvaluationCase[],
  runs: EvaluationRun[],
  assessments: EvaluatorAssessment[],
  feedbacks: HumanFeedback[] = [],
): FailurePatternGroup[] {
  const latestAssessments = deduplicateLatestAssessments(assessments);
  const evaluatedCaseIds = new Set<string>([
    ...latestAssessments.map((a) => a.case_id),
    ...runs.filter((r) => r.terminal_status !== 'done' && r.terminal_status !== 'historical_unverified').map((r) => r.case_id),
  ]);
  const denominator = Math.max(evaluatedCaseIds.size, cases.length > 0 ? evaluatedCaseIds.size : 0);

  const buckets = new Map<
    FailureStage,
    {
      caseIds: Set<string>;
      runIds: Set<string>;
      evidenceRefs: Set<string>;
      hasVerified: boolean;
      hasProvenFinding: boolean;
    }
  >();

  const addSignal = (
    stage: FailureStage,
    caseId: string,
    runId: string,
    refs: string[],
    verified: boolean,
    proven: boolean,
  ) => {
    let bucket = buckets.get(stage);
    if (!bucket) {
      bucket = {
        caseIds: new Set(),
        runIds: new Set(),
        evidenceRefs: new Set(),
        hasVerified: false,
        hasProvenFinding: false,
      };
      buckets.set(stage, bucket);
    }
    bucket.caseIds.add(caseId);
    bucket.runIds.add(runId);
    for (const r of refs) {
      if (r && r.trim()) bucket.evidenceRefs.add(r.trim());
    }
    if (verified) bucket.hasVerified = true;
    if (proven) bucket.hasProvenFinding = true;
  };

  // 1. Transport failures from runs
  for (const run of runs) {
    if (
      run.terminal_status === 'error' ||
      run.terminal_status === 'timeout' ||
      run.terminal_status === 'incomplete_eof'
    ) {
      addSignal(
        'transport',
        run.case_id,
        run.id,
        [run.terminal_error || run.terminal_status],
        true,
        true,
      );
    }
  }

  // 2. Deduplicated assessments
  for (const asmt of latestAssessments) {
    const guard = evaluateVerdictGuardrails(asmt);
    const isFailure =
      guard.effective_verdict === 'FAIL' ||
      guard.pass_blocked ||
      asmt.blocked_by_incomplete_corpus ||
      asmt.claim_findings.length > 0;

    if (!isFailure) continue;

    let recordedAnyStage = false;

    if (asmt.blocked_by_incomplete_corpus) {
      const hasVerifiedCorpusDiagnosis = (asmt.verified_diagnoses || []).some(
        (d) => d.stage === 'corpus_coverage' && d.verified === true,
      );
      // Do NOT treat unverified AI evaluator claims as verified (`high` confidence).
      addSignal(
        'corpus_coverage',
        asmt.case_id,
        asmt.run_id,
        [asmt.id],
        hasVerifiedCorpusDiagnosis,
        false,
      );
      recordedAnyStage = true;
    }

    for (const diag of asmt.verified_diagnoses || []) {
      const isVerified = diag.verified === true;
      addSignal(diag.stage, asmt.case_id, asmt.run_id, diag.evidence_refs, isVerified, isVerified);
      recordedAnyStage = true;
    }

    for (const finding of asmt.claim_findings || []) {
      const stage = inferStageFromConflictType(finding.conflict_type);
      addSignal(
        stage,
        asmt.case_id,
        asmt.run_id,
        finding.evidence_location ? [finding.evidence_location] : [finding.id],
        false,
        finding.verification_status === 'proven',
      );
      recordedAnyStage = true;
    }

    for (const hyp of asmt.root_cause_hypotheses || []) {
      addSignal(hyp.stage, asmt.case_id, asmt.run_id, hyp.evidence_refs, false, false);
      recordedAnyStage = true;
    }

    if (!recordedAnyStage) {
      addSignal('uncertain', asmt.case_id, asmt.run_id, [asmt.id], false, false);
    }
  }

  // 3. Accepted/corrected human feedback category signals (never auto-inferred from raw text)
  for (const fb of feedbacks) {
    for (const cat of fb.ai_interpreted_categories || []) {
      if ((cat.status === 'accepted' || cat.status === 'corrected') && cat.stage) {
        addSignal(cat.stage, fb.case_id, fb.run_id, [fb.id], false, true);
      }
    }
  }

  const results: FailurePatternGroup[] = [];
  for (const [stage, bucket] of buckets.entries()) {
    const confidence: 'high' | 'medium' | 'low' =
      stage === 'uncertain'
        ? 'low'
        : bucket.hasVerified
          ? 'high'
          : bucket.hasProvenFinding
            ? 'medium'
            : 'low';
    results.push({
      stage,
      stage_label: FAILURE_STAGE_LABELS[stage],
      unique_case_count: bucket.caseIds.size,
      denominator_cases: denominator,
      unique_case_ids: [...bucket.caseIds],
      run_ids: [...bucket.runIds],
      evidence_refs: [...bucket.evidenceRefs],
      confidence,
      uncertain: stage === 'uncertain',
    });
  }

  return results.sort(
    (a, b) =>
      b.unique_case_count * STAGE_IMPACT_WEIGHT[b.stage] -
        a.unique_case_count * STAGE_IMPACT_WEIGHT[a.stage] ||
      b.unique_case_count - a.unique_case_count,
  );
}

export function buildActionRecommendations(patterns: FailurePatternGroup[]): ActionRecommendation[] {
  return patterns.map((p, idx) => ({
    id: `rec_${p.stage}_${idx + 1}`,
    stage: p.stage,
    stage_label: p.stage_label,
    priority_score: p.unique_case_count * STAGE_IMPACT_WEIGHT[p.stage],
    action_summary: STAGE_ACTION_TEMPLATES[p.stage],
    unique_case_count: p.unique_case_count,
    denominator_cases: p.denominator_cases,
    confidence: p.confidence,
    traceable_case_ids: p.unique_case_ids,
    traceable_run_ids: p.run_ids,
    traceable_evidence_refs: p.evidence_refs,
  }));
}

export interface CurationDecisionInput {
  caseItem: EvaluationCase;
  collection: CurationCollection;
  actor: string;
  sourceVerified: boolean;
  reason: string;
  run?: EvaluationRun | null;
  preferredRunId?: string | null;
  rejectedRunId?: string | null;
}

/**
 * Manually approves a case into one of the 4 curated learning collections.
 * Rejects automatic/unverified promotion to `verified_reference`.
 */
export function approveCaseForCollection(input: CurationDecisionInput): EvaluationCase {
  if (!input.actor || !input.actor.trim()) {
    throw new Error('Identitas pengguna penyetuju wajib diisi (tidak ada promosi otomatis).');
  }
  if (!input.reason || !input.reason.trim()) {
    throw new Error('Alasan persetujuan kurasi wajib diisi.');
  }

  if (input.collection === 'verified_reference') {
    if (!input.sourceVerified) {
      throw new Error(
        'Jawaban acuan terverifikasi hanya dapat disetujui setelah pengguna memeriksa sumber secara eksplisit.',
      );
    }
    if (!input.run || input.run.terminal_status !== 'done' || input.run.origin === 'historical_import') {
      throw new Error(
        'Data belum terverifikasi atau impor historis tidak dapat langsung menjadi jawaban acuan terverifikasi.',
      );
    }
  }

  if (input.collection === 'preference_pair') {
    if (!input.preferredRunId || !input.rejectedRunId || input.preferredRunId === input.rejectedRunId) {
      throw new Error('Pasangan preferensi memerlukan dua ID putaran berbeda (preferred & rejected).');
    }
  }

  const nowIso = new Date().toISOString();
  const prevCuration = input.caseItem.curation || {
    collections: [],
    reference_run_id: null,
    preference_pair: null,
    approval_history: [],
  };

  const alreadyMember = prevCuration.collections.includes(input.collection);
  const nextCollections: CurationCollection[] = alreadyMember
    ? [...prevCuration.collections]
    : [...prevCuration.collections, input.collection];

  const event: CurationApprovalEvent = {
    id: createStableQualityId('cur'),
    collection: input.collection,
    action: alreadyMember ? 'updated' : 'approved',
    actor: input.actor.trim(),
    timestamp: nowIso,
    source_verified: input.sourceVerified,
    run_id: input.run?.id ?? null,
    preferred_run_id: input.preferredRunId ?? null,
    rejected_run_id: input.rejectedRunId ?? null,
    reason: input.reason.trim(),
  };

  return {
    ...input.caseItem,
    curation: {
      collections: nextCollections,
      reference_run_id:
        input.collection === 'verified_reference'
          ? input.run?.id ?? prevCuration.reference_run_id ?? null
          : prevCuration.reference_run_id ?? null,
      preference_pair:
        input.collection === 'preference_pair' && input.preferredRunId && input.rejectedRunId
          ? { preferred_run_id: input.preferredRunId, rejected_run_id: input.rejectedRunId }
          : prevCuration.preference_pair ?? null,
      approval_history: [...prevCuration.approval_history, event],
    },
    updated_at: nowIso,
  };
}

/**
 * Revokes a case from a curated collection while keeping immutable audit trail.
 */
export function revokeCaseFromCollection(params: {
  caseItem: EvaluationCase;
  collection: CurationCollection;
  actor: string;
  reason: string;
}): EvaluationCase {
  if (!params.actor || !params.actor.trim()) {
    throw new Error('Identitas pengguna pencabut wajib diisi.');
  }
  const nowIso = new Date().toISOString();
  const prevCuration = params.caseItem.curation || {
    collections: [],
    reference_run_id: null,
    preference_pair: null,
    approval_history: [],
  };

  const event: CurationApprovalEvent = {
    id: createStableQualityId('cur'),
    collection: params.collection,
    action: 'revoked',
    actor: params.actor.trim(),
    timestamp: nowIso,
    source_verified: false,
    reason: params.reason.trim() || 'Dicabut oleh pengguna.',
  };

  return {
    ...params.caseItem,
    curation: {
      collections: prevCuration.collections.filter((c) => c !== params.collection),
      reference_run_id:
        params.collection === 'verified_reference' ? null : prevCuration.reference_run_id ?? null,
      preference_pair:
        params.collection === 'preference_pair' ? null : prevCuration.preference_pair ?? null,
      approval_history: [...prevCuration.approval_history, event],
    },
    updated_at: nowIso,
  };
}

export function listCasesByCuratedCollection(
  cases: EvaluationCase[],
): Record<CurationCollection, EvaluationCase[]> {
  const grouped: Record<CurationCollection, EvaluationCase[]> = {
    verified_reference: [],
    failure_case: [],
    preference_pair: [],
    regression_suite: [],
  };
  for (const c of cases) {
    for (const col of c.curation?.collections || []) {
      if (grouped[col]) {
        grouped[col].push(c);
      }
    }
  }
  return grouped;
}
