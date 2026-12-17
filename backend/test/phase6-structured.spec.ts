import { describe, it, expect } from 'vitest';
import {
  buildVerifiedLegalOpening,
  detectLegalConclusionContradiction,
  extractRegulationKeys,
  extractVerifiedRelationsFromHits,
  matchLegalRelations,
  matchServicesAndForms,
} from '../src/retrieval/structured-context.service';
import { scoreProceduralDeadlineAlignment, SearchHit } from '../src/retrieval/hybrid-search.service';

describe('Fase 6 Structured-Aware RAG (StructuredContextService)', () => {
  it('extracts normalized regulation keys from Indonesian legal citations', () => {
    const keys = extractRegulationKeys(
      'Bandingkan Peraturan Gubernur Nomor 263 Tahun 2015 dengan Pergub 2/2026 dan Perda 1/2024',
    );
    expect(Array.from(keys)).toEqual(
      expect.arrayContaining(['pergub:263:2015', 'pergub:2:2026', 'perda:1:2024']),
    );
  });

  it('matches revoked/amended regulations from query or retrieved hit titles', () => {
    const relations = [
      {
        source_title: 'PERATURAN GUBERNUR Nomor 2 Tahun 2026 - PENILAIAN PAJAK BUMI DAN BANGUNAN PERDESAAN DAN PERKOTAAN',
        target_regulation: 'Peraturan Gubernur Nomor 263 Tahun 2015',
        relation: 'dicabut',
        page: 10,
      },
      {
        source_title: 'PERATURAN DAERAH Nomor 1 Tahun 2024 - PAJAK DAERAH DAN RETRIBUSI DAERAH',
        target_regulation: 'Peraturan Daerah Nomor 3 Tahun 2012',
        relation: 'dicabut',
        page: 51,
      },
    ];

    const notes = matchLegalRelations(
      'Bagaimana ketentuan penilaian PBB menurut Pergub 263/2015?',
      [],
      relations,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/telah dicabut/i);
    expect(notes[0]).toContain('PERATURAN GUBERNUR Nomor 2 Tahun 2026');
    expect(notes[0]).toContain('hlm. 10');

    // Amendment direction clarity: source amends target, never inverted
    const amendNotes = matchLegalRelations(
      'Apakah Kepgub 857 Tahun 2025 pernah diubah?',
      [],
      [
        {
          source_title: 'KEPUTUSAN GUBERNUR Nomor 458 Tahun 2026 - PERUBAHAN ATAS KEPUTUSAN GUBERNUR NOMOR 857 TAHUN 2025',
          target_regulation: 'KEPUTUSAN GUBERNUR NOMOR 857 TAHUN 2025',
          relation: 'mengubah',
          page: 1,
        },
      ],
    );
    expect(amendNotes).toHaveLength(1);
    expect(amendNotes[0]).toContain('KEPUTUSAN GUBERNUR NOMOR 857 TAHUN 2025 TELAH DIUBAH oleh KEPUTUSAN GUBERNUR Nomor 458 Tahun 2026');

    // Amendment notes must NOT leak onto unrelated queries just because Kepgub 857/2025 appeared in hitTitles
    const unrelatedAmend = matchLegalRelations(
      'Kalau telat bayar SPPT PBB-P2 di Jakarta dendanya berapa persen per bulan?',
      ['KEPUTUSAN GUBERNUR Nomor 857 Tahun 2025 - KRITERIA PEMBERIAN PENGURANGAN'],
      [
        {
          source_title: 'KEPUTUSAN GUBERNUR Nomor 458 Tahun 2026 - PERUBAHAN ATAS KEPUTUSAN GUBERNUR NOMOR 857 TAHUN 2025',
          target_regulation: 'KEPUTUSAN GUBERNUR NOMOR 857 TAHUN 2025',
          relation: 'mengubah',
          page: 1,
        },
      ],
    );
    expect(unrelatedAmend).toHaveLength(0);

    const unrelated = matchLegalRelations('Berapa tarif PBB-P2?', ['PERATURAN DAERAH Nomor 1 Tahun 2024'], relations);
    expect(unrelated).toHaveLength(0);

    // Hierarchy guard: Kepgub must NEVER be reported as amending/revoking Perda or PP
    const invalidHierarchy = matchLegalRelations(
      'Berapa bunga angsuran menurut Perda 1/2024?',
      ['PERATURAN DAERAH Nomor 1 Tahun 2024'],
      [
        {
          source_title: 'KEPUTUSAN GUBERNUR Nomor 371 Tahun 2026 - KERINGANAN POKOK',
          target_regulation: 'Peraturan Daerah Nomor 1 Tahun 2024',
          relation: 'diubah',
          page: 2,
        },
      ],
    );
    expect(invalidHierarchy).toHaveLength(0);
  });

  it('matches service procedures and forms only for procedural/form queries', () => {
    const services = [
      {
        service_name: 'Pendaftaran dan Pendataan PBB-P2',
        summary: 'Wajib pajak mengisi SPOP dan melampirkan fotokopi KTP serta bukti kepemilikan.',
        requirements: ['Formulir SPOP', 'Fotokopi KTP'],
      },
    ];
    const forms = [
      {
        title: 'PERATURAN GUBERNUR Nomor 202 Tahun 2012 - TATA CARA PENDAFTARAN DAN PELAPORAN SERTA PENDATAAN PBB-P2',
        year: 2012,
      },
    ];

    const hit = matchServicesAndForms(
      'Apa syarat berkas dan formulir pendaftaran pendataan PBB-P2?',
      services,
      forms,
    );
    expect(hit.serviceNotes).toHaveLength(1);
    expect(hit.formNotes).toHaveLength(1);
    expect(hit.serviceNotes[0]).toContain('Formulir SPOP');

    const nonProcedural = matchServicesAndForms('Berapa tarif PBB-P2?', services, forms);
    expect(nonProcedural.serviceNotes).toHaveLength(0);
    expect(nonProcedural.formNotes).toHaveLength(0);
  });

  it('extracts exact lettered repeal relations (huruf k vs l), conditional transitional clauses, and catches contradictions', () => {
    const repealHit: SearchHit = {
      chunk_id: 'c-116',
      document_id: 'd-1',
      title: 'PERATURAN DAERAH Nomor 1 Tahun 2024 - PAJAK DAERAH DAN RETRIBUSI DAERAH',
      theme_code: 'PBB-P2',
      page_number: 51,
      legal_path: 'Pasal  116',
      content:
        'Pada saat Peraturan Daerah ini mulai berlaku:\n' +
        'k. Peraturan Daerah Nomor 16 Tahun 2011 tentang Pajak Bumi dan Bangunan Perdesaan dan Perkotaan;\n' +
        'l. Peraturan Daerah Nomor 3 Tahun 2012 tentang Retribusi Daerah;\n' +
        'dicabut dan dinyatakan tidak berlaku.',
      source_url: null,
      pdf_url: null,
      portal_label: null,
      pdf_mode: null,
      legal_status: null,
      scores: { final: 1, vector: 1, fts: 1, trgm: 0, pasal_boost: 0, passage_boost: 0, rerank_logit: null },
    };

    const relB1 = extractVerifiedRelationsFromHits(
      'Apakah Perda DKI Jakarta Nomor 16 Tahun 2011 tentang PBB-P2 masih berlaku?',
      [repealHit],
    );
    expect(relB1).toHaveLength(1);
    expect(relB1[0].item_letter).toBe('k');
    expect(relB1[0].source_pasal).toBe('Pasal 116');
    expect(relB1[0].action).toBe('repealed_full');
    expect(buildVerifiedLegalOpening(relB1)).toContain('huruf k [1]');
    expect(
      detectLegalConclusionContradiction(
        'Perda DKI Jakarta Nomor 16 Tahun 2011 tidak dicabut dan masih berlaku.',
        relB1,
      ),
    ).toBe(true);
    expect(
      detectLegalConclusionContradiction(
        'Perda DKI Jakarta Nomor 16 Tahun 2011 telah dicabut oleh Pasal 116 huruf k Perda 1/2024.',
        relB1,
      ),
    ).toBe(false);

    // V5: letter-to-regulation misattribution (attributing Perda 3/2012 to huruf k)
    expect(
      detectLegalConclusionContradiction(
        'Dalam Pasal 116 huruf k, Perda 16 Tahun 2011 dan Perda 3 Tahun 2012 dicabut.',
        relB1,
      ),
    ).toBe(true);

    // Conditional transitional clause must NOT be marked repealed_full
    const transHit: SearchHit = {
      ...repealHit,
      chunk_id: 'c-117',
      legal_path: 'Pasal 117',
      content:
        'Peraturan pelaksanaan dari Peraturan Daerah Nomor 16 Tahun 2011 masih tetap berlaku sepanjang tidak bertentangan dengan Peraturan Daerah ini.',
    };
    const relTrans = extractVerifiedRelationsFromHits(
      'Apakah peraturan pelaksanaan Perda 16 Tahun 2011 masih berlaku?',
      [transHit],
    );
    expect(relTrans).toHaveLength(1);
    expect(relTrans[0].action).toBe('transitional_conditional');
  });

  it('disambiguates procedural objection filing deadline (3 months) from post-decision payment (1 month)', () => {
    const filingChunk =
      'Pasal 89 ayat (3) Keberatan harus diajukan dalam jangka waktu 3 (tiga) bulan sejak tanggal pengiriman SPPI, kecuali apabila Wajib Pajak dapat menunjukkan bahwa jangka waktu tersebut tidak dapat dipenuhi karena keadaan kahar.';
    const paymentChunk =
      'Pasal 5 ayat (7) Jumlah pajak yang masih harus dibayar berdasarkan Keputusan Keberatan harus dilunasi paling lama 1 (satu) bulan sejak tanggal penerbitan Keputusan Keberatan.';

    const qFiling = 'Bagaimana cara mengajukan keberatan kalau nilai SPPT PBB-P2 saya keliru? Jelaskan batas waktu dan syaratnya.';
    expect(scoreProceduralDeadlineAlignment(qFiling, filingChunk, 'PERATURAN PEMERINTAH Nomor 35 Tahun 2023')).toBeGreaterThan(3);
    expect(scoreProceduralDeadlineAlignment(qFiling, paymentChunk, 'PERATURAN GUBERNUR Nomor 115 Tahun 2017')).toBeLessThan(0);

    const qPayment = 'Berapa lama batas waktu pelunasan pajak setelah terbit keputusan keberatan?';
    expect(scoreProceduralDeadlineAlignment(qPayment, paymentChunk, 'PERATURAN GUBERNUR Nomor 115 Tahun 2017')).toBeGreaterThan(3);
    expect(scoreProceduralDeadlineAlignment(qPayment, filingChunk, 'PERATURAN PEMERINTAH Nomor 35 Tahun 2023')).toBeLessThan(0);
  });
});
