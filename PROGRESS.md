# Progress — Jakarta SmartTax AI Assistant v2.0

## 📍 LAST STATE
- **Diperbarui:** 2026-12-04 13:36 WIB (Anti-Gravity Gemini)
- **Fokus:** **JST v2.0 Siap Dual-Profile (`lite` & `original`)!** Seluruh aset Profil Original (`llama.cpp b12974 Vulkan GPU`, `gemma-4-E4B-it-Q4_K_M.gguf`, `BAAI/bge-m3` ONNX INT8 1024-dim, `BAAI/bge-reranker-v2-m3` ONNX INT8) terpasang rapi berdampingan dengan aset Lite, lengkap dengan auto-deteksi model ONNX, auto-sync kolom `pgvector` (`384 ↔ 1024`), auto-backfill startup, dan skrip switch 1-baris.
- **Branch & Repo:** `D:\jakarta-smarttax-ai-assistant-v2` (branch `main`, pengembangan lokal penuh).
- **Cron KM:** Dimatikan (`task-30` selesai setelah batch KM `1d5e91940ac64fe7a81f223a8fe8b098` rampung 100% pada 08:03 WIB).
- **Arsitektur v2.0 (profil Lite CPU; dinyalakan/dimatikan manual oleh user):**
  - PostgreSQL 16 + `pgvector` (`jst-v2-postgres`, port `5432`) + **`122` dokumen aktif (`0` superseded, `0` noise lama) / `1.742 / 1.742` chunk ter-embed (`100%`)** + `km_structured_artifacts` (`44` legal_relations bebas pelanggaran hierarki, `57` rules, `6` services, `4` forms, `2` tables).
  - `llama-server` (`llama.cpp` b12887, `:8080/v1`, `qwen3-1.7b-q4_k_m.gguf`) + NestJS 11 (`:8020`) + Next.js 15 (`:3002`).
- **Validasi Terkini (2026-12-04):**
  - Backend `nest build`: **0 error**; Vitest: **31/31 lulus** (`6/6` file uji, `1,21 dtk`, termasuk `test/ocr-normalize.spec.ts` `3/3`).
  - `/api/ready`: `ready`, `122` active docs, `1.742 / 1.742` embedded (`100%`).
- **Next Step:**
  1. User **restart backend `:8020`** agar 7 perbaikan hari ini aktif live, lalu re-test skenario yang sempat bermasalah (kalkulator + follow-up ruko, denda telat bayar, relasi Kepgub 857/2025, sapaan bantuan, keberatan/pembetulan).
  2. Diskusi prioritas penyempurnaan lokal berikutnya (parser tabel NJOP `(x, y)` `Kepgub 27/2026`, Whitelist+Blacklist KM multi-pajak, atau evaluasi model lokal lebih besar).

---

## 📊 Ringkasan Progres Per Fase (Sesuai Struktur PRD v2.0)

### Fase 1 (Hari 1) — Fondasi, DB PostgreSQL 16 & Ingest KM ✅
- Docker Compose `pgvector/pgvector:pg16` + ekstensi `vector`, `pg_trgm`, `pgcrypto`.
- Init NestJS 11 + Drizzle ORM + `pg-boss` + `GET /api/health` & `GET /api/ready`.
- Port `KnowledgeModule` (`km-upload.service.ts`, `km-ingestion.service.ts`, `portal-meta.ts`): cap 32 MiB, manifest 1 MiB, anti ZIP bomb streaming `yauzl`, tolak `.xls` HTTP 400, Unicode code-point locator, `supersedes` transaksional.
- Bukti: **124 dokumen aktif / 826 chunk PBB-P2** ter-ingest (paritas 100% v1), uji idempotensi lulus.

### Fase 2 (Hari 2) — ONNX Runtime & Hybrid Search SQL ✅
- Integrasi `onnxruntime-node` + `@huggingface/transformers` lokal offline: `multilingual-e5-small` INT8 AVX2 (384-dim, load 1.2s) & `rerank-indonesia` ONNX (load 0.7s).
- Backfill **826/826 chunk** ke kolom `embedding` (`pgvector` HNSW) dalam **25 detik**.
- Port `legal-parser.ts` (dari `retrieval_text.py`) + `HybridSearchService`: gabungan `pgvector` HNSW cosine + `tsvector` GIN Indonesian + `pg_trgm` GIN + boost `[Pasal N]` + ONNX Reranker.
- Bukti: Query `Pasal 33 Perda 1/2024` (**191 ms**) dan `Pergub 17/2024` (**113 ms**) tepat sasaran di top-1.

### Fase 3 (Hari 3) — InferenceQueue, Kalkulator, Chat NDJSON & Frontend ✅
- `InferenceModule`: klien streaming OpenAI-compatible (`/v1/chat/completions`) + `InferenceQueueService` FIFO (1 slot Lite / 2 slot Original).
- `CalculatorModule`: kalkulator PBB-P2 deterministik memakai `decimal.js` (`pokok`, `denda`, `total` eksak).
- `ConversationsModule` & `MemoryModule`: CRUD `/api/history` + optimistic lock `HTTP 409` + worker `pg-boss` `room-memory-summarize`.
- `ChatModule`: `POST /api/chat/stream` NDJSON (`status`, `thinking`, `token`, `done`) + `remapSequentialCitations` `[1], [2], ...` + Panel Sumber v2.
- `AuthModule`: mode lokal `AUTH_ENABLED=false` (`/api/auth/session`).
- Frontend Next.js di `v2/frontend` (`:3002`) dengan `/api/*` rewrite ke `:8020`; **83/83 tes FE lulus**.

### Fase 4 (Hari 4) — Keamanan, Uji Konkurensi, Audit QA 4 Subagent & Polesan Akhir ✅
- `SecurityModule` (UU PDP, PerBSSN 4/2021, ISO 27001/27701/42001, OWASP Top 10 & LLM 2025), uji live `7/7` headers, upload guard `413`/`422`, konkurensi `15` request paralel (`0` lock error, `1×200`/`4×409`), `6/6` tab `/admin` PASS.
- Audit 4 subagent QA (`31` kasus) + patch 5 klaster bug (`9/10` re-test PASS) + polesan variasi bahasa natural (sapaan & intake hitung) + sinonim retrieval `denda`/`telat` → `sanksi administratif berupa bunga`.
- Laporan Akhir Progres & Evidence untuk Atasan (Hari 1–4): `docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-02.md` & `.docx`.

---

## 📅 DAILY LOG - 2026-12-01
- Anti-Gravity Gemini — Cron KM & Hari 1–3 PRD v2.0 (End-to-End Prototype):
  - Mengaktifkan ulang cron KM 4-jam (`0 */4 * * *`).
  - Menyelesaikan Fase 1 (PostgreSQL 16 + NestJS + Drizzle + `pg-boss` + `/api/ready` + `KmUploadModule` + ingest 124 dok / 826 chunk).
  - Menyelesaikan Fase 2 (`onnxruntime-node` E5-small + Reranker ONNX + backfill 826 chunk + Hybrid Search SQL + boost `[Pasal N]`).
  - Menyelesaikan Fase 3 (`InferenceQueue` + `LlmClientService` + `CalculatorService` `decimal.js` + `ConversationsModule` 409 lock + `ChatModule` NDJSON + sequential citation + Frontend Next.js `:3002` + `/api/*` rewrite).
  - Validasi: BE `nest build` 0 error, Vitest 11/11 lulus, FE 83/83 lulus, live `/api/ready` 200, live `/api/chat/stream` 4.84s akurat dengan sitasi `[1]`.
- Anti-Gravity Gemini — Penerima paket dataset multi-format KM (`km_structured_artifacts` PostgreSQL + `parseCsvToObjects` di `km-ingestion.service.ts` + `GET /api/rag/structured` di `knowledge.controller.ts`): `nest build` 0 error, Vitest **17/17 lulus**.

## 📅 DAILY LOG - 2026-12-02
- Anti-Gravity Gemini — Polesan ringan v2.0 & PRD Laporan Akhir Hari 1–4:
  - `backend/src/chat/chat.service.ts`: menaikkan variasi bahasa natural pada balasan sapaan (`temperature 0.55`, adaptif terhadap nada santai/formal) dan intake kalkulator (`temperature 0.50`, menghapus pola list kaku `1) 2) 3)`).
  - `backend/src/retrieval/legal-parser.ts` & `backend/test/phase3-core.spec.ts`: memperluas sinonim `denda`/`telat bayar`/`sanksi` → `sanksi administratif berupa bunga` + `passageScore` boost (+4) serta menambahkan unit test regresi. Audit DB menunjukkan Bab Ketentuan Umum sanksi Perda 1/2024 belum masuk di paket lama 124 dokumen dan akan langsung tertangkap begitu paket KM Fase 5 masuk.
  - Menyusun `docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-02.md` dan `docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-02.docx` (`50.967 byte`) terstruktur per Hari/Fase PRD (Hari 1–4).
  - Validasi: `nest build` **0 error**, Vitest **23/23 lulus** (`4/4` file uji, `1,23 dtk`). Berikutnya: commit/push (atas instruksi user) dan Fase 5 panen 1-ZIP KM.

## 📅 DAILY LOG - 2026-12-03
- Anti-Gravity Gemini — Audit KM Collector & PRD Rancangan Pipeline Global + Evaluasi 3-Lapis (tahap perencanaan, tanpa perubahan kode):
  - Audit baca-saja DB KM (`18.282` diproses / `493` hasil PBB-P2, 12/13 pilar utama PBB-P2 masuk, audit Bapenda 120 PDF vs JDIH DKI 8.536 PDF, bottleneck `checkpoint` 20,8 MB) dan audit `golden_dataset.json` historis (`commit eca4645`).
  - Menyusun blueprint `docs/PRD_Rancangan_Pipeline_Global_dan_Evaluasi_JST_2026-12-03.md` & `.docx` (`47.517 byte`) mencakup: (1) 5 optimasi KM Collector, (2) *Global Knowledge Upload* + *Auto-Tagging 3 Lapis Per Chunk* (`tax_tags[]`) dengan chat tetap terkategori + konsep sementara klarifikasi regulasi lama/baru, dan (3) siklus evaluasi 3-lapis tab `Data & Evaluasi`. Berikutnya: menunggu instruksi eksekusi dari user.
- Anti-Gravity Gemini — Fase 5 Upload 1-ZIP Multi-Format KM & Perbaikan Auto-Backfill Embedding:
  - Upload `km-draft-package-ready-20261203.zip` ke JST v2.0 berhasil (`170` dok aktif, `95` superseded, `2.114` chunk aktif, 6 tipe `km_structured_artifacts`).
  - Menjalankan `POST /api/rag/backfill-embeddings`: `2.031/2.031` chunk ter-embed dalam `148,9 dtk` (`/api/ready`: `2.114/2.114` embedded).
  - Menambahkan auto-backfill embedding non-blocking di `backend/src/knowledge/km-ingestion.service.ts` + `knowledge.module.ts` serta *single-flight lock* & filter `d.status = 'active'` di `backend/src/retrieval/hybrid-search.service.ts`.
  - Memperbaiki bug *union-merge* & *skip formatting* di `backend/src/knowledge/km-ingestion.service.ts` agar pembaruan format (`dewrap_text`) dan pemecahan chunk (`::part-1`, `::part-2`) mengganti chunk lama secara utuh (tidak menyisakan `\n` lama atau chunk raksasa `9.789` kar).
  - Menambahkan indikator & progress bar real-time embedding ONNX (`embedded_chunks / active_chunks`, polling `/api/ready` tiap 2,5 dtk) pada `frontend/src/components/KmUploadPanel.tsx`.
  - Validasi: `nest build` **0 error**, Vitest **23/23 lulus** (`1,20 dtk`), FE `tsc --noEmit` **0 error**; pasca re-upload `km-draft-package-ready-20261203.zip` di `:8020`: **`170` dok / `2.006 / 2.006` chunk ter-embed otomatis**, *true hard-wrap* turun ke **`1,0%`** (`21/2.006`), chunk raksasa `9.789` kar lenyap. Berikutnya: Fase 6 *Structured-Aware RAG*.
- Anti-Gravity Gemini — Fase 6 *Structured-Aware RAG*:
  - Menambah `backend/src/retrieval/structured-context.service.ts` (cache 60 dtk per domain, `matchLegalRelations` dari `222` relasi dicabut/diubah, `matchServicesAndForms` dari `services` & `forms`), mendaftarkannya di `retrieval.module.ts`, serta mengintegrasikannya ke `backend/src/chat/chat.service.ts` (menyisipkan `CATATAN TERSTRUKTUR KM` ke konteks LLM secara natural + `structured_context_used` di event `done`).
  - Menambah `backend/test/phase6-structured.spec.ts` (`3/3` lulus).
  - Audit menyeluruh 14 room uji web user + patch 6 klaster temuan (`calculator.service.ts`: `NJOP-nya`, `hitungin`, `hunian 40%`, default `40%`/`60%`; `legal-parser.ts`: alias & boost `NJKP/Pergub 17/2024`, `kelebihan bayar/Pergub 86/2020`, `keberatan/Pergub 115/2017`; `chat.service.ts` & `structured-context.service.ts`: cegah *history bleed* saat ganti topik, anti-halusinasi saat `refs=0`, hapus contoh `"punten min"` + larang panggil user `"min"`, `temperature` sosial `0.35`, dan hapus istilah internal `"Catatan Terstruktur KM"`).
  - Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`5/5` file uji, `2,07 dtk`). Berikutnya: user restart backend `:8020` untuk re-test skenario web yang sebelumnya bermasalah.
  - Polesan gaya respons (`chat.service.ts`): larang label literal `"Pembuka:"` & sapaan waktu pada kalkulator, larang pembuka robotik `"Berdasarkan kutipan yang diberikan"` / tempelan judul CAPSLOCK / `[Referensi: [1] ...]` pada RAG, serta perketat bahasa penutup sosial agar bebas terjemahan harfiah. Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,97 dtk`). Siap restart backend `:8020` oleh user agar seluruh 9 perbaikan aktif bersamaan.
  - Perbaikan 5 temuan lanjutan pasca uji web: (1) `engagement.util.ts` memperluas `fastRoute` agar penutup `"Oke sip, sangat membantu kak."` & `"siap min, makasih banyak ya infonya!"` 100% ke jalur sosial, (2) `structured-context.service.ts` menambah `regulationHierarchyRank` (`UU > PP > Perda/PMK > Pergub > Kepgub/SE`) agar Kepgub tidak pernah diklaim mengubah Perda/PP, (3) `chat.service.ts` menambah `menghitung` di `INCOMPLETE_CALC_RE`, melarang mengaku *"sedang sibuk"* / mengulang sapaan waktu, serta meringkas riwayat assistant pada follow-up ke `220` kar + instruksi fokus lanjutan, (4) `frontend/src/app/page.tsx` menambah guard kirim cepat saat stream aktif (`abortControllersRef.current.has(targetSessionId)`) & membaca `historyForApi` dari `sessionsRef.current` agar riwayat tidak *stale*. Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,21 dtk`), FE `tsc --noEmit` **0 error**.
  - Fix *assistant-turn verbatim echo* pada `qwen3-1.7b` di `chat.service.ts`: menghapus pengiriman `role: 'assistant'` sebelumnya pada `streamSocialOrNavigation` dan `needsHistoryContext` (hanya menyertakan 1 baris konteks pesan user sebelumnya + wajib 100% bahasa Indonesia). Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,24 dtk`).
  - Audit uji penutup 6 kemampuan dasar: 5/6 kemampuan (UU HKPD, Pasal & Ayat Perda 1/2024, Ringkasan Pergub 17/2024, Anti-halusinasi Pergub 888/2026, Referensi sumber) 100% akurat & sitasi tepat; ditemukan & langsung diperbaiki 2 bug di `chat.service.ts`: (1) frasa `"Kalau begitu, ..."` panjang tidak lagi menggabungkan nomor peraturan Turn sebelumnya (`Perda 1/2024`) yang membajak pencarian `"pembebasan pokok PBB-P2 100%"`, (2) hapus wrapper `"Pesan pengguna terbaru:"` pada jalur sosial yang memicu leak `"Teresponsinya:"`. Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,23 dtk`).
  - Audit V2 uji penutup 6 kemampuan dasar: menemukan & langsung memperbaiki 2 bug tersembunyi — (1) `chat.service.ts`: `isReuseFollowup` kini diblokir jika `!hasRequestedDocument(query)` (mencegah kata `"ringkas ... Pergub 19/2023"` mendaur ulang bukti `Kepgub 857/2025` dari turn sebelumnya yang memicu catatan klarifikasi tak relevan), (2) `engagement.util.ts`: menambah aturan penutupan terima kasih fleksibel (`<= 14` kata, tanpa `?` & tanpa istilah pajak) agar variasi seperti `"Siap, makasih banyak ya! Penjelasannya sudah sangat jelas."` 100% masuk jalur sosial. Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,28 dtk`).
  - Audit V3 uji penutup (6/6 PASS) + polesan anti-terpotong: `chat.service.ts` menaikkan `maxTokens` RAG `1024 → 1400`, membatasi `missingRequestedDoc` ke `hits.slice(0, 2)`, menambah prinsip anti-salin definisi umum tanpa membatasi gaya penyajian LLM; `hybrid-search.service.ts` menurunkan prioritas `Pasal 1` dokumen lama (`<= 2022`) bila query tidak meminta definisi. Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`1,26 dtk`).
  - Uji penutup V4 — **6/6 Kemampuan Dasar PBB-P2 PASS** (UU HKPD, Ketentuan PBB-P2, Pasal & Ayat, Berbasis Regulasi, Referensi Sumber, Ringkasan Dokumen; 0 terpotong, 0 leak, 0 error). Menyusun PRD & Laporan Progres Hari 5 (`docs/PRD_Laporan_Progres_dan_Evidence_JST_2026-12-03.md` & `.docx`, `45.769 byte`).


## 📅 DAILY LOG - 2026-12-04
- Anti-Gravity Gemini — Reset bersih DB `jst_v2` + verifikasi re-upload paket final KM `(2).zip`: `122` dokumen aktif (`0` superseded, `0` noise lama), `1.742 / 1.742` chunk ter-embed (`100%`), `7` artefak terstruktur bersih (`44` legal_relations, `57` rules, `6` services, `4` forms, `2` tables).
- Anti-Gravity Gemini — Audit menyeluruh 5 sesi uji web (6 Kemampuan Dasar) & perbaikan 7 bug backend:
  - `backend/src/chat/chat.service.ts`: (1) hapus kalimat negatif pemicu echo `"DILARANG menulis label..."` di prompt kalkulator, (2) tambah deteksi *follow-up* kalkulator (`CALC_FOLLOWUP_RE` mengambil NJOP dari giliran user sebelumnya agar `"Kalau itu bukan rumah tinggal tapi ruko, jadi berapa?"` langsung dihitung deterministik 60%), (3) naikkan `maxTokens` jalur sosial dari `96 → 240` agar jawaban bantuan tidak terpotong, (4) perluas `INCOMPLETE_CALC_RE` menjadi `menghitung(?:kan)?` agar `"menghitungkan"` tertangkap.
  - `backend/src/retrieval/structured-context.service.ts` & `backend/test/phase6-structured.spec.ts`: perbaiki arah kalimat relasi hukum (`TELAH DICABUT dan TIDAK BERLAKU LAGI oleh ...` dan `TELAH DIUBAH oleh ... (X mengubah Y, bukan sebaliknya)`) agar model 1.7B tidak membalik `Kepgub 857/2025` vs `Kepgub 458/2026`.
  - `backend/src/retrieval/legal-parser.ts`: perkuat skor retrieval sanksi bunga keterlambatan (`+10` untuk klausul `bunga sebesar` / `per bulan` / `24 bulan` dan `-6` untuk `pembebasan/penghapusan sanksi` saat menanyakan besaran denda), perkuat skor `40%/60%/selain hunian` pada teks `Pergub 17/2024` (`+10`), dan penalti `-8` untuk surat edaran `pendidikan swasta` (`SE 47/2013`) pada query keberatan/pembetulan umum.
  - Validasi: `nest build` **0 error**, Vitest **28/28 lulus** (`5/5` file uji, `1,19 dtk`). Berikutnya: user restart backend `:8020` lalu re-test.
- Anti-Gravity Gemini — Audit re-test V2 (5/7 PASS: sosial, intake hitung `"menghitungkan"`, kalkulator bebas prompt leak, follow-up ruko 60% `Rp 5.220.000`, arah relasi `Kepgub 458/2026` mengubah `Kepgub 857/2025`, multi-dokumen `40%/60%`) & perbaikan 2 bug tersisa:
  - `backend/src/retrieval/structured-context.service.ts` & `backend/src/chat/chat.service.ts`: cegah leak `"Catatan klarifikasi: KEPUTUSAN GUBERNUR NOMOR 458 TAHUN 2026..."` pada pertanyaan umum — relasi `mengubah/diubah` kini hanya dipicu jika pengguna menyebut regulasi tersebut secara eksplisit di pertanyaan (bukan saat hanya muncul di hasil retrieval sekunder), dan hapus frasa literal `"catatan klarifikasi"` dari *system prompt*.
  - `backend/src/retrieval/hybrid-search.service.ts`: tambah jalur kandidat SQL ringan untuk klausul `sanksi administratif berupa bunga` / `bunga sebesar` (`PP 35/2023` hlm. 49 & `Perda 1/2024` hlm. 47) saat `asksSanctionRate` aktif serta lindungi `Pergub 115/2017` (Keberatan) dari penalti tahun lama `-3` + boost `+10`.
  - `backend/test/phase6-structured.spec.ts`: tambah tes regresi anti-leak relasi `mengubah` pada query umum.
- Anti-Gravity Gemini — Audit re-test V3 (leak `"Catatan klarifikasi"` 100% hilang, retrieval denda `PP 35/2023` & pembetulan `Pergub 182/2016` tepat) + normalisasi OCR non-destruktif berbasis pemindaian seluruh `1.742` chunk aktif:
  - Menambah `backend/src/retrieval/ocr-normalize.util.ts` (`normalizeOcrForDisplay`) & menyambungkannya ke `structuredContext` di `backend/src/chat/chat.service.ts` (tanpa memutasi `raw_text` atau span bukti di PostgreSQL): memperbaiki seluruh typo OCR persen (`17o`→`1%`, `1007o`→`100%`, `207o`→`20%`, `O,6Vo`→`0,6%`, `0,6%o`→`0,6%`, `l,8o/o`→`1,8%`, `16,2%o`→`16,2%`, `7,50/0`→`7,5%`, `2Oo/o`→`20%`) serta istilah pajak terpisah/salah baca (`PBB -P2`→`PBB-P2`, `NJO PTKP`→`NJOPTKP`, `S TPD`→`STPD`, `SPPI'`→`SPPT`, `SPIPD`→`SPTPD`, `Peinberitahuan`→`Pemberitahuan`, `per mohonan`→`permohonan`, `Ju al`→`Jual`, `ha1`→`hal`, `BANGUI}JAN`→`BANGUNAN`) dengan guard ketat agar teks & angka valid tidak tersentuh.
  - Menambah `backend/test/ocr-normalize.spec.ts` (`3/3` lulus). Validasi: `nest build` **0 error**, Vitest **31/31 lulus** (`6/6` file uji, `1,21 dtk`).
- Anti-Gravity Gemini — Persiapan Penuh JST v2.0 Profil `original` (Stack tetap `llama.cpp` + `onnxruntime-node` + PostgreSQL `pgvector`, berdampingan tanpa menimpa aset Lite):
  - Mengunduh & memasang `llama.cpp b12974` Vulkan GPU (`bin/llama-cpp-gpu/llama-server.exe`, `36,8 MB`), `gemma-4-E4B-it-Q4_K_M.gguf` (`4,75 GB`), `onnx-community/bge-m3-ONNX` INT8 1024-dim (`models/bge-m3-onnx/`, `542,1 MB`), dan `onnx-community/bge-reranker-v2-m3-ONNX` INT8 (`models/bge-reranker-v2-m3-onnx/`, `544,3 MB`).
  - Memperbarui `backend/src/retrieval/onnx-embedding.service.ts` (auto-deteksi `bge-m3` tanpa prefiks E5 + CLS pooling vs E5 mean pooling + 2D/3D output + telemetri dinamis), `backend/src/retrieval/onnx-reranker.service.ts` (dukungan `onnx/model_int8.onnx` + telemetri dinamis), `backend/src/db/database.module.ts` (auto-sync kolom `document_chunks.embedding` `vector(384) ↔ vector(1024)` + recreate HNSW index), dan `backend/src/retrieval/hybrid-search.service.ts` (`OnApplicationBootstrap` auto-backfill embedding non-blocking saat ada chunk kosong).
  - Menambah skrip bantu `scripts/switch-profile.ps1` (`-Profile original|lite`) dan `scripts/start-llama-original.ps1`.
  - Validasi: `nest build` **0 error**, Vitest **31/31 lulus** (`6/6` file uji, `1,23 dtk`). Siap dijalankan user kapan saja.
- Anti-Gravity Gemini — Fix `AI_PROFILE=original` semantic router & konteks Gemma 4: `scripts/start-llama-original.ps1` naik ke `-c 16384 --parallel 2` (`8.192` tok/slot); `backend/src/inference/llm-client.service.ts` selalu mematikan *thinking* (`enable_thinking: false`, `reasoning_effort: 'none'`) khusus pada `completeShort` (semantic router) dan jalur sosial (`disableThinking: true` di `chat.service.ts`) agar `gemma-4-e4b-it` tidak menghabiskan kuota 96 token router di blok *thinking*, sambil tetap mengaktifkan *full thinking* untuk jawaban RAG hukum; `engagement.util.ts` menambah `cek`. Validasi: `nest build` **0 error**, Vitest **31/31 lulus** (`1,19 dtk`).
- Anti-Gravity Gemini — Profil budget dinamis `getProfileBudget(aiProfile)` di `backend/src/chat/chat.service.ts`: membedakan alokasi `CONTEXT_POLICY`, `ragTopK` (`6` Lite vs `8` Original), `ragMaxTokens` (`1400` Lite vs `2800` Original agar *full thinking* + jawaban Gemma 4 tidak terpotong), `calcMaxTokens` (`700` vs `1000`), `socialMaxTokens` (`240` vs `320`), serta `disableThinking: true` untuk jalur non-RAG (sosial, intake, kalkulator, security guard, insufficient evidence). Validasi: `nest build` **0 error**, Vitest **31/31 lulus** (`1,17 dtk`).
- Anti-Gravity Gemini — Kalibrasi seimbang *whole-system* (28 Logical CPU + RTX 5060 Ti 8 GB + PostgreSQL + Next.js): `scripts/start-llama-original.ps1` (`-c 24576 --parallel 2 --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0` → `12.288` tok/slot), `scripts/start-llama-lite.ps1` (`-t 10 -tb 12 --flash-attn on`), ONNX `intraOpNumThreads` (`8` Original / `6` Lite), dan `getProfileBudget` seimbang penuh (`Original`: `1400+4800+2888+3200=12288`, `Lite`: `1200+2800+2792+1400=8192`). Validasi: `nest build` **0 error**, Vitest **31/31 lulus**.
- Anti-Gravity Gemini — Memperbarui `README.md` menjadi dokumentasi publik & panduan lengkap instalasi, cara run Profil `original` vs `lite`, mekanisme pindah profil, serta perintah pengujian (verifikasi `.gitignore` sudah mengecualikan `.env`, `models/`, `bin/`, `staging/`, `*.gguf`, `*.onnx`).
