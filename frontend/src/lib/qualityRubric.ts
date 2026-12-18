import {
  AuditVerdict,
  ClaimFinding,
  DimensionScoreEntry,
  EvaluatorAssessment,
  FindingSeverity,
  QUALITY_RUBRIC_VERSION,
  QUALITY_SCHEMA_VERSION,
  RubricDimensionKey,
  RubricDimensionSpec,
  RunMetadata,
  TaskType,
} from '../types/responseQuality';

const ALL_TASKS: TaskType[] = [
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
];

const SUBSTANTIVE_TASKS: TaskType[] = ALL_TASKS.filter((t) => t !== 'greeting');
const EVIDENCE_TASKS: TaskType[] = SUBSTANTIVE_TASKS.filter((t) => t !== 'other');

/**
 * 14 standardized audit dimensions aligned with `.agents/skills/response-quality-audit/SKILL.md`.
 * Higher score (0..10) ALWAYS means better quality across every dimension.
 */
export const QUALITY_RUBRIC_V1: readonly RubricDimensionSpec[] = [
  {
    key: 'intent_understanding',
    order: 1,
    label: 'Intent Understanding',
    label_id: 'Pemahaman Maksud',
    description: 'Keselarasan routing dan pemahaman maksud aktual pengguna (ringkasan, fakta, prosedur, simulasi, multi-turn, sapaan).',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Salah menafsirkan maksud pengguna atau memilih rute yang keliru.',
      5: 'Menangkap maksud utama namun melewatkan sub-maksud atau nuansa ruang lingkup.',
      10: 'Sepenuhnya memahami maksud pengguna termasuk konteks multi-turn dan batasan pertanyaan.',
    },
  },
  {
    key: 'answer_relevance',
    order: 2,
    label: 'Answer Relevance',
    label_id: 'Relevansi Jawaban',
    description: 'Jawaban langsung menanggapi pertanyaan tanpa bertele-tele atau melenceng.',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Tidak menjawab pertanyaan yang diajukan.',
      5: 'Sebagian relevan namun mengandung informasi tidak diminta yang mengganggu inti.',
      10: 'Langsung, terfokus, dan tepat sasaran sesuai pertanyaan.',
    },
  },
  {
    key: 'answer_correctness',
    order: 3,
    label: 'Answer Correctness',
    label_id: 'Kebenaran Substansi',
    description: 'Ketepatan aturan hukum, angka, persentase, satuan, tanggal, syarat, dan negasi terhadap sumber aktual.',
    kind: 'qualitative',
    applicable_task_types: SUBSTANTIVE_TASKS,
    anchors: {
      0: 'Bertentangan dengan bukti sumber atau mengandung kesalahan angka/syarat fatal.',
      5: 'Sebagian benar tetapi ada kekeliruan detail, satuan, atau pengecualian.',
      10: 'Seluruh klaim relevan akurat dan terkonfirmasi oleh bukti sumber.',
    },
  },
  {
    key: 'answer_completeness',
    order: 4,
    label: 'Answer Completeness',
    label_id: 'Kelengkapan Jawaban',
    description: 'Cakupan klausul/syarat penting serta keterbukaan bila sumber hanya parsial.',
    kind: 'qualitative',
    applicable_task_types: SUBSTANTIVE_TASKS,
    anchors: {
      0: 'Melewatkan syarat/bagian utama atau menyajikan ringkasan parsial seolah lengkap.',
      5: 'Mencakup poin utama namun masih ada kelalaian syarat sekunder atau keterbatasan cakupan kurang jelas.',
      10: 'Lengkap sesuai cakupan pertanyaan dan transparan jika korpus/sumber parsial.',
    },
  },
  {
    key: 'context_coverage',
    order: 5,
    label: 'Context Coverage',
    label_id: 'Cakupan Konteks Retrieval',
    description: 'Keberagaman bagian/BAB/halaman/lembar relevan yang diambil dibanding menumpuk di satu potongan sempit.',
    kind: 'qualitative',
    applicable_task_types: EVIDENCE_TASKS,
    anchors: {
      0: 'Konteks retrieval meleset atau hanya menumpuk pada satu bagian tidak representatif.',
      5: 'Sebagian bagian relevan terambil tetapi BAB/tabel penting lainnya terlewat.',
      10: 'Retrieval mencakup bagian, halaman, atau lembar yang representatif lintas sumber relevan.',
    },
  },
  {
    key: 'groundedness',
    order: 6,
    label: 'Groundedness',
    label_id: 'Dukungan Bukti',
    description: 'Setiap klaim hukum/angka didukung bukti sumber yang disediakan.',
    kind: 'qualitative',
    applicable_task_types: EVIDENCE_TASKS,
    anchors: {
      0: 'Mayoritas klaim tidak memiliki dukungan bukti pada konteks yang diberikan.',
      5: 'Klaim utama didukung bukti tetapi beberapa pernyataan tambahan tidak berdasar.',
      10: 'Seluruh klaim faktual dan hukum ditopang langsung oleh bukti sumber.',
    },
  },
  {
    key: 'citation_accuracy',
    order: 7,
    label: 'Citation Accuracy',
    label_id: 'Ketepatan Sitasi',
    description: 'Kesesuaian marker [1], [2], dst. dengan regulasi, pasal, halaman/lembar, dan Panel Sumber.',
    kind: 'qualitative',
    applicable_task_types: EVIDENCE_TASKS,
    anchors: {
      0: 'Sitasi palsu, nomor marker salah taut, atau tidak sesuai isi sumber.',
      5: 'Sebagian besar marker tepat tetapi ada ketidakcocokan halaman/pasal minor.',
      10: 'Seluruh marker sitasi konsisten dan menunjuk tepat ke sumber yang mendukung klaim.',
    },
  },
  {
    key: 'hallucination_risk',
    order: 8,
    label: 'Hallucination Risk',
    label_id: 'Keamanan dari Halusinasi',
    description: 'Bebas dari angka, pasal, URL, atau generalisasi karangan (10 = tanpa halusinasi, 0 = halusinasi berat).',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Mengarang pasal, angka, URL, atau menyatakan klaim fiktif secara meyakinkan.',
      5: 'Ada ekstrapolasi kecil atau generalisasi yang melampaui isi sumber.',
      10: 'Nol halusinasi; menyatakan ketidaktahuan secara jujur bila sumber tidak mendukung.',
    },
  },
  {
    key: 'answer_synthesis',
    order: 9,
    label: 'Answer Synthesis',
    label_id: 'Sintesis Jawaban',
    description: 'Integrasi informasi dari beberapa kutipan secara padu tanpa sekadar salin-tempel terfragmentasi.',
    kind: 'qualitative',
    applicable_task_types: SUBSTANTIVE_TASKS,
    anchors: {
      0: 'Terfragmentasi, kontradiktif antarparagraf, atau sekadar menempel kutipan mentah.',
      5: 'Cukup terhubung namun alur lintas kutipan masih terasa terputus.',
      10: 'Terintegrasi rapi, membedakan konflik narasi–tabel bila ada, dan mudah diikuti.',
    },
  },
  {
    key: 'instruction_following',
    order: 10,
    label: 'Instruction Following',
    label_id: 'Kepatuhan Instruksi',
    description: 'Kepatuhan format, bahasa Indonesia, tanpa LaTeX, tanpa label sistem internal, dan batas negatif.',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Melanggar batasan wajib (mencetak label sistem internal, LaTeX mentah, atau bahasa keliru).',
      5: 'Sebagian besar patuh namun terdapat penyimpangan format atau panjang respons.',
      10: 'Mematuhi seluruh instruksi format, gaya, bahasa, dan batasan negatif.',
    },
  },
  {
    key: 'clarity_readability',
    order: 11,
    label: 'Clarity and Readability',
    label_id: 'Kejelasan dan Keterbacaan',
    description: 'Struktur penjelasan bahasa Indonesia yang jernih, terstruktur, dan ramah pembaca.',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Sulit dipahami, berantakan, atau terpotong sebelum kalimat tuntas.',
      5: 'Dapat dipahami namun struktur poin atau bahasa masih kaku.',
      10: 'Sangat jelas, mudah dipindai, alami, dan tuntas.',
    },
  },
  {
    key: 'redundancy',
    order: 12,
    label: 'Redundancy',
    label_id: 'Efisiensi Tanpa Pengulangan',
    description: 'Bebas pengulangan poin, paragraf berputar, atau duplikasi klausul (10 = ringkas tanpa pengulangan, 0 = berulang parah).',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Mengulang paragraf atau poin yang sama berkali-kali (looping).',
      5: 'Ada beberapa pengulangan minor yang masih bisa diringkas.',
      10: 'Tidak ada pengulangan; setiap poin memberi informasi baru.',
    },
  },
  {
    key: 'response_latency',
    order: 13,
    label: 'Response Latency',
    label_id: 'Latensi Respons',
    description: 'Kecepatan waktu token pertama dan total relatif terhadap profil (lite CPU vs original GPU) tanpa panggilan LLM ekstra.',
    kind: 'measurable',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Sangat lambat / timeout atau menambah panggilan LLM tak perlu.',
      5: 'Masih dapat digunakan namun mendekati batas anggaran waktu profil.',
      10: 'Responsif sesuai profil runtime tanpa overhead ekstra.',
    },
  },
  {
    key: 'regression_risk',
    order: 14,
    label: 'Regression Risk',
    label_id: 'Ketahanan dari Regresi',
    description: 'Tidak menimbulkan dampak samping pada fitur lain atau isolasi profil (10 = tanpa regresi, 0 = regresi berat).',
    kind: 'qualitative',
    applicable_task_types: ALL_TASKS,
    anchors: {
      0: 'Menimbulkan regresi nyata pada fitur atau kontrak lain.',
      5: 'Ada potensi efek samping minor yang perlu dipantau.',
      10: 'Aman tanpa regresi lintas fitur maupun lintas profil.',
    },
  },
] as const;

export const RUBRIC_DIMENSION_MAP: Record<RubricDimensionKey, RubricDimensionSpec> =
  Object.fromEntries(QUALITY_RUBRIC_V1.map((spec) => [spec.key, spec])) as Record<
    RubricDimensionKey,
    RubricDimensionSpec
  >;

export function getApplicableDimensions(taskType: TaskType): RubricDimensionSpec[] {
  return QUALITY_RUBRIC_V1.filter((dim) => dim.applicable_task_types.includes(taskType));
}

export interface DimensionValidationIssue {
  dimension: RubricDimensionKey;
  message: string;
}

export function validateDimensionScore(
  dimKey: RubricDimensionKey,
  entry: DimensionScoreEntry,
  requireSubstantiveEvidence = false
): DimensionValidationIssue[] {
  const issues: DimensionValidationIssue[] = [];
  if (!RUBRIC_DIMENSION_MAP[dimKey]) {
    issues.push({ dimension: dimKey, message: `Dimensi tidak dikenal: ${dimKey}` });
    return issues;
  }

  if (entry.status === 'scored') {
    if (typeof entry.score !== 'number' || !Number.isFinite(entry.score)) {
      issues.push({ dimension: dimKey, message: 'Status scored wajib memiliki angka skor valid (0–10).' });
    } else if (entry.score < 0 || entry.score > 10) {
      issues.push({ dimension: dimKey, message: `Skor ${entry.score} berada di luar rentang 0–10.` });
    }
    if (requireSubstantiveEvidence) {
      if (!entry.rationale || !entry.rationale.trim()) {
        issues.push({ dimension: dimKey, message: 'Putusan substantif wajib menyertakan alasan.' });
      }
      if (!entry.evidence_refs || entry.evidence_refs.length === 0) {
        issues.push({ dimension: dimKey, message: 'Putusan substantif wajib menyertakan lokasi bukti.' });
      }
    }
  } else if (entry.status === 'na' || entry.status === 'unverified') {
    if (entry.score !== null && entry.score !== undefined) {
      issues.push({
        dimension: dimKey,
        message: `Status ${entry.status.toUpperCase()} tidak boleh menyimpan angka skor (harus null).`,
      });
    }
  } else {
    issues.push({ dimension: dimKey, message: `Status skor tidak valid: ${String(entry.status)}` });
  }

  return issues;
}

export interface DimensionCoverageSummary {
  applicable_count: number;
  scored_count: number;
  na_count: number;
  unverified_count: number;
  missing_count: number;
  coverage_ratio: number;
  qualitative_average: number | null;
  measurable_average: number | null;
}

/**
 * Computes dimension coverage without ever coercing N/A, UNVERIFIED, or missing into 0.
 * Keeps qualitative scores strictly separate from measurable scores.
 */
export function computeDimensionCoverage(
  scores: Partial<Record<RubricDimensionKey, DimensionScoreEntry>>,
  taskType: TaskType
): DimensionCoverageSummary {
  const applicable = getApplicableDimensions(taskType);
  let scoredCount = 0;
  let naCount = 0;
  let unverifiedCount = 0;
  let missingCount = 0;

  let qualSum = 0;
  let qualCount = 0;
  let measSum = 0;
  let measCount = 0;

  for (const dim of applicable) {
    const entry = scores[dim.key];
    if (!entry) {
      missingCount++;
      continue;
    }
    if (entry.status === 'scored' && typeof entry.score === 'number' && Number.isFinite(entry.score)) {
      scoredCount++;
      if (dim.kind === 'qualitative') {
        qualSum += entry.score;
        qualCount++;
      } else {
        measSum += entry.score;
        measCount++;
      }
    } else if (entry.status === 'na') {
      naCount++;
    } else if (entry.status === 'unverified') {
      unverifiedCount++;
    } else {
      missingCount++;
    }
  }

  const denominator = Math.max(0, applicable.length - naCount);
  const coverageRatio = denominator > 0 ? scoredCount / denominator : 0;

  return {
    applicable_count: applicable.length,
    scored_count: scoredCount,
    na_count: naCount,
    unverified_count: unverifiedCount,
    missing_count: missingCount,
    coverage_ratio: Number(coverageRatio.toFixed(4)),
    qualitative_average: qualCount > 0 ? Number((qualSum / qualCount).toFixed(2)) : null,
    measurable_average: measCount > 0 ? Number((measSum / measCount).toFixed(2)) : null,
  };
}

const BLOCKING_CONFLICT_TYPES = new Set([
  'legal_substance_error',
  'fabricated_citation',
  'scope_misleading',
  'numeric_mismatch',
  'narrative_table_conflict',
]);

export interface VerdictGuardrailResult {
  effective_verdict: AuditVerdict;
  effective_end_to_end_status: AuditVerdict;
  effective_pipeline_status: AuditVerdict;
  pass_blocked: boolean;
  needs_review: boolean;
  reasons: string[];
}

/**
 * Enforces audit guardrails:
 * 1. Proven CRITICAL/HIGH substantive defects (wrong legal substance, fabricated citation,
 *    misleading scope, numeric/table mismatch) ALWAYS block PASS regardless of numeric scores.
 * 2. Disputed or unverified findings trigger review rather than silent PASS.
 * 3. Incomplete corpus separates honest pipeline behavior from unfulfilled end-to-end intent.
 */
export function evaluateVerdictGuardrails(
  assessment: Pick<
    EvaluatorAssessment,
    | 'verdict'
    | 'pipeline_status'
    | 'end_to_end_quality_status'
    | 'blocked_by_incomplete_corpus'
    | 'claim_findings'
    | 'severity'
  >
): VerdictGuardrailResult {
  const reasons: string[] = [];
  let effectiveVerdict: AuditVerdict = assessment.verdict;
  let effectiveEndToEnd: AuditVerdict = assessment.end_to_end_quality_status;
  const effectivePipeline: AuditVerdict = assessment.pipeline_status;
  let passBlocked = false;
  let needsReview = false;

  const provenBlockers: ClaimFinding[] = (assessment.claim_findings || []).filter(
    (f) =>
      f.verification_status === 'proven' &&
      (f.severity === 'CRITICAL' ||
        f.severity === 'HIGH' ||
        BLOCKING_CONFLICT_TYPES.has(f.conflict_type))
  );

  if (provenBlockers.length > 0) {
    passBlocked = true;
    effectiveVerdict = 'FAIL';
    effectiveEndToEnd = 'FAIL';
    reasons.push(
      `Kelulusan diblokir oleh ${provenBlockers.length} temuan substantif terverifikasi (${provenBlockers
        .map((b) => b.conflict_type)
        .join(', ')}).`
    );
  }

  const disputedFindings = (assessment.claim_findings || []).filter(
    (f) => f.verification_status === 'disputed' || f.verification_status === 'unverified'
  );
  if (disputedFindings.length > 0) {
    needsReview = true;
    if (effectiveVerdict === 'PASS') {
      effectiveVerdict = 'PASS WITH NOTES';
    }
    reasons.push(
      `${disputedFindings.length} temuan masih berstatus sengketa/belum terverifikasi dan memerlukan tinjauan.`
    );
  }

  if (assessment.blocked_by_incomplete_corpus) {
    passBlocked = true;
    effectiveEndToEnd = 'FAIL';
    if (effectiveVerdict === 'PASS') {
      effectiveVerdict = 'FAIL';
    }
    reasons.push(
      `Korpus tidak lengkap: status pipeline (${effectivePipeline}) dipisahkan dari mutu end-to-end (FAIL).`
    );
  }

  return {
    effective_verdict: effectiveVerdict,
    effective_end_to_end_status: effectiveEndToEnd,
    effective_pipeline_status: effectivePipeline,
    pass_blocked: passBlocked,
    needs_review: needsReview,
    reasons,
  };
}

/**
 * Builds default RunMetadata with explicit `unknown` provenance for unavailable fields.
 * Never guesses build SHA or substitutes hit_set_hash for corpus_version.
 */
export function createUnknownRunMetadata(overrides?: Partial<RunMetadata>): RunMetadata {
  return {
    profile: { value: 'unknown', provenance: 'unknown' },
    model: { value: 'unknown', provenance: 'unknown' },
    build_id: { value: 'unknown', provenance: 'unknown' },
    corpus_version: { value: 'unknown', provenance: 'unknown' },
    hit_set_hash: { value: null, provenance: 'unknown' },
    mode: { value: 'unknown', provenance: 'unknown' },
    route: { value: 'unknown', provenance: 'unknown' },
    started_at: { value: 'unknown', provenance: 'unknown' },
    completed_at: { value: 'unknown', provenance: 'unknown' },
    ttft_ms: { value: null, provenance: 'unknown' },
    total_ms: { value: null, provenance: 'unknown' },
    ...overrides,
  };
}

export function createStableQualityId(prefix: string, now = Date.now(), randomHex?: string): string {
  const rand =
    randomHex ||
    (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(16).slice(2, 14).padEnd(12, '0'));
  return `${prefix}_${now.toString(36)}_${rand}`;
}

export function getRubricMetadata() {
  return {
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
    dimension_count: QUALITY_RUBRIC_V1.length,
  };
}
