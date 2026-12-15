import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';
import { OnnxEmbeddingService } from './onnx-embedding.service';
import { OnnxRerankerService } from './onnx-reranker.service';
import { normalizeOcrForDisplay } from './ocr-normalize.util';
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
  selected_chunks: number;
  page_min: number | null;
  page_max: number | null;
  indexed_sections: string[];
  selected_sections: string[];
  is_partial_corpus_extract: boolean;
  is_stratified_subset: boolean;
  other_document_topics?: string[];
  chapter_outline?: string[];
}

const TOPIC_TAG_LABELS: Record<string, string> = {
  pbb_p2: 'PBB-P2',
  bphtb: 'BPHTB',
  pbjt: 'PBJT (Makanan/Minuman, Hotel, Hiburan, Parkir, Listrik)',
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
  timings_ms: { embed: number; sql: number; rerank: number; total: number };
  candidates_considered: number;
}

const SINGLE_DOC_SUMMARY_RE =
  /\b(?:ringkas(?:in|an|kan)?|rangkum(?:an|kan)?|ikhtisar|poin[- ]poin|poin\s+(?:utama|inti)|inti\s+(?:dari|isi)|gambaran\s+umum|secara\s+(?:keseluruhan|menyeluruh|rinci|lengkap)|keseluruhan\s+dokumen|seluruh\s+(?:isi|dokumen|aturan|keputusan)|garis\s+besar|isi\s+(?:pokok|utama))\b/i;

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
  const diktumMatch = raw.match(/\b(Diktum\s+[A-Z]+)\b/i);
  if (diktumMatch) return diktumMatch[1];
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
    // Preserve closing operative predicate (e.g. "dicabut dan dinyatakan tidak berlaku")
    // whenever a long multi-chunk article is capped before its final chunk.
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
    return {
      key,
      chapter,
      orderIdx,
      hit: {
        ...base,
        legal_path: displayPath,
        content: parts.join('\n'),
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
    const maxTotalChars = options.maxTotalChars ?? 11_500;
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

    // Adaptive cap based on distinct substantive chapters (for Original GPU)
    const chapterGroups = new Map<string, typeof scored>();
    for (const s of scored) {
      if (!s.chapter) continue;
      if (!chapterGroups.has(s.chapter)) chapterGroups.set(s.chapter, []);
      chapterGroups.get(s.chapter)!.push(s);
    }
    const substantiveChapters = Array.from(chapterGroups.entries()).filter(
      ([, items]) => asksClosingOrRepeal || Math.max(...items.map((x) => x.importance)) > -2.0,
    );
    const maxCapLimit = asksClosingOrRepeal
      ? Math.min(14, Math.max(12, substantiveChapters.length + 2))
      : 11;
    const effectiveMaxTotalChars = asksClosingOrRepeal
      ? Math.max(maxTotalChars, 13_500)
      : maxTotalChars;
    const adaptiveCap =
      substantiveChapters.length > 0
        ? Math.min(Math.max(cap, substantiveChapters.length + 2), maxCapLimit)
        : Math.min(Math.max(cap, 8), 10);

    const picked = new Map<number, (typeof scored)[number]>();
    let totalChars = 0;
    const tryPick = (item: (typeof scored)[number]): boolean => {
      if (picked.has(item.orderIdx)) return false;
      const itemLen = item.hit.content.length;
      if (picked.size >= 4 && totalChars + itemLen > effectiveMaxTotalChars) return false;
      picked.set(item.orderIdx, item);
      totalChars += itemLen;
      return true;
    };

    if (substantiveChapters.length >= 2) {
      // Stage A: Guarantee the highest-importance section from EVERY substantive chapter (BAB) FIRST
      for (const [, items] of substantiveChapters) {
        const best = [...items].sort((a, b) => b.importance - a.importance)[0];
        if (best && picked.size < adaptiveCap) {
          tryPick(best);
        }
      }
      // Stage A2: When user explicitly asks for repeal/closing/full-doc overview, ensure:
      // - Diktum (operative decree clauses) if present
      // - Quantitative/agenda table section (e.g. target tahunan + penanggung jawab) if present
      // - Direct-repeal and transitional closing articles (e.g. Pasal 116 + Pasal 117) if present
      if (asksClosingOrRepeal) {
        const diktumItem = [...scored]
          .filter((s) => !picked.has(s.orderIdx) && /^Diktum\b/i.test(s.key))
          .sort((a, b) => a.orderIdx - b.orderIdx)[0];
        if (diktumItem && picked.size < adaptiveCap) tryPick(diktumItem);

        const tableAgendaItem = [...scored]
          .filter(
            (s) =>
              !picked.has(s.orderIdx) &&
              /\b(?:indikator\s+kinerja|penanggung\s+jawab|2025\s+2026\s+2027|target\s+20\d{2})\b/i.test(
                s.hit.content,
              ),
          )
          .sort((a, b) => b.importance - a.importance)[0];
        if (tableAgendaItem && picked.size < adaptiveCap) tryPick(tableAgendaItem);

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

  return {
    hits: chosen.map((c) => c.hit),
    meta: {
      document_id: first?.document_id ?? '',
      document_title: first?.title ?? '',
      total_indexed_chunks: sorted.length,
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
        legal_path: displayPath,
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
      const perBranchK = Math.max(2, Math.ceil(topK / splitQueries.length) + 1);
      const branchResults = await Promise.all(
        splitQueries.map((subQ) => this.searchSingle(subQ, domain, perBranchK)),
      );
      const merged: SearchHit[] = [];
      const seen = new Set<string>();
      const maxLen = Math.max(...branchResults.map((b) => b.hits.length));
      for (let idx = 0; idx < maxLen; idx++) {
        for (const br of branchResults) {
          const hit = br.hits[idx];
          if (hit && !seen.has(hit.chunk_id)) {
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
    const isSingleDocSummary =
      !missingRequestedDoc &&
      hasExplicitDoc &&
      pasals.size === 0 &&
      !isComparisonQuery &&
      SINGLE_DOC_SUMMARY_RE.test(normQuery) &&
      !/\b(?:definisi|pengertian|arti\s+dari|apa\s+itu|apa\s+yang\s+dimaksud)\b/i.test(normQuery);

    if (isSingleDocSummary) {
      const tSummarySql = Date.now();
      const targetDocRes = await this.pool.query<{ id: string }>(
        fuzzyDocId
          ? `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND id = $2 LIMIT 1`
          : `SELECT id FROM documents WHERE status = 'active' AND theme_code = $1 AND title ~* $2
             ORDER BY COALESCE((regexp_match(title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC
             LIMIT 1`,
        [domain, fuzzyDocId ?? docPattern],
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
          const summaryMaxHits = aiProfile === 'original' ? 9 : 5;
          const { hits: summaryHits, meta } = selectStratifiedSummaryHits(
            allDocHits,
            summaryMaxHits,
            aiProfile === 'original' ? 1600 : 1400,
            fullDocPartialExtract,
            aiProfile === 'original'
              ? {
                  semanticHierarchy: true,
                  queryText: normQuery,
                  domain,
                  maxTotalChars: 11_500,
                }
              : undefined,
          );
          if (otherTopics.length > 0) {
            meta.other_document_topics = otherTopics;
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
      /\b(?:masih\s+berlaku|sudah\s+dicabut|dicabut|berlaku\s+sekarang|pengganti(?:nya)?)\b/i.test(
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

    const allCandidates = Array.from(map.values()).filter((h) =>
      repealEvidenceIds.has(h.chunk_id)
        ? true
        : fuzzyDocId
          ? h.document_id === fuzzyDocId
          : documentMatches(query, h.title),
    );
    const poolCandidates =
      allCandidates.length > 0 ? allCandidates : Array.from(map.values());

    const asksSummary =
      /\b(?:ringkas|rangkum|poin-poin|poin\s+utama|poin\s+inti|inti\s+dari|fungsi\s+utama|bandingkan)\b/i.test(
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
        query,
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
            /\b(?:bolehkah|apakah\s+.{0,40}boleh|bebas\s+dibagikan|diberikan\s+kepada\s+siapa\s+saja|dibagikan\s+bebas|disebarkan)\b/i.test(
              query,
            ) && /\b(?:data|informasi|rahasia|kerahasiaan)\b/i.test(query);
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

    const primaryTop = filtered.slice(0, Math.max(1, topK - 2));
    const expandedHits = await this.expandArticleNeighbors(
      primaryTop,
      Math.max(0, topK - primaryTop.length),
    );
    // Backfill any unused slots from remaining filtered candidates (deduplicated)
    // when expandArticleNeighbors finds fewer neighbors than topK - primaryTop.length.
    const seenIds = new Set(expandedHits.map((h) => h.chunk_id));
    const mergedHits = [...expandedHits];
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

    filtered.sort((a, b) => {
      const ya = a.year ?? 0;
      const yb = b.year ?? 0;
      if (yb !== ya) return yb - ya;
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
