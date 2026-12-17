import { describe, it, expect } from 'vitest';
import { normalizeOcrForDisplay } from '../src/retrieval/ocr-normalize.util';

describe('normalizeOcrForDisplay (safe corpus OCR cleanup)', () => {
  it('fixes verified percent-sign OCR typos from scanned PP/UU/Kepgub PDFs', () => {
    expect(
      normalizeOcrForDisplay(
        'bunga sebesar 17o (satu persen) per bulan dan 1007o (seratus persen) serta 207o (dua puluh persen).',
      ),
    ).toBe(
      'bunga sebesar 1% (satu persen) per bulan dan 100% (seratus persen) serta 20% (dua puluh persen).',
    );

    expect(
      normalizeOcrForDisplay(
        'imbalan bunga sebesar O,6Vo (nol koma enam persen), 0,6%o (nol koma enam persen), l,8o/o, 16,2%o, 7,50/0, 2Oo/o.',
      ),
    ).toBe(
      'imbalan bunga sebesar 0,6% (nol koma enam persen), 0,6% (nol koma enam persen), 1,8%, 16,2%, 7,5%, 20%.',
    );
  });

  it('fixes verified split/garbled Indonesian tax terms', () => {
    expect(
      normalizeOcrForDisplay(
        "Besaran PBB -P2 setelah dikurangi NJO PTKP dalam SPPI' tahun 2024, S TPD, SPIPD, Surat Peinberitahuan, surat per mohonan, Nilai Ju al, dalam ha1 ini BANGUI}JAN, batas Rp2.000.OOO.000,00 dan Rp650.000.OOO,00.",
      ),
    ).toBe(
      'Besaran PBB-P2 setelah dikurangi NJOPTKP dalam SPPT tahun 2024, STPD, SPTPD, Surat Pemberitahuan, surat permohonan, Nilai Jual, dalam hal ini BANGUNAN, batas Rp2.000.000.000,00 dan Rp650.000.000,00.',
    );
  });

  it('fixes Wave 1A PP 35/2023 OCR artifacts (SPPI, ayat (l), (41, double-space Pasal) without touching valid terms', () => {
    expect(
      normalizeOcrForDisplay(
        'Pasal  89 ayat (l) Keberatan atas SPPI dikirim dalam 3 bulan sejak tanggal pengiriman SPPI.\n(41 Wajib Pajak dapat mengajukan keberatan atas SPPI.',
      ),
    ).toBe(
      'Pasal 89 ayat (1) Keberatan atas SPPT dikirim dalam 3 bulan sejak tanggal pengiriman SPPT.\n(4) Wajib Pajak dapat mengajukan keberatan atas SPPT.',
    );
    // Negative guard: unrelated non-tax text with SPPI is not blindly altered
    expect(normalizeOcrForDisplay('SPPI adalah singkatan organisasi non-perpajakan.')).toBe(
      'SPPI adalah singkatan organisasi non-perpajakan.',
    );
  });

  it('never alters valid numbers, legal citations, or clean Indonesian text', () => {
    const clean =
      'Pasal 34 ayat (1) Peraturan Daerah Nomor 1 Tahun 2024: Tarif PBB-P2 ditetapkan sebesar 0,5% (nol koma lima persen) dari NJOPKP Rp 1.740.000.000 dengan NJOPTKP Rp 60.000.000, NJKP 40% hunian / 60% selain hunian, dan denda maksimal 24 bulan (Nomor 207 Tahun 2020).';
    expect(normalizeOcrForDisplay(clean)).toBe(clean);
  });
});
