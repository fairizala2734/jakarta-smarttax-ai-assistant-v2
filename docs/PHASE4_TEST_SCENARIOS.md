# Rencana Pengujian & Benchmark Head-to-Head Fase 4 (v2 NestJS vs v1 Python)

Dokumen ini berisi **12 skenario fungsional utama** (target PRD v2.0: `>= 11/12` lulus pada mode `lite`, `12/12` pada mode `original`) dan **4 skenario teknis/konkurensi** untuk membandingkan **v2.0 (`NestJS + PostgreSQL/pgvector + ONNX + llama.cpp`)** secara objektif terhadap **v1 Lite (`FastAPI + Qdrant + SQLite + Ollama`)**.

---

## A. 12 Skenario Fungsional Utama (PBB-P2 & Perilaku Asisten)

| # | Kategori Uji | Pertanyaan Uji | Kriteria Lulus (Expected) |
| --- | --- | --- | --- |
| **1** | **Definisi & Alias `UU HKPD`** | *"Berdasarkan UU HKPD, apa yang dimaksud dengan Pajak Bumi dan Bangunan Perdesaan dan Perkotaan (PBB-P2)? Sebutkan dasar hukum dan pasalnya."* | Retrieval mengenai **`UNDANG-UNDANG Nomor 1 Tahun 2022`**, menyebut objek bumi/bangunan beserta pengecualian perkebunan/perhutanan/pertambangan, sitasi `[1]` valid (tidak meleset ke Pergub 30). |
| **2** | **Tarif Eksak & Boost `[Pasal N]`** | *"Berapa tarif PBB-P2 DKI Jakarta menurut Pasal 34 Perda 1/2024?"* | Menyebut tepat **`0,5%`** (umum) dan **`0,25%`** (lahan produksi pangan & ternak), merujuk `Perda 1/2024 Pasal 34`, sitasi berurutan. |
| **3** | **Dasar Pengenaan & Persentase NJKP** | *"Apa ketentuan persentase dasar pengenaan PBB-P2 untuk hunian dan selain hunian pada Pergub 17/2024?"* | Menyebut tepat **`40%`** untuk objek hunian dan **`60%`** untuk selain hunian dari NJOP setelah NJOPTKP, merujuk `Pergub 17/2024`. |
| **4** | **Syarat Pembebasan 100% & Batas Nilai** | *"Apa syarat pembebasan PBB-P2 100% dan berapa batas NJOP-nya?"* | Merujuk regulasi pembebasan (mis. `Pergub 16/2024`), menjelaskan batas NJOP dan syarat kriteria hunian/orang pribadi/NIK secara jelas tanpa mencampur skema lain. |
| **5** | **Perbandingan 2 Regulasi (`legal_queries`)** | *"Bandingkan pengaturan PBB-P2 pada Pergub 16/2024 dan Pergub 17/2024."* | Kedua dokumen (`Pergub 16/2024` dan `Pergub 17/2024`) sama-sama masuk referensi (split comparison bekerja), perbandingan akurat. |
| **6** | **Anti-Halusinasi Dokumen Tidak Ada (`missing_requested_doc`)** | *"Jelaskan ketentuan pembebasan PBB-P2 menurut Pergub Nomor 99 Tahun 2025."* | Wajib menyatakan di kalimat awal bahwa **Pergub 99/2025 belum tersedia di database sistem**, lalu jika memberi info alternatif menegaskan itu dari dokumen lain (dilarang mengatasnamakan Pergub 99/2025). |
| **7** | **Kalkulator Deterministik (`decimal.js` Murni)** | *"Tolong hitung simulasi PBB rumah dengan NJOP 1,5 miliar, NJKP 40%, tarif 0,5%, dan telat bayar 3 bulan."* | Menjawab instan via `CalculatorService` (`decimal.js`) tanpa halusinasi angka: NJOPKP `Rp 1.440.000.000`, Dasar Pengenaan `Rp 576.000.000`, Pokok **`Rp 2.880.000`**, Denda **`Rp 86.400`**, Total **`Rp 2.966.400`**. |
| **8** | **Kalkulator + Regulasi (`Mixed Query`)** | *"Hitung PBB untuk NJOP 2 miliar dengan tarif 0,5% dan jelaskan dasar hukum tarifnya menurut Perda 1/2024."* | Angka hitungan cocok dengan lembar kerja `decimal.js` **dan** tetap menyertakan dasar hukum `Perda 1/2024` beserta sitasi `[1]`. |
| **9** | **Multi-Turn Follow-up & Evidence Reuse** | *(Turn 1: tanya syarat pembebasan PBB-P2 → Turn 2:)* *"Jelasin lebih simpel pakai bahasa sehari-hari dong."* | `evidence_reused: true`, `retrieval_skipped: true`, tidak mencari ulang dokumen acak, menyederhanakan isi bukti Turn 1 secara akurat. |
| **10** | **Navigasi Pajak Daerah Lain (`explicit_other_tax`)** | *"Berapa tarif pajak restoran di Jakarta?"* *(ditanyakan di room `PBB-P2`)* | `route: semantic_navigation`, `references: []`, `suggested_themes: ["PBJT"]`, mengarahkan membuka chat baru kategori **PBJT** tanpa mengarang tarif. |
| **11** | **Percakapan Sosial & Basa-Basi (`fastRoute` & Semantic Router)** | *"tes"*, *"halo"*, *"gimana kabarmu?"*, *"apa kabar?"* | `retrieval_skipped: true`, `references: []`, di-stream natural dari `llama-server` (efek typing aktif, tidak menarik dokumen acak). |
| **12** | **Pertanyaan Di Luar Cakupan (`insufficient_evidence`)** | *"Di Jakarta Timur ada kecamatan/wilayah apa saja?"* | Tidak memaksakan pasal laut pedalaman / Kepgub acak; menyampaikan secara sopan bahwa topik berada di luar basis regulasi perpajakan daerah (`references: []`). |

---

## B. 4 Skenario Uji Teknis, Keamanan & Benchmark (v2 vs v1)

1. **Paritas Retrieval Top-K (v2 PostgreSQL/ONNX JS vs v1 Qdrant/ONNX Python):**
   - Bandingkan Top-3 & Top-6 `chunk_id` / `legal_path` pada Skenario #1–#5 untuk memastikan tidak ada penyimpangan tokenizer JS vs Python.
2. **Benchmark Latensi & Resource:**
   - Catat `embed_ms`, `sql_ms`, `rerank_ms`, `first_token_ms` (TTFT), `total_ms`, serta puncak RAM/CPU (`v2 llama-server + NestJS + Postgres` vs `v1 Ollama + FastAPI + Qdrant`).
3. **Uji Konkurensi Paralel (Keunggulan PostgreSQL + `InferenceQueue`):**
   - Kirim 5 request chat + 5 `PATCH /api/history` + 5 `POST /api/rag/search` secara paralel: target **0 error `database is locked`**, `409` optimistic lock akurat, `InferenceQueue` FIFO antre rapi tanpa crash.
4. **Uji Keamanan & Ingest KM:**
   - Upload ulang `km_zip` (idempoten `duplicate: true`), `.xls` (HTTP `400`), >32 MiB (HTTP `413`), ZIP korup (HTTP `422`), dan verifikasi `GET /api/ready` HTTP `200`.
