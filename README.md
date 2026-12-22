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
npm run typecheck
npm run test
npm run build

# Frontend typecheck, unit test & build
cd ..\frontend
.\node_modules\.bin\tsc.cmd --noEmit
npm test
npm run build
```

---

## Aktivasi Akun Lokal, Sesi Wajib & Prosedur Transfer History (Tahap B — Operator)

Autentikasi lokal **wajib aktif** di seluruh lingkungan JST v2 (tidak ada mode bypass `local-developer`, dan `AUTH_ENABLED=false` tidak lagi memberikan akses otomatis). Tamu yang membuka `http://localhost:3002/` diarahkan ke `/login`, sedangkan pemilik sesi valid langsung masuk ruang chat.

### Aktivasi akun dan Trash Admin (migrasi 0014)

1. Sebelum deployment, verifikasi backup dan pemulihan serta tujuan PostgreSQL khusus profil. Pisahkan port dan volume `lite` dan `original`. Pastikan skema 0013 lengkap. Uji transaksi, FK dan antrean pada salinan terisolasi dengan izin operator sebelum produksi.
2. Bekukan penulisan, terapkan `backend/src/db/migrations/0014_account_trash.sql` secara manual satu kali per instance yang disetujui, lalu periksa kelima kolom dan kedua indeks. Skrip aditif dapat dijalankan ulang dan tidak memindahkan akun lama. Deploy backend dan frontend yang sesuai sebelum membuka akses. Startup tidak menerapkan 0014. Tanpa kolom lengkap, API Trash tidak tersedia dan worker melewati pendaftaran. Setelah migrasi operator perlu memulai ulang aplikasi agar worker terdaftar.
3. Di **Manajemen Pengguna**, akun buatan Admin menunggu aktivasi, termasuk akun lama tanpa kata sandi dengan bukti penerbitan token aktivasi. Pilih **Terbitkan Ulang Token Aktivasi** bila diperlukan. Salin token sekali tampil melalui kanal aman. Penerbitan ulang mencabut token lama. Pengguna memilih **Masuk → Aktivasi akun buatan Admin**, menetapkan kata sandi dan menyetujui Ketentuan dalam 24 jam. Persetujuan Admin hanya untuk pendaftaran mandiri. Token pemulihan dipakai melalui **Lupa kata sandi?** pada akun aktif.
4. Nonaktifkan akun aktif sebelum memilih **Hapus**. Sesi, token dan undangan terkait dicabut. Username dan email tetap dicadangkan. Di **Trash**, periksa status asal, jumlah percakapan dan batas WIB. **Pulihkan** hanya berlaku sebelum 720 jam menurut jam DB. Riwayat tetap ada, akun nonaktif tetap nonaktif dan akun yang menunggu aktivasi memerlukan token baru.
5. **Hapus Permanen** memerlukan konfirmasi username dan jumlah percakapan terkini. Setelah tenggat, pg-boss memproses job per siklus dengan maksimal tiga percobaan ulang. Pemeriksaan saat startup dan setiap jam mengejar job terlewat. Pantau kegagalan worker dan periksa konflik kepemilikan sebelum mencoba lagi. Jangan memaksa hapus jika kepemilikan tidak jelas.
6. Penghapusan permanen membersihkan akun dan data server terkait termasuk riwayat, pesan, memori, tautan berbagi, preferensi, persetujuan dan kredensial. Purge menghapus tautan di `shared_conversations` melalui ID percakapan milik akun tujuan sebelum menghapus percakapan. Job `room-memory-summarize` berstatus `created` atau `retry` disaring berdasarkan `data.accountId`. Job yang sedang berjalan memeriksa kembali pemilik sebelum menulis memori. Identitas dapat didaftarkan lagi dengan UUID baru. Tindakan ini tidak bisa dibatalkan lewat aplikasi dan tidak membersihkan backup, salinan di perangkat lain, arsip antrean atau knowledge base. Jangan kembali ke versi yang mengabaikan Trash selama masih ada akun di dalamnya.

### Kebijakan Durasi Sesi Default (Admin & User)

- **Idle timeout (`SESSION_IDLE_TTL_MS`):** default `604800000` ms (**7 hari**). Diperbarui pada setiap verifikasi sesi yang berhasil (`idle_expires_at = min(now + idle_ttl, expires_at)`), termasuk permintaan API berkala yang terautentikasi (misalnya polling dashboard).
- **Absolute timeout (`SESSION_ABSOLUTE_TTL_MS`):** default `2592000000` ms (**30 hari** sejak login). Batas mutlak yang juga ditulis ke atribut `Expires` cookie persisten (`HttpOnly`, `SameSite=Lax`, ditambah `Secure` jika `SESSION_COOKIE_SECURE=true`).
- Menutup dan membuka kembali browser tanpa menghapus cookie tetap mempertahankan sesi selama belum melewati batas idle atau absolut. **Anjuran keamanan:** pada perangkat bersama, selalu klik **Keluar** (logout manual segera mencabut sesi di server dan menghapus cookie).

### Prasyarat & Urutan Eksekusi Tahap B (Hanya dengan Izin Eksplisit Pengguna)

Entry point CLI operator hasil build berada di `backend/dist/auth/account-setup.cli.js`. CLI **tidak** memuat `.env`, **tidak** memakai URL fallback, dan **menolak** pengiriman password/DSN lewat argumen perintah (`argv`).

```powershell
# 0. Cek bantuan CLI (tanpa koneksi DB)
cd backend
node dist/auth/account-setup.cli.js --help
```

1. **Konfirmasi target tunggal & hentikan penulisan:**
   - Pastikan instance PostgreSQL JST v2, port, volume, dan profil (`lite` = `vector(384)`, `original` = `vector(1024)`) terisolasi. Jangan menyimpulkan target dari nama branch.
   - Minta pengguna menyelesaikan sinkronisasi tab/draf browser sebelum peralihan, lalu bekukan penulisan dan selesaikan antrean `room-memory-summarize`.
   - Setel DSN operator **hanya di variabel lingkungan sesi shell** (jangan simpan di repo/log):
     ```powershell
     $env:JST_OPERATOR_DATABASE_URL = "postgresql://<user>:<password>@127.0.0.1:<port>/<db_name>"
     ```
2. **Inventaris baca-saja & Backup penuh di luar repo:**
   ```powershell
   node dist/auth/account-setup.cli.js inspect --profile <lite|original> --confirm-target <db_name> --expected-port <port>
   ```
   - Buat backup penuh (`pg_dump`) di luar repo dan buktikan pemulihan pada instance terisolasi dengan profil yang sama.
   - Jika `schema_state = partial_0013` atau `base_missing`, **hentikan**. Jika `migration_0013_missing`, terapkan `backend/src/db/migrations/0013_local_accounts.sql` secara eksplisit setelah backup terverifikasi, lalu ulangi `inspect`.
3. **Siapkan Admin & User terpisah:**
   - Jika `active_admins = 0`, jalankan bootstrap Admin pertama secara interaktif (password dibaca tersembunyi di TTY):
     ```powershell
     node dist/auth/account-setup.cli.js bootstrap-admin --profile <lite|original> --confirm-target <db_name> --name "<Nama Admin>" --username "<username_admin>" --email "<email_admin>"
     ```
   - Jika sudah ada Admin aktif, pilih 1 UUID Admin tujuan secara eksplisit (jangan memilih otomatis jika >1 Admin).
   - Siapkan akun User biasa melalui **Dashboard Admin → Manajemen Pengguna** (token aktivasi sekali pakai, password pribadi, dan persetujuan oleh User sendiri).
   - Verifikasi login kedua akun di `http://localhost:3002`, uji tutup/buka browser dan logout sebelum lanjut ke transfer history.
4. **Simulasi (`plan-history`) & Transfer Transaksional (`apply-history`):**
   - Pastikan penulisan dibekukan dan backup terbaru tersedia. Jalankan simulasi baca-saja untuk **satu sumber legacy terkonfirmasi** (`local-developer` atau `local-default`):
     ```powershell
     node dist/auth/account-setup.cli.js plan-history --profile <lite|original> --confirm-target <db_name> --source <local-developer|local-default> --target-admin <admin_uuid>
     ```
   - Tinjau ringkasan hitungan dan `plan_fingerprint` bersama pengguna. **Berhenti dan tunggu persetujuan eksplisit.** Jika data berubah, ulangi `plan-history`.
   - Eksekusi transfer atomik satu transaksi:
     ```powershell
     node dist/auth/account-setup.cli.js apply-history --profile <lite|original> --confirm-target <db_name> --source <local-developer|local-default> --target-admin <admin_uuid> --plan-fingerprint <sha256_dari_plan> --backup-verified --writes-frozen --confirm-apply
     ```
5. **Verifikasi pasca-transfer (`verify`) & Pembukaan kembali:**
   ```powershell
   node dist/auth/account-setup.cli.js verify --profile <lite|original> --confirm-target <db_name> --source <local-developer|local-default> --target-admin <admin_uuid> --expected-rooms <n> --expected-messages <n> --expected-revision <rev>
   ```
   - Bersihkan `$env:JST_OPERATOR_DATABASE_URL` dari sesi shell setelah selesai.
   - Uji login Admin di `http://localhost:3002`, cek sidebar, room lama & baru, `pinned`/`saved`, sitasi, dan pastikan akun User tidak dapat melihat atau mengubah riwayat Admin.
   - **Rollback:** Kegagalan sebelum `COMMIT` otomatis di-`ROLLBACK`. Jika terjadi kegagalan setelah `COMMIT`, pulihkan hanya melalui operator berizin dari backup teruji di target terisolasi; jangan pernah membuka kembali bypass login sebagai pemulihan.

## Quality Lab Terpusat Tim Admin (Batch 13E — Opsi B)

Batch 13E menyediakan wadah PostgreSQL terpusat per instance JST agar seluruh **Admin aktif** dapat bekerja bersama pada ruang evaluasi tim tanpa mengaktifkan fitur pembelajaran.

- **Status Fitur Aktif (13E):**
  - Penyimpanan PostgreSQL bersama untuk kasus uji tim, putaran uji (`runs`), penilaian multi-evaluator (`assessments`), narasi manusia (`feedbacks`), koreksi terverifikasi (`corrections`), perbandingan (`comparisons`), riwayat perubahan (`audit_events`), dan kunci idempoten (`idempotency_keys`).
  - Pemisahan tegas mode **Perangkat ini (IndexedDB lokal)** dan **Tim Admin (PostgreSQL bersama)**. Kegagalan server tidak pernah mengalihkan penyimpanan secara diam-diam ke perangkat.
  - Tidak ada penghapusan permanen kasus tim melalui UI maupun API; kasus tim dikelola melalui **Arsipkan** dan **Pulihkan** dengan konfirmasi eksplisit serta proteksi konflik versi (`409 Conflict`).
  - Seluruh catatan tim pada 13E ditetapkan server dengan `entry_source = "internal_admin"`. Klaim `simulated_user` atau `real_user` (termasuk pada payload bersarang) ditolak oleh server tanpa mutasi.
- **Status Fitur Belum Aktif (Roadmap 13F–13K & Gelombang 3):**
  - **Simulasi evaluator otomatis, impor history chat ke ruang tim, Experience Memory, Continual Learning, fine-tuning, dan Reinforcement Learning BELUM AKTIF pada 13E.**
  - Tidak ada tugas latar pembelajaran, tidak ada penyisipan materi evaluasi ke prompt chat, dan tidak ada pengiriman otomatis percakapan pribadi atau reaksi lokal ke `/api/admin/quality`.
- **Pemasangan Manual & Rollback Aman:**
  - Migrasi `backend/src/db/migrations/0015_quality_lab.sql` bersifat aditif, idempoten, tidak pernah dijalankan otomatis saat startup, dan tidak menyentuh `documents`, `document_chunks`, maupun kolom/indeks `pgvector`.
  - Sebelum menerapkan `0015_quality_lab.sql`, buat backup penuh (`pg_dump`) dan uji terlebih dahulu pada salinan database terisolasi dengan profil `AI_PROFILE` yang sama.
  - Jika migrasi `0015_quality_lab.sql` belum diterapkan, API Tim Admin mengembalikan `503 Service Unavailable` dan pengguna tetap dapat memakai mode **Perangkat ini**. Untuk rollback, jangan menghapus data evaluasi tim secara destruktif; gunakan backup terverifikasi atau nonaktifkan akses mode Tim Admin.
- **Batas Data, Peran, Trash & Privasi:**
  - Hanya Admin aktif (`role = admin`, `status = active`, tidak dinonaktifkan/Trash) yang dapat mengakses `/api/admin/quality/*`, dengan pemeriksaan sesi, `Origin`, dan `X-CSRF-Token`.
  - Seluruh Admin aktif saat ini dan mendatang pada instance yang sama dapat membaca kasus, bukti, dan catatan tim. Jangan menyimpan data pribadi/sensitif atau tautan chat pribadi ke ruang tim.
  - Jika Admin pembuat dihapus permanen melalui **Trash (purge)**, seluruh kasus, putaran, bukti, dan riwayat tim tetap utuh (`ON DELETE SET NULL`), sementara atribusi aktor yang hilang ditampilkan sebagai **`Admin terhapus`**. Chat pribadi tetap terisolasi dan tidak pernah dibagikan lintas Admin.
  - Impor historis dan cadangan/pemulihan berkas lokal tetap dibatasi pada mode **Perangkat ini** sampai Batch 13F.
- **Metadata Versi per Putaran & Batas Verifikasi:**
  - Setiap putaran menyimpan `app_version`, `build_id`, dan `corpus_version` beserta asal buktinya (`provenance`).
  - Data lama atau putaran tanpa bukti versi tetap tercatat `unknown`. Input manual oleh Admin dicatat sebagai `user_input` (tidak pernah disahkan sebagai bukti server), dan uji ulang (`replay`) membuat putaran baru tanpa menyalin versi/build/korpus dari putaran acuan.
- **Rancangan Kontrak Pertukaran Batch 13F (Dokumentasi — Belum Aktif):**
  - Pada tahap 13F mendatang, satu target putaran (`run_id`) dapat menerima dua suara evaluator independen (`antigravity` dan `codex`) pada penugasan terpisah, tanpa masuk ke statistik kepuasan pengguna nyata (`real_user`). Contoh struktur sintetis:
    ```json
    {
      "contract_status": "planned_13f_inactive_in_13e",
      "target_run_id": "00000000-0000-4000-8000-000000000101",
      "independent_votes": [
        { "evaluator_id": "antigravity", "source_channel": "simulated_user", "verdict": "PASS WITH NOTES" },
        { "evaluator_id": "codex", "source_channel": "simulated_user", "verdict": "FAIL" }
      ],
      "excluded_from_real_user_metrics": true
    }
    ```
- **Uji Terisolasi Sebelum Deployment:**
  - Uji pada salinan database terisolasi: backup & restore, penerapan `0015_quality_lab.sql`, `ON DELETE SET NULL` saat purge akun Admin, rollback transaksi, konkurensi PostgreSQL dua sesi Admin, uji browser dua akun & dua perangkat, serta uji live `original`/`lite`.

### Masukan Roomchat & Pemantauan Evaluasi AI (Tahap 2 — Kebijakan Privasi v1.2, Pemberitahuan Feedback v1.3)

- **Perilaku Masukan Roomchat:**
  - Baris aksi di bawah jawaban menampilkan ikon `👍` dan `👎` dengan indikator aktif halus, tooltip, dan deskripsi aksesibel. Klik `👍` atau `👎` langsung menyimpan reaksi beserta satu pasangan pertanyaan–jawaban yang disaring ke server (`/api/feedback`), sekaligus membuka pop-up detail (`Apa yang membantu?` / `Apa yang bisa kami perbaiki?`). Kategori dan komentar boleh dikosongkan; menutup pop-up (klik di luar, `Escape`, atau fokus keyboard keluar) menyimpan perubahan detail yang valid secara otomatis satu kali, sedangkan tombol tunggal `Cancel` membuang draf dan menarik masukan terkait (`DELETE /api/feedback/:id`).
  - Pasangan teks diverifikasi dari riwayat tersimpan pemilik di server (`account_history_state`) dengan sidik isi jawaban tanpa mengubah riwayat percakapan asli. Sebelum ditulis ke tabel feedback, server menyamarkan pengenal berformat jelas (`[email disamarkan]`, `[telepon disamarkan]`, `[NIK disamarkan]`, `[NOP disamarkan]`, `[NPWP disamarkan]`) pada kedua sisi sambil mempertahankan angka pajak, tahun regulasi, nomor pasal, dan sitasi. Jika masih terdapat risiko tersisa, alamat/identitas ambigu, token, markup berbahaya, teks tidak bermakna pascapenyensoran, atau melebihi batas panjang (`4000` pertanyaan / `16000` jawaban), reaksi tetap dicatat tanpa kedua teks tersebut. Komentar berisiko atau `>500` karakter tetap ditolak tanpa membatalkan reaksi awal.
  - Pemberitahuan feedback menggunakan versi `1.3` terpisah dari versi ketentuan akun `1.2`. Reaksi lokal lama di browser tidak diunggah otomatis, dan akun lama mempertahankan catatan persetujuan kebijakan sebelumnya tanpa ditimpa.
- **Retensi 90 Hari, Hak Tarik & Batas Akses:**
  - Data masukan disimpan maksimal **90 hari** sejak waktu klik; item berusia `>=90` hari dikecualikan pada setiap akses dan dibersihkan secara fisik pada akses fitur berikutnya (tanpa worker baru; dapat terdapat jeda hingga akses berikutnya, dan salinan cadangan mengikuti retensi backup operator).
  - Pemilik dapat menarik masukan kapan saja (`DELETE /api/feedback/:id`) melalui tombol `Cancel` pada pop-up masukan maupun menu **Pengaturan → Privasi & Data** (termasuk setelah ruang chat dihapus). Penghapusan akun permanen menghapus seluruh masukan terkait secara berantai.
  - Tab **Evaluasi AI** pada Panel Admin berfokus hanya pada pemantauan baca-saja (`GET /api/admin/feedback`, `GET /api/admin/feedback/:id`) untuk Administrator aktif, membedakan asal `Pengguna` dan `Internal Admin`, tanpa identitas pemilik, ID/tautan room, atau mutasi admin. Alat Lanjutan / Quality Lab lama disembunyikan sementara dari tab ini tanpa menghapus kode, API, maupun datanya.
- **Pemasangan Manual Migrasi `0016_chat_feedback.sql`:**
  - Migrasi `backend/src/db/migrations/0016_chat_feedback.sql` bersifat aditif, transaksional, idempoten, berdiri sendiri (tidak bergantung `0015_quality_lab.sql`), tidak pernah dijalankan otomatis saat startup, dan tidak menyentuh `documents`, `document_chunks`, maupun indeks `pgvector`.
  - Sebelum menerapkan `0016_chat_feedback.sql`, buat backup penuh (`pg_dump`) dan simulasikan penerapan dua kali (uji idempoten) beserta uji penarikan, konsistensi dua admin, purge akun, dan kedaluwarsa 90 hari pada salinan database terisolasi.
  - Sebelum migrasi diterapkan, endpoint feedback mengembalikan `503 Service Unavailable` sementara layanan chat tetap berjalan normal. Saat rollback aplikasi, pertahankan tabel dan prosedur hak tarik/retensi (jangan menjalankan `DROP` destruktif otomatis).
