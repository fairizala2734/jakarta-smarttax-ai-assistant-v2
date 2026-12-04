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
 * Remaps model citation markers [k] into strictly sequential [1], [2], ...
 * and returns references matching the exact v1 Frontend Panel Sumber v2 contract.
 */
export function remapSequentialCitations(
  answerText: string,
  hits: SearchHit[],
): { answer: string; references: AnswerReference[] } {
  // Normalize malformed model wrappers like [referensi: [1]] or [Referensi: 1] -> [1]
  const cleanedAnswer = answerText
    .replace(/\[(?:referensi|kutipan|sumber)\s*:\s*\[(\d{1,2}[a-z]?)\]\]/gi, '[$1]')
    .replace(/\[(?:referensi|kutipan|sumber)\s*:\s*(\d{1,2}[a-z]?)\]/gi, '[$1]');

  const hasAnyValidMarker = /\[\d{1,2}[a-z]?\]/i.test(cleanedAnswer);
  const workingText =
    !hasAnyValidMarker && hits.length > 0
      ? injectGroundedFallbackCitations(cleanedAnswer, hits)
      : cleanedAnswer;

  const oldToNew = new Map<number, number>();
  const orderedHits: SearchHit[] = [];

  const remapped = workingText.replace(/\[(\d{1,2})[a-z]?\]/gi, (_match, numStr) => {
    const idx = Number(numStr);
    if (!Number.isInteger(idx) || idx < 1 || idx > hits.length) {
      return '';
    }
    let nextNum = oldToNew.get(idx);
    if (!nextNum) {
      nextNum = orderedHits.length + 1;
      oldToNew.set(idx, nextNum);
      orderedHits.push(hits[idx - 1]);
    }
    return `[${nextNum}]`;
  });

  const references: AnswerReference[] = orderedHits.map((h, i) => ({
    number: i + 1,
    index: i + 1,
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
