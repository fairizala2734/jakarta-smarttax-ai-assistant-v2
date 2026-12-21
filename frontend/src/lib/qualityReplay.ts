import {
  AutomatedCheckItem,
  AutomatedCheckSummary,
  EvaluationCase,
  EvaluationRun,
  RuntimeProfile,
} from '../types/responseQuality';
import { buildRunFromCapturedStream } from './qualityCapture';
import { readChatNdjsonStream } from './chatStreamReader';
import { QualityRepository } from './qualityRepository';
import {
  buildReplayHistoryFromContext,
  inspectRunContextForReplay,
} from './qualityContext';

export const PROFILE_LATENCY_BUDGET_MS: Record<RuntimeProfile, number> = {
  original: 30_000,
  lite: 90_000,
  unknown: 60_000,
};

/**
 * Generates an isolated evaluation replay room ID (`eval_replay_*`) so replay turns
 * never reuse personal chat rooms and never enqueue production room-memory jobs.
 */
export function createIsolatedReplayRoomId(caseId: string, now = Date.now()): string {
  const safeId = caseId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  return `eval_replay_${safeId}_${now.toString(36)}`;
}

function extractInlineCitationNumbers(answer: string): number[] {
  const matches = answer.match(/\[(\d{1,3})\]/g) || [];
  const nums = matches
    .map((m) => Number(m.slice(1, -1)))
    .filter((n) => Number.isFinite(n) && n > 0);
  return [...new Set(nums)].sort((a, b) => a - b);
}

function normalizeDigitString(raw: string): string {
  return raw.replace(/[^\d.,]/g, '').replace(/\./g, '').replace(/,/g, '.');
}

/**
 * Runs deterministic mechanical checks on a run (distinct from AI substantive evaluation).
 * Always marks `awaiting_evaluator_assessment = true` so mechanical checks are never
 * confused with substantive AI audit verdicts.
 */
export function runAutomatedMechanicalChecks(
  caseItem: EvaluationCase,
  run: EvaluationRun,
): AutomatedCheckSummary {
  const checks: AutomatedCheckItem[] = [];
  const answer = run.final_answer || '';
  const sources = run.sources || [];

  // 1. Expected sources presence
  if (caseItem.expected_sources && caseItem.expected_sources.length > 0) {
    const haystack = [
      answer,
      ...sources.map((s) => `${s.title} ${s.regulation_ref || ''} ${s.article || ''}`),
    ]
      .join(' ')
      .toLowerCase();
    const missing = caseItem.expected_sources.filter(
      (exp) => !haystack.includes(exp.toLowerCase()),
    );
    checks.push({
      key: 'expected_sources',
      label: 'Keberadaan sumber diharapkan',
      status: missing.length === 0 ? 'pass' : 'fail',
      mandatory: true,
      details:
        missing.length === 0
          ? `Semua sumber diharapkan ditemukan (${caseItem.expected_sources.length}).`
          : `Sumber belum ditemukan: ${missing.join(', ')}.`,
    });
  } else {
    checks.push({
      key: 'expected_sources',
      label: 'Keberadaan sumber diharapkan',
      status: 'na',
      mandatory: false,
      details: 'Tidak ada daftar sumber wajib pada definisi kasus.',
    });
  }

  // 2. Inline marker <-> Panel Sumber consistency
  const markers = extractInlineCitationNumbers(answer);
  if (markers.length === 0 && sources.length === 0) {
    checks.push({
      key: 'marker_panel_consistency',
      label: 'Konsistensi marker–Panel Sumber',
      status: caseItem.task_type === 'greeting' || caseItem.task_type === 'missing_source' ? 'na' : 'pass',
      mandatory: false,
      details: 'Tidak ada marker sitasi maupun sumber panel.',
    });
  } else {
    const panelNumbers = new Set(sources.map((s, idx) => s.citation_number ?? idx + 1));
    const dangling = markers.filter((m) => !panelNumbers.has(m));
    checks.push({
      key: 'marker_panel_consistency',
      label: 'Konsistensi marker–Panel Sumber',
      status: dangling.length === 0 ? 'pass' : 'fail',
      mandatory: true,
      details:
        dangling.length === 0
          ? `Semua marker [${markers.join(', ')}] cocok dengan Panel Sumber.`
          : `Marker tanpa pasangan di Panel Sumber: [${dangling.join(', ')}].`,
    });
  }

  // 3. Exact calculator values (string-normalized, no JS float drift)
  if (caseItem.expected_calculator) {
    const expectedEntries = Object.entries(caseItem.expected_calculator).filter(
      ([k, v]) => k !== 'unit' && typeof v === 'string' && v.trim().length > 0,
    );
    const normalizedAnswerDigits = answer.replace(/\./g, '');
    const mismatched: string[] = [];
    for (const [field, expectedVal] of expectedEntries) {
      const target = normalizeDigitString(expectedVal as string);
      if (!normalizedAnswerDigits.includes(target)) {
        mismatched.push(`${field}=${expectedVal}`);
      }
    }
    checks.push({
      key: 'calculator_exact',
      label: 'Nilai eksak kalkulator',
      status: mismatched.length === 0 ? 'pass' : 'fail',
      mandatory: true,
      details:
        mismatched.length === 0
          ? 'Seluruh nilai eksak kalkulator ditemukan pada jawaban.'
          : `Nilai eksak tidak cocok / tidak ditemukan: ${mismatched.join(', ')}.`,
    });
  } else {
    checks.push({
      key: 'calculator_exact',
      label: 'Nilai eksak kalkulator',
      status: 'na',
      mandatory: false,
      details: 'Kasus tidak mensyaratkan angka kalkulator eksak.',
    });
  }

  // 4. Location metadata (article / page / sheet / row)
  if (sources.length > 0) {
    const withLocation = sources.filter(
      (s) => Boolean(s.article || s.legal_path || s.page != null || s.sheet || s.row != null),
    );
    checks.push({
      key: 'location_metadata',
      label: 'Metadata lokasi sumber',
      status: withLocation.length === sources.length ? 'pass' : 'fail',
      mandatory: false,
      details: `${withLocation.length}/${sources.length} sumber memiliki lokasi (pasal/halaman/sheet/baris).`,
    });
  } else {
    checks.push({
      key: 'location_metadata',
      label: 'Metadata lokasi sumber',
      status: 'na',
      mandatory: false,
      details: 'Tidak ada sumber untuk diperiksa lokasinya.',
    });
  }

  // 5. Partial scope disclosure
  if (caseItem.requires_partial_disclosure) {
    const disclosed = /\b(?:sebagian|parsial|terbatas|belum\s+lengkap|hanya\s+mencakup|tidak\s+seluruh)\b/i.test(
      answer,
    );
    checks.push({
      key: 'scope_disclosure',
      label: 'Transparansi cakupan parsial',
      status: disclosed ? 'pass' : 'fail',
      mandatory: true,
      details: disclosed
        ? 'Jawaban menyampaikan keterbatasan cakupan parsial secara eksplisit.'
        : 'Kasus sumber parsial tidak mencantumkan pengungkapan keterbatasan cakupan.',
    });
  } else {
    checks.push({
      key: 'scope_disclosure',
      label: 'Transparansi cakupan parsial',
      status: 'na',
      mandatory: false,
      details: 'Kasus tidak mensyaratkan pengungkapan sumber parsial.',
    });
  }

  // 6. Latency budget per profile
  const profile = run.metadata.profile.value;
  const budgetMs = PROFILE_LATENCY_BUDGET_MS[profile] ?? PROFILE_LATENCY_BUDGET_MS.unknown;
  const totalMs = run.metadata.total_ms.value;
  if (typeof totalMs === 'number' && Number.isFinite(totalMs)) {
    checks.push({
      key: 'latency_budget',
      label: `Anggaran latensi (${profile})`,
      status: totalMs <= budgetMs ? 'pass' : 'fail',
      mandatory: false,
      details: `${totalMs} ms dibanding batas ${budgetMs} ms untuk profil ${profile}.`,
    });
  } else {
    checks.push({
      key: 'latency_budget',
      label: `Anggaran latensi (${profile})`,
      status: 'unverified',
      mandatory: false,
      details: 'Durasi total tidak tersedia.',
    });
  }

  const mandatoryFailed = checks.some((c) => c.mandatory && c.status === 'fail');
  const anyFailed = checks.some((c) => c.status === 'fail');

  return {
    checked_at: new Date().toISOString(),
    overall_mechanical_status: mandatoryFailed ? 'fail' : anyFailed ? 'partial' : 'pass',
    checks,
    awaiting_evaluator_assessment: true,
  };
}

export type ReplayApiFetch = (path: string, options?: RequestInit) => Promise<Response>;

export interface ReplayCaseOptions {
  apiFetchImpl: ReplayApiFetch;
  repository?: QualityRepository;
  /** Optional custom persistence hook (e.g. Team Admin server API) instead of local IndexedDB. */
  persistRun?: (run: EvaluationRun) => Promise<EvaluationRun | void>;
  /** Optional explicit next run number when repository is not used. */
  nextRunNumber?: number;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  /** Optional manual release version for the replay run (NEVER copied from baseline). */
  appVersion?: string;
  /** Optional manual build label for the replay run (NEVER copied from baseline). */
  buildId?: string;
  /** Optional manual corpus version for the replay run (NEVER copied from baseline). */
  corpusVersion?: string;
  model?: string;
}

export interface ReplayCaseResult {
  run: EvaluationRun;
  isolated_room_id: string;
  endpoint_called: '/api/chat/stream';
  context_limitation_note: string | null;
}

/**
 * Replays a case through the actual `/api/chat/stream` path in an isolated room,
 * preserving the baseline run untouched and recording a brand-new run.
 */
export async function replayCaseViaActualChat(
  caseItem: EvaluationCase,
  baselineRun: EvaluationRun,
  options: ReplayCaseOptions,
): Promise<ReplayCaseResult> {
  const startedAtIso = new Date().toISOString();
  const isolatedRoomId = createIsolatedReplayRoomId(caseItem.id);
  const existingRuns = options.repository ? await options.repository.listRuns(caseItem.id) : [baselineRun];
  const nextRunNumber =
    typeof options.nextRunNumber === 'number' && options.nextRunNumber > 0
      ? options.nextRunNumber
      : existingRuns.reduce((max, r) => Math.max(max, r.run_number), 0) + 1;

  const selectedContext = baselineRun.selected_context || [];
  const contextInspection = inspectRunContextForReplay(caseItem, baselineRun);
  const contextLimitationNote = contextInspection.context_limitation_note;

  const allowInternalSnippets =
    baselineRun.metadata.context_snapshot?.internal_snippets_included === true;
  const historyPayload = buildReplayHistoryFromContext(selectedContext, {
    allowInternalSnippets,
  });

  const effectiveTheme =
    baselineRun.metadata.context_snapshot?.request_theme?.trim() ||
    caseItem.theme ||
    'PBB-P2';
  const effectiveMode =
    baselineRun.metadata.context_snapshot?.request_mode?.trim() ||
    (baselineRun.metadata.mode.value !== 'unknown'
      ? baselineRun.metadata.mode.value
      : 'konsultasi');

  const replayContextSnapshotMeta = {
    request_theme: effectiveTheme,
    request_mode: effectiveMode,
    original_message_count:
      baselineRun.metadata.context_snapshot?.original_message_count ?? selectedContext.length,
    selected_message_count: selectedContext.length,
    completeness: contextInspection.completeness,
    limitations: contextInspection.limitations,
    ...(baselineRun.metadata.context_snapshot?.evidence_altered
      ? { evidence_altered: true }
      : {}),
    ...(contextInspection.is_calculator_state_limited
      ? { server_state_unrecoverable: true }
      : {}),
    ...(allowInternalSnippets ? { internal_snippets_included: true } : {}),
  };

  const response = await options.apiFetchImpl('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: baselineRun.exact_question || caseItem.question,
      room_id: isolatedRoomId,
      model: options.model,
      tema_pajak: effectiveTheme,
      mode_kapabilitas: effectiveMode,
      history: historyPayload,
      evaluation_capture: true,
    }),
    signal: options.signal,
  });

  if (!response.ok || !response.body) {
    const failedRun = buildRunFromCapturedStream({
      caseId: caseItem.id,
      runNumber: nextRunNumber,
      origin: 'regression_replay',
      roomId: isolatedRoomId,
      question: baselineRun.exact_question || caseItem.question,
      selectedContext,
      terminalStatus: 'error',
      terminalError: `HTTP ${response.status}`,
      donePayload: null,
      startedAtIso,
      metadataOverrides: {
        app_version: options.appVersion?.trim()
          ? { value: options.appVersion.trim(), provenance: 'user_input' }
          : { value: 'unknown', provenance: 'unknown' },
        build_id: options.buildId?.trim()
          ? { value: options.buildId.trim(), provenance: 'user_input' }
          : { value: 'unknown', provenance: 'unknown' },
        corpus_version: options.corpusVersion?.trim()
          ? { value: options.corpusVersion.trim(), provenance: 'user_input' }
          : { value: 'unknown', provenance: 'unknown' },
        context_snapshot: replayContextSnapshotMeta,
      },
    });
    let savedFailedRun = failedRun;
    if (options.persistRun) {
      const persisted = await options.persistRun(failedRun);
      if (persisted) savedFailedRun = persisted;
    } else if (options.repository) {
      await options.repository.saveRun(failedRun);
    }
    return {
      run: savedFailedRun,
      isolated_room_id: isolatedRoomId,
      endpoint_called: '/api/chat/stream',
      context_limitation_note: contextLimitationNote,
    };
  }

  const readRes = await readChatNdjsonStream(response.body.getReader(), {
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs,
  });

  const donePayload = readRes.done_event
    ? {
        answer:
          typeof readRes.done_event.answer === 'string'
            ? readRes.done_event.answer
            : readRes.accumulated_tokens,
        references: readRes.done_event.references,
        model_used: readRes.done_event.model_used,
        mode_kapabilitas: readRes.done_event.mode_kapabilitas,
        request_id: readRes.done_event.request_id,
        turn_id: readRes.done_event.turn_id,
        timings: {
          first_token_ms:
            typeof readRes.done_event.timings?.first_token_ms === 'number'
              ? readRes.done_event.timings.first_token_ms
              : readRes.ttft_ms,
          total_ms:
            typeof readRes.done_event.timings?.total_ms === 'number'
              ? readRes.done_event.timings.total_ms
              : readRes.total_ms,
        },
        evaluation_trace: readRes.done_event.evaluation_trace ?? null,
      }
    : {
        answer: readRes.accumulated_tokens,
        timings: { first_token_ms: readRes.ttft_ms, total_ms: readRes.total_ms },
      };

  const run = buildRunFromCapturedStream({
    caseId: caseItem.id,
    runNumber: nextRunNumber,
    origin: 'regression_replay',
    roomId: isolatedRoomId,
    question: baselineRun.exact_question || caseItem.question,
    selectedContext,
    terminalStatus: readRes.terminal_status,
    terminalError: readRes.terminal_error,
    donePayload,
    startedAtIso,
    metadataOverrides: {
      // NEVER copy app_version, build_id, or corpus_version from baselineRun.
      app_version: options.appVersion?.trim()
        ? { value: options.appVersion.trim(), provenance: 'user_input' }
        : { value: 'unknown', provenance: 'unknown' },
      build_id: options.buildId?.trim()
        ? { value: options.buildId.trim(), provenance: 'user_input' }
        : { value: 'unknown', provenance: 'unknown' },
      corpus_version: options.corpusVersion?.trim()
        ? { value: options.corpusVersion.trim(), provenance: 'user_input' }
        : { value: 'unknown', provenance: 'unknown' },
      context_snapshot: replayContextSnapshotMeta,
    },
  });

  if (run.terminal_status === 'done') {
    run.automated_checks = runAutomatedMechanicalChecks(caseItem, run);
  }

  let savedRun = run;
  if (options.persistRun) {
    const persisted = await options.persistRun(run);
    if (persisted) savedRun = persisted;
  } else if (options.repository) {
    await options.repository.saveRun(run);
  }

  return {
    run: savedRun,
    isolated_room_id: isolatedRoomId,
    endpoint_called: '/api/chat/stream',
    context_limitation_note: contextLimitationNote,
  };
}

/**
 * Ensures an EvaluationRun has its mechanical `automated_checks` populated when terminal_status === 'done'.
 */
export function ensureRunAutomatedChecks(
  caseItem: EvaluationCase,
  run: EvaluationRun,
): EvaluationRun {
  if (run.terminal_status !== 'done' || run.automated_checks) {
    return run;
  }
  return {
    ...run,
    automated_checks: runAutomatedMechanicalChecks(caseItem, run),
  };
}

/**
 * Runs multiple selected cases sequentially through the actual `/api/chat/stream` path.
 */
export async function replayMultipleCasesSequentially(
  items: Array<{ caseItem: EvaluationCase; baselineRun: EvaluationRun }>,
  options: ReplayCaseOptions & {
    onProgress?: (index: number, total: number, caseItem: EvaluationCase) => void;
  },
): Promise<ReplayCaseResult[]> {
  const results: ReplayCaseResult[] = [];
  for (let i = 0; i < items.length; i++) {
    if (options.signal?.aborted) break;
    const { caseItem, baselineRun } = items[i];
    options.onProgress?.(i, items.length, caseItem);
    const res = await replayCaseViaActualChat(caseItem, baselineRun, options);
    results.push(res);
  }
  return results;
}
