import { describe, it, expect } from 'vitest';
import {
  extractRegulationKeys,
  matchLegalRelations,
  matchServicesAndForms,
} from '../src/retrieval/structured-context.service';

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
});
