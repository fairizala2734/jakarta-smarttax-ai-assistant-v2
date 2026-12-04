# PRD — Capaian Pengembangan & Rencana Tahap Lanjutan Jakarta SmartTax AI Assistant

| Metadata | Keterangan |
| --- | --- |
| **Dokumen** | Product Requirements Document (PRD) — Status Capaian & Roadmap Lanjutan |
| **Tanggal** | 1 Desember 2026 |
| **Cakupan Sistem** | KM Collector, JST v1 Original, JST v1 Lite, dan JST v2.0 |
| **Fokus Domain Saat Ini** | PBB-P2 DKI Jakarta & dasar hukum nasional terkait (UU HKPD, Perda, Pergub, Kepgub NJOP/DBKB, SOP layanan) |
| **Dokumen Terkait** | `docs/PHASE4_TEST_SCENARIOS.md` (Rencana Uji & Benchmark Fase 4) |

---

## 1. Ringkasan Eksekutif

Per **1 Desember 2026**, fondasi arsitektur produksi **Jakarta SmartTax AI Assistant v2.0** (`NestJS 11 + PostgreSQL 16/pgvector + ONNX Runtime + llama.cpp + Next.js 15`) telah selesai dibangun mencakup **PRD Fase 1 hingga Fase 3** dengan paritas alur RAG 1-to-1 terhadap v1. Bersamaan dengan itu, **KM Collector** telah ditingkatkan untuk menghasilkan paket dataset **1-ZIP multi-format** khusus PBB-P2 (termasuk ekstraksi tabel CSV hanya versi tahun terbaru, aturan terstruktur, layanan, relasi regulasi, dan formulir), serta penerima dataset tersebut telah disiapkan dan dipublikasikan ke **v1 Original**, **v1 Lite**, dan **v2.0**.

### Status Lintas Ekosistem

| Komponen | Lokasi / Branch | Status Terkini | Catatan Verifikasi |
| --- | --- | --- | --- |
| **KM Collector** | `D:\jakarta-smarttax-knowledge-management` | **Aktif Berjalan (`Running`)** | Upgrade fokus PBB-P2, `reformat.py`, & `dataset_enricher.py` (15/15 unit test lulus); dipantau cron 3-jam dengan auto-resume. |
| **JST v1 Lite** | `D:\jakarta-smarttax-ai-assistant-lite` (`main` `5e66d56`) | **Siap & Pushed ke GitHub** | Penerima dataset multi-format KM siap (`1/1` test lulus); seluruh perbaikan audit & sitasi sudah ter-push bersih. |
| **JST v1 Original** | `D:\jakarta-smarttax-ai-assistant` (`feat/rag-intelligence-dashboard` `15e2caf`) | **Siap & Pushed ke GitHub** | Penerima dataset multi-format KM siap (`1/1` test lulus); paritas penuh dengan v1 Lite & sudah ter-push bersih. |
| **JST v2.0** | `D:\jakarta-smarttax-ai-assistant-v2` (`main`, lokal) | **Fase 1–3 Selesai, Siap Fase 4** | `nest build` 0 error, Vitest `17/17`, FE `83/83`, `124` dokumen / `826` chunk ter-embed di PostgreSQL; menunggu uji & benchmark Fase 4. |

---

## 2. Pencapaian Hari Ini (1 Desember 2026)

### 2.1 Pembangunan JST v2.0 (PRD Fase 1–3)

1. **Infrastruktur Data & Antrean (Fase 1):**
   - PostgreSQL 16 (`docker/docker-compose.yml`, container `jst-v2-postgres`) aktif dengan ekstensi `vector`, `pg_trgm`, dan `pgcrypto`, indeks HNSW cosine, GIN `tsvector`, GIN `pg_trgm`, antrean background `pg-boss`, serta tabel `km_structured_artifacts`.
2. **Backend NestJS 11 & Mesin Retrieval/Inferensi (Fase 2):**
   - Modul inti selesai: `DatabaseModule`, `BossService`, `HealthModule` (`/api/health`, `/api/ready`), `AuthModule`, `KnowledgeModule`, `RetrievalModule`, `CalculatorModule`, `InferenceModule`, `ConversationsModule`, dan `ChatModule`.
   - Retrieval hibrida (`pgvector` + `tsvector` + `pg_trgm` + boost `[Pasal N]` + alias `UU HKPD` → `UU 1/2022` + split comparison `legal_queries` + guard `missing_requested_doc` + ekspansi pasal tetangga) menggunakan ONNX lokal (`multilingual-e5-small-onnx` & `reranker-int8-onnx`, `RERANK_MIN_LOGIT = -5.0`).
   - Runtime LLM standalone `llama.cpp` (`llama-server.exe` `b12887`) dengan model `qwen3-1.7b-q4_k_m.gguf` dan antrean inferensi FIFO (`InferenceQueueService`).
   - Kalkulator deterministik `decimal.js` (`tryExtractAndCalculate`) serta riwayat percakapan dengan optimistic locking (HTTP `409`) dan peringkasan memori room via `pg-boss`.
3. **Paritas Perilaku v1 & Frontend Next.js 15 (Fase 3):**
   - Porting 1-to-1 `fastRoute`, semantic router, navigasi lintas kategori pajak (`explicitOtherTax`), evidence reuse multi-turn, prompt ringkas v1, event status/heartbeat, dan penomoran ulang sitasi berurutan (`[1], [2], ...`).
   - Frontend Next.js 15 terintegrasi di `:3002` dengan rewrite `/api/:path*`.
   - Korpus awal `124` dokumen aktif / `826` chunk telah di-ingest dan `826/826` ter-embed di PostgreSQL.
4. **Kesiapan Uji Fase 4:**
   - Penyusunan skenario pengujian formal 12 skenario fungsional + 4 skenario teknis/konkurensi di `docs/PHASE4_TEST_SCENARIOS.md`.

### 2.2 Upgrade KM Collector — Fokus PBB-P2 & Paket 1-ZIP Multi-Format

1. **Ekspansi Cakupan PBB-P2:**
   - Pembaruan `km/topic_screen.py` dan `km/web_policy.py` agar menangkap istilah penting PBB-P2 (`NJOP`, `ZNT`, `DBKB`, kelas bumi/bangunan, `SPOP`/`LSPOP`) sambil tetap menyaring noise non-PBB.
2. **Structure-Aware Reformatting (`km/reformat.py`):**
   - Menata ulang teks hasil ekstraksi menjadi struktur hukum yang bersih (BAB, Pasal, Ayat, Huruf, dan konsistensi tabel) sebelum pengemasan.
3. **Pengaya Dataset Multi-Format dalam 1 ZIP (`km/dataset_enricher.py`):**
   - Mengekspor artefak sesuai jenis datanya dalam satu arsip ZIP terpadu:
     - `tables/*.csv`: ekstraksi tabel terstruktur dengan kebijakan **hanya menyimpan versi tahun terbaru** bila terdapat beberapa versi tahun (mis. Kepgub NJOP 2023 menggantikan 2022).
     - `rules/`: aturan tarif, batas nilai, dan ketentuan pokok terstruktur (JSON).
     - `services/`: prosedur layanan, syarat berkas, dan alur permohonan (JSON).
     - `metadata/`: relasi antar regulasi (`mencabut`, `mengubah`, `merujuk`).
     - `forms/`: daftar dan panduan formulir (`SPOP`, `LSPOP`, dsb.).
   - Validasi unit test `test_reformat`, `test_dataset_enricher`, dan `test_knowledge`: **15/15 lulus**.
   - Run baru KM Collector sudah dimulai oleh operator dan dipantau otomatis oleh cron 3-jam dengan auto-resume.

### 2.3 Kesiapan Penerima Multi-Format di v1 Lite, v1 Original & v2.0

1. **v1 Lite & v1 Original:**
   - Menambahkan `persist_structured_artifacts(...)` pada `backend/app/km_ingestion.py` untuk menyimpan `services/`, `rules/`, `metadata/`, `forms/`, dan `tables/*.csv` ke `data/uploads/km-structured/<domain>/<fingerprint>/` beserta indeks `latest.json`.
   - Menambahkan `backend/tests/test_km_structured_receiver.py` (**1/1 lulus** di kedua repo).
   - Seluruh perubahan di-commit dan di-push bersih ke GitHub (`Lite: 5e66d56`, `Original: 15e2caf`).
2. **v2.0:**
   - `KmIngestionService` telah mem-parsing dan menyimpan artefak JSON/CSV ke tabel PostgreSQL `km_structured_artifacts` dan mengekspos endpoint `GET /api/rag/structured`.

---

## 3. Rencana Pengembangan Selanjutnya (Roadmap)

### Fase 4 — Pengujian Fungsional, Konkurensi & Benchmark Head-to-Head v2.0 vs v1 Lite
- **Tujuan:** Memverifikasi secara objektif bahwa JST v2.0 siap menggantikan/melengkapi arsitektur v1 tanpa penurunan kualitas jawaban dan dengan stabilitas konkurensi lebih tinggi.
- **Ruang Lingkup Pekerjaan:**
  1. Menjalankan **12 skenario fungsional utama** (`docs/PHASE4_TEST_SCENARIOS.md` Bagian A) pada v2.0 dan membandingkan hasilnya dengan v1 Lite.
  2. Menjalankan **4 skenario teknis & keamanan** (`docs/PHASE4_TEST_SCENARIOS.md` Bagian B): paritas Top-K retrieval, benchmark latensi (`embed_ms`, `sql_ms`, `rerank_ms`, TTFT, total) & RAM/CPU, uji konkurensi paralel (`5 chat + 5 PATCH history + 5 RAG search`), serta uji validasi upload KM (`.xls` HTTP 400, `>32 MiB` HTTP 413, ZIP korup HTTP 422, idempotensi).
  3. Menyusun **Laporan Progres & Evidence untuk Atasan** yang dipisahkan rapi per **Hari / Fase PRD (Hari 1, Hari 2, Hari 3, Hari 4)**.
- **Kriteria Kelulusan (Acceptance Criteria):**
  - Lulus `>= 11/12` skenario fungsional pada mode `lite` (target `12/12` pada mode `original`).
  - `0` error `database is locked` pada uji konkurensi paralel.
  - HTTP `409` optimistic lock & batas keamanan upload (`400`/`413`/`422`) berfungsi 100%.

### Fase 5 — Integrasi Paket Dataset Multi-Format KM Hasil Run Terbaru
- **Tujuan:** Memasukkan korpus PBB-P2 terbaru beserta artefak terstruktur (`tables/*.csv`, `rules/`, `services/`, `metadata/`, `forms/`) ke seluruh lini asisten.
- **Dependensi:** Menunggu run KM Collector selesai (atau pengambilan snapshot saat cakupan PBB-P2 dinilai mencukupi).
- **Ruang Lingkup Pekerjaan:**
  1. Inspeksi hasil run KM Collector (jumlah dokumen PBB-P2, keberhasilan deduplikasi versi tahun terbaru pada tabel NJOP/DBKB, dan kelengkapan artefak 1-ZIP).
  2. Ekspor paket 1-ZIP multi-format final dan validasi kontrak (`inspect_package`).
  3. Upload paket ke **v1 Original**, **v1 Lite**, dan **v2.0**, lalu verifikasi sinkronisasi jumlah dokumen, chunk, dan entri `km_structured_artifacts` / `latest.json`.
  4. Kalibrasi ulang `RERANK_MIN_LOGIT` bila diperlukan setelah korpus baru masuk.
- **Kriteria Kelulusan:**
  - Upload bersih tanpa duplikasi, versi lama tergantikan otomatis (`supersedes`), dan seluruh artefak multi-format tersimpan serta dapat dibaca melalui endpoint `/api/rag/structured` (v2) dan `latest.json` (v1).

### Fase 6 — Pemanfaatan Aktif Artefak Terstruktur pada Mesin Jawab (Structured-Aware RAG)
- **Tujuan:** Memanfaatkan langsung artefak `tables/*.csv`, `rules/`, `services/`, `metadata/`, dan `forms/` saat menjawab pertanyaan pengguna agar akurasi angka/prosedur meningkat dan beban token LLM turun.
- **Ruang Lingkup Pekerjaan:**
  1. **Lookup Tabel Terstruktur (`tables/*.csv`):** Pencarian deterministik untuk nilai NJOP per kelurahan/jalan, kelas bumi/bangunan, atau komponen DBKB tanpa memotong tabel panjang ke dalam chunk teks biasa.
  2. **Pencocokan Aturan & Relasi (`rules/` & `metadata/`):** Menampilkan peringatan otomatis jika regulasi yang ditanyakan pengguna sudah dicabut/diubah oleh peraturan lebih baru.
  3. **Panduan Layanan & Formulir (`services/` & `forms/`):** Menyajikan daftar syarat berkas dan langkah pengisian `SPOP`/`LSPOP` secara terstruktur dan konsisten.
- **Kriteria Kelulusan:**
  - Pertanyaan lookup tabel/NJOP, status keberlakuan regulasi, dan syarat layanan menjawab dengan data terstruktur yang terverifikasi dan menyertakan referensi dokumen asal.

### Fase 7 — Hardening Produksi, Git Hygiene & Ekspansi 5 Jenis Pajak Daerah
- **Tujuan:** Menyiapkan rilis produksi yang aman dan memperluas cakupan di luar PBB-P2.
- **Ruang Lingkup Pekerjaan:**
  1. **Git Hygiene:** Commit & push perubahan terbaru di repositori **KM Collector** dan repositori **JST v2.0** (setelah verifikasi Fase 4 selesai dan atas persetujuan pengguna).
  2. **Keamanan Rilis Publik:** Aktivasi `AUTH_ENABLED=true`, integrasi Google OAuth produksi, HTTPS/HSTS, dan verifikasi akses developer pada dashboard admin.
  3. **Ekspansi Domain 4 Pajak Lain:** Memperluas crawler, `topic_screen.py`, dan `factual_cue` untuk **PBJT, BPHTB, Reklame, dan Pajak Air Tanah** menggunakan pipeline 1-ZIP multi-format yang sama.

---

## 4. Ringkasan Urutan Eksekusi yang Disarankan

| Urutan | Fokus | Prasyarat | Estimasi / Waktu |
| --- | --- | --- | --- |
| **1** | **Fase 4:** Uji 12 skenario + benchmark v2.0 vs v1 Lite + laporan per Hari/Fase | Server v2.0 & v1 Lite dinyalakan saat sesi uji | Sesi berikutnya (tidak perlu tunggu KM selesai) |
| **2** | **Fase 5:** Panen hasil run KM Collector → upload paket 1-ZIP multi-format ke v1 & v2 | Run KM Collector selesai / snapshot siap | Setelah KM selesai |
| **3** | **Fase 7a:** Commit & push repo KM Collector dan JST v2.0 | Persetujuan pengguna pasca-verifikasi Fase 4 | Setelah Fase 4 lulus |
| **4** | **Fase 6:** Integrasi query aktif ke `tables/*.csv`, `rules/`, `services/`, `metadata/`, `forms/` | Paket multi-format sudah ter-upload (Fase 5) | Tahap lanjutan |
| **5** | **Fase 7b:** Hardening produksi (`AUTH_ENABLED=true`, OAuth) & ekspansi 4 pajak lain | Fase 4–6 stabil | Menjelang rilis produksi |

---

## 5. Risiko & Mitigasi

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| Run KM Collector terhenti / timeout saat scraping panjang | Pengumpulan dokumen PBB-P2 tertunda | Cron pemantau 3-jam aktif dengan auto-resume otomatis dan pencatatan progres. |
| PDF lampiran tabel NJOP berukuran besar (ribuan halaman) | Waktu ekstraksi lama atau ukuran ZIP melewati batas 32 MiB | Terapkan kebijakan hanya versi tahun terbaru + kompresi CSV bersih + evaluasi pemecahan paket bila ukuran mendekati batas 32 MiB. |
| Perbedaan tipis skor tokenizer ONNX JS (v2) vs Python (v1) | Urutan Top-K retrieval sedikit bergeser | Uji paritas Top-3 & Top-6 secara eksplisit di Fase 4 sebelum finalisasi v2.0. |
| Akses publik tanpa autentikasi | Risiko keamanan data & endpoint admin | Wajib aktifkan `AUTH_ENABLED=true` dan Google OAuth sebelum deployment di luar localhost. |
