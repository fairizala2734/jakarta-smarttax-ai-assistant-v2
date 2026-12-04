# Jakarta SmartTax AI Assistant v2.0

Asisten AI perpajakan daerah DKI Jakarta berbasis **RAG terstruktur** dan **kalkulator pajak deterministik** dalam satu codebase *profile-aware* (`AI_PROFILE=lite | original`).

## Arsitektur & Stack Utama

- **Backend:** NestJS 11 (TypeScript), Drizzle ORM, `pg-boss`
- **Database & Retrieval:** PostgreSQL 16 (`pgvector` HNSW + `tsvector` GIN + `pg_trgm` GIN)
- **Inference LLM:** `llama.cpp` (`llama-server`, endpoint OpenAI-compatible `:8080/v1`)
- **Embedding & Reranking:** `onnxruntime-node` lokal offline
- **Frontend:** Next.js 15, React 19, TypeScript (`:3002`, proxy `/api/*` → `:8020`)

### Perbandingan Profil Runtime

| Komponen | Profil `lite` (CPU) | Profil `original` (GPU) |
|---|---|---|
| **Runtime LLM** | `bin/llama-cpp/llama-server.exe` (CPU) | `bin/llama-cpp-gpu/llama-server.exe` (Vulkan GPU) |
| **Model LLM** | `qwen3-1.7b-q4_k_m.gguf` | `gemma-4-E4B-it-Q4_K_M.gguf` |
| **Embedding (ONNX)** | `multilingual-e5-small` (`384-dim`) | `BAAI/bge-m3` INT8 (`1024-dim`) |
| **Reranker (ONNX)** | `madebyaris/rerank-indonesia` | `BAAI/bge-reranker-v2-m3` INT8 |
| **Konteks / Slot** | `8.192` token × `1` slot | `12.288` token × `2` slot paralel (`24.576` total) |
| **RAG `topK` / Output** | `6` chunk / `1.400` token | `8` chunk / `3.200` token (*full thinking* aktif) |

---

## Struktur Direktori

- `backend/` — API NestJS, Hybrid Search, ONNX Embedding/Reranker, Kalkulator `decimal.js`, Security Guard, Ingest `km_zip`
- `frontend/` — Antarmuka chat & panel admin Next.js 15
- `docker/` — `docker-compose.yml` untuk PostgreSQL 16 + `pgvector`
- `scripts/` — Skrip PowerShell untuk pindah profil & menyalakan `llama-server` (`switch-profile.ps1`, `start-llama-lite.ps1`, `start-llama-original.ps1`)
- `bin/` — Binary lokal `llama.cpp` *(tidak di-commit ke Git)*
- `models/` — Model lokal `.gguf` & ONNX *(tidak di-commit ke Git)*
- `staging/` — Folder sementara unggah paket `km_zip` *(tidak di-commit ke Git)*

---

## Prasyarat & Setup Awal

1. **Prasyarat:** Node.js 20+, Docker Desktop, serta binary `llama.cpp` dan file model di `bin/` & `models/`.
2. **Konfigurasi environment:** Salin `.env.example` menjadi `.env` di root proyek dan sesuaikan bila perlu (jangan pernah commit `.env` ke Git).
3. **Nyalakan PostgreSQL 16 + `pgvector`:**
   ```powershell
   cd docker
   docker compose up -d
   ```
4. **Install dependensi & build awal:**
   ```powershell
   cd backend
   npm install
   npm run build

   cd ..\frontend
   npm install
   ```

---

## Cara Menjalankan Aplikasi

Pastikan **Docker PostgreSQL (`:5432`)** sudah berjalan, lalu buka 3 terminal (atau biarkan Frontend tetap menyala saat berpindah profil).

### A. Menjalankan Profil `original` (GPU)

1. **Set `.env` ke profil `original`:**
   ```powershell
   .\scripts\switch-profile.ps1 -Profile original
   ```
2. **Terminal 1 — Jalankan `llama-server` GPU (`:8080`):**
   ```powershell
   .\scripts\start-llama-original.ps1
   ```
3. **Terminal 2 — Jalankan Backend NestJS (`:8020`):**
   ```powershell
   cd backend
   npm run start:prod
   ```
4. **Terminal 3 — Jalankan Frontend Next.js (`:3002`):**
   ```powershell
   cd frontend
   npm run dev
   ```

### B. Menjalankan Profil `lite` (CPU)

1. **Set `.env` ke profil `lite`:**
   ```powershell
   .\scripts\switch-profile.ps1 -Profile lite
   ```
2. **Terminal 1 — Jalankan `llama-server` CPU (`:8080`):**
   ```powershell
   .\scripts\start-llama-lite.ps1
   ```
3. **Terminal 2 — Jalankan Backend NestJS (`:8020`):**
   ```powershell
   cd backend
   npm run start:prod
   ```
4. **Terminal 3 — Jalankan Frontend Next.js (`:3002`):**
   ```powershell
   cd frontend
   npm run dev
   ```

---

## Mekanisme Pindah Profil (`lite` ↔ `original`)

- **PostgreSQL (`:5432`) dan Frontend (`:3002`) tidak perlu dimatikan** saat berpindah profil; cukup matikan `llama-server` (`:8080`) dan Backend (`:8020`), jalankan `switch-profile.ps1`, lalu nyalakan ulang keduanya.
- **Data dokumen, chunk teks, artefak terstruktur, dan riwayat chat tidak dihapus.** Saat dimensi vektor berubah (`384 ↔ 1024`), backend otomatis memperbarui tipe kolom `document_chunks.embedding`, membangun ulang indeks HNSW, dan menjalankan *backfill* embedding secara non-blocking di latar belakang.

---

## Unggah Dataset & Verifikasi

- **Antarmuka Chat:** `http://localhost:3002`
- **Panel Admin & Unggah Paket KM (`km_zip`):** `http://localhost:3002/admin` *(progres embedding ONNX tampil secara real-time)*
- **Health & Readiness API:**
  - `GET http://127.0.0.1:8020/api/health`
  - `GET http://127.0.0.1:8020/api/ready`

## Pengujian

```powershell
# Backend build & unit test (Vitest)
cd backend
npm run build
npx vitest run

# Frontend typecheck
cd ..\frontend
npx tsc --noEmit
```
