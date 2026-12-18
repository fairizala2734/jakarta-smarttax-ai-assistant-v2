import {
  AuditVerdict,
  ClaimFinding,
  DimensionScoreEntry,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  EvaluatorId,
  EvaluatorRole,
  FindingSeverity,
  QUALITY_RUBRIC_VERSION,
  QUALITY_SCHEMA_VERSION,
  RubricDimensionKey,
} from '../types/responseQuality';
import {
  createStableQualityId,
  createUnknownRunMetadata,
  getApplicableDimensions,
  QUALITY_RUBRIC_V1,
  RUBRIC_DIMENSION_MAP,
  validateDimensionScore,
} from './qualityRubric';

export const IMPORT_MAX_BYTES = 1024 * 1024; // 1 MiB

export const EVALUATOR_PACKET_WARNING =
  'Paket Evaluator ini sudah disaring untuk penilaian independen (tanpa skor penilai lain, komentar internal, kunci jawaban, atau identitas pribadi). ' +
  'Periksa pratinjau di bawah sebelum menyalin atau mengunduh. Aplikasi tidak mengirim data ke layanan AI eksternal.';

export const FULL_BACKUP_WARNING =
  'Cadangan Lokal Penuh (jst_quality_backup) memuat seluruh kasus, putaran, penilaian, masukan naratif, dan koreksi. ' +
  'Simpan secara aman secara lokal dan jangan dibagikan sebagai paket evaluator eksternal.';

const NOP_RE = /\b\d{2}\.\d{2}\.\d{3}\.\d{3}\.\d{3}[-.]\d{4}\.\d\b/g;
const NIK_RE = /\b\d{16}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CREDENTIAL_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]+|(?:api[_-]?key|token|secret|password|cookie|set-cookie)\s*[:=]\s*[^\s;,'"]+)/gi;
const PRIVATE_URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?[^\s)'"]*/gi;
const LOCAL_PATH_RE =
  /(?:[A-Za-z]:\\[^\s"'<>|]+|\/(?:Users|home|var|etc|tmp|mnt|opt)\/[^\s"'<>|]+)/g;

export interface RedactionReport {
  nop_count: number;
  nik_count: number;
  email_count: number;
  credential_count: number;
  private_url_count: number;
  local_path_count: number;
  internal_snippets_withheld: number;
}

function countAndReplace(
  text: string,
  regex: RegExp,
  replacement: string,
): { text: string; count: number } {
  let count = 0;
  const out = text.replace(regex, () => {
    count++;
    return replacement;
  });
  return { text: out, count };
}

export function sanitizeForEvaluatorText(
  raw: string | null | undefined,
  report?: RedactionReport,
): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw;

  const r1 = countAndReplace(text, NOP_RE, '[NOP_DISARING]');
  text = r1.text;
  const r2 = countAndReplace(text, NIK_RE, '[NIK_DISARING]');
  text = r2.text;
  const r3 = countAndReplace(text, EMAIL_RE, '[EMAIL_DISARING]');
  text = r3.text;
  const r4 = countAndReplace(text, CREDENTIAL_RE, '[KREDENSIAL_DISARING]');
  text = r4.text;
  const r5 = countAndReplace(text, PRIVATE_URL_RE, '[URL_PRIVAT_DISARING]');
  text = r5.text;
  const r6 = countAndReplace(text, LOCAL_PATH_RE, '[PATH_LOKAL_DISARING]');
  text = r6.text;

  if (report) {
    report.nop_count += r1.count;
    report.nik_count += r2.count;
    report.email_count += r3.count;
    report.credential_count += r4.count;
    report.private_url_count += r5.count;
    report.local_path_count += r6.count;
  }
  return text;
}

export interface EvaluatorPacketExportOptions {
  /** Explicit list of internal source titles/IDs the user explicitly opts in to include snippets for. */
  includeInternalSourceKeys?: string[];
}

export interface EvaluatorPacket {
  packet_type: 'jst_evaluator_packet';
  schema_version: string;
  rubric_version: string;
  generated_at: string;
  warning: string;
  case_id: string;
  run_id: string;
  run_number: number;
  theme: string;
  task_type: string;
  question: string;
  selected_context: Array<{ role: 'user' | 'assistant'; content: string }>;
  final_answer: string;
  evidence_completeness: string;
  evidence_limitations: string[];
  evidence_summary: {
    panel_sources: Array<{
      citation_number?: number;
      title: string;
      article?: string;
      page?: number | string | null;
      portal_label?: string;
      is_internal: boolean;
      snippet: string | null;
      snippet_withheld_reason?: string;
    }>;
    retrieved_hit_count: number | null;
    model_context_count: number | null;
    trace_truncated: boolean;
  };
  safe_metadata: {
    profile: string;
    model: string;
    build_id: string;
    corpus_version: string;
    mode: string;
    route: string;
    ttft_ms: number | null;
    total_ms: number | null;
  };
  rubric_instructions: {
    scale: string;
    unverifiable_rule: string;
    applicable_dimensions: Array<{
      key: RubricDimensionKey;
      label: string;
      anchors: { 0: string; 5: string; 10: string };
    }>;
  };
  assessment_template: {
    schema_version: string;
    rubric_version: string;
    case_id: string;
    run_id: string;
    evaluator_id: EvaluatorId;
    evaluator_label: string;
    verdict: AuditVerdict;
    pipeline_status: AuditVerdict;
    end_to_end_quality_status: AuditVerdict;
    blocked_by_incomplete_corpus: boolean;
    severity: FindingSeverity;
    dimension_scores: Record<string, { score: number | null; status: 'scored' | 'na' | 'unverified'; rationale: string; evidence_refs: string[] }>;
    claim_findings: ClaimFinding[];
    root_cause_hypotheses: Array<{ stage: string; description: string; evidence_refs: string[] }>;
    summary: string;
  };
}

export interface EvaluatorPacketPreview {
  packet: EvaluatorPacket;
  redaction_report: RedactionReport;
  internal_sources: Array<{ key: string; title: string; included: boolean }>;
  markdown: string;
  json: string;
}

/**
 * Builds a blinded, sanitized evaluator packet for a single run.
 * Never includes other evaluators' scores, internal comments, answer keys,
 * verified corrections, system prompts, reasoning, or personal identities.
 */
export function buildEvaluatorPacketPreview(
  caseItem: EvaluationCase,
  run: EvaluationRun,
  options: EvaluatorPacketExportOptions = {},
): EvaluatorPacketPreview {
  const report: RedactionReport = {
    nop_count: 0,
    nik_count: 0,
    email_count: 0,
    credential_count: 0,
    private_url_count: 0,
    local_path_count: 0,
    internal_snippets_withheld: 0,
  };

  const allowedInternal = new Set(options.includeInternalSourceKeys || []);
  const internalSources: Array<{ key: string; title: string; included: boolean }> = [];

  const panelSources = (run.sources || []).map((src, idx) => {
    const isInternal =
      Boolean(src.is_internal) ||
      src.source_format === 'direct_pdf' ||
      src.source_format === 'direct_excel';
    const key = src.document_id || `${src.title}#${idx + 1}`;
    const safeTitle = sanitizeForEvaluatorText(src.title, report);
    if (isInternal) {
      internalSources.push({ key, title: safeTitle, included: allowedInternal.has(key) });
    }
    let snippet: string | null = null;
    let withheldReason: string | undefined;
    if (isInternal && !allowedInternal.has(key)) {
      if (src.snippet) {
        report.internal_snippets_withheld++;
      }
      snippet = null;
      withheldReason = 'Sumber internal: cuplikan disembunyikan secara default.';
    } else if (src.snippet) {
      snippet = sanitizeForEvaluatorText(src.snippet, report);
    }

    return {
      citation_number: src.citation_number ?? idx + 1,
      title: safeTitle,
      article: src.article ? sanitizeForEvaluatorText(src.article, report) : undefined,
      page: src.page ?? null,
      portal_label: src.portal_label ? sanitizeForEvaluatorText(src.portal_label, report) : undefined,
      is_internal: isInternal,
      snippet,
      ...(withheldReason ? { snippet_withheld_reason: withheldReason } : {}),
    };
  });

  const limitations: string[] = [];
  if (run.evidence_completeness === 'missing_trace') {
    limitations.push('Jejak retrieval tidak tersedia pada putaran ini. Tandai klaim yang tidak dapat diverifikasi sebagai UNVERIFIED.');
  } else if (run.evidence_completeness === 'partial') {
    limitations.push('Jejak retrieval sebagian atau terpotong; klaim tanpa dukungan bukti yang tampil wajib diberi status UNVERIFIED.');
  } else if (run.evidence_completeness === 'historical_limited') {
    limitations.push('Data historis terbatas; jangan menebak bukti yang hilang, gunakan UNVERIFIED.');
  }
  if (report.internal_snippets_withheld > 0) {
    limitations.push(
      `${report.internal_snippets_withheld} cuplikan sumber internal disembunyikan sesuai kebijakan privasi default.`,
    );
  }

  const applicableDims = getApplicableDimensions(caseItem.task_type);
  const templateScores: Record<
    string,
    { score: number | null; status: 'scored' | 'na' | 'unverified'; rationale: string; evidence_refs: string[] }
  > = {};
  for (const d of applicableDims) {
    templateScores[d.key] = {
      score: null,
      status: 'unverified',
      rationale: '',
      evidence_refs: [],
    };
  }

  const packet: EvaluatorPacket = {
    packet_type: 'jst_evaluator_packet',
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
    generated_at: new Date().toISOString(),
    warning: EVALUATOR_PACKET_WARNING,
    case_id: caseItem.id,
    run_id: run.id,
    run_number: run.run_number,
    theme: caseItem.theme,
    task_type: caseItem.task_type,
    question: sanitizeForEvaluatorText(run.exact_question, report),
    selected_context: (run.selected_context || []).map((c) => ({
      role: c.role,
      content: sanitizeForEvaluatorText(c.content, report),
    })),
    final_answer: sanitizeForEvaluatorText(run.final_answer, report),
    evidence_completeness: run.evidence_completeness,
    evidence_limitations: limitations,
    evidence_summary: {
      panel_sources: panelSources,
      retrieved_hit_count: run.evaluation_trace ? run.evaluation_trace.retrieved_hits.length : null,
      model_context_count: run.evaluation_trace ? run.evaluation_trace.model_context_evidence.length : null,
      trace_truncated: Boolean(run.evaluation_trace?.truncated),
    },
    safe_metadata: {
      profile: run.metadata.profile.value,
      model: sanitizeForEvaluatorText(run.metadata.model.value, report),
      build_id: sanitizeForEvaluatorText(run.metadata.build_id.value, report),
      corpus_version: sanitizeForEvaluatorText(run.metadata.corpus_version.value, report),
      mode: run.metadata.mode.value,
      route: run.metadata.route.value,
      ttft_ms: run.metadata.ttft_ms.value,
      total_ms: run.metadata.total_ms.value,
    },
    rubric_instructions: {
      scale: '0–10 per dimensi (nilai tinggi selalu lebih baik). Bedakan 0, N/A, dan UNVERIFIED.',
      unverifiable_rule: 'Jika bukti tidak mencukupi untuk memeriksa suatu klaim, WAJIB gunakan UNVERIFIED (jangan menebak).',
      applicable_dimensions: applicableDims.map((d) => ({
        key: d.key,
        label: `${d.label} (${d.label_id})`,
        anchors: d.anchors,
      })),
    },
    assessment_template: {
      schema_version: QUALITY_SCHEMA_VERSION,
      rubric_version: QUALITY_RUBRIC_VERSION,
      case_id: caseItem.id,
      run_id: run.id,
      evaluator_id: 'codex',
      evaluator_label: 'Codex',
      verdict: 'UNVERIFIED',
      pipeline_status: 'UNVERIFIED',
      end_to_end_quality_status: 'UNVERIFIED',
      blocked_by_incomplete_corpus: false,
      severity: 'NONE',
      dimension_scores: templateScores,
      claim_findings: [],
      root_cause_hypotheses: [],
      summary: '',
    },
  };

  const json = JSON.stringify(packet, null, 2);
  const markdown = renderEvaluatorPacketMarkdown(packet);

  return {
    packet,
    redaction_report: report,
    internal_sources: internalSources,
    markdown,
    json,
  };
}

export function renderEvaluatorPacketMarkdown(packet: EvaluatorPacket): string {
  const lines: string[] = [
    `# JST Evaluator Packet (${packet.rubric_version})`,
    '',
    `> ${packet.warning}`,
    '',
    '## Identitas Kasus & Putaran',
    `- **Case ID:** \`${packet.case_id}\``,
    `- **Run ID:** \`${packet.run_id}\` (Putaran #${packet.run_number})`,
    `- **Tema / Tipe Tugas:** ${packet.theme} / ${packet.task_type}`,
    `- **Profil / Model / Build / Korpus:** ${packet.safe_metadata.profile} / ${packet.safe_metadata.model} / ${packet.safe_metadata.build_id} / ${packet.safe_metadata.corpus_version}`,
    `- **Kelengkapan Bukti:** ${packet.evidence_completeness}`,
    '',
    '## Pertanyaan',
    packet.question,
    '',
  ];

  if (packet.selected_context.length > 0) {
    lines.push('## Konteks Terpilih');
    for (const ctx of packet.selected_context) {
      lines.push(`- **${ctx.role === 'user' ? 'Pengguna' : 'Asisten'}:** ${ctx.content}`);
    }
    lines.push('');
  }

  lines.push('## Jawaban Aktual', packet.final_answer || '(Kosong)', '');

  lines.push('## Ringkasan Bukti & Sumber');
  if (packet.evidence_limitations.length > 0) {
    for (const lim of packet.evidence_limitations) {
      lines.push(`- ⚠️ ${lim}`);
    }
  }
  if (packet.evidence_summary.panel_sources.length === 0) {
    lines.push('- Tidak ada sumber panel.');
  } else {
    for (const src of packet.evidence_summary.panel_sources) {
      lines.push(
        `- [${src.citation_number ?? '?'}] **${src.title}**${src.article ? ` · ${src.article}` : ''}${src.page != null ? ` · hlm. ${src.page}` : ''}${src.snippet ? `\n  > ${src.snippet}` : src.snippet_withheld_reason ? `\n  > _${src.snippet_withheld_reason}_` : ''}`,
      );
    }
  }

  lines.push(
    '',
    '## Panduan Rubrik',
    `- ${packet.rubric_instructions.scale}`,
    `- ${packet.rubric_instructions.unverifiable_rule}`,
    '',
    '## Templat Penilaian (Isi JSON di bawah lalu impor kembali)',
    '```json',
    JSON.stringify(packet.assessment_template, null, 2),
    '```',
  );

  return lines.join('\n');
}

/**
 * Strips potentially dangerous HTML/script payloads so imported content is treated strictly as inert text.
 */
export function neutralizeInertText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '[SCRIPT_DIHAPUS]')
    .replace(/<[^>]+>/g, '')
    .replace(/javascript\s*:/gi, '[LINK_DIHAPUS]:')
    .replace(/\bon\w+\s*=/gi, '')
    .trim();
}

const VALID_VERDICTS = new Set<AuditVerdict>(['PASS', 'PASS WITH NOTES', 'FAIL', 'UNVERIFIED']);
const VALID_SEVERITIES = new Set<FindingSeverity>(['NONE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
const VALID_EVALUATORS = new Set<EvaluatorId>(['antigravity', 'codex', 'chatgpt_web', 'other_ai']);

export interface ParseEvaluatorImportOptions {
  expectedCaseId: string;
  expectedRunId: string;
  existingAssessments?: EvaluatorAssessment[];
  fallbackEvaluatorId?: EvaluatorId;
  fallbackEvaluatorLabel?: string;
  importSource?: EvaluatorAssessment['import_source'];
}

export interface ParseEvaluatorImportResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  assessment?: EvaluatorAssessment;
  is_duplicate?: boolean;
  is_unmapped_note?: boolean;
}

function extractJsonBlock(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return trimmed;
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    const inner = fenced[1].trim();
    if (inner.startsWith('{') && inner.endsWith('}')) {
      return inner;
    }
  }
  return null;
}

/**
 * Parses and validates an imported evaluator assessment (JSON, Markdown with JSON block,
 * or free-form pasted text). Enforces 1 MiB limit, inert sanitization, ID matching,
 * score bounds (0..10), and duplicate/revision handling. Never guesses missing scores or truth.
 */
export function parseEvaluatorImport(
  rawText: string,
  options: ParseEvaluatorImportOptions,
): ParseEvaluatorImportResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, errors: ['Isi impor kosong.'], warnings };
  }

  const byteSize = new TextEncoder().encode(rawText).length;
  if (byteSize > IMPORT_MAX_BYTES) {
    return {
      ok: false,
      errors: [`Ukuran impor (${byteSize} byte) melebihi batas maksimum 1 MiB (${IMPORT_MAX_BYTES} byte).`],
      warnings,
    };
  }

  const jsonCandidate = extractJsonBlock(rawText);

  // If input looks like broken JSON (starts with `{`), reject explicitly rather than silently swallowing
  if (rawText.trim().startsWith('{')) {
    try {
      JSON.parse(rawText.trim());
    } catch {
      return {
        ok: false,
        errors: ['JSON penilaian tidak valid (gagal parsing). Periksa sintaks JSON sebelum mengimpor.'],
        warnings,
      };
    }
  }

  // Free-form text (no JSON block): store verbatim as inert unmapped note with UNVERIFIED status
  if (!jsonCandidate) {
    const evalId: EvaluatorId = options.fallbackEvaluatorId || 'other_ai';
    const role: EvaluatorRole = evalId === 'antigravity' ? 'self_evaluator' : 'independent_evaluator';
    const existingForEval = (options.existingAssessments || []).filter(
      (a) => a.run_id === options.expectedRunId && a.evaluator_id === evalId,
    );
    const prev = existingForEval[existingForEval.length - 1] ?? null;

    const noteAssessment: EvaluatorAssessment = {
      id: createStableQualityId('asmt'),
      case_id: options.expectedCaseId,
      run_id: options.expectedRunId,
      evaluator_id: evalId,
      evaluator_role: role,
      evaluator_label:
        neutralizeInertText(options.fallbackEvaluatorLabel) ||
        (evalId === 'antigravity'
          ? 'Antigravity'
          : evalId === 'codex'
            ? 'Codex'
            : evalId === 'chatgpt_web'
              ? 'ChatGPT Web'
              : 'Evaluator Eksternal'),
      version: prev ? prev.version + 1 : 1,
      supersedes_assessment_id: prev ? prev.id : null,
      rubric_version: QUALITY_RUBRIC_VERSION,
      schema_version: QUALITY_SCHEMA_VERSION,
      dimension_scores: {},
      claim_findings: [],
      verdict: 'UNVERIFIED',
      pipeline_status: 'UNVERIFIED',
      end_to_end_quality_status: 'UNVERIFIED',
      blocked_by_incomplete_corpus: false,
      severity: 'NONE',
      root_cause_hypotheses: [],
      verified_diagnoses: [],
      summary: 'Catatan bebas tanpa struktur JSON (belum dipetakan ke skor dimensi).',
      unmapped_notes: neutralizeInertText(rawText),
      import_source: options.importSource || 'paste_import',
      created_at: new Date().toISOString(),
    };

    warnings.push('Teks bebas disimpan utuh sebagai catatan belum dipetakan (UNVERIFIED) tanpa menebak skor.');
    return {
      ok: true,
      errors,
      warnings,
      assessment: noteAssessment,
      is_unmapped_note: true,
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      errors: ['Blok JSON pada berkas Markdown tidak valid.'],
      warnings,
    };
  }

  if (parsed.case_id && parsed.case_id !== options.expectedCaseId) {
    errors.push(
      `case_id tidak cocok (impor: "${String(parsed.case_id)}", target: "${options.expectedCaseId}").`,
    );
  }
  if (parsed.run_id && parsed.run_id !== options.expectedRunId) {
    errors.push(
      `run_id tidak cocok (impor: "${String(parsed.run_id)}", target: "${options.expectedRunId}").`,
    );
  }

  const rawEvalId = String(parsed.evaluator_id || options.fallbackEvaluatorId || 'other_ai') as EvaluatorId;
  const evaluatorId: EvaluatorId = VALID_EVALUATORS.has(rawEvalId) ? rawEvalId : 'other_ai';
  const evaluatorRole: EvaluatorRole =
    evaluatorId === 'antigravity' ? 'self_evaluator' : 'independent_evaluator';

  const rawVerdict = String(parsed.verdict || 'UNVERIFIED') as AuditVerdict;
  if (!VALID_VERDICTS.has(rawVerdict)) {
    errors.push(`Verdict tidak valid: "${rawVerdict}".`);
  }
  const rawPipeline = String(parsed.pipeline_status || rawVerdict) as AuditVerdict;
  const rawEndToEnd = String(parsed.end_to_end_quality_status || rawVerdict) as AuditVerdict;
  const rawSeverity = String(parsed.severity || 'NONE') as FindingSeverity;
  if (!VALID_SEVERITIES.has(rawSeverity)) {
    errors.push(`Tingkat keparahan tidak valid: "${rawSeverity}".`);
  }

  const dimensionScores: Partial<Record<RubricDimensionKey, DimensionScoreEntry>> = {};
  if (parsed.dimension_scores && typeof parsed.dimension_scores === 'object') {
    for (const [k, rawEntry] of Object.entries(parsed.dimension_scores as Record<string, unknown>)) {
      if (!RUBRIC_DIMENSION_MAP[k as RubricDimensionKey]) {
        warnings.push(`Dimensi tidak dikenal diabaikan: ${k}`);
        continue;
      }
      const entryObj = (rawEntry || {}) as Record<string, unknown>;
      const status = String(entryObj.status || (entryObj.score == null ? 'unverified' : 'scored')) as
        | 'scored'
        | 'na'
        | 'unverified';
      const entry: DimensionScoreEntry = {
        score: status === 'scored' && typeof entryObj.score === 'number' ? entryObj.score : null,
        status,
        rationale: entryObj.rationale ? neutralizeInertText(entryObj.rationale) : undefined,
        evidence_refs: Array.isArray(entryObj.evidence_refs)
          ? entryObj.evidence_refs.map((r) => neutralizeInertText(String(r))).filter(Boolean)
          : undefined,
      };
      const dimIssues = validateDimensionScore(k as RubricDimensionKey, entry, false);
      for (const issue of dimIssues) {
        errors.push(`${issue.dimension}: ${issue.message}`);
      }
      dimensionScores[k as RubricDimensionKey] = entry;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const claimFindings: ClaimFinding[] = Array.isArray(parsed.claim_findings)
    ? (parsed.claim_findings as Array<Record<string, unknown>>).map((f, idx) => ({
        id: typeof f.id === 'string' && f.id ? neutralizeInertText(f.id) : `cf_${idx + 1}`,
        claim_excerpt: neutralizeInertText(f.claim_excerpt || ''),
        conflict_type: (typeof f.conflict_type === 'string'
          ? f.conflict_type
          : 'other') as ClaimFinding['conflict_type'],
        severity: VALID_SEVERITIES.has(f.severity as FindingSeverity)
          ? (f.severity as FindingSeverity)
          : 'MEDIUM',
        verification_status:
          f.verification_status === 'proven' ||
          f.verification_status === 'disputed' ||
          f.verification_status === 'unverified'
            ? f.verification_status
            : 'unverified',
        evidence_location: f.evidence_location ? neutralizeInertText(f.evidence_location) : undefined,
        details: neutralizeInertText(f.details || ''),
      }))
    : [];

  const summary = neutralizeInertText(parsed.summary || '');
  const existingForEval = (options.existingAssessments || []).filter(
    (a) => a.run_id === options.expectedRunId && a.evaluator_id === evaluatorId,
  );
  const prev = existingForEval[existingForEval.length - 1] ?? null;

  // Duplicate detection: identical verdict + scores + summary for same evaluator & run
  if (
    prev &&
    prev.verdict === rawVerdict &&
    prev.summary === summary &&
    JSON.stringify(prev.dimension_scores) === JSON.stringify(dimensionScores)
  ) {
    return {
      ok: false,
      errors: [`Penilaian duplikat terdeteksi untuk evaluator "${evaluatorId}" pada putaran ini.`],
      warnings,
      is_duplicate: true,
    };
  }

  const assessment: EvaluatorAssessment = {
    id:
      typeof parsed.id === 'string' &&
      parsed.id.trim() &&
      !(options.existingAssessments || []).some((a) => a.id === parsed.id)
        ? neutralizeInertText(parsed.id)
        : createStableQualityId('asmt'),
    case_id: options.expectedCaseId,
    run_id: options.expectedRunId,
    evaluator_id: evaluatorId,
    evaluator_role: evaluatorRole,
    evaluator_label:
      neutralizeInertText(parsed.evaluator_label) ||
      options.fallbackEvaluatorLabel ||
      (evaluatorId === 'antigravity'
        ? 'Antigravity'
        : evaluatorId === 'codex'
          ? 'Codex'
          : evaluatorId === 'chatgpt_web'
            ? 'ChatGPT Web'
            : 'Evaluator Eksternal'),
    version: prev ? prev.version + 1 : 1,
    supersedes_assessment_id: prev ? prev.id : null,
    rubric_version:
      typeof parsed.rubric_version === 'string' && parsed.rubric_version
        ? neutralizeInertText(parsed.rubric_version)
        : QUALITY_RUBRIC_VERSION,
    schema_version: QUALITY_SCHEMA_VERSION,
    dimension_scores: dimensionScores,
    claim_findings: claimFindings,
    verdict: rawVerdict,
    pipeline_status: VALID_VERDICTS.has(rawPipeline) ? rawPipeline : 'UNVERIFIED',
    end_to_end_quality_status: VALID_VERDICTS.has(rawEndToEnd) ? rawEndToEnd : rawVerdict,
    blocked_by_incomplete_corpus: Boolean(parsed.blocked_by_incomplete_corpus),
    severity: rawSeverity,
    root_cause_hypotheses: Array.isArray(parsed.root_cause_hypotheses)
      ? (parsed.root_cause_hypotheses as Array<Record<string, unknown>>).map((h, i) => ({
          id: `hyp_${i + 1}`,
          stage: (typeof h.stage === 'string' ? h.stage : 'uncertain') as EvaluatorAssessment['root_cause_hypotheses'][number]['stage'],
          description: neutralizeInertText(h.description || ''),
          evidence_refs: Array.isArray(h.evidence_refs)
            ? h.evidence_refs.map((r) => neutralizeInertText(String(r))).filter(Boolean)
            : [],
          verified: false,
        }))
      : [],
    verified_diagnoses: [],
    summary,
    unmapped_notes: parsed.unmapped_notes ? neutralizeInertText(parsed.unmapped_notes) : undefined,
    import_source: options.importSource || 'json_import',
    created_at: new Date().toISOString(),
  };

  return { ok: true, errors, warnings, assessment };
}

export interface HistoricalImportInput {
  title: string;
  question: string;
  partialAnswer?: string;
  sourceLabel: string;
  theme?: string;
  evaluatorId?: EvaluatorId;
  evaluatorLabel?: string;
  historicalNotes: string;
  observedScoreText?: string;
}

/**
 * Explicitly imports a historical evaluation report (even with missing answer/trace/metadata).
 * Never merges into live runs or auto-promotes as baseline; marks missing parts and UNVERIFIED.
 */
export function buildHistoricalImportRecords(input: HistoricalImportInput): {
  caseItem: EvaluationCase;
  run: EvaluationRun;
  assessment: EvaluatorAssessment;
  missing_fields: string[];
} {
  const nowIso = new Date().toISOString();
  const missingFields: string[] = [];
  if (!input.partialAnswer || !input.partialAnswer.trim()) {
    missingFields.push('jawaban_lengkap');
  }
  missingFields.push('jejak_retrieval', 'build_id', 'corpus_version', 'profile', 'model');

  const caseId = createStableQualityId('case_hist');
  const runId = createStableQualityId('run_hist');
  const evalId: EvaluatorId = input.evaluatorId || 'other_ai';

  const caseItem: EvaluationCase = {
    id: caseId,
    title: neutralizeInertText(input.title) || 'Impor Historis',
    objective: `Laporan historis dari ${neutralizeInertText(input.sourceLabel)} (bukan baseline otomatis).`,
    question: neutralizeInertText(input.question),
    theme: neutralizeInertText(input.theme || 'PBB-P2') || 'PBB-P2',
    task_type: 'other',
    origin: 'historical_import',
    success_criteria: [],
    tags: ['historical_import', 'unverified'],
    curation: {
      collections: [],
      reference_run_id: null,
      preference_pair: null,
      approval_history: [],
    },
    revision: 1,
    created_at: nowIso,
    updated_at: nowIso,
    schema_version: QUALITY_SCHEMA_VERSION,
  };

  const run: EvaluationRun = {
    id: runId,
    case_id: caseId,
    run_number: 1,
    origin: 'historical_import',
    request_id: null,
    turn_id: null,
    room_id: null,
    terminal_status: 'historical_unverified',
    exact_question: neutralizeInertText(input.question),
    selected_context: [],
    final_answer: neutralizeInertText(input.partialAnswer || ''),
    sources: [],
    evaluation_trace: null,
    evidence_completeness: 'historical_limited',
    metadata: createUnknownRunMetadata({
      completed_at: { value: nowIso, provenance: 'imported' },
    }),
    created_at: nowIso,
    schema_version: QUALITY_SCHEMA_VERSION,
    rubric_version: QUALITY_RUBRIC_VERSION,
  };

  const assessment: EvaluatorAssessment = {
    id: createStableQualityId('asmt_hist'),
    case_id: caseId,
    run_id: runId,
    evaluator_id: evalId,
    evaluator_role: evalId === 'antigravity' ? 'self_evaluator' : 'independent_evaluator',
    evaluator_label: neutralizeInertText(input.evaluatorLabel || input.sourceLabel || 'Laporan Historis'),
    version: 1,
    supersedes_assessment_id: null,
    rubric_version: QUALITY_RUBRIC_VERSION,
    schema_version: QUALITY_SCHEMA_VERSION,
    dimension_scores: {},
    claim_findings: [],
    verdict: 'UNVERIFIED',
    pipeline_status: 'UNVERIFIED',
    end_to_end_quality_status: 'UNVERIFIED',
    blocked_by_incomplete_corpus: false,
    severity: 'NONE',
    root_cause_hypotheses: [],
    verified_diagnoses: [],
    summary: `Impor historis (${neutralizeInertText(input.sourceLabel)}). Bagian hilang: ${missingFields.join(', ')}.`,
    unmapped_notes: [
      input.observedScoreText ? `Catatan skor historis (tidak diverifikasi): ${neutralizeInertText(input.observedScoreText)}` : '',
      neutralizeInertText(input.historicalNotes),
    ]
      .filter(Boolean)
      .join('\n'),
    import_source: 'historical_import',
    created_at: nowIso,
  };

  return { caseItem, run, assessment, missing_fields: missingFields };
}
