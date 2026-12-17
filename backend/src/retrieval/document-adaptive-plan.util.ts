export type DocumentSizeTier = 'short' | 'medium' | 'long';
export type DocumentCoverageScope =
  | 'full_document'
  | 'theme_filtered'
  | 'partial_corpus_extract';

export interface DocumentSizeClassification {
  tier: DocumentSizeTier;
  totalChunks: number;
  totalChars: number;
  pageSpan: number | null;
}

const ROMAN_PAIRS: ReadonlyArray<readonly [number, string]> = [
  [30, 'XXX'],
  [29, 'XXIX'],
  [28, 'XXVIII'],
  [27, 'XXVII'],
  [26, 'XXVI'],
  [25, 'XXV'],
  [24, 'XXIV'],
  [23, 'XXIII'],
  [22, 'XXII'],
  [21, 'XXI'],
  [20, 'XX'],
  [19, 'XIX'],
  [18, 'XVIII'],
  [17, 'XVII'],
  [16, 'XVI'],
  [15, 'XV'],
  [14, 'XIV'],
  [13, 'XIII'],
  [12, 'XII'],
  [11, 'XI'],
  [10, 'X'],
  [9, 'IX'],
  [8, 'VIII'],
  [7, 'VII'],
  [6, 'VI'],
  [5, 'V'],
  [4, 'IV'],
  [3, 'III'],
  [2, 'II'],
  [1, 'I'],
];

const ARABIC_TO_ROMAN = new Map<number, string>(ROMAN_PAIRS);
const ROMAN_TO_ARABIC = new Map<string, number>(
  ROMAN_PAIRS.map(([num, rom]) => [rom, num]),
);

/**
 * Normalizes chapter identifiers across Arabic and Roman numerals (1..30),
 * e.g. "bab 3", "BAB III - OBJEK PAJAK", "bab iii" -> "BAB III".
 */
export function normalizeChapterIdentifier(input: string | null | undefined): string | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const match = raw.match(/\bbab\s+([ivxlcdm]+|\d{1,2})\b/i);
  if (!match) return null;
  const token = match[1].toUpperCase();
  if (/^\d+$/.test(token)) {
    const num = Number(token);
    const roman = ARABIC_TO_ROMAN.get(num);
    return roman ? `BAB ${roman}` : `BAB ${num}`;
  }
  const num = ROMAN_TO_ARABIC.get(token);
  return num ? `BAB ${ARABIC_TO_ROMAN.get(num)}` : `BAB ${token}`;
}

/**
 * Classifies document size using 3 dimensions (totalChars, pageSpan, totalChunks)
 * so classification remains consistent across profiles and pageless formats (Excel/CSV).
 */
export function classifyDocumentSizeTier(meta: {
  totalChunks: number;
  totalChars: number;
  pageMin: number | null;
  pageMax: number | null;
}): DocumentSizeClassification {
  const totalChunks = Math.max(0, Math.floor(meta.totalChunks || 0));
  const totalChars = Math.max(0, Math.floor(meta.totalChars || 0));
  const hasValidPages =
    typeof meta.pageMin === 'number' &&
    typeof meta.pageMax === 'number' &&
    meta.pageMin > 0 &&
    meta.pageMax >= meta.pageMin;
  const pageSpan = hasValidPages ? meta.pageMax! - meta.pageMin! + 1 : null;

  let tier: DocumentSizeTier;
  if (
    totalChars <= 12_000 &&
    (pageSpan === null || pageSpan <= 5) &&
    totalChunks <= 12
  ) {
    tier = 'short';
  } else if (
    totalChars > 38_000 ||
    (pageSpan !== null && pageSpan > 15) ||
    totalChunks > 30
  ) {
    tier = 'long';
  } else {
    tier = 'medium';
  }

  return { tier, totalChunks, totalChars, pageSpan };
}

/**
 * Computes a safe dynamic output token cap for a single LLM call based on
 * the actual per-slot context window and conservatively estimated prompt size.
 */
export function computeDynamicMaxTokens(params: {
  slotCtxLimit: number;
  estimatedInputChars: number;
  profileCap: number;
  minTokens?: number;
  safetyMarginTokens?: number;
}): number {
  const minTokens = Math.max(128, params.minTokens ?? 256);
  const safetyMargin = Math.max(128, params.safetyMarginTokens ?? 512);
  const estimatedInputTokens = Math.ceil(Math.max(0, params.estimatedInputChars) / 2.8);
  const available = Math.floor(params.slotCtxLimit - estimatedInputTokens - safetyMargin);
  if (available <= minTokens) {
    return Math.min(params.profileCap, minTokens);
  }
  return Math.min(params.profileCap, available);
}
