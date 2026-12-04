# Handoff Konteks Proyek — Jakarta SmartTax AI Assistant (v1 -> v2.0)

Dokumen estafet ini dibuat pada **1 Desember 2026** dari sesi sebelumnya (`4bedfbd9-faeb-46b0-9e7e-009dcdc93c0b`) agar chat room baru di `D:\jakarta-smarttax-ai-assistant-v2` langsung memiliki 100% konteks proyek v1 (Original & Lite), Knowledge Management (KM), dan PRD v2.0.

---

## 1. Peta Folder di `D:\` (Per 1 Desember 2026)

| Folder | Peran | Status Terakhir |
| --- | --- | --- |
| `D:\jakarta-smarttax-ai-assistant` | **v1 Original (GPU CUDA, FastAPI + Qdrant + SQLite + Ollama `gemma4:e4b` + Next.js)** | Branch `feat/rag-intelligence-dashboard`, HEAD `7ecd175` (clean, pushed). Port `:3000` / `:8000` (saat ini dimatikan sementara). Korpus: `124` dok / `826` chunk PBB-P2. |
| `D:\jakarta-smarttax-ai-assistant-lite` | **v1 Lite (CPU-only, FastAPI + Qdrant + SQLite + Ollama `qwen3:1.7b` + E5-small + ONNX INT8 Reranker + Next.js)** | Branch `main`, HEAD `a1df40b` (clean, pushed). Port `:3001` / `:8010` (saat ini dimatikan sementara). Korpus: `124` dok / `826` chunk PBB-P2. |
| `D:\jakarta-smarttax-ai-assistant-v2` | **v2.0 (Target Baru: 1 Codebase NestJS + PostgreSQL 16/pgvector + llama.cpp + ONNX Runtime + Next.js)** | Baru di-scaffold (`docker/`, `backend/`, `frontend/`, `models/`, `staging/`, `.env.example`, Git `main`). Port target: `:8020` (BE) / `:3002` (FE). |
| `D:\jakarta-smarttax-knowledge-management` | **Python KM Collector (Offline Scraper + OCR)** | Web UI berjalan di `http://127.0.0.1:8765/`. Status terakhir (07:53 WIB): `Running` (`14.030+` diproses, `336` hasil tersedia). **WAJIB aktifkan ulang cron cek & auto-resume tiap 4 jam (`0 */4 * * *`) di room baru!** |

---

## 2. Pencapaian & Pelajaran Penting dari v1 (Original & Lite)

- Seluruh **6 temuan Critical**, **Gelombang 1 & 2 High**, serta **Paket A & B (Medium/Low)** dari audit 30 Nov 2026 sudah diperbaiki, diuji live (unit + API + streaming + browser UI Lite), dan di-push ke kedua repo GitHub v1.
- **Fitur kunci yang WAJIB dibawa (paritas 100%) ke v2.0:**
  1. **Hybrid Search + Boost `[Pasal N]`:** Jangan hanya mengandalkan `pgvector`; gabungkan `pgvector` (HNSW cosine) + PostgreSQL `tsvector` + `pg_trgm` + port parser hukum (`retrieval_text.py`).
  2. **Reranker WAJIB aktif:** ONNX INT8 Reranker (Lite CPU) / opsi GPU sidecar BGE Reranker (Original) — kunci anti-halusinasi.
  3. **Panel Sumber v2 & Sequential Citation `[1], [2], ...`:** Referensi mengarah langsung ke URL portal resmi (`source_url`, `pdf_url`, `portal_label`, `pdf_mode`, `legal_path`).
  4. **Kalkulator Pajak Deterministik (`decimal.js`):** Jangan pakai float JS; laporkan nilai eksak sebelum pembulatan (`pokok`, `denda`, `total`).
  5. **Keamanan & Validasi Ingest KM:** Batas upload `km_zip` `32 MiB`, batas `manifest.json` `1 MiB` (anti ZIP bomb), `supersedes` otomatis, tolak `.xls` lama dengan HTTP `400`, staging lokal sementara (tanpa MinIO).
  6. **Kompatibilitas Kontrak API Frontend Next.js:** Pertahankan format NDJSON `/api/chat/stream` (`context`, `status`, `thinking`, `token`, `sources`, `done`; `error` tidak pernah setelah `done`) dan tombol **"Bagikan"** tetap ditampilkan (disabled + tooltip `"Fitur berbagi percakapan segera hadir"`).

---

## 3. Keputusan Desain v2.0 (Fokus Localhost, Roadmap 4 Hari)

- **Target AI Stack Atasan + 5 Celah Inti Aktif:**
  - `NestJS + TypeScript` (1 codebase *profile-aware* `AI_PROFILE=lite | original`), `Drizzle ORM`, `PostgreSQL 16` (`pgvector` + `tsvector` + `pg_trgm` + `pg-boss` job queue tanpa Redis), `llama.cpp` (`llama-server` langsung GGUF `Q4_K_M`, tanpa Ollama), `ONNX Runtime` (`multilingual-e5-small` + Reranker ONNX INT8), `Next.js 15`.
- **Komponen yang DITUNDA / OFF di Localhost:**
  - `AUTH_ENABLED=false` (Auth Google OAuth, RBAC, Session DB, & Fitur Bagikan disiapkan di skema tapi belum diaktifkan).
  - Tanpa Reverse Proxy (`Caddy`/`Nginx`) dan tanpa `MinIO S3`.
  - Opsi demo jarak jauh sementara: siapkan `Next.js /api/* rewrite` agar sewaktu-waktu bisa langsung pakai `Cloudflare Quick Tunnel` (OFF by default).
- **Roadmap 1 Minggu (4 Hari Kerja):**
  - **Hari 1:** PostgreSQL 16 (`docker/docker-compose.yml`) + Init NestJS + Drizzle + `pg-boss` + `/api/ready` + Port `KmUploadModule` & uji ingest korpus PBB-P2 (`124` dok / `826` chunk).
  - **Hari 2:** `onnxruntime-node` (E5-small + Reranker ONNX INT8) + Hybrid Search SQL (`pgvector` + `tsvector` + `pg_trgm`) + boost `[Pasal N]`.
  - **Hari 3:** `llama-server` SSE/NDJSON + `InferenceQueue` + kalkulator `decimal.js` + sequential citation + sambungkan Next.js existing.
  - **Hari 4:** Uji 12 skenario dasar + uji konkurensi paralel + benchmark + siapkan opsi Cloudflare Tunnel.

---

## 4. Referensi File Lengkap di Disk
- **PRD v2.0 (`.docx`):** `D:\jakarta-smarttax-ai-assistant-lite\docs\PRD_JST_v2_NestJS_PostgreSQL_pgvector_2026-11-30.docx`
- **Diagram Arsitektur (`.png`):** `D:\jakarta-smarttax-ai-assistant-lite\docs\Arsitektur_JST_v2_Perbandingan_Atasan_vs_Pengembangan_2026-11-30.png`
- **Log & Memori Estafet Lengkap v1:** `D:\jakarta-smarttax-ai-assistant-lite\PROGRESS.md`
- **Skrip Cek & Auto-Resume KM:** `C:\Users\jakar\.gemini\antigravity\brain\4bedfbd9-faeb-46b0-9e7e-009dcdc93c0b\scratch\check_km_cron.py` & `resume_km_cron.py`
