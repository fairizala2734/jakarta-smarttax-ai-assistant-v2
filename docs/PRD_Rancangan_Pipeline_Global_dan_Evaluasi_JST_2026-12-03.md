# PRD — Rancangan Arsitektur Pipeline Global, Optimasi KM Collector & Sistem Evaluasi 3-Lapis

| Metadata | Keterangan |
| --- | --- |
| **Dokumen** | Product Requirements Document (PRD) — Rancangan Arsitektur Lanjutan (Tahap Perencanaan) |
| **Tanggal** | 3 Desember 2026 |
| **Status** | **Draft Perencanaan / Blueprint** *(belum dieksekusi ke kode; disusun sebagai acuan keputusan sebelum implementasi)* |
| **Cakupan Sistem** | KM Collector (`D:\jakarta-smarttax-knowledge-management`) & JST v2.0 (`D:\jakarta-smarttax-ai-assistant-v2`) |
| **Dokumen Sebelumnya** | `docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-02.md` (Capaian Hari 1–4) |

---

## 1. Ringkasan Eksekutif & Latar Belakang

Setelah pembangunan inti dan pengujian **JST v2.0 (PRD Fase 1–4)** tuntas pada 2 Desember 2026, dilakukan audit mendalam pada 3 Desember 2026 terhadap kinerja **KM Collector**, cakupan sumber **Bapenda DKI vs JDIH DKI vs JDIH Kemenkeu**, skalabilitas upload menuju **5 jenis pajak daerah DKI Jakarta**, serta strategi pemanfaatan tab **`Data & Evaluasi`**.

Dokumen ini merumuskan tiga rancangan strategis untuk fase pengembangan berikutnya:
1. **Optimasi Kecepatan & Cakupan KM Collector** (mempercepat pipeline dari `~1,2 dok/menit` menjadi berlipat kali lebih cepat serta memperluas cakupan konten layanan Bapenda).
2. **Arsitektur *Global Knowledge Upload* + *Auto-Tagging 3 Lapis Per Chunk* dengan Chat Tetap Terkategori** (admin cukup upload 1× secara global tanpa memilih kategori pajak, sementara room chat pengguna tetap terisolasi ketat per pajak + mendapat bab ketentuan umum).
3. **Sistem Evaluasi Berkelanjutan 3-Lapis** pada tab **`Data & Evaluasi`** agar kualitas RAG tetap terukur pada skala ribuan hingga jutaan data tanpa evaluasi manual massal.

---

## 2. Audit & Rancangan Optimasi KM Collector

### 2.1 Temuan Audit Aktual (Per 3 Desember 2026, 09:29 WIB)
- **Progres & Kecepatan Batch `1d5e91940ac64fe7a81f223a8fe8b098`:**
  - Total diproses: **`18.282`** dokumen · Hasil tersedia PBB-P2: **`493`** dokumen (`jdih-dki`: 438, `bapenda-dki`: 29, `jdih-kemenkeu`: 26) · Gagal: `910`.
  - Kecepatan rata-rata aktual: **~1,2 dokumen/menit (~50 detik/dokumen)** dengan rasio temuan PBB-P2 baru **~2,8%** karena 99%+ sisa antrean (`~36.000+` kandidat) adalah kandidat `Uncertain` non-pajak.
- **Cakupan Pilar PBB-P2 pada 493 Hasil:**
  - **12 dari 13 pilar utama sudah masuk:** Perda DKI 1/2024, PP 35/2023, Pergub 16/2024, Pergub 17/2024, Kepgub 281/2025, Kepgub 339/2026, Kepgub NJOP 2024–2026 (9 dok), DBKB (31 dok), SPOP/LSPOP (48 dok), Keberatan/Pembetulan/Pengurangan (46 dok), ZNT (29 dok), serta Penagihan/Sanksi/Angsuran (38 dok).
  - **1 pilar belum masuk di batch ini:** **UU No. 1 Tahun 2022 (UU HKPD)** (dapat dipertahankan/ditambahkan dari korpus resmi).
- **Analisis Perbedaan Jumlah Dokumen Bapenda DKI vs JDIH DKI:**
  - `bapenda-dki` memiliki **120 PDF unik** (seluruh pajak daerah; 29 di antaranya PBB-P2), sedangkan `jdih-dki` memiliki **8.536 PDF unik** (arsip regulasi lengkap Pemprov DKI; 438 PBB-P2). Overlap SHA-256 identik antara keduanya hanya **11 PDF**.
  - Banyak konten layanan/panduan Bapenda berbentuk **halaman HTML** (`355` tautan artikel `Pending` tanpa ekstensi `.pdf` + `38` berkas non-PDF seperti JPEG/ZIP/MP4/PPTX/DOCX), dan `102` tautan `bapenda.jakarta.go.id` masih berstatus `Out of Scope` (termasuk `/document` 34 tautan, `/jenis` 13, `/pelayanan` 4, `/faq`, `/formulir`, `/manual`).

### 2.2 Rancangan 5 Optimasi KM Collector

| Prioritas | Optimasi | Akar Masalah yang Diselesaikan | Estimasi Dampak |
| --- | --- | --- | --- |
| **P1** | **Mode `Relevant`-first & Pre-Filter Judul/URL untuk `Uncertain`** | Menghindari pengunduhan ~36.000 PDF non-pajak dari JDIH DKI. | Memangkas durasi fokus pajak dari ~21 hari menjadi **1–3 jam**. |
| **P1** | **Optimasi Checkpoint SQLite (`20,8 MB`)** | Saat ini `batch_runs.checkpoint` (20,8 MB JSON) ditulis ulang ~5× per 1 dokumen (~100 MB I/O/dok). Ubah ke flush periodik (tiap 15–20 dok / 30 dtk) & ringkas entri `No match`. | **3×–5× lebih cepat** + panel `:8765` responsif instan. |
| **P2** | **Batasi OCR Berat & `metadata_ai` (`qwen3.5:2b`) Khusus `Relevant`** | Mencegah OCR (maks 240 dtk) & AI metadata (maks 180 dtk) berjalan pada kandidat `Uncertain` non-pajak; tambah *pre-screen* cepat halaman 1–2. | **2×–3× lebih cepat** untuk PDF pindaian. |
| **P2** | **Konkurensi Terkontrol (`concurrency: 3–4`) & Persistent PDF Worker** | `km/batch.py` saat ini mengunci `concurrency = 1` dan spawn subprocess Python baru tiap 1 PDF. | **3×–4× throughput** (tetap patuh *rate-limit* host & SQLite WAL). |
| **P3** | **Ekspansi Sumber Bapenda & Profil "All 5 Taxes"** | Membuka path `/document`, `/formulir`, `/manual`, `/pelayanan` pada scope `bapenda-dki`, dukungan ekstraksi halaman HTML layanan resmi, serta 1 profil KM **"Pajak Daerah DKI (5 Pajak + Ketentuan Umum)"** untuk membuang dokumen non-pajak di hulu. | Memperkaya SOP layanan & siap ekspansi 5 pajak daerah. |

---

## 3. Rancangan Pipeline Baru: Global Knowledge Upload + Chat Tetap Terkategori

### 3.1 Prinsip Produk
- **Pengalaman Admin (Upload Global):** Saat meng-upload paket ZIP KM atau dokumen ke `/admin`, admin **tidak perlu lagi memilih kategori pajak secara manual**. Regulasi "payung" (*umbrella laws*) seperti **UU HKPD (1/2022)**, **PP 35/2023**, dan **Perda DKI No. 1/2024** cukup di-upload dan di-embed **1 kali** untuk melayani seluruh jenis pajak.
- **Pengalaman Pengguna (Chat Terkategori):** Room percakapan **tetap dipisah per kategori pajak** (`PBB-P2`, `PBJT`, `BPHTB`, `REKLAME`, `PAT`) lengkap dengan deteksi & navigasi lintas kategori jika pengguna bertanya pajak lain.

### 3.2 Arsitektur *Auto-Tagging 3 Lapis Per Chunk* (`tax_tags TEXT[]`)
Alih-alih mengunci 1 dokumen ke 1 string `theme_code`, sistem menambahkan kolom array **`tax_tags TEXT[]`** (dengan indeks PostgreSQL **GIN**) pada `documents`, `document_chunks`, dan `km_structured_artifacts`. Tag ditentukan **per chunk** saat ingest melalui 3 lapis konteks berurutan:

1. **Lapis 1 — Isi Chunk (Prioritas Utama):**
   - Mendeteksi sinyal domain langsung pada teks chunk (`PBB-P2`, `PBJT`, `BPHTB`, `REKLAME`, `PAT`).
   - *Keunggulan:* Dokumen berjudul ambigu seperti *"Pergub Insentif Fiskal 2024"* tidak akan terlewat; pasal tentang PBB-P2 otomatis ber-tag `['PBB-P2']`, pasal restoran/hotel ber-tag `['PBJT']`, dan pasal gabungan mendapat multi-tag `['PBB-P2', 'PBJT']`.
2. **Lapis 2 — Konteks Induk (`legal_path` / BAB / Bagian / Chunk Tetangga):**
   - Chunk rujukan di tengah pasal yang tidak menyebut nama pajak secara eksplisit (mis. *"Tarif sebagaimana dimaksud pada Pasal 34..."*) **mewarisi tag dari BAB/Bagian induknya atau chunk sebelumnya dalam pasal yang sama**.
3. **Lapis 3 — Judul Dokumen (Fallback & Penentu `GENERAL` / `OTHER`):**
   - Jika judul dokumen jelas khusus 1 pajak (mis. *"Pergub Pajak Reklame"*), seluruh chunk di dalamnya dikunci mewarisi tag pajak tersebut dan **tidak boleh** diberi tag `GENERAL` (mencegah kebocoran ke room lain).
   - Jika judul dokumen merupakan regulasi payung (*UU HKPD, PP 35/2023, Perda PDRD, Pergub Tata Cara Umum*) dan chunk-nya membahas ketentuan umum (sanksi administratif, penagihan, keberatan, definisi umum) → diberi tag **`['GENERAL']`**.
   - Jika chunk tidak memiliki sinyal pajak daerah sama sekali → diberi tag **`['OTHER']`** (tidak pernah ditarik oleh 5 room pajak).

### 3.3 Filter Retrieval & Pengamanan 5 Celah Kritis

| # | Celah yang Diantisipasi | Rancangan Mitigasi Teknis |
| --- | --- | --- |
| **1** | **Isolasi Antar Kategori Pajak** | Query `HybridSearchService` memakai filter keras: `WHERE d.status = 'active' AND c.tax_tags && ARRAY[$domain, 'GENERAL']::text[]`. Room `PBB-P2` hanya melihat chunk `PBB-P2` + `GENERAL`, mustahil bocor ke `REKLAME`/`PBJT`. |
| **2** | **Upload Paket Baru Tidak Menghapus Pajak Lain** | Mempertahankan mekanisme **`supersedes` per-dokumen** (`external_doc_id`) yang sudah ada di `km-ingestion.service.ts` (tanpa `DELETE` massal), dengan melepas syarat `AND theme_code = $2` agar 1 dokumen yang sama tidak tersimpan ganda di mode global. |
| **3** | **Duplikasi "Regulasi Sama, PDF Beda" (Bapenda vs JDIH DKI)** | Menambahkan deduplikasi sekunder berbasis identitas regulasi `(jenis + nomor + tahun)` saat ingest atau di tahap retrieval (maks 1 salinan per nomor regulasi & pasal di Top-K). |
| **4** | **Konsep Sementara Regulasi Lama vs Baru (Menunggu Ahli Hukum)** | Karena status keberlakuan hukum resmi masih perlu diskusi dengan **ahli regulasi**, untuk tahap sementara AI menerapkan pola **klarifikasi transparan**: memprioritaskan regulasi tahun terbaru di awal jawaban, lalu tetap menampilkan sumber lama bila relevan **disertai catatan perbedaan tahun & pengingat verifikasi keberlakuan resmi**. Status tegas `Active`/`Revoked` (memanfaatkan `metadata/legal_relations.json`) diaktifkan setelah verifikasi tim hukum. |
| **5** | **Isolasi Artefak Terstruktur & Koreksi Manual Admin** | Kolom `tax_tags TEXT[]` juga diterapkan pada `km_structured_artifacts` (`tables/*.csv`, `rules/`, `services/`, `forms/`). Tab **Dokumen** di `/admin` menampilkan badge `tax_tags`, filter `OTHER`, dan tombol koreksi tag manual (*human override*). |

---

## 4. Rancangan Sistem Evaluasi 3-Lapis & Pemanfaatan Tab `Data & Evaluasi`

### 4.1 Prinsip Pemisahan Pengetahuan vs Pemahaman Bahasa
- **Knowledge Base (KM → RAG PostgreSQL):** menyimpan seluruh regulasi, tarif, pasal, dan tabel yang berubah tiap tahun — diperbarui cukup lewat upload tanpa melatih ulang model.
- **Tab `Data & Evaluasi`:** dipakai untuk **memperkaya pemahaman sistem terhadap bahasa, kebiasaan, slang, dan pola pertanyaan nyata warga** serta **mengukur akurasi retrieval & jawaban secara objektif** — **bukan** untuk menanamkan hafalan regulasi ke bobot LLM.

### 4.2 Hasil Audit `golden_dataset.json` Historis
- File lama (`commit eca4645`, 27 Oktober 2026) berisi 8 soal sintetis (`GD-001` s.d. `GD-008`) yang telah dikosongkan (`[]`) pada 28 Oktober 2026 karena memuat contoh fiktif (*SCBD Lot 9*), perhitungan NJKP non-hunian yang keliru (40% alih-alih 60% sesuai Pergub 17/2024), serta penomoran pasal yang tidak sesuai Perda DKI No. 1/2024.
- **Keputusan:** Struktur JSON (`id`, `tema_pajak`, `kategori`, `pertanyaan`, `kunci_jawaban`, `kata_kunci_wajib`, `referensi_regulasi`) **dipertahankan**, namun seluruh isinya akan **disusun ulang dan diverifikasi 100% dari teks regulasi resmi** pada korpus aktif.

### 4.3 Siklus Evaluasi 3-Lapis (Skala Ribuan–Jutaan Data)
Agar evaluasi tetap akurat meski korpus dan jumlah chat berkembang ke ribuan hingga jutaan data tanpa kerja manual massal, diterapkan siklus 3 lapis:

1. **Lapisan 1 — Evaluator / Ahli Pajak (Manusia):**
   - Menyusun & memvalidasi **50–150 soal emas (*Golden Dataset*)** yang mencakup ~80% pertanyaan paling umum warga dan ~20% kasus jebakan (*edge cases*: slang/typo, multi-turn, regulasi lama vs baru, lintas pajak, *prompt injection*).
   - Di fase operasional, manusia **tidak membaca seluruh riwayat chat** — hanya memeriksa sampel kecil kasus **"bendera merah"** dari Lapisan 3.
2. **Lapisan 2 — Evaluator Otomatis (Mesin, Mengikuti Pola Lapisan 1):**
   - Dijalankan otomatis setiap kali ada upload paket KM baru, perubahan prompt, atau pergantian model:
     - **Pemeriksaan Deterministik:** *Recall@K* pasal/dokumen target, validitas sitasi `[1], [2]`, ketepatan nominal kalkulator `decimal.js`, dan *zero cross-tax leakage*.
     - ***LLM-as-a-Judge* (pola RAGAS):** menilai otomatis *Faithfulness* (anti-halusinasi terhadap sumber), *Answer Relevance*, dan *Context Precision*.
   - Hasil kegagalan pada Lapisan 2 langsung dipakai untuk memperkaya kamus sinonim (`legal-parser.ts`) dan ke depan (opsional) melatih **Reranker** agar makin paham bahasa sehari-hari warga DKI.
3. **Lapisan 3 — Sinyal & Review Pengguna (Produksi):**
   - Mengumpulkan sinyal otomatis dari interaksi nyata: feedback **👍 / 👎**, kejadian `insufficient_evidence`, skor *reranker* rendah, atau skor *LLM-as-a-Judge* di bawah ambang (mis. `< 0,7`).
   - Sekitar **1%–5% kasus bendera merah** masuk antrean review Lapisan 1 → diperbaiki → ditambahkan ke *Golden Dataset* Lapisan 2 sebagai siklus perbaikan berkelanjutan.

---

## 5. Urutan Eksekusi yang Disarankan & Kriteria Kelulusan

| Tahap | Fokus Pekerjaan | Prasyarat / Keputusan | Kriteria Kelulusan (Acceptance Criteria) |
| --- | --- | --- | --- |
| **Tahap A** | **Git Checkpoint & Panen Fase 5 (PBB-P2)** | Persetujuan commit/push v2.0 & KM; panen snapshot 493 dok (atau optimasi KM dulu). | Repo v2.0 & KM tersimpan bersih di GitHub; paket 1-ZIP PBB-P2 terbaru ter-upload bersih tanpa duplikasi. |
| **Tahap B** | **Implementasi Global Upload + Auto-Tagging 3 Lapis (`tax_tags[]`)** | Persetujuan eksekusi rancangan Bagian 3. | Upload global tanpa pilih kategori berhasil; 0 kebocoran antar-pajak; dokumen judul ambigu & pasal ketentuan umum `GENERAL` tertangkap akurat. |
| **Tahap C** | **Structured-Aware RAG & Tab `Data & Evaluasi` 3-Lapis** | Paket 1-ZIP multi-format aktif; 50 soal emas PBB-P2 terverifikasi. | Chat mampu lookup `tables/*.csv`/`services/`/`forms/`; tombol evaluasi menghasilkan skor deterministik + judge otomatis di `/admin`. |
| **Tahap D** | **Verifikasi Regulasi & Pra-Rilis Publik + Ekspansi 5 Pajak** | Diskusi dengan ahli regulasi (status `Active`/`Revoked`); aktivasi `AUTH_ENABLED=true`, OIDC, HTTPS/HSTS. | Penandaan keberlakuan regulasi resmi aktif; kepatuhan pra-produksi UU PDP & PerBSSN 4/2021 terpenuhi; 5 pajak daerah aktif. |
