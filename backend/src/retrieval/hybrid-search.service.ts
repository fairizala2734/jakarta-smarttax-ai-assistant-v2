import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';
import { OnnxEmbeddingService } from './onnx-embedding.service';
import { OnnxRerankerService } from './onnx-reranker.service';
import { normalizeOcrForDisplay } from './ocr-normalize.util';
import {
  DocumentCoverageScope,
  normalizeChapterIdentifier,
} from './document-adaptive-plan.util';
import {
  detectInDocumentFocusIntent,
  FocusedDocumentMeta,
  isDocumentReferenceOrConfirmationQuery,
  selectFocusedSectionHits,
  selectSiblingCollectionHits,
  WHOLE_DOC_MULTI_BAB_RE,
} from './section-expansion.util';
import {
  documentMatches,
  expandTaxQuery,
  extractKindAndNumberWithoutYear,
  legalQueries,
  lexicalExpansions,
  normalizeLegalQuery,
  pasalMatchScore,
  passageScore,
  requestedDocumentLabel,
  requestedPasals,
  stripDocumentFilter,
  stripNegatedRegulations,
} from './legal-parser';

export function scoreProceduralDeadlineAlignment(
  query: string,
  content: string,
  title = '',
): number {
  const q = (query || '').toLowerCase();
  if (!/\bkeberatan\b/.test(q)) return 0;

  const asksPaymentAfterDecision =
    /\b(?:pelunasan|melunasi|membayar\s+setelah|bayar\s+setelah|jatuh\s+tempo\s+setelah\s+keputusan)\b/.test(q);
  const asksDecisionTime =
    /\b(?:penerbitan\s+keputusan|keputusan\s+keberatan|berapa\s+lama\s+(?:diputus|keputusan|selesai\s+diproses))\b/.test(q);
  const asksFiling =
    !asksPaymentAfterDecision &&
    !asksDecisionTime &&
    /\b(?:mengajukan|pengajuan|diajukan|tenggat|batas\s+waktu|jangka\s+waktu|syarat|cara|keliru|salah)\b/.test(q);

  if (!asksFiling && !asksPaymentAfterDecision && !asksDecisionTime) return 0;

  const text = normalizeOcrForDisplay(content || '').toLowerCase();
  const hasFilingActionAndWindow =
    /(?:keberatan\s+(?:diajukan|harus\s+diajukan)|pengajuan\s+keberatan|jangka\s+waktu\s+3\s*\(?tiga\)?\s*bulan)[\s\S]{0,280}(?:3\s*\(?tiga\)?\s*bulan|paling\s+lama\s+3\s*\(?tiga\)?\s*bulan)/i.test(
      text,
    ) ||
    /(?:3\s*\(?tiga\)?\s*bulan)[\s\S]{0,220}(?:dikirim|diterima|tanggal\s+(?:surat|sppt|ketetapan)|keadaan\s+kahar|di\s+luar\s+kekuasaan)/i.test(
      text,
    );
  const hasPostDecisionPaymentOnly =
    /(?:dilunasi|pelunasan|dibayar\s+lunas|pembayaran)[\s\S]{0,200}(?:1\s*\(?satu\)?\s*bulan|keputusan\s+keberatan)/i.test(
      text,
    ) && !hasFilingActionAndWindow;
  const hasDecisionWindow =
    /(?:memberi\s+keputusan|menerbitkan\s+keputusan|keputusan\s+atas\s+keberatan)[\s\S]{0,180}(?:12\s*\(?dua\s+belas\)?\s*bulan|paling\s+lama\s+12)/i.test(
      text,
    );

  if (asksFiling) {
    if (hasFilingActionAndWindow) {
      const isHigherOrRegional = /\b(?:peraturan\s+pemerintah|pp\b|peraturan\s+gubernur|pergub\b)/i.test(title);
      return isHigherOrRegional ? 3.8 : 3.2;
    }
    if (hasPostDecisionPaymentOnly) return -2.5;
    return 0;
  }
  if (asksPaymentAfterDecision) {
    if (hasPostDecisionPaymentOnly) return 3.4;
    if (hasFilingActionAndWindow) return -1.5;
    return 0;
  }
  if (asksDecisionTime) {
    return hasDecisionWindow ? 3.4 : 0;
  }
  return 0;
}

export interface SearchHit {
  chunk_id: string;
  document_id: string;
  chunk_index?: number;
  title: string;
  theme_code: string;
  page_number: number | null;
  legal_path: string | null;
  content: string;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
  legal_status: string | null;
  context_role?: 'primary' | 'expanded';
  chapter_label?: string | null;
  scores: {
    vector: number;
    fts: number;
    trgm: number;
    pasal_boost: number;
    passage_boost: number;
    rerank_logit: number | null;
    final: number;
  };
}

export interface DocumentSummaryMeta {
  document_id: string;
  document_title: string;
  total_indexed_chunks: number;
  total_indexed_chars?: number;
  selected_chunks: number;
  page_min: number | null;
  page_max: number | null;
  indexed_sections: string[];
  selected_sections: string[];
  is_partial_corpus_extract: boolean;
  is_stratified_subset: boolean;
  coverage_scope?: DocumentCoverageScope;
  other_document_topics?: string[];
  chapter_outline?: string[];
}

const TOPIC_TAG_LABELS: Record<string, string> = {
  pbb_p2: 'PBB-P2',
  bphtb: 'BPHTB',
  pbjt: 'PBJT (Pajak Barang dan Jasa Tertentu)',
  reklame: 'Pajak Reklame',
  pat: 'Pajak Air Tanah (PAT)',
  other_tax_retribusi: 'Pajak Daerah Lain & Retribusi Daerah',
};

export function domainToAllowedTopicTags(domain: string): string[] {
  const norm = (domain || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (norm === 'reklame' || norm === 'pajak-reklame') return ['reklame', 'general_tax'];
  if (norm === 'pbjt') return ['pbjt', 'general_tax'];
  if (norm === 'bphtb') return ['bphtb', 'general_tax'];
  if (norm === 'pat' || norm === 'air-tanah' || norm === 'pajak-air-tanah') {
    return ['pat', 'general_tax'];
  }
  return ['pbb_p2', 'general_tax'];
}

export function isChunkRelevantToDomain(
  topicTags: unknown,
  domain: string,
): boolean {
  if (!Array.isArray(topicTags) || topicTags.length === 0) return true;
  const allowed = domainToAllowedTopicTags(domain);
  return topicTags.some((t) => typeof t === 'string' && allowed.includes(t));
}

export function formatOtherTopicLabels(
  allDocTopicTags: Iterable<string>,
  domain: string,
): string[] {
  const allowed = new Set(domainToAllowedTopicTags(domain));
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const tag of allDocTopicTags) {
    if (allowed.has(tag) || tag === 'general_tax') continue;
    const label = TOPIC_TAG_LABELS[tag];
    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

export interface SearchResponse {
  hits: SearchHit[];
  missing_requested_doc: string | null;
  document_summary_meta?: DocumentSummaryMeta | null;
  focused_document_meta?: FocusedDocumentMeta | null;
  timings_ms: { embed: number; sql: number; rerank: number; total: number };
  candidates_considered: number;
}

const SINGLE_DOC_SUMMARY_RE =
  /\b(?:ringkas(?:in|an|kan)?|rangkum(?:an|kan)?|ikhtisar|poin[- ]poin|poin\s+(?:utama|inti)|inti\s+(?:dari|isi)|gambaran\s+umum|secara\s+(?:keseluruhan|menyeluruh|rinci|lengkap)|keseluruhan\s+dokumen|seluruh\s+(?:isi|dokumen|aturan|keputusan)|garis\s+besar|isi\s+(?:pokok|utama)|(?:apa\s+(?:saja|aja)\s+)?(?:detail(?:nya)?\s+|rincian(?:nya)?\s+)?isi\s+dokumen|per\s+bab|tiap[- ]?tiap\s+bab|setiap\s+bab|semua\s+bab|seluruh\s+bab)\b/i;

const NARROW_LOOKUP_PATTERNS: RegExp[] = [
  /\b(?:pasal\s+\d+|ayat\s*\(?\d+\)?|huruf\s+[a-z]\b|diktum\s+[a-z]+)/i,
  /\b(?:banding(?:kan|in)?|beda(?:nya)?|perbedaan|vs\b|dibanding(?:kan)?)\b/i,
  /\b(?:apa\s+itu|pengertian|definisi|arti\s+dari|apa\s+yang\s+dimaksud)\b/i,
  /\b(?:berapa|kapan|siapa|dimana|di\s+mana|bolehkah|wajibkah)\b/i,
  /\bapakah\s+.{0,45}\b(?:boleh|wajib|kena|termasuk|masih|sudah|dikenakan|bebas|dicabut)\b/i,
  /\b(?:tarif|denda|sanksi|bunga|persentase|batas\s+(?:njop|waktu|maksimal)|jatuh\s+tempo|tenggat|hitung(?:kan|in)?|simulasi(?:kan)?)\b/i,
  /\b(?:syarat|persyaratan|berkas|formulir|cara\s+(?:urus|ngurus|daftar|ajukan|ngajuin|bayar|mengajukan)|bagaimana\s+cara)\b/i,
  /\b(?:masih\s+berlaku|sudah\s+dicabut|dicabut|tidak\s+berlaku|pengganti(?:nya)?|hoax|hoaks|benar\s+(?:tidak|nggak|gak)|bener\s+ga)\b/i,
  /\b(?:pembebasan|keringanan|pengurangan|keberatan|pembetulan|pembatalan|pemindahbukuan|kelebihan\s+(?:bayar|pembayaran)|restitusi|tanah\s+kosong|njoptkp|njkp)\b/i,
];

const SAME_DOC_FOCUS_STOPWORDS = new Set([
  'kapan', 'berapa', 'siapa', 'dimana', 'mana', 'bagaimana', 'gimana', 'mengapa', 'kenapa',
  'apakah', 'bolehkah', 'wajibkah', 'target', 'jadwal', 'mencapai', 'capai', 'capaian',
  'jelaskan', 'jelasin', 'berdasarkan', 'dokumen', 'tersebut', 'sertakan', 'sumbernya',
  'sumber', 'pembangunan', 'pelaksanaan', 'kegiatan', 'program', 'tahun', 'bulan', 'hari',
  'pada', 'yang', 'untuk', 'dalam', 'dari', 'dengan', 'tentang', 'adalah', 'sebesar',
  'paling', 'lama', 'secara', 'lebih', 'lanjut', 'akan', 'sudah', 'belum', 'bisa', 'dapat',
  'menurut', 'sesuai', 'terkait', 'mengenai', 'berapa', 'persen', 'proyeksi', 'rencana',
]);

/**
 * Extracts distinctive 2-word key phrases (and fallback distinctive terms) from a factual/schedule
 * query so `expandSameDocumentTopicOccurrences` can surface cross-page occurrences (e.g. a summary
 * agenda table vs detailed narrative) within the same document without hardcoding.
 */
export function extractSameDocFocusPhrases(query: string): string[] {
  const cleanTokens = (query || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !/^\d+$/.test(t) && !SAME_DOC_FOCUS_STOPWORDS.has(t));
  if (cleanTokens.length === 0) return [];

  const phrases: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < cleanTokens.length - 1; i += 1) {
    const p = `${cleanTokens[i]} ${cleanTokens[i + 1]}`;
    if (!seen.has(p)) {
      seen.add(p);
      phrases.push(p);
    }
  }
  if (phrases.length === 0 && cleanTokens.length === 1 && cleanTokens[0].length >= 5) {
    phrases.push(cleanTokens[0]);
  }
  return phrases.slice(0, 3);
}

/**
 * Aligns flat space-separated annual table rows with their column header into explicit
 * `Column: Value` pairs. Uses right-to-left year-column anchoring so multi-word prefix
 * headers (e.g. "Target Awal Tahun Akhir 2025 2026 2027 2028 2029") align cleanly
 * without hardcoding specific header wording or year ranges.
 */
export function formatAlignedTableRows(headerLine: string, bodyLines: string[]): string[] {
  const headerTokens = (headerLine || '').trim().split(/\s+/).filter(Boolean);
  if (headerTokens.length < 3) return bodyLines;

  // Locate the trailing contiguous block of 4-digit year columns (e.g. 2025 2026 2027 2028 2029)
  let yearStartIdx = headerTokens.length;
  while (yearStartIdx > 0 && /^20\d{2}$/.test(headerTokens[yearStartIdx - 1])) {
    yearStartIdx -= 1;
  }
  const yearCols = headerTokens.slice(yearStartIdx);
  if (yearCols.length < 3) return bodyLines;
  const prefixWords = headerTokens.slice(0, yearStartIdx);

  const buildPrefixLabels = (count: number): string[] => {
    if (count <= 0) return [];
    if (prefixWords.length === 0) {
      return Array.from({ length: count }, (_, i) => `Kolom ${i + 1}`);
    }
    if (prefixWords.length <= count) {
      const labels = [...prefixWords];
      while (labels.length < count) labels.push(`Kolom ${labels.length + 1}`);
      return labels;
    }
    // Evenly partition multi-word prefix tokens into `count` labels (e.g. 4 words / 2 cols -> 2 words each)
    const labels: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const start = Math.floor((i * prefixWords.length) / count);
      const end = Math.floor(((i + 1) * prefixWords.length) / count);
      labels.push(prefixWords.slice(start, Math.max(start + 1, end)).join(' '));
    }
    return labels;
  };

  const isCellValue = (tok: string): boolean => /^(?:-|–|—|\d+(?:[.,]\d+)?%?)$/.test(tok);

  const headerTrimmed = (headerLine || '').trim();
  return bodyLines.map((line) => {
    const trimmed = line.trim();
    if (trimmed === headerTrimmed) return line;
    const vals = trimmed.split(/\s+/).filter(Boolean);
    if (vals.length < yearCols.length || vals.length > yearCols.length + 3) return line;
    const yearSlice = vals.slice(vals.length - yearCols.length);
    const validCellCount = yearSlice.filter(isCellValue).length;
    if (validCellCount < Math.max(2, yearCols.length - 1)) return line;

    const leadCount = vals.length - yearCols.length;
    const labels = [...buildPrefixLabels(leadCount), ...yearCols];
    return labels.map((label, idx) => `${label}: ${vals[idx]}`).join(' | ');
  });
}

/**
 * Extracts a focused excerpt from a multi-row table or long cross-page chunk around the
 * matched focus phrase while preserving the table's column header (if present). Prevents
 * unrelated rows from drowning out the target row (e.g. item 3.4 inside a multi-item table).
 */
export function extractFocusedCrossPageExcerpt(
  content: string,
  phrases: string[],
  maxChars = 900,
): string {
  const clean = (content || '').replace(/\r/g, '').trim();
  if (phrases.length === 0) return clean.slice(0, maxChars);

  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  const tableHeader = detectSectionTableHeader(clean);
  if (clean.length <= maxChars) {
    return tableHeader
      ? formatAlignedTableRows(tableHeader.split('\n')[0], lines).join('\n')
      : clean;
  }

  const lowPhrases = phrases.map((p) => p.toLowerCase());
  const matchIdx = lines.findIndex((line) => {
    const low = line.toLowerCase();
    return lowPhrases.some((p) => low.includes(p));
  });
  if (matchIdx === -1) return clean.slice(0, maxChars);

  // Include at most 1 short preceding item-code/label line (e.g. "3.4"), never a long prior row
  const prevLine = matchIdx > 0 ? lines[matchIdx - 1] : '';
  const startIdx = prevLine && prevLine.length <= 60 ? matchIdx - 1 : matchIdx;
  const focusedLines: string[] = [];
  let used = 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (used + line.length + 1 > maxChars - (tableHeader ? tableHeader.length + 10 : 0) && focusedLines.length >= 3) {
      break;
    }
    focusedLines.push(line);
    used += line.length + 1;
  }
  const formattedLines = tableHeader
    ? formatAlignedTableRows(tableHeader.split('\n')[0], focusedLines)
    : focusedLines;
  const body = formattedLines.join('\n');
  if (tableHeader && !body.includes(tableHeader.split('\n')[0])) {
    return `${tableHeader}\n[...]\n${body}`;
  }
  return body;
}

/**
 * Returns true when a query asks a narrow factual, procedural, comparison, definition,
 * or specific legal-clause question that must stay on precision passage lookup rather
 * than being promoted to a broad document overview.
 */
export function isNarrowLookupQuery(query: string): boolean {
  const q = (query || '').trim();
  if (!q) return true;
  return NARROW_LOOKUP_PATTERNS.some((re) => re.test(q));
}

/**
 * Detects whether top reranked hits strongly point to a single dominant document
 * suitable for automatic coverage-aware overview promotion (without hardcoding
 * any document title or number).
 */
export function detectDominantOverviewDocument(
  hits: SearchHit[],
  query: string,
): { documentId: string; title: string } | null {
  const topSlice = hits.slice(0, 6);
  if (topSlice.length < 2) return null;

  const counts = new Map<string, { id: string; title: string; count: number }>();
  for (const h of topSlice) {
    if (!h.document_id) continue;
    const cur = counts.get(h.document_id) || { id: h.document_id, title: h.title, count: 0 };
    cur.count += 1;
    counts.set(h.document_id, cur);
  }
  if (counts.size === 0) return null;

  const best = Array.from(counts.values()).sort((a, b) => b.count - a.count)[0];
  const dominantCluster = best.count >= 3 && best.count / topSlice.length >= 0.65;
  const strongTitleTop1 =
    topSlice[0].document_id === best.id &&
    best.count >= 2 &&
    computeTitleTopicOverlap(query, best.title) >= 2;

  if (dominantCluster || strongTitleTop1) {
    return { documentId: best.id, title: best.title };
  }
  return null;
}

/**
 * Combines top precision reranker hits (anchors) with stratified document overview hits
 * inside a SINGLE unified `maxHits` and `maxTotalChars` budget (protecting CPU/Lite limits).
 * Preserves top-2/3 reranker passages so specific questions that slip past blocklists still
 * receive high-precision evidence while gaining full document coverage.
 */
export function mergeRerankAnchorsWithOverview(
  rerankAnchors: SearchHit[],
  overviewHits: SearchHit[],
  options: { maxHits: number; maxTotalChars: number; maxAnchorCount: number },
): SearchHit[] {
  const maxHits = Math.max(2, options.maxHits);
  const maxTotalChars = Math.max(1000, options.maxTotalChars);
  const maxAnchorCount = Math.max(0, Math.min(options.maxAnchorCount, maxHits));

  const chosen: SearchHit[] = [];
  const seenChunkIds = new Set<string>();
  const seenSectionKeys = new Set<string>();
  let totalChars = 0;

  const sectionKeyOf = (h: SearchHit, idx: number): string =>
    extractTopSectionKey(h.legal_path, h.chunk_index ?? idx).toLowerCase();

  // 1. Reserve top-N precision reranker hits (skipping TOC chunks)
  let anchorCount = 0;
  for (let i = 0; i < rerankAnchors.length && anchorCount < maxAnchorCount; i += 1) {
    const anchor = rerankAnchors[i];
    if (/^\s*Daftar\s+(?:Isi|Tabel|Gambar|Lampiran)\b/i.test(anchor.legal_path || '')) continue;
    const secKey = sectionKeyOf(anchor, i);
    if (seenChunkIds.has(anchor.chunk_id) || seenSectionKeys.has(secKey)) continue;
    const len = anchor.content.length;
    if (chosen.length >= 1 && totalChars + len > maxTotalChars) continue;
    chosen.push({ ...anchor, context_role: 'primary' });
    seenChunkIds.add(anchor.chunk_id);
    seenSectionKeys.add(secKey);
    totalChars += len;
    anchorCount += 1;
  }

  // 2. Fill remaining unified quota with stratified overview hits
  for (let i = 0; i < overviewHits.length && chosen.length < maxHits; i += 1) {
    const ov = overviewHits[i];
    const secKey = sectionKeyOf(ov, i);
    if (seenChunkIds.has(ov.chunk_id) || seenSectionKeys.has(secKey)) continue;
    const len = ov.content.length;
    if (chosen.length >= 2 && totalChars + len > maxTotalChars) continue;
    chosen.push(ov);
    seenChunkIds.add(ov.chunk_id);
    seenSectionKeys.add(secKey);
    totalChars += len;
  }

  // Restore natural document reading order
  return chosen.sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0));
}

function truncateSectionLabel(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace >= Math.floor(maxLen * 0.5) ? cut.slice(0, lastSpace) : cut).trim();
}

function extractTopSectionKey(legalPath: string | null, chunkIndex: number): string {
  const raw = (legalPath || '').trim();
  if (!raw) return `Bagian ${chunkIndex + 1}`;
  const pasalMatch = raw.match(/\b(Pasal\s+\d+[A-Z]?)\b/i);
  if (pasalMatch) {
    return `Pasal ${pasalMatch[1].replace(/^pasal\s+/i, '').toUpperCase()}`;
  }
  const diktumMatch = raw.match(/\bDiktum(?:\s+[A-Z]+)?\b/i);
  if (diktumMatch) return 'Diktum';
  const lampiranMatch = raw.match(/\b(Lampiran(?:\s+[IVX\d]+)?)\b/i);
  if (lampiranMatch) return lampiranMatch[1];
  const segments = raw.split(/\s*>\s*/).filter(Boolean);
  if (segments.length >= 2 && /^BAB\s+[IVXLCDM]+/i.test(segments[0])) {
    return truncateSectionLabel(segments[1], 64);
  }
  return truncateSectionLabel(segments[0] || '', 48) || `Bagian ${chunkIndex + 1}`;
}

export function stemIndonesianToken(raw: string): string {
  let w = (raw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (w.length < 5) return w;
  // Strip possessive/clitic suffix (-nya, -ku, -mu)
  if (w.endsWith('nya') && w.length > 6) w = w.slice(0, -3);
  // Circumfixes: ke-...-an (kerahasiaan -> rahasia), pe-...-an (pelaporan -> lapor), per-...-an
  if (w.startsWith('ke') && w.endsWith('an') && w.length > 7) {
    return w.slice(2, -2);
  }
  if (w.startsWith('per') && w.endsWith('an') && w.length > 8) {
    return w.slice(3, -2);
  }
  if (w.startsWith('pe') && w.endsWith('an') && w.length > 7) {
    return w.slice(2, -2);
  }
  if ((w.startsWith('me') || w.startsWith('di')) && w.endsWith('kan') && w.length > 8) {
    return w.slice(2, -3);
  }
  if (w.startsWith('ber') && w.length > 6) return w.slice(3);
  if (w.endsWith('kan') && w.length > 6) return w.slice(0, -3);
  return w;
}

export function extractChapterLabel(
  kmLegalPath: unknown,
  legalPath: string | null,
): string | null {
  if (Array.isArray(kmLegalPath)) {
    for (const item of kmLegalPath) {
      if (
        item &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).type === 'chapter'
      ) {
        const raw = String((item as Record<string, unknown>).label || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (raw) return raw.toUpperCase();
      }
    }
  }
  const m = (legalPath || '').match(/\b(BAB\s+[IVXLC]+)\b/i);
  return m ? m[1].replace(/\s+/g, ' ').toUpperCase() : null;
}

const SUMMARY_CORE_SIGNAL_PATTERNS: RegExp[] = [
  /\b(?:ruang\s+lingkup|maksud\s+dan\s+tujuan|bertujuan|meliputi\s*:)\b/i,
  /\b(?:tarif|persentase|dasar\s+pengenaan|nilai\s+jual\s+objek\s+pajak|\bnjop\b|\bnjoptkp\b|\bnjkp\b)\b/i,
  /\b(?:objek\s+pajak|subjek\s+pajak|wajib\s+pajak)\b/i,
  /\b(?:penyelenggaraan|pembentukan|pemeliharaan|diintegrasikan|pengintegrasian|integrasi\s+data)\b/i,
  /\b(?:penilaian|pemindahbukuan|keringanan|pengurangan|pembebasan|keberatan|penagihan|sanksi)\b/i,
  /\b(?:persyaratan|tata\s+cara|mekanisme|prosedur|penetapan|perhitungan|pendataan|pendaftaran)\b/i,
  /\b(?:kerahasiaan|pendanaan|pembinaan|pengawasan|secara\s+jabatan|atas\s+permohonan)\b/i,
];

const SUMMARY_PBB_ANCHOR_RE =
  /\b(?:pbb\s*[-–]?\s*p2|pajak\s+bumi\s+dan\s+bangunan|\bnjop\b|\bnjoptkp\b|\bnjkp\b|\bsppt\b|\bspop\b)\b/i;

export function scoreSectionSemanticImportance(
  sectionKey: string,
  content: string,
  queryFocusTerms: Set<string>,
  preferPbbDomain = true,
  asksClosingOrRepeal = false,
): number {
  const text = (content || '').trim();
  const len = text.length;
  let score = 0;

  // Heading-only / empty structural divider chunks carry no substantive prose
  // and must never steal summary slots from real sections or Diktum.
  if (len < 90 && !/[.!?]|\d+\s*%|\bRp\.?\s*\d/i.test(text)) {
    return -8.0;
  }

  const hasRepealOrTransitionalSubstance =
    /\b(?:dicabut|tidak\s+berlaku|tetap\s+berlaku\s+sepanjang|ketentuan\s+peralihan|ketentuan\s+penutup)\b/i.test(
      text,
    );

  // 1. Structural boilerplate penalties (universal across Indonesian regulations)
  if (
    !asksClosingOrRepeal &&
    (/\bmulai\s+berlaku\s+pada\s+tanggal\s+diundangkan\b/i.test(text) ||
      /\bagar\s+setiap\s+orang\s+mengetahuinya\b/i.test(text) ||
      /\bmemerintahkan\s+pengundangan\b/i.test(text))
  ) {
    score -= 7.0;
  } else if (
    asksClosingOrRepeal &&
    /\bmulai\s+berlaku\s+pada\s+tanggal\s+diundangkan\b/i.test(text)
  ) {
    // When user explicitly asks for all chapters / closing / repeal clauses, keep closing section eligible
    score += 2.2;
  }
  if (
    (/\b(?:menimbang|mengingat)\s*:/i.test(text) ||
      (/\blembaran\s+(?:negara|daerah)\b/i.test(text) && !hasRepealOrTransitionalSubstance) ||
      /^(?:\d+\.\s+){3,}/i.test(text))
  ) {
    score -= 6.5;
  }
  if (asksClosingOrRepeal && hasRepealOrTransitionalSubstance) {
    score += 4.0;
  }
  if (
    len < 360 &&
    /\b(?:ketentuan\s+lebih\s+lanjut|petunjuk\s+(?:pelaksanaan|teknis))\b.{0,120}\b(?:diatur|ditetapkan)\s+(?:dengan|dalam)\s+(?:peraturan|keputusan)\b/i.test(
      text,
    )
  ) {
    score -= 4.5;
  }
  if (
    /^Pasal\s+1$/i.test(sectionKey) ||
    /\bdalam\s+(?:peraturan|keputusan)\s+.{0,40}\byang\s+dimaksud\s+dengan\b/i.test(text) ||
    (text.match(/\byang\s+selanjutnya\s+disingkat\b/gi) || []).length >= 2
  ) {
    score -= 3.5;
  }
  if (
    /\bpada\s+saat\s+(?:peraturan|keputusan)\s+.{0,40}\bmulai\s+berlaku\b/i.test(text) &&
    !queryFocusTerms.has('cabut') &&
    !queryFocusTerms.has('dicabut') &&
    !queryFocusTerms.has('berlaku')
  ) {
    score -= 2.0;
  }

  // 2. High-substance statutory signals
  if (SUMMARY_CORE_SIGNAL_PATTERNS[0].test(text)) {
    score += 3.2;
  }
  let signalHits = 0;
  for (let i = 1; i < SUMMARY_CORE_SIGNAL_PATTERNS.length; i += 1) {
    if (SUMMARY_CORE_SIGNAL_PATTERNS[i].test(text)) {
      signalHits += 1;
    }
  }
  score += Math.min(5.5, signalHits * 1.15);

  // Quantitative / normative density & structured clauses
  if (/(?:\d+(?:[.,]\d+)?\s*%|\bRp\.?\s*\d|\b\d+\s*(?:hari|bulan|tahun)\b)/i.test(text)) {
    score += 1.4;
  }
  if (/\(1\)[\s\S]*\(2\)|\ba\.\s+[\s\S]*\bb\.\s+/i.test(text)) {
    score += 1.0;
  }
  if (len >= 220) {
    score += 1.0;
  } else if (len < 120) {
    score -= 1.0;
  }

  // 3. Domain-tab prioritization for multi-topic regulations (e.g. Perda 1/2024 PBB-P2 articles)
  if (preferPbbDomain && SUMMARY_PBB_ANCHOR_RE.test(text)) {
    score += 2.2;
  }

  // 4. Adaptive query-focus bonus
  if (queryFocusTerms.size > 0) {
    const lower = text.toLowerCase();
    let matched = 0;
    for (const term of queryFocusTerms) {
      if (lower.includes(term)) matched += 1;
    }
    score += Math.min(2.4, matched * 0.8);
  }

  return Number(score.toFixed(2));
}

export function detectPartialCorpusExtract(
  rows: Array<{ legal_path: string | null; page_number: number | null; chunk_index?: number }>,
): boolean {
  const pages = rows
    .map((h) => h.page_number)
    .filter((p): p is number => typeof p === 'number' && p > 0);
  const pageMin = pages.length > 0 ? Math.min(...pages) : null;

  const pasalNums = Array.from(
    new Set(
      rows
        .map((h, i) => {
          const key = extractTopSectionKey(h.legal_path, h.chunk_index ?? i);
          const m = key.match(/^Pasal\s+(\d+)$/i);
          return m ? Number(m[1]) : null;
        })
        .filter((n): n is number => n !== null),
    ),
  ).sort((a, b) => a - b);

  let maxPasalGap = 0;
  for (let i = 1; i < pasalNums.length; i += 1) {
    maxPasalGap = Math.max(maxPasalGap, pasalNums[i] - pasalNums[i - 1]);
  }
  const maxPasal = pasalNums.length > 0 ? pasalNums[pasalNums.length - 1] : 0;
  const minPasal = pasalNums.length > 0 ? pasalNums[0] : 0;
  return (
    (pageMin !== null && pageMin > 3) ||
    (pasalNums.length >= 2 &&
      (maxPasalGap >= 3 ||
        minPasal > 2 ||
        (maxPasal >= 6 && pasalNums.length / maxPasal < 0.55)))
  );
}

export interface SummarySelectionOptions {
  semanticHierarchy?: boolean;
  queryText?: string;
  domain?: string;
  maxTotalChars?: number;
  profile?: 'original' | 'lite';
}

const SUMMARY_TABLE_HEADER_RE =
  /(?:\b(?:indikator\s+kinerja|penanggung\s+jawab|target\s+20\d{2}|20\d{2}\s+20\d{2}|dimensi\s+tema\s+permasalahan|jadwal\s+pelaksanaan)\b|^\|[^|\n]+\|[^|\n]+\|)/i;

function detectSectionTableHeader(firstPiece: string): string | null {
  const lines = firstPiece
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = 0; i < Math.min(4, lines.length); i += 1) {
    if (SUMMARY_TABLE_HEADER_RE.test(lines[i])) {
      const next = lines[i + 1] || '';
      if (
        next &&
        (/^(?:\|[\s:-]+)+\|$/.test(next) ||
          /(?:awal\s+akhir|20\d{2}\s+20\d{2}|target|penanggung)/i.test(next))
      ) {
        return `${lines[i]}\n${next}`;
      }
      return lines[i];
    }
  }
  return null;
}

function takeCompleteLines(lines: string[], maxChars: number, fromEnd = false): string[] {
  const ordered = fromEnd ? [...lines].reverse() : lines;
  const selected: string[] = [];
  let used = 0;
  for (const rawLine of ordered) {
    const line = rawLine.trim();
    if (!line) continue;
    const cost = line.length + (selected.length > 0 ? 1 : 0);
    if (used + cost > maxChars) {
      if (selected.length === 0) {
        // Keep at least 1 complete row intact (up to 420 chars) so table rows/numbers are never cut mid-row;
        // only trim at word boundary if a single line is an oversized prose block.
        if (line.length <= 420) {
          selected.push(line);
        } else {
          const limit = Math.max(maxChars, 220);
          if (fromEnd) {
            const cut = line.slice(-limit);
            const firstSpace = cut.indexOf(' ');
            selected.push(
              (firstSpace > 0 && firstSpace <= Math.floor(limit * 0.4) ? cut.slice(firstSpace + 1) : cut).trim(),
            );
          } else {
            const cut = line.slice(0, limit);
            const lastSpace = cut.lastIndexOf(' ');
            selected.push((lastSpace >= Math.floor(limit * 0.5) ? cut.slice(0, lastSpace) : cut).trim());
          }
        }
      }
      break;
    }
    selected.push(line);
    used += cost;
  }
  return fromEnd ? selected.reverse() : selected;
}

/**
 * Row-aware merger for multi-chunk sections.
 * When a long section/table exceeds `maxChars`, preserves complete rows from the beginning,
 * middle, and end (never cutting mid-row) and repeats the detected table column header before
 * sampled middle/tail segments so numeric/column alignment stays intact.
 */
export function mergeSectionChunksWithCoverage(
  pieces: string[],
  maxChars: number,
): string {
  const cleanPieces = pieces.map((p) => p.replace(/\r/g, '').trim()).filter(Boolean);
  if (cleanPieces.length === 0) return '';
  const joinedAll = cleanPieces.join('\n');
  if (joinedAll.length <= maxChars) return joinedAll;

  const tableHeader = detectSectionTableHeader(cleanPieces[0]);
  const headerLines = tableHeader ? tableHeader.split('\n') : [];
  const headerPrefix = tableHeader ? `${tableHeader}\n` : '';

  const allLines = cleanPieces.flatMap((p) =>
    p
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  );
  if (allLines.length === 1) {
    const only = allLines[0];
    const headLen = Math.max(160, Math.floor(maxChars * 0.65));
    const tailLen = Math.max(120, maxChars - headLen - 10);
    const head = takeCompleteLines([only], headLen, false)[0] || '';
    const tail = takeCompleteLines([only], tailLen, true)[0] || '';
    return tail && !head.includes(tail.slice(-60)) ? `${head}\n[...]\n${tail}` : head;
  }

  const headBudget = Math.max(200, Math.floor(maxChars * 0.56));
  const midBudget = Math.max(140, Math.floor(maxChars * 0.21));
  const tailBudget = Math.max(140, maxChars - headBudget - midBudget - 16);

  const headLines = takeCompleteLines(allLines, headBudget, false);
  const usedSet = new Set(headLines);
  const outSegments: string[] = [headLines.join('\n')];

  const remainingStartIdx = headLines.length;
  const remainingLines = allLines.slice(remainingStartIdx);

  const formatSampleSegment = (sampleLines: string[]): string | null => {
    const unique = sampleLines.filter((l) => !usedSet.has(l) && !headerLines.includes(l));
    if (unique.length === 0) return null;
    for (const l of unique) usedSet.add(l);
    const body = unique.join('\n');
    const needsHeader = Boolean(tableHeader && !body.startsWith(headerLines[0]));
    return `[...]\n${needsHeader ? headerPrefix : ''}${body}`;
  };

  // Middle sample (only when there are enough remaining rows to distinguish middle from tail)
  if (remainingLines.length >= 4) {
    const midIdx = Math.floor(remainingLines.length * 0.45);
    const midWindow = remainingLines.slice(midIdx, Math.max(midIdx + 1, remainingLines.length - 2));
    const effectiveMidBudget = Math.max(80, midBudget - headerPrefix.length);
    const midLines = takeCompleteLines(midWindow, effectiveMidBudget, false);
    const midSeg = formatSampleSegment(midLines);
    if (midSeg) outSegments.push(midSeg);
  }

  // Tail sample (preserves closing rows / operative repeal clauses)
  if (remainingLines.length >= 1) {
    const effectiveTailBudget = Math.max(80, tailBudget - headerPrefix.length);
    const tailLines = takeCompleteLines(remainingLines, effectiveTailBudget, true);
    const tailSeg = formatSampleSegment(tailLines);
    if (tailSeg) outSegments.push(tailSeg);
  }

  // Trim dangling trailing structural heading (e.g. next section's "Area Fokus ..." at bottom of page)
  // that has no body text beneath it, preventing cross-area label bleed into the preceding section.
  const finalLines = outSegments.join('\n').split('\n');
  while (
    finalLines.length >= 3 &&
    finalLines[finalLines.length - 1].length <= 90 &&
    /^(?:Area\s+Fokus|BAB\s+[IVXLCDM]+|Bagian\s+(?:Ke\w+|[IVXLCDM\d]+))\b/i.test(
      finalLines[finalLines.length - 1].trim(),
    ) &&
    !/[.!?]/.test(finalLines[finalLines.length - 1])
  ) {
    finalLines.pop();
  }
  return finalLines.join('\n');
}

const SUMMARY_QUERY_STOPWORDS = new Set([
  'buat', 'buatkan', 'buatin', 'ringkas', 'ringkasin', 'ringkasan', 'ringkaskan',
  'rangkum', 'rangkuman', 'ikhtisar', 'garis', 'besar', 'inti', 'isi', 'pokok',
  'jelaskan', 'jelasin', 'apa', 'yang', 'dari', 'tentang', 'peraturan', 'keputusan',
  'gubernur', 'daerah', 'menteri', 'keuangan', 'pemerintah', 'undang', 'nomor', 'tahun',
  'pergub', 'kepgub', 'perda', 'pmk', 'pp', 'uu', 'regulasi', 'dokumen', 'secara',
  'keseluruhan', 'dan', 'atau', 'di', 'ke', 'pada', 'untuk', 'dengan', 'dalam', 'atas',
]);

function extractSummaryQueryFocusTerms(queryText?: string): Set<string> {
  const out = new Set<string>();
  if (!queryText) return out;
  for (const tok of queryText.toLowerCase().match(/[a-z]{4,}/g) || []) {
    if (!SUMMARY_QUERY_STOPWORDS.has(tok)) out.add(tok);
  }
  return out;
}

function buildChapterOutline(
  mergedSections: Array<{ key: string; chapter: string | null }>,
): string[] {
  const chapterOrder: string[] = [];
  const byChapter = new Map<string, string[]>();
  for (const s of mergedSections) {
    if (!s.chapter) continue;
    if (!byChapter.has(s.chapter)) {
      byChapter.set(s.chapter, []);
      chapterOrder.push(s.chapter);
    }
    byChapter.get(s.chapter)!.push(s.key);
  }
  return chapterOrder.map((ch) => {
    const keys = byChapter.get(ch)!;
    if (keys.length === 1) return `${ch} (${keys[0]})`;
    return `${ch} (${keys[0]}–${keys[keys.length - 1]})`;
  });
}

function appendPageRangeSuffix(displayPath: string, group: SearchHit[]): string {
  const pages = group
    .map((g) => g.page_number)
    .filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0);
  if (pages.length < 2) return displayPath;
  const minPage = Math.min(...pages);
  const maxPage = Math.max(...pages);
  if (maxPage <= minPage) return displayPath;
  if (/\(\s*hlm\.?\s*\d+/i.test(displayPath)) return displayPath;
  if (/^\s*Halaman\s+\d+\s*$/i.test(displayPath)) {
    return `Halaman ${minPage}–${maxPage}`;
  }
  return `${displayPath} (hlm. ${minPage}–${maxPage})`;
}

/**
 * Coverage-aware document summary selector.
 * - Lite mode (default): sibling-ayat merging + stratified beginning-to-end sampling.
 * - Original mode (`options.semanticHierarchy = true`): hierarchy-aware (BAB-guaranteed) +
 *   semantic-importance scoring + adaptive character budget, avoiding low-value boilerplate
 *   (enactment clauses, 1-line delegation stubs, recitals) while guaranteeing core chapters.
 */
export function selectStratifiedSummaryHits(
  allDocChunks: SearchHit[],
  maxHits: number,
  maxCharsPerSection = 1400,
  overridePartialExtract?: boolean,
  options?: SummarySelectionOptions,
): { hits: SearchHit[]; meta: DocumentSummaryMeta } {
  const sorted = [...allDocChunks].sort(
    (a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0),
  );
  const first = sorted[0];
  const pages = sorted
    .map((h) => h.page_number)
    .filter((p): p is number => typeof p === 'number' && p > 0);
  const pageMin = pages.length > 0 ? Math.min(...pages) : null;
  const pageMax = pages.length > 0 ? Math.max(...pages) : null;

  // 1. Group chunks by top-level section key and merge short sibling ayats
  // Exclude TOC / Daftar Isi chunks when substantive sections exist so TOC never steals BAB slots.
  const nonTocSorted = sorted.filter(
    (h) => !/^\s*Daftar\s+(?:Isi|Tabel|Gambar|Lampiran)\b/i.test(h.legal_path || ''),
  );
  const workingSorted = nonTocSorted.length > 0 ? nonTocSorted : sorted;
  const sectionOrder: string[] = [];
  const sectionGroups = new Map<string, SearchHit[]>();
  for (let i = 0; i < workingSorted.length; i += 1) {
    const h = workingSorted[i];
    const key = extractTopSectionKey(h.legal_path, h.chunk_index ?? i);
    if (!sectionGroups.has(key)) {
      sectionGroups.set(key, []);
      sectionOrder.push(key);
    }
    sectionGroups.get(key)!.push(h);
  }

  const mergedSections: Array<{
    key: string;
    chapter: string | null;
    orderIdx: number;
    hit: SearchHit;
  }> = sectionOrder.map((key, orderIdx) => {
    const group = sectionGroups.get(key)!;
    const chapter = group.find((g) => g.chapter_label)?.chapter_label ?? null;
    const displayPath =
      options?.semanticHierarchy && chapter && !/^BAB\b/i.test(key)
        ? `${chapter} > ${key}`
        : key;
    if (group.length === 1) {
      return {
        key,
        chapter,
        orderIdx,
        hit: {
          ...group[0],
          legal_path: options?.semanticHierarchy ? displayPath : group[0].legal_path,
          context_role: 'primary',
        },
      };
    }
    const content = mergeSectionChunksWithCoverage(
      group.map((item) => item.content),
      maxCharsPerSection,
    );
    const base = group[0];
    return {
      key,
      chapter,
      orderIdx,
      hit: {
        ...base,
        legal_path: appendPageRangeSuffix(displayPath, group),
        content,
        context_role: 'primary',
      },
    };
  });

  // 2. Universal partial-corpus extract detection (evaluated on full doc when provided)
  const isPartialCorpusExtract =
    typeof overridePartialExtract === 'boolean'
      ? overridePartialExtract
      : detectPartialCorpusExtract(sorted);

  const chapterOutline = buildChapterOutline(mergedSections);

  // 3. Selection across sections
  const cap = Math.max(2, maxHits);
  let chosen: Array<{ key: string; chapter: string | null; orderIdx: number; hit: SearchHit }>;

  if (options?.semanticHierarchy) {
    const isLiteProfile = options.profile === 'lite';
    const maxTotalChars = options.maxTotalChars ?? (isLiteProfile ? 5_800 : 11_500);
    const focusTerms = extractSummaryQueryFocusTerms(options.queryText);
    const preferPbb = !options.domain || options.domain === 'pbb-p2';
    const asksClosingOrRepeal =
      /\b(?:per\s+bab|semua\s+bab|seluruh\s+bab|keseluruhan|menyeluruh|secara\s+(?:rinci|lengkap)|seluruh\s+(?:isi|dokumen)|penutup|peralihan|pencabutan|dicabut|aturan\s+yang\s+dicabut)\b/i.test(
        options.queryText || '',
      );

    const scored = mergedSections.map((s) => ({
      ...s,
      importance: scoreSectionSemanticImportance(
        s.key,
        s.hit.content,
        focusTerms,
        preferPbb,
        asksClosingOrRepeal,
      ),
    }));

    // Adaptive cap based on distinct substantive chapters & runtime profile (Original GPU vs Lite CPU)
    const chapterGroups = new Map<string, typeof scored>();
    for (const s of scored) {
      if (!s.chapter) continue;
      if (!chapterGroups.has(s.chapter)) chapterGroups.set(s.chapter, []);
      chapterGroups.get(s.chapter)!.push(s);
    }
    const substantiveChapters = Array.from(chapterGroups.entries()).filter(
      ([, items]) => asksClosingOrRepeal || Math.max(...items.map((x) => x.importance)) > -2.0,
    );
    const maxCapLimit = isLiteProfile
      ? asksClosingOrRepeal
        ? Math.min(7, Math.max(cap, substantiveChapters.length + 1))
        : Math.min(6, Math.max(cap, 5))
      : asksClosingOrRepeal
        ? Math.min(14, Math.max(12, substantiveChapters.length + 2))
        : 11;
    const effectiveMaxTotalChars = asksClosingOrRepeal
      ? Math.max(maxTotalChars, isLiteProfile ? 6_500 : 13_500)
      : maxTotalChars;
    const adaptiveCap = isLiteProfile
      ? Math.min(Math.max(cap, substantiveChapters.length), maxCapLimit)
      : substantiveChapters.length > 0
        ? Math.min(Math.max(cap, substantiveChapters.length + 2), maxCapLimit)
        : Math.min(Math.max(cap, 8), 10);

    const picked = new Map<number, (typeof scored)[number]>();
    let totalChars = 0;
    const minGuaranteedPicks = isLiteProfile ? 3 : 4;
    const tryPick = (item: (typeof scored)[number]): boolean => {
      if (picked.has(item.orderIdx)) return false;
      const itemLen = item.hit.content.length;
      if (picked.size >= minGuaranteedPicks && totalChars + itemLen > effectiveMaxTotalChars) {
        return false;
      }
      picked.set(item.orderIdx, item);
      totalChars += itemLen;
      return true;
    };

    const TABLE_AGENDA_RE =
      /\b(?:indikator\s+kinerja|penanggung\s+jawab|20\d{2}\s+20\d{2}|target\s+20\d{2}|jadwal\s+pelaksanaan)\b/i;

    if (substantiveChapters.length >= 2) {
      // Stage A: Guarantee the highest-importance section from EVERY substantive chapter (BAB) FIRST
      for (const [, items] of substantiveChapters) {
        const best = [...items].sort((a, b) => b.importance - a.importance)[0];
        if (best && picked.size < adaptiveCap) {
          tryPick(best);
        }
      }

      // Stage A1.5: Universal Intra-BAB Pillar/Band Coverage.
      // When a chapter contains multiple sibling sub-sections (e.g. 4 focus areas in BAB III
      // or multiple thematic parts in a Perda BAB), spread picks across early/mid/late bands
      // of that chapter so later pillars are never starved by earlier keyword-dense sub-sections.
      const largeChapters = substantiveChapters
        .map(([chapter, items]) => ({
          chapter,
          items: items.filter((x) => x.importance > -2.0).sort((a, b) => a.orderIdx - b.orderIdx),
        }))
        .filter((c) => c.items.length >= 3)
        .sort((a, b) => b.items.length - a.items.length);

      for (const { items } of largeChapters) {
        if (picked.size >= adaptiveCap) break;
        const maxBands = isLiteProfile ? 2 : 4;
        const bandCount = Math.min(maxBands, items.length);
        for (let b = 0; b < bandCount; b += 1) {
          if (picked.size >= adaptiveCap) break;
          const start = Math.floor((b * items.length) / bandCount);
          const end = Math.max(start + 1, Math.floor(((b + 1) * items.length) / bandCount));
          const bandSlice = items.slice(start, end);
          if (bandSlice.some((item) => picked.has(item.orderIdx))) continue;
          const bandBest = [...bandSlice].sort((a, b2) => b2.importance - a.importance)[0];
          if (bandBest) tryPick(bandBest);
        }
      }

      // Stage A2: Universal preservation of Diktum (operative decree identity/basis) &
      // quantitative/agenda tables (targets + responsible units) across ALL overview queries,
      // plus explicit repeal/transitional clauses when user asks for closing/repeal.
      const hasDiktumPicked = Array.from(picked.values()).some((p) => /^Diktum\b/i.test(p.key));
      if (!hasDiktumPicked && picked.size < adaptiveCap) {
        const diktumItem = [...scored]
          .filter((s) => !picked.has(s.orderIdx) && /^Diktum\b/i.test(s.key))
          .sort((a, b) => a.orderIdx - b.orderIdx)[0];
        if (diktumItem) tryPick(diktumItem);
      }

      const hasTablePicked = Array.from(picked.values()).some((p) =>
        TABLE_AGENDA_RE.test(p.hit.content),
      );
      if (!hasTablePicked && picked.size < adaptiveCap) {
        const tableAgendaItem = [...scored]
          .filter((s) => !picked.has(s.orderIdx) && TABLE_AGENDA_RE.test(s.hit.content))
          .sort((a, b) => b.importance - a.importance)[0];
        if (tableAgendaItem) tryPick(tableAgendaItem);
      }

      if (asksClosingOrRepeal) {
        const extraRepeal = [...scored]
          .filter(
            (s) =>
              !picked.has(s.orderIdx) &&
              /\b(?:dicabut\s+dan\s+dinyatakan\s+tidak\s+berlaku|tetap\s+berlaku\s+sepanjang|ketentuan\s+peralihan)\b/i.test(
                s.hit.content,
              ),
          )
          .sort((a, b) => b.importance - a.importance)
          .slice(0, 2);
        for (const item of extraRepeal) {
          if (picked.size < adaptiveCap) tryPick(item);
        }
      }
    } else {
      // Documents without BAB (e.g. Kepgub / SE): guarantee top operative section in early/mid/late bands
      const operative = scored.filter((s) => s.importance > -2.0);
      const pool = operative.length >= 3 ? operative : scored;
      const bandCount = Math.min(3, pool.length);
      for (let b = 0; b < bandCount; b += 1) {
        const start = Math.floor((b * pool.length) / bandCount);
        const end = Math.max(start + 1, Math.floor(((b + 1) * pool.length) / bandCount));
        const bandBest = [...pool.slice(start, end)].sort(
          (a, b2) => b2.importance - a.importance,
        )[0];
        if (bandBest && picked.size < adaptiveCap) {
          tryPick(bandBest);
        }
      }
    }

    // Stage B: Fill remaining budget with highest semantic-importance unselected sections
    const remaining = [...scored]
      .filter((s) => !picked.has(s.orderIdx) && s.importance > -2.0)
      .sort((a, b) => b.importance - a.importance);
    for (const item of remaining) {
      if (picked.size >= adaptiveCap) break;
      tryPick(item);
    }

    // Safety fallback if a tiny document only had boilerplate/low-score sections
    if (picked.size === 0) {
      for (const item of scored.slice(0, cap)) {
        tryPick(item);
      }
    }

    // Restore natural document reading order (BAB I -> BAB akhir)
    chosen = Array.from(picked.values()).sort((a, b) => a.orderIdx - b.orderIdx);
  } else if (mergedSections.length <= cap) {
    chosen = mergedSections;
  } else {
    // Lite mode: preserve existing stratified beginning-to-end sampling untouched
    const substantive = mergedSections.filter((s) => !/^Pasal\s+1$/i.test(s.key));
    const pool = substantive.length >= cap ? substantive : mergedSections;
    const pickedIndices = new Set<number>();
    const step = (pool.length - 1) / (cap - 1);
    for (let k = 0; k < cap; k += 1) {
      pickedIndices.add(Math.round(k * step));
    }
    chosen = Array.from(pickedIndices)
      .sort((a, b) => a - b)
      .map((idx) => pool[idx]);
  }

  const totalIndexedChars = sorted.reduce((sum, h) => sum + (h.content || '').length, 0);
  return {
    hits: chosen.map((c) => c.hit),
    meta: {
      document_id: first?.document_id ?? '',
      document_title: first?.title ?? '',
      total_indexed_chunks: sorted.length,
      total_indexed_chars: totalIndexedChars,
      selected_chunks: chosen.length,
      page_min: pageMin,
      page_max: pageMax,
      indexed_sections: sectionOrder,
      selected_sections: chosen.map((c) =>
        options?.semanticHierarchy && c.chapter && !/^BAB\b/i.test(c.key)
          ? `${c.chapter} ${c.key}`
          : c.key,
      ),
      is_partial_corpus_extract: isPartialCorpusExtract,
      is_stratified_subset: mergedSections.length > chosen.length,
      coverage_scope: isPartialCorpusExtract ? 'partial_corpus_extract' : 'full_document',
      ...(chapterOutline.length > 0 ? { chapter_outline: chapterOutline } : {}),
    },
  };
}

export interface ProgressiveDeepeningOptions {
  profile: 'original' | 'lite';
  queryText?: string;
  domain?: string;
  maxCharsPerSection?: number;
  maxTotalChars?: number;
}

/**
 * Shared progressive multi-turn context expansion (benefits both Original GPU and Lite CPU).
 * Preserves high-importance anchor sections from the previous turn (preventing substance loss)
 * while adding NEW unseen substantive sections from the same document within profile budget.
 */
export function selectProgressiveDeepeningHits(
  allDocChunks: SearchHit[],
  priorSectionKeys: Set<string>,
  options: ProgressiveDeepeningOptions,
): {
  hits: SearchHit[];
  preservedPriorCount: number;
  addedNewCount: number;
  chapterOutline: string[];
} {
  const sorted = [...allDocChunks].sort(
    (a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0),
  );
  const maxCharsPerSection =
    options.maxCharsPerSection ?? (options.profile === 'original' ? 1600 : 1200);
  const maxTotalChars =
    options.maxTotalChars ?? (options.profile === 'original' ? 13_000 : 5_500);
  const priorQuota = options.profile === 'original' ? 6 : 3;
  const newQuota = options.profile === 'original' ? 6 : 3;
  const maxHits = priorQuota + newQuota;

  const nonTocSorted = sorted.filter(
    (h) => !/^\s*Daftar\s+(?:Isi|Tabel|Gambar|Lampiran)\b/i.test(h.legal_path || ''),
  );
  const workingSorted = nonTocSorted.length > 0 ? nonTocSorted : sorted;
  const sectionOrder: string[] = [];
  const sectionGroups = new Map<string, SearchHit[]>();
  for (let i = 0; i < workingSorted.length; i += 1) {
    const h = workingSorted[i];
    const key = extractTopSectionKey(h.legal_path, h.chunk_index ?? i);
    if (!sectionGroups.has(key)) {
      sectionGroups.set(key, []);
      sectionOrder.push(key);
    }
    sectionGroups.get(key)!.push(h);
  }

  const focusTerms = extractSummaryQueryFocusTerms(options.queryText);
  const preferPbb = !options.domain || options.domain === 'pbb-p2';

  const mergedSections = sectionOrder.map((key, orderIdx) => {
    const group = sectionGroups.get(key)!;
    const chapter = group.find((g) => g.chapter_label)?.chapter_label ?? null;
    const displayPath = chapter && !/^BAB\b/i.test(key) ? `${chapter} > ${key}` : key;
    const parts: string[] = [];
    let totalLen = 0;
    let truncated = false;
    for (const item of group) {
      const piece = item.content.trim();
      if (!piece) continue;
      if (totalLen + piece.length > maxCharsPerSection && parts.length > 0) {
        truncated = true;
        break;
      }
      parts.push(piece);
      totalLen += piece.length + 1;
    }
    if (truncated) {
      const lastPiece = group[group.length - 1].content.trim();
      if (lastPiece) {
        const tail = lastPiece.length > 280 ? lastPiece.slice(-280).trim() : lastPiece;
        if (!parts.some((p) => p.includes(tail.slice(-60)))) {
          parts.push(`[...]\n${tail}`);
        }
      }
    }
    const base = group[0];
    const content = parts.join('\n') || base.content;
    const normKey = key.toLowerCase();
    const isPrior = priorSectionKeys.has(normKey);
    const importance = scoreSectionSemanticImportance(key, content, focusTerms, preferPbb);
    return {
      key,
      chapter,
      orderIdx,
      isPrior,
      importance,
      hit: {
        ...base,
        legal_path: appendPageRangeSuffix(displayPath, group),
        content,
        context_role: (isPrior ? 'primary' : 'expanded') as 'primary' | 'expanded',
      },
    };
  });

  const chapterOutline = buildChapterOutline(mergedSections);
  const picked = new Map<number, (typeof mergedSections)[number]>();
  let totalChars = 0;
  let preservedPriorCount = 0;
  let addedNewCount = 0;

  const tryPick = (item: (typeof mergedSections)[number]): boolean => {
    if (picked.has(item.orderIdx)) return false;
    const itemLen = item.hit.content.length;
    if (picked.size >= 3 && totalChars + itemLen > maxTotalChars) return false;
    picked.set(item.orderIdx, item);
    totalChars += itemLen;
    if (item.isPrior) preservedPriorCount += 1;
    else addedNewCount += 1;
    return true;
  };

  // 0. Topic-Anchored Reservation (with Indonesian affix stemming):
  //    When the deepening query names explicit substance topics (e.g. "kerahasiaan" -> stem "rahasia"
  //    matching "merahasiakan"), lock matching sections FIRST (from prior OR unseen) with higher weight
  //    for specific terms over generic legal nouns ("kewajiban", "data").
  if (focusTerms.size > 0) {
    const GENERIC_FOCUS = new Set(['kewajiban', 'ketentuan', 'pelaksanaan', 'aturan', 'peraturan', 'data', 'datanya']);
    const weightedStems = Array.from(focusTerms).map((t) => ({
      raw: t,
      stem: stemIndonesianToken(t),
      weight: GENERIC_FOCUS.has(t) ? 0.5 : 3.0,
    }));
    const topicMatched = mergedSections
      .map((s) => {
        const hay = `${s.key} ${s.chapter || ''} ${s.hit.content}`.toLowerCase();
        let topicScore = 0;
        let specificHits = 0;
        for (const ws of weightedStems) {
          if (hay.includes(ws.raw) || (ws.stem.length >= 4 && hay.includes(ws.stem))) {
            topicScore += ws.weight;
            if (ws.weight >= 3.0) specificHits += 1;
          }
        }
        return { item: s, topicScore, specificHits };
      })
      .filter((x) => x.topicScore > 0)
      .sort((a, b) => b.specificHits - a.specificHits || b.topicScore - a.topicScore || b.item.importance - a.item.importance);
    const topicQuota = Math.min(4, Math.max(2, Math.floor(maxHits / 3)));
    let topicPicked = 0;
    for (const { item } of topicMatched) {
      if (topicPicked >= topicQuota || picked.size >= maxHits) break;
      if (tryPick(item)) topicPicked += 1;
    }
  }

  // 1. Preserve prior anchor sections across EVERY chapter already covered (so BAB IV / Monitoring /
  //    Evaluasi / closing provisions from Turn 2 are never dropped during Turn 3 deepening),
  //    then fill remaining priorQuota by highest importance.
  const priorPool = mergedSections
    .filter((s) => s.isPrior && s.importance > -4.0)
    .sort((a, b) => b.importance - a.importance);
  const coveredPriorChapters = new Set<string>();
  for (const item of priorPool) {
    if (preservedPriorCount >= priorQuota) break;
    if (item.chapter && !coveredPriorChapters.has(item.chapter)) {
      if (tryPick(item)) coveredPriorChapters.add(item.chapter);
    }
  }
  for (const item of priorPool) {
    if (preservedPriorCount >= priorQuota) break;
    tryPick(item);
  }

  // 2. Add NEW unseen substantive sections (preferring chapters/topics not yet covered)
  const unseenPool = mergedSections
    .filter((s) => !s.isPrior && s.importance > -2.0)
    .sort((a, b) => b.importance - a.importance);
  for (const item of unseenPool) {
    if (addedNewCount >= newQuota || picked.size >= maxHits) break;
    tryPick(item);
  }

  // 3. Backfill remaining slots with any additional substantive prior or unseen sections
  if (picked.size < maxHits) {
    const rest = mergedSections
      .filter((s) => !picked.has(s.orderIdx) && s.importance > -2.0)
      .sort((a, b) => b.importance - a.importance);
    for (const item of rest) {
      if (picked.size >= maxHits) break;
      tryPick(item);
    }
  }

  // Restore natural document reading order
  const chosen = Array.from(picked.values()).sort((a, b) => a.orderIdx - b.orderIdx);
  return {
    hits: chosen.map((c) => c.hit),
    preservedPriorCount,
    addedNewCount,
    chapterOutline,
  };
}

const GENERIC_TITLE_TOPIC_STOPWORDS = new Set([
  'yang', 'dan', 'atau', 'untuk', 'dari', 'pada', 'dengan', 'dalam', 'oleh', 'tentang',
  'atas', 'sebagai', 'adalah', 'bisa', 'dapat', 'harus', 'wajib', 'jika', 'kalau', 'bila',
  'apa', 'berapa', 'bagaimana', 'gimana', 'kapan', 'dimana', 'siapa', 'kenapa', 'mengapa',
  'ada', 'tidak', 'bukan', 'belum', 'sudah', 'masih', 'akan', 'saja', 'aja', 'dong', 'nih',
  'ya', 'min', 'kak', 'pak', 'bu', 'saya', 'aku', 'kita', 'anda', 'kamu', 'ini', 'itu',
  'cara', 'syarat', 'persyaratan', 'berkas', 'dokumen', 'prosedur', 'tata', 'proses', 'langkah',
  'mengajukan', 'ajukan', 'pengajuan', 'minta', 'urus', 'ngurus', 'buat', 'bikin', 'cek',
  'jelaskan', 'jelasin', 'ringkas', 'ringkasin', 'sebutkan', 'sebutin', 'tanya', 'nanya',
  'pajak', 'bumi', 'bangunan', 'perdesaan', 'perkotaan', 'pbb', 'pbbp2', 'daerah', 'dki',
  'jakarta', 'provinsi', 'retribusi', 'peraturan', 'keputusan', 'undang', 'pemerintah',
  'menteri', 'keuangan', 'gubernur', 'kepala', 'badan', 'surat', 'edaran', 'instruksi',
  'pergub', 'perda', 'kepgub', 'pmk', 'kepbapenda', 'ingub', 'nomor', 'tahun', 'pasal',
  'ayat', 'objek', 'subjek', 'tarif', 'nilai', 'jual', 'njop', 'sppt', 'nop',
  'baru', 'lama', 'terbaru', 'sekarang', 'saat', 'hari', 'bulan', 'jenis', 'jumlah', 'total',
  'rumah', 'tinggal', 'tanah', 'kosong', 'ruko', 'apartemen', 'rusun', 'bayar', 'pembayaran',
]);

/**
 * Universal title-topic alignment helper: counts how many distinctive topic terms
 * from the user's query appear in a regulation's official title (ignoring generic
 * tax/administrative stopwords). Helps topical regulations (keberatan, pemeriksaan,
 * penagihan, pembetulan, penilaian, pendaftaran, mutasi, etc.) rank above generic
 * documents without hardcoding per-topic branches or document numbers.
 */
export function computeTitleTopicOverlap(query: string, title: string): number {
  const qTokens = (query || '')
    .toLowerCase()
    .replace(/pbb-?p2/gi, ' ')
    .match(/[a-z]{5,}/g);
  if (!qTokens || qTokens.length === 0) return 0;

  const titleTokens = new Set((title || '').toLowerCase().match(/[a-z]{5,}/g) || []);
  if (titleTokens.size === 0) return 0;

  const seen = new Set<string>();
  let matches = 0;
  for (const tok of qTokens) {
    if (GENERIC_TITLE_TOPIC_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    if (titleTokens.has(tok)) {
      matches += 1;
    }
  }
  return matches;
}

/**
 * Extracts a regulation (number, 4-digit year) pair from free-form shorthand queries
 * (e.g. "peraturan menkeu no71 tahun 2026", "aturan menkeu 71/26", "pgub 11 th 2026")
 * without needing a static slang dictionary.
 */
export function extractNumberYearPair(
  query: string,
): { num: string; year: string } | null {
  const text = (query || '').trim();
  if (!text) return null;
  const expandYear = (raw: string): string | null => {
    if (raw.length === 4) {
      const n = Number(raw);
      return n >= 1990 && n <= 2035 ? raw : null;
    }
    if (raw.length === 2) {
      const n = Number(raw);
      return n >= 10 && n <= 35 ? `20${raw}` : null;
    }
    return null;
  };
  const m1 = text.match(
    /\b(?:no\.?|nomor)\s*(\d{1,4})\s*(?:\/|(?:tahun|thn|th)\.?\s+)((?:19|20)\d{2}|\d{2})\b/i,
  );
  if (m1) {
    const year = expandYear(m1[2]);
    if (year) return { num: String(Number(m1[1])), year };
  }
  const m2 = text.match(/(?<!\/\s*)\b(\d{1,4})\s*\/\s*((?:19|20)\d{2}|\d{2})\b(?!\s*\/)/);
  if (m2) {
    const year = expandYear(m2[2]);
    if (year && (m2[2].length === 4 || !/\b(?:tanggal|tgl)\b/i.test(text))) {
      return { num: String(Number(m2[1])), year };
    }
  }
  const m3 = text.match(
    /\b([a-z.]{2,20})\s+(\d{1,4})\s+(?:tahun|thn|th)\.?\s+((?:19|20)\d{2})\b/i,
  );
  if (
    m3 &&
    !/^(?:juta|ribu|miliar|milyar|triliun|rp|rupiah|persen|pasal|ayat|bulan|hari|objek|rumah|unit|poin|tahap|pajak|pbb|njop|tarif|denda|bayar|selama)$/i.test(
      m3[1],
    )
  ) {
    const year = expandYear(m3[3]);
    if (year) return { num: String(Number(m3[2])), year };
  }
  return null;
}

export interface CatalogDocumentItem {
  document_id: string;
  title: string;
  year: number | null;
  hierarchy_rank: number;
  legal_status: string | null;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
}

export interface DocumentCatalogResponse {
  total_active: number;
  filtered_count: number;
  year_min: number | null;
  year_max: number | null;
  type_counts: Array<{ label: string; count: number }>;
  items: CatalogDocumentItem[];
  sql_ms: number;
}

interface RawRow {
  chunk_id: string;
  document_id: string;
  chunk_index: number;
  title: string;
  theme_code: string;
  page_number: number | null;
  legal_path: string | null;
  content: string;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
  legal_status: string | null;
  score: number;
}

@Injectable()
export class HybridSearchService implements OnApplicationBootstrap {
  private readonly logger = new Logger(HybridSearchService.name);
  private backfillInFlight: Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> | null = null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly embeddingService: OnnxEmbeddingService,
    private readonly rerankerService: OnnxRerankerService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.embeddingService.isReady()) return;
    const timer = setTimeout(() => {
      void this.backfillMissingEmbeddings()
        .then((res) => {
          if (res.total_missing > 0) {
            this.logger.log(
              `Startup embedding backfill finished: ${res.embedded}/${res.total_missing} chunks in ${res.duration_ms}ms`,
            );
          }
        })
        .catch((err) => {
          this.logger.warn(
            `Startup embedding backfill skipped/failed: ${String(err)}`,
          );
        });
    }, 2000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async backfillMissingEmbeddings(): Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> {
    if (this.backfillInFlight) {
      return this.backfillInFlight;
    }
    this.backfillInFlight = this.runBackfillMissingEmbeddings().finally(() => {
      this.backfillInFlight = null;
    });
    return this.backfillInFlight;
  }

  private async runBackfillMissingEmbeddings(): Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> {
    const start = Date.now();
    const res = await this.pool.query<{
      id: string;
      title: string;
      legal_path: string | null;
      content: string;
    }>(`
      SELECT c.id, d.title, c.legal_path, c.content
      FROM document_chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.embedding IS NULL AND d.status = 'active'
      ORDER BY c.created_at ASC
    `);

    const rows = res.rows;
    if (rows.length === 0) {
      return { total_missing: 0, embedded: 0, duration_ms: Date.now() - start };
    }

    const batchSize = 16;
    let embedded = 0;

    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      const texts = slice.map(
        (r) =>
          `${r.title}${r.legal_path ? ` — ${r.legal_path}` : ''}\n${r.content}`,
      );
      const vectors = await this.embeddingService.embedPassages(texts);

      for (let j = 0; j < slice.length; j++) {
        const vecLiteral = `[${vectors[j].join(',')}]`;
        await this.pool.query(
          `UPDATE document_chunks SET embedding = $1::vector WHERE id = $2`,
          [vecLiteral, slice[j].id],
        );
        embedded++;
      }
      // Yield between batches so concurrent chat/rerank requests never stutter
      await new Promise((r) => setTimeout(r, 80));
    }

    const durationMs = Date.now() - start;
    this.logger.log(
      `Backfilled ${embedded}/${rows.length} chunk embeddings in ${durationMs}ms`,
    );
    return { total_missing: rows.length, embedded, duration_ms: durationMs };
  }

  /**
   * Public search entrypoint with:
   * - Split comparison (legal_queries) for 2-6 regulations
   * - Missing requested document detection + alternative fallback
   * - Article neighbor expansion (same Pasal adjacent chunks)
   */
  async search(
    query: string,
    domain = 'PBB-P2',
    topK = 6,
    options?: { priorDocumentId?: string | null },
  ): Promise<SearchResponse> {
    const t0 = Date.now();

    // 1. Multi-regulation comparison split (paritas v1 legal_queries)
    const splitQueries = legalQueries(query);
    if (splitQueries.length >= 2) {
      const asksCrossRegRepeal =
        /\b(?:status(?:\s+(?:hukum|keberlakuan))?|masih\s+berlaku|sudah\s+dicabut|dicabut|tidak\s+berlaku|berlaku\s+sekarang|pengganti(?:nya)?)\b/i.test(
          query,
        );
      // When asking about the validity/repeal status of an older regulation relative to a newer one,
      // prioritize a dedicated repeal-status branch targeting the older regulation so closing
      // repeal clauses (e.g. "dicabut dan dinyatakan tidak berlaku") are retrieved alongside branches.
      const effectiveBranches = [...splitQueries];
      let repealOldestPair: { num: string; year: string } | null = null;
      if (asksCrossRegRepeal) {
        const regMentions = Array.from(
          query.matchAll(
            /\b((?:perda|pergub|kepgub|kepbapenda|kepkaban|pmk|pp|uu|peraturan\s+\w+|keputusan\s+\w+|undang[- ]undang)\s+(?:nomor|no\.?)?\s*\d{1,4}\s+(?:tahun|thn|th\.?)\s+((?:19|20)\d{2}))\b/gi,
          ),
        ).map((m) => ({ label: m[1].trim(), year: Number(m[2]) }));
        if (regMentions.length >= 2) {
          const oldest = [...regMentions].sort((a, b) => a.year - b.year)[0];
          repealOldestPair = extractNumberYearPair(oldest.label);
          effectiveBranches.unshift(`status dicabut berlaku ${oldest.label}`);
        }
      }
      const perBranchK = Math.max(2, Math.ceil(topK / effectiveBranches.length) + 1);
      const branchResults = await Promise.all(
        effectiveBranches.map((subQ) => this.searchSingle(subQ, domain, perBranchK)),
      );
      const merged: SearchHit[] = [];
      const seen = new Set<string>();
      const hasRepealBranchHit =
        Boolean(repealOldestPair) &&
        Boolean(
          branchResults[0]?.hits.some((h) =>
            /(?:dicabut|tidak\s+berlaku)/i.test(h.content),
          ),
        );
      const isRepealedOldDocHit = (hit: SearchHit): boolean => {
        if (!repealOldestPair || !hasRepealBranchHit) return false;
        const oldTitleRe = new RegExp(
          `\\bnomor\\s+${repealOldestPair.num}\\s+tahun\\s+${repealOldestPair.year}\\b`,
          'i',
        );
        return (
          oldTitleRe.test(hit.title) &&
          !/(?:dicabut|tidak\s+berlaku)/i.test(hit.content)
        );
      };
      if (hasRepealBranchHit && branchResults[0]) {
        for (const hit of branchResults[0].hits) {
          if (
            /(?:dicabut|tidak\s+berlaku)/i.test(hit.content) &&
            !seen.has(hit.chunk_id)
          ) {
            seen.add(hit.chunk_id);
            merged.push(hit);
          }
        }
      }
      const maxLen = Math.max(...branchResults.map((b) => b.hits.length));
      for (let idx = 0; idx < maxLen; idx++) {
        for (const br of branchResults) {
          const hit = br.hits[idx];
          if (hit && !seen.has(hit.chunk_id) && !isRepealedOldDocHit(hit)) {
            seen.add(hit.chunk_id);
            merged.push(hit);
          }
        }
      }
      const missingDocs = branchResults
        .map((b) => b.missing_requested_doc)
        .filter((x): x is string => Boolean(x));

      return {
        hits: merged.slice(0, topK),
        missing_requested_doc: missingDocs.length ? missingDocs.join(', ') : null,
        timings_ms: {
          embed: branchResults.reduce((s, b) => s + b.timings_ms.embed, 0),
          sql: branchResults.reduce((s, b) => s + b.timings_ms.sql, 0),
          rerank: branchResults.reduce((s, b) => s + b.timings_ms.rerank, 0),
          total: Date.now() - t0,
        },
        candidates_considered: branchResults.reduce(
          (s, b) => s + b.candidates_considered,
          0,
        ),
      };
    }

    return this.searchSingle(query, domain, topK, options);
  }

  private async hasMatchingDocument(query: string, domain: string): Promise<boolean> {
    const res = await this.pool.query<{ title: string }>(
      `SELECT title FROM documents WHERE status = 'active' AND theme_code = $1`,
      [domain],
    );
    return res.rows.some((r) => documentMatches(query, r.title));
  }

  private async expandSameDocumentTopicOccurrences(
    query: string,
    primaryHits: SearchHit[],
    seenIds: Set<string>,
    maxExtra: number,
  ): Promise<SearchHit[]> {
    if (primaryHits.length === 0 || maxExtra <= 0) return [];
    const asksScheduleOrMetric =
      /\b(?:kapan|berapa|target|jadwal|capaian|tahap(?:an)?|indikator|penanggung\s+jawab)\b|\d+\s*%/i.test(
        query,
      );
    if (!asksScheduleOrMetric) return [];

    const top = primaryHits[0];
    if (!top.document_id || typeof top.page_number !== 'number') return [];

    const phrases = extractSameDocFocusPhrases(query);
    if (phrases.length === 0) return [];

    const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const phrasePattern = phrases
      .map((p) => p.split(/\s+/).map(escapeRegex).join('\\s+'))
      .join('|');
    const seenList = Array.from(seenIds);

    try {
      const res = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          0.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.document_id = $1
           AND NOT (c.id = ANY($2::uuid[]))
           AND COALESCE(c.legal_path, '') !~* '^\\s*Daftar\\s+(?:Isi|Tabel|Gambar|Lampiran)\\b'
           AND ABS(COALESCE(c.page_number, $3) - $3) >= 3
           AND c.content ~* $4
         ORDER BY
           CASE WHEN c.content ~* '(20\\d{2}|%|target|indikator|penanggung)' THEN 0 ELSE 1 END,
           ABS(COALESCE(c.page_number, $3) - $3) DESC,
           c.chunk_index ASC
         LIMIT $5`,
        [top.document_id, seenList, top.page_number, phrasePattern, maxExtra],
      );

      return res.rows.map((row) => {
        const focusedContent = extractFocusedCrossPageExcerpt(row.content, phrases, 900);
        const lowPath = (row.legal_path || '').toLowerCase();
        const pathMatchesFocus = phrases.some((p) => lowPath.includes(p.toLowerCase()));
        const effectivePath = pathMatchesFocus
          ? row.legal_path
          : `Tabel/Bagian Terkait (hlm. ${row.page_number ?? '?'})`;
        return {
          chunk_id: row.chunk_id,
          document_id: row.document_id,
          chunk_index: row.chunk_index,
          title: row.title,
          theme_code: row.theme_code,
          page_number: row.page_number,
          legal_path: effectivePath,
          content: focusedContent,
          source_url: row.source_url,
          pdf_url: row.pdf_url,
          portal_label: row.portal_label,
          pdf_mode: row.pdf_mode,
          legal_status: row.legal_status,
          context_role: 'expanded' as const,
          scores: {
            vector: 0,
            fts: 0,
            trgm: 0,
            pasal_boost: 0,
            passage_boost: 0,
            rerank_logit: top.scores.rerank_logit,
            final: top.scores.final - 0.02,
          },
        };
      });
    } catch (err) {
      this.logger.warn(`Cross-page occurrence expansion skipped: ${String(err)}`);
      return [];
    }
  }

  private async expandArticleNeighbors(
    primaryHits: SearchHit[],
    maxExpanded = 4,
  ): Promise<SearchHit[]> {
    if (primaryHits.length === 0 || maxExpanded <= 0) return primaryHits;
    const seen = new Set(primaryHits.map((h) => h.chunk_id));
    const expanded: SearchHit[] = [];

    for (const hit of primaryHits.slice(0, 3)) {
      if (expanded.length >= maxExpanded) break;
      if (hit.chunk_index === undefined || !hit.legal_path) continue;
      const pasalMatch = hit.legal_path.match(/\bpasal\s+\d+\b/i);
      if (!pasalMatch) continue;
      const pasalPrefix = pasalMatch[0];

      const res = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          0.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.document_id = $1
           AND c.chunk_index BETWEEN $2 AND $3
           AND c.chunk_index <> $4
           AND (c.legal_path ILIKE $5 OR c.legal_path ILIKE $6)
         ORDER BY c.chunk_index ASC
         LIMIT 6`,
        [
          hit.document_id,
          Math.max(0, hit.chunk_index - 3),
          hit.chunk_index + 3,
          hit.chunk_index,
          pasalPrefix,
          `${pasalPrefix} %`,
        ],
      );

      for (const row of res.rows) {
        if (seen.has(row.chunk_id) || expanded.length >= maxExpanded) continue;
        seen.add(row.chunk_id);
        expanded.push({
          chunk_id: row.chunk_id,
          document_id: row.document_id,
          chunk_index: row.chunk_index,
          title: row.title,
          theme_code: row.theme_code,
          page_number: row.page_number,
          legal_path: row.legal_path,
          content: row.content,
          source_url: row.source_url,
          pdf_url: row.pdf_url,
          portal_label: row.portal_label,
          pdf_mode: row.pdf_mode,
          legal_status: row.legal_status,
          context_role: 'expanded',
          scores: {
            vector: 0,
            fts: 0,
            trgm: 0,
            pasal_boost: hit.scores.pasal_boost,
            passage_boost: 0,
            rerank_logit: hit.scores.rerank_logit,
            final: hit.scores.final - 0.01,
          },
        });
      }
    }

    return [...primaryHits, ...expanded];
  }

  private async searchSingle(
    rawQuery: string,
    domain: string,
    topK: number,
    options?: { priorDocumentId?: string | null },
  ): Promise<SearchResponse> {
    const t0 = Date.now();

    // Check missing requested document (paritas v1 missing_requested_doc)
    let missingRequestedDoc: string | null = null;
    let query = rawQuery;
    const requestedLabel = requestedDocumentLabel(rawQuery);
    if (requestedLabel) {
      const exists = await this.hasMatchingDocument(rawQuery, domain);
      if (!exists) {
        missingRequestedDoc = requestedLabel;
        const altQuery = stripDocumentFilter(rawQuery);
        if (altQuery.length >= 3) {
          query = altQuery;
        }
      }
    }

    const expandedQuery = expandTaxQuery(query);
    const normQuery = normalizeLegalQuery(query);
    const pasals = requestedPasals(query);
    const lexTerms = lexicalExpansions(query);
    const ftsQueryText = [normQuery, ...lexTerms].join(' ').trim();

    // 1. Vector embedding
    const tEmbedStart = Date.now();
    let queryVecLiteral: string | null = null;
    if (this.embeddingService.isReady()) {
      const vec = await this.embeddingService.embedQuery(expandedQuery);
      queryVecLiteral = `[${vec.join(',')}]`;
    }
    const embedMs = Date.now() - tEmbedStart;

    // 2. Hybrid SQL: pgvector HNSW + tsvector GIN + pg_trgm GIN + Pasal & Explicit Doc match
    const tSqlStart = Date.now();
    const effectiveQuery = stripNegatedRegulations(query);
    const effectiveNorm = effectiveQuery.toLowerCase();
    const docRefMatch = effectiveNorm.match(
      /\b(pergub|perda|kepgub|kepbapenda|kepkaban|pmk|pp|uu)\s+(?:nomor\s+)?(\d+)\s+(?:tahun\s+)?(\d{4})\b/i,
    );
    const isHkpdQuery = /\b(?:uu|undang[ -]undang)\s+hkpd\b/i.test(effectiveNorm);
    const fullKindMap: Record<string, string> = {
      pergub: 'peraturan gubernur',
      perda: 'peraturan daerah',
      kepgub: 'keputusan gubernur',
      kepbapenda: 'keputusan kepala badan',
      kepkaban: 'keputusan kepala badan',
      pmk: 'peraturan menteri keuangan',
      pp: 'peraturan pemerintah',
      uu: 'undang-undang',
    };
    // Use exact word-boundary regex so "Nomor 7 Tahun 2025" NEVER substring-matches 17, 27, 71, or 857
    const docPattern = docRefMatch
      ? `${fullKindMap[docRefMatch[1].toLowerCase()] || docRefMatch[1]}.*\\mNomor\\s+${Number(docRefMatch[2])}\\s+Tahun\\s+${docRefMatch[3]}\\M`
      : isHkpdQuery
        ? 'undang-?undang.*\\mNomor\\s+1\\s+Tahun\\s+2022\\M'
        : null;

    // Zero-dictionary SQL fallback:
    // (a) Year-less explicit doc like "pmk no7" -> latest active PMK Nomor 7 Tahun YYYY
    // (b) Unstandardized shorthand like "aturan menkeu 71/26" -> Nomor + Tahun + pg_trgm similarity
    let fuzzyDocId: string | null = null;
    if (!docPattern) {
      const kindNum = extractKindAndNumberWithoutYear(effectiveQuery);
      if (kindNum) {
        const fullKind = fullKindMap[kindNum.kind] || kindNum.kind;
        const kindRes = await this.pool.query<{ id: string }>(
          `SELECT id
           FROM documents
           WHERE status = 'active' AND theme_code = $1
             AND title ~* $2
           ORDER BY COALESCE((regexp_match(title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC
           LIMIT 1`,
          [domain, `${fullKind}.*\\mNomor\\s+${kindNum.num}\\s+Tahun\\s+\\d{4}\\M`],
        );
        if (kindRes.rows.length === 1) {
          fuzzyDocId = kindRes.rows[0].id;
        }
      }
      if (!fuzzyDocId) {
        const pair = extractNumberYearPair(effectiveQuery);
        if (pair) {
          const fuzzyRes = await this.pool.query<{ id: string; sim: number }>(
            `SELECT id, similarity(title, $3)::float AS sim
             FROM documents
             WHERE status = 'active' AND theme_code = $1
               AND title ~* $2
             ORDER BY sim DESC
             LIMIT 2`,
            [domain, `\\mNomor\\s+${pair.num}\\s+Tahun\\s+${pair.year}\\M`, effectiveQuery],
          );
          if (fuzzyRes.rows.length === 1) {
            fuzzyDocId = fuzzyRes.rows[0].id;
          } else if (
            fuzzyRes.rows.length >= 2 &&
            fuzzyRes.rows[0].sim >= 0.08 &&
            fuzzyRes.rows[0].sim >= fuzzyRes.rows[1].sim + 0.03
          ) {
            fuzzyDocId = fuzzyRes.rows[0].id;
          }
        }
      }
      // (c) Informal single-document summary/overview query without number/year
      //     (e.g. "jelasin secara rinci dari keseluruhan dokumen kepkaban tentang roadmap itu"
      //      or follow-up "jelasin secara keseluruhan" anchored to priorDocumentId)
      if (!fuzzyDocId && SINGLE_DOC_SUMMARY_RE.test(normQuery)) {
        const informalKindMatch = effectiveNorm.match(
          /\b(kepkaban|kepbapenda|keputusan\s+kepala\s+badan|pergub|peraturan\s+gubernur|perda|peraturan\s+daerah|kepgub|keputusan\s+gubernur|pmk|peraturan\s+menteri\s+keuangan)\b/i,
        );
        if (informalKindMatch) {
          const rawKind = informalKindMatch[1].toLowerCase().replace(/\s+/g, ' ');
          const targetKind = fullKindMap[rawKind] || rawKind;
          const kindSimRes = await this.pool.query<{ id: string; sim: number }>(
            `SELECT id, similarity(title, $3)::float AS sim
             FROM documents
             WHERE status = 'active' AND theme_code = $1
               AND title ~* $2
             ORDER BY sim DESC
             LIMIT 2`,
            [domain, targetKind, effectiveQuery],
          );
          if (kindSimRes.rows.length === 1) {
            fuzzyDocId = kindSimRes.rows[0].id;
          } else if (
            kindSimRes.rows.length >= 2 &&
            kindSimRes.rows[0].sim >= 0.1 &&
            kindSimRes.rows[0].sim >= kindSimRes.rows[1].sim + 0.04
          ) {
            fuzzyDocId = kindSimRes.rows[0].id;
          }
        }
        if (!fuzzyDocId && options?.priorDocumentId) {
          fuzzyDocId = options.priorDocumentId;
        }
      }
    }
    const hasExplicitDoc = Boolean(docPattern || fuzzyDocId);
    const isComparisonQuery = /\b(?:banding(?:kan|in)?|bedanya|perbedaan|vs\b|dibanding(?:kan)?)\b/i.test(
      normQuery,
    );
    const isDocRefOrConfirm = isDocumentReferenceOrConfirmationQuery(normQuery);
    // Universal single-chapter retrieval (e.g. "coba detail bab 1 dulu deh", "jelasin BAB III")
    // Normalizes Arabic/Roman numerals ("bab 1" -> "BAB I") and fetches all non-TOC sub-sections
    // of that chapter directly from the active/explicit document so reranker never drops it.
    const requestedSingleChapter =
      !isDocRefOrConfirm &&
      !missingRequestedDoc &&
      pasals.size === 0 &&
      !isComparisonQuery &&
      !WHOLE_DOC_MULTI_BAB_RE.test(normQuery)
        ? normalizeChapterIdentifier(normQuery)
        : null;
    const chapterTargetDocId =
      requestedSingleChapter
        ? fuzzyDocId ?? (!docPattern ? options?.priorDocumentId ?? null : null)
        : null;
    if (requestedSingleChapter && (chapterTargetDocId || docPattern)) {
      const tChapSql = Date.now();
      const chapDocRes = chapterTargetDocId
        ? { rows: [{ id: chapterTargetDocId }] }
        : await this.pool.query<{ id: string }>(
            `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND title ~* $2
             ORDER BY COALESCE((regexp_match(title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC
             LIMIT 1`,
            [domain, docPattern],
          );
      const resolvedChapDocId = chapDocRes.rows[0]?.id;
      if (resolvedChapDocId) {
        const docChunksRes = await this.pool.query<
          RawRow & { metadata_json?: Record<string, unknown> | null }
        >(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content, c.metadata_json,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.id = $1 AND d.status = 'active'
           ORDER BY c.chunk_index ASC`,
          [resolvedChapDocId],
        );
        const chapterRows = docChunksRes.rows.filter((r) => {
          if (/^\s*Daftar\s+(?:Isi|Tabel|Gambar|Lampiran)\b/i.test(r.legal_path || '')) {
            return false;
          }
          const ch = normalizeChapterIdentifier(
            extractChapterLabel(r.metadata_json?.km_legal_path, r.legal_path) || r.legal_path,
          );
          return ch === requestedSingleChapter;
        });
        if (chapterRows.length > 0) {
          // Group by sub-section legal_path in natural reading order with proportional char budget
          const aiProfile = loadAppConfig().aiProfile;
          const totalBudget = aiProfile === 'original' ? 13_500 : 5_400;
          const secOrder: string[] = [];
          const secMap = new Map<string, typeof chapterRows>();
          for (const r of chapterRows) {
            const k = (r.legal_path || requestedSingleChapter)
              .replace(/\s*\(hlm\.[^)]+\)\s*$/i, '')
              .trim();
            if (!secMap.has(k)) {
              secMap.set(k, []);
              secOrder.push(k);
            }
            secMap.get(k)!.push(r);
          }
          const maxSections = aiProfile === 'original' ? 16 : 10;
          const cappedOrder = secOrder.slice(0, maxSections);
          const perSecBudget = Math.max(450, Math.floor(totalBudget / cappedOrder.length));
          const chapHits: SearchHit[] = cappedOrder.map((k) => {
            const grp = secMap.get(k)!;
            const base = grp[0];
            const pages = grp
              .map((g) => g.page_number)
              .filter((p): p is number => typeof p === 'number' && p > 0);
            const pageSuffix =
              pages.length > 0
                ? Math.min(...pages) === Math.max(...pages)
                  ? ` (hlm. ${Math.min(...pages)})`
                  : ` (hlm. ${Math.min(...pages)}–${Math.max(...pages)})`
                : '';
            const joined = grp.map((g) => (g.content || '').trim()).filter(Boolean).join('\n');
            let content = joined;
            if (joined.length > perSecBudget) {
              const slice = joined.slice(0, perSecBudget);
              const cut = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'));
              content = cut >= Math.floor(perSecBudget * 0.5) ? slice.slice(0, cut + 1).trim() : slice.trim();
            }
            return {
              chunk_id: base.chunk_id,
              document_id: base.document_id,
              chunk_index: base.chunk_index,
              title: base.title,
              theme_code: base.theme_code,
              page_number: base.page_number,
              legal_path: `${k}${pageSuffix}`,
              chapter_label: requestedSingleChapter,
              content,
              source_url: base.source_url,
              pdf_url: base.pdf_url,
              portal_label: base.portal_label,
              pdf_mode: base.pdf_mode,
              legal_status: base.legal_status,
              context_role: 'primary',
              scores: {
                vector: 1,
                fts: 0,
                trgm: 0,
                pasal_boost: 0,
                passage_boost: 0,
                rerank_logit: null,
                final: 1,
              },
            };
          });
          return {
            hits: chapHits,
            missing_requested_doc: null,
            focused_document_meta: {
              mode: 'focused_section',
              document_id: resolvedChapDocId,
              document_title: chapterRows[0].title,
              focus_label: requestedSingleChapter,
              matched_section_count: chapHits.length,
              matched_section_titles: cappedOrder,
            },
            timings_ms: {
              embed: embedMs,
              sql: Date.now() - tChapSql,
              rerank: 0,
              total: Date.now() - t0,
            },
            candidates_considered: chapterRows.length,
          };
        }
      }
    }
    const anaphoricPriorSummaryDocId =
      !hasExplicitDoc && options?.priorDocumentId && SINGLE_DOC_SUMMARY_RE.test(normQuery)
        ? options.priorDocumentId
        : null;
    const isSingleDocSummary =
      !isDocRefOrConfirm &&
      !missingRequestedDoc &&
      (hasExplicitDoc || Boolean(anaphoricPriorSummaryDocId)) &&
      pasals.size === 0 &&
      !isComparisonQuery &&
      SINGLE_DOC_SUMMARY_RE.test(normQuery) &&
      !/\b(?:definisi|pengertian|arti\s+dari|apa\s+itu|apa\s+yang\s+dimaksud)\b/i.test(normQuery);

    if (isSingleDocSummary) {
      const tSummarySql = Date.now();
      const directSummaryDocId = fuzzyDocId ?? anaphoricPriorSummaryDocId;
      const targetDocRes = await this.pool.query<{ id: string }>(
        directSummaryDocId
          ? `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND id = $2 LIMIT 1`
          : `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND title ~* $2
             ORDER BY COALESCE((regexp_match(title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC
             LIMIT 1`,
        [domain, directSummaryDocId ?? docPattern],
      );
      const targetDocId = targetDocRes.rows[0]?.id;
      if (targetDocId) {
        const docChunksRes = await this.pool.query<
          RawRow & { metadata_json?: Record<string, unknown> | null }
        >(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content, c.metadata_json,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.id = $1
           ORDER BY c.chunk_index ASC`,
          [targetDocId],
        );
        if (docChunksRes.rows.length > 0) {
          const allDocTopicSet = new Set<string>();
          for (const r of docChunksRes.rows) {
            const tags = r.metadata_json?.topic_tags;
            if (Array.isArray(tags)) {
              for (const t of tags) {
                if (typeof t === 'string' && t) allDocTopicSet.add(t);
              }
            }
          }
          const otherTopics = formatOtherTopicLabels(allDocTopicSet, domain);
          const asksFullDocScope =
            /\b(?:per\s+bab|semua\s+bab|seluruh\s+bab|keseluruhan|menyeluruh|secara\s+(?:rinci|lengkap)|seluruh\s+(?:isi|dokumen)|selain\s+pbb|lintas\s+pajak|penutup|peralihan|pencabutan|dicabut)\b/i.test(
              normQuery,
            );
          const asksCrossTaxScope =
            /\b(?:selain\s+pbb|lintas\s+pajak|seluruh\s+jenis\s+pajak|semua\s+bab|seluruh\s+bab|per\s+bab)\b/i.test(
              normQuery,
            );
          const relevantRows = asksCrossTaxScope
            ? docChunksRes.rows
            : docChunksRes.rows.filter(
                (r) =>
                  isChunkRelevantToDomain(r.metadata_json?.topic_tags, domain) ||
                  (asksFullDocScope &&
                    /\b(?:dicabut|tidak\s+berlaku|tetap\s+berlaku\s+sepanjang|ketentuan\s+peralihan|ketentuan\s+penutup|mulai\s+berlaku\s+pada\s+tanggal\s+diundangkan)\b/i.test(
                      r.content || '',
                    )),
              );
          const summarySourceRows =
            relevantRows.length > 0 ? relevantRows : docChunksRes.rows;

          const allDocHits: SearchHit[] = summarySourceRows.map((r) => ({
            chunk_id: r.chunk_id,
            document_id: r.document_id,
            chunk_index: r.chunk_index,
            title: r.title,
            theme_code: r.theme_code,
            page_number: r.page_number,
            legal_path: r.legal_path,
            chapter_label: extractChapterLabel(r.metadata_json?.km_legal_path, r.legal_path),
            content: r.content,
            source_url: r.source_url,
            pdf_url: r.pdf_url,
            portal_label: r.portal_label,
            pdf_mode: r.pdf_mode,
            legal_status: r.legal_status,
            context_role: 'primary',
            scores: {
              vector: 1,
              fts: 0,
              trgm: 0,
              pasal_boost: 0,
              passage_boost: 0,
              rerank_logit: null,
              final: 1,
            },
          }));
          const fullDocPartialExtract = detectPartialCorpusExtract(docChunksRes.rows);
          const aiProfile = loadAppConfig().aiProfile;
          const isOriginal = aiProfile === 'original';
          const summaryMaxHits = isOriginal ? 9 : 6;
          const { hits: summaryHits, meta } = selectStratifiedSummaryHits(
            allDocHits,
            summaryMaxHits,
            isOriginal ? 1600 : 1100,
            fullDocPartialExtract,
            {
              semanticHierarchy: true,
              profile: aiProfile,
              queryText: normQuery,
              domain,
              maxTotalChars: isOriginal ? 11_500 : 5_800,
            },
          );
          if (otherTopics.length > 0) {
            meta.other_document_topics = otherTopics;
            if (!meta.is_partial_corpus_extract) {
              meta.coverage_scope = 'theme_filtered';
            }
          }
          return {
            hits: summaryHits,
            missing_requested_doc: null,
            document_summary_meta: meta,
            timings_ms: {
              embed: embedMs,
              sql: Date.now() - tSummarySql,
              rerank: 0,
              total: Date.now() - t0,
            },
            candidates_considered: allDocHits.length,
          };
        }
      }
    }

    const allowedTopicTags = domainToAllowedTopicTags(domain);

    const [vecRows, ftsRows, trgmRows, pasalRows, docRows] = await Promise.all([
      queryVecLiteral
        ? this.pool
            .query<RawRow>(
              `SELECT
                c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                c.page_number, c.legal_path, c.content,
                d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                (1 - (c.embedding <=> $1::vector))::float AS score
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.status = 'active' AND d.theme_code = $2 AND c.embedding IS NOT NULL
                 AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $3::text[])
               ORDER BY c.embedding <=> $1::vector ASC
               LIMIT 30`,
              [queryVecLiteral, domain, allowedTopicTags],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),

      this.pool
        .query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            ts_rank_cd(c.tsv, plainto_tsquery('indonesian', $1))::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active' AND d.theme_code = $2
             AND c.tsv @@ plainto_tsquery('indonesian', $1)
             AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $3::text[])
           ORDER BY score DESC
           LIMIT 30`,
          [ftsQueryText, domain, allowedTopicTags],
        )
        .then((r) => r.rows),

      this.pool
        .query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            similarity(c.content, $1)::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active' AND d.theme_code = $2
             AND similarity(c.content, $1) > 0.05
             AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $3::text[])
           ORDER BY score DESC
           LIMIT 20`,
          [normQuery, domain, allowedTopicTags],
        )
        .then((r) => r.rows),

      pasals.size > 0
        ? this.pool
            .query<RawRow>(
              `SELECT
                c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                c.page_number, c.legal_path, c.content,
                d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                1.0::float AS score
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.status = 'active' AND d.theme_code = $1
                 AND (c.legal_path ~* $2 OR c.content ~* $2)
                 AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $3::text[])
               LIMIT 25`,
              [domain, `\\mPasal\\s+(${Array.from(pasals).join('|')})\\M`, allowedTopicTags],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),

      (docPattern || fuzzyDocId) && queryVecLiteral
        ? this.pool
            .query<RawRow>(
              fuzzyDocId
                ? `SELECT
                    c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                    c.page_number, c.legal_path, c.content,
                    d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                    (1 - (c.embedding <=> $1::vector))::float AS score
                   FROM document_chunks c
                   JOIN documents d ON d.id = c.document_id
                   WHERE d.status = 'active' AND d.theme_code = $2
                     AND d.id = $3 AND c.embedding IS NOT NULL
                     AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $4::text[])
                   ORDER BY c.embedding <=> $1::vector ASC
                   LIMIT 20`
                : `SELECT
                    c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                    c.page_number, c.legal_path, c.content,
                    d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                    (1 - (c.embedding <=> $1::vector))::float AS score
                   FROM document_chunks c
                   JOIN documents d ON d.id = c.document_id
                   WHERE d.status = 'active' AND d.theme_code = $2
                     AND d.title ~* $3 AND c.embedding IS NOT NULL
                     AND (c.metadata_json->'topic_tags' IS NULL OR c.metadata_json->'topic_tags' ?| $4::text[])
                   ORDER BY c.embedding <=> $1::vector ASC
                   LIMIT 20`,
              [queryVecLiteral, domain, fuzzyDocId ?? docPattern, allowedTopicTags],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),
    ]);
    const sqlMs = Date.now() - tSqlStart;

    // 3. Merge + RRF + Legal Boost
    const map = new Map<string, SearchHit>();
    const upsert = (row: RawRow) => {
      let existing = map.get(row.chunk_id);
      if (!existing) {
        existing = {
          chunk_id: row.chunk_id,
          document_id: row.document_id,
          chunk_index: row.chunk_index,
          title: row.title,
          theme_code: row.theme_code,
          page_number: row.page_number,
          legal_path: row.legal_path,
          content: row.content,
          source_url: row.source_url,
          pdf_url: row.pdf_url,
          portal_label: row.portal_label,
          pdf_mode: row.pdf_mode,
          legal_status: row.legal_status,
          context_role: 'primary',
          scores: {
            vector: 0,
            fts: 0,
            trgm: 0,
            pasal_boost: 0,
            passage_boost: 0,
            rerank_logit: null,
            final: 0,
          },
        };
        map.set(row.chunk_id, existing);
      }
      return existing;
    };

    const rrfK = 60;
    vecRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.vector = r.score;
      h.scores.final += 1.0 / (rrfK + idx + 1);
    });
    ftsRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.fts = r.score;
      h.scores.final += 0.9 / (rrfK + idx + 1);
    });
    trgmRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.trgm = r.score;
      h.scores.final += 0.5 / (rrfK + idx + 1);
    });
    pasalRows.forEach((r) => {
      upsert(r);
    });
    docRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.vector = Math.max(h.scores.vector, r.score);
      h.scores.final += 1.1 / (rrfK + idx + 1);
    });

    const asksLatePenalty =
      !docPattern &&
      /\b(?:denda|telat|terlambat|keterlambatan|sanksi\s+(?:bunga|administratif)|bunga\s+(?:keterlambatan|per\s+bulan|tunggakan)|menunggak|nunggak)\b/i.test(
        normQuery,
      ) &&
      !/\b(?:pembebasan|penghapusan)\s+sanksi\b/i.test(normQuery);
    const asksSanctionRate =
      asksLatePenalty ||
      (!docPattern &&
        /\b(?:angsuran|mencicil|cicil|ditunda|penundaan)\b/i.test(normQuery) &&
        !/\b(?:pembebasan|penghapusan)\s+sanksi\b/i.test(normQuery));
    const asksKeberatan = !docPattern && /\bkeberatan\b/i.test(normQuery);
    const asksKelebihan =
      !docPattern &&
      /\b(?:kelebihan\s+pembayaran|kelebihan\s+bayar|lebih\s+bayar|restitusi|bayar\s+dua\s+kali|double\s+bayar|bayar\s+ganda|salah\s+transfer|balikin\s+uang|kembalikan\s+uang)\b/i.test(
        normQuery,
      );
    const asksPemindahbukuan = /\b(?:pemindahbukuan|pbk)\b/i.test(normQuery);
    const asksTanahKosong =
      !docPattern &&
      (/\btanah\s+kosong\b/i.test(normQuery) ||
        /\b(?:persentase\s+(?:njop|njkp)|njkp\s+(?:hunian|non-?hunian))\b/i.test(normQuery) ||
        (/40\s*%/i.test(query) && /60\s*%/i.test(query)));
    const asksJatuhTempo =
      !docPattern &&
      /\b(?:jatuh\s+tempo|batas\s+waktu\s+(?:bayar|pembayaran|penyetoran)|tenggat\s+(?:bayar|pembayaran))\b/i.test(
        normQuery,
      );
    const asksRepealStatus =
      hasExplicitDoc &&
      /\b(?:status(?:\s+(?:hukum|keberlakuan))?|masih\s+berlaku|sudah\s+dicabut|dicabut|tidak\s+berlaku|berlaku\s+sekarang|pengganti(?:nya)?)\b/i.test(
        query,
      );
    const asksHistoricalYear = /\b20(?:1\d|2[0-3])\b/.test(query);
    const asksExemption =
      !hasExplicitDoc &&
      !asksHistoricalYear &&
      /\b(?:pembebasan\b|keringanan\b|pengurangan\b|bebas\s+(?:pbb\b|100%|pajak\b|pokok\b))/i.test(
        normQuery,
      );
    const asksServiceSyarat =
      !docPattern &&
      !asksExemption &&
      /\b(?:syarat|persyaratan|dokumen|berkas)\b/i.test(normQuery) &&
      /\b(?:pendaftaran|mendaftarkan|daftar|pemecahan|pecah\s+sertifikat|penggabungan|pembatalan|pembetulan|mutasi|balik\s+nama|keberatan|pengembalian|restitusi|salinan|permohonan|pengajuan|objek\s+(?:pbb-?p2\s+)?baru|sppt)\b/i.test(
        normQuery,
      );

    if (asksSanctionRate) {
      const sanctionRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND c.content ~* '(sanksi administratif berupa bunga|bunga sebesar)'
           AND c.content ~* '(per bulan|paling lama 24)'
           AND c.content !~* '(pembebasan sanksi|penghapusan sanksi)'
         ORDER BY
           CASE WHEN d.title ~* '(Nomor 1 Tahun 2024|Nomor 35 Tahun 2023)' THEN 0 ELSE 1 END,
           c.page_number ASC
         LIMIT 6`,
        [domain],
      );
      sanctionRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.2 / (rrfK + idx + 1);
      });
    }

    if (asksKelebihan) {
      const kelebihanRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'kelebihan pembayaran'
         ORDER BY
           CASE WHEN d.title ~* 'Nomor 86 Tahun 2020' THEN 0 ELSE 1 END,
           CASE WHEN COALESCE(c.legal_path, '') ~* '^pasal\\s+1\\b' THEN 1 ELSE 0 END,
           c.page_number ASC,
           c.chunk_index ASC
         LIMIT 6`,
        [domain],
      );
      kelebihanRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.4 / (rrfK + idx + 1);
      });
    }

    if (asksPemindahbukuan && !asksKelebihan && !docPattern) {
      const pbkRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'pemindahbukuan'
         ORDER BY
           CASE WHEN d.title ~* 'Nomor 527 Tahun 2026' THEN 0 ELSE 1 END,
           c.page_number ASC,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      pbkRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksServiceSyarat) {
      const syaratRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'persyaratan administrasi pelayanan'
         ORDER BY c.page_number ASC, c.chunk_index ASC
         LIMIT 6`,
        [domain],
      );
      syaratRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.1 / (rrfK + idx + 1);
      });
    }

    if (asksExemption) {
      const currentExemptionRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'Nomor 339 Tahun 2026'
         ORDER BY
           CASE
             WHEN c.content ~* '(pembebasan pokok|2\\.000\\.000\\.000|650\\.000\\.000)' THEN 0
             WHEN c.content ~* '(pengurangan pokok|keringanan pokok)' THEN 1
             ELSE 2
           END,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      currentExemptionRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksTanahKosong) {
      const tanahKosongRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'persentase nilai jual objek pajak'
           AND COALESCE(c.legal_path, '') ~* '^pasal\\s+[23]\\b'
         ORDER BY
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 5`,
        [domain],
      );
      tanahKosongRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksJatuhTempo) {
      const jatuhTempoRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND (
             d.title ~* '(jatuh tempo|batas waktu pembayaran)'
             OR c.content ~* '(tanggal jatuh tempo pembayaran|paling lama 6 \\(enam\\) bulan|batas waktu pembayaran atau penyetoran)'
           )
         ORDER BY
           CASE WHEN d.title ~* '(jatuh tempo|batas waktu pembayaran)' THEN 0 ELSE 1 END,
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      jatuhTempoRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    const repealEvidenceIds = new Set<string>();
    if (asksRepealStatus) {
      const pair = extractNumberYearPair(query);
      if (pair) {
        const queryRank =
          /\b(?:uu|undang-?undang)\b/i.test(query)
            ? 5
            : /\b(?:pp|peraturan\s+pemerintah)\b/i.test(query)
              ? 4
              : /\b(?:perda|peraturan\s+daerah|pmk|peraturan\s+menteri)\b/i.test(query)
                ? 3
                : /\b(?:pergub|peraturan\s+gubernur)\b/i.test(query)
                  ? 2
                  : 1;
        const repealRes = await this.pool.query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active'
             AND d.theme_code = $1
             AND d.title !~* $2
             AND c.content ~* $2
             AND (
               CASE
                 WHEN d.title ~* '^(undang-?undang|uu\\b)' THEN 5
                 WHEN d.title ~* '^(peraturan\\s+pemerintah|pp\\b)' THEN 4
                 WHEN d.title ~* '^(peraturan\\s+daerah|perda\\b|peraturan\\s+menteri|pmk\\b)' THEN 3
                 WHEN d.title ~* '^(peraturan\\s+gubernur|pergub\\b)' THEN 2
                 ELSE 1
               END
             ) >= $3
           ORDER BY
             CASE WHEN c.content ~* '(dicabut|tidak berlaku)' THEN 0 ELSE 1 END,
             CASE WHEN COALESCE(c.legal_path, '') ~* 'pasal\\s+(?:1[0-2]\\d|penutup)' THEN 0 ELSE 1 END,
             COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
             c.chunk_index ASC
           LIMIT 3`,
          [domain, `Nomor\\s+${pair.num}\\s+Tahun\\s+${pair.year}`, queryRank],
        );
        repealRes.rows.forEach((r, idx) => {
          const h = upsert(r);
          repealEvidenceIds.add(h.chunk_id);
          h.scores.final += 1.5 / (rrfK + idx + 1);
        });
        // If any matched repeal article splits across adjacent chunks (e.g. list of revoked
        // regulations in chunk N and "dicabut dan dinyatakan tidak berlaku" in chunk N+1..N+2),
        // fetch the closing chunk so the LLM always sees both the regulation name and "dicabut".
        const splitRows = repealRes.rows.filter(
          (r) => !/(?:dicabut|tidak\s+berlaku)/i.test(r.content) && r.chunk_index !== undefined,
        );
        for (const splitTop of splitRows) {
          const contRes = await this.pool.query<RawRow>(
            `SELECT
              c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
              c.page_number, c.legal_path, c.content,
              d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
              1.0::float AS score
             FROM document_chunks c
             JOIN documents d ON d.id = c.document_id
             WHERE d.id = $1 AND c.chunk_index IN ($2, $3)
               AND c.content ~* '(dicabut|tidak berlaku)'
             ORDER BY c.chunk_index ASC
             LIMIT 1`,
            [splitTop.document_id, splitTop.chunk_index + 1, splitTop.chunk_index + 2],
          );
          contRes.rows.forEach((r) => {
            const parentHit = map.get(splitTop.chunk_id);
            const normLegalPath = (lp?: string | null) =>
              (lp || '').replace(/\s{2,}/g, ' ').trim().toLowerCase();
            if (parentHit && !parentHit.content.includes(r.content.slice(0, 40))) {
              parentHit.content = `${parentHit.content.trim()}\n${r.content.trim()}`;
              parentHit.scores.final += 0.5;
            }
            // Remove the stitched closing tail chunk itself so [2] never repeats the tail of [1].
            if (r.chunk_id !== splitTop.chunk_id) {
              map.delete(r.chunk_id);
            }
            // Remove only proven overlapping sibling slices of the exact same repeal article
            // (preserving unique items/clauses in other sections or non-overlapping chunks).
            const parentPath = normLegalPath(splitTop.legal_path);
            const tailPrefix = r.content.trim().slice(0, 60);
            for (const [cid, h] of map.entries()) {
              if (cid === splitTop.chunk_id || h.document_id !== splitTop.document_id) continue;
              const samePath = parentPath && normLegalPath(h.legal_path) === parentPath;
              const overlapsTail = tailPrefix.length >= 25 && h.content.includes(tailPrefix);
              if (samePath && overlapsTail) {
                map.delete(cid);
              }
            }
          });
        }
      }
    }

    // Targeted candidate pull for procedural objection filing deadline queries (ensures OCR-noisy
    // filing clauses like "3 (tiga) bulan ... dikirim/SPPI" enter the rerank pool before reranking).
    const asksObjectionFilingSql =
      !docPattern &&
      /\bkeberatan\b/i.test(query) &&
      /\b(?:mengajukan|pengajuan|diajukan|tenggat|batas\s+waktu|jangka\s+waktu|syarat|cara|keliru)\b/i.test(query) &&
      !/\b(?:pelunasan|melunasi|bayar\s+setelah\s+keputusan)\b/i.test(query);
    if (asksObjectionFilingSql) {
      const objRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND c.content ~* 'keberatan'
           AND c.content ~* '3\\s*\\(?tiga\\)?\\s*bulan'
         ORDER BY
           CASE WHEN c.content ~* '(dikirim|keadaan kahar|sppt|sppi|ketetapan)' THEN 0 ELSE 1 END,
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 6`,
        [domain],
      );
      objRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.4 / (rrfK + idx + 1);
      });
    }

    // Targeted candidate pull for data confidentiality / sharing prohibition queries so
    // statutory secrecy articles enter the rerank pool even when vector search is dominated
    // by thematic words like "peta digital" or "geospasial".
    const privacyEvidenceIds = new Set<string>();
    const asksPolarPrivacySql =
      !docPattern &&
      /\b(?:boleh(?:kah)?|apakah\s+.{0,40}boleh|bebas\s+dibagikan|dibagi[- ]?bagikan|dibagikan\s+bebas|diberikan\s+kepada\s+siapa\s+saja|disebarkan|kerahasiaan|rahasia)\b/i.test(
        query,
      ) &&
      /\b(?:data|informasi|peta|geospasial|rahasia|kerahasiaan)\b/i.test(query);
    if (asksPolarPrivacySql) {
      const privRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND c.content ~* '(wajib\\s+merahasiakan|dilarang\\s+memberikan|menjaga\\s+kerahasiaan|kerahasiaan\\s+data)'
         ORDER BY
           CASE WHEN c.content ~* '(wajib\\s+merahasiakan|dilarang\\s+memberikan)' THEN 0 ELSE 1 END,
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      privRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        privacyEvidenceIds.add(h.chunk_id);
        h.scores.final += 1.4 / (rrfK + idx + 1);
      });
    }

    const allCandidates = Array.from(map.values()).filter((h) =>
      repealEvidenceIds.has(h.chunk_id) || privacyEvidenceIds.has(h.chunk_id)
        ? true
        : fuzzyDocId
          ? h.document_id === fuzzyDocId
          : documentMatches(query, h.title),
    );
    const poolCandidates =
      allCandidates.length > 0 ? allCandidates : Array.from(map.values());

    const asksSummary =
      /\b(?:ringkas|rangkum|poin-poin|poin\s+utama|poin\s+inti|inti\s+dari|fungsi\s+utama|bandingkan|pokok\s+(?:aturan|ketentuan|pengaturan)|ketentuan\s+(?:pokok|utama)|aturan\s+(?:pokok|utama))\b/i.test(
        normQuery,
      );
    const asksDef =
      /\b(?:apa\s+itu|pengertian|definisi|yang\s+dimaksud|pasal\s+1\b)\b/i.test(
        normQuery,
      );

    for (const hit of poolCandidates) {
      hit.scores.pasal_boost = pasalMatchScore(hit.content, hit.legal_path, pasals);
      hit.scores.passage_boost = Math.max(0, passageScore(query, hit.content, hit.title));
      const titleLower = hit.title.toLowerCase();
      const isRepealedPerda16 =
        !docPattern &&
        /peraturan\s+daerah\s+nomor\s+16\s+tahun\s+2011/.test(titleLower);

      if (!docPattern) {
        // Gentle recency preference: current 2024-2026 regulations outrank older 2012-2022 stimulus/SEs
        // Skip recency penalty for active procedural/sanction regs (e.g. Pergub 115/2017 Keberatan, Pergub 86/2020 Kelebihan, PP 35/2023)
        if (/\b202[4-9]\b/.test(titleLower)) {
          if (!asksSanctionRate || /nomor\s+1\s+tahun\s+2024/.test(titleLower)) {
            hit.scores.passage_boost += 6;
          }
        } else if (/\b(?:201\d|202[0-2])\b/.test(titleLower)) {
          const isActiveKeberatanReg =
            asksKeberatan && /keberatan\s+pajak\s+daerah/.test(titleLower);
          const isActiveKelebihanReg =
            asksKelebihan && /kelebihan\s+pembayaran/.test(titleLower);
          if (!isActiveKeberatanReg && !isActiveKelebihanReg) {
            hit.scores.passage_boost = Math.max(0, hit.scores.passage_boost - 3);
            if (!asksDef && /^pasal\s+1\b/i.test((hit.legal_path || '').trim())) {
              hit.scores.passage_boost = Math.max(0, hit.scores.passage_boost - 6);
            }
          }
        }
        if (isRepealedPerda16) {
          hit.scores.passage_boost -= 12;
        }
      }
      if (
        asksSummary &&
        !asksDef &&
        /^pasal\s+1\b/i.test((hit.legal_path || '').trim())
      ) {
        hit.scores.passage_boost -= 6;
      }
      if (
        asksSummary &&
        !asksDef &&
        !docPattern &&
        !asksExemption &&
        /\b(?:pembebasan|keringanan|penghapusan\s+sanksi)\b/i.test(titleLower)
      ) {
        hit.scores.passage_boost -= 5;
      }
      if (privacyEvidenceIds.has(hit.chunk_id)) {
        hit.scores.passage_boost += 12;
      }
      const isPenalizedOldExemption =
        asksExemption &&
        (titleLower.includes('pembebasan') || titleLower.includes('keringanan')) &&
        /\b(?:201\d|202[0-3])\b/.test(titleLower);
      if (
        !docPattern &&
        !isRepealedPerda16 &&
        !isPenalizedOldExemption &&
        !/^pasal\s+1\b/i.test((hit.legal_path || '').trim())
      ) {
        const topicOverlap = computeTitleTopicOverlap(query, hit.title);
        if (topicOverlap > 0) {
          hit.scores.passage_boost += Math.min(12, topicOverlap * 6);
        }
      }
      if (asksKelebihan && /kelebihan\s+pembayaran/.test(titleLower)) {
        hit.scores.passage_boost += 12;
      }
      if (
        asksTanahKosong &&
        /persentase\s+nilai\s+jual\s+objek\s+pajak/.test(titleLower)
      ) {
        hit.scores.passage_boost += 14;
      }
      if (
        asksServiceSyarat &&
        /persyaratan\s+administrasi\s+pelayanan/.test(titleLower)
      ) {
        hit.scores.passage_boost += 12;
      }
      if (asksExemption) {
        const isCurrentKebijakanPbb =
          /kebijakan\s+pajak\s+bumi\s+dan\s+bangunan.*202[5-9]/.test(titleLower);
        if (
          isCurrentKebijakanPbb ||
          titleLower.includes('pembebasan') ||
          titleLower.includes('keringanan')
        ) {
          if (/\b202[5-9]\b/.test(titleLower)) {
            hit.scores.passage_boost += 18;
          } else if (/\b2024\b/.test(titleLower)) {
            hit.scores.passage_boost += 10;
          } else if (/\b(?:201\d|202[0-3])\b/.test(titleLower)) {
            hit.scores.passage_boost -= 8;
          }
        }
      }
      hit.scores.final +=
        hit.scores.pasal_boost * 0.04 + hit.scores.passage_boost * 0.015;
    }

    poolCandidates.sort((a, b) => b.scores.final - a.scores.final);
    const toRerank = poolCandidates.slice(0, 20);

    // 4. ONNX Reranker (profile-isolated weights via ProfileStrategy)
    const rw = getProfileStrategy(loadAppConfig().aiProfile).retrievalWeights;
    const tRerankStart = Date.now();
    const protectedChunkIds = new Set<string>();
    if (this.rerankerService.isReady() && toRerank.length > 0) {
      const rerankScores = await this.rerankerService.rerank(
        normQuery,
        toRerank.map((h) => ({
          id: h.chunk_id,
          text: `${h.title}${h.legal_path ? ` (${h.legal_path.replace(/\s{2,}/g, ' ')})` : ''}\n${normalizeOcrForDisplay(h.content)}`,
        })),
      );
      for (const hit of toRerank) {
        const logit = rerankScores.get(hit.chunk_id);
        if (logit !== undefined) {
          hit.scores.rerank_logit = Number(logit.toFixed(4));
          const repealedPenalty =
            !docPattern &&
            /peraturan\s+daerah\s+nomor\s+16\s+tahun\s+2011/i.test(hit.title)
              ? rw.repealedPenalty
              : 0;
          const legalPathTrim = (hit.legal_path || '').trim();
          const isPerda1CorePbb =
            /peraturan\s+daerah\s+nomor\s+1\s+tahun\s+2024/i.test(hit.title) &&
            /^pasal\s+(?:3[1-6])\b/i.test(legalPathTrim);
          const isUuHkpdCorePbb =
            /undang-?undang\s+nomor\s+1\s+tahun\s+2022/i.test(hit.title) &&
            /^pasal\s+(?:3[89]|4[0-3])\b/i.test(legalPathTrim);
          const summaryAdjust =
            asksSummary && !asksDef
              ? /^pasal\s+1\b/i.test(legalPathTrim)
                ? rw.summaryPasal1Penalty
                : !docPattern &&
                    !asksExemption &&
                    /\b(?:pembebasan|keringanan|penghapusan\s+sanksi)\b/i.test(hit.title)
                  ? -3.0
                  : isPerda1CorePbb || isUuHkpdCorePbb || /^pasal\s+[23]\b/i.test(legalPathTrim)
                    ? rw.summarySubstantiveBoost
                    : 0
              : 0;
          const kelebihanAdjust = asksKelebihan
            ? /kelebihan\s+pembayaran/i.test(hit.title) &&
              !/^pasal\s+1\b/i.test(legalPathTrim)
              ? rw.kelebihanBoost
              : !asksPemindahbukuan && /pemindahbukuan/i.test(hit.title)
                ? -2.0
                : 0
            : 0;
          const isSubstantive339 =
            /nomor\s+339\s+tahun\s+2026/i.test(hit.title) &&
            /(?:pembebasan\s+pokok|2\.000\.000\.000|650\.000\.000|pengurangan\s+pokok|keringanan\s+pokok)/i.test(
              hit.content,
            );
          const hasNewerExemption2026 =
            asksExemption &&
            !/\b20\d{2}\b/.test(query) &&
            toRerank.some((c) => /nomor\s+339\s+tahun\s+2026|tahun\s+2026/i.test(c.title));
          const exemptionRecencyAdjust = asksExemption
            ? isSubstantive339
              ? 4.5
              : /(?:pembebasan|keringanan|kebijakan\s+pajak\s+bumi)/i.test(hit.title) &&
                  (/\b(?:201\d|202[0-3])\b/.test(hit.title) ||
                    (hasNewerExemption2026 && /\b202[45]\b/.test(hit.title)))
                ? -3.8
                : 0
            : 0;
          const asksPolarPrivacy =
            /\b(?:boleh(?:kah)?|apakah\s+.{0,40}boleh|bebas\s+dibagikan|dibagi[- ]?bagikan|diberikan\s+kepada\s+siapa\s+saja|dibagikan\s+bebas|disebarkan|kerahasiaan|rahasia)\b/i.test(
              query,
            ) && /\b(?:data|informasi|peta|geospasial|rahasia|kerahasiaan)\b/i.test(query);
          const privacyProhibitionAdjust =
            asksPolarPrivacy &&
            /\b(?:wajib\s+merahasiakan|kerahasiaan|dilarang\s+memberikan|dirahasiakan)\b/i.test(
              hit.content,
            )
              ? 4.2
              : 0;
          const tanahKosongAdjust =
            asksTanahKosong &&
            /persentase\s+nilai\s+jual\s+objek\s+pajak/i.test(hit.title) &&
            /^pasal\s+[23]\b/i.test(legalPathTrim)
              ? 3.5
              : 0;
          const pbkAdjust =
            asksPemindahbukuan &&
            !asksKelebihan &&
            /pemindahbukuan/i.test(hit.title) &&
            !/^pasal\s+1\b/i.test(legalPathTrim)
              ? 2.8
              : 0;
          const sanctionAdjust =
            asksLatePenalty &&
            /(?:paling\s+lama\s+24|sanksi\s+administratif\s+berupa\s+bunga|bunga\s+sebesar)/i.test(
              hit.content,
            ) &&
            /\b202[3-9]\b/.test(hit.title)
              ? 3.0
              : 0;
          const jatuhTempoAdjust =
            asksJatuhTempo &&
            (/(?:jatuh\s+tempo|batas\s+waktu\s+pembayaran)/i.test(hit.title) ||
              /(?:tanggal\s+jatuh\s+tempo\s+pembayaran|paling\s+lama\s+6\s*\(enam\)\s+bulan|batas\s+waktu\s+pembayaran\s+atau\s+penyetoran)/i.test(
                hit.content,
              ))
              ? 3.0
              : 0;
          const repealStatusAdjust = repealEvidenceIds.has(hit.chunk_id) ? 3.5 : 0;
          const syaratAdjust =
            asksServiceSyarat &&
            /persyaratan\s+administrasi\s+pelayanan/i.test(hit.title)
              ? rw.syaratBoost
              : 0;
          const proceduralDeadlineAdjust = scoreProceduralDeadlineAlignment(
            query,
            hit.content,
            hit.title,
          );
          const titleTopicOverlap =
            !docPattern &&
            repealedPenalty >= 0 &&
            exemptionRecencyAdjust >= 0 &&
            kelebihanAdjust >= 0 &&
            proceduralDeadlineAdjust >= 0 &&
            !/^pasal\s+1\b/i.test(legalPathTrim)
              ? computeTitleTopicOverlap(query, hit.title)
              : 0;
          const titleTopicAdjust =
            titleTopicOverlap > 0 ? Math.min(2.6, titleTopicOverlap * 1.5) : 0;
          if (
            kelebihanAdjust > 0 ||
            pbkAdjust > 0 ||
            sanctionAdjust > 0 ||
            jatuhTempoAdjust > 0 ||
            repealStatusAdjust > 0 ||
            exemptionRecencyAdjust > 0 ||
            tanahKosongAdjust > 0 ||
            syaratAdjust > 0 ||
            proceduralDeadlineAdjust > 0 ||
            privacyProhibitionAdjust > 0 ||
            (titleTopicAdjust > 0 && logit >= rw.rerankMinLogit - 1.5)
          ) {
            protectedChunkIds.add(hit.chunk_id);
          }
          hit.scores.final =
            logit +
            hit.scores.pasal_boost * rw.pasalBoostWeight +
            hit.scores.passage_boost * rw.passageBoostWeight +
            repealedPenalty +
            summaryAdjust +
            kelebihanAdjust +
            pbkAdjust +
            sanctionAdjust +
            jatuhTempoAdjust +
            repealStatusAdjust +
            exemptionRecencyAdjust +
            tanahKosongAdjust +
            syaratAdjust +
            proceduralDeadlineAdjust +
            privacyProhibitionAdjust +
            titleTopicAdjust;
        }
      }
      toRerank.sort((a, b) => b.scores.final - a.scores.final);
    }
    const rerankMs = Date.now() - tRerankStart;

    // Filter out clearly irrelevant chunks (profile-isolated RERANK_MIN_LOGIT),
    // while preserving chunks that received a positive targeted domain adjustment.
    const filtered = toRerank.filter((h) => {
      if (h.scores.pasal_boost > 0 || protectedChunkIds.has(h.chunk_id)) return true;
      if (h.scores.rerank_logit !== null) {
        return h.scores.rerank_logit >= rw.rerankMinLogit;
      }
      return true;
    });

    // Whole-Document Section & Sibling-Collection Retrieval (runs BEFORE Overview Promotion):
    // When reranked content hits converge on 1 document and the query asks about a specific
    // sub-section (e.g. "jelasin modul smarthr") or a collection of sibling sub-sections
    // (e.g. "ada berapa modul...", "jelaskan ke-11 modul", "modul jst"), pull the full section
    // or all sibling sections proportionally instead of hijacking into a generic BAB I overview.
    if (
      !isSingleDocSummary &&
      !missingRequestedDoc &&
      pasals.size === 0 &&
      !isComparisonQuery &&
      filtered.length >= 1
    ) {
      const focusIntent = detectInDocumentFocusIntent(normQuery, filtered);
      if (focusIntent) {
        const tFocusSql = Date.now();
        const focusChunksRes = await this.pool.query<
          RawRow & { metadata_json?: Record<string, unknown> | null }
        >(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content, c.metadata_json,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.id = $1 AND d.status = 'active'
           ORDER BY c.chunk_index ASC`,
          [focusIntent.documentId],
        );
        if (focusChunksRes.rows.length > 0) {
          const allDocHits: SearchHit[] = focusChunksRes.rows.map((r) => ({
            chunk_id: r.chunk_id,
            document_id: r.document_id,
            chunk_index: r.chunk_index,
            title: r.title,
            theme_code: r.theme_code,
            page_number: r.page_number,
            legal_path: r.legal_path,
            chapter_label: extractChapterLabel(r.metadata_json?.km_legal_path, r.legal_path),
            content: r.content,
            source_url: r.source_url,
            pdf_url: r.pdf_url,
            portal_label: r.portal_label,
            pdf_mode: r.pdf_mode,
            legal_status: r.legal_status,
            context_role: 'primary',
            scores: {
              vector: 1,
              fts: 0,
              trgm: 0,
              pasal_boost: 0,
              passage_boost: 0,
              rerank_logit: null,
              final: 1,
            },
          }));
          const aiProfile = loadAppConfig().aiProfile;
          const expanded =
            focusIntent.mode === 'focused_section'
              ? selectFocusedSectionHits(allDocHits, focusIntent.anchorLegalPath, aiProfile)
              : selectSiblingCollectionHits(allDocHits, focusIntent, aiProfile);
          if (expanded.hits.length > 0) {
            return {
              hits: expanded.hits,
              missing_requested_doc: null,
              focused_document_meta: {
                mode: focusIntent.mode,
                document_id: focusIntent.documentId,
                document_title: focusIntent.title,
                focus_label: focusIntent.focusLabel,
                matched_section_count: expanded.matchedSectionTitles.length,
                matched_section_titles: expanded.matchedSectionTitles,
              },
              timings_ms: {
                embed: embedMs,
                sql: sqlMs + (Date.now() - tFocusSql),
                rerank: rerankMs,
                total: Date.now() - t0,
              },
              candidates_considered: poolCandidates.length,
            };
          }
        }
      }
    }

    // Iterasi 2: Generic Document-Dominant Overview Promotion.
    // When a broad topical/title query (not a narrow lookup, comparison, or Pasal query)
    // strongly converges on 1 multi-section document, promote to coverage-aware overview
    // while retaining top-2/3 reranker anchors inside the unified profile budget.
    if (
      !isSingleDocSummary &&
      !isDocRefOrConfirm &&
      !missingRequestedDoc &&
      pasals.size === 0 &&
      !isComparisonQuery &&
      !isNarrowLookupQuery(normQuery) &&
      filtered.length >= 2
    ) {
      const dominantDoc = detectDominantOverviewDocument(filtered, normQuery);
      if (dominantDoc) {
        const tPromoSql = Date.now();
        const docChunksRes = await this.pool.query<
          RawRow & { metadata_json?: Record<string, unknown> | null }
        >(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content, c.metadata_json,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.id = $1 AND d.status = 'active'
           ORDER BY c.chunk_index ASC`,
          [dominantDoc.documentId],
        );
        if (docChunksRes.rows.length >= 8) {
          const allDocTopicSet = new Set<string>();
          for (const r of docChunksRes.rows) {
            const tags = r.metadata_json?.topic_tags;
            if (Array.isArray(tags)) {
              for (const t of tags) {
                if (typeof t === 'string' && t) allDocTopicSet.add(t);
              }
            }
          }
          const otherTopics = formatOtherTopicLabels(allDocTopicSet, domain);
          const relevantRows = docChunksRes.rows.filter((r) =>
            isChunkRelevantToDomain(r.metadata_json?.topic_tags, domain),
          );
          const summarySourceRows =
            relevantRows.length > 0 ? relevantRows : docChunksRes.rows;

          const allDocHits: SearchHit[] = summarySourceRows.map((r) => ({
            chunk_id: r.chunk_id,
            document_id: r.document_id,
            chunk_index: r.chunk_index,
            title: r.title,
            theme_code: r.theme_code,
            page_number: r.page_number,
            legal_path: r.legal_path,
            chapter_label: extractChapterLabel(r.metadata_json?.km_legal_path, r.legal_path),
            content: r.content,
            source_url: r.source_url,
            pdf_url: r.pdf_url,
            portal_label: r.portal_label,
            pdf_mode: r.pdf_mode,
            legal_status: r.legal_status,
            context_role: 'primary',
            scores: {
              vector: 1,
              fts: 0,
              trgm: 0,
              pasal_boost: 0,
              passage_boost: 0,
              rerank_logit: null,
              final: 1,
            },
          }));
          const fullDocPartialExtract = detectPartialCorpusExtract(docChunksRes.rows);
          const aiProfile = loadAppConfig().aiProfile;
          const isOriginal = aiProfile === 'original';
          const summaryMaxHits = isOriginal ? 9 : 6;
          const maxTotalChars = isOriginal ? 11_500 : 5_800;
          const { hits: overviewHits, meta } = selectStratifiedSummaryHits(
            allDocHits,
            summaryMaxHits,
            isOriginal ? 1600 : 1100,
            fullDocPartialExtract,
            {
              semanticHierarchy: true,
              profile: aiProfile,
              queryText: normQuery,
              domain,
              maxTotalChars,
            },
          );
          const dominantAnchors = filtered.filter(
            (h) => h.document_id === dominantDoc.documentId,
          );
          const combinedHits = mergeRerankAnchorsWithOverview(dominantAnchors, overviewHits, {
            maxHits: summaryMaxHits,
            maxTotalChars,
            maxAnchorCount: isOriginal ? 3 : 2,
          });
          if (combinedHits.length > 0) {
            meta.selected_chunks = combinedHits.length;
            if (otherTopics.length > 0) {
              meta.other_document_topics = otherTopics;
            }
            return {
              hits: combinedHits,
              missing_requested_doc: null,
              document_summary_meta: meta,
              timings_ms: {
                embed: embedMs,
                sql: sqlMs + (Date.now() - tPromoSql),
                rerank: rerankMs,
                total: Date.now() - t0,
              },
              candidates_considered: poolCandidates.length,
            };
          }
        }
      }
    }

    const asksProceduralSyarat =
      /\b(?:syarat|persyaratan|lampiran|dokumen|berkas|tata\s+cara|prosedur)\b/i.test(normQuery);
    const neighborQuota = asksProceduralSyarat
      ? Math.min(4, Math.max(2, Math.floor(topK / 2)))
      : Math.max(0, topK - Math.max(1, topK - 2));
    const primaryTop = filtered.slice(0, Math.max(1, topK - neighborQuota));
    const expandedHits = await this.expandArticleNeighbors(
      primaryTop,
      Math.max(0, topK - primaryTop.length),
    );
    const seenIds = new Set(expandedHits.map((h) => h.chunk_id));
    const crossPageExtras = await this.expandSameDocumentTopicOccurrences(
      normQuery,
      primaryTop,
      seenIds,
      loadAppConfig().aiProfile === 'original' ? 2 : 1,
    );
    for (const extra of crossPageExtras) {
      seenIds.add(extra.chunk_id);
    }
    // Place cross-page same-document occurrences right after top primary hit so
    // conflicting tables/narratives (e.g. agenda table vs detailed section) are never truncated out.
    const mergedHits =
      crossPageExtras.length > 0 && expandedHits.length > 0
        ? [expandedHits[0], ...crossPageExtras, ...expandedHits.slice(1)]
        : [...expandedHits];
    for (const cand of filtered) {
      if (mergedHits.length >= topK) break;
      if (seenIds.has(cand.chunk_id)) continue;
      seenIds.add(cand.chunk_id);
      mergedHits.push(cand);
    }

    return {
      hits: mergedHits.slice(0, topK),
      missing_requested_doc: missingRequestedDoc,
      timings_ms: {
        embed: embedMs,
        sql: sqlMs,
        rerank: rerankMs,
        total: Date.now() - t0,
      },
      candidates_considered: poolCandidates.length,
    };
  }

  /**
   * Direct metadata catalog lookup for regulatory_discovery queries
   * (e.g. "regulasi PBB-P2 terbaru apa aja", "aturan tahun 2026 apa saja").
   * Sorts deterministically by regulation year DESC and legal hierarchy, enforcing LIMIT
   * before sending compact verified metadata to the LLM.
   */
  async getDocumentCatalog(
    domain = 'PBB-P2',
    options?: {
      yearFrom?: number | null;
      yearTo?: number | null;
      limit?: number;
      offset?: number;
      hierarchyRank?: number | null;
      hierarchyRanks?: number[] | null;
    },
  ): Promise<DocumentCatalogResponse> {
    const t0 = Date.now();
    const limit = Math.min(20, Math.max(1, options?.limit ?? 10));
    const safeOffset = Math.max(0, Math.floor(options?.offset ?? 0));
    const res = await this.pool.query<{
      id: string;
      title: string;
      legal_status: string | null;
      source_url: string | null;
      pdf_url: string | null;
      portal_label: string | null;
      pdf_mode: string | null;
    }>(
      `SELECT id, title, legal_status, source_url, pdf_url, portal_label, pdf_mode
       FROM documents
       WHERE status = 'active' AND theme_code = $1`,
      [domain],
    );

    const parseYear = (title: string): number | null => {
      const m = title.match(/\btahun\s+(19\d{2}|20\d{2})\b/i) || title.match(/\b(20\d{2}|19\d{2})\b/);
      return m ? Number(m[1]) : null;
    };

    const parseHierarchyRank = (title: string): number => {
      const t = title.toLowerCase();
      if (/^undang-?undang\b/.test(t)) return 1;
      if (/^peraturan\s+pemerintah\b/.test(t)) return 2;
      if (/^peraturan\s+daerah\b/.test(t)) return 3;
      if (/^peraturan\s+menteri\b/.test(t)) return 4;
      if (/^peraturan\s+gubernur\b/.test(t)) return 5;
      if (/^keputusan\s+gubernur\b/.test(t)) return 6;
      if (/^keputusan\s+kepala\s+badan\b/.test(t)) return 7;
      if (/^surat\s+edaran\b/.test(t)) return 8;
      if (/^instruksi\s+gubernur\b/.test(t)) return 9;
      return 10;
    };

    const allItems: CatalogDocumentItem[] = res.rows.map((r) => ({
      document_id: r.id,
      title: r.title,
      year: parseYear(r.title),
      hierarchy_rank: parseHierarchyRank(r.title),
      legal_status: r.legal_status,
      source_url: r.source_url,
      pdf_url: r.pdf_url,
      portal_label: r.portal_label,
      pdf_mode: r.pdf_mode,
    }));

    const years = allItems.map((x) => x.year).filter((y): y is number => y !== null);
    const yearMin = years.length > 0 ? Math.min(...years) : null;
    const yearMax = years.length > 0 ? Math.max(...years) : null;

    let filtered = allItems;
    if (options?.yearFrom) {
      filtered = filtered.filter((x) => x.year !== null && x.year >= options.yearFrom!);
    }
    if (options?.yearTo) {
      filtered = filtered.filter((x) => x.year !== null && x.year <= options.yearTo!);
    }
    if (options?.hierarchyRanks && options.hierarchyRanks.length > 0) {
      const rankSet = new Set(options.hierarchyRanks);
      filtered = filtered.filter((x) => rankSet.has(x.hierarchy_rank));
    } else if (options?.hierarchyRank) {
      filtered = filtered.filter((x) => x.hierarchy_rank === options.hierarchyRank);
    }

    const isDomainExplicitTitle = (title: string): boolean => {
      const normDom = (domain || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
      if (normDom === 'bphtb') return /\b(?:bphtb|bea\s+perolehan\s+hak)\b/i.test(title);
      if (normDom === 'reklame' || normDom === 'pajak-reklame') return /\breklame\b/i.test(title);
      if (normDom === 'pbjt') return /\b(?:pbjt|barang\s+dan\s+jasa\s+tertentu)\b/i.test(title);
      if (normDom === 'pat' || normDom === 'air-tanah') return /\b(?:air\s+tanah|\bpat\b)\b/i.test(title);
      return /\b(?:pajak\s+bumi\s+dan\s+bangunan|pbb\s*[-–]?\s*p2)\b/i.test(title);
    };
    const preferDomainRelevance =
      !options?.hierarchyRank && (!options?.hierarchyRanks || options.hierarchyRanks.length === 0);

    const isRepealedCatalogStatus = (status?: string | null): boolean =>
      /\b(?:dicabut|tidak\s+berlaku)\b/i.test(status || '');
    const deprioritizeRepealed = !options?.yearFrom && !options?.yearTo;

    filtered.sort((a, b) => {
      if (deprioritizeRepealed) {
        const ra = isRepealedCatalogStatus(a.legal_status) ? 1 : 0;
        const rb = isRepealedCatalogStatus(b.legal_status) ? 1 : 0;
        if (ra !== rb) return ra - rb;
      }
      const ya = a.year ?? 0;
      const yb = b.year ?? 0;
      if (yb !== ya) return yb - ya;
      if (preferDomainRelevance) {
        const da = isDomainExplicitTitle(a.title) ? 0 : 1;
        const db = isDomainExplicitTitle(b.title) ? 0 : 1;
        if (da !== db) return da - db;
      }
      if (a.hierarchy_rank !== b.hierarchy_rank) return a.hierarchy_rank - b.hierarchy_rank;
      return a.title.localeCompare(b.title, 'id');
    });

    const hierarchyLabels: Record<number, string> = {
      1: 'Undang-Undang (UU)',
      2: 'Peraturan Pemerintah (PP)',
      3: 'Peraturan Daerah (Perda)',
      4: 'Peraturan Menteri Keuangan (PMK)',
      5: 'Peraturan Gubernur (Pergub)',
      6: 'Keputusan Gubernur (Kepgub)',
      7: 'Keputusan Kepala Badan (Kepbapenda)',
      8: 'Surat Edaran (SE)',
      9: 'Instruksi Gubernur (Ingub)',
      10: 'Regulasi Lainnya',
    };
    const countByRank = new Map<number, number>();
    for (const item of allItems) {
      countByRank.set(item.hierarchy_rank, (countByRank.get(item.hierarchy_rank) ?? 0) + 1);
    }
    const typeCounts = Array.from(countByRank.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rank, count]) => ({
        label: hierarchyLabels[rank] || 'Regulasi Lainnya',
        count,
      }));

    let selectedItems: CatalogDocumentItem[];
    if (safeOffset === 0 && options?.hierarchyRanks && options.hierarchyRanks.length > 1) {
      // Round-robin balanced sampling across requested regulation types so no requested type is starved
      const perRank = Math.max(1, Math.ceil(limit / options.hierarchyRanks.length));
      const picked: CatalogDocumentItem[] = [];
      for (const rank of options.hierarchyRanks) {
        const group = filtered.filter((x) => x.hierarchy_rank === rank).slice(0, perRank);
        picked.push(...group);
      }
      selectedItems = picked.slice(0, Math.max(limit, options.hierarchyRanks.length * 2));
    } else {
      selectedItems = filtered.slice(safeOffset, safeOffset + limit);
    }

    return {
      total_active: allItems.length,
      filtered_count: filtered.length,
      year_min: yearMin,
      year_max: yearMax,
      type_counts: typeCounts,
      items: selectedItems,
      sql_ms: Date.now() - t0,
    };
  }

  /**
   * Dynamically retrieves the latest active residential exemption policy chunk from PostgreSQL
   * (without hardcoding regulation numbers, policy years, or thresholds) so calculator simulations
   * can attach a grounded conditional exemption note when applicable.
   */
  async findActiveResidentialExemptionPolicy(domain = 'PBB-P2'): Promise<SearchHit | null> {
    try {
      const res = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND COALESCE(d.legal_status, '') !~* '(dicabut|tidak\\s+berlaku)'
           AND d.theme_code = $1
           AND c.content ~* 'pembebasan\\s+pokok'
           AND c.content ~* '(rumah\\s+tapak|hunian|njop)'
         ORDER BY
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 1`,
        [domain],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        chunk_id: row.chunk_id,
        document_id: row.document_id,
        chunk_index: row.chunk_index,
        title: row.title,
        theme_code: row.theme_code,
        page_number: row.page_number,
        legal_path: row.legal_path,
        content: row.content,
        source_url: row.source_url,
        pdf_url: row.pdf_url,
        portal_label: row.portal_label,
        pdf_mode: row.pdf_mode,
        legal_status: row.legal_status,
        context_role: 'primary',
        scores: {
          vector: 1,
          fts: 0,
          trgm: 0,
          pasal_boost: 0,
          passage_boost: 0,
          rerank_logit: null,
          final: 1,
        },
      };
    } catch (err) {
      this.logger.warn(`Active residential exemption lookup skipped: ${String(err)}`);
      return null;
    }
  }

  async expandDocumentDeepening(params: {
    priorHits: SearchHit[];
    query: string;
    domain: string;
    profile: 'original' | 'lite';
  }): Promise<{
    hits: SearchHit[];
    document_title: string;
    preserved_prior_count: number;
    added_new_count: number;
    chapter_outline: string[];
    other_document_topics: string[];
    sql_ms: number;
  } | null> {
    const t0 = Date.now();
    if (!params.priorHits || params.priorHits.length === 0) return null;

    // Identify dominant prior document (only use single-doc expansion when prior hits anchor to 1 doc)
    const docCounts = new Map<string, { id: string; title: string; count: number }>();
    for (const h of params.priorHits) {
      const key = (h.document_id || h.title || '').trim().toLowerCase();
      if (!key) continue;
      const cur = docCounts.get(key) || { id: h.document_id || '', title: h.title || '', count: 0 };
      cur.count += 1;
      docCounts.set(key, cur);
    }
    if (docCounts.size !== 1) return null;
    const anchor = Array.from(docCounts.values())[0];

    let targetDocId = anchor.id;
    if (!targetDocId && anchor.title) {
      const found = await this.pool.query<{ id: string }>(
        `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND LOWER(title) = LOWER($2) LIMIT 1`,
        [params.domain, anchor.title],
      );
      targetDocId = found.rows[0]?.id || '';
    }
    if (!targetDocId) return null;

    const docChunksRes = await this.pool.query<
      RawRow & { metadata_json?: Record<string, unknown> | null }
    >(
      `SELECT
        c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
        c.page_number, c.legal_path, c.content, c.metadata_json,
        d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
        1.0::float AS score
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE d.id = $1 AND d.status = 'active'
       ORDER BY c.chunk_index ASC`,
      [targetDocId],
    );
    if (docChunksRes.rows.length === 0) return null;

    const allDocTopicSet = new Set<string>();
    for (const r of docChunksRes.rows) {
      const tags = r.metadata_json?.topic_tags;
      if (Array.isArray(tags)) {
        for (const t of tags) {
          if (typeof t === 'string' && t) allDocTopicSet.add(t);
        }
      }
    }
    const otherTopics = formatOtherTopicLabels(allDocTopicSet, params.domain);
    const relevantRows = docChunksRes.rows.filter((r) =>
      isChunkRelevantToDomain(r.metadata_json?.topic_tags, params.domain),
    );
    const sourceRows = relevantRows.length > 0 ? relevantRows : docChunksRes.rows;

    const allDocHits: SearchHit[] = sourceRows.map((r) => ({
      chunk_id: r.chunk_id,
      document_id: r.document_id,
      chunk_index: r.chunk_index,
      title: r.title,
      theme_code: r.theme_code,
      page_number: r.page_number,
      legal_path: r.legal_path,
      chapter_label: extractChapterLabel(r.metadata_json?.km_legal_path, r.legal_path),
      content: r.content,
      source_url: r.source_url,
      pdf_url: r.pdf_url,
      portal_label: r.portal_label,
      pdf_mode: r.pdf_mode,
      legal_status: r.legal_status,
      context_role: 'primary',
      scores: {
        vector: 1,
        fts: 0,
        trgm: 0,
        pasal_boost: 0,
        passage_boost: 0,
        rerank_logit: null,
        final: 1,
      },
    }));

    const priorKeys = new Set<string>();
    for (let i = 0; i < params.priorHits.length; i += 1) {
      const k = extractTopSectionKey(params.priorHits[i].legal_path, i).toLowerCase();
      priorKeys.add(k);
    }

    const expanded = selectProgressiveDeepeningHits(allDocHits, priorKeys, {
      profile: params.profile,
      queryText: params.query,
      domain: params.domain,
    });
    if (expanded.hits.length === 0) return null;

    return {
      hits: expanded.hits,
      document_title: docChunksRes.rows[0].title,
      preserved_prior_count: expanded.preservedPriorCount,
      added_new_count: expanded.addedNewCount,
      chapter_outline: expanded.chapterOutline,
      other_document_topics: otherTopics,
      sql_ms: Date.now() - t0,
    };
  }
}
