import {
  AuditVerdict,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  EvaluatorId,
  HumanFeedback,
  RubricDimensionKey,
} from '../types/responseQuality';
import {
  computeDimensionCoverage,
  evaluateVerdictGuardrails,
  QUALITY_RUBRIC_V1,
} from './qualityRubric';
import { compareEffectiveRunContexts } from './qualityContext';

export interface ComparabilityResult {
  comparable: boolean;
  reasons: string[];
  build_label: {
    baseline: string;
    candidate: string;
    changed: boolean;
  };
}

export function checkRunComparability(
  baseline: EvaluationRun,
  candidate: EvaluationRun,
  baselineAssessment?: EvaluatorAssessment | null,
  candidateAssessment?: EvaluatorAssessment | null,
  caseItem?: Pick<EvaluationCase, 'task_type' | 'theme'> | null,
): ComparabilityResult {
  const reasons: string[] = [];

  if (baseline.case_id !== candidate.case_id) {
    reasons.push('Kasus berbeda (case_id tidak sama).');
  }
  if (baseline.terminal_status !== 'done' || candidate.terminal_status !== 'done') {
    reasons.push(
      `Status terminal tidak selesai (${baseline.terminal_status} vs ${candidate.terminal_status}); tidak dapat menghasilkan kesimpulan perbandingan otomatis.`,
    );
  }
  if (baseline.exact_question.trim() !== candidate.exact_question.trim()) {
    reasons.push('Pertanyaan tidak identik.');
  }
  const ctxCmp = compareEffectiveRunContexts(baseline, candidate, caseItem);
  if (!ctxCmp.comparable) {
    reasons.push(...ctxCmp.reasons);
  }

  const baseProfile = baseline.metadata.profile.value;
  const candProfile = candidate.metadata.profile.value;
  if (baseProfile === 'unknown' || candProfile === 'unknown') {
    reasons.push('Metadata profil runtime tidak lengkap (unknown).');
  } else if (baseProfile !== candProfile) {
    reasons.push(`Profil berbeda (${baseProfile} vs ${candProfile}).`);
  }

  const baseModel = baseline.metadata.model.value;
  const candModel = candidate.metadata.model.value;
  if (baseModel === 'unknown' || candModel === 'unknown') {
    reasons.push('Metadata model tidak lengkap (unknown).');
  } else if (baseModel !== candModel) {
    reasons.push(`Model berbeda (${baseModel} vs ${candModel}).`);
  }

  const baseCorpus = baseline.metadata.corpus_version.value;
  const candCorpus = candidate.metadata.corpus_version.value;
  if (baseCorpus === 'unknown' || candCorpus === 'unknown') {
    reasons.push('Versi korpus hilang (unknown); hash hit tidak dapat menggantikan versi korpus.');
  } else if (baseCorpus !== candCorpus) {
    reasons.push(`Versi korpus berbeda (${baseCorpus} vs ${candCorpus}).`);
  }

  const baseMode = baseline.metadata.mode.value;
  const candMode = candidate.metadata.mode.value;
  if (baseMode !== candMode) {
    reasons.push(`Mode berbeda (${baseMode} vs ${candMode}).`);
  }

  const baseRubric = baselineAssessment?.rubric_version || baseline.rubric_version;
  const candRubric = candidateAssessment?.rubric_version || candidate.rubric_version;
  if (baseRubric !== candRubric) {
    reasons.push(`Versi rubrik berbeda (${baseRubric} vs ${candRubric}).`);
  }

  if (
    baselineAssessment &&
    candidateAssessment &&
    baselineAssessment.evaluator_id !== candidateAssessment.evaluator_id
  ) {
    reasons.push(
      `Evaluator berbeda (${baselineAssessment.evaluator_label} vs ${candidateAssessment.evaluator_label}).`,
    );
  }

  if (baseline.origin === 'historical_import' || candidate.origin === 'historical_import') {
    reasons.push('Data impor historis tidak sebanding secara otomatis dengan putaran baru.');
  }

  const baseBuild = baseline.metadata.build_id.value || 'unknown';
  const candBuild = candidate.metadata.build_id.value || 'unknown';

  return {
    comparable: reasons.length === 0,
    reasons,
    build_label: {
      baseline: baseBuild,
      candidate: candBuild,
      changed: baseBuild !== candBuild,
    },
  };
}

export interface DimensionDeltaRow {
  dimension: RubricDimensionKey;
  label_id: string;
  baseline_score: number | null;
  baseline_status: string;
  candidate_score: number | null;
  candidate_status: string;
  delta: number | null;
}

export interface CitationAndNumberDiff {
  baseline_citations: string[];
  candidate_citations: string[];
  added_citations: string[];
  removed_citations: string[];
  baseline_numbers: string[];
  candidate_numbers: string[];
  numbers_changed: boolean;
}

export interface RunComparisonAnalysis {
  comparability: ComparabilityResult;
  evaluator_id: EvaluatorId | null;
  baseline_verdict: AuditVerdict | 'AWAITING_EVALUATOR';
  candidate_verdict: AuditVerdict | 'AWAITING_EVALUATOR';
  baseline_pass_blocked: boolean;
  candidate_pass_blocked: boolean;
  /** Null when runs are NOT comparable — never emits automatic delta on apples-to-oranges runs. */
  dimension_deltas: DimensionDeltaRow[] | null;
  is_regression: boolean;
  regression_reasons: string[];
  score_drop_signals: Array<{ dimension: RubricDimensionKey; delta: number }>;
  citation_number_diff: CitationAndNumberDiff;
}

function latestAssessmentForEvaluator(
  assessments: EvaluatorAssessment[],
  evaluatorId: EvaluatorId,
): EvaluatorAssessment | null {
  const list = assessments
    .filter((a) => a.evaluator_id === evaluatorId)
    .sort((a, b) => b.version - a.version);
  return list[0] ?? null;
}

function extractNumbers(text: string): string[] {
  const matches = text.match(/\b\d+(?:[.,]\d+)*%?/g) || [];
  return [...new Set(matches)];
}

function citationLabels(run: EvaluationRun): string[] {
  return (run.sources || []).map(
    (s, i) => `[${s.citation_number ?? i + 1}] ${s.title}${s.article ? ` (${s.article})` : ''}`,
  );
}

/**
 * Compares two runs fairly for a given evaluator (or mechanical checks when awaiting evaluator).
 */
export function compareRuns(
  baseline: EvaluationRun,
  candidate: EvaluationRun,
  baselineAssessments: EvaluatorAssessment[],
  candidateAssessments: EvaluatorAssessment[],
  evaluatorId?: EvaluatorId,
  caseItem?: Pick<EvaluationCase, 'task_type' | 'theme'> | null,
): RunComparisonAnalysis {
  const chosenEval: EvaluatorId | null =
    evaluatorId ??
    baselineAssessments[0]?.evaluator_id ??
    candidateAssessments[0]?.evaluator_id ??
    null;

  const baseAsmt = chosenEval ? latestAssessmentForEvaluator(baselineAssessments, chosenEval) : null;
  const candAsmt = chosenEval ? latestAssessmentForEvaluator(candidateAssessments, chosenEval) : null;

  const comparability = checkRunComparability(baseline, candidate, baseAsmt, candAsmt, caseItem);

  const baseGuard = baseAsmt ? evaluateVerdictGuardrails(baseAsmt) : null;
  const candGuard = candAsmt ? evaluateVerdictGuardrails(candAsmt) : null;

  const baselineVerdict: AuditVerdict | 'AWAITING_EVALUATOR' = baseGuard
    ? baseGuard.effective_verdict
    : 'AWAITING_EVALUATOR';
  const candidateVerdict: AuditVerdict | 'AWAITING_EVALUATOR' = candGuard
    ? candGuard.effective_verdict
    : 'AWAITING_EVALUATOR';

  let dimensionDeltas: DimensionDeltaRow[] | null = null;
  const scoreDropSignals: Array<{ dimension: RubricDimensionKey; delta: number }> = [];

  if (comparability.comparable && baseAsmt && candAsmt) {
    dimensionDeltas = QUALITY_RUBRIC_V1.map((dim) => {
      const b = baseAsmt.dimension_scores[dim.key];
      const c = candAsmt.dimension_scores[dim.key];
      const bScored = b?.status === 'scored' && typeof b.score === 'number';
      const cScored = c?.status === 'scored' && typeof c.score === 'number';
      const delta = bScored && cScored ? Number(((c!.score as number) - (b!.score as number)).toFixed(2)) : null;
      if (delta !== null && delta < 0) {
        scoreDropSignals.push({ dimension: dim.key, delta });
      }
      return {
        dimension: dim.key,
        label_id: dim.label_id,
        baseline_score: bScored ? (b!.score as number) : null,
        baseline_status: b?.status ?? 'missing',
        candidate_score: cScored ? (c!.score as number) : null,
        candidate_status: c?.status ?? 'missing',
        delta,
      };
    });
  }

  // Regression detection: ONLY evaluated when comparability.comparable is true
  // (incomparable pairs MUST NOT produce automatic delta or regression verdicts).
  const regressionReasons: string[] = [];

  if (comparability.comparable) {
    if (baseline.automated_checks && candidate.automated_checks) {
      for (const baseCheck of baseline.automated_checks.checks) {
        if (!baseCheck.mandatory || baseCheck.status !== 'pass') continue;
        const candCheck = candidate.automated_checks.checks.find((c) => c.key === baseCheck.key);
        if (candCheck && candCheck.status === 'fail') {
          regressionReasons.push(`Pemeriksaan wajib "${baseCheck.label}" sebelumnya lulus kini gagal.`);
        }
      }
    }

    if (candGuard && candGuard.pass_blocked && (!baseGuard || !baseGuard.pass_blocked)) {
      regressionReasons.push(
        `Temuan serius terverifikasi baru muncul pada putaran kandidat: ${candGuard.reasons.join(' ')}`,
      );
    } else if (
      (baselineVerdict === 'PASS' || baselineVerdict === 'PASS WITH NOTES') &&
      candidateVerdict === 'FAIL'
    ) {
      regressionReasons.push(`Status putusan turun dari ${baselineVerdict} menjadi FAIL.`);
    }
  }

  const baseCits = citationLabels(baseline);
  const candCits = citationLabels(candidate);
  const baseCitSet = new Set(baseCits);
  const candCitSet = new Set(candCits);
  const baseNums = extractNumbers(baseline.final_answer);
  const candNums = extractNumbers(candidate.final_answer);

  return {
    comparability,
    evaluator_id: chosenEval,
    baseline_verdict: baselineVerdict,
    candidate_verdict: candidateVerdict,
    baseline_pass_blocked: Boolean(baseGuard?.pass_blocked),
    candidate_pass_blocked: Boolean(candGuard?.pass_blocked),
    dimension_deltas: dimensionDeltas,
    is_regression: regressionReasons.length > 0,
    regression_reasons: regressionReasons,
    score_drop_signals: scoreDropSignals,
    citation_number_diff: {
      baseline_citations: baseCits,
      candidate_citations: candCits,
      added_citations: candCits.filter((c) => !baseCitSet.has(c)),
      removed_citations: baseCits.filter((c) => !candCitSet.has(c)),
      baseline_numbers: baseNums,
      candidate_numbers: candNums,
      numbers_changed: JSON.stringify(baseNums) !== JSON.stringify(candNums),
    },
  };
}

export interface EvaluatorDisagreementSummary {
  has_disagreement: boolean;
  verdicts_by_evaluator: Array<{
    evaluator_id: EvaluatorId;
    evaluator_label: string;
    version: number;
    effective_verdict: AuditVerdict;
    pass_blocked: boolean;
    qualitative_average: number | null;
  }>;
  note: string;
}

export function summarizeEvaluatorDisagreement(
  assessments: EvaluatorAssessment[],
  taskType: EvaluationCase['task_type'],
): EvaluatorDisagreementSummary {
  const latestByEval = new Map<EvaluatorId, EvaluatorAssessment>();
  for (const a of assessments) {
    const prev = latestByEval.get(a.evaluator_id);
    if (!prev || a.version > prev.version) {
      latestByEval.set(a.evaluator_id, a);
    }
  }

  const rows = [...latestByEval.values()].map((a) => {
    const guard = evaluateVerdictGuardrails(a);
    const cov = computeDimensionCoverage(a.dimension_scores, taskType);
    return {
      evaluator_id: a.evaluator_id,
      evaluator_label: a.evaluator_label,
      version: a.version,
      effective_verdict: guard.effective_verdict,
      pass_blocked: guard.pass_blocked,
      qualitative_average: cov.qualitative_average,
    };
  });

  const distinctVerdicts = new Set(rows.map((r) => r.effective_verdict));
  const hasDisagreement = distinctVerdicts.size > 1;
  return {
    has_disagreement: hasDisagreement,
    verdicts_by_evaluator: rows,
    note: hasDisagreement
      ? `Terdapat perbedaan putusan antar evaluator (${[...distinctVerdicts].join(' vs ')}). Periksa bukti per klaim.`
      : rows.length > 0
        ? 'Seluruh evaluator yang menilai sepakat pada putusan saat ini.'
        : 'Menunggu penilaian evaluator.',
  };
}

export interface LatencyMetricsSummary {
  sample_size: number;
  ttft_p50_ms: number | null;
  ttft_p95_ms: number | null;
  total_p50_ms: number | null;
  total_p95_ms: number | null;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

export function computeLatencySummary(runs: EvaluationRun[]): LatencyMetricsSummary {
  const ttfts = runs
    .map((r) => r.metadata.ttft_ms.value)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const totals = runs
    .map((r) => r.metadata.total_ms.value)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  return {
    sample_size: Math.max(ttfts.length, totals.length),
    ttft_p50_ms: percentile(ttfts, 50),
    ttft_p95_ms: percentile(ttfts, 95),
    total_p50_ms: percentile(totals, 50),
    total_p95_ms: percentile(totals, 95),
  };
}

export interface QualityDashboardFilter {
  search?: string;
  profile?: string;
  model?: string;
  build_id?: string;
  theme?: string;
  origin?: string;
  verdict?: string;
  from_date?: string;
  to_date?: string;
}

export function filterQualityCases(
  cases: EvaluationCase[],
  runs: EvaluationRun[],
  assessments: EvaluatorAssessment[],
  feedbacks: HumanFeedback[],
  filter: QualityDashboardFilter,
): EvaluationCase[] {
  const q = (filter.search || '').trim().toLowerCase();
  return cases.filter((c) => {
    if (filter.theme && filter.theme !== 'ALL' && c.theme !== filter.theme) return false;
    if (filter.origin && filter.origin !== 'ALL' && c.origin !== filter.origin) return false;

    const caseRuns = runs.filter((r) => r.case_id === c.id);
    if (filter.profile && filter.profile !== 'ALL') {
      if (!caseRuns.some((r) => r.metadata.profile.value === filter.profile)) return false;
    }
    if (filter.model && filter.model !== 'ALL') {
      if (!caseRuns.some((r) => r.metadata.model.value === filter.model)) return false;
    }
    if (filter.build_id && filter.build_id !== 'ALL') {
      if (!caseRuns.some((r) => r.metadata.build_id.value === filter.build_id)) return false;
    }
    if (filter.from_date || filter.to_date) {
      const fromTs = filter.from_date ? Date.parse(`${filter.from_date}T00:00:00.000Z`) : null;
      const toTs = filter.to_date ? Date.parse(`${filter.to_date}T23:59:59.999Z`) : null;
      const candidateTimestamps = [
        c.created_at,
        ...caseRuns.map((r) => r.created_at),
      ]
        .map((ts) => Date.parse(ts))
        .filter((n) => Number.isFinite(n));
      const inRange = candidateTimestamps.some((ts) => {
        if (fromTs !== null && Number.isFinite(fromTs) && ts < fromTs) return false;
        if (toTs !== null && Number.isFinite(toTs) && ts > toTs) return false;
        return true;
      });
      if (!inRange) return false;
    }
    if (filter.verdict && filter.verdict !== 'ALL') {
      const caseAsmts = assessments.filter((a) => a.case_id === c.id);
      if (filter.verdict === 'AWAITING') {
        if (caseAsmts.length > 0) return false;
      } else if (!caseAsmts.some((a) => evaluateVerdictGuardrails(a).effective_verdict === filter.verdict)) {
        return false;
      }
    }
    if (q) {
      const caseFbs = feedbacks.filter((f) => f.case_id === c.id);
      const haystack = [
        c.title,
        c.question,
        c.theme,
        ...c.tags,
        ...caseFbs.map((f) => f.original_narrative),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}
