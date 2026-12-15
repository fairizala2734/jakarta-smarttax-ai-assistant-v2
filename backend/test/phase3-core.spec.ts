import { describe, it, expect } from 'vitest';
import { CalculatorService, validateCalculationAnswer } from '../src/calculator/calculator.service';
import {
  CATALOG_EXPAND_LIST_RE,
  extractRelevantPriorExcerpt,
  isPriorCatalogAssistantTurn,
  parseCatalogPagination,
  parseRequestedCatalogCount,
  resolveCatalogFollowupRanks,
  shouldRejectRouterCleanQuery,
} from '../src/chat/chat.service';
import {
  alignPasalCitations,
  AnswerReference,
  normalizeInlineLatex,
  remapSequentialCitations,
} from '../src/chat/citation.util';
import {
  explicitOtherTax,
  fastRoute,
  isMustGroundQuery,
  validatedDestinations,
} from '../src/chat/engagement.util';
import {
  expandTaxQuery,
  legalQueries,
  lexicalExpansions,
  pasalMatchScore,
  passageScore,
  requestedDocumentLabel,
  requestedPasals,
  stripDocumentFilter,
} from '../src/retrieval/legal-parser';
import {
  computeTitleTopicOverlap,
  detectPartialCorpusExtract,
  domainToAllowedTopicTags,
  extractChapterLabel,
  formatOtherTopicLabels,
  isChunkRelevantToDomain,
  scoreSectionSemanticImportance,
  SearchHit,
  selectProgressiveDeepeningHits,
  selectStratifiedSummaryHits,
  stemIndonesianToken,
} from '../src/retrieval/hybrid-search.service';

describe('CalculatorService (decimal.js)', () => {
  const calc = new CalculatorService();

  it('computes exact PBB-P2 without floating point drift', () => {
    const res = calc.calculatePbb({
      njopTotal: '1500000000',
      njoptkp: '60000000',
      njkpPersen: '40',
      tarifPersen: '0.5',
      bulanTerlambat: 3,
      tarifDendaPerBulanPersen: '1',
    });
    expect(res.njopkp).toBe('1440000000');
    expect(res.dasar_pengenaan).toBe('576000000');
    expect(res.pokok).toBe('2880000');
    expect(res.denda).toBe('86400');
    expect(res.total).toBe('2966400');
  });

  it('caps penalty months at 24 and supports 100% exemption', () => {
    const res = calc.calculatePbb({
      njopTotal: '1000000000',
      njoptkp: '60000000',
      pembebasanPersen: '100',
      bulanTerlambat: 36,
    });
    expect(res.pokok).toBe('0');
    expect(res.denda).toBe('0');
    expect(res.total).toBe('0');
    expect(res.bulan_terlambat).toBe(24);
  });

  it('infers 40% hunian for "tempat tinggal sendiri" and detects "aturannya" legal basis request', () => {
    const det = calc.tryExtractAndCalculate(
      'Rumahnya buat tempat tinggal sendiri, NJOP-nya Rp 4,2 miliar. Tolong hitungin kira-kira PBB setahunnya berapa dan sebutin dasar aturannya ya.',
    );
    expect(det).not.toBeNull();
    expect(det!.result.njkp_persen).toBe('40');
    expect(det!.result.pokok).toBe('8280000');
    expect(det!.inputOnly).toBe(false);
  });
});

describe('Sequential Citations & Pasal Boost', () => {
  it('remaps out-of-order and subletter citations into [1], [2]', () => {
    const mkHit = (n: number): SearchHit => ({
      chunk_id: `c-${n}`,
      document_id: `d-${n}`,
      title: `Regulasi ${n}`,
      theme_code: 'PBB-P2',
      page_number: n,
      legal_path: `Pasal ${n}`,
      content: `Isi pasal ${n}`,
      source_url: `https://jdih.jakarta.go.id/${n}`,
      pdf_url: `https://jdih.jakarta.go.id/${n}.pdf`,
      portal_label: 'JDIH DKI',
      pdf_mode: 'preview',
      legal_status: 'Unknown',
      scores: {
        vector: 0.9,
        fts: 0.5,
        trgm: 0.2,
        pasal_boost: 0,
        passage_boost: 0,
        rerank_logit: 1,
        final: 1,
      },
    });
    const hits = [mkHit(1), mkHit(2), mkHit(3)];
    const { answer, references } = remapSequentialCitations(
      'Tarif diatur di [3a] dan syarat di [1] bukan [9].',
      hits,
    );
    expect(answer).toBe('Tarif diatur di [1] dan syarat di [2] bukan.');
    expect(references.map((r) => r.doc_name)).toEqual(['Regulasi 3', 'Regulasi 1']);
    expect(references.map((r) => r.index)).toEqual([1, 2]);
  });

  it('extracts Pasal ranges and boosts matching headings', () => {
    const pasals = requestedPasals('Jelaskan Pasal 3-5 dan Pasal 33 Perda 1/2024');
    expect(Array.from(pasals).sort((a, b) => a - b)).toEqual([3, 4, 5, 33]);
    expect(pasalMatchScore('Isi teks', 'Pasal 33 ayat (1)', pasals)).toBe(12);
  });
});

describe('v1 Parity Engagement & Navigation', () => {
  it('fastRoute matches pure social greetings and rejects mixed queries', () => {
    expect(fastRoute('halo')).toEqual({ kind: 'social', answer: 'Halo! Ada yang bisa saya bantu?' });
    expect(fastRoute('tes 123')).not.toBeNull();
    expect(fastRoute('p')).not.toBeNull();
    expect(fastRoute('punten min')).not.toBeNull();
    expect(fastRoute('makasih banyak ya infonya, sangat membantu!')).not.toBeNull();
    expect(fastRoute('Oke sip, sangat membantu kak.')).not.toBeNull();
    expect(fastRoute('siap min, makasih banyak ya infonya!')).not.toBeNull();
    expect(fastRoute('Siap, makasih banyak ya! Penjelasannya sudah sangat jelas.')).not.toBeNull();
    expect(fastRoute('gimana kabarmu?')).toBeNull();
    expect(fastRoute('halo, berapa tarif PBB?')).toBeNull();
  });

  it('detects explicit other tax categories for navigation', () => {
    expect(explicitOtherTax('berapa tarif pajak restoran?', 'PBB-P2')).toBe('PBJT');
    expect(explicitOtherTax('berapa tarif PBB-P2?', 'PBB-P2')).toBeNull();
    expect(validatedDestinations(['PBJT'], 'high', 'PBB-P2')).toEqual(['PBJT']);
  });

  it('enforces must_ground on factual tax queries and document references', () => {
    expect(isMustGroundQuery('Berdasarkan UU HKPD, apa itu PBB-P2?', null)).toBe(true);
    expect(isMustGroundQuery('gimana kabarmu?', null)).toBe(false);
  });
});

describe('v1 Full RAG Parity (Auto-Calc, Split Comparison, Missing Doc)', () => {
  const calc = new CalculatorService();

  it('auto-extracts Indonesian PBB simulation parameters and detects mixed regulation queries', () => {
    const pure = calc.tryExtractAndCalculate(
      'tolong hitung simulasi PBB rumah NJOP 1,5 miliar NJKP 40% telat 3 bulan',
    );
    expect(pure).not.toBeNull();
    expect(pure!.inputOnly).toBe(true);
    expect(pure!.result.pokok).toBe('2880000');
    expect(pure!.result.denda).toBe('86400');
    expect(pure!.result.total).toBe('2966400');

    const mixed = calc.tryExtractAndCalculate(
      'hitung PBB NJOP 2 miliar menurut Perda 1/2024',
    );
    expect(mixed).not.toBeNull();
    expect(mixed!.inputOnly).toBe(false);
  });

  it('splits multi-regulation comparison queries and extracts requested document labels', () => {
    const subs = legalQueries('Bandingkan Pergub 16/2024 dan 17/2024 tentang PBB-P2');
    expect(subs.length).toBe(2);
    expect(subs[0]).toContain('pergub 16 tahun 2024');
    expect(subs[1]).toContain('pergub 17 tahun 2024');

    expect(requestedDocumentLabel('Jelaskan syarat di Pergub 99/2025')).toBe('Pergub 99/2025');
    expect(stripDocumentFilter('Jelaskan syarat di Pergub 99/2025')).toBe('Jelaskan syarat di');
  });

  it('extracts "telat bayar N bulan" and injects fallback inline citations when model omits markers', () => {
    const withBayar = calc.tryExtractAndCalculate(
      'Tolong hitung simulasi PBB rumah dengan NJOP 1,5 miliar, NJKP 40%, tarif 0,5%, dan telat bayar 3 bulan.',
    );
    expect(withBayar).not.toBeNull();
    expect(withBayar!.result.bulan_terlambat).toBe(3);
    expect(withBayar!.result.denda).toBe('86400');
    expect(withBayar!.result.total).toBe('2966400');
    expect(withBayar!.markdown).toContain('Rp 86.400');
    expect(withBayar!.markdown).toContain('Rp 2.966.400');

    const hit: SearchHit = {
      chunk_id: 'c-perda-34',
      document_id: 'd-perda-1-2024',
      title: 'PERATURAN DAERAH Nomor 1 Tahun 2024 - PAJAK DAERAH DAN RETRIBUSI DAERAH',
      theme_code: 'PBB-P2',
      page_number: 21,
      legal_path: 'Pasal 34 ayat (1)',
      content: 'Tarif PBB-P2 ditetapkan paling tinggi sebesar 0,5% (nol koma lima persen).',
      source_url: 'https://jdih.jakarta.go.id/perda-1-2024',
      pdf_url: 'https://jdih.jakarta.go.id/perda-1-2024.pdf',
      portal_label: 'JDIH DKI',
      pdf_mode: 'preview',
      legal_status: 'Active',
      scores: {
        vector: 0.9,
        fts: 0.5,
        trgm: 0.3,
        pasal_boost: 12,
        passage_boost: 0,
        rerank_logit: 2,
        final: 2,
      },
    };
    const res = remapSequentialCitations(
      '1. Berdasarkan Pasal 34 ayat (1) Peraturan Daerah Nomor 1 Tahun 2024, tarif PBB-P2 DKI Jakarta adalah 0,5%.',
      [hit],
    );
    expect(res.answer).toContain('[1]');
    expect(res.references).toHaveLength(1);
    expect(res.references[0].doc_name).toContain('Nomor 1 Tahun 2024');

    const wrapped = remapSequentialCitations('Tarif PBB-P2 0,5% [referensi: [1]].', [hit]);
    expect(wrapped.answer).toBe('Tarif PBB-P2 0,5% [1].');
    expect(wrapped.references).toHaveLength(1);
  });

  it('expands denda/telat synonyms to sanksi administratif bunga and boosts matching passages', () => {
    const expanded = expandTaxQuery('Berapa denda PBB-P2 kalau telat bayar?');
    expect(expanded.toLowerCase()).toContain('sanksi administratif berupa bunga');
    expect(expanded.toLowerCase()).toContain('24 bulan');

    const lex = lexicalExpansions('Berapa denda PBB?');
    expect(lex).toEqual(expect.arrayContaining(['sanksi', 'administratif', 'bunga', 'keterlambatan']));

    const penaltyBoost = passageScore(
      'Berapa denda keterlambatan PBB-P2?',
      'Keterlambatan pembayaran dikenai sanksi administratif berupa bunga sebesar 1% per bulan paling lama 24 bulan.',
      'PERATURAN DAERAH Nomor 1 Tahun 2024',
    );
    const nonPenaltyScore = passageScore(
      'Berapa denda keterlambatan PBB-P2?',
      'Objek PBB-P2 adalah bumi dan/atau bangunan yang dimiliki, dikuasai, dan/atau dimanfaatkan.',
      'PERATURAN DAERAH Nomor 1 Tahun 2024',
    );
    expect(penaltyBoost).toBeGreaterThan(nonPenaltyScore + 4);
  });

  it('parses natural NJOP-nya, hunian 40%, and rumahku/ruko defaults in calculator', () => {
    const hunian40 = calc.tryExtractAndCalculate(
      'Hitung PBB rumah NJOP 1,5 miliar, hunian 40%, pembebasan 50%, telat 30 bulan',
    );
    expect(hunian40).not.toBeNull();
    expect(hunian40!.result.njkp_persen).toBe('40');
    expect(hunian40!.result.pokok_sebelum_pembebasan).toBe('2880000');
    expect(hunian40!.result.pokok).toBe('1440000');
    expect(hunian40!.result.bulan_terlambat).toBe(24);
    expect(hunian40!.result.denda).toBe('345600');
    expect(hunian40!.result.total).toBe('1785600');

    const njopNya = calc.tryExtractAndCalculate(
      'oh gitu, nah kebetulan rumahku NJOP-nya 3,5 miliar dan telat bayar 4 bulan. bisa tolong hitungin kira-kira total yang harus dibayar?',
    );
    expect(njopNya).not.toBeNull();
    expect(njopNya!.inputOnly).toBe(true);
    expect(njopNya!.result.njop_total).toBe('3500000000');
    expect(njopNya!.result.njkp_persen).toBe('40');
    expect(njopNya!.result.bulan_terlambat).toBe(4);
  });

  it('expands NJKP, kelebihan bayar, and keberatan queries to official DKI terms', () => {
    expect(expandTaxQuery('Berapa perbedaan persentase NJKP rumah tinggal dan ruko?').toLowerCase()).toContain('pergub 17 tahun 2024');
    expect(expandTaxQuery('Kalau kelebihan bayar PBB uangnya bisa balik ga?').toLowerCase()).toContain('pengembalian kelebihan pembayaran');
    expect(expandTaxQuery('Gimana cara ngajuin keberatan SPPT ke Bapenda?').toLowerCase()).toContain('pergub 115 tahun 2017');
  });

  it('universally aligns distinctive query topic terms with regulation titles while ignoring generic stopwords', () => {
    expect(
      computeTitleTopicOverlap(
        'ada berapa dokumen syarat untuk mengajukan keberatan PBB-P2?',
        'PERATURAN GUBERNUR Nomor 115 Tahun 2017 - KEBERATAN PAJAK DAERAH',
      ),
    ).toBe(1);
    expect(
      computeTitleTopicOverlap(
        'ada berapa dokumen syarat untuk mengajukan keberatan PBB-P2?',
        'KEPUTUSAN GUBERNUR Nomor 857 Tahun 2025 - KRITERIA PEMBERIAN PENGURANGAN DAN PEMBEBASAN POKOK PAJAK BUMI DAN BANGUNAN',
      ),
    ).toBe(0);
    expect(
      computeTitleTopicOverlap(
        'bagaimana tata cara pemeriksaan dan penagihan pajak daerah?',
        'PERATURAN MENTERI KEUANGAN Nomor 7 Tahun 2025 - PEDOMAN PEMERIKSAAN DAN PENAGIHAN PAJAK DAERAH',
      ),
    ).toBe(2);
    expect(
      computeTitleTopicOverlap(
        'apa syarat dokumen pajak bumi dan bangunan DKI Jakarta?',
        'PERATURAN DAERAH Nomor 1 Tahun 2024 - PAJAK DAERAH DAN RETRIBUSI DAERAH',
      ),
    ).toBe(0);
  });

  it('does not hijack multi-asset exemption policy questions into single-object PBB calculation', () => {
    const multiAssetPolicy = calc.tryExtractAndCalculate(
      'Saya punya 2 aset: rumah NJOP 1,9 miliar dan tanah kosong NJOP 3 miliar. Mana yang bebas pokok PBB 100% dan mana yang kena 40%/60%?',
    );
    expect(multiAssetPolicy).toBeNull();

    // Explicit single-object calculation still works normally
    const explicitSingle = calc.tryExtractAndCalculate(
      'Simulasiin PBB rumah tinggal NJOP 2,5 miliar di Jakarta',
    );
    expect(explicitSingle).not.toBeNull();
    expect(explicitSingle!.result.pokok).toBe('4880000');
  });

  it('stratifies document summaries, merges sibling ayats, and detects partial corpus extracts universally', () => {
    const mkChunk = (idx: number, page: number, legalPath: string, content: string): SearchHit => ({
      chunk_id: `c-${idx}`,
      document_id: 'doc-1',
      chunk_index: idx,
      title: 'PERATURAN GUBERNUR Nomor 21 Tahun 2023 - BASIS DATA PAJAK DAERAH',
      theme_code: 'PBB-P2',
      page_number: page,
      legal_path: legalPath,
      content,
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: 'active',
      context_role: 'primary',
      scores: { vector: 1, fts: 0, trgm: 0, pasal_boost: 0, passage_boost: 0, rerank_logit: null, final: 1 },
    });

    // Case 1: Partial corpus extract (pages 4-7, Pasals 1, 6(2)-(4), 7(1), 9(3))
    const partialChunks = [
      mkChunk(0, 4, 'Pasal 1', 'Ketentuan umum tentang definisi APBD dan basis data.'),
      mkChunk(1, 6, 'Pasal 6 ayat (2)', 'Pendaftaran objek pajak menggunakan SPOP atau SPOPD.'),
      mkChunk(2, 6, 'Pasal 6 ayat (3)', 'SPOP atau SPOPD harus diisi benar, jelas, dan lengkap.'),
      mkChunk(3, 6, 'Pasal 6 ayat (4)', 'SPOP atau SPOPD disampaikan kepada Kepala Bapenda.'),
      mkChunk(4, 6, 'Pasal 7 ayat (1)', 'Pendataan objek pajak dilakukan secara individual atau massal.'),
      mkChunk(5, 7, 'Pasal 9 ayat (3)', 'Pendataan massal melalui survei pemetaan dan sistem informasi geospasial.'),
    ];
    const partialRes = selectStratifiedSummaryHits(partialChunks, 7);
    expect(partialRes.meta.is_partial_corpus_extract).toBe(true);
    expect(partialRes.meta.is_stratified_subset).toBe(false);
    // Sibling Pasal 6 (2)-(4) merged into 1 hit -> 4 distinct non-redundant hits covering pages 4..7
    expect(partialRes.hits).toHaveLength(4);
    expect(partialRes.meta.selected_sections).toEqual(['Pasal 1', 'Pasal 6', 'Pasal 7', 'Pasal 9']);
    expect(partialRes.hits[1].content).toContain('SPOP atau SPOPD disampaikan');

    // Case 2: Long complete regulation (20 sequential Pasals across pages 2..12)
    const longChunks = Array.from({ length: 20 }, (_, i) =>
      mkChunk(i, 2 + Math.floor(i / 2), `Pasal ${i + 1}`, `Ketentuan substantif Pasal ${i + 1}.`),
    );
    const longRes = selectStratifiedSummaryHits(longChunks, 6);
    expect(longRes.meta.is_partial_corpus_extract).toBe(false);
    expect(longRes.meta.is_stratified_subset).toBe(true);
    expect(longRes.hits).toHaveLength(6);
    // Excludes Pasal 1 and spans from Pasal 2 (start) through Pasal 20 (end)
    expect(longRes.meta.selected_sections[0]).toBe('Pasal 2');
    expect(longRes.meta.selected_sections[longRes.meta.selected_sections.length - 1]).toBe('Pasal 20');
  });

  it('normalizes inline LaTeX comparison/unit spans into plain Unicode without touching currency', () => {
    expect(
      normalizeInlineLatex(
        'Luas tanah $\\le 10.000 \\text{ m}^2$, jumlah lantai $\\le 4$, tarif $0,5\\%$, atau $> 10.000 \\text{ m}^2$.',
      ),
    ).toBe('Luas tanah ≤ 10.000 m², jumlah lantai ≤ 4, tarif 0,5%, atau > 10.000 m².');
    // Plain currency must remain untouched
    expect(normalizeInlineLatex('Biaya $100 sampai $200 tetap utuh.')).toBe(
      'Biaya $100 sampai $200 tetap utuh.',
    );
  });

  it('filters chunks by domain topic_tags and formats other document topics cleanly', () => {
    expect(domainToAllowedTopicTags('pbb-p2')).toEqual(['pbb_p2', 'general_tax']);
    expect(domainToAllowedTopicTags('reklame')).toEqual(['reklame', 'general_tax']);
    expect(domainToAllowedTopicTags('pat')).toEqual(['pat', 'general_tax']);

    // Legacy chunks without topic_tags remain backward compatible
    expect(isChunkRelevantToDomain(undefined, 'pbb-p2')).toBe(true);
    expect(isChunkRelevantToDomain([], 'pbb-p2')).toBe(true);
    // Primary + general_tax chunks pass; non-PBB chunks blocked in PBB-P2 tab
    expect(isChunkRelevantToDomain(['pbb_p2'], 'pbb-p2')).toBe(true);
    expect(isChunkRelevantToDomain(['general_tax'], 'pbb-p2')).toBe(true);
    expect(isChunkRelevantToDomain(['reklame'], 'pbb-p2')).toBe(false);
    expect(isChunkRelevantToDomain(['other_tax_retribusi'], 'pbb-p2')).toBe(false);
    // Reklame chunk passes in Reklame tab
    expect(isChunkRelevantToDomain(['reklame'], 'reklame')).toBe(true);

    // Other topic labels exclude active tab & general_tax
    const others = formatOtherTopicLabels(
      ['pbb_p2', 'general_tax', 'bphtb', 'reklame', 'other_tax_retribusi'],
      'pbb-p2',
    );
    expect(others).toEqual([
      'BPHTB',
      'Pajak Reklame',
      'Pajak Daerah Lain & Retribusi Daerah',
    ]);

    // Full multi-topic doc (Pasal 1..20) filtered to PBB-P2 subset (Pasal 1, 10, 20)
    // must NOT falsely trigger is_partial_corpus_extract when override comes from full doc
    const fullDocRows = Array.from({ length: 20 }, (_, idx) => ({
      legal_path: `Pasal ${idx + 1}`,
      page_number: 2 + Math.floor(idx / 3),
      chunk_index: idx,
    }));
    expect(detectPartialCorpusExtract(fullDocRows)).toBe(false);
    const filteredSubsetHits: SearchHit[] = [0, 9, 19].map((idx) => ({
      chunk_id: `sub-${idx}`,
      document_id: 'perda-1-2024',
      chunk_index: idx,
      title: 'PERATURAN DAERAH Nomor 1 Tahun 2024 - PAJAK DAERAH DAN RETRIBUSI DAERAH',
      theme_code: 'pbb-p2',
      page_number: 2 + Math.floor(idx / 3),
      legal_path: `Pasal ${idx + 1}`,
      content: `Isi PBB-P2 Pasal ${idx + 1}.`,
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: null,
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
    const fullCheck = selectStratifiedSummaryHits(
      filteredSubsetHits,
      5,
      1400,
      detectPartialCorpusExtract(fullDocRows),
    );
    expect(fullCheck.meta.is_partial_corpus_extract).toBe(false);
  });

  it('guarantees substantive BAB chapters and deprioritizes boilerplate in semanticHierarchy summary mode', () => {
    expect(
      extractChapterLabel(
        [
          { type: 'chapter', label: 'BAB  II' },
          { type: 'article', label: 'Pasal 4' },
        ],
        'Pasal 4',
      ),
    ).toBe('BAB II');

    const coreScore = scoreSectionSemanticImportance(
      'Pasal 4',
      'Penyelenggaraan Sistem Informasi Geospasial dilakukan melalui pengumpulan data, pengolahan data, penyimpanan dan pengamanan data, serta pemanfaatan data pajak daerah.',
      new Set(['geospasial']),
    );
    const closingScore = scoreSectionSemanticImportance(
      'Pasal 23',
      'Peraturan Gubernur ini mulai berlaku pada tanggal diundangkan. Agar setiap orang mengetahuinya, memerintahkan pengundangan Peraturan Gubernur ini.',
      new Set(['geospasial']),
    );
    const delegationScore = scoreSectionSemanticImportance(
      'Pasal 16',
      'Petunjuk pelaksanaan pendataan dalam rangka pemeliharaan basis data ditetapkan dalam Keputusan Kepala Bapenda.',
      new Set(['geospasial']),
    );
    expect(coreScore).toBeGreaterThan(delegationScore);
    expect(delegationScore).toBeGreaterThan(closingScore);

    const mkDocHit = (
      idx: number,
      bab: string,
      pasal: string,
      page: number,
      content: string,
    ): SearchHit => ({
      chunk_id: `h-${idx}`,
      document_id: 'doc-hier',
      chunk_index: idx,
      title: 'PERATURAN GUBERNUR Nomor 21 Tahun 2023 - BASIS DATA PAJAK DAERAH',
      theme_code: 'pbb-p2',
      page_number: page,
      legal_path: pasal,
      chapter_label: bab,
      content,
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: null,
      scores: {
        vector: 1,
        fts: 0,
        trgm: 0,
        pasal_boost: 0,
        passage_boost: 0,
        rerank_logit: null,
        final: 1,
      },
    });

    const docHits: SearchHit[] = [
      mkDocHit(0, 'BAB I', 'Pasal 1', 2, 'Dalam Peraturan Gubernur ini yang dimaksud dengan: 1. Bapenda adalah badan...'),
      mkDocHit(1, 'BAB I', 'Pasal 2', 3, 'Ruang lingkup Peraturan Gubernur ini meliputi: a. penyelenggaraan SIG; b. pembentukan basis data; c. pemeliharaan basis data; d. pengintegrasian data.'),
      mkDocHit(2, 'BAB II', 'Pasal 4', 4, 'Penyelenggaraan Sistem Informasi Geospasial dilakukan melalui pengumpulan data, pengolahan data, penyimpanan dan pengamanan data, dan pemanfaatan data untuk manajemen perpajakan daerah.'),
      mkDocHit(3, 'BAB III', 'Pasal 6', 5, 'Wajib Pajak wajib mendaftarkan Objek Pajak dan Subjek Pajak menggunakan SPOP atau SPOPD secara benar, jelas, dan lengkap kepada Kepala Bapenda.'),
      mkDocHit(4, 'BAB IV', 'Pasal 13', 7, 'Pemeliharaan Basis Data Pajak Daerah dilakukan secara pasif berdasarkan laporan Wajib Pajak dan secara aktif melalui pendataan objek pajak daerah.'),
      mkDocHit(5, 'BAB IV', 'Pasal 16', 8, 'Petunjuk pelaksanaan pendataan ditetapkan dalam Keputusan Kepala Bapenda.'),
      mkDocHit(6, 'BAB V', 'Pasal 17', 9, 'Data hasil Pembentukan dan Pemeliharaan Basis Data Pajak Daerah dapat diintegrasikan dengan perangkat daerah lain menjadi Basis Data Geospasial dan Data Atribut.'),
      mkDocHit(7, 'BAB VII', 'Pasal 21', 10, 'Setiap orang yang melaksanakan pembentukan dan pemeliharaan basis data wajib menjaga kerahasiaan data Wajib Pajak sesuai ketentuan peraturan perundang-undangan.'),
      mkDocHit(8, 'BAB IX', 'Pasal 23', 11, 'Peraturan Gubernur ini mulai berlaku pada tanggal diundangkan. Agar setiap orang mengetahuinya, memerintahkan pengundangan Peraturan Gubernur ini.'),
    ];

    const res = selectStratifiedSummaryHits(docHits, 6, 1600, false, {
      semanticHierarchy: true,
      queryText: 'buat ringkasan peraturan gubernur 21 tahun 2023',
      domain: 'pbb-p2',
      maxTotalChars: 11500,
    });
    const selectedPaths = res.hits.map((h) => h.legal_path);
    // Must include single-article core chapters BAB II Pasal 4, BAB V Pasal 17, BAB VII Pasal 21
    expect(selectedPaths).toContain('BAB II > Pasal 4');
    expect(selectedPaths).toContain('BAB V > Pasal 17');
    expect(selectedPaths).toContain('BAB VII > Pasal 21');
    // Must exclude closing boilerplate BAB IX Pasal 23 and 1-line delegation Pasal 16
    expect(selectedPaths).not.toContain('BAB IX > Pasal 23');
    expect(selectedPaths).not.toContain('BAB IV > Pasal 16');
    // Must expose chapter outline
    expect(res.meta.chapter_outline?.length).toBeGreaterThanOrEqual(5);

    // Long multi-chunk revocation clause capped at maxCharsPerSection must preserve closing tail
    const longRepealHits: SearchHit[] = [
      mkDocHit(0, 'BAB VII', 'Pasal 36', 23, `Pada saat Peraturan Gubernur ini mulai berlaku: ${'a. Pergub lama; '.repeat(40)}`),
      mkDocHit(1, 'BAB VII', 'Pasal 36', 24, `${'b. Pergub lain; '.repeat(40)} dicabut dan dinyatakan tidak berlaku.`),
    ];
    const repealRes = selectStratifiedSummaryHits(longRepealHits, 5, 400, false, {
      semanticHierarchy: true,
    });
    expect(repealRes.hits[0].content).toContain('dicabut dan dinyatakan tidak berlaku.');

    // Progressive multi-turn deepening preserves prior anchor sections and adds unseen substantive sections
    const origDeep = selectProgressiveDeepeningHits(
      docHits,
      new Set(['pasal 2', 'pasal 6']),
      { profile: 'original', queryText: 'jelaskan lebih lengkap dan rinci', domain: 'pbb-p2' },
    );
    expect(origDeep.preservedPriorCount).toBe(2);
    expect(origDeep.addedNewCount).toBeGreaterThanOrEqual(3);
    expect(origDeep.hits.map((h) => h.legal_path)).toContain('BAB I > Pasal 2');
    expect(origDeep.hits.map((h) => h.legal_path)).toContain('BAB II > Pasal 4');
    expect(origDeep.hits.map((h) => h.legal_path)).toContain('BAB V > Pasal 17');

    // Lite profile enforces tighter cap (<= 6 hits) while still preserving prior + adding unseen
    const liteDeep = selectProgressiveDeepeningHits(
      docHits,
      new Set(['pasal 2', 'pasal 6']),
      { profile: 'lite', queryText: 'jelaskan lebih lengkap', domain: 'pbb-p2' },
    );
    expect(liteDeep.hits.length).toBeLessThanOrEqual(6);
    expect(liteDeep.preservedPriorCount).toBeGreaterThanOrEqual(1);
    expect(liteDeep.addedNewCount).toBeGreaterThanOrEqual(2);
  });

  it('recognizes universal catalog expansion phrasing, typos, and inherits prior regulation type across all 9 types', () => {
    for (const q of [
      'coba sebutkan pergub sebanyak-banyaknya',
      'sebutin semua regulasi kepgub terkait pbb-p2',
      'iya aku mau lihat daftar lebih lengkap',
      'aku mau lihat datftar pergub lebih lengkap',
      'sebutin lebih banyak',
      'tampilkan semua pmk',
    ]) {
      expect(CATALOG_EXPAND_LIST_RE.test(q)).toBe(true);
    }

    const makeMockAnswerReference = (
      overrides: Partial<AnswerReference> & { number: number; title: string },
    ): AnswerReference => ({
      index: overrides.number,
      document_id: `doc-${overrides.number}`,
      chunk_id: `chunk-${overrides.number}`,
      document_name: overrides.title,
      doc_name: overrides.title,
      source_type: 'pdf_regulasi',
      page: 1,
      page_number: 1,
      legal_path: null,
      text: '',
      excerpt: '',
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: null,
      ...overrides,
    });

    const catalogHistory = [
      { role: 'user', content: 'coba sebutin kepgub terbaru dong' },
      {
        role: 'assistant',
        content: 'Total Keputusan Gubernur aktif adalah 25 dokumen. Jika ingin melihat daftar lebih lengkap, silakan beri tahu.',
        references: [
          makeMockAnswerReference({
            number: 1,
            title: 'KEPUTUSAN GUBERNUR Nomor 27 Tahun 2026',
            legal_path: 'Tahun 2026',
          }),
        ],
      },
    ];
    expect(isPriorCatalogAssistantTurn(catalogHistory)).toBe(true);
    // Inherits Kepgub (rank 6) when user confirms "iya aku mau lihat daftar lebih lengkap"
    expect(resolveCatalogFollowupRanks('iya aku mau lihat daftar lebih lengkap', catalogHistory)).toEqual([6]);
    // Switches cleanly if user names a new regulation type (e.g. PMK / Permenkeu = rank 4)
    expect(resolveCatalogFollowupRanks('tampilkan semua permenkeu', catalogHistory)).toEqual([4]);

    // Universal catalog pagination: explicit range & implicit "sisanya"/"lanjut"
    expect(parseCatalogPagination('lanjut sebutkan 13 dst nya dong sampai 25')).toEqual({
      offset: 12,
      requestedLimit: 13,
    });
    expect(parseCatalogPagination('mulai dari 25 dst')).toEqual({
      offset: 24,
      requestedLimit: null,
    });
    const shown12History = [
      { role: 'user', content: 'aku mau kepgub aja, coba sebutin sebanyak-banyaknya' },
      {
        role: 'assistant',
        content: '1. Kepgub 27/2026 [1]\n...\n12. Kepgub 124/2024 [12]',
        references: Array.from({ length: 12 }, (_, i) =>
          makeMockAnswerReference({
            number: i + 1,
            title: `KEPUTUSAN GUBERNUR Nomor ${i + 1} Tahun 2025`,
            legal_path: 'Tahun 2025',
          }),
        ),
      },
    ];
    expect(
      parseCatalogPagination('tadi kamu sudah menyebutkan 12 dokumen, sebutkan lagi sisanya', shown12History),
    ).toEqual({
      offset: 12,
      requestedLimit: null,
    });
  });

  it('Wave 1B: preserves ruko 60% across multi-turn chains (>4 turns), isolates object switches, supports dual scenarios (J1), and catches swapped labels', () => {
    const calc = new CalculatorService();

    // C1 -> C2 must equal V6 (Rp9.084.600)
    const v6 = calc.tryExtractAndCalculate(
      'Hitung simulasi PBB-P2 ruko dengan NJOP Rp3 miliar, NJOPTKP Rp60 juta, NJKP 60%, tarif 0,5% tanpa pembebasan, telat 3 bulan dengan denda 1% per bulan.',
    );
    expect(v6).not.toBeNull();
    expect(v6!.result.pokok).toBe('8820000');
    expect(v6!.result.denda).toBe('264600');
    expect(v6!.result.total).toBe('9084600');

    const c1History = [
      {
        role: 'user',
        content:
          'Hitung simulasi PBB-P2 ruko dengan NJOP Rp3 miliar, NJOPTKP Rp60 juta, NJKP 60%, tarif 0,5% tanpa pembebasan.',
      },
      { role: 'assistant', content: 'Pokok PBB-P2 adalah Rp8.820.000.' },
    ];
    const c2 = calc.reconstructFollowupFromHistory(
      c1History,
      'Kalau telat 3 bulan, berapa totalnya? Pakai denda 1% per bulan.',
    );
    expect(c2).not.toBeNull();
    expect(c2!.result.njkp_persen).toBe('60');
    expect(c2!.result.pokok).toBe('8820000');
    expect(c2!.result.denda).toBe('264600');
    expect(c2!.result.total).toBe('9084600');

    // Chain > 4 turns: C1 -> C2 (3 bln) -> C3 (6 bln) -> C4 (denda 2% per bulan) -> C5 (pembebasan 50%)
    const longHistory = [
      ...c1History,
      { role: 'user', content: 'Kalau telat 3 bulan, berapa totalnya? Pakai denda 1% per bulan.' },
      { role: 'user', content: 'Kalau telat 6 bulan?' },
      { role: 'user', content: 'Kalau denda 2% per bulan?' },
    ];
    const c5 = calc.reconstructFollowupFromHistory(longHistory, 'Kalau pembebasan 50%?');
    expect(c5).not.toBeNull();
    expect(c5!.result.njkp_persen).toBe('60');
    expect(c5!.result.pembebasan_persen).toBe('50');
    expect(c5!.result.bulan_terlambat).toBe(6);
    expect(c5!.result.tarif_denda_per_bulan_persen).toBe('2');
    expect(c5!.result.pokok).toBe('4410000'); // 50% of 8,820,000
    expect(c5!.result.denda).toBe('529200'); // 4,410,000 * 6 * 2%
    expect(c5!.result.total).toBe('4939200');
    expect(c5!.markdown).toContain('6 bulan × 2%');

    // Object switch resets late penalty & exemption so old ruko penalty does not leak to rumah tinggal
    const switched = calc.reconstructFollowupFromHistory(
      longHistory,
      'Kalau ganti ke rumah tinggal dengan NJOP yang sama?',
    );
    expect(switched).not.toBeNull();
    expect(switched!.result.njkp_persen).toBe('40');
    expect(switched!.result.bulan_terlambat).toBe(0);
    expect(switched!.result.pembebasan_persen).toBe('0');
    expect(switched!.result.pokok).toBe('5880000');

    // Empty history must never inherit cached state
    expect(calc.reconstructFollowupFromHistory([], 'Kalau telat 3 bulan?', v6!.input)).toBeNull();

    // J1: Dual scenarios (hunian 40% = Rp5.880.000, non-hunian 60% = Rp8.820.000)
    const j1 = calc.tryExtractAndCalculate(
      'Hitung PBB-P2 untuk NJOP Rp3 miliar. Saya belum tahu ini masuk hunian atau bukan. Tolong tampilkan dua skenario, tanpa pembebasan, NJOPTKP Rp60 juta dan tarif 0,5%.',
    );
    expect(j1).not.toBeNull();
    expect(j1!.scenarios).toHaveLength(2);
    expect(j1!.scenarios[0].result.pokok).toBe('5880000');
    expect(j1!.scenarios[1].result.pokok).toBe('8820000');

    // Positive & Negative label-value pairing validation
    const validDualText =
      'Skenario Hunian (40%): Pokok PBB-P2 Rp 5.880.000.\nSkenario Non-Hunian (60%): Pokok PBB-P2 Rp 8.820.000.';
    const swappedDualText =
      'Skenario Hunian (40%): Pokok PBB-P2 Rp 8.820.000.\nSkenario Non-Hunian (60%): Pokok PBB-P2 Rp 5.880.000.';
    expect(validateCalculationAnswer(validDualText, j1!.scenarios)).toBe(true);
    expect(validateCalculationAnswer(swappedDualText, j1!.scenarios)).toBe(false);
  });

  it('Wave 2A+2B: rejects router NJOPTKP drift, parses Indonesian number words, extracts topic-relevant excerpts, and preserves closing/topic sections', () => {
    // I1 drift guard: router injecting "pengurangan" into NJOPTKP query must be rejected
    expect(
      shouldRejectRouterCleanQuery(
        'Saya punya dua rumah di Jakarta. Apakah pengurang NJOPTKP Rp60 juta bisa dipakai untuk keduanya?',
        'pengurangan NJOPTKP dua rumah',
      ),
    ).toBe(true);
    expect(
      shouldRejectRouterCleanQuery(
        'Berapa tarif PBB-P2 Jakarta?',
        'tarif PBB-P2 DKI Jakarta',
      ),
    ).toBe(false);

    // K1/V10 Indonesian number words & digits
    expect(parseRequestedCatalogCount('Ada berapa dokumen Peraturan Gubernur di katalog? Sebutkan lima contoh terbaru.')).toBe(5);
    expect(parseRequestedCatalogCount('Berikan 5 contoh Peraturan Gubernur terbaru di katalog.')).toBe(5);
    expect(parseRequestedCatalogCount('Tampilkan dua belas dokumen terbaru')).toBe(12);
    expect(parseRequestedCatalogCount('Ada berapa dokumen di katalog?')).toBeNull();

    // A2/V3 targeted prior excerpt pulls confidentiality paragraph past char 900
    const longPrior = `${'A'.repeat(1200)}\n\nBAB VII Kerahasiaan Data: Pasal 21 ayat (1) mewajibkan pejabat menjaga kerahasiaan data Wajib Pajak.`;
    const excerpt = extractRelevantPriorExcerpt(
      longPrior,
      'Tolong jelaskan lebih rinci terutama kerahasiaan datanya',
      400,
    );
    expect(excerpt).toContain('Pasal 21');
    expect(excerpt.toLowerCase()).toContain('kerahasiaan');

    // A1/P1 closing & repeal scoring when explicitly requested vs free summary (V7)
    const closingText = 'Pasal 23 Peraturan Gubernur ini mulai berlaku pada tanggal diundangkan.';
    expect(scoreSectionSemanticImportance('Pasal 23', closingText, new Set(), true, false)).toBeLessThan(0);
    expect(scoreSectionSemanticImportance('Pasal 23', closingText, new Set(), true, true)).toBeGreaterThan(0);

    const repealWithLembaran =
      'Pasal 116 Peraturan Daerah Nomor 16 Tahun 2011 (Lembaran Daerah Tahun 2011 Nomor 16) dicabut dan dinyatakan tidak berlaku.';
    expect(scoreSectionSemanticImportance('Pasal 116', repealWithLembaran, new Set(), true, true)).toBeGreaterThan(3);

    // Structured bullet under an opening prose sentence is preserved (no visual cut-off on done),
    // while true duplicate bullets (bullet repeating bullet) are still cleanly removed.
    const openingWithBulletAndDup =
      'Peraturan Daerah Nomor 16 Tahun 2011 tentang Pajak Bumi dan Bangunan Perdesaan dan Perkotaan telah dicabut berdasarkan Peraturan Daerah Nomor 1 Tahun 2024 Pasal 116 huruf k [1].\n\n' +
      'Berikut rinciannya:\n' +
      '- Peraturan Daerah Nomor 16 Tahun 2011 tentang Pajak Bumi dan Bangunan Perdesaan dan Perkotaan telah dicabut berdasarkan Peraturan Daerah Nomor 1 Tahun 2024 Pasal 116 huruf k [1].\n' +
      '- Peraturan Daerah Nomor 16 Tahun 2011 tentang Pajak Bumi dan Bangunan Perdesaan dan Perkotaan telah dicabut berdasarkan Peraturan Daerah Nomor 1 Tahun 2024 Pasal 116 huruf k [1].';
    const remappedNoDangle = remapSequentialCitations(openingWithBulletAndDup, [
      {
        chunk_id: 'c1',
        document_id: 'd1',
        title: 'PERATURAN DAERAH Nomor 1 Tahun 2024',
        theme_code: 'PBB-P2',
        page_number: 51,
        legal_path: 'Pasal 116',
        content: 'k. Peraturan Daerah Nomor 16 Tahun 2011 dicabut dan dinyatakan tidak berlaku.',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: null,
        scores: { vector: 1, fts: 0, trgm: 0, pasal_boost: 0, passage_boost: 0, rerank_logit: null, final: 1 },
      },
    ]);
    expect(remappedNoDangle.answer).not.toMatch(/:\s*$/);
    expect(remappedNoDangle.answer).toContain('Berikut rinciannya:');
    expect((remappedNoDangle.answer.match(/^- /gm) || []).length).toBe(1);

    // Deterministic Pasal-to-Citation alignment (prevents shifted citations like A2 [8] Pasal 15 -> Pasal 18)
    const mkHit = (pasal: string, text: string): SearchHit => ({
      chunk_id: `c-${pasal}`,
      document_id: 'd-21',
      title: 'PERATURAN GUBERNUR Nomor 21 Tahun 2023',
      theme_code: 'PBB-P2',
      page_number: 8,
      legal_path: `BAB IV > Pasal ${pasal}`,
      content: `Pasal ${pasal} ${text}`,
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: null,
      scores: { vector: 1, fts: 0, trgm: 0, pasal_boost: 0, passage_boost: 0, rerank_logit: null, final: 1 },
    });
    const alignedHits = [
      mkHit('14', 'Pemeliharaan pasif dilakukan berdasarkan permohonan.'),
      mkHit('15', 'Pemeliharaan aktif dilakukan oleh Bapenda.'),
      mkHit('18', 'Pendanaan bersumber dari APBD.'),
    ];
    const shiftedAnswer =
      'Pemeliharaan aktif dilakukan oleh Bapenda [3] (Pasal 15 ayat (1)). Pendataan massal [1] (Pasal 9 ayat (2)).';
    const aligned = alignPasalCitations(shiftedAnswer, alignedHits);
    expect(aligned).toContain('[2] (Pasal 15 ayat (1))'); // rebound from [3] (Pasal 18) to [2] (Pasal 15)
    expect(aligned).not.toContain('[1] (Pasal 9'); // stripped false marker since Pasal 9 is absent

    // Indonesian affix stemmer: kerahasiaan -> rahasia matches merahasiakan
    expect(stemIndonesianToken('kerahasiaan')).toBe('rahasia');
    expect(stemIndonesianToken('merahasiakan')).toBe('rahasia');
    expect(stemIndonesianToken('pelaporan')).toBe('lapor');
    expect(stemIndonesianToken('datanya')).toBe('data');
  });
});
