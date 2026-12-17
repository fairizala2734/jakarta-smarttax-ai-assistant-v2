import type { AiProfile } from '../config/env';

export interface SectionChunkLike {
  chunk_id: string;
  document_id: string;
  chunk_index?: number;
  title: string;
  page_number: number | null;
  legal_path: string | null;
  chapter_label?: string | null;
  content: string;
}

export interface FocusedSectionIntent {
  mode: 'focused_section';
  documentId: string;
  title: string;
  anchorLegalPath: string;
  focusLabel: string;
  focusTerms: string[];
}

export interface SiblingCollectionIntent {
  mode: 'sibling_collection';
  documentId: string;
  title: string;
  focusLabel: string;
  collectionTerms: string[];
  anchorChapter: string | null;
  anchorNumberPrefix: string | null;
}

export type InDocumentFocusIntent =
  | FocusedSectionIntent
  | SiblingCollectionIntent;

export interface FocusedDocumentMeta {
  mode: 'focused_section' | 'sibling_collection';
  document_id: string;
  document_title: string;
  focus_label: string;
  matched_section_count: number;
  matched_section_titles: string[];
}

const TOC_PATH_RE = /^\s*Daftar\s+(?:Isi|Tabel|Gambar|Lampiran)\b/i;

const FOCUS_STOPWORDS = new Set([
  'apa', 'saja', 'aja', 'yang', 'di', 'dan', 'atau', 'untuk', 'dari', 'dalam', 'pada',
  'ada', 'berapa', 'banyak', 'sebutkan', 'sebutin', 'jelaskan', 'jelasin', 'tolong',
  'coba', 'kasih', 'tau', 'tahu', 'aku', 'saya', 'dulu', 'tentang', 'mengenai',
  'membahas', 'bahas', 'tersebut', 'itu', 'ini', 'nya', 'secara', 'lengkap', 'rinci',
  'rincikan', 'perinci', 'rincian', 'rinciannya', 'detail', 'detailnya', 'detailkan',
  'panjang', 'semua', 'seluruh', 'keseluruhan', 'tiap', 'tiap-tiap', 'setiap', 'per',
  'dokumen', 'peraturan', 'regulasi', 'aturan', 'keputusan', 'roadmap', 'road', 'map',
  'ringkas', 'rangkum', 'isi', 'bagian', 'nomor', 'tahun', 'gimana', 'bagaimana',
  'dong', 'ya', 'sih', 'nih', 'deh', 'ke', 'bab', 'pasal', 'ayat', 'diktum', 'huruf',
  'angka', 'subbab', 'sub-bab', 'lampiran', 'penutup', 'pendahuluan', 'peralihan',
  'tinjauan', 'agenda', 'ketentuan', 'pembahasan', 'pembahasannya', 'penjelasan',
  'menjadi', 'lebih', 'lagi', 'harus', 'maksud', 'kamu', 'pengembangan', 'pemeliharaan',
  'pembentukan', 'peningkatan', 'pengelolaan', 'penyediaan', 'pelaksanaan', 'submodul',
  'bukan', 'saja',
]);

/**
 * Queries explicitly asking for a multi-chapter or whole-document breakdown
 * MUST go to Whole-Document Stratified Overview (BAB I..V), never 1-chunk focused_section.
 */
export const WHOLE_DOC_MULTI_BAB_RE =
  /\b(?:per\s+bab|tiap[- ]?tiap\s+bab|setiap\s+bab|semua\s+bab|seluruh\s+bab|keseluruhan\s+dokumen|seluruh\s+(?:isi\s+)?dokumen)\b/i;

/**
 * Collection/structural nouns that commonly group multiple sibling sub-sections
 * inside technical/policy documents (generalizable across all documents).
 */
const COLLECTION_NOUN_RE =
  /\b(?:modul|fitur|platform|aplikasi|komponen|pilar|area\s+fokus|tahap(?:an)?|kegiatan|layanan|menu|subsistem)\b/i;

const PLURAL_COLLECTION_SIGNAL_RE =
  /\b(?:ada\s+berapa|berapa\s+(?:banyak|jumlah)?|apa\s+(?:saja|aja)|sebut(?:kan|in)|daft?ar|ke-\d{1,2}|semua(?:nya)?|seluruh(?:nya)?|masing[- ]masing)\b/i;

/**
 * Standard legal clause / tax calculation queries must stay on standard precision RAG,
 * never hijacked into structural section/collection expansion.
 */
const STANDARD_TAX_CLAUSE_RE =
  /\b(?:tarif|denda|sanksi|njop|njoptkp|njkp|sppt|keberatan|pembebasan|pengurangan|keringanan|jatuh\s+tempo|pelunasan|restitusi|kelebihan\s+bayar|pemindahbukuan|tanah\s+kosong|pasal\s+\d+|ayat\s*\(\d+\)|dicabut|masih\s+berlaku)\b/i;

function extractSignificantFocusTerms(query: string, docTitle = ''): string[] {
  const expanded = (query || '').replace(/\bjst\b/gi, 'jakarta smarttax');
  const titleWords = new Set(
    (docTitle || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4),
  );
  const rawTokens = expanded
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !FOCUS_STOPWORDS.has(w));

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const t of rawTokens) {
    if (seen.has(t)) continue;
    // Keep collection nouns & distinctive terms even if they appear in docTitle,
    // but skip generic title filler words like "pembentukan", "pemeliharaan", "daerah"
    if (
      titleWords.has(t) &&
      !COLLECTION_NOUN_RE.test(t) &&
      !/^(?:jakarta|smarttax|geospasial|geoportal|security|integrasi|analitik)$/.test(t)
    ) {
      continue;
    }
    seen.add(t);
    unique.push(t);
  }
  return unique;
}

function extractNumericSectionPrefix(legalPath: string | null | undefined): string | null {
  const lp = (legalPath || '').trim();
  if (!lp) return null;
  const m = lp.match(/\b(\d{1,2})\.(\d{1,2})\b/);
  return m ? `${m[1]}.` : null;
}

function extractChapterPrefix(
  chapterLabel: string | null | undefined,
  legalPath: string | null | undefined,
): string | null {
  const src = `${chapterLabel || ''} ${legalPath || ''}`;
  const m = src.match(/\bBAB\s+[IVXLC]+\b/i);
  return m ? m[0].toUpperCase() : null;
}

/**
 * Returns true when the user is ONLY asking to identify or confirm/verify which
 * document is being referenced (e.g. "dokumen referensi modul jst",
 * "berarti referensi dokumennya kepkaban no 234 tahun 2026 ya?") rather than asking
 * for a full document summary or an 18-section breakdown.
 */
export function isDocumentReferenceOrConfirmationQuery(query: string): boolean {
  const q = (query || '').trim();
  if (!q) return false;
  // Never treat explicit summary/elaboration requests as pure confirmation
  if (
    /\b(?:jelas(?:in|kan)|rinci(?:kan)?|urai(?:kan|in)?|ringkas(?:in|kan)?|rangkum|sebut(?:in|kan)\s+(?:semua|ke-\d+|daftar|modul|poin)|apa\s+saja\s+(?:isi|modul|poin))\b/i.test(
      q,
    )
  ) {
    return false;
  }
  const asksDocIdentity =
    /\b(?:dokumen\s+(?:referensi|sumber)(?:nya)?|(?:referensi|sumber)\s+dokumen(?:nya)?|dari\s+dokumen\s+mana|merujuk\s+(?:ke|pada)\s+dokumen\s+mana|membahas\s+(?:tentang\s+)?dokumen\s+apa|nama\s+(?:dokumen|peraturan|regulasi)(?:nya)?)\b/i.test(
      q,
    );
  const asksConfirmation =
    /^(?:berarti|jadi|artinya|bener|benar|betul|maksudnya|oh\s+(?:berarti|jadi))\b/i.test(q) &&
    /\b(?:dokumen|referensi|regulasi|peraturan|perda|pergub|kepgub|kepbapenda|kepkaban|pmk|pp|uu|roadmap|road\s+map)\b/i.test(
      q,
    );
  const trailingYaConfirmation =
    /\b(?:ya|kan|bukan|betul|benar)\s*\??$/i.test(q) &&
    /\b(?:referensi\s+dokumen|dokumen(?:nya)?|kepkaban|kepbapenda|pergub|perda|kepgub|pmk|roadmap)\b/i.test(
      q,
    ) &&
    q.length <= 140;

  return asksDocIdentity || asksConfirmation || trailingYaConfirmation;
}

/**
 * Classifies whether a query on a dominant document (detected purely from reranked
 * content hits, NOT requiring explicit regulation title/number) is:
 * - `focused_section`: asking about 1 specific sub-section/entity (e.g. "jelasin modul smarthr")
 * - `sibling_collection`: asking about a group/list of sub-sections (e.g. "ada berapa modul...",
 *   "jelaskan ke-11 modul tersebut", "modul jst", "membahas tentang platform jakarta smarttax")
 * - `null`: broad whole-document overview or standard Q&A (let existing pipeline handle it).
 */
export function detectInDocumentFocusIntent(
  query: string,
  filteredHits: SectionChunkLike[],
): InDocumentFocusIntent | null {
  const q = (query || '').trim();
  if (!q || !Array.isArray(filteredHits) || filteredHits.length === 0) return null;
  if (STANDARD_TAX_CLAUSE_RE.test(q)) return null;
  if (isDocumentReferenceOrConfirmationQuery(q)) return null;
  if (WHOLE_DOC_MULTI_BAB_RE.test(q)) return null;

  const topSlice = filteredHits.slice(0, 6);
  const docCounts = new Map<string, { id: string; title: string; count: number }>();
  for (const h of topSlice) {
    if (!h.document_id) continue;
    const cur = docCounts.get(h.document_id) || { id: h.document_id, title: h.title, count: 0 };
    cur.count += 1;
    docCounts.set(h.document_id, cur);
  }
  if (docCounts.size === 0) return null;

  const best = Array.from(docCounts.values()).sort((a, b) => b.count - a.count)[0];
  const isDominant =
    best.count >= 2 || (topSlice.length === 1 && best.count === 1);
  if (!isDominant) return null;

  const focusTerms = extractSignificantFocusTerms(q, best.title);
  if (focusTerms.length === 0) {
    // Pure whole-document overview ("jelaskan isi dokumen roadmap") -> return null
    return null;
  }

  const domHits = topSlice.filter((h) => h.document_id === best.id);
  const hasPluralCollectionSignal = PLURAL_COLLECTION_SIGNAL_RE.test(q);
  const hasCollectionNoun = COLLECTION_NOUN_RE.test(q);

  // Check if a distinctive non-collection entity term (>= 4 chars) directly matches the
  // sub-section title (AFTER ">", never matching the generic "BAB IV" chapter prefix!)
  const distinctiveTerms = focusTerms.filter(
    (t) =>
      t.length >= 4 &&
      !COLLECTION_NOUN_RE.test(t) &&
      !/^(?:jakarta|smarttax|pajak|data|sistem|geospasial|daerah|provinsi)$/.test(t),
  );
  if (!hasPluralCollectionSignal && distinctiveTerms.length > 0) {
    const topMatch = domHits.slice(0, 4).find((h) => {
      const lp = (h.legal_path || '').toLowerCase();
      if (!lp || TOC_PATH_RE.test(lp)) return false;
      const subTitle = lp.includes('>') ? lp.slice(lp.indexOf('>') + 1).trim() : lp;
      if (!subTitle || /^(?:penutup|pendahuluan|monitoring\s+dan\s+evaluasi)$/.test(subTitle)) {
        return false;
      }
      return distinctiveTerms.some((t) => subTitle.includes(t));
    });
    if (topMatch && topMatch.legal_path) {
      return {
        mode: 'focused_section',
        documentId: best.id,
        title: best.title,
        anchorLegalPath: topMatch.legal_path,
        focusLabel: topMatch.legal_path,
        focusTerms,
      };
    }
  }

  // Collection / multi-section topic query (e.g. "ada berapa modul...", "jelaskan ke-11 modul",
  // "modul jst", "membahas tentang platform jakarta smarttax")
  const hasSmartTaxPlatformSignal = /\b(?:jst|jakarta\s+smarttax|smarttax)\b/i.test(q);
  if (hasCollectionNoun || hasPluralCollectionSignal || hasSmartTaxPlatformSignal) {
    const anchorHit =
      domHits.find((h) => {
        const lp = (h.legal_path || '').toLowerCase();
        return lp && !TOC_PATH_RE.test(lp) && focusTerms.some((t) => lp.includes(t));
      }) || domHits[0];

    const collectionTerms = Array.from(
      new Set([
        ...focusTerms,
        ...(hasSmartTaxPlatformSignal ? ['modul', 'platform', 'jakarta', 'smarttax'] : []),
      ]),
    );
    const focusLabel =
      focusTerms.slice(0, 3).join(' ') || 'bagian terkait';

    return {
      mode: 'sibling_collection',
      documentId: best.id,
      title: best.title,
      focusLabel,
      collectionTerms,
      anchorChapter: extractChapterPrefix(anchorHit?.chapter_label, anchorHit?.legal_path),
      anchorNumberPrefix: extractNumericSectionPrefix(anchorHit?.legal_path),
    };
  }

  return null;
}

function formatPageRangeSuffix(hits: SectionChunkLike[]): string {
  const pages = hits
    .map((h) => h.page_number)
    .filter((p): p is number => typeof p === 'number' && p > 0);
  if (pages.length === 0) return '';
  const min = Math.min(...pages);
  const max = Math.max(...pages);
  return min === max ? ` (hlm. ${min})` : ` (hlm. ${min}–${max})`;
}

function isTableLikeSummaryChunk(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return true;
  const pipeCount = (t.match(/\|/g) || []).length;
  if (pipeCount >= 4) return true;
  // Terse agenda table rows often have many 4-digit years / numbers and very few prose sentences
  const sentenceEnds = (t.match(/[.!?](?:\s|$)/g) || []).length;
  const yearHits = (t.match(/\b20\d{2}\b/g) || []).length;
  return yearHits >= 3 && sentenceEnds <= 1 && t.length < 550;
}

function compactSectionContent(chunks: SectionChunkLike[], maxChars: number): string {
  // Prioritize substantive narrative prose chunks over terse summary-table rows
  // when both share the same legal_path (e.g. agenda table p.40 vs narrative p.59),
  // preserving natural reading order within each tier.
  const ordered = [...chunks].sort((a, b) => {
    const aTable = isTableLikeSummaryChunk(a.content) ? 1 : 0;
    const bTable = isTableLikeSummaryChunk(b.content) ? 1 : 0;
    if (aTable !== bTable) return aTable - bTable;
    return (a.chunk_index ?? 0) - (b.chunk_index ?? 0);
  });

  const joined = ordered
    .map((c) => (c.content || '').trim())
    .filter(Boolean)
    .join('\n');
  if (joined.length <= maxChars) return joined;
  const slice = joined.slice(0, maxChars);
  const lastSentenceEnd = Math.max(
    slice.lastIndexOf('. '),
    slice.lastIndexOf('.\n'),
    slice.lastIndexOf('\n'),
  );
  if (lastSentenceEnd >= Math.floor(maxChars * 0.5)) {
    return slice.slice(0, lastSentenceEnd + 1).trim();
  }
  return slice.trim();
}

/**
 * Pulls ALL chunks belonging to one specific sub-section (`anchorLegalPath`)
 * in natural reading order without polluting with unrelated chapters (e.g. BAB I).
 */
export function selectFocusedSectionHits<T extends SectionChunkLike>(
  allDocHits: T[],
  anchorLegalPath: string,
  profile: AiProfile,
): { hits: T[]; matchedSectionTitles: string[] } {
  const sorted = [...allDocHits].sort(
    (a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0),
  );
  const normAnchor = (anchorLegalPath || '')
    .replace(/\s*\(hlm\.[^)]+\)\s*$/i, '')
    .trim()
    .toLowerCase();
  if (!normAnchor) return { hits: [], matchedSectionTitles: [] };

  const matched = sorted.filter((h) => {
    const lp = (h.legal_path || '')
      .replace(/\s*\(hlm\.[^)]+\)\s*$/i, '')
      .trim()
      .toLowerCase();
    return lp === normAnchor || (normAnchor.length >= 10 && lp.startsWith(normAnchor));
  });
  if (matched.length === 0) return { hits: [], matchedSectionTitles: [] };

  const maxChars = profile === 'original' ? 12_000 : 5_000;
  const content = compactSectionContent(matched, maxChars);
  const base = matched[0];
  const cleanTitle = (base.legal_path || anchorLegalPath).replace(/\s*\(hlm\.[^)]+\)\s*$/i, '').trim();
  const mergedHit: T = {
    ...base,
    legal_path: `${cleanTitle}${formatPageRangeSuffix(matched)}`,
    content,
  };
  return {
    hits: [mergedHit],
    matchedSectionTitles: [cleanTitle],
  };
}

function parseNumericSubSection(legalPath: string): { major: number; minor: number } | null {
  const m = (legalPath || '').match(/\b(\d{1,2})\.(\d{1,2})\b/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

/**
 * Collects ALL matching and sibling sub-sections inside a document in natural numeric/reading order,
 * locking to the single dominant (chapter, numeric-prefix) group when specific collection nouns
 * (e.g. "modul") are present so unrelated chapters/prefixes (BAB II 2.x, BAB III 1.x/3.x) are never mixed in.
 */
export function selectSiblingCollectionHits<T extends SectionChunkLike>(
  allDocHits: T[],
  intent: SiblingCollectionIntent,
  profile: AiProfile,
): { hits: T[]; matchedSectionTitles: string[] } {
  const sorted = [...allDocHits].sort(
    (a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0),
  );
  const nonToc = sorted.filter((h) => !TOC_PATH_RE.test(h.legal_path || ''));
  if (nonToc.length === 0) return { hits: [], matchedSectionTitles: [] };

  // Group chunks by clean legal_path preserving first chunk_index
  const sectionOrder: string[] = [];
  const sectionMap = new Map<string, T[]>();
  const sectionFirstIdx = new Map<string, number>();
  for (const h of nonToc) {
    const key = (h.legal_path || `Bagian ${h.chunk_index ?? 0}`)
      .replace(/\s*\(hlm\.[^)]+\)\s*$/i, '')
      .trim();
    if (!sectionMap.has(key)) {
      sectionMap.set(key, []);
      sectionOrder.push(key);
      sectionFirstIdx.set(key, h.chunk_index ?? 0);
    }
    sectionMap.get(key)!.push(h);
  }

  // Prefer specific collection nouns (e.g. "modul", "fitur", "tahap", "pilar") over generic
  // document-wide terms ("jakarta", "smarttax") so unrelated chapters (BAB II / 1.x / 3.x) don't leak in.
  const specificCollectionNouns = intent.collectionTerms.filter(
    (t) => COLLECTION_NOUN_RE.test(t) && t !== 'platform',
  );
  const primaryTerms =
    specificCollectionNouns.length > 0
      ? specificCollectionNouns
      : intent.collectionTerms.filter((t) => t.length >= 3);

  const directMatches = new Set<string>();
  const groupCounts = new Map<string, { chapter: string | null; prefix: string; count: number }>();

  for (const key of sectionOrder) {
    const lowKey = key.toLowerCase();
    const hits = sectionMap.get(key)!;
    const headingMatch = primaryTerms.some((t) => lowKey.includes(t));
    if (headingMatch) {
      directMatches.add(key);
      const prefix = extractNumericSectionPrefix(key);
      const chap = extractChapterPrefix(hits[0]?.chapter_label, key);
      if (prefix) {
        const gKey = `${chap || ''}|${prefix}`;
        const cur = groupCounts.get(gKey) || { chapter: chap, prefix, count: 0 };
        cur.count += 1;
        groupCounts.set(gKey, cur);
      }
    }
  }

  // Lock to the single dominant (chapter, numeric prefix) group when one clearly wins
  const dominantGroup =
    groupCounts.size > 0
      ? Array.from(groupCounts.values()).sort((a, b) => b.count - a.count)[0]
      : intent.anchorNumberPrefix
        ? { chapter: intent.anchorChapter, prefix: intent.anchorNumberPrefix, count: 1 }
        : null;

  const selectedKeys: string[] = [];
  for (const key of sectionOrder) {
    const hits = sectionMap.get(key)!;
    const prefix = extractNumericSectionPrefix(key);
    const chap = extractChapterPrefix(hits[0]?.chapter_label, key);

    if (directMatches.has(key)) {
      // If we have a dominant group with >= 2 direct matches, exclude stray matches from other chapters
      if (
        dominantGroup &&
        dominantGroup.count >= 2 &&
        dominantGroup.chapter &&
        chap &&
        chap !== dominantGroup.chapter
      ) {
        continue;
      }
      selectedKeys.push(key);
      continue;
    }

    if (dominantGroup && prefix === dominantGroup.prefix) {
      const sameChapter =
        !dominantGroup.chapter || !chap || chap === dominantGroup.chapter;
      if (sameChapter) {
        // When user asked for a specific collection noun (e.g. "modul"), require that
        // sibling sections actually define themselves as that entity in their heading or
        // opening narrative sentence (so parent container sections like "2.2 Pengembangan Platform"
        // or "2.1 Pemeliharaan Geoportal Existing" are NOT counted as modules, while
        // "2.4 Re-engineering SmartGeoportal" whose opening sentence says "Modul SmartGeoportal..." IS included).
        if (specificCollectionNouns.length > 0) {
          const narrativeHit =
            hits.find((h) => !isTableLikeSummaryChunk(h.content)) || hits[0];
          const openingText = `${key} ${(narrativeHit?.content || '').slice(0, 220)}`.toLowerCase();
          const definesSelfAsEntity = specificCollectionNouns.some((noun) => {
            const esc = noun.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(
              `(?:^|\\b)(?:${esc}\\s+[a-z0-9]|merupakan\\s+${esc}|pengembangan\\s+${esc})`,
              'i',
            ).test(openingText);
          });
          if (definesSelfAsEntity) {
            selectedKeys.push(key);
          }
        } else {
          const sampleText = `${key} ${hits[0]?.content.slice(0, 400) || ''}`.toLowerCase();
          const broaderTerms = intent.collectionTerms.filter((t) => t.length >= 3);
          if (broaderTerms.some((t) => sampleText.includes(t))) {
            selectedKeys.push(key);
          }
        }
      }
    }
  }

  if (selectedKeys.length === 0) {
    return { hits: [], matchedSectionTitles: [] };
  }

  // Sort naturally by numeric sub-section (2.1, 2.2, 2.3, ..., 2.13) within the same chapter
  // instead of scattered summary-table page order (p.39 -> p.40 -> p.41 -> p.54 -> p.55).
  selectedKeys.sort((a, b) => {
    const numA = parseNumericSubSection(a);
    const numB = parseNumericSubSection(b);
    const chapA = extractChapterPrefix(sectionMap.get(a)?.[0]?.chapter_label, a) || '';
    const chapB = extractChapterPrefix(sectionMap.get(b)?.[0]?.chapter_label, b) || '';
    if (chapA === chapB && numA && numB) {
      if (numA.major !== numB.major) return numA.major - numB.major;
      if (numA.minor !== numB.minor) return numA.minor - numB.minor;
    }
    return (sectionFirstIdx.get(a) ?? 0) - (sectionFirstIdx.get(b) ?? 0);
  });

  const totalBudget = profile === 'original' ? 13_500 : 5_400;
  const maxSections = profile === 'original' ? 18 : 12;
  const cappedKeys = selectedKeys.slice(0, maxSections);
  const perSectionBudget = Math.max(
    420,
    Math.floor(totalBudget / cappedKeys.length),
  );

  const resultHits: T[] = [];
  for (const key of cappedKeys) {
    const group = sectionMap.get(key)!;
    const base = group[0];
    resultHits.push({
      ...base,
      legal_path: `${key}${formatPageRangeSuffix(group)}`,
      content: compactSectionContent(group, perSectionBudget),
    });
  }

  return {
    hits: resultHits,
    matchedSectionTitles: cappedKeys,
  };
}
