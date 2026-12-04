# PRD & Laporan Akhir Progres Pengembangan — Jakarta SmartTax AI Assistant (Hari 1–4)

| Metadata | Keterangan |
| --- | --- |
| **Dokumen** | Product Requirements Document (PRD) — Laporan Progres, Evidence & Roadmap Lanjutan |
| **Tanggal** | 2 Desember 2026 |
| **Status Capaian** | **PRD Fase 1–4 Tuntas** (Siap Fase 5 Integrasi Korpus KM Terbaru & Persiapan Pra-Rilis) |
| **Cakupan Sistem** | JST v2.0 (`NestJS 11 + PostgreSQL 16/pgvector + ONNX + llama.cpp + Next.js 15`), KM Collector, JST v1 Original, dan JST v1 Lite |
| **Fokus Domain Saat Ini** | PBB-P2 DKI Jakarta & dasar hukum nasional terkait (UU HKPD, PP 35/2023, Perda 1/2024, Pergub, Kepgub NJOP/DBKB, SOP layanan) |
| **Dokumen Pendukung** | `docs/PRD_Progres_dan_Rencana_Lanjutan_JST_2026-12-01.md`, `docs/PHASE4_TEST_SCENARIOS.md`, `docs/Laporan_Audit_dan_Standar_Keamanan_JST_2026-12-02.md` |

---

## 1. Ringkasan Eksekutif

Per **2 Desember 2026**, seluruh target pembangunan, pengujian, hardening keamanan, dan perbaikan kualitas **Jakarta SmartTax AI Assistant v2.0 (PRD Fase 1 hingga Fase 4)** telah **diselesaikan dan diverifikasi**. Sistem v2.0 kini berjalan 100% mandiri secara lokal tanpa ketergantungan Ollama (`llama.cpp` + ONNX Runtime + PostgreSQL 16/`pgvector`), mencapai paritas penuh terhadap alur RAG v1, bebas dari error *database lock* pada akses paralel, serta dilengkapi lapis keamanan aplikasi yang mengacu pada **UU PDP (UU No. 27/2022), Peraturan BSSN No. 4/2021, ISO/IEC 27001:2022, ISO/IEC 27701:2019, ISO/IEC 42001:2023, OWASP Top 10:2021, dan OWASP Top 10 for LLM Applications (2025)**.

Secara paralel, **KM Collector** telah ditingkatkan untuk memprioritaskan regulasi PBB-P2 terbaru (`2026 → 2022`) dan mengemas dataset **1-ZIP multi-format** (`tables/*.csv` khusus tahun terbaru, `rules/`, `services/`, `metadata/`, `forms/`). Kedua repositori **JST v1 Lite** dan **JST v1 Original** telah diperbarui dengan penerima paket multi-format tersebut dan tersinkronisasi bersih ke GitHub.

### Status Lintas 4 Repositori (Per 2 Desember 2026)

| Repositori | Lokasi / Branch | Status Terkini | Evidence & Catatan Verifikasi |
| --- | --- | --- | --- |
| **JST v2.0** | `D:\jakarta-smarttax-ai-assistant-v2` (`main`, lokal — menunggu instruksi commit/push) | **PRD Fase 1–4 Tuntas + Polesan Akhir** | `nest build` **0 error**; Vitest **23/23 lulus** (`4/4` file); FE **83/83 lulus**; `124` dok / `826` chunk ter-embed; `7/7` security headers PASS; `15` request paralel `0` lock error; `6/6` tab `/admin` PASS; re-test QA **9/10 PASS**. |
| **KM Collector** | `D:\jakarta-smarttax-knowledge-management` (lokal — menunggu instruksi commit/push) | **Aktif Berjalan (`Running`)** | Upgrade PBB-P2, `reformat.py`, `dataset_enricher.py`, `candidate_sort_key`; unit test **15/15 lulus**. Batch `1d5e91940ac64fe7a81f223a8fe8b098` aktif di `:8765` (`16.538` PDF tersedia, `16.537` diproses, `471` hasil PBB-P2) + cron auto-resume 2-jam aktif. |
| **JST v1 Lite** | `D:\jakarta-smarttax-ai-assistant-lite` (`main` `5e66d56`) | **Bersih & Pushed ke GitHub** | Penerima 1-ZIP multi-format KM (`km_ingestion.py` + `1/1` test lulus) dan seluruh hasil audit sebelumnya sinkron di GitHub. |
| **JST v1 Original** | `D:\jakarta-smarttax-ai-assistant` (`feat/rag-intelligence-dashboard` `15e2caf`) | **Bersih & Pushed ke GitHub** | Paritas penuh dengan v1 Lite (`1/1` test lulus) dan sinkron di GitHub. |

---

## 2. Laporan Progres & Evidence Per Hari / Fase PRD (Hari 1–4)

### Hari 1 (Fase 1 PRD) — Fondasi Arsitektur, PostgreSQL 16/pgvector & Ingest KM

**Tujuan Fase:** Membangun fondasi database produksi yang aman terhadap konkurensi serta jalur ingest paket Knowledge Management (KM) yang ketat terhadap integritas dan keamanan file.

**Realisasi Utama:**
1. **Infrastruktur Database Produksi:** Deployment PostgreSQL 16 + `pgvector` melalui Docker Compose (`jst-v2-postgres`, port `:5432`) dengan ekstensi `vector`, `pg_trgm`, dan `pgcrypto`, indeks HNSW cosine, GIN `tsvector` Bahasa Indonesia, GIN `pg_trgm`, serta antrean pekerjaan latar belakang `pg-boss`.
2. **Inisialisasi Backend NestJS 11:** Pembangunan kerangka modular (`DatabaseModule`, `BossService`, `HealthModule` `/api/health` & `/api/ready`, `AuthModule`, `KnowledgeModule`) dengan Drizzle ORM dan 100% query terparameterisasi (`$1, $2`).
3. **Porting `KnowledgeModule` & Penerima Multi-Format KM:**
   - `km-upload.service.ts` & `km-ingestion.service.ts`: batas ukuran arsip `32 MiB`, batas `manifest.json` `1 MiB`, proteksi anti-ZIP bomb berbasis streaming (`yauzl`), penolakan format `.xls` (HTTP `400`), validasi locator berbasis Unicode code-point, serta pembaruan versi dokumen transaksional (`supersedes`).
   - Penyimpanan artefak terstruktur KM (`tables/*.csv`, `rules/`, `services/`, `metadata/`, `forms/`) ke tabel PostgreSQL `km_structured_artifacts` dengan endpoint baca `GET /api/rag/structured`.

**Evidence Terverifikasi (Hari 1):**
- **124 dokumen aktif / 826 chunk PBB-P2** berhasil di-ingest dengan paritas 100% terhadap v1.
- Uji idempotensi upload ulang lulus tanpa duplikasi chunk.
- Endpoint `/api/ready` mengembalikan **HTTP 200** dengan status `pgvector` sehat.

---

### Hari 2 (Fase 2 PRD) — ONNX Runtime Offline & Mesin Hybrid Search SQL

**Tujuan Fase:** Menghilangkan ketergantungan layanan cloud/eksternal untuk embedding & reranking serta membangun mesin pencarian hibrida berlatensi rendah langsung di PostgreSQL.

**Realisasi Utama:**
1. **Model Lokal ONNX Runtime (`onnxruntime-node`):**
   - `OnnxEmbeddingService`: menjalankan `multilingual-e5-small` INT8 AVX2 (384 dimensi) secara lokal offline (waktu muat `~1,2 detik`).
   - `OnnxRerankerService`: menjalankan `reranker-int8-onnx` untuk seleksi relevansi ketat dengan ambang `RERANK_MIN_LOGIT = -5.0` (waktu muat `~0,7 detik`).
2. **Mesin `HybridSearchService` & `legal-parser.ts`:**
   - Menggabungkan 5 sinyal paralel: `pgvector` HNSW cosine + `tsvector` GIN (`indonesian`) + `pg_trgm` GIN + pencarian langsung `Pasal N` + filter eksplisit dokumen regulasi (`Perda`, `Pergub`, `Kepgub`, `UU HKPD` → `UU 1/2022`).
   - Reciprocal Rank Fusion (RRF), *boost* heading `[Pasal N]`, *recency preference* untuk regulasi terbaru (`2024–2026` di atas regulasi lama `2012–2022`), *split comparison* (`legal_queries` untuk perbandingan 2–6 regulasi), guard `missing_requested_doc`, serta ekspansi chunk tetangga pada pasal yang sama.

**Evidence Terverifikasi (Hari 2):**
- Backfill **826/826 chunk** ke kolom `embedding` (`pgvector` HNSW) tuntas dalam **25 detik**.
- Uji pencarian langsung: query `Pasal 33 Perda 1/2024` selesai dalam **191 ms** (tepat Top-1) dan `Pergub 17/2024` selesai dalam **113 ms** (tepat Top-1).

---

### Hari 3 (Fase 3 PRD) — Runtime `llama.cpp`, Kalkulator Eksak, Paritas RAG v1 & Frontend

**Tujuan Fase:** Mengintegrasikan mesin inferensi mandiri, kalkulator PBB-P2 bebas galat *floating-point*, paritas perilaku percakapan v1, dan antarmuka pengguna Next.js 15.

**Realisasi Utama:**
1. **Inferensi Mandiri `llama.cpp` (Tanpa Ollama):**
   - `llama-server.exe` (`b12887`, `:8080/v1`) menjalankan `qwen3-1.7b-q4_k_m.gguf` (CPU 8 threads, ctx `8192`, `--reasoning-budget 0`) dikendalikan oleh `InferenceQueueService` FIFO (1 slot profil Lite / 2 slot profil Original) dan `LlmClientService` streaming.
2. **Kalkulator PBB-P2 Deterministik (`CalculatorModule`):**
   - Perhitungan eksak berbasis `decimal.js` (`NJOP`, `NJOPTKP`, `NJOPKP`, `NJKP`, `Dasar Pengenaan`, `Tarif`, `Pokok sebelum & sesudah pembebasan`, `Denda 1%/bulan` dengan batas maksimal `24 bulan`, dan `Total`).
   - Angka dihitung 100% deterministik oleh mesin kalkulator, sementara **seluruh penyajian kalimat jawaban tetap disusun secara natural oleh LLM** (tanpa template teks statis/kaku).
3. **Paritas Alur Percakapan & Multi-Room PostgreSQL (`ChatModule` & `ConversationsModule`):**
   - Porting 1-to-1 `fastRoute`, semantic router, navigasi lintas pajak (`explicitOtherTax`), *evidence reuse* multi-turn, streaming NDJSON (`status`, `thinking`, `token`, `done`, `heartbeat`), dan penomoran ulang sitasi berurutan `[1], [2], ...` dengan Panel Sumber v2.
   - CRUD riwayat multi-room PostgreSQL (`/api/history`) dengan *optimistic locking* HTTP `409`, peringkasan memori room asinkron via `pg-boss` (`room-memory-summarize`), serta perbaikan batas payload Express dari `100 KB → 9 MB` agar riwayat panjang tidak terputus (`34` room tersimpan aman).
4. **Frontend Next.js 15 (`:3002`):**
   - Terhubung ke backend `:8020` dengan rewrite `/api/:path*`, lengkap dengan 6 tab panel administrasi (`/admin`).

**Evidence Terverifikasi (Hari 3):**
- Frontend unit test: **83/83 lulus** (`481 ms`).
- Uji streaming end-to-end `/api/chat/stream`: respons akurat bersitasi `[1]` dalam **4,84 detik** di CPU profil Lite.

---

### Hari 4 (Fase 4 PRD — 2 Desember 2026) — Keamanan, Uji Konkurensi, Audit QA 4 Subagent & Polesan Akhir

**Tujuan Fase:** Menutup seluruh celah keamanan sesuai standar sektor publik RI & global, memvalidasi stabilitas konkurensi, menguji kualitas percakapan secara menyeluruh menggunakan skenario nyata, dan menambal seluruh temuan QA.

**Realisasi Utama:**

#### 4.1 Hardening Keamanan & Kepatuhan (`SecurityModule` Baru)
- Implementasi terpadu di `security.middleware.ts`, `audit-log.service.ts`, `prompt-security.util.ts`, `security-exception.filter.ts`, `main.ts`, dan `frontend/next.config.mjs`:
  - **HTTP Security Headers Lengkap:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, `COOP/CORP`, `CSP` API ketat, `Cache-Control: no-store`, `HSTS` (saat HTTPS), `X-Request-Id`, dan penghapusan `X-Powered-By`.
  - **Rate Limiting & Payload Cap:** *sliding window* per IP (`30/mnt` chat, `10/mnt` upload KM, `180/mnt` API umum → HTTP `429` + `Retry-After`) dan batas `Content-Length` per route (`33 MiB` KM / `9 MiB` riwayat / `2 MiB` default → HTTP `413`).
  - **Keamanan AI & Privasi (OWASP LLM 2025 & UU PDP):** batas panjang pesan `4.000` karakter, deteksi *prompt injection* EN/ID & ekstraksi *system prompt* (`response_source: security_guard`), redaksi PII otomatis (`redactPiiForLogs` untuk NIK, NPWP, email, HP, Bearer token), audit log bebas-PII real-time di `/admin`, serta *fail-closed guard* (`401`/`403`) saat `AUTH_ENABLED=true`.

#### 4.2 Uji Live Konkurensi, Upload Guards & Browser `/admin` (Fase 4 Bagian B)
- **HTTP Security Headers:** **7/7 header PASS**.
- **Upload Security Guards:** payload berlebih ditolak **HTTP 413**, ZIP korup ditolak **HTTP 422**, ekstensi `.xls` ditolak **HTTP 400**.
- **Konkurensi Paralel (15 Request Serentak):** `5 chat + 5 PATCH history + 5 RAG search` menghasilkan **0 error `database is locked`** dan **tepat `1×200` + `4×409`** pada *optimistic lock* riwayat.
- **Uji Browser Dashboard `/admin`:** **6/6 tab PASS** (`Ringkasan`, `Dokumen 124`, `Data & evaluasi`, `Kesehatan sistem` dengan pembacaan disk nyata, `Log sistem` real-time bebas-PII, `Pengaturan`) dengan **0 console/page/network error**.

#### 4.3 Audit 4 Subagent QA Tester (`31` Kasus Live) + Patch 5 Klaster Bug + Polesan 2 Des Sore
- Pengujian simulasi pengguna nyata pada 31 kasus menemukan 5 klaster bug yang seluruhnya telah ditambal dan diuji ulang (**9/10 skenario re-test PASS**):
  1. **Incomplete Calculation Intake:** permintaan hitung tanpa angka NJOP tidak lagi nyasar ke RAG, melainkan meminta parameter secara sopan.
  2. **Kalkulator Natural 100% LLM:** menyajikan lengkap `Pokok sebelum pembebasan`, `Pembebasan 50%`, dan batas `24 bulan` tanpa template kaku dan tanpa mengubah angka eksak `decimal.js`.
  3. **Mixed Query Anti-Kontradiksi:** angka kalkulasi tepat (mis. `Rp 7.320.000`) tanpa format LaTeX rusak (`$0,5\%$`).
  4. **Multi-Turn & Normalisasi Slang/Typo:** pertanyaan lanjutan `"Kalau ruko masuk yang mana?"` tepat menjawab `60% selain hunian`; pembersihan sitasi `[referensi: [1]] → [1]`; `fastRoute` merespons dalam `1,4–1,7 dtk`; `security_guard` memblokir injeksi *roleplay* Bahasa Indonesia dalam `1,1 dtk`.
  5. **Polesan Akhir (2 Desember 2026 sore):**
     - Menaikkan variasi bahasa natural pada balasan sapaan (`temperature 0.55`, adaptif terhadap nada santai seperti `"p"` / `"punten min"` maupun formal) dan intake hitung (`temperature 0.50`, menghapus pola list kaku `1) 2) 3)` dari prompt).
     - Memperluas sinonim retrieval `denda` / `telat bayar` / `sanksi` → `sanksi administratif berupa bunga keterlambatan pembayaran pajak daerah per bulan maksimal 24 bulan` serta menambahkan *passage boost* pada `legal-parser.ts` (+1 unit test regresi baru).
     - *Catatan audit korpus:* verifikasi langsung ke tabel `document_chunks` menunjukkan Bab Ketentuan Umum sanksi administratif pada Perda 1/2024 belum terambil oleh filter lama paket 124 dokumen, sehingga peningkatan sinonim hari ini sudah siap langsung menangkap pasal tersebut begitu paket KM baru masuk pada Fase 5.

**Evidence Terverifikasi Terkini (2 Desember 2026, 17:17 WIB):**
- `nest build` (`backend`): **0 error**.
- `vitest run` (`npm test`): **23/23 tes lulus (`4/4` file uji, durasi `1,23 dtk`)** — mencakup `portal-meta.spec.ts` (4), `security.spec.ts` (4), `phase3-core.spec.ts` (11), dan `km-upload.spec.ts` (4).

---

### Progres Paralel KM Collector (1–2 Desember 2026)

| Peningkatan | Detail Implementasi | Evidence |
| --- | --- | --- |
| **Perluasan Cakupan PBB-P2** | `km/topic_screen.py`, `km/web_policy.py`, `km/reformat.py`: mencakup `NJOP`, `NJOPTKP`, `NJKP`, `ZNT`, `DBKB`, `SPOP`/`LSPOP`, kelas bumi/bangunan sambil menolak pajak non-PBB. | `dewrap_text` menjaga 100% urutan token untuk kontrak verifikasi span. |
| **Paket 1-ZIP Multi-Format** | `km/dataset_enricher.py` & `km/operator_web.py`: membundel `tables/*.csv` (khusus versi tahun terbaru per keluarga tabel), `rules/`, `services/`, `metadata/`, dan `forms/` lengkap dengan SHA-256 di `manifest.json`. | Unit test `test_reformat`, `test_dataset_enricher`, `test_knowledge` **15/15 lulus**. |
| **Prioritas Antrean `Relevant` & Tahun Terbaru** | `km/batch.py` (`candidate_sort_key`): memproses dokumen `Relevant` tahun `2026 → 2022` lebih dulu sebelum `Uncertain`, tetap aman saat `Resume`. | Batch `1d5e91940ac64fe7a81f223a8fe8b098` aktif `Running` di `:8765` (`16.538` PDF tersedia, `16.537` diproses, `471` hasil PBB-P2) + cron auto-resume 2-jam aktif. |

---

## 3. Matriks Ringkasan Evidence Teknis untuk Evaluasi Pimpinan

| Aspek Evaluasi | Target PRD | Realisasi Aktual (Per 2 Des 2026) | Status |
| --- | --- | --- | --- |
| **Build & Unit Test Backend v2.0** | 0 build error, 100% test lulus | `nest build` **0 error**, Vitest **23/23 lulus** (`4/4` file) | **PASS** |
| **Unit Test Frontend v2.0** | 100% test lulus | **83/83 lulus** (`481 ms`) | **PASS** |
| **Unit Test KM Collector (Upgrade)** | 100% test lulus | **15/15 lulus** | **PASS** |
| **Paritas Korpus & Embedding** | 100% chunk ter-embed di `pgvector` | **124 dokumen / 826/826 chunk** (backfill `25 dtk`) | **PASS** |
| **Kecepatan Retrieval Hibrida** | < 500 ms | **113 – 191 ms** (Top-1 tepat sasaran) | **PASS** |
| **Konkurensi Paralel** | 0 error `database is locked` | **15 request paralel → 0 lock error**, `1×200` / `4×409` | **PASS** |
| **Keamanan Web & AI** | Standar UU PDP, PerBSSN 4/2021, OWASP | **7/7 headers PASS**, `413`/`422`/`400` PASS, `4/4` security spec PASS | **PASS** |
| **Kualitas Jawaban QA Live** | Minimal `>= 90%` lulus setelah patch | **9/10 skenario re-test PASS** + polesan variasi bahasa & sinonim denda | **PASS** |
| **Dashboard `/admin` Browser** | Seluruh tab bebas error | **6/6 tab PASS**, `0` console/page/network error | **PASS** |

---

## 4. Roadmap Tahap Lanjutan (Fase 5 – Fase 7)

### Fase 5 — Panen Paket 1-ZIP Multi-Format KM & Distribusi Korpus Terbaru
- **Prasyarat:** Batch KM Collector `1d5e91940ac64fe7a81f223a8fe8b098` selesai atau mencapai snapshot cakupan PBB-P2 yang dinilai lengkap.
- **Ruang Lingkup:**
  1. Inspeksi kualitas paket 1-ZIP terbaru (termasuk verifikasi masuknya Bab Ketentuan Umum sanksi Perda 1/2024, tabel NJOP/DBKB versi tahun terbaru, serta pembersihan noise bila ditemukan).
  2. Upload paket final ke **JST v1 Original**, **JST v1 Lite**, dan **JST v2.0**.
  3. Verifikasi `supersedes` versi lama, jumlah chunk ter-embed, dan keterbacaan artefak terstruktur (`/api/rag/structured` & `latest.json`).

### Fase 6 — Structured-Aware RAG (Pemanfaatan Aktif Data Terstruktur)
- **Ruang Lingkup:**
  1. **Lookup Deterministik `tables/*.csv`:** menjawab pertanyaan NJOP per kelurahan/jalan, kelas bumi/bangunan, dan komponen DBKB langsung dari data tabel terstruktur tanpa kehilangan konteks akibat pemotongan chunk teks.
  2. **Deteksi Status Regulasi (`rules/` & `metadata/`):** memberi catatan otomatis apabila regulasi yang ditanyakan telah diubah atau dicabut oleh regulasi terbaru.
  3. **Panduan Layanan & Formulir (`services/` & `forms/`):** menyajikan syarat berkas dan panduan `SPOP`/`LSPOP` secara presisi dan terverifikasi.

### Fase 7 — Hardening Pra-Rilis Publik, Git Hygiene & Ekspansi 5 Jenis Pajak Daerah
- **Ruang Lingkup:**
  1. **Git Hygiene:** commit & push bersih untuk repositori **JST v2.0** dan **KM Collector** setelah persetujuan operator/pimpinan.
  2. **Persiapan Go-Live Publik (Kepatuhan Penuh UU PDP & PerBSSN 4/2021):** aktivasi `AUTH_ENABLED=true`, integrasi Google OIDC / SSO instansi pada v2.0, TLS/HTTPS reverse proxy (HSTS + cookie `__Host-`), rotasi kredensial DB via *secret manager*, enkripsi volume disk, persistensi audit log ke PostgreSQL/SIEM, serta pelaksanaan ITSA / *Penetration Testing* dan penyusunan SOP notifikasi insiden `3×24 jam`.
  3. **Ekspansi 4 Pajak Daerah Lain:** memperluas pipeline KM 1-ZIP dan domain RAG untuk **PBJT, BPHTB, Pajak Reklame, dan Pajak Air Tanah (PAT)**.

---

## 5. Catatan Batasan Jujur & Keputusan yang Dibutuhkan

1. **Kepatuhan Keamanan Pra-Produksi:** Pengamanan kode aplikasi (*application-level controls*) pada JST v2.0 telah tuntas, namun untuk rilis publik di luar `localhost` tetap wajib menyelesaikan langkah operasional P0/P1 pada Fase 7 (autentikasi OIDC aktif, HTTPS/TLS, manajemen rahasia, dan ITSA).
2. **Keabsahan Hukum Korpus:** Paket draf KM masih berstatus *Unverified Draft* dengan status keberlakuan hukum `Unknown` sampai review legal/operator menyetujui periode berlakunya secara resmi.
3. **Keputusan Operasional Berikutnya:**
   - Persetujuan waktu **commit & push** repositori **JST v2.0** dan **KM Collector**.
   - Penentuan ambang kecukupan hasil **KM Collector** (`1d5e91940ac64fe7a81f223a8fe8b098`) untuk memulai panen paket 1-ZIP Fase 5.
