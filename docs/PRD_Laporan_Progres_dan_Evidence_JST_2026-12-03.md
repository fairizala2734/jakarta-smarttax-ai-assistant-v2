# PRD & Laporan Progres Pengembangan — Jakarta SmartTax AI Assistant (Hari 5: Fase 5 & Fase 6)

| Metadata | Keterangan |
| --- | --- |
| **Dokumen** | Product Requirements Document (PRD) — Laporan Progres, Evidence & Roadmap (Hari 5) |
| **Tanggal** | 3 Desember 2026 |
| **Status Capaian** | **PRD Fase 1–6 Tuntas** (Korpus `170` dok / `2.006` chunk 100% ter-embed, *Structured-Aware RAG* aktif, **6/6 Kemampuan Dasar PASS** di browser) |
| **Cakupan Sistem** | JST v2.0 (`NestJS 11 + PostgreSQL 16/pgvector + ONNX + llama.cpp + Next.js 15`), KM Collector, JST v1 Original, dan JST v1 Lite |
| **Dokumen Terkait** | `docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-02.md` (Hari 1–4), `docs/PRD_Rancangan_Pipeline_Global_dan_Evaluasi_JST_2026-12-03.md` (Blueprint Lanjutan) |

---

## 1. Ringkasan Eksekutif

Pada **3 Desember 2026**, pengembangan **Jakarta SmartTax AI Assistant v2.0** dan **KM Collector** berhasil menuntaskan **Fase 5 (Panen, Audit & Integrasi Paket 1-ZIP Multi-Format KM)** serta **Fase 6 (*Structured-Aware RAG* & Penguatan Kualitas Percakapan Multi-Turn)**.

Seluruh perbaikan kualitas data kini ditanam langsung di kode KM Collector tanpa menghentikan batch yang sedang berjalan, seluruh bug integrasi & UX yang ditemukan melalui **4 siklus pengujian langsung oleh pengguna di browser** telah dituntaskan tanpa menggunakan template statis (100% kalimat jawaban disusun oleh LLM), dan verifikasi penutup terhadap **6 kemampuan dasar PBB-P2** lulus **`6 / 6 PASS`** dengan `0` error di backend maupun frontend.

### Status Lintas 4 Repositori (Per 3 Desember 2026, 17:34 WIB)

| Repositori | Status Terkini | Evidence Terukur |
| --- | --- | --- |
| **JST v2.0** (`D:\jakarta-smarttax-ai-assistant-v2`, `main`, lokal) | **PRD Fase 1–6 Tuntas** | `nest build` **0 error**; Vitest **28/28 lulus** (`5/5` file); FE `tsc --noEmit` **0 error**; **`170` dokumen aktif / `2.006 / 2.006` chunk (`100%`) ter-embed**; uji 6 dok baru **6/6 PASS**; uji penutup 6 kemampuan dasar V4 **6/6 PASS** (`0` error, `0` terpotong, `0` leak). |
| **KM Collector** (`D:\jakarta-smarttax-knowledge-management`, lokal) | **Aktif Berjalan (`Running`)** | Perbaikan 4 akar masalah paket 1-ZIP + filter tabel CSV *noise*; unit test **17/17 lulus** (`0,008s`). Batch `1d5e91940ac64fe7a81f223a8fe8b098` di `:8765` tetap `Running` (**`19.125`** diproses / **`505`** hasil PBB-P2) + cron auto-resume 2-jam aktif (berhasil auto-resume otomatis pada 05:19 & 17:19 WIB). |
| **JST v1 Lite** (`main` `5e66d56`) & **v1 Original** (`feat/rag-intelligence-dashboard` `15e2caf`) | **Stabil & Pushed di GitHub** | Siap menerima paket bersih `km-draft-package-ready-20261203.zip` (`13,37 MiB` ZIP / `124,62 MiB` uncompressed) kapan pun diperlukan. |

---

## 2. Pencapaian Hari Ini (3 Desember 2026)

### 2.1 Fase 5 — Audit Paket 1-ZIP KM, Perbaikan Akar Masalah, Upload & Auto-Backfill

1. **Audit Paket Ekspor `493` Dokumen & Perbaikan Permanen di Kode KM (Tanpa Hentikan `:8765`):**
   - Audit paket ekspor awal (`28,04 MiB` ZIP / `273,53 MiB` uncompressed) menemukan 4 celah yang langsung diperbaiki di sumbernya:
     - **`km/operator_web.py` (`_compact_draft_for_package`):** hanya membundel halaman yang dirujuk `evidence_refs` serta memangkas array `fragments` PDF tak terpakai sambil menjaga 100% `raw_text` & offset verifikasi span → ukuran menyusut menjadi **`13,37 MiB` ZIP / `124,62 MiB` uncompressed** (lolos batas `20 MiB`/`32 MiB` ZIP & `128 MiB` anti-ZIP bomb di v1 & v2).
     - **`km/reformat.py`:** menambahkan *negative title guard* (`is_non_pbb_noise_title`) untuk menyaring OTK, Penjabaran APBD, Pengadaan Tanah, BMD, Naturalisasi Sungai, Statistik Sektoral, BPHTB, Reklame, Tenaga Kesehatan COVID-19, Penyertaan Modal, dan JAMC; menambahkan `is_umbrella_tax_general_provision` agar pasal ketentuan umum sanksi/bunga (`Perda 1/2024 Pasal 100(9)`) otomatis masuk; serta memperbaiki *dewrap* huruf kecil (`"bagian ..."`, `"kedua, ..."`).
     - **`km/dataset_enricher.py` (`_is_valid_data_table`):** menolak tabel *noise* 1-kolom / kop surat hasil `pdfplumber` dari ekspor `tables/*.csv`.
   - Validasi KM: **17/17 unit test lulus** (`0,008s`).
2. **Ekspor Paket Bersih & Upload Tanpa Hapus Data ke JST v2.0:**
   - Paket [km-draft-package-ready-20261203.zip](file:///d:/docs%20&%20output/km-draft-package-ready-20261203.zip) memuat **7/7 pilar utama PBB-P2** (UU 1/2022 HKPD, PP 35/2023, Perda 1/2024 + Pasal 100(9), Pergub 16/2024, Pergub 17/2024, Kepgub 281/2025, Kepgub 339/2026) beserta artefak terstruktur (`222` `legal_relations`, `67` `rules`, `6` `services`, `3` `forms`).
   - Ditemukan dan diperbaiki 2 celah di `backend/src/knowledge/km-ingestion.service.ts` & `hybrid-search.service.ts`:
     - **Clean Chunk Replacement:** pembaruan format (`dewrap_text`) dan pemecahan chunk (`::part-1`, `::part-2`) kini mengganti chunk lama secara utuh saat upload ulang tanpa hapus data (menurunkan *true hard-wrap* dari `89,5%` → **`1,0%`** dan menghapus chunk raksasa `9.789` karakter).
     - **Auto-Backfill Embedding Otomatis:** setiap upload ZIP kini langsung memicu embedding ONNX di background (non-blocking dengan *single-flight lock* & filter `status = 'active'`).
   - **UI Progress Bar Real-Time (`frontend/src/components/KmUploadPanel.tsx`):** menampilkan progres `embedded_chunks / active_chunks (%)` secara live (polling `/api/ready` tiap `2,5 dtk`) hingga `100%` siap dicari.

### 2.2 Fase 6 — *Structured-Aware RAG* & Penguatan Percakapan Multi-Turn

1. **Implementasi `StructuredContextService` (`backend/src/retrieval/structured-context.service.ts`):**
   - Menghubungkan `ChatService` langsung ke `km_structured_artifacts` (cache memori 60 detik per domain) untuk menyisipkan fakta relasi regulasi (`222` relasi dicabut/diubah), prosedur layanan (`6`), dan referensi formulir (`3`) secara natural ke konteks LLM.
   - Dilengkapi **Guard Hierarki Perundang-Undangan RI (`regulationHierarchyRank`: `UU > PP > Perda/PMK > Pergub > Kepgub/SE`)** sehingga peraturan yang lebih rendah (mis. Kepgub) tidak pernah diklaim mengubah/mencabut Perda, PP, atau UU.
   - Terverifikasi lewat `backend/test/phase6-structured.spec.ts` (**3/3 lulus**).
2. **Penguatan Kualitas Chat & UX (Hasil 4 Siklus Audit Uji Web Langsung oleh Pengguna):**
   - **Kalkulator (`calculator.service.ts`):** menangkap `"NJOP-nya"`, `"hitungin"`, `"hunian 40%"`, default `40%` (hunian) / `60%` (non-hunian), serta melarang label literal `"Pembuka:"` dan sapaan waktu.
   - **Retrieval (`legal-parser.ts` & `hybrid-search.service.ts`):** menambah alias & *passage boost* untuk `NJKP` → `Pergub 17/2024`, `kelebihan bayar` → `Pergub 86/2020`, `keberatan` → `Pergub 115/2017`; menurunkan prioritas `Pasal 1` dokumen lama (`<= 2022`) bila user tidak menanyakan definisi.
   - **Anti-Echo, Multi-Turn & Anti-Leak (`chat.service.ts`, `engagement.util.ts`, `frontend/src/app/page.tsx`):**
     - Menghapus pengiriman `role: 'assistant'` sebelumnya ke model kecil `qwen3-1.7b` pada jalur sosial & follow-up untuk mengeliminasi *verbatim echo*.
     - Mencegah pembajakan nomor regulasi turn sebelumnya pada frasa transisi `"Kalau begitu, ..."` serta memblokir `isReuseFollowup` saat user menyebut dokumen baru secara eksplisit (`"ringkas ... Pergub 19/2023"`).
     - Memperluas `fastRoute` dengan aturan penutupan/terima kasih fleksibel (`<= 14` kata, tanpa `?` & tanpa istilah pajak) agar 100% masuk jalur sosial tanpa leak.
     - Menambah guard kirim cepat saat stream aktif di `page.tsx` + mengambil `historyForApi` dari `sessionsRef.current`.
     - Menaikkan `maxTokens` RAG `1024 → 1400`, membatasi `missingRequestedDoc` ke `2` sumber alternatif, dan menjaga **kebebasan gaya penyajian LLM (0 template statis)**.

### 2.3 Perencanaan Arsitektur Lanjutan (Dokumen Terpisah)
- Menyusun blueprint perencanaan [PRD_Rancangan_Pipeline_Global_dan_Evaluasi_JST_2026-12-03.md](file:///d:/jakarta-smarttax-ai-assistant-v2/docs/PRD_Rancangan_Pipeline_Global_dan_Evaluasi_JST_2026-12-03.md) & `.docx` (status: *Draft Perencanaan*, belum dieksekusi) mencakup: 5 optimasi kecepatan KM Collector, konsep *Global Upload + Auto-Tagging 3 Lapis* (`tax_tags[]`) dengan chat tetap terkategori, serta siklus Evaluasi 3-Lapis pada tab `Data & Evaluasi`.

---

## 3. Matriks Evidence Pengujian (3 Desember 2026)

| Aspek Pengujian | Ruang Lingkup | Hasil Aktual | Status |
| --- | --- | --- | --- |
| **Build & Unit Test Backend v2.0** | `nest build` + Vitest 5 file uji | **0 error**, **28/28 lulus** (`1,26 dtk`) | **PASS** |
| **Type-Check Frontend v2.0** | `npx tsc --noEmit` (termasuk `KmUploadPanel` & `page.tsx`) | **0 error** | **PASS** |
| **Unit Test KM Collector** | `test_reformat`, `test_dataset_enricher`, `test_knowledge` | **17/17 lulus** (`0,008s`) | **PASS** |
| **Integritas Korpus & Embedding** | PostgreSQL `jst-v2-postgres` + `/api/ready` | **`170` dok aktif**, **`2.006 / 2.006` chunk (`100%`)**, *true hard-wrap* **`1,0%`** | **PASS** |
| **Uji Live 6 Dokumen Baru Fase 5** | Perda 1/2024 Pasal 100(9), Pergub 27/2018, 115/2017, 86/2020, 2/2026, 19/2023 | **6 / 6 PASS** | **PASS** |
| **Uji Penutup V4 — 6 Kemampuan Utama** | (1) UU HKPD, (2) Ketentuan PBB-P2 (`Kepgub 339/2026`), (3) Pasal & Ayat (`Perda 1/2024 Pasal 31`), (4) Berbasis Regulasi (`Pergub 666/2026`), (5) Referensi Sumber, (6) Ringkasan Dokumen (`Pergub 86/2020`) + Pembukaan & Penutupan | **6 / 6 PASS** (`0` terpotong, `0` leak, `0` error backend/FE) | **PASS** |
| **Audit Template Statis** | Audit seluruh jalur chat (`chat.service.ts`, `engagement.util.ts`, `calculator.service.ts`) | **0 template statis** pada jalur normal (100% kalimat dari LLM) | **PASS** |
| **Uji Live Tabel NJOP Per Jalan** | `Kepgub 27/2026` (PDF scan gambar, `text_p4_len = 0`) | **Belum aman dari OCR biasa** (kolom nama jalan & harga Rp/m² terpisah; perlu ekstraktor koordinat `(x, y)` atau CSV resmi). | **DICATAT** |

---

## 4. Rencana Tahap Lanjutan (Penyempurnaan Internal & Bahan Diskusi)

Pengembangan saat ini tetap difokuskan pada **penyempurnaan kualitas secara lokal** (belum ada agenda pra-rilis publik). Beberapa opsi penyempurnaan yang disiapkan untuk didiskusikan pada sesi berikutnya:

| Opsi | Fokus Penyempurnaan | Catatan |
| --- | --- | --- |
| **1** | **Penyempurnaan Akurasi & Kualitas Data KM** | Evaluasi pembersihan karakter OCR minor (seperti `7,50/0` → `7,5%`), opsi ekstraktor tabel NJOP berbasis koordinat `(x, y)` untuk `Kepgub 27/2026`, serta optimasi kecepatan KM Collector. |
| **2** | **Diskusi Arsitektur Global Upload & Evaluasi 3-Lapis** | Mengacu pada blueprint `PRD_Rancangan_Pipeline_Global_dan_Evaluasi_JST_2026-12-03.md` (*Global Upload + Auto-Tagging 3 Lapis* dan pemanfaatan tab `Data & Evaluasi` dengan *Golden Dataset* terverifikasi). |
| **3** | **Penyempurnaan Penalaran & Ekspansi Domain Pajak** | Evaluasi model lokal berkapasitas lebih besar bila diperlukan untuk penalaran deduktif multi-turn, serta persiapan bertahap untuk 4 pajak daerah lain (PBJT, BPHTB, Reklame, PAT) setelah PBB-P2 dinilai matang. |
| **4** | **Git Hygiene (Sesuai Instruksi)** | Commit & push repositori lokal (`JST v2.0` dan `KM Collector`) kapan pun diputuskan oleh operator. |
