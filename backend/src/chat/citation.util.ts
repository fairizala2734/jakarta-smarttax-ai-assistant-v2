import { SearchHit } from '../retrieval/hybrid-search.service';

export interface AnswerReference {
  number: number;
  index: number;
  document_id: string;
  chunk_id: string;
  document_name: string;
  doc_name: string;
  title: string;
  source_type: string;
  page: number | null;
  page_number: number | null;
  legal_path: string | null;
  text: string;
  excerpt: string;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
  legal_status: string | null;
}

const STOPWORDS = new Set([
  'yang', 'dari', 'untuk', 'pada', 'dengan', 'atau', 'oleh', 'dalam', 'atas',
  'adalah', 'sebagai', 'dapat', 'tidak', 'akan', 'tersebut', 'sesuai', 'yaitu',
  'serta', 'karena', 'jika', 'maka', 'bahwa', 'secara', 'berikut', 'menurut',
  'berdasarkan', 'ketentuan', 'peraturan', 'daerah', 'jakarta', 'tahun', 'nomor',
]);

function significantTokens(text: string): Set<string> {
  const tokens = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9%,.]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
  return new Set(tokens);
}

/**
 * Fallback inline citation injector (paritas v1 compact fallback):
 * When a small model (e.g. qwen3:1.7b) answers from RAG context but omits [k] tags,
 * attach grounded [k] markers to substantive lines based on lexical/number overlap
 * with the top retrieved chunks so badges and Source Panel stay 100% synced.
 */
function injectGroundedFallbackCitations(
  answerText: string,
  hits: SearchHit[],
): string {
  const trimmed = answerText.trim();
  if (!trimmed || hits.length === 0) return trimmed;
  // Do not inject citations into pure refusal / not-found replies
  if (
    /^(?:maaf,?\s*)?(?:tidak\s+ada\s+informasi|informasi\s+tersebut\s+belum\s+ditemukan|topik\s+ini\s+berada\s+di\s+luar)/i.test(
      trimmed,
    )
  ) {
    return trimmed;
  }

  const candidateHits = hits.slice(0, Math.min(hits.length, 4));
  const hitTokens = candidateHits.map((h) => ({
    tokens: significantTokens(`${h.title} ${h.legal_path || ''} ${h.content}`),
    titleLower: `${h.title} ${h.legal_path || ''}`.toLowerCase(),
  }));

  const lines = trimmed.split('\n');
  let injectedCount = 0;

  const updated = lines.map((line) => {
    const clean = line.trim();
    // Skip blank lines, markdown headers/dividers, short lead-ins ending with ":", or calculator result rows
    if (
      clean.length < 24 ||
      /^#{1,6}\s/.test(clean) ||
      /^[-*_]{3,}$/.test(clean) ||
      clean.endsWith(':') ||
      /^\*Catatan:/i.test(clean) ||
      /^(?:\d+\.|[-*])\s*\*\*(?:NJOP|NJOPTKP|NJOPKP|Dasar\s+Pengenaan|Pokok|Denda|Total)/i.test(clean)
    ) {
      return line;
    }

    const lineToks = significantTokens(clean);
    if (lineToks.size === 0) return line;

    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < hitTokens.length; i++) {
      let overlap = 0;
      for (const tok of lineToks) {
        if (hitTokens[i].tokens.has(tok)) overlap++;
      }
      // Bonus if line explicitly cites a Pasal mentioned in this chunk
      const pasalMatch = clean.match(/\bpasal\s+(\d+[a-z]?)\b/i);
      if (pasalMatch && hitTokens[i].titleLower.includes(`pasal ${pasalMatch[1].toLowerCase()}`)) {
        overlap += 3;
      }
      if (overlap > bestScore) {
        bestScore = overlap;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0 && bestScore >= 2) {
      injectedCount++;
      const marker = `[${bestIdx + 1}]`;
      if (/[.!?]$/.test(clean)) {
        return line.replace(/([.!?])\s*$/, ` ${marker}$1`);
      }
      return `${line.trimEnd()} ${marker}`;
    }
    return line;
  });

  if (injectedCount === 0) {
    // Guarantee at least the primary source [1] is linked to the first substantive line
    for (let i = 0; i < updated.length; i++) {
      const clean = updated[i].trim();
      if (clean.length >= 20 && !clean.endsWith(':')) {
        updated[i] = /[.!?]$/.test(clean)
          ? updated[i].replace(/([.!?])\s*$/, ' [1]$1')
          : `${updated[i].trimEnd()} [1]`;
        break;
      }
    }
  }

  return updated.join('\n');
}

/**
 * Removes degenerate repetition-loop paragraphs or list items emitted by small local LLMs
 * (both blank-line-separated and single-newline lists), while NEVER merging distinct tax
 * rules that differ in any numeric value/percentage/Pasal/Ayat (e.g. 40% vs 60%).
 */
export function deduplicateRepeatedBlocks(text: string): string {
  const lines = text.split('\n');
  if (lines.length < 2) return text;

  type Sig = { toks: Set<string>; numsKey: string; isList: boolean };
  const seen: Sig[] = [];
  const keptLines: string[] = [];
  let droppedAny = false;

  const extractSig = (raw: string): { sig: Sig; eligible: boolean } => {
    const trimmedRaw = raw.trim();
    const isList = /^(?:\d+[.)]|[-*•])\s+/.test(trimmedRaw);
    const stripped = trimmedRaw
      .replace(/^(?:\d+[.)]|[-*•])\s*/, '')
      .replace(/\[\d+\]/g, '')
      .toLowerCase();
    const nums = (stripped.match(/\d+(?:[.,]\d+)?%?/g) || []).sort();
    const toks = new Set(
      (stripped.match(/[a-z0-9]{3,}/g) || []).filter((t) => !STOPWORDS.has(t)),
    );
    return {
      sig: { toks, numsKey: nums.join('|'), isList },
      eligible: stripped.length >= 45 && toks.size >= 5,
    };
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      // Avoid stacking multiple blank lines after dropping a duplicate block
      if (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() !== '') {
        keptLines.push(line);
      }
      continue;
    }
    const { sig, eligible } = extractSig(line);
    let isDup = false;
    if (eligible) {
      for (const prev of seen) {
        // Only deduplicate same-structure repeats (list item vs list item, prose vs prose)
        // so structured bullet breakdowns below an opening summary sentence are never stripped.
        if (prev.isList !== sig.isList) continue;
        if (prev.numsKey !== sig.numsKey) continue;
        let inter = 0;
        for (const t of sig.toks) if (prev.toks.has(t)) inter++;
        const union = sig.toks.size + prev.toks.size - inter;
        if (union > 0 && inter / union >= 0.8) {
          isDup = true;
          break;
        }
      }
    }
    if (isDup) {
      droppedAny = true;
      continue;
    }
    keptLines.push(line);
    if (eligible) seen.push(sig);
  }

  // Trim trailing blank lines and any dangling lead-in header ending with ':'
  // left orphaned after dropping duplicate bullet/paragraph blocks beneath it.
  while (
    keptLines.length > 0 &&
    (keptLines[keptLines.length - 1].trim() === '' ||
      (droppedAny && /:\s*$/.test(keptLines[keptLines.length - 1].trim())))
  ) {
    keptLines.pop();
  }

  if (!droppedAny) return text;

  // Renumber contiguous numbered list items if any duplicate was dropped
  let listCounter = 0;
  let inList = false;
  const renumbered = keptLines.map((line) => {
    const m = line.match(/^(\s*)(\d+)([.)]\s+)(.*)$/);
    if (m) {
      listCounter = inList ? listCounter + 1 : 1;
      inList = true;
      return `${m[1]}${listCounter}${m[3]}${m[4]}`;
    }
    if (line.trim() !== '') {
      inList = false;
      listCounter = 0;
    }
    return line;
  });

  return renumbered.join('\n');
}

/**
 * Remaps model citation markers [k] into strictly sequential [1], [2], ...
 * and returns references matching the exact v1 Frontend Panel Sumber v2 contract.
 */
/**
 * Deterministically converts simple inline LaTeX math spans (e.g. `$\le 10.000 \text{ m}^2$`,
 * `$> 10.000 \text{ m}^2$`, `$0,5\%$`, `$\le 4$`) into clean plain-text Unicode symbols.
 * Strictly scoped to `$...$` spans containing LaTeX commands, comparison operators, or `^2`/`^3`
 * so ordinary currency values are never altered.
 */
export function normalizeInlineLatex(text: string): string {
  if (!text || !text.includes('$')) return text;
  return text.replace(/\$([^$\n]{1,80})\$/g, (full, inner: string) => {
    const hasLatexOrMath =
      /\\(?:le|leq|ge|geq|times|cdot|text|mathrm|%|lt|gt)\b|\\[%{}]|\^[23]\b|^[<>]\s*\d/.test(
        inner.trim(),
      );
    if (!hasLatexOrMath) return full;
    return inner
      .replace(/\\(?:le|leq)\b/g, '≤')
      .replace(/\\(?:ge|geq)\b/g, '≥')
      .replace(/\\times\b/g, '×')
      .replace(/\\cdot\b/g, '·')
      .replace(/\\(?:text|mathrm)\{([^}]*)\}/g, '$1')
      .replace(/\\%/g, '%')
      .replace(/\^2\b/g, '²')
      .replace(/\^3\b/g, '³')
      .replace(/[{}]/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  });
}

/**
 * Deterministic Pasal-to-Citation alignment:
 * Whenever a clause names an explicit "Pasal N" immediately adjacent to a citation marker [k],
 * verifies that hits[k-1] actually corresponds to Pasal N. If the LLM shifted indices (e.g. off-by-one),
 * rebinds [k] to the true matching hit in `hits`, or strips the mismatched marker if absent.
 */
export function alignPasalCitations(text: string, hits: SearchHit[]): string {
  if (!text || !hits.length) return text;
  const hitMatchesPasal = (h: SearchHit, pasalNum: string): boolean => {
    const lp = (h.legal_path || '').replace(/\s{2,}/g, ' ');
    const re = new RegExp(`\\bPasal\\s+${pasalNum}\\b`, 'i');
    return re.test(lp) || re.test(h.content || '');
  };
  const findBestHitIndexForPasal = (pasalNum: string): number => {
    const re = new RegExp(`\\bPasal\\s+${pasalNum}\\b`, 'i');
    const byPath = hits.findIndex((h) => re.test((h.legal_path || '').replace(/\s{2,}/g, ' ')));
    if (byPath >= 0) return byPath;
    return hits.findIndex((h) => re.test(h.content || ''));
  };

  // Pattern A: "[k] (Pasal N ...)" or "[k] Pasal N"
  let out = text.replace(
    /\[(\d{1,4})[a-z]?\](\s*\(?\s*Pasal\s+(\d{1,3})\b)/gi,
    (full, numStr: string, trailing: string, pasalNum: string) => {
      const idx = Number(numStr);
      if (idx >= 1 && idx <= hits.length && hitMatchesPasal(hits[idx - 1], pasalNum)) {
        return full;
      }
      const trueIdx = findBestHitIndexForPasal(pasalNum);
      return trueIdx >= 0 ? `[${trueIdx + 1}]${trailing}` : trailing.trimStart();
    },
  );

  // Pattern B: "Pasal N ... [k]" (within 40 chars on the same line, without another Pasal in between)
  out = out.replace(
    /(\bPasal\s+(\d{1,3})\b(?:(?!\bPasal\s+\d)[^\n[\]]){0,40})\[(\d{1,4})[a-z]?\]/gi,
    (full, prefix: string, pasalNum: string, numStr: string) => {
      const idx = Number(numStr);
      if (idx >= 1 && idx <= hits.length && hitMatchesPasal(hits[idx - 1], pasalNum)) {
        return full;
      }
      const trueIdx = findBestHitIndexForPasal(pasalNum);
      return trueIdx >= 0 ? `${prefix}[${trueIdx + 1}]` : prefix.trimEnd();
    },
  );

  return out;
}

export function remapSequentialCitations(
  answerText: string,
  hits: SearchHit[],
  startNumber = 1,
  options?: { skipFallbackInjection?: boolean },
): { answer: string; references: AnswerReference[] } {
  const safeStart =
    Number.isInteger(startNumber) && startNumber >= 1 ? startNumber : 1;
  // Normalize malformed model wrappers like [referensi: [1]] or [Referensi: 1] -> [1]
  // and clean any inline LaTeX math operators/units into readable plain text.
  const cleanedAnswer = alignPasalCitations(
    normalizeInlineLatex(deduplicateRepeatedBlocks(answerText))
      .replace(/\[(?:referensi|kutipan|sumber)\s*:\s*\[(\d{1,4}[a-z]?)\]\]/gi, '[$1]')
      .replace(/\[(?:referensi|kutipan|sumber)\s*:\s*(\d{1,4}[a-z]?)\]/gi, '[$1]'),
    hits,
  );

  const hasAnyValidMarker = /\[\d{1,4}[a-z]?\]/i.test(cleanedAnswer);
  const workingText =
    !hasAnyValidMarker && hits.length > 0 && !options?.skipFallbackInjection
      ? injectGroundedFallbackCitations(cleanedAnswer, hits)
      : cleanedAnswer;

  const oldToNew = new Map<number, number>();
  const orderedHits: SearchHit[] = [];

  const remapped = workingText.replace(/\[(\d{1,4})[a-z]?\]/gi, (_match, numStr) => {
    const idx = Number(numStr);
    // Support both 1-based local prompt indices [1..hits.length] and already-offset indices [safeStart..safeStart+hits.length-1]
    const hitOffset =
      Number.isInteger(idx) && idx >= 1 && idx <= hits.length
        ? idx - 1
        : safeStart > 1 &&
            Number.isInteger(idx) &&
            idx >= safeStart &&
            idx < safeStart + hits.length
          ? idx - safeStart
          : -1;
    if (hitOffset < 0) {
      return '';
    }
    let nextNum = oldToNew.get(hitOffset);
    if (!nextNum) {
      nextNum = safeStart + orderedHits.length;
      oldToNew.set(hitOffset, nextNum);
      orderedHits.push(hits[hitOffset]);
    }
    return `[${nextNum}]`;
  });

  const references: AnswerReference[] = orderedHits.map((h, i) => ({
    number: safeStart + i,
    index: safeStart + i,
    document_id: h.document_id,
    chunk_id: h.chunk_id,
    document_name: h.title,
    doc_name: h.title,
    title: h.title,
    source_type: 'pdf_regulasi',
    page: h.page_number,
    page_number: h.page_number,
    legal_path: h.legal_path,
    text: h.content,
    excerpt: h.content.slice(0, 360),
    source_url: h.source_url,
    pdf_url: h.pdf_url,
    portal_label: h.portal_label,
    pdf_mode: h.pdf_mode,
    legal_status: h.legal_status,
  }));

  return {
    answer: remapped.replace(/\s+([.,;:])/g, '$1').trim(),
    references,
  };
}

const SAFE_URL_RE = /^(?:https?:\/\/|\/)/i;

function sanitizeOptionalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, 1000);
  return SAFE_URL_RE.test(trimmed) ? trimmed : null;
}

function sanitizeOptionalString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function sanitizeRequiredString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function sanitizeOptionalInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return n >= 0 ? n : null;
}

/**
 * Sanitizes client-supplied AnswerReference[] before echoing them back in SSE `done`
 * (caps length, allow-lists fields, and strips unsafe URL schemes like `javascript:`).
 */
export function sanitizeClientReferences(
  rawRefs: unknown,
  maxItems = 12,
): AnswerReference[] {
  if (!Array.isArray(rawRefs) || maxItems <= 0) return [];
  const safe: AnswerReference[] = [];
  for (const item of rawRefs.slice(0, maxItems)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title =
      sanitizeRequiredString(rec.title, 300) ||
      sanitizeRequiredString(rec.document_name, 300) ||
      sanitizeRequiredString(rec.doc_name, 300);
    if (!title) continue;
    const num = sanitizeOptionalInt(rec.number) ?? safe.length + 1;
    const pageNum = sanitizeOptionalInt(rec.page_number ?? rec.page);
    const text = sanitizeRequiredString(rec.text, 1500);
    const excerpt =
      sanitizeRequiredString(rec.excerpt, 400) || text.slice(0, 360);
    safe.push({
      number: num,
      index: num,
      document_id: sanitizeRequiredString(rec.document_id, 128),
      chunk_id: sanitizeRequiredString(rec.chunk_id, 128),
      document_name: sanitizeRequiredString(rec.document_name, 300) || title,
      doc_name: sanitizeRequiredString(rec.doc_name, 300) || title,
      title,
      source_type:
        sanitizeRequiredString(rec.source_type, 64) || 'pdf_regulasi',
      page: pageNum,
      page_number: pageNum,
      legal_path: sanitizeOptionalString(rec.legal_path, 300),
      text,
      excerpt,
      source_url: sanitizeOptionalUrl(rec.source_url),
      pdf_url: sanitizeOptionalUrl(rec.pdf_url),
      portal_label: sanitizeOptionalString(rec.portal_label, 120),
      pdf_mode: sanitizeOptionalString(rec.pdf_mode, 64),
      legal_status: sanitizeOptionalString(rec.legal_status, 64),
    });
  }
  return safe;
}

/**
 * For `reformat_previous`, filters sanitized prior references to those actually cited
 * in the reformatted answer and remaps `[n]` sequentially so inline markers and
 * Panel Sumber stay 1-to-1 aligned. Falls back to all sanitized prior references if
 * the reformatted answer contains no valid `[n]` citations.
 */
export function filterAndRemapPriorReferences(
  rawAnswer: string,
  priorRefs: AnswerReference[],
): { answer: string; references: AnswerReference[] } {
  const trimmed = rawAnswer.trim();
  if (priorRefs.length === 0) {
    return { answer: trimmed, references: [] };
  }

  const byNumber = new Map<number, AnswerReference>();
  priorRefs.forEach((ref, idx) => {
    const key = ref.number >= 1 ? ref.number : idx + 1;
    if (!byNumber.has(key)) byNumber.set(key, ref);
  });

  const oldToNew = new Map<number, number>();
  const ordered: AnswerReference[] = [];

  const remapped = trimmed.replace(/\[(\d{1,4})[a-z]?\]/gi, (_m, numStr) => {
    const idx = Number(numStr);
    const matched =
      byNumber.get(idx) ??
      (Number.isInteger(idx) && idx >= 1 && idx <= priorRefs.length
        ? priorRefs[idx - 1]
        : undefined);
    if (!matched) return '';
    let nextNum = oldToNew.get(idx);
    if (!nextNum) {
      nextNum = ordered.length + 1;
      oldToNew.set(idx, nextNum);
      ordered.push({ ...matched, number: nextNum, index: nextNum });
    }
    return `[${nextNum}]`;
  });

  if (ordered.length > 0) {
    return {
      answer: remapped.replace(/\s+([.,;:])/g, '$1').trim(),
      references: ordered,
    };
  }

  return {
    answer: trimmed,
    references: priorRefs.map((ref, i) => ({ ...ref, number: i + 1, index: i + 1 })),
  };
}
