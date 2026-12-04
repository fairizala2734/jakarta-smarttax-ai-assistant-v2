# Laporan Riset, Audit & Implementasi Keamanan Data, Web, dan AI — Jakarta SmartTax AI Assistant

| Metadata | Keterangan |
| --- | --- |
| **Dokumen** | Laporan Standar Keamanan, Audit Kepatuhan & Implementasi Hardening |
| **Tanggal** | 2 Desember 2026 |
| **Objek Audit** | JST v1 Original (`FastAPI/Qdrant/SQLite`), JST v1 Lite (`FastAPI/Qdrant/SQLite`), dan JST v2.0 (`NestJS/PostgreSQL pgvector/llama.cpp`) |
| **Acuan Regulasi RI** | UU No. 27/2022 (UU PDP), Perpres No. 95/2018 (SPBE), Peraturan BSSN No. 4/2021, PP No. 71/2019 (PP PSTE) |
| **Acuan Standar Global** | ISO/IEC 27001:2022, ISO/IEC 27701:2019, ISO/IEC 42001:2023, OWASP Top 10:2021, OWASP Top 10 for LLM Applications (2025) |

---

## 1. Ringkasan Eksekutif

Sebagai sistem asisten kecerdasan artifisial (AI) perpajakan daerah di lingkungan **Pemerintah Provinsi DKI Jakarta**, **Jakarta SmartTax AI Assistant (JST)** wajib memenuhi tiga lapis keamanan sekaligus: **(1) Keamanan Informasi & SPBE**, **(2) Pelindungan Data Pribadi (PDP)**, dan **(3) Keamanan Aplikasi Web & Model AI/LLM**.

Hasil audit menyeluruh pada kode sumber per **2 Desember 2026** menunjukkan bahwa:
1. **JST v1 Original & v1 Lite** telah memiliki kontrol keamanan web dan autentikasi yang matang (hasil hardening Paket A & B pada 30 November 2026: Google OIDC, cookie `__Host-`, CSRF, rate limiter, body cap, CSP/HSTS, anti-ZIP bomb, dan audit log operasional bebas-PII).
2. **JST v2.0 (`NestJS + PostgreSQL/pgvector`)** sebelumnya masih berada pada tahap pembangunan fungsional (Fase 1–3) sehingga memiliki **5 celah keamanan teknis utama** (belum ada HTTP security headers, rate limiter, body cap per route, audit trail operasional, exception filter anti-leak, dan guard prompt injection/PII redaction).
3. Pada hari ini (**2 Desember 2026**), seluruh celah teknis tersebut pada **JST v2.0 telah ditutup melalui implementasi `SecurityModule` terpadu** dan terverifikasi lulus **`nest build` (0 error)** serta **Vitest `22/22` tes** (termasuk `4/4` skenario keamanan khusus di `test/security.spec.ts`).
4. **Catatan Jujur Kepatuhan:** Implementasi kode hari ini memenuhi kontrol teknis aplikasi (*application-level controls*). Untuk klaim kepatuhan produksi penuh / sertifikasi formal, tetap diperlukan langkah pra-produksi operasional (aktivasi `AUTH_ENABLED=true`, HTTPS/TLS, enkripsi storage, SOP notifikasi insiden 3×24 jam UU PDP, dan uji penetrasi/ITSA BSSN).

---

## 2. Landasan Regulasi Nasional & Standar Internasional

### 2.1 Regulasi Nasional Indonesia (Wajib untuk Sektor Publik / Pemda)

| Regulasi | Ruang Lingkup Utama | Implikasi Teknis pada Jakarta SmartTax |
| --- | --- | --- |
| **UU No. 27 Tahun 2022 tentang Pelindungan Data Pribadi (UU PDP)** | Tata kelola pemrosesan data pribadi warga negara, hak subjek data, kewajiban keamanan teknis (Pasal 35), minimisasi data (Pasal 16), dan notifikasi pelanggaran maks. `3×24 jam` (Pasal 46). | Dilarang menyimpan/mencatat NIK, NPWP, email, atau isi chat sensitif ke log operasional; wajib menerapkan masking PII, isolasi data antar-akun, autentikasi kuat, dan mekanisme hapus riwayat. |
| **Perpres No. 95 Tahun 2018 (SPBE) & Peraturan BSSN No. 4 Tahun 2021** | Pedoman Manajemen Keamanan Informasi SPBE dan Standar Teknis & Prosedur Keamanan SPBE bagi instansi pemerintah pusat & daerah. | Wajib memiliki arsitektur keamanan aplikasi (header keamanan, validasi input, kontrol akses, audit trail/log penelusuran insiden) serta selaras dengan SNI ISO/IEC 27001. |
| **PP No. 71 Tahun 2019 (PP PSTE) & Peraturan BSSN No. 8 Tahun 2020** | Penyelenggaraan Sistem dan Transaksi Elektronik serta kewajiban penerapan sistem manajemen pengamanan informasi berbasis SNI ISO/IEC 27001. | Menuntut ketahanan layanan (*availability*), pembatasan trafik (*rate limiting*), pemisahan environment lokal vs produksi, dan dokumentasi jejak audit. |

### 2.2 Standar Internasional (ISO/IEC & OWASP)

| Standar | Fokus | Kontrol Kunci yang Diadopsi di JST |
| --- | --- | --- |
| **ISO/IEC 27001:2022** *(Information Security Management System / ISMS — 93 kontrol Annex A)* | Kerangka manajemen keamanan informasi global (4 domain: Organizational, People, Physical, Technological). | **A.8.2 & A.8.5** (Hak akses & autentikasi aman), **A.8.6** (Manajemen kapasitas/rate limit), **A.8.15** (Logging & audit trail), **A.8.20** (Keamanan jaringan/HTTP headers), **A.8.26** (Keamanan aplikasi). |
| **ISO/IEC 27701:2019** *(Privacy Information Management System / PIMS)* | Perluasan ISO 27001 khusus pelindungan privasi & PII (sangat selaras dengan UU PDP). | Minimisasi data pada log operasional, redaksi otomatis NIK/NPWP/email/nomor HP (`redactPiiForLogs`), pemisahan data akun vs korpus regulasi. |
| **ISO/IEC 42001:2023** *(AI Management System / AIMS — 38 kontrol Annex A)* | Standar internasional pertama khusus tata kelola risiko sistem AI sepanjang siklus hidupnya. | **A.6** (Validasi siklus hidup AI & guardrails), **A.7** (Provenance data RAG & hash SHA-256 paket KM), **A.9** (Pengawasan manusia, anti-halusinasi berbasis sitasi, penolakan dokumen tidak ada). |
| **OWASP Top 10:2021 & OWASP ASVS v4.0.3** | Standar teknis pengamanan aplikasi web modern. | Mitigasi **A01** (Broken Access Control), **A03** (SQL Injection via parameterized query `$1/$2`), **A04** (Insecure Design / DoS / ZIP bomb), **A05** (Security Misconfiguration / Headers / Error Leakage), **A07** (Auth & Session), **A09** (Security Logging). |
| **OWASP Top 10 for LLM Applications (2025)** | Risiko khusus aplikasi berbasis Large Language Model & RAG. | **LLM01** (Prompt Injection), **LLM02** (Sensitive Info Disclosure / PII), **LLM04** (Data Poisoning via SHA-256 KM), **LLM07** (System Prompt Leakage), **LLM09** (Misinformation / RAG grounding + kalkulator `decimal.js`), **LLM10** (Unbounded Consumption / rate limit + batas panjang input). |

---

## 3. Hasil Audit Keamanan Kode: v1 Original, v1 Lite, dan v2.0

| # | Kontrol Keamanan & Acuan Standar | JST v1 Original & v1 Lite | JST v2.0 *(Sebelum Hardening)* | JST v2.0 *(Sesudah Hardening 2 Des)* |
| --- | --- | --- | --- | --- |
| **1** | **HTTP Security Headers** *(CSP, HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, hapus X-Powered-By)* — *OWASP A05, ISO 27001 A.8.20* | **PASS** *(backend + frontend)* | **FAIL** *(tidak ada di backend NestJS; `X-Powered-By: Express` terekspos)* | **PASS** *(lengkap di `SecurityMiddleware` + `app.disable('x-powered-by')` + `next.config.mjs`)* |
| **2** | **Rate Limiting Per-IP & Anti-Unbounded Consumption** — *OWASP A04, OWASP LLM10, ISO 27001 A.8.6* | **PASS** *(sliding window di `auth.py`)* | **FAIL** *(tidak ada rate limit)* | **PASS** *(30/mnt chat, 10/mnt upload, 180/mnt API umum; HTTP `429` + `Retry-After`)* |
| **3** | **Body Size Cap & Anti-ZIP Bomb** — *OWASP A04/A08, ISO 42001 A.7* | **PASS** *(33 MiB KM / 9 MiB history / 2 MiB default; manifest 1 MiB; `.xls` HTTP 400)* | **PARSIAL** *(KM upload 32 MiB & manifest 1 MiB sudah ada, tapi route JSON umum belum dibatasi)* | **PASS** *(33 MiB KM / 9 MiB history / 2 MiB default di `SecurityMiddleware` → HTTP `413`)* |
| **4** | **CORS Whitelist Ketat** — *OWASP A05, ASVS 14.5* | **PASS** *(explicit origin, methods, headers)* | **PARSIAL** *(hanya `origin` & `credentials`)* | **PASS** *(whitelist `methods` & `allowedHeaders` di `main.ts`)* |
| **5** | **SQL Injection Defense** — *OWASP A03* | **PASS** *(parameterized SQLite `?`)* | **PASS** *(100% parameterized PostgreSQL `$1, $2`)* | **PASS** |
| **6** | **Autentikasi, Session, RBAC & CSRF** — *OWASP A01/A07, UU PDP Pasal 35, ISO 27001 A.8.5* | **PASS (Siap Produksi)** *(Google OIDC, `__Host-` cookie, CSRF token, idle 30m / max 8j; lokal `AUTH_ENABLED=false`)* | **FAIL** *(belum ada guard saat `AUTH_ENABLED=true`)* | **PARSIAL-PASS** *(fail-closed Auth HTTP `401` + Origin/CSRF guard HTTP `403` saat `AUTH_ENABLED=true`; Google OIDC penuh masuk tahap pra-rilis v2)* |
| **7** | **Prompt Injection, System Prompt Leakage & Input Cap** — *OWASP LLM01, LLM07, LLM10, ISO 42001 A.6* | **PARSIAL** *(batas panjang pesan + pemisahan system prompt; belum ada detector injection eksplisit)* | **FAIL** *(tidak ada batas karakter & tidak ada guard prompt injection)* | **PASS** *(cap `4.000` karakter + deteksi injeksi EN/ID & ekstraksi system prompt di `prompt-security.util.ts`)* |
| **8** | **PII Masking & Privasi Log** — *UU PDP Pasal 16 & 35, ISO 27701, OWASP LLM02* | **PARSIAL** *(log operasi tidak simpan chat/token, namun belum ada fungsi redaksi NIK/NPWP/HP)* | **FAIL** *(belum ada redaksi PII)* | **PASS** *(`redactPiiForLogs` otomatis menyamarkan NIK 16 digit, NPWP, email, HP, dan Bearer token)* |
| **9** | **Audit Trail Operasional** — *ISO 27001 A.8.15, PerBSSN 4/2021, OWASP A09* | **PASS** *(`operations.py` + SQLite ops)* | **FAIL** *(`/api/admin/events` kosong)* | **PASS** *(`AuditLogService` terintegrasi penuh ke `/api/admin/operations` & `/api/admin/events`, retensi 7 hari / maks 5.000 event bebas-PII)* |
| **10** | **Error Handling Anti-Leak** — *OWASP A05/A09* | **PASS** | **FAIL** *(belum ada global exception filter)* | **PASS** *(`GlobalSecurityExceptionFilter` menyembunyikan stack/SQL & mengembalikan `request_id`)* |

---

## 4. Detail Implementasi Hardening Keamanan (2 Desember 2026)

Seluruh perubahan berikut telah diterapkan pada **JST v2.0** (`D:\jakarta-smarttax-ai-assistant-v2`) tanpa mengganggu mode pengembangan lokal (`AUTH_ENABLED=false`):

1. **`backend/src/security/security.middleware.ts`:**
   - Menambahkan seluruh header keamanan standar (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, `X-Permitted-Cross-Domain-Policies: none`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` pada `/api/*`, `Cache-Control: no-store`, `Strict-Transport-Security` saat HTTPS, dan `X-Request-Id`).
   - Menerapkan *sliding-window rate limiter* per IP (`30/mnt` chat, `10/mnt` upload KM, `180/mnt` API umum → HTTP `429` + `Retry-After`).
   - Menerapkan batas `Content-Length` per route (`33 MiB` upload KM, `9 MiB` riwayat, `2 MiB` default → HTTP `413`).
   - Menerapkan *fail-closed guard* (`401` tanpa sesi/token & `403` jika `Origin` tidak cocok pada `POST/PUT/PATCH/DELETE`) otomatis aktif ketika `AUTH_ENABLED=true`.
2. **`backend/src/security/audit-log.service.ts`:**
   - Mencatat jejak audit operasional (`timestamp`, `category`, `action`, `method`, `status`, `duration_ms`, `request_id`, `error_code`, `component`) dengan retensi 7 hari (maks 5.000 kejadian) **tanpa menyimpan isi chat, token, atau identitas pribadi**, terhubung langsung ke dashboard `/admin`.
3. **`backend/src/security/prompt-security.util.ts` & `backend/src/chat/chat.service.ts`:**
   - Membatasi panjang pesan chat maks `4.000` karakter (`LLM10:2025`) dan memblokir pola *prompt injection* maupun permintaan ekstraksi *system prompt* (`LLM01:2025` & `LLM07:2025`).
   - Menyediakan utilitas `redactPiiForLogs(...)` untuk menyamarkan NIK, NPWP, email, nomor HP, dan Bearer token pada log error (`UU PDP` / `ISO 27701`).
4. **`backend/src/security/security-exception.filter.ts` & `backend/src/main.ts`:**
   - Menghapus header `X-Powered-By: Express`, memperketat whitelist CORS (`methods` & `allowedHeaders`), dan menyaring seluruh exception tak tertangani agar tidak pernah membocorkan query SQL, path server, atau stack trace.
5. **`frontend/next.config.mjs`:**
   - Menambahkan header `Permissions-Policy: geolocation=(), microphone=(), camera=()` melengkapi `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, dan `poweredByHeader: false`.

### Hasil Verifikasi Teknis (2 Desember 2026)
- `nest build` (`D:\jakarta-smarttax-ai-assistant-v2\backend`): **0 error**.
- `vitest run` (`npm test`): **22/22 tes lulus (`4/4` file uji, `1,23 dtk`)**, termasuk **`4/4` tes keamanan baru** di `backend/test/security.spec.ts` (verifikasi blokir *prompt injection* EN/ID, blokir pesan `>4.000` karakter, redaksi PII NIK/NPWP/email/HP/Bearer, audit log query & median, seluruh security headers + HSTS, batas payload HTTP `413`, dan rate limiter HTTP `429`).

---

## 5. Roadmap Kepatuhan Pra-Produksi (Wajib Sebelum Rilis Publik)

Agar sistem sepenuhnya siap diaudit berdasarkan **UU PDP**, **Peraturan BSSN No. 4/2021**, dan **ISO/IEC 27001:2022** saat dibuka ke publik (di luar localhost):

| Prioritas | Tindakan Pra-Produksi | Standar Terkait |
| --- | --- | --- |
| **P0 (Wajib sebelum Go-Live)** | Aktifkan `AUTH_ENABLED=true`, integrasikan Google OIDC / SSO instansi pada v2.0 (paritas dengan v1), dan aktifkan TLS/HTTPS di reverse proxy (Nginx/Caddy) agar HSTS & cookie `__Host-` aktif. | UU PDP Pasal 35, ISO 27001 A.8.5, OWASP A01/A07 |
| **P0 (Wajib sebelum Go-Live)** | Ganti kredensial database lokal (`docker-compose.yml` / `.env`) dengan password kuat dari *secret manager*, serta aktifkan enkripsi volume disk (*encryption at rest*) & backup terenkripsi PostgreSQL. | UU PDP Pasal 35, ISO 27001 A.8.24 |
| **P1 (Sebelum Publik Luas)** | Sediakan mekanisme ekspor & hapus seluruh data akun/riwayat percakapan oleh pengguna (pemenuhan hak subjek data UU PDP) serta persistensi audit log ke tabel PostgreSQL/SIEM. | UU PDP Pasal 8–12, ISO 27701, PerBSSN 4/2021 |
| **P1 (Sebelum Publik Luas)** | Lakukan *IT Security Assessment* (ITSA) / *Penetration Testing* oleh pihak independen atau tim CSIRT/Diskominfotik DKI Jakarta, serta susun SOP Tanggap Insiden & Notifikasi Kebocoran `3×24 jam`. | UU PDP Pasal 46, PerBSSN 4/2021, ISO 27001 A.5.24 |
| **P2 (Penyelarasan v1)** | Apabila v1 Lite/Original tetap dipertahankan paralel dengan v2, salin utilitas `validateUserPromptSecurity` dan `redactPiiForLogs` ke backend Python v1 agar paritas keamanan AI 100% seragam. | OWASP LLM01/LLM02/LLM07, ISO 42001 A.6 |
