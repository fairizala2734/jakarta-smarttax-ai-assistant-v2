import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  chunkDocumentPagesWithKmParity,
  classifyChunkTopicTags,
  DirectSourceIngestionService,
  inferDocumentTitle,
} from '../src/knowledge/direct-source-ingestion.service';

describe('DirectSourceIngestionService (KM-Parity Direct PDF & Excel/CSV)', () => {
  it('infers official Indonesian regulation title from first page header', () => {
    const firstPage = [
      'PEMERINTAH PROVINSI DAERAH KHUSUS IBUKOTA JAKARTA',
      'BADAN PENDAPATAN DAERAH',
      'KEPUTUSAN KEPALA BADAN PENDAPATAN DAERAH',
      'PROVINSI DAERAH KHUSUS IBUKOTA JAKARTA',
      'NOMOR 234 TAHUN 2026',
      'TENTANG',
      'ROAD MAP PEMBENTUKAN, PEMELIHARAAN, DAN PENINGKATAN KUALITAS DATA PAJAK DAERAH BERBASIS GEOSPASIAL TAHUN 2025-2029',
      'DENGAN RAHMAT TUHAN YANG MAHA ESA',
    ].join('\n');

    const title = inferDocumentTitle('KepKaban_No_234_Tahun_2026_Road_Map-2025-2029.pdf', firstPage);
    expect(title).toMatch(/KEPUTUSAN KEPALA BADAN PENDAPATAN DAERAH/i);
    expect(title).toMatch(/NOMOR 234 TAHUN 2026/i);
    expect(title).toMatch(/ROAD MAP/i);
  });

  it('chunks multi-page internal document with KM-parity hierarchy (Diktum, BAB, Sub-bab, Pasal)', () => {
    const pages = [
      {
        pageNumber: 1,
        text: [
          'KEPUTUSAN KEPALA BADAN PENDAPATAN DAERAH NOMOR 234 TAHUN 2026',
          'KESATU',
          'Menetapkan Road Map Pembentukan, Pemeliharaan, dan Peningkatan Kualitas Data Pajak Daerah Berbasis Geospasial Tahun 2025-2029 sebagaimana tercantum dalam Lampiran.',
          'KEDUA',
          'Keputusan Kepala Badan ini mulai berlaku pada tanggal ditetapkan dan menjadi acuan unit kerja Bapenda dalam pemutakhiran data objek PBB-P2 dan pajak daerah lainnya.',
        ].join('\n'),
      },
      {
        pageNumber: 5,
        text: [
          'LAMPIRAN',
          'BAB I',
          'PENDAHULUAN',
          '1.1 Latar Belakang',
          'Pembentukan dan pemeliharaan basis data pajak daerah berbasis geospasial sangat penting untuk meningkatkan akurasi objek PBB-P2, BPHTB, dan Reklame di Provinsi DKI Jakarta.',
          '1.2 Maksud dan Tujuan',
          'Mewujudkan integrasi peta bidang tanah, NOP PBB-P2, dan sistem informasi geospasial pajak daerah secara berkelanjutan selama periode 2025 sampai dengan 2029.',
        ].join('\n'),
      },
      {
        pageNumber: 20,
        text: [
          'BAB III',
          'STRATEGI DAN TAHAPAN PELAKSANAAN',
          '3.1 Tahapan Tahun 2025-2026',
          'Fokus pada konsolidasi data spasial PBB-P2, validasi NJOP dan zona nilai tanah, serta integrasi peta blok dengan sistem e-SPPT.',
          'Pasal 12',
          'Setiap unit pelaksana teknis wajib melaporkan pemutakhiran basis data spasial secara berkala setiap triwulan kepada Kepala Badan.',
        ].join('\n'),
      },
    ];

    const chunks = chunkDocumentPagesWithKmParity(
      pages,
      'Keputusan Kepala Bapenda Nomor 234 Tahun 2026 tentang Road Map Geospasial',
      'PBB-P2',
    );

    expect(chunks.length).toBeGreaterThanOrEqual(3);

    // Check Diktum hierarchy
    const diktumChunk = chunks.find((c) => c.kmLegalPath.some((p) => p.type === 'diktum'));
    expect(diktumChunk).toBeDefined();
    expect(diktumChunk?.pageNumber).toBe(1);

    // Check BAB I + sub-section 1.1 hierarchy
    const bab1Chunk = chunks.find(
      (c) =>
        c.kmLegalPath.some((p) => p.type === 'chapter' && /BAB I\b/i.test(p.label)) &&
        c.content.includes('Latar Belakang'),
    );
    expect(bab1Chunk).toBeDefined();
    expect(bab1Chunk?.pageNumber).toBe(5);
    expect(bab1Chunk?.topicTags).toContain('pbb_p2');
    expect(bab1Chunk?.topicTags).toContain('bphtb');
    expect(bab1Chunk?.isPrimaryDomain).toBe(true);

    // Check BAB III + Pasal 12 hierarchy
    const pasalChunk = chunks.find((c) =>
      c.kmLegalPath.some((p) => p.type === 'article' && /Pasal 12\b/i.test(p.label)),
    );
    expect(pasalChunk).toBeDefined();
    expect(pasalChunk?.kmLegalPath.some((p) => p.type === 'chapter' && /BAB III\b/i.test(p.label))).toBe(true);
    expect(pasalChunk?.legalPath).toMatch(/BAB III/i);
    expect(pasalChunk?.legalPath).toMatch(/Pasal 12/i);
  });

  it('classifies topic tags deterministically for primary and cross-tax chunks', () => {
    const crossTax = classifyChunkTopicTags(
      'Integrasi peta objek PBB-P2 dengan data reklame dan pajak air tanah.',
      'PBB-P2',
    );
    expect(crossTax.topicTags).toContain('pbb_p2');
    expect(crossTax.topicTags).toContain('reklame');
    expect(crossTax.topicTags).toContain('pat');
    expect(crossTax.isPrimaryDomain).toBe(true);

    const nonPrimary = classifyChunkTopicTags(
      'Ketentuan khusus penyelenggaraan reklame papan dan megatron di jalan protokol.',
      'PBB-P2',
    );
    expect(nonPrimary.topicTags).toContain('reklame');
    expect(nonPrimary.isPrimaryDomain).toBe(false);
  });

  it('rejects invalid PDF header and legacy .xls files with BadRequestException', async () => {
    const svc = new DirectSourceIngestionService({} as never);

    await expect(
      svc.ingestPdf(Buffer.from('not a pdf'), 'fake.pdf', 'PBB-P2', 'Unit Pengujian'),
    ).rejects.toThrow(BadRequestException);

    await expect(
      svc.ingestExcelOrCsv(Buffer.from('dummy'), 'legacy.xls', 'PBB-P2', 'Unit Pengujian'),
    ).rejects.toThrow(BadRequestException);
  });

  it('isolates TOC pages and preserves exact per-page numbers & table headers across multi-page sections', () => {
    const pages = [
      {
        pageNumber: 7,
        text: [
          'DAFTAR ISI',
          'BAB I PENDAHULUAN 1',
          'BAB III AGENDA PEMBENTUKAN, PEMELIHARAAN, DAN PENINGKATAN KUALITAS DATA',
          'PAJAK DAERAH BERBASIS GEOSPASIAL 19',
          'BAB IV MONITORING DAN EVALUASI 66',
        ].join('\n'),
      },
      {
        pageNumber: 39,
        text: [
          'BAB III AGENDA ROAD MAP',
          'No Kegiatan Indikator Kinerja Tahun Target Penanggung Jawab',
          'Awal Akhir 2025 2026 2027 2028 2029',
          '2.2 Pengembangan Platform Jakarta SmartTax Jumlah modul yang dikembangkan 2026 2029 - 1 2 3 5 Bidang Perencanaan dan Pengembangan',
          ' '.repeat(10) + 'Detail kegiatan pengembangan modul geospasial dan integrasi data pajak daerah lintas bidang Bapenda DKI Jakarta. '.repeat(4),
        ].join('\n'),
      },
      {
        pageNumber: 80,
        text: [
          'Lampiran 1 Pemetaan Permasalahan dan Harapan',
          'No Dimensi Tema Permasalahan Harapan Referensi',
          'PBB-P2 1.1 Belum optimalnya pemetaan bidang tanah di wilayah Jakarta Pusat secara menyeluruh. '.repeat(5),
        ].join('\n'),
      },
      {
        pageNumber: 82,
        text: [
          'PBB-P2 1.20 Pemetaan jalan kecil atau gang pada peta bidang PBB-P2 serta integrasi bidang PBB-P2 dengan objek pajak daerah lainnya. '.repeat(4),
        ].join('\n'),
      },
      {
        pageNumber: 84,
        text: [
          'Pajak Reklame 1.36 Pendataan dan pemetaan menyeluruh Pajak Reklame di seluruh wilayah Provinsi DKI Jakarta. '.repeat(4),
        ].join('\n'),
      },
    ];

    const chunks = chunkDocumentPagesWithKmParity(
      pages,
      'Keputusan Kepala Bapenda Nomor 234 Tahun 2026',
      'PBB-P2',
    );

    // Page 7 TOC must be isolated as Daftar Isi and NEVER tagged as chapter BAB III
    const tocChunks = chunks.filter((c) => c.pageNumber === 7);
    expect(tocChunks.length).toBe(1);
    expect(tocChunks[0].legalPath).toBe('Daftar Isi');
    expect(tocChunks[0].kmLegalPath.some((p) => p.type === 'chapter')).toBe(false);

    // Lampiran items on page 82 and 84 must carry exact pageNumber 82 and 84 (NOT 80!)
    const p82 = chunks.find((c) => c.content.includes('Pemetaan jalan kecil atau gang'));
    const p84 = chunks.find((c) => c.content.includes('Pendataan dan pemetaan menyeluruh Pajak Reklame'));
    expect(p82?.pageNumber).toBe(82);
    expect(p84?.pageNumber).toBe(84);
    expect(p82?.legalPath).toMatch(/^Lampiran 1/i);
    expect(p84?.legalPath).toMatch(/^Lampiran 1/i);
  });
});
