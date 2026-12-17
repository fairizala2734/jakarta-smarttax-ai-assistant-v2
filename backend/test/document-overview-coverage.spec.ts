import { describe, expect, it } from 'vitest';
import {
  detectDominantOverviewDocument,
  extractFocusedCrossPageExcerpt,
  extractSameDocFocusPhrases,
  formatAlignedTableRows,
  formatOtherTopicLabels,
  isNarrowLookupQuery,
  mergeRerankAnchorsWithOverview,
  mergeSectionChunksWithCoverage,
  scoreSectionSemanticImportance,
  SearchHit,
  selectStratifiedSummaryHits,
} from '../src/retrieval/hybrid-search.service';

function makeChunk(partial: Partial<SearchHit> & { chunk_index: number; content: string }): SearchHit {
  return {
    chunk_id: `chunk-${partial.chunk_index}`,
    document_id: partial.document_id ?? 'doc-policy-1',
    chunk_index: partial.chunk_index,
    title:
      partial.title ??
      'KEPUTUSAN KEPALA BADAN PENDAPATAN DAERAH Nomor 999 Tahun 2026 - RENCANA STRATEGIS DATA PAJAK DAERAH 2025-2029',
    theme_code: partial.theme_code ?? 'PBB-P2',
    page_number: partial.page_number ?? partial.chunk_index + 1,
    legal_path: partial.legal_path ?? `Bagian ${partial.chunk_index + 1}`,
    chapter_label: partial.chapter_label ?? null,
    content: partial.content,
    source_url: null,
    pdf_url: null,
    portal_label: 'Direct Upload',
    pdf_mode: 'direct_pdf',
    legal_status: 'active',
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
}

describe('Iterasi 1 — mergeSectionChunksWithCoverage (row-aware + table header preservation)', () => {
  it('returns joined text unchanged when total length fits within maxChars', () => {
    const out = mergeSectionChunksWithCoverage(['Baris pertama.', 'Baris kedua.'], 200);
    expect(out).toBe('Baris pertama.\nBaris kedua.');
  });

  it('preserves table column header and complete rows across head, middle, and tail segments', () => {
    const header = '| No | Area Fokus | Kegiatan | Indikator Kinerja | Target 2025-2029 | Penanggung Jawab |';
    const sep = '|---|---|---|---|---|---|';
    const rows = [
      '| 1 | Data | Pemutakhiran peta objek pajak | Persentase cakupan peta | 2025: 60%, 2029: 100% | Bidang Data |',
      '| 2 | Data | Integrasi basis data spasial | Jumlah dataset terintegrasi | 2026: 10 dataset | Bidang Data |',
      '| 3 | Sistem Informasi | Pengembangan portal analitik | Frekuensi rilis fitur | 12 kali per tahun | Pusdatin |',
      '| 4 | Sistem Informasi | Integrasi API lintas perangkat | Jumlah koneksi API aktif | 8 instansi | Pusdatin |',
      '| 5 | Infrastruktur TI | Penguatan kapasitas server cloud | Ketersediaan layanan SLA | 99,5% per tahun | Bidang Infrastruktur |',
      '| 6 | Infrastruktur TI | Cadangan pemulihan bencana | Uji DRC tahunan | 2 kali per tahun | Bidang Infrastruktur |',
      '| 7 | Tata Kelola | Penyusunan SOP keamanan data | Dokumen SOP disahkan | 4 SOP utama | Sekretariat |',
      '| 8 | Tata Kelola | Peningkatan kapasitas SDM teknis | Jumlah pegawai tersertifikasi | 50 pegawai | Sekretariat |',
    ];
    const chunk1 = [header, sep, rows[0], rows[1], rows[2]].join('\n');
    const chunk2 = [rows[3], rows[4], rows[5]].join('\n');
    const chunk3 = [rows[6], rows[7]].join('\n');

    const merged = mergeSectionChunksWithCoverage([chunk1, chunk2, chunk3], 780);

    // Must contain head, middle, and tail markers with header repeated on sampled blocks
    expect(merged).toContain(header);
    expect(merged).toContain('[...]');
    const headerOccurrences = merged.split(header).length - 1;
    expect(headerOccurrences).toBeGreaterThanOrEqual(2);

    // Must include rows from start, middle (Infrastruktur TI), and end (Tata Kelola)
    expect(merged).toContain('Pemutakhiran peta objek pajak');
    expect(merged).toContain('Infrastruktur TI');
    expect(merged).toContain('Peningkatan kapasitas SDM teknis');

    // Row-aware: every markdown table row in output must be complete (starts and ends with "|")
    const tableLines = merged.split('\n').filter((l) => l.startsWith('|'));
    expect(tableLines.length).toBeGreaterThanOrEqual(5);
    for (const line of tableLines) {
      expect(line.endsWith('|')).toBe(true);
    }
  });

  it('preserves closing operative repeal clause on long multi-chunk articles', () => {
    const chunk1 =
      'Pasal 116\nPada saat Peraturan Daerah ini mulai berlaku:\n' +
      Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(97 + i)}. Peraturan Daerah Nomor ${i + 1} Tahun 2010 tentang Pajak Daerah;`).join('\n');
    const chunk2 =
      'm. Peraturan Daerah Nomor 16 Tahun 2011 tentang Pajak Bumi dan Bangunan Perdesaan dan Perkotaan;\ndicabut dan dinyatakan tidak berlaku.';

    const merged = mergeSectionChunksWithCoverage([chunk1, chunk2], 650);
    expect(merged).toContain('Pasal 116');
    expect(merged).toContain('dicabut dan dinyatakan tidak berlaku.');
  });
});

describe('Iterasi 1 — selectStratifiedSummaryHits (cross-BAB, intra-BAB pillars, Diktum/table, GPU & Lite)', () => {
  const multiPillarDoc: SearchHit[] = [
    makeChunk({
      chunk_index: 0,
      legal_path: 'Daftar Isi',
      content: 'DAFTAR ISI\nBAB I PENDAHULUAN 1\nBAB II KONDISI SAAT INI 10\nBAB III RENCANA AKSI 20\nBAB IV EVALUASI 60',
    }),
    makeChunk({
      chunk_index: 1,
      legal_path: 'Menimbang',
      content: 'Menimbang: bahwa untuk melaksanakan ketentuan Peraturan Gubernur Nomor 21 Tahun 2023 perlu menetapkan keputusan.',
    }),
    makeChunk({
      chunk_index: 2,
      legal_path: 'Diktum KESATU',
      content:
        'KESATU: Menetapkan dokumen Rencana Strategis Pembentukan dan Pemeliharaan Data Pajak Daerah Tahun 2025-2029 sebagai pedoman pelaksanaan.',
    }),
    makeChunk({
      chunk_index: 3,
      chapter_label: 'BAB I',
      legal_path: 'BAB I > 1.1 Maksud dan Tujuan',
      content:
        'BAB I PENDAHULUAN. Maksud dan tujuan penyusunan dokumen periode 2025-2029 meliputi empat lingkup prioritas peningkatan kualitas data pajak daerah berbasis spasial.',
    }),
    makeChunk({
      chunk_index: 4,
      chapter_label: 'BAB II',
      legal_path: 'BAB II > 2.1 Kondisi Eksisting',
      content:
        'BAB II KONDISI EKSISTING. Penyelenggaraan integrasi data objek pajak saat ini memerlukan pemutakhiran berkala dan tata cara pemeliharaan lintas unit.',
    }),
    // BAB III has 4 parallel focus areas; first 2 are dense with core summary keywords, last 2 are sparser
    makeChunk({
      chunk_index: 5,
      chapter_label: 'BAB III',
      legal_path: 'BAB III > 3.1 Area Fokus Data',
      content:
        '3.1 Area Fokus Data. Pembentukan, pemeliharaan, dan pengintegrasian data pajak daerah PBB-P2 dengan mekanisme pemutakhiran NJOP dan pendataan objek pajak setiap tahun.',
    }),
    makeChunk({
      chunk_index: 6,
      chapter_label: 'BAB III',
      legal_path: 'BAB III > 3.2 Area Fokus Sistem Informasi',
      content:
        '3.2 Area Fokus Sistem Informasi. Penyelenggaraan integrasi sistem informasi geoportal pajak daerah dengan pemeliharaan aplikasi 12 kali per tahun dan penetapan standar API.',
    }),
    makeChunk({
      chunk_index: 7,
      chapter_label: 'BAB III',
      legal_path: 'BAB III > 3.3 Area Fokus Infrastruktur TI',
      content:
        '3.3 Area Fokus Infrastruktur TI. Penguatan kapasitas pusat data, jaringan backbone, keamanan siber, dan pemulihan bencana untuk mendukung operasional jangka menengah.',
    }),
    makeChunk({
      chunk_index: 8,
      chapter_label: 'BAB III',
      legal_path: 'BAB III > 3.4 Area Fokus Tata Kelola',
      content:
        '3.4 Area Fokus Tata Kelola. Penguatan struktur koordinasi kelembagaan, SOP operasional, serta peningkatan kompetensi sumber daya manusia pelaksana. Indikator Kinerja dan Target 2025 2026 2027 dengan Penanggung Jawab Sekretariat.',
    }),
    makeChunk({
      chunk_index: 9,
      chapter_label: 'BAB IV',
      legal_path: 'BAB IV > 4.1 Monitoring dan Evaluasi',
      content:
        'BAB IV MONITORING DAN EVALUASI. Pelaksanaan pemantauan dan evaluasi dilakukan secara berkala minimal setiap 4 bulan oleh tim pelaksana.',
    }),
  ];

  it('Original profile covers all 4 BABs, all 4 intra-BAB pillars in BAB III, Diktum, and excludes TOC', () => {
    const { hits, meta } = selectStratifiedSummaryHits(multiPillarDoc, 9, 1600, false, {
      semanticHierarchy: true,
      profile: 'original',
      queryText: 'ringkas keputusan kepala badan tentang rencana strategis data pajak',
      domain: 'PBB-P2',
      maxTotalChars: 11_500,
    });

    const paths = hits.map((h) => h.legal_path || '');
    expect(paths.some((p) => /Daftar Isi/i.test(p))).toBe(false);
    expect(paths.some((p) => /^Diktum\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB I\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB II\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /3\.1 Area Fokus Data/i.test(p))).toBe(true);
    expect(paths.some((p) => /3\.2 Area Fokus Sistem Informasi/i.test(p))).toBe(true);
    expect(paths.some((p) => /3\.3 Area Fokus Infrastruktur TI/i.test(p))).toBe(true);
    expect(paths.some((p) => /3\.4 Area Fokus Tata Kelola/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB IV\b/i.test(p))).toBe(true);
    expect(meta.chapter_outline?.length).toBeGreaterThanOrEqual(4);
  });

  it('Lite profile uses semanticHierarchy within compact CPU budget, excludes TOC/Menimbang, and balances BABs', () => {
    const { hits, meta } = selectStratifiedSummaryHits(multiPillarDoc, 6, 1100, false, {
      semanticHierarchy: true,
      profile: 'lite',
      queryText: 'ringkas keputusan kepala badan tentang rencana strategis data pajak',
      domain: 'PBB-P2',
      maxTotalChars: 5_800,
    });

    const paths = hits.map((h) => h.legal_path || '');
    const totalChars = hits.reduce((sum, h) => sum + h.content.length, 0);

    expect(hits.length).toBeLessThanOrEqual(6);
    expect(totalChars).toBeLessThanOrEqual(5_800);
    expect(paths.some((p) => /Daftar Isi/i.test(p))).toBe(false);
    expect(paths.some((p) => /Menimbang/i.test(p))).toBe(false);
    // All 4 BABs represented
    expect(paths.some((p) => /BAB I\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB II\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB III\b/i.test(p))).toBe(true);
    expect(paths.some((p) => /BAB IV\b/i.test(p))).toBe(true);
    // Both early and late halves of BAB III represented (not only first sub-chapter)
    const hasEarlyBab3 = paths.some((p) => /3\.[12]\b/.test(p));
    const hasLateBab3 = paths.some((p) => /3\.[34]\b/.test(p));
    expect(hasEarlyBab3 && hasLateBab3).toBe(true);
    expect(meta.chapter_outline?.length).toBeGreaterThanOrEqual(4);
  });
});

describe('Iterasi 1.5 — Anti-hallucination topic labels, unified Diktum order, & multi-page range', () => {
  it('formatOtherTopicLabels never injects sub-types (e.g. Listrik/Hotel/Parkir) not verified in document', () => {
    const labels = formatOtherTopicLabels(
      ['pbb_p2', 'pbjt', 'bphtb', 'reklame', 'pat', 'other_tax_retribusi'],
      'pbb-p2',
    );
    const joined = labels.join(' | ');
    expect(joined).toContain('PBJT (Pajak Barang dan Jasa Tertentu)');
    expect(joined).not.toMatch(/\b(?:listrik|hotel|hiburan|parkir|makanan|minuman)\b/i);
  });

  it('merges Diktum KESATU..KELIMA in original document order and preserves final effective-date Diktum under lite budget', () => {
    // Intentionally pass chunks out-of-order by chunk_index to confirm natural document ordering
    const docChunks: SearchHit[] = [
      makeChunk({
        chunk_index: 4,
        page_number: 4,
        legal_path: 'Diktum KELIMA',
        content: 'KELIMA: Keputusan Kepala Badan ini mulai berlaku pada tanggal ditetapkan pada 31 Maret 2026.',
      }),
      makeChunk({
        chunk_index: 0,
        page_number: 3,
        legal_path: 'Diktum KESATU',
        content: 'KESATU: Menetapkan dokumen Road Map 2025-2029 sebagai pedoman pelaksanaan kerja Bapenda.',
      }),
      makeChunk({
        chunk_index: 1,
        page_number: 3,
        legal_path: 'Diktum KEDUA',
        content:
          'KEDUA: Dokumen sebagaimana dimaksud pada diktum KESATU menjadi acuan bagi seluruh unit pelaksana dalam perencanaan dan penganggaran tahunan. ' +
          'Rincian koordinasi lintas bidang dilaksanakan secara berkala bersama unit terkait di lingkungan pemerintah daerah. '.repeat(4),
      }),
      makeChunk({
        chunk_index: 2,
        page_number: 3,
        legal_path: 'Diktum KETIGA',
        content:
          'KETIGA: Agenda kegiatan dapat disesuaikan apabila terjadi keterbatasan anggaran, perubahan kebijakan strategis, atau kondisi kahar lainnya. ' +
          'Usulan penyesuaian disampaikan secara tertulis untuk mendapatkan persetujuan pejabat berwenang. '.repeat(4),
      }),
      makeChunk({
        chunk_index: 3,
        page_number: 4,
        legal_path: 'Diktum KEEMPAT',
        content:
          'KEEMPAT: Ketentuan teknis pelaksanaan lebih lanjut diatur oleh unit terkait sesuai ketentuan peraturan perundang-undangan.',
      }),
      makeChunk({
        chunk_index: 5,
        page_number: 10,
        chapter_label: 'BAB I',
        legal_path: 'BAB I > 1.1 Pendahuluan',
        content: 'BAB I Pendahuluan. Maksud dan tujuan pembentukan dan pemeliharaan data pajak daerah.',
      }),
      makeChunk({
        chunk_index: 6,
        page_number: 20,
        chapter_label: 'BAB II',
        legal_path: 'BAB II > 2.1 Pelaksanaan',
        content: 'BAB II Pelaksanaan. Penyelenggaraan integrasi data dan monitoring setiap 4 bulan.',
      }),
    ];

    const { hits } = selectStratifiedSummaryHits(docChunks, 6, 1100, false, {
      semanticHierarchy: true,
      profile: 'lite',
      queryText: 'ringkas keputusan ini',
      domain: 'PBB-P2',
      maxTotalChars: 5_800,
    });

    const diktumHit = hits.find((h) => /^Diktum\b/i.test(h.legal_path || ''));
    expect(diktumHit).toBeDefined();
    expect(diktumHit!.legal_path).toBe('Diktum (hlm. 3–4)');
    expect(diktumHit!.content).toContain('KESATU:');
    expect(diktumHit!.content).toContain('KELIMA: Keputusan Kepala Badan ini mulai berlaku');
    expect(diktumHit!.content.indexOf('KESATU:')).toBeLessThan(
      diktumHit!.content.indexOf('KELIMA:'),
    );
  });

  it('appends page range (hlm. X–Y) on multi-page sections without duplicating page labels', () => {
    const chunks: SearchHit[] = [
      makeChunk({
        chunk_index: 0,
        page_number: 14,
        chapter_label: 'BAB II',
        legal_path: 'BAB II > 2.2 Metodologi',
        content: '2.2 Metodologi. Penyusunan menggunakan desk analysis, kuesioner, dan FGD.',
      }),
      makeChunk({
        chunk_index: 1,
        page_number: 15,
        chapter_label: 'BAB II',
        legal_path: 'BAB II > 2.2 Metodologi',
        content: 'Kerangka arsitektur menggunakan TOGAF 9.2 untuk menyelaraskan bisnis dan TI.',
      }),
      makeChunk({
        chunk_index: 2,
        page_number: 27,
        legal_path: 'Halaman 27',
        content: 'Unit pelaksana pendataan awal.',
      }),
      makeChunk({
        chunk_index: 3,
        page_number: 28,
        legal_path: 'Halaman 27',
        content: 'Daftar unit pelaksana sensus lanjutan.',
      }),
    ];

    const { hits } = selectStratifiedSummaryHits(chunks, 6, 1600, false, {
      semanticHierarchy: true,
      profile: 'original',
      queryText: 'ringkas dokumen',
      domain: 'PBB-P2',
    });

    const metodologi = hits.find((h) => /2\.2 Metodologi/i.test(h.legal_path || ''));
    expect(metodologi?.legal_path).toBe('BAB II > 2.2 Metodologi (hlm. 14–15)');

    const halamanHit = hits.find((h) => /^Halaman/i.test(h.legal_path || ''));
    expect(halamanHit?.legal_path).toBe('Halaman 27–28');
    expect(halamanHit?.legal_path).not.toContain('(hlm.');
  });
});

describe('Iterasi 2 — Document-Dominant Overview Promotion & Unified Quota Anchor Merging', () => {
  it('isNarrowLookupQuery blocks narrow/factual/comparison/pasal queries while allowing broad topical titles', () => {
    // Broad topical / title-like queries -> eligible for overview promotion
    expect(
      isNarrowLookupQuery(
        'roadmap pembentukan, pemeliharaan, dan peningkatan kualitas data pajak daerah berbasis geospasial',
      ),
    ).toBe(false);
    expect(isNarrowLookupQuery('rencana strategis pengelolaan data pajak daerah')).toBe(false);
    expect(isNarrowLookupQuery('pedoman pelaksanaan sistem informasi geospasial bapenda')).toBe(false);

    // Narrow factual / who / when / pasal / comparison / procedural queries -> blocked
    expect(isNarrowLookupQuery('siapa penanggung jawab ruang data security')).toBe(true);
    expect(isNarrowLookupQuery('kapan target pemutakhiran data objek pajak selesai')).toBe(true);
    expect(isNarrowLookupQuery('berapa tarif PBB-P2 DKI Jakarta')).toBe(true);
    expect(isNarrowLookupQuery('syarat pengajuan keberatan pajak')).toBe(true);
    expect(isNarrowLookupQuery('Pasal 5 Pergub Nomor 17 Tahun 2024')).toBe(true);
    expect(isNarrowLookupQuery('beda Pergub 16/2024 dan Kepgub 339/2026')).toBe(true);
    expect(isNarrowLookupQuery('apa itu NJOP')).toBe(true);
    expect(isNarrowLookupQuery('apakah Pergub 21 Tahun 2023 masih berlaku')).toBe(true);
  });

  it('detectDominantOverviewDocument identifies single dominant document and rejects dispersed multi-doc hits', () => {
    const query =
      'roadmap pembentukan pemeliharaan dan peningkatan kualitas data pajak daerah berbasis geospasial';
    const docA =
      'KEPUTUSAN KEPALA BADAN Nomor 234 Tahun 2026 - ROAD MAP PEMBENTUKAN, PEMELIHARAAN, DAN PENINGKATAN KUALITAS DATA PAJAK DAERAH BERBASIS GEOSPASIAL';
    const docB = 'PERATURAN GUBERNUR Nomor 21 Tahun 2023 - PENGELOLAAN DATA PAJAK DAERAH';

    const dominantHits: SearchHit[] = [
      makeChunk({ chunk_index: 5, document_id: 'doc-a', title: docA, content: 'Area Data' }),
      makeChunk({ chunk_index: 6, document_id: 'doc-a', title: docA, content: 'Area SI' }),
      makeChunk({ chunk_index: 2, document_id: 'doc-b', title: docB, content: 'Rujukan' }),
      makeChunk({ chunk_index: 9, document_id: 'doc-a', title: docA, content: 'Monev' }),
      makeChunk({ chunk_index: 3, document_id: 'doc-a', title: docA, content: 'Tujuan' }),
    ];
    expect(detectDominantOverviewDocument(dominantHits, query)).toEqual({
      documentId: 'doc-a',
      title: docA,
    });

    const dispersedHits: SearchHit[] = [
      makeChunk({ chunk_index: 1, document_id: 'd1', title: 'Peraturan Daerah Nomor 1 Tahun 2024', content: 'A' }),
      makeChunk({ chunk_index: 2, document_id: 'd2', title: 'Peraturan Gubernur Nomor 16 Tahun 2024', content: 'B' }),
      makeChunk({ chunk_index: 3, document_id: 'd3', title: 'Keputusan Gubernur Nomor 339 Tahun 2026', content: 'C' }),
      makeChunk({ chunk_index: 4, document_id: 'd4', title: 'Peraturan Pemerintah Nomor 35 Tahun 2023', content: 'D' }),
    ];
    expect(detectDominantOverviewDocument(dispersedHits, 'ketentuan umum pajak daerah')).toBeNull();
  });

  it('mergeRerankAnchorsWithOverview preserves top reranker anchors inside unified lite/original budget', () => {
    const pad = (label: string, size: number) => `${label}: ${'x'.repeat(Math.max(10, size - label.length - 2))}`;

    const rerankAnchors: SearchHit[] = [
      makeChunk({
        chunk_index: 8,
        legal_path: 'BAB III > 3.4 Area Fokus Tata Kelola',
        content: pad('Anchor Spesifik Tata Kelola', 950),
      }),
      makeChunk({
        chunk_index: 5,
        legal_path: 'BAB III > 3.1 Area Fokus Data',
        content: pad('Anchor Spesifik Data', 950),
      }),
      makeChunk({
        chunk_index: 7,
        legal_path: 'BAB III > 3.3 Area Fokus Infrastruktur TI',
        content: pad('Anchor Spesifik Infrastruktur', 950),
      }),
    ];

    const overviewHits: SearchHit[] = [
      makeChunk({ chunk_index: 1, legal_path: 'Diktum', content: pad('Diktum Utuh', 900) }),
      makeChunk({ chunk_index: 3, legal_path: 'BAB I > 1.1 Tujuan', content: pad('BAB I Tujuan', 900) }),
      makeChunk({ chunk_index: 4, legal_path: 'BAB II > 2.1 Kondisi', content: pad('BAB II Kondisi', 900) }),
      makeChunk({ chunk_index: 5, legal_path: 'BAB III > 3.1 Area Fokus Data', content: pad('Overview Data', 900) }),
      makeChunk({ chunk_index: 6, legal_path: 'BAB III > 3.2 Area Fokus SI', content: pad('Overview SI', 900) }),
      makeChunk({ chunk_index: 9, legal_path: 'BAB IV > 4.1 Monev', content: pad('BAB IV Monev', 900) }),
    ];

    // Lite CPU unified budget: maxHits = 6, maxTotalChars = 5800, maxAnchorCount = 2
    const liteMerged = mergeRerankAnchorsWithOverview(rerankAnchors, overviewHits, {
      maxHits: 6,
      maxTotalChars: 5800,
      maxAnchorCount: 2,
    });
    const liteTotalChars = liteMerged.reduce((s, h) => s + h.content.length, 0);
    expect(liteMerged.length).toBeLessThanOrEqual(6);
    expect(liteTotalChars).toBeLessThanOrEqual(5800);
    // Top-2 anchors preserved
    expect(liteMerged.some((h) => h.content.includes('Anchor Spesifik Tata Kelola'))).toBe(true);
    expect(liteMerged.some((h) => h.content.includes('Anchor Spesifik Data'))).toBe(true);
    // No duplicate section 3.1
    expect(liteMerged.filter((h) => /3\.1 Area Fokus Data/i.test(h.legal_path || '')).length).toBe(1);
    // Sorted in natural document order (chunk_index ascending)
    for (let i = 1; i < liteMerged.length; i += 1) {
      expect(liteMerged[i].chunk_index!).toBeGreaterThanOrEqual(liteMerged[i - 1].chunk_index!);
    }

    // Original GPU unified budget: maxHits = 9, maxTotalChars = 11500, maxAnchorCount = 3
    const origMerged = mergeRerankAnchorsWithOverview(rerankAnchors, overviewHits, {
      maxHits: 9,
      maxTotalChars: 11_500,
      maxAnchorCount: 3,
    });
    const origTotalChars = origMerged.reduce((s, h) => s + h.content.length, 0);
    expect(origMerged.length).toBeLessThanOrEqual(9);
    expect(origTotalChars).toBeLessThanOrEqual(11_500);
    expect(origMerged.some((h) => h.content.includes('Anchor Spesifik Infrastruktur'))).toBe(true);
    expect(origMerged.some((h) => /^Diktum\b/i.test(h.legal_path || ''))).toBe(true);
    expect(origMerged.some((h) => /BAB IV\b/i.test(h.legal_path || ''))).toBe(true);
  });
});

describe('Iterasi 4 — Heading-Only Penalty & Cross-Page Same-Doc Focus Phrases', () => {
  it('penalizes heading-only empty divider chunks so they never steal summary slots', () => {
    const emptyHeadingScore = scoreSectionSemanticImportance(
      'KEBUTUHAN DAN HARAPAN PEMANGKU',
      'BAB II KEBUTUHAN DAN HARAPAN PEMANGKU\nKEPENTINGAN',
      new Set(),
      true,
      false,
    );
    expect(emptyHeadingScore).toBeLessThanOrEqual(-8);

    const docWithEmptyHeading: SearchHit[] = [
      makeChunk({
        chunk_index: 0,
        chapter_label: 'BAB I',
        legal_path: 'BAB I > 1.1 Pendahuluan',
        content: 'BAB I Pendahuluan. Maksud dan tujuan pembentukan basis data pajak daerah periode 2025-2029.',
      }),
      makeChunk({
        chunk_index: 1,
        chapter_label: 'BAB II',
        legal_path: 'BAB II > KEBUTUHAN DAN HARAPAN PEMANGKU',
        content: 'BAB II KEBUTUHAN DAN HARAPAN PEMANGKU\nKEPENTINGAN',
      }),
      makeChunk({
        chunk_index: 2,
        chapter_label: 'BAB II',
        legal_path: 'BAB II > 2.1 Kondisi Eksisting',
        content: '2.1 Kondisi Eksisting. Pemangku kepentingan membutuhkan layanan cepat, transparan, dan data terintegrasi.',
      }),
      makeChunk({
        chunk_index: 3,
        chapter_label: 'BAB III',
        legal_path: 'BAB III > 3.1 Agenda',
        content: 'BAB III Agenda. Empat lingkup prioritas penyelenggaraan sistem informasi geospasial.',
      }),
    ];

    const { hits } = selectStratifiedSummaryHits(docWithEmptyHeading, 4, 1600, false, {
      semanticHierarchy: true,
      profile: 'original',
      queryText: 'ringkas dokumen',
      domain: 'PBB-P2',
    });
    expect(hits.some((h) => /KEBUTUHAN DAN HARAPAN PEMANGKU$/i.test(h.legal_path || ''))).toBe(false);
    expect(hits.some((h) => /2\.1 Kondisi Eksisting/i.test(h.legal_path || ''))).toBe(true);
  });

  it('extractSameDocFocusPhrases extracts distinctive 2-word phrases for cross-page table/narrative matching', () => {
    expect(
      extractSameDocFocusPhrases(
        'Kapan target pembangunan Ruang Data Security mencapai 80%? Jelaskan berdasarkan dokumen tersebut dan sertakan sumbernya',
      ),
    ).toEqual(['ruang data', 'data security']);

    expect(extractSameDocFocusPhrases('Kapan Ruang Data Security mencapai 80%?')).toEqual([
      'ruang data',
      'data security',
    ]);
  });

  it('Iterasi 5 — extractFocusedCrossPageExcerpt isolates target row with column header inside a long multi-item table', () => {
    const longTable = [
      'Awal Akhir 2025 2026 2027 2028 2029',
      '3.1 Pemeliharaan server ' + 'uraian panjang '.repeat(30),
      '3.2 Perangkat TI ' + 'uraian panjang '.repeat(30),
      '3.3 Perangkat Geospasial ' + 'uraian panjang '.repeat(30),
      '3.4',
      'Penyediaan Ruang Data Security Jakarta SmartTax',
      '2028 2029 - - - 20% 80%',
      'Sekretariat Bapenda',
    ].join('\n');

    const excerpt = extractFocusedCrossPageExcerpt(longTable, ['ruang data', 'data security'], 400);
    expect(excerpt).toContain('Awal Akhir 2025 2026 2027 2028 2029');
    expect(excerpt).toContain('3.4');
    expect(excerpt).toContain('Penyediaan Ruang Data Security Jakarta SmartTax');
    expect(excerpt).toContain('2028: 20% | 2029: 80%');
    expect(excerpt).not.toContain('3.1 Pemeliharaan server');
  });

  it('Iterasi 6B — formatAlignedTableRows handles multi-word headers (e.g. Target Awal) and trims dangling trailing headings', () => {
    // 2-word prefix headers ("Target Awal", "Tahun Akhir") + 5 year columns; header row itself must NOT be self-formatted
    const hdr = 'Target Awal Tahun Akhir 2025 2026 2027 2028 2029';
    const formattedMultiWord = formatAlignedTableRows(hdr, [
      hdr,
      '2028 2029 - - - 20% 80%',
      'Keterangan biasa tanpa kolom angka',
    ]);
    expect(formattedMultiWord[0]).toBe(hdr);
    expect(formattedMultiWord[1]).toBe(
      'Target Awal: 2028 | Tahun Akhir: 2029 | 2025: - | 2026: - | 2027: - | 2028: 20% | 2029: 80%',
    );
    expect(formattedMultiWord[2]).toBe('Keterangan biasa tanpa kolom angka');

    // Trailing next-section heading at bottom of page must be trimmed
    const c1 = '2.15 Pengintegrasian Data dan Sistem Pelayanan.\n' + 'Uraian sistem informasi. '.repeat(25);
    const c2 = 'Target 1 peta pada 2027, 3 peta pada 2028, dan 4 peta pada 2029.\nArea Fokus Infrastruktur Teknologi Informasi';
    const merged = mergeSectionChunksWithCoverage([c1, c2], 500);
    expect(merged).toContain('4 peta pada 2029.');
    expect(merged).not.toContain('Area Fokus Infrastruktur Teknologi Informasi');
  });
});
