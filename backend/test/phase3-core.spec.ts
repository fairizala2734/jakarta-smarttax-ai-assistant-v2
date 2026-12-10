import { describe, it, expect } from 'vitest';
import { CalculatorService } from '../src/calculator/calculator.service';
import { remapSequentialCitations } from '../src/chat/citation.util';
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
import { computeTitleTopicOverlap, SearchHit } from '../src/retrieval/hybrid-search.service';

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
});
