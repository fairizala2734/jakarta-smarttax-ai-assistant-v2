import * as crypto from 'crypto';
import { SearchHit } from '../retrieval/hybrid-search.service';
import { AnswerReference } from './citation.util';
import { AiProfile } from '../config/env';

export const EVALUATION_TRACE_SCHEMA_VERSION = '1.0.0' as const;
export const DEFAULT_MAX_TRACE_HITS = 24;
export const DEFAULT_MAX_TRACE_BYTES = 128 * 1024; // 128 KiB

export interface TraceEvidenceItemPayload {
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

export interface MarkerEvidenceMappingPayload {
  prompt_marker: number | null;
  answer_marker: number | null;
  evidence_id: string;
  document_id?: string;
  complete: boolean;
}

export interface EvaluationTracePayload {
  schema_version: string;
  capture_mode: 'explicit_opt_in';
  retrieved_hits: TraceEvidenceItemPayload[];
  model_context_evidence: TraceEvidenceItemPayload[];
  final_citations: Array<{
    citation_number?: number;
    document_id?: string;
    title: string;
    article?: string;
    page?: number | string | null;
    source_format?: string;
    portal_label?: string;
    source_url?: string;
    pdf_url?: string;
    legal_path?: string;
    snippet?: string;
  }>;
  marker_mapping: MarkerEvidenceMappingPayload[];
  incomplete_mapping: boolean;
  truncated: boolean;
  truncation_reason: string | null;
  max_hits_limit: number;
  max_bytes_limit: number;
  trace_bytes: number;
  hit_set_hash: string | null;
  profile: AiProfile;
  model: string;
  mode: string;
  route: string;
}

export interface BuildEvaluationTraceInput {
  retrievedHits: SearchHit[];
  modelContextHits: SearchHit[];
  finalReferences: AnswerReference[];
  profile: AiProfile;
  model: string;
  mode: string;
  route: string;
  maxHits?: number;
  maxBytes?: number;
}

const NOP_RE = /\b\d{2}\.\d{2}\.\d{3}\.\d{3}\.\d{3}[-.]\d{4}\.\d\b/g;
const NIK_RE = /\b\d{16}\b/g;
const BEARER_TOKEN_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]+|(?:Token|ApiKey|API_KEY|Cookie|Set-Cookie)\s*[:=]\s*[^\s;,'"]+)/gi;
const PRIVATE_URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?[^\s)'"]*/gi;
const LOCAL_PATH_RE = /(?:[A-Za-z]:\\[^\s"'<>|]+|\/(?:Users|home|var|etc|tmp|mnt|opt)\/[^\s"'<>|]+)/g;

/**
 * Only authorized Admin may attach evaluation_trace when explicitly requested.
 * Client flag or legacy authEnabled=false NEVER elevates privileges.
 */
export function canAttachEvaluationTrace(params: {
  evaluationCapture?: boolean;
  authEnabled?: boolean;
  isAdmin?: boolean;
  allowLocalTrace?: boolean;
}): boolean {
  if (params.evaluationCapture !== true) return false;
  return params.isAdmin === true || params.allowLocalTrace === true;
}

/**
 * Identifies isolated evaluation/replay room IDs so production room-memory
 * summarization jobs are never queued for synthetic/replay test turns.
 */
export function isIsolatedEvaluationRoom(roomId?: string | null): boolean {
  if (!roomId || typeof roomId !== 'string') return false;
  const trimmed = roomId.trim().toLowerCase();
  return trimmed.startsWith('eval_replay_') || trimmed.startsWith('eval_test_');
}

export function sanitizeTraceText(raw: string | null | undefined, maxChars = 360): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(NOP_RE, '[NOP_REDACTED]')
    .replace(NIK_RE, '[NIK_REDACTED]')
    .replace(BEARER_TOKEN_RE, '[CREDENTIAL_REDACTED]')
    .replace(PRIVATE_URL_RE, '[PRIVATE_URL_REDACTED]')
    .replace(LOCAL_PATH_RE, '[LOCAL_PATH_REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sanitizeOptionalUrl(url: string | null | undefined): string | undefined {
  if (!url || typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (PRIVATE_URL_RE.test(trimmed) || /^file:/i.test(trimmed)) {
    PRIVATE_URL_RE.lastIndex = 0;
    return undefined;
  }
  PRIVATE_URL_RE.lastIndex = 0;
  return trimmed;
}

function evidenceIdentityForHit(hit: SearchHit, fallbackIndex: number): string {
  if (hit.chunk_id) return String(hit.chunk_id);
  const title = (hit.title || '').trim().toLowerCase();
  const legalPath = (hit.legal_path || '').trim().toLowerCase();
  const page = hit.page_number ?? '';
  return `${hit.document_id || 'doc'}|${title}|${legalPath}|${page}|${fallbackIndex}`;
}

function hitToTraceItem(hit: SearchHit, rank: number, maxSnippetChars: number): TraceEvidenceItemPayload {
  const anyHit = hit as unknown as Record<string, unknown>;
  const scoresObj =
    anyHit.scores && typeof anyHit.scores === 'object'
      ? (anyHit.scores as Record<string, unknown>)
      : null;
  const finiteNumber = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  const rawScore =
    finiteNumber(anyHit.score) ??
    finiteNumber(scoresObj?.final) ??
    finiteNumber(scoresObj?.rrf);
  const rawRerank =
    finiteNumber(scoresObj?.rerank_logit) ??
    finiteNumber(anyHit.rerank_logit) ??
    finiteNumber(anyHit.rerank_score) ??
    finiteNumber(scoresObj?.rerank);
  const sourceFormat = typeof anyHit.source_format === 'string' ? anyHit.source_format : undefined;
  const isInternal = sourceFormat === 'direct_pdf' || sourceFormat === 'direct_excel';
  return {
    evidence_id: evidenceIdentityForHit(hit, rank),
    chunk_id: hit.chunk_id ? String(hit.chunk_id) : undefined,
    document_id: hit.document_id ? String(hit.document_id) : undefined,
    rank,
    score: rawScore !== null && Number.isFinite(rawScore) ? Number(rawScore.toFixed(6)) : null,
    rerank_score:
      rawRerank !== null && Number.isFinite(rawRerank)
        ? Number(rawRerank.toFixed(6))
        : null,
    title: sanitizeTraceText(hit.title, 200) || undefined,
    article: sanitizeTraceText(hit.legal_path, 160) || undefined,
    page: hit.page_number ?? null,
    sheet: typeof anyHit.sheet_name === 'string' ? sanitizeTraceText(anyHit.sheet_name, 80) : null,
    row:
      typeof anyHit.row_number === 'number' || typeof anyHit.row_number === 'string'
        ? anyHit.row_number
        : null,
    revision: typeof anyHit.revision === 'string' ? sanitizeTraceText(anyHit.revision, 64) : undefined,
    snippet: sanitizeTraceText(hit.content, maxSnippetChars) || undefined,
    is_internal: isInternal,
  };
}

function normalizeMatchKey(title?: string | null, legalPath?: string | null, page?: number | string | null): string {
  return `${(title || '').trim().toLowerCase()}|${(legalPath || '').trim().toLowerCase()}|${page ?? ''}`;
}

export function buildEvaluationTrace(input: BuildEvaluationTraceInput): EvaluationTracePayload {
  const maxHits = Math.max(1, input.maxHits ?? DEFAULT_MAX_TRACE_HITS);
  const maxBytes = Math.max(2048, input.maxBytes ?? DEFAULT_MAX_TRACE_BYTES);

  const rawRetrieved = Array.isArray(input.retrievedHits) ? input.retrievedHits : [];
  const rawContext = Array.isArray(input.modelContextHits) ? input.modelContextHits : [];
  const rawRefs = Array.isArray(input.finalReferences) ? input.finalReferences : [];

  let truncated = false;
  const truncationReasons: string[] = [];

  const slicedRetrieved = rawRetrieved.slice(0, maxHits);
  if (rawRetrieved.length > maxHits) {
    truncated = true;
    truncationReasons.push(`retrieved_hits dipotong dari ${rawRetrieved.length} ke ${maxHits}`);
  }

  const slicedContext = rawContext.slice(0, maxHits);
  if (rawContext.length > maxHits) {
    truncated = true;
    truncationReasons.push(`model_context_evidence dipotong dari ${rawContext.length} ke ${maxHits}`);
  }

  const hitIdsForHash = rawRetrieved
    .map((h, i) => evidenceIdentityForHit(h, i + 1))
    .sort()
    .join('\n');
  const hitSetHash =
    hitIdsForHash.length > 0
      ? crypto.createHash('sha256').update(hitIdsForHash).digest('hex').slice(0, 24)
      : null;

  const buildPayload = (snippetChars: number, hitCap: number): EvaluationTracePayload => {
    const retItems = slicedRetrieved
      .slice(0, hitCap)
      .map((h, idx) => hitToTraceItem(h, idx + 1, snippetChars));
    const ctxItems = slicedContext
      .slice(0, hitCap)
      .map((h, idx) => hitToTraceItem(h, idx + 1, snippetChars));

    const citationEntries = rawRefs.slice(0, hitCap).map((ref, idx) => {
      const anyRef = ref as unknown as Record<string, unknown>;
      const title =
        sanitizeTraceText(
          String(anyRef.document_name || anyRef.doc_name || anyRef.title || `Sumber ${idx + 1}`),
          200,
        ) || `Sumber ${idx + 1}`;
      const rawSnippetSource =
        typeof anyRef.excerpt === 'string' && anyRef.excerpt.trim()
          ? anyRef.excerpt
          : typeof anyRef.snippet === 'string' && anyRef.snippet.trim()
            ? anyRef.snippet
            : typeof anyRef.text === 'string' && anyRef.text.trim()
              ? anyRef.text
              : null;
      const chunkId =
        typeof anyRef.chunk_id === 'string' && anyRef.chunk_id.trim()
          ? anyRef.chunk_id.trim()
          : undefined;
      const documentId =
        typeof anyRef.document_id === 'string' && anyRef.document_id.trim()
          ? anyRef.document_id.trim()
          : undefined;
      const citationNumber =
        typeof anyRef.citation_number === 'number'
          ? anyRef.citation_number
          : typeof anyRef.number === 'number'
            ? anyRef.number
            : typeof anyRef.index === 'number'
              ? anyRef.index
              : idx + 1;
      const page =
        typeof anyRef.page === 'number' || typeof anyRef.page === 'string'
          ? anyRef.page
          : typeof anyRef.page_number === 'number'
            ? anyRef.page_number
            : null;
      const legalPath =
        typeof anyRef.legal_path === 'string'
          ? sanitizeTraceText(anyRef.legal_path, 160) || undefined
          : undefined;
      return {
        internalChunkId: chunkId,
        citation: {
          citation_number: citationNumber,
          document_id: documentId,
          title,
          article: legalPath,
          page,
          source_format: typeof anyRef.source_format === 'string' ? anyRef.source_format : undefined,
          portal_label:
            typeof anyRef.portal_label === 'string' ? sanitizeTraceText(anyRef.portal_label, 120) : undefined,
          source_url: sanitizeOptionalUrl(typeof anyRef.source_url === 'string' ? anyRef.source_url : undefined),
          pdf_url: sanitizeOptionalUrl(typeof anyRef.pdf_url === 'string' ? anyRef.pdf_url : undefined),
          legal_path: legalPath,
          snippet:
            rawSnippetSource && snippetChars > 0
              ? sanitizeTraceText(rawSnippetSource, snippetChars) || undefined
              : undefined,
        },
      };
    });

    const finalCitations = citationEntries.map((entry) => entry.citation);

    // Map prompt markers (1-based index in modelContextHits) to final answer citation markers.
    // Strictly prefer chunk_id + document_id identity; reject ID conflicts, ambiguous duplicates,
    // or truncated/missing context evidence rather than producing false-complete mappings.
    const markerMapping: MarkerEvidenceMappingPayload[] = [];
    let incompleteMapping = rawRefs.length > hitCap;

    for (const { internalChunkId, citation: cit } of citationEntries) {
      let matchedIdx = -1;

      if (internalChunkId) {
        const chunkMatches: number[] = [];
        for (let i = 0; i < ctxItems.length; i++) {
          if (ctxItems[i].chunk_id === internalChunkId) {
            chunkMatches.push(i);
          }
        }
        if (chunkMatches.length === 1) {
          const candidate = ctxItems[chunkMatches[0]];
          const docConflict =
            Boolean(cit.document_id && candidate.document_id) &&
            cit.document_id !== candidate.document_id;
          if (!docConflict) {
            matchedIdx = chunkMatches[0];
          }
        }
      } else {
        // Legacy metadata fallback ONLY when chunk_id is absent AND match is unique without ID conflict
        const citLegal = (cit.legal_path || cit.article || '').trim().toLowerCase();
        const citKey = normalizeMatchKey(cit.title, cit.legal_path || cit.article, cit.page);
        const legacyMatches: number[] = [];

        for (let i = 0; i < ctxItems.length; i++) {
          const c = ctxItems[i];
          if (cit.document_id && c.document_id && cit.document_id !== c.document_id) {
            continue;
          }
          if (cit.document_id && !c.document_id) {
            continue;
          }
          if (cit.page != null && c.page != null && String(cit.page) !== String(c.page)) {
            continue;
          }
          const cLegal = (c.article || '').trim().toLowerCase();
          if (citLegal && cLegal && citLegal !== cLegal) {
            continue;
          }
          if (cit.document_id && c.document_id === cit.document_id) {
            if (!citLegal || cLegal === citLegal) {
              legacyMatches.push(i);
            }
          } else if (normalizeMatchKey(c.title, c.article, c.page) === citKey) {
            legacyMatches.push(i);
          }
        }

        if (legacyMatches.length === 1) {
          matchedIdx = legacyMatches[0];
        }
      }

      if (matchedIdx >= 0) {
        markerMapping.push({
          prompt_marker: matchedIdx + 1,
          answer_marker: cit.citation_number ?? null,
          evidence_id: ctxItems[matchedIdx].evidence_id,
          document_id: ctxItems[matchedIdx].document_id,
          complete: true,
        });
      } else {
        incompleteMapping = true;
        markerMapping.push({
          prompt_marker: null,
          answer_marker: cit.citation_number ?? null,
          evidence_id: `unmapped_citation_${cit.citation_number ?? markerMapping.length + 1}`,
          document_id: cit.document_id,
          complete: false,
        });
      }
    }

    const payload: EvaluationTracePayload = {
      schema_version: EVALUATION_TRACE_SCHEMA_VERSION,
      capture_mode: 'explicit_opt_in',
      retrieved_hits: retItems,
      model_context_evidence: ctxItems,
      final_citations: finalCitations,
      marker_mapping: markerMapping,
      incomplete_mapping: incompleteMapping,
      truncated,
      truncation_reason: truncationReasons.length > 0 ? truncationReasons.join('; ') : null,
      max_hits_limit: maxHits,
      max_bytes_limit: maxBytes,
      trace_bytes: 0,
      hit_set_hash: hitSetHash,
      profile: input.profile,
      model: input.model,
      mode: input.mode,
      route: input.route,
    };
    payload.trace_bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    return payload;
  };

  let currentSnippetChars = 320;
  let currentHitCap = maxHits;
  let result = buildPayload(currentSnippetChars, currentHitCap);

  while (result.trace_bytes > maxBytes && (currentSnippetChars > 0 || currentHitCap > 1)) {
    truncated = true;
    if (currentSnippetChars > 60) {
      currentSnippetChars = Math.floor(currentSnippetChars / 2);
    } else if (currentSnippetChars > 0) {
      currentSnippetChars = 0;
    } else {
      currentHitCap = Math.max(1, Math.floor(currentHitCap / 2));
    }
    if (!truncationReasons.some((r) => r.includes('batas byte'))) {
      truncationReasons.push(`jejak dipadatkan agar tidak melebihi batas byte (${maxBytes} B)`);
    }
    result = buildPayload(currentSnippetChars, currentHitCap);
  }

  return result;
}
