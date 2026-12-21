/**
 * Normalization, sanitization, validation, replay conversion, and comparability helpers
 * for multi-turn evaluation context snapshots (Tahap 1B-1b).
 *
 * Scope: evaluation context ONLY. Never mutates or restricts regular chat messages.
 */

import {
  ContextMessageSnapshot,
  ContextReferenceSnapshot,
  ContextReferenceStatus,
  ContextSnapshotCompleteness,
  ContextSnapshotMeta,
  EvaluationCase,
  EvaluationRun,
  TaskType,
} from '../types/responseQuality';
import {
  buildChatRequestHistory,
  CHAT_HISTORY_REFERENCE_WINDOW,
  ChatRequestHistoryEntry,
} from './chatRequestHistory';

export const MAX_CONTEXT_MESSAGES = 24;
export const MAX_CONTEXT_MESSAGE_CHARS = 4000;
export const MAX_CONTEXT_QUESTION_CHARS = 8000;
export const MAX_CONTEXT_REFERENCES_PER_MESSAGE = 12;
export const MAX_CONTEXT_EXCERPT_CHARS = 400;
export const MAX_CONTEXT_TITLE_CHARS = 300;
export const MAX_CONTEXT_LEGAL_PATH_CHARS = 300;
export const MAX_CONTEXT_ID_CHARS = 128;
export const MAX_CONTEXT_PAGE_CHARS = 32;
export const MAX_CONTEXT_SOURCE_TYPE_CHARS = 64;

const ALLOWED_REFERENCE_KEYS = new Set([
  'citation_number',
  'document_id',
  'chunk_id',
  'title',
  'page',
  'legal_path',
  'source_type',
  'excerpt',
  'is_internal',
]);

const FORBIDDEN_CONTEXT_KEYS = new Set([
  'system_prompt',
  'systemPrompt',
  'reasoning',
  'thinking',
  'cookie',
  'cookies',
  'access_token',
  'accessToken',
  'authorization',
  'csrf_token',
  'raw_history',
  'full_history',
  'source_url',
  'pdf_url',
  'url',
  'file_path',
  'local_path',
  'conversation_id',
  'personal_room_id',
  'chat_room_id',
  'source_conversation_id',
  'source_message_id',
  'actor_user_id',
  'created_by_user_id',
  'user_id',
  'owner_id',
]);

const INTERNAL_SOURCE_FORMATS = new Set(['direct_pdf', 'direct_excel']);

// Synthetic PII / credential / raw path / raw URL patterns — applied BEFORE truncation.
const NOP_RE = /\b\d{2}\.\d{2}\.\d{3}\.\d{3}\.\d{3}-\d{4}\.\d\b|\b\d{18}\b/g;
const NPWP_RE = /\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b|\b\d{15}\b/g;
const NIK_RE = /\b\d{16}\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CREDENTIAL_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}|(?:api[_-]?key|access[_-]?token|password|passwd|secret|cookie|authorization)\s*[:=]\s*[^\s,;'"`]{4,})/gi;
const RAW_URL_RE = /\b(?:https?:\/\/|file:\/\/)[^\s<>'")]+/gi;
const WINDOWS_PATH_RE = /\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*[^\\\s:*?"<>|]*/g;
const UNIX_USER_PATH_RE = /(?:^|[\s(])(\/(?:Users|home|var|etc|root)\/[^\s)'"]+)/g;

export interface RedactionResult {
  text: string;
  redacted: boolean;
  categories: string[];
}

/**
 * Redacts synthetic sensitive data (NIK, NOP, NPWP, email, credentials, raw URLs/paths)
 * BEFORE any truncation occurs so tokens spanning a truncation boundary cannot leak.
 */
export function redactSensitiveContextText(
  raw: string,
  options?: { redactUrlsAndPaths?: boolean },
): RedactionResult {
  let text = raw;
  const categories = new Set<string>();

  const apply = (re: RegExp, replacement: string, label: string) => {
    re.lastIndex = 0;
    if (re.test(text)) {
      re.lastIndex = 0;
      text = text.replace(re, replacement);
      categories.add(label);
    }
  };

  // Order matters: 18-digit NOP before 16-digit NIK before 15-digit NPWP.
  apply(NOP_RE, '[NOP_TEREDAKSI]', 'NOP');
  apply(NIK_RE, '[NIK_TEREDAKSI]', 'NIK');
  apply(NPWP_RE, '[NPWP_TEREDAKSI]', 'NPWP');
  apply(EMAIL_RE, '[EMAIL_TEREDAKSI]', 'email');
  apply(CREDENTIAL_RE, '[KREDENSIAL_TEREDAKSI]', 'kredensial');

  if (options?.redactUrlsAndPaths) {
    apply(RAW_URL_RE, '[URL_DIHILANGKAN]', 'URL');
    apply(WINDOWS_PATH_RE, '[PATH_DIHILANGKAN]', 'path');
    UNIX_USER_PATH_RE.lastIndex = 0;
    if (UNIX_USER_PATH_RE.test(text)) {
      UNIX_USER_PATH_RE.lastIndex = 0;
      text = text.replace(UNIX_USER_PATH_RE, (full, p1: string) =>
        full.replace(p1, '[PATH_DIHILANGKAN]'),
      );
      categories.add('path');
    }
  }

  return {
    text,
    redacted: categories.size > 0,
    categories: [...categories],
  };
}

export function detectSensitiveContextData(
  raw: string,
  options?: { checkUrlsAndPaths?: boolean },
): string[] {
  const res = redactSensitiveContextText(raw, {
    redactUrlsAndPaths: options?.checkUrlsAndPaths,
  });
  return res.categories;
}

function truncateClean(text: string, maxLen: number): { value: string; truncated: boolean } {
  if (text.length <= maxLen) return { value: text, truncated: false };
  return { value: text.slice(0, maxLen), truncated: true };
}

function isInternalReferenceLike(r: Record<string, unknown>): boolean {
  if (r.is_internal === true) return true;
  const fmt = typeof r.source_format === 'string' ? r.source_format.toLowerCase() : '';
  const st = typeof r.source_type === 'string' ? r.source_type.toLowerCase() : '';
  return INTERNAL_SOURCE_FORMATS.has(fmt) || INTERNAL_SOURCE_FORMATS.has(st);
}

export interface SanitizeReferencesResult {
  references: ContextReferenceSnapshot[];
  reference_status: ContextReferenceStatus;
  altered: boolean;
  reasons: string[];
  omitted_internal_count: number;
  has_internal_sources: boolean;
}

/**
 * Sanitizes raw chat/stream assistant references into the minimal safe
 * `ContextReferenceSnapshot` shape (max 12 refs, 400-char excerpt, 300 title/legal_path, 128 IDs).
 * Redacts sensitive data BEFORE truncation and marks when evidence is altered.
 */
export function sanitizeContextReferences(
  rawRefs: unknown,
  options?: { allowInternalSnippets?: boolean },
): SanitizeReferencesResult {
  if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
    return {
      references: [],
      reference_status: 'none_in_original',
      altered: false,
      reasons: [],
      omitted_internal_count: 0,
      has_internal_sources: false,
    };
  }

  const reasons: string[] = [];
  let altered = false;
  let omittedInternalCount = 0;
  let hasInternalSources = false;
  let anyTruncatedOrRedacted = false;

  const sliced = rawRefs.slice(0, MAX_CONTEXT_REFERENCES_PER_MESSAGE);
  if (rawRefs.length > MAX_CONTEXT_REFERENCES_PER_MESSAGE) {
    altered = true;
    anyTruncatedOrRedacted = true;
    reasons.push(
      `Jumlah referensi dibatasi dari ${rawRefs.length} menjadi maksimal ${MAX_CONTEXT_REFERENCES_PER_MESSAGE} per pesan asisten.`,
    );
  }

  const references: ContextReferenceSnapshot[] = [];

  for (let idx = 0; idx < sliced.length; idx++) {
    const item = sliced[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      altered = true;
      continue;
    }
    const r = item as Record<string, unknown>;
    const isInternal = isInternalReferenceLike(r);
    if (isInternal) hasInternalSources = true;

    // Citation number
    const rawNum =
      typeof r.citation_number === 'number'
        ? r.citation_number
        : typeof r.index === 'number'
          ? r.index
          : typeof r.number === 'number'
            ? r.number
            : idx + 1;
    const citationNumber =
      Number.isInteger(rawNum) && rawNum > 0 && rawNum <= 999 ? rawNum : idx + 1;

    // IDs
    const rawDocId = typeof r.document_id === 'string' ? r.document_id.trim() : '';
    const docIdRedacted = rawDocId
      ? redactSensitiveContextText(rawDocId, { redactUrlsAndPaths: true })
      : { text: '', redacted: false, categories: [] };
    const docIdCut = truncateClean(docIdRedacted.text, MAX_CONTEXT_ID_CHARS);
    if (docIdRedacted.redacted || docIdCut.truncated) {
      altered = true;
      anyTruncatedOrRedacted = true;
    }

    const rawChunkId = typeof r.chunk_id === 'string' ? r.chunk_id.trim() : '';
    const chunkIdRedacted = rawChunkId
      ? redactSensitiveContextText(rawChunkId, { redactUrlsAndPaths: true })
      : { text: '', redacted: false, categories: [] };
    const chunkIdCut = truncateClean(chunkIdRedacted.text, MAX_CONTEXT_ID_CHARS);
    if (chunkIdRedacted.redacted || chunkIdCut.truncated) {
      altered = true;
      anyTruncatedOrRedacted = true;
    }

    // Title
    const rawTitle = String(
      r.document_name || r.doc_name || r.title || `Sumber ${citationNumber}`,
    ).trim();
    const titleRedacted = redactSensitiveContextText(rawTitle, { redactUrlsAndPaths: true });
    const titleCut = truncateClean(titleRedacted.text, MAX_CONTEXT_TITLE_CHARS);
    if (titleRedacted.redacted || titleCut.truncated) {
      altered = true;
      anyTruncatedOrRedacted = true;
      if (titleRedacted.redacted) {
        reasons.push(`Judul referensi #${citationNumber} disaring (${titleRedacted.categories.join(', ')}).`);
      }
      if (titleCut.truncated) {
        reasons.push(`Judul referensi #${citationNumber} dipotong ke ${MAX_CONTEXT_TITLE_CHARS} karakter.`);
      }
    }

    // Legal path
    const rawLegalPath =
      typeof r.legal_path === 'string'
        ? r.legal_path.trim()
        : typeof r.article === 'string'
          ? r.article.trim()
          : '';
    const lpRedacted = rawLegalPath
      ? redactSensitiveContextText(rawLegalPath, { redactUrlsAndPaths: true })
      : { text: '', redacted: false, categories: [] };
    const lpCut = truncateClean(lpRedacted.text, MAX_CONTEXT_LEGAL_PATH_CHARS);
    if (lpRedacted.redacted || lpCut.truncated) {
      altered = true;
      anyTruncatedOrRedacted = true;
    }

    // Page
    let page: number | string | null = null;
    if (typeof r.page === 'number' && Number.isFinite(r.page)) {
      page = r.page;
    } else if (typeof r.page_number === 'number' && Number.isFinite(r.page_number)) {
      page = r.page_number;
    } else if (typeof r.page === 'string' && r.page.trim()) {
      page = r.page.trim().slice(0, MAX_CONTEXT_PAGE_CHARS);
    }

    // Source type
    const rawSourceType =
      typeof r.source_type === 'string'
        ? r.source_type.trim()
        : typeof r.source_format === 'string'
          ? r.source_format.trim()
          : '';
    const sourceType = rawSourceType ? rawSourceType.slice(0, MAX_CONTEXT_SOURCE_TYPE_CHARS) : null;

    // Excerpt / text — check if original text exceeded excerpt cap even when excerpt is shorter
    const rawFullText = typeof r.text === 'string' ? r.text.trim() : '';
    const rawExcerptSource =
      typeof r.excerpt === 'string' && r.excerpt.trim()
        ? r.excerpt.trim()
        : typeof r.snippet === 'string' && r.snippet.trim()
          ? r.snippet.trim()
          : rawFullText;

    let excerpt: string | null = null;
    if (isInternal && !options?.allowInternalSnippets) {
      if (rawExcerptSource) {
        omittedInternalCount += 1;
        altered = true;
        reasons.push(
          `Cuplikan sumber internal #${citationNumber} dihilangkan karena belum ada persetujuan khusus.`,
        );
      }
      excerpt = null;
    } else if (rawExcerptSource) {
      // Redact BEFORE truncating
      const exRedacted = redactSensitiveContextText(rawExcerptSource, { redactUrlsAndPaths: true });
      const exCut = truncateClean(exRedacted.text, MAX_CONTEXT_EXCERPT_CHARS);
      excerpt = exCut.value;
      if (exRedacted.redacted) {
        altered = true;
        anyTruncatedOrRedacted = true;
        reasons.push(
          `Cuplikan referensi #${citationNumber} disaring (${exRedacted.categories.join(', ')}) sebelum dipotong.`,
        );
      }
      if (exCut.truncated || (rawFullText.length > MAX_CONTEXT_EXCERPT_CHARS && rawFullText.length > excerpt.length)) {
        altered = true;
        anyTruncatedOrRedacted = true;
        reasons.push(
          `Cuplikan referensi #${citationNumber} lebih ringkas dari teks sumber asli (maks ${MAX_CONTEXT_EXCERPT_CHARS} karakter).`,
        );
      }
    }

    references.push({
      citation_number: citationNumber,
      ...(docIdCut.value ? { document_id: docIdCut.value } : {}),
      ...(chunkIdCut.value ? { chunk_id: chunkIdCut.value } : {}),
      title: titleCut.value || `Sumber ${citationNumber}`,
      ...(page !== null ? { page } : {}),
      ...(lpCut.value ? { legal_path: lpCut.value } : {}),
      ...(sourceType ? { source_type: sourceType } : {}),
      ...(excerpt !== null ? { excerpt } : {}),
      ...(isInternal ? { is_internal: true } : {}),
    });
  }

  let referenceStatus: ContextReferenceStatus = 'recorded';
  if (omittedInternalCount > 0) {
    referenceStatus = 'omitted_internal';
  } else if (anyTruncatedOrRedacted) {
    referenceStatus = 'truncated_or_redacted';
  }

  return {
    references,
    reference_status: referenceStatus,
    altered,
    reasons: [...new Set(reasons)],
    omitted_internal_count: omittedInternalCount,
    has_internal_sources: hasInternalSources,
  };
}

export function isLikelyCalculatorStateDependent(input: {
  taskType?: TaskType | string | null;
  requestMode?: string | null;
  route?: string | null;
  question?: string | null;
  selectedContext?: ContextMessageSnapshot[];
}): boolean {
  const hasPriorTurns = Array.isArray(input.selectedContext) && input.selectedContext.length > 0;
  if (!hasPriorTurns) {
    // Single-turn calculator questions do not rely on prior server room cache.
    return false;
  }
  if (input.taskType === 'dual_scenario_simulation') return true;
  if (input.requestMode && input.requestMode.toLowerCase() === 'kalkulator') return true;
  if (input.route && /calc|kalkulator/i.test(input.route)) return true;
  return false;
}

export interface BuildPreTargetSnapshotInput {
  /** Exact ordered prior messages before the target question. */
  priorMessages: ContextMessageSnapshot[];
  /** Indices into `priorMessages` chosen by Admin (any click order; output is strictly chronological). */
  selectedIndices: number[];
  requestTheme?: string | null;
  requestMode?: string | null;
  taskType?: TaskType | null;
  route?: string | null;
  allowInternalSnippets?: boolean;
  /** Strip message_id when targeting Team Admin or untrusted persistence. */
  stripMessageIds?: boolean;
}

export interface BuildPreTargetSnapshotResult {
  selected_context: ContextMessageSnapshot[];
  context_snapshot: ContextSnapshotMeta;
  validation_errors: string[];
  warnings: string[];
  total_reference_count: number;
  has_internal_sources: boolean;
}

/**
 * Builds the exact chronological `selected_context` and `context_snapshot` metadata
 * from Admin's selection.
 *
 * - Preserves original chronological order (never click order).
 * - Never surfaces references for assistant messages that were outside the original
 *   4-message effective window even if later messages are unchecked.
 * - Never silently truncates message content > 4000 chars or > 24 messages: reports
 *   explicit `validation_errors` so the user can reduce context before saving.
 */
export function buildPreTargetContextSnapshot(
  input: BuildPreTargetSnapshotInput,
): BuildPreTargetSnapshotResult {
  const original = Array.isArray(input.priorMessages) ? input.priorMessages : [];
  const originalCount = original.length;
  const originalRefWindowStart = Math.max(0, originalCount - CHAT_HISTORY_REFERENCE_WINDOW);

  // Deduplicate and sort strictly in original chronological order
  const sortedUniqueIndices = [...new Set(input.selectedIndices)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < originalCount)
    .sort((a, b) => a - b);

  const validationErrors: string[] = [];
  const warnings: string[] = [];
  const limitations: string[] = [];
  let evidenceAltered = false;
  let hasLegacyUnrecorded = false;
  let totalReferenceCount = 0;
  let hasInternalSources = false;

  if (sortedUniqueIndices.length > MAX_CONTEXT_MESSAGES) {
    validationErrors.push(
      `Jumlah pesan konteks terpilih (${sortedUniqueIndices.length}) melebihi batas maksimal ${MAX_CONTEXT_MESSAGES} pesan. Kurangi konteks terlebih dahulu.`,
    );
  }

  const subsetSelected = sortedUniqueIndices.length < originalCount;
  if (subsetSelected && originalCount > 0) {
    const msg = `Konteks dipilih sebagian (${sortedUniqueIndices.length} dari ${originalCount} pesan sebelum pertanyaan target).`;
    warnings.push(msg);
    limitations.push(msg);
  }

  const selectedContext: ContextMessageSnapshot[] = [];

  for (const origIdx of sortedUniqueIndices) {
    const rawMsg = original[origIdx];
    if (!rawMsg) continue;

    // Redact sensitive data in message content before validation/persistence
    const contentRedacted = redactSensitiveContextText(rawMsg.content || '', {
      redactUrlsAndPaths: false,
    });
    if (contentRedacted.redacted) {
      evidenceAltered = true;
      const reason = `Isi pesan konteks #${origIdx + 1} disaring (${contentRedacted.categories.join(', ')}).`;
      warnings.push(reason);
      limitations.push(reason);
    }

    if (contentRedacted.text.length > MAX_CONTEXT_MESSAGE_CHARS) {
      validationErrors.push(
        `Pesan konteks #${origIdx + 1} memiliki ${contentRedacted.text.length} karakter (batas maksimal ${MAX_CONTEXT_MESSAGE_CHARS} karakter). Kurangi konteks atau pilih pesan lain.`,
      );
    }

    const wasInOriginalRefWindow = origIdx >= originalRefWindowStart;
    const baseEntry: ContextMessageSnapshot = {
      ...(input.stripMessageIds || !rawMsg.message_id ? {} : { message_id: rawMsg.message_id }),
      role: rawMsg.role,
      content: contentRedacted.text,
      ...(rawMsg.timestamp ? { timestamp: rawMsg.timestamp } : {}),
    };

    if (rawMsg.role === 'assistant') {
      if (!wasInOriginalRefWindow) {
        // Step 6: Never surface references that were not sent in the original request
        baseEntry.had_effective_references = false;
        baseEntry.reference_status = 'none_in_original';
      } else if (rawMsg.reference_status === 'legacy_unrecorded') {
        hasLegacyUnrecorded = true;
        baseEntry.reference_status = 'legacy_unrecorded';
        limitations.push(
          `Pesan asisten #${origIdx + 1} berasal dari data lama yang tidak merekam referensi.`,
        );
      } else if (Array.isArray(rawMsg.references) && rawMsg.references.length > 0) {
        const sanitizedRefs = sanitizeContextReferences(rawMsg.references, {
          allowInternalSnippets: input.allowInternalSnippets,
        });
        if (sanitizedRefs.has_internal_sources) hasInternalSources = true;
        totalReferenceCount += sanitizedRefs.references.length;
        baseEntry.references = sanitizedRefs.references;
        baseEntry.had_effective_references = true;
        baseEntry.reference_status = sanitizedRefs.reference_status;
        if (sanitizedRefs.altered || rawMsg.evidence_altered || contentRedacted.redacted) {
          evidenceAltered = true;
          baseEntry.evidence_altered = true;
        }
        for (const r of sanitizedRefs.reasons) {
          warnings.push(r);
          limitations.push(r);
        }
      } else {
        baseEntry.had_effective_references = false;
        baseEntry.reference_status = rawMsg.reference_status || 'none_in_original';
        if (rawMsg.evidence_altered || contentRedacted.redacted) {
          evidenceAltered = true;
          baseEntry.evidence_altered = true;
        }
      }
    } else if (contentRedacted.redacted) {
      baseEntry.evidence_altered = true;
    }

    selectedContext.push(baseEntry);
  }

  const serverStateUnrecoverable = isLikelyCalculatorStateDependent({
    taskType: input.taskType,
    requestMode: input.requestMode,
    route: input.route,
    selectedContext,
  });
  if (serverStateUnrecoverable) {
    const note =
      'Kasus ini bergantung pada state server/kalkulator per room; replay mengirim history ke room baru dan tidak memulihkan cache kalkulator server.';
    warnings.push(note);
    limitations.push(note);
  }

  let completeness: ContextSnapshotCompleteness = 'complete';
  if (hasLegacyUnrecorded) {
    completeness = 'legacy_unrecorded';
  } else if (subsetSelected || evidenceAltered || serverStateUnrecoverable) {
    completeness = 'partial';
  }

  const contextSnapshot: ContextSnapshotMeta = {
    request_theme: input.requestTheme?.trim() || null,
    request_mode: input.requestMode?.trim() || null,
    original_message_count: originalCount,
    selected_message_count: selectedContext.length,
    completeness,
    limitations: [...new Set(limitations)],
    ...(evidenceAltered ? { evidence_altered: true } : {}),
    ...(serverStateUnrecoverable ? { server_state_unrecoverable: true } : {}),
    ...(input.allowInternalSnippets && hasInternalSources
      ? { internal_snippets_included: true }
      : {}),
  };

  return {
    selected_context: selectedContext,
    context_snapshot: contextSnapshot,
    validation_errors: validationErrors,
    warnings: [...new Set(warnings)],
    total_reference_count: totalReferenceCount,
    has_internal_sources: hasInternalSources,
  };
}

/**
 * Validates a `selected_context` + optional `context_snapshot` before persistence or replay.
 * Rejects forbidden keys, user-role references, oversized payloads, unredacted synthetic PII,
 * internal snippets without consent, and personal chat links.
 */
export function validateContextSnapshotForPersistence(
  selectedContext: unknown,
  contextSnapshot?: ContextSnapshotMeta | null,
  options?: { forbidMessageId?: boolean },
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(selectedContext)) {
    return { ok: false, errors: ['selected_context harus berupa array.'] };
  }
  if (selectedContext.length > MAX_CONTEXT_MESSAGES) {
    errors.push(
      `selected_context melebihi batas maksimal ${MAX_CONTEXT_MESSAGES} pesan (${selectedContext.length}).`,
    );
  }

  const internalAllowed = contextSnapshot?.internal_snippets_included === true;

  for (let i = 0; i < selectedContext.length; i++) {
    const item = selectedContext[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`selected_context[${i}] tidak valid.`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (FORBIDDEN_CONTEXT_KEYS.has(key)) {
        errors.push(`Field terlarang "${key}" tidak diizinkan pada selected_context[${i}].`);
      }
    }
    if (options?.forbidMessageId && rec.message_id !== undefined && rec.message_id !== null && rec.message_id !== '') {
      errors.push(`selected_context[${i}].message_id tidak diizinkan disimpan ke Tim Admin.`);
    }
    if (rec.role !== 'user' && rec.role !== 'assistant') {
      errors.push(`selected_context[${i}].role tidak valid.`);
    }
    if (typeof rec.content !== 'string' || !rec.content.trim()) {
      errors.push(`selected_context[${i}].content harus berupa string tidak kosong.`);
    } else {
      if (rec.content.length > MAX_CONTEXT_MESSAGE_CHARS) {
        errors.push(
          `selected_context[${i}].content melebihi batas ${MAX_CONTEXT_MESSAGE_CHARS} karakter (${rec.content.length}).`,
        );
      }
      const pii = detectSensitiveContextData(rec.content, { checkUrlsAndPaths: false });
      if (pii.length > 0) {
        errors.push(
          `selected_context[${i}].content mengandung data sensitif yang belum disaring (${pii.join(', ')}).`,
        );
      }
    }

    if (rec.references !== undefined) {
      if (rec.role === 'user') {
        errors.push(`selected_context[${i}] dengan role "user" tidak boleh memiliki references.`);
      } else if (!Array.isArray(rec.references)) {
        errors.push(`selected_context[${i}].references harus berupa array.`);
      } else {
        if (rec.references.length > MAX_CONTEXT_REFERENCES_PER_MESSAGE) {
          errors.push(
            `selected_context[${i}].references melebihi batas maksimal ${MAX_CONTEXT_REFERENCES_PER_MESSAGE}.`,
          );
        }
        for (let j = 0; j < rec.references.length; j++) {
          const ref = rec.references[j];
          if (!ref || typeof ref !== 'object' || Array.isArray(ref)) {
            errors.push(`selected_context[${i}].references[${j}] tidak valid.`);
            continue;
          }
          const rRec = ref as Record<string, unknown>;
          for (const rk of Object.keys(rRec)) {
            if (!ALLOWED_REFERENCE_KEYS.has(rk)) {
              errors.push(
                `Field "${rk}" tidak diizinkan pada selected_context[${i}].references[${j}].`,
              );
            }
          }
          if (
            typeof rRec.citation_number !== 'number' ||
            !Number.isInteger(rRec.citation_number) ||
            rRec.citation_number < 1 ||
            rRec.citation_number > 999
          ) {
            errors.push(`selected_context[${i}].references[${j}].citation_number tidak valid.`);
          }
          if (typeof rRec.title !== 'string' || !rRec.title.trim() || rRec.title.length > MAX_CONTEXT_TITLE_CHARS) {
            errors.push(`selected_context[${i}].references[${j}].title tidak valid atau melebihi ${MAX_CONTEXT_TITLE_CHARS} karakter.`);
          } else {
            const pii = detectSensitiveContextData(rRec.title, { checkUrlsAndPaths: true });
            if (pii.length > 0) {
              errors.push(`selected_context[${i}].references[${j}].title mengandung data terlarang (${pii.join(', ')}).`);
            }
          }
          if (rRec.document_id !== undefined && rRec.document_id !== null) {
            if (typeof rRec.document_id !== 'string' || rRec.document_id.length > MAX_CONTEXT_ID_CHARS) {
              errors.push(`selected_context[${i}].references[${j}].document_id tidak valid.`);
            }
          }
          if (rRec.chunk_id !== undefined && rRec.chunk_id !== null) {
            if (typeof rRec.chunk_id !== 'string' || rRec.chunk_id.length > MAX_CONTEXT_ID_CHARS) {
              errors.push(`selected_context[${i}].references[${j}].chunk_id tidak valid.`);
            }
          }
          if (rRec.legal_path !== undefined && rRec.legal_path !== null) {
            if (typeof rRec.legal_path !== 'string' || rRec.legal_path.length > MAX_CONTEXT_LEGAL_PATH_CHARS) {
              errors.push(`selected_context[${i}].references[${j}].legal_path tidak valid.`);
            } else {
              const pii = detectSensitiveContextData(rRec.legal_path, { checkUrlsAndPaths: true });
              if (pii.length > 0) {
                errors.push(`selected_context[${i}].references[${j}].legal_path mengandung data terlarang (${pii.join(', ')}).`);
              }
            }
          }
          if (rRec.excerpt !== undefined && rRec.excerpt !== null) {
            if (typeof rRec.excerpt !== 'string' || rRec.excerpt.length > MAX_CONTEXT_EXCERPT_CHARS) {
              errors.push(`selected_context[${i}].references[${j}].excerpt melebihi batas ${MAX_CONTEXT_EXCERPT_CHARS} karakter.`);
            } else {
              if (isInternalReferenceLike(rRec) && rRec.excerpt.trim().length > 0 && !internalAllowed) {
                errors.push(
                  `Cuplikan sumber internal pada selected_context[${i}].references[${j}] memerlukan persetujuan khusus.`,
                );
              }
              const pii = detectSensitiveContextData(rRec.excerpt, { checkUrlsAndPaths: true });
              if (pii.length > 0) {
                errors.push(`selected_context[${i}].references[${j}].excerpt mengandung data sensitif/terlarang (${pii.join(', ')}).`);
              }
            }
          }
        }
      }
    }
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/**
 * Converts a stored `selected_context` into the exact `/api/chat/stream` `history` payload
 * via the shared `buildChatRequestHistory` helper, using synthetic IDs and safe references
 * compatible with backend `extractPriorEvidenceHits`.
 */
export function buildReplayHistoryFromContext(
  selectedContext: readonly ContextMessageSnapshot[] | undefined,
  options?: { allowInternalSnippets?: boolean },
): ChatRequestHistoryEntry<Record<string, unknown>>[] {
  if (!Array.isArray(selectedContext) || selectedContext.length === 0) {
    return [];
  }

  const normalized = selectedContext.map((msg) => {
    if (msg.role === 'assistant' && Array.isArray(msg.references) && msg.references.length > 0) {
      const sanitized = sanitizeContextReferences(msg.references, {
        allowInternalSnippets: options?.allowInternalSnippets,
      });
      const apiRefs = sanitized.references.map((ref) => ({
        index: ref.citation_number,
        citation_number: ref.citation_number,
        ...(ref.document_id ? { document_id: ref.document_id } : {}),
        ...(ref.chunk_id ? { chunk_id: ref.chunk_id } : {}),
        document_name: ref.title,
        title: ref.title,
        ...(ref.page != null ? { page: ref.page } : {}),
        ...(typeof ref.page === 'number' ? { page_number: ref.page } : {}),
        ...(ref.legal_path ? { legal_path: ref.legal_path } : {}),
        ...(ref.source_type ? { source_type: ref.source_type } : {}),
        ...(ref.excerpt ? { excerpt: ref.excerpt, text: ref.excerpt } : {}),
      }));
      return {
        role: msg.role,
        content: msg.content,
        references: apiRefs,
      };
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });

  return buildChatRequestHistory(normalized, {
    syntheticIds: true,
    syntheticIdPrefix: 'eval_replay_ctx',
  });
}

export interface ReplayContextInspection {
  completeness: ContextSnapshotCompleteness;
  message_count: number;
  reference_count: number;
  is_legacy_missing_evidence: boolean;
  is_calculator_state_limited: boolean;
  limitations: string[];
  context_limitation_note: string | null;
}

/**
 * Inspects a baseline run's stored context to produce transparent warnings before replay
 * and on replay results.
 */
export function inspectRunContextForReplay(
  caseItem: EvaluationCase,
  baselineRun: EvaluationRun,
): ReplayContextInspection {
  const selectedContext = baselineRun.selected_context || [];
  const meta = baselineRun.metadata.context_snapshot ?? null;
  const limitations: string[] = [...(meta?.limitations ?? [])];

  let referenceCount = 0;
  let hasLegacyAssistantWithoutRefStatus = false;

  const refWindowStart = Math.max(0, selectedContext.length - CHAT_HISTORY_REFERENCE_WINDOW);
  selectedContext.forEach((msg, idx) => {
    if (msg.role === 'assistant') {
      if (Array.isArray(msg.references)) {
        referenceCount += msg.references.length;
      }
      if (idx >= refWindowStart) {
        if (msg.reference_status === 'legacy_unrecorded') {
          hasLegacyAssistantWithoutRefStatus = true;
        } else if (
          !msg.reference_status &&
          (!Array.isArray(msg.references) || msg.references.length === 0) &&
          !meta
        ) {
          hasLegacyAssistantWithoutRefStatus = true;
        }
      }
    }
  });

  const isLegacyMultiTurnEmpty =
    caseItem.task_type === 'multi_turn' && selectedContext.length === 0;
  const isLegacyMissingEvidence = isLegacyMultiTurnEmpty || hasLegacyAssistantWithoutRefStatus;

  if (isLegacyMultiTurnEmpty) {
    limitations.push(
      'Kasus multi-turn lama ini tidak memiliki konteks percakapan tersimpan; replay terbatas hanya mengirim pertanyaan target.',
    );
  } else if (hasLegacyAssistantWithoutRefStatus) {
    limitations.push(
      'Data percakapan lama tidak merekam referensi/bukti pesan asisten sebelumnya; replay terbatas hanya membawa teks percakapan.',
    );
  }

  const isCalculatorStateLimited =
    Boolean(meta?.server_state_unrecoverable) ||
    isLikelyCalculatorStateDependent({
      taskType: caseItem.task_type,
      requestMode: meta?.request_mode ?? baselineRun.metadata.mode.value,
      route: baselineRun.metadata.route.value,
      selectedContext,
    });

  if (isCalculatorStateLimited) {
    limitations.push(
      'Replay hanya mengulang pertanyaan target pada room baru dan tidak memulihkan state/cache kalkulator server.',
    );
  }

  let completeness: ContextSnapshotCompleteness = meta?.completeness ?? 'unknown';
  if (isLegacyMissingEvidence) {
    completeness = 'legacy_unrecorded';
  } else if (meta) {
    completeness = meta.completeness;
    if (
      completeness === 'complete' &&
      (meta.selected_message_count !== selectedContext.length ||
        meta.original_message_count !== selectedContext.length ||
        meta.evidence_altered ||
        isCalculatorStateLimited)
    ) {
      completeness = 'partial';
    }
  } else if (selectedContext.length === 0 && caseItem.task_type !== 'multi_turn') {
    completeness = 'complete';
  } else {
    completeness = 'unknown';
  }

  const uniqueLimitations = [...new Set(limitations)];
  return {
    completeness,
    message_count: selectedContext.length,
    reference_count: referenceCount,
    is_legacy_missing_evidence: isLegacyMissingEvidence,
    is_calculator_state_limited: isCalculatorStateLimited,
    limitations: uniqueLimitations,
    context_limitation_note: uniqueLimitations.length > 0 ? uniqueLimitations.join(' ') : null,
  };
}

interface NormalizedEffectiveRef {
  citation_number: number;
  document_id: string;
  chunk_id: string;
  title: string;
  page: string;
  legal_path: string;
  excerpt: string;
}

function normalizeEffectiveRefsForCompare(
  msg: ContextMessageSnapshot,
): NormalizedEffectiveRef[] {
  if (msg.role !== 'assistant' || !Array.isArray(msg.references)) return [];
  return msg.references.map((r, idx) => ({
    citation_number: r.citation_number ?? idx + 1,
    document_id: (r.document_id || '').trim(),
    chunk_id: (r.chunk_id || '').trim(),
    title: (r.title || '').trim(),
    page: r.page == null ? '' : String(r.page).trim(),
    legal_path: (r.legal_path || '').trim(),
    excerpt: (r.excerpt || '').trim().replace(/\s+/g, ' '),
  }));
}

export interface EffectiveContextComparisonResult {
  comparable: boolean;
  reasons: string[];
  baseline_completeness: ContextSnapshotCompleteness;
  candidate_completeness: ContextSnapshotCompleteness;
}

/**
 * Compares the effective conversation context between two runs:
 * - Request theme and mode
 * - Message count, roles, exact order, and normalized content (ignoring temp IDs & timestamps)
 * - Assistant references in the effective 4-message window (chunk_id, document_id, title, page, legal_path, excerpt)
 * - Completeness, legacy gaps, altered evidence, and unrecoverable server state (e.g., calculator cache)
 */
export function compareEffectiveRunContexts(
  baseline: EvaluationRun,
  candidate: EvaluationRun,
  caseItem?: Pick<EvaluationCase, 'task_type' | 'theme'> | null,
): EffectiveContextComparisonResult {
  const reasons: string[] = [];

  const bCtx = baseline.selected_context || [];
  const cCtx = candidate.selected_context || [];
  const bMeta = baseline.metadata.context_snapshot ?? null;
  const cMeta = candidate.metadata.context_snapshot ?? null;
  const taskType = caseItem?.task_type;

  // 1. Check completeness & server-state dependency for each run
  const inferCompleteness = (
    ctx: ContextMessageSnapshot[],
    meta: ContextSnapshotMeta | null,
  ): ContextSnapshotCompleteness => {
    const refWindowStart = Math.max(0, ctx.length - CHAT_HISTORY_REFERENCE_WINDOW);
    const hasLegacyAssistant = ctx.some(
      (m, idx) =>
        m.role === 'assistant' &&
        idx >= refWindowStart &&
        (m.reference_status === 'legacy_unrecorded' ||
          (!m.reference_status && (!m.references || m.references.length === 0) && !meta)),
    );
    if (taskType === 'multi_turn' && ctx.length === 0) return 'legacy_unrecorded';
    if (hasLegacyAssistant) return 'legacy_unrecorded';
    if (meta) {
      if (
        meta.completeness === 'complete' &&
        (meta.selected_message_count !== ctx.length ||
          meta.original_message_count !== ctx.length ||
          meta.evidence_altered ||
          meta.server_state_unrecoverable)
      ) {
        return 'partial';
      }
      return meta.completeness;
    }
    // Single-turn with no context messages is trivially complete unless multi_turn
    return ctx.length === 0 ? 'complete' : 'unknown';
  };

  const bComp = inferCompleteness(bCtx, bMeta);
  const cComp = inferCompleteness(cCtx, cMeta);

  // Server state dependency (calculator cache)
  const bCalcLimited =
    Boolean(bMeta?.server_state_unrecoverable) ||
    isLikelyCalculatorStateDependent({
      taskType,
      requestMode: bMeta?.request_mode ?? baseline.metadata.mode.value,
      route: baseline.metadata.route.value,
      selectedContext: bCtx,
    });
  const cCalcLimited =
    Boolean(cMeta?.server_state_unrecoverable) ||
    isLikelyCalculatorStateDependent({
      taskType,
      requestMode: cMeta?.request_mode ?? candidate.metadata.mode.value,
      route: candidate.metadata.route.value,
      selectedContext: cCtx,
    });
  if (
    (bCalcLimited || cCalcLimited) &&
    (bCtx.length > 0 || cCtx.length > 0 || taskType === 'multi_turn' || taskType === 'dual_scenario_simulation')
  ) {
    reasons.push(
      'Kasus bergantung pada state server/kalkulator yang tidak dipulihkan saat replay di room baru; tidak dapat disimpulkan otomatis meningkat/menurun.',
    );
  }

  // Non-complete context guards
  if (bComp !== 'complete' || cComp !== 'complete') {
    if (bComp === 'legacy_unrecorded' || cComp === 'legacy_unrecorded') {
      reasons.push(
        'Konteks multi-turn tidak memiliki bukti kelengkapan atau referensi historis tidak terekam (data lama); hanya tersedia untuk peninjauan manual.',
      );
    } else if (bComp === 'partial' || cComp === 'partial') {
      reasons.push(
        'Konteks percakapan dikurangi, disaring, atau dipotong (parsial); tidak sebanding untuk delta otomatis.',
      );
    } else {
      reasons.push(
        'Status kelengkapan konteks percakapan tidak diketahui (unknown); tidak sebanding untuk delta otomatis.',
      );
    }
  }

  // 2. Request theme & mode comparison
  const bTheme = (bMeta?.request_theme || caseItem?.theme || '').trim().toLowerCase();
  const cTheme = (cMeta?.request_theme || caseItem?.theme || '').trim().toLowerCase();
  if (bTheme && cTheme && bTheme !== cTheme) {
    reasons.push(
      `Tema permintaan berbeda (${bMeta?.request_theme || caseItem?.theme} vs ${cMeta?.request_theme || caseItem?.theme}).`,
    );
  }

  const bMode = (bMeta?.request_mode || (baseline.metadata.mode.value !== 'unknown' ? baseline.metadata.mode.value : '')).trim().toLowerCase();
  const cMode = (cMeta?.request_mode || (candidate.metadata.mode.value !== 'unknown' ? candidate.metadata.mode.value : '')).trim().toLowerCase();
  if (bMode && cMode && bMode !== cMode) {
    reasons.push(`Mode permintaan berbeda (${bMode} vs ${cMode}).`);
  }

  // 3. Effective message sequence, roles, content, and effective assistant references
  if (bCtx.length !== cCtx.length) {
    reasons.push(`Jumlah pesan konteks berbeda (${bCtx.length} vs ${cCtx.length}).`);
  } else {
    const refWindowStart = Math.max(0, bCtx.length - CHAT_HISTORY_REFERENCE_WINDOW);
    let contentOrRoleDiff = false;
    let refDiffDetail: string | null = null;

    for (let i = 0; i < bCtx.length; i++) {
      const bm = bCtx[i];
      const cm = cCtx[i];
      const bText = bm.content.trim().replace(/\s+/g, ' ');
      const cText = cm.content.trim().replace(/\s+/g, ' ');
      if (bm.role !== cm.role || bText !== cText) {
        contentOrRoleDiff = true;
        break;
      }

      if (i >= refWindowStart && bm.role === 'assistant') {
        const bRefs = normalizeEffectiveRefsForCompare(bm);
        const cRefs = normalizeEffectiveRefsForCompare(cm);
        if (bRefs.length !== cRefs.length) {
          refDiffDetail = `Jumlah referensi bukti pada pesan konteks #${i + 1} berbeda (${bRefs.length} vs ${cRefs.length}).`;
          break;
        }
        for (let r = 0; r < bRefs.length; r++) {
          const br = bRefs[r];
          const cr = cRefs[r];
          if (br.chunk_id !== cr.chunk_id || br.document_id !== cr.document_id) {
            refDiffDetail = `Identitas dokumen/chunk bukti pada pesan konteks #${i + 1} referensi #${r + 1} berbeda (${br.document_id || '—'}/${br.chunk_id || '—'} vs ${cr.document_id || '—'}/${cr.chunk_id || '—'}).`;
            break;
          }
          if (br.title !== cr.title || br.page !== cr.page || br.legal_path !== cr.legal_path) {
            refDiffDetail = `Metadata sumber bukti pada pesan konteks #${i + 1} referensi #${r + 1} berbeda.`;
            break;
          }
          if (br.excerpt !== cr.excerpt) {
            refDiffDetail = `Isi cuplikan bukti pada pesan konteks #${i + 1} referensi #${r + 1} berbeda.`;
            break;
          }
        }
        if (refDiffDetail) break;
      }
    }

    if (contentOrRoleDiff) {
      reasons.push('Urutan, peran, atau isi konteks percakapan sebelumnya berbeda.');
    }
    if (refDiffDetail) {
      reasons.push(refDiffDetail);
    }
  }

  return {
    comparable: reasons.length === 0,
    reasons,
    baseline_completeness: bComp,
    candidate_completeness: cComp,
  };
}
