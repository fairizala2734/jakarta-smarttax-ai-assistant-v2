import { describe, expect, it } from 'vitest';
import { expandTaxQuery } from '../src/retrieval/legal-parser';
import {
  isInDocumentSubstantiveCountQuery,
  isNonCatalogSubstantiveQuery,
  isTrulyAmbiguousClarifyQuery,
  shouldBypassSocialOrMetaForCorpusQuery,
  WHOLE_DOC_ANAPHORIC_SUMMARY_RE,
} from '../src/chat/chat.service';
import {
  detectInDocumentFocusIntent,
  isDocumentReferenceOrConfirmationQuery,
  SectionChunkLike,
  selectFocusedSectionHits,
  selectSiblingCollectionHits,
} from '../src/retrieval/section-expansion.util';

function makeDocChunk(
  idx: number,
  legalPath: string,
  content: string,
  chapterLabel = 'BAB III',
): SectionChunkLike {
  return {
    chunk_id: `chunk-${idx}`,
    document_id: 'doc-roadmap-1',
    chunk_index: idx,
    title:
      'KEPUTUSAN KEPALA BADAN PENDAPATAN DAERAH Nomor 234 Tahun 2026 - ROAD MAP PEMBENTUKAN, PEMELIHARAAN, DAN PENINGKATAN KUALITAS DATA PAJAK DAERAH BERBASIS GEOSPASIAL TAHUN 2025-2029',
    page_number: 40 + idx,
    legal_path: legalPath,
    chapter_label: chapterLabel,
    content,
  };
}

describe('Whole-Document Section & Sub-Topic Retrieval', () => {
  describe('JST abbreviation expansion & catalog guard', () => {
    it('expands "jst" to "Jakarta SmartTax" in expandTaxQuery', () => {
      const expanded = expandTaxQuery('modul jst');
      expect(expanded).toContain('Jakarta SmartTax');
    });

    it('prevents social_or_meta and clarify from hijacking corpus/module/roadmap queries', () => {
      expect(shouldBypassSocialOrMetaForCorpusQuery('modul jst')).toBe(true);
      expect(
        shouldBypassSocialOrMetaForCorpusQuery('modul-modul yang ada di platform jakarta smarttax'),
      ).toBe(true);
      expect(shouldBypassSocialOrMetaForCorpusQuery('jelaskan isi dokumen roadmap')).toBe(true);
      expect(shouldBypassSocialOrMetaForCorpusQuery('coba jelaskan ke-11 modul tersebut')).toBe(true);
      expect(shouldBypassSocialOrMetaForCorpusQuery('halo selamat pagi')).toBe(false);
      expect(shouldBypassSocialOrMetaForCorpusQuery('terima kasih')).toBe(false);

      expect(
        shouldBypassSocialOrMetaForCorpusQuery(
          'semua yang kamu sebutin dari awal hingga akhir ini membahas tentang dokumen apa?',
        ),
      ).toBe(true);
      expect(
        isDocumentReferenceOrConfirmationQuery(
          'semua yang kamu sebutin dari awal hingga akhir ini membahas tentang dokumen apa?',
        ),
      ).toBe(true);
      expect(WHOLE_DOC_ANAPHORIC_SUMMARY_RE.test('coba ringkaskan isi dokumen tersebut')).toBe(true);
      expect(WHOLE_DOC_ANAPHORIC_SUMMARY_RE.test('coba apa aja detail isi dokumen tersebut')).toBe(true);
      expect(WHOLE_DOC_ANAPHORIC_SUMMARY_RE.test('coba jelasin detailnya isi dokumen tersebut')).toBe(true);
      expect(WHOLE_DOC_ANAPHORIC_SUMMARY_RE.test('jelasin keseluruhan dokumen tersebut dong')).toBe(true);

      expect(isTrulyAmbiguousClarifyQuery('modul jst')).toBe(false);
      expect(isTrulyAmbiguousClarifyQuery('pbb')).toBe(true);
    });

    it('blocks in-document component count queries from document_catalog while keeping regulation counts', () => {
      expect(
        isInDocumentSubstantiveCountQuery(
          'coba kasih tau aku dulu ada berapa modul di platform jakarta smarttax',
        ),
      ).toBe(true);
      expect(
        isNonCatalogSubstantiveQuery('berapa tahapan kegiatan yang diatur di dokumen ini'),
      ).toBe(true);
      expect(
        isInDocumentSubstantiveCountQuery('ada berapa dokumen pergub di database'),
      ).toBe(false);
      expect(
        isNonCatalogSubstantiveQuery('ada berapa regulasi pbb-p2 terbaru'),
      ).toBe(false);
    });
  });

  describe('detectInDocumentFocusIntent', () => {
    const sampleRerankHits: SectionChunkLike[] = [
      makeDocChunk(1, 'BAB III > 2.2 Pengembangan Platform Jakarta SmartTax', 'Platform ini memiliki beberapa modul utama.'),
      makeDocChunk(2, 'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa', 'Modul SmartHR mengelola SDM penyedia jasa.'),
      makeDocChunk(3, 'BAB III > 2.9 Pengembangan Modul SmartJakPotTax', 'Modul SmartJakPotTax menghitung potensi pajak.'),
    ];

    it('detects focused_section for specific entity/module queries (prevents overview hijack)', () => {
      const intent = detectInDocumentFocusIntent('jelasin modul smarthr', sampleRerankHits);
      expect(intent?.mode).toBe('focused_section');
      if (intent?.mode === 'focused_section') {
        expect(intent.anchorLegalPath).toContain('2.3 Pengembangan Modul SmartHR');
      }
    });

    it('detects sibling_collection for plural/collection and platform queries', () => {
      const q1 = detectInDocumentFocusIntent(
        'coba kasih tau aku dulu ada berapa modul di platform jakarta smarttax',
        sampleRerankHits,
      );
      expect(q1?.mode).toBe('sibling_collection');

      const q2 = detectInDocumentFocusIntent('coba jelaskan ke-11 modul tersebut', sampleRerankHits);
      expect(q2?.mode).toBe('sibling_collection');

      const q3 = detectInDocumentFocusIntent('modul jst', sampleRerankHits);
      expect(q3?.mode).toBe('sibling_collection');
    });

    it('detects document reference lookup & confirmation queries and excludes them from sibling_collection', () => {
      expect(
        isDocumentReferenceOrConfirmationQuery(
          'berarti referensi dokumennya kepkaban no234 tahun 2026 tentang roadmap ya',
        ),
      ).toBe(true);
      expect(isDocumentReferenceOrConfirmationQuery('dokumen referensi modul jst')).toBe(true);
      expect(isDocumentReferenceOrConfirmationQuery('dokumen referensinya apa')).toBe(true);
      expect(
        isDocumentReferenceOrConfirmationQuery('jelasin keseluruhan dokumen tersebut dong'),
      ).toBe(false);
      expect(
        isDocumentReferenceOrConfirmationQuery('coba jelaskan ke-11 modul tersebut'),
      ).toBe(false);

      expect(detectInDocumentFocusIntent('dokumen referensi modul jst', sampleRerankHits)).toBeNull();
      expect(
        detectInDocumentFocusIntent(
          'berarti referensi dokumennya kepkaban no234 tahun 2026 tentang roadmap ya',
          sampleRerankHits,
        ),
      ).toBeNull();
    });

    it('never triggers 1-chunk focused_section on structural words like "bab" or multi-BAB requests', () => {
      const babHits: SectionChunkLike[] = [
        makeDocChunk(1, 'BAB V > PENUTUP', 'Penutup roadmap...', 'BAB V'),
        makeDocChunk(2, 'BAB IV > MONITORING DAN EVALUASI', 'Monitoring dan evaluasi...', 'BAB IV'),
      ];
      expect(detectInDocumentFocusIntent('perinci tiap-tiap bab', babHits)).toBeNull();
      expect(
        detectInDocumentFocusIntent(
          'dokumen roadmap geospasial, jelasin detail per bab, tiap-tiap bab harus lengkap pembahasannya',
          babHits,
        ),
      ).toBeNull();
      expect(
        detectInDocumentFocusIntent(
          'maksud aku, rincikan penjelasan kamu menjadi lebih detail dan panjang tiap-tiap bab',
          babHits,
        ),
      ).toBeNull();
      expect(WHOLE_DOC_ANAPHORIC_SUMMARY_RE.test('perinci tiap-tiap bab')).toBe(true);
    });

    it('returns null for broad whole-document overview queries so overview promotion remains intact', () => {
      const intent = detectInDocumentFocusIntent(
        'jelaskan isi dokumen roadmap',
        sampleRerankHits,
      );
      expect(intent).toBeNull();
    });

    it('returns null for standard tax clause / tariff queries', () => {
      const intent = detectInDocumentFocusIntent(
        'berapa tarif PBB rumah NJOP 3 miliar sesuai Pasal 5?',
        sampleRerankHits,
      );
      expect(intent).toBeNull();
    });
  });

  describe('selectFocusedSectionHits & selectSiblingCollectionHits', () => {
    const fullDoc: SectionChunkLike[] = [
      makeDocChunk(0, 'Daftar Isi', 'Daftar isi... BAB I ... BAB III ...', 'BAB I'),
      makeDocChunk(1, 'BAB I > 1.2 Maksud dan Tujuan', 'Maksud dan tujuan dokumen...', 'BAB I'),
      makeDocChunk(2, 'BAB III > 2.2 Pengembangan Platform Jakarta SmartTax', 'Pengembangan platform inti dengan 11 modul.', 'BAB III'),
      makeDocChunk(3, 'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa', 'Paragraf 1 SmartHR: pengelolaan penyedia jasa.', 'BAB III'),
      makeDocChunk(4, 'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa', 'Paragraf 2 SmartHR: target 2026-2029 dan indikator.', 'BAB III'),
      ...Array.from({ length: 10 }, (_, i) =>
        makeDocChunk(
          5 + i,
          `BAB III > 2.${4 + i} Pengembangan Modul Fitur ${i + 2}`,
          `Deskripsi lengkap Modul Fitur ${i + 2} untuk operasional platform Jakarta SmartTax. `.repeat(12),
          'BAB III',
        ),
      ),
      makeDocChunk(20, 'BAB III > 3.1 Pemeliharaan Server', 'Infrastruktur server dan cloud.', 'BAB III'),
    ];

    it('pulls ALL chunks of 1 specific sub-section without BAB I pollution', () => {
      const res = selectFocusedSectionHits(
        fullDoc,
        'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa',
        'original',
      );
      expect(res.hits.length).toBe(1);
      expect(res.hits[0].content).toContain('Paragraf 1 SmartHR');
      expect(res.hits[0].content).toContain('Paragraf 2 SmartHR');
      expect(res.hits[0].content).not.toContain('Maksud dan tujuan');
    });

    it('collects ALL 11+ sibling module sections proportionally in natural reading order', () => {
      const intent = detectInDocumentFocusIntent(
        'coba jelaskan ke-11 modul tersebut',
        [fullDoc[2], fullDoc[3], fullDoc[6]],
      );
      expect(intent?.mode).toBe('sibling_collection');
      if (intent?.mode !== 'sibling_collection') return;

      const origRes = selectSiblingCollectionHits(fullDoc, intent, 'original');
      expect(origRes.matchedSectionTitles.length).toBe(11); // exact 11 modul (2.3..2.13), excluding 2.2 Platform container
      expect(origRes.matchedSectionTitles[0]).toContain('2.3 Pengembangan Modul SmartHR');
      expect(origRes.matchedSectionTitles[10]).toContain('2.13 Pengembangan Modul Fitur 11');
      // Never includes TOC, 2.2 Platform container, or unrelated 3.1 server section
      expect(origRes.matchedSectionTitles.some((t) => /Daftar Isi|2\.2|3\.1/.test(t))).toBe(false);

      // Lite also inherits the same collection proportionally within its tighter budget
      const liteRes = selectSiblingCollectionHits(fullDoc, intent, 'lite');
      expect(liteRes.hits.length).toBe(11);
      const liteTotalChars = liteRes.hits.reduce((sum, h) => sum + h.content.length, 0);
      expect(liteTotalChars).toBeLessThanOrEqual(6200);
    });

    it('sorts sub-sections numerically (2.3 -> 2.4 -> 2.5 -> 2.7 -> 2.9) and excludes 2.1/2.2/BAB II/1.x when querying modul', () => {
      const scatteredDoc: SectionChunkLike[] = [
        makeDocChunk(0, 'BAB II > 2.3 Tinjauan Jakarta SmartTax Tahun 2023-2024', 'Tinjauan Jakarta SmartTax lama.', 'BAB II'),
        makeDocChunk(1, 'BAB III > 3.2 Area Fokus', 'Area fokus Jakarta SmartTax.', 'BAB III'),
        // Summary table rows appearing earlier in document (p.39-41) out of order:
        makeDocChunk(2, 'BAB III > 2.9 Pengembangan Modul SmartJakPotTax', 'Tabel agenda 2.9.', 'BAB III'),
        makeDocChunk(3, 'BAB III > 2.7 Pengembangan Modul SmartValuation', 'Tabel agenda 2.7.', 'BAB III'),
        makeDocChunk(4, 'BAB III > 1.7 Pembentukan Peta Referensi ZNT', 'ZNT 267 kelurahan.', 'BAB III'),
        // Non-module siblings in 2.x (must NOT be counted as modules):
        makeDocChunk(5, 'BAB III > 2.1 Pemeliharaan Geoportal Pajak Daerah Existing', 'Geoportal Pajak Daerah berfungsi sebagai repositori peta.', 'BAB III'),
        makeDocChunk(6, 'BAB III > 2.2 Pengembangan Platform Jakarta SmartTax', 'Platform utama Jakarta SmartTax menaungi pengembangan sistem.', 'BAB III'),
        // Actual modules (2.4 has no "Modul" in heading, but opening sentence defines "Modul SmartGeoportal"):
        makeDocChunk(7, 'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa', 'Narasi 2.3 SmartHR.', 'BAB III'),
        makeDocChunk(8, 'BAB III > 2.4 Re-engineering SmartGeoportal Pajak Daerah', 'Modul SmartGeoportal Pajak Daerah berfungsi sebagai portal pemetaan tematik.', 'BAB III'),
        makeDocChunk(9, 'BAB III > 2.5 Pengembangan Modul SmartData', 'Narasi 2.5 SmartData.', 'BAB III'),
      ];

      const intent = detectInDocumentFocusIntent('berarti total modul di platform tersebut berapa', [
        scatteredDoc[2],
        scatteredDoc[6],
        scatteredDoc[7],
      ]);
      expect(intent?.mode).toBe('sibling_collection');
      if (intent?.mode !== 'sibling_collection') return;

      const res = selectSiblingCollectionHits(scatteredDoc, intent, 'original');
      expect(res.matchedSectionTitles).toEqual([
        'BAB III > 2.3 Pengembangan Modul SmartHR Penyedia Jasa',
        'BAB III > 2.4 Re-engineering SmartGeoportal Pajak Daerah',
        'BAB III > 2.5 Pengembangan Modul SmartData',
        'BAB III > 2.7 Pengembangan Modul SmartValuation',
        'BAB III > 2.9 Pengembangan Modul SmartJakPotTax',
      ]);
    });

    it('prioritizes narrative prose chunks over terse agenda table rows and emits no literal [...]', () => {
      const mixedChunks: SectionChunkLike[] = [
        makeDocChunk(
          1,
          'BAB III > 2.7 Pengembangan Modul SmartValuation',
          '| 2.7 | SmartValuation | 2025 | 2026 | 2027 | 2028 | 2029 | 5 |',
          'BAB III',
        ),
        makeDocChunk(
          2,
          'BAB III > 2.7 Pengembangan Modul SmartValuation',
          'Modul SmartValuation adalah mass valuation engine untuk mengolah Nilai Indikasi Rata-rata (NIR) per ZNT secara otomatis. '.repeat(
            15,
          ),
          'BAB III',
        ),
      ];
      const res = selectFocusedSectionHits(
        mixedChunks,
        'BAB III > 2.7 Pengembangan Modul SmartValuation',
        'lite',
      );
      expect(res.hits.length).toBe(1);
      expect(res.hits[0].content.startsWith('Modul SmartValuation adalah mass valuation engine')).toBe(true);
      expect(res.hits[0].content).not.toContain('[...]');
    });
  });
});
