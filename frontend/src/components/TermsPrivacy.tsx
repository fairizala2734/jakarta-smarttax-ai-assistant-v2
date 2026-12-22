"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { CURRENT_POLICY_EFFECTIVE_LABEL, CURRENT_POLICY_VERSION } from "@/lib/account";
import type { EffectiveTheme } from "@/lib/appearance";

export interface TermsPrivacyProps {
  /** 'acceptance' when navigated from /register or activation flow with in-memory draft; 'readonly' otherwise. */
  mode: "readonly" | "acceptance";
  actionLabel?: string;
  busy?: boolean;
  errorMessage?: string;
  backHref?: string;
  onBack?: () => void;
  onConfirmAccept?: () => Promise<void> | void;
  effectiveTheme?: EffectiveTheme;
  onToggleTheme?: () => void;
}

export default function TermsPrivacy({
  mode,
  actionLabel = "Setuju dan buat akun",
  busy = false,
  errorMessage = "",
  backHref = "/login",
  onBack,
  onConfirmAccept,
  effectiveTheme = "dark",
  onToggleTheme,
}: TermsPrivacyProps) {
  const [accepted, setAccepted] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accepted || busy || !onConfirmAccept) return;
    await onConfirmAccept();
  };

  return (
    <main className="auth-screen is-policy">
      <article className="auth-card is-policy-card">
        <div className="auth-card-top">
          {onBack ? (
            <button type="button" className="auth-back-link" onClick={onBack} disabled={busy}>
              <ArrowLeftIcon size={16} aria-hidden="true" />
              <span>Kembali</span>
            </button>
          ) : (
            <Link href={backHref} className="auth-back-link">
              <ArrowLeftIcon size={16} aria-hidden="true" />
              <span>Kembali</span>
            </Link>
          )}
          {onToggleTheme && (
            <button
              type="button"
              className="auth-theme-btn"
              onClick={onToggleTheme}
              aria-label={effectiveTheme === "dark" ? "Ganti ke tema terang" : "Ganti ke tema gelap"}
              title={effectiveTheme === "dark" ? "Tema terang" : "Tema gelap"}
            >
              {effectiveTheme === "dark" ? <SunIcon size={18} /> : <MoonIcon size={18} />}
            </button>
          )}
        </div>

        <header className="auth-policy-header">
          <p className="auth-brand-title">Jakarta SmartTax AI</p>
          <h1>Ketentuan Penggunaan &amp; Kebijakan Privasi</h1>
          <p className="auth-policy-meta">
            Versi {CURRENT_POLICY_VERSION} · Berlaku: {CURRENT_POLICY_EFFECTIVE_LABEL}
          </p>
        </header>

        <section className="auth-policy-summary" aria-label="Ringkasan utama">
          <p>
            <strong>Ringkasan singkat:</strong> Saat Anda mengklik 👍 atau 👎 pada jawaban chat,
            penilaian beserta satu pasangan pertanyaan dan jawaban terkait langsung dikirim ke tim
            admin untuk pemantauan mutu (disimpan maksimal 90 hari dan dapat ditarik kapan saja).
            Pengenal sensitif berformat jelas disamarkan otomatis sebelum disimpan, dan pasangan
            berisiko yang tidak dapat dipisahkan tetap dikecualikan otomatis. Jangan tulis NIK, NOP,
            NPWP, atau identitas wajib pajak di chat.
          </p>
          <dl className="auth-policy-qa">
            <div>
              <dt>Apa yang terjadi saat saya mendaftar?</dt>
              <dd>
                Akun lokal Anda dibuat di server JST. Pendaftaran mandiri menunggu persetujuan Admin
                (kecuali menggunakan kode undangan yang sah).
              </dd>
            </div>
            <div>
              <dt>Siapa yang dapat melihat percakapan saya?</dt>
              <dd>
                Percakapan pribadi Anda terisolasi per akun. Pengguna lain maupun Admin tidak
                mendapat akses otomatis ke ruang chat pribadi Anda.
              </dd>
            </div>
            <div>
              <dt>Bagaimana saya menghubungi pengelola?</dt>
              <dd>
                Hubungi Admin internal yang mengelola perangkat uji lokal Anda (kanal kontak resmi
                instansi ditetapkan sebelum rilis produksi).
              </dd>
            </div>
          </dl>
        </section>

        <nav className="auth-policy-toc" aria-label="Daftar bagian kebijakan">
          <a href="#bagian-ketentuan">Ketentuan Penggunaan</a>
          <a href="#bagian-data">Data Akun &amp; Riwayat</a>
          <a href="#bagian-kontribusi">Pengembangan AI</a>
          <a href="#bagian-anonimisasi">Anonimisasi &amp; Akses</a>
          <a href="#bagian-simpan">Penyimpanan &amp; Hak</a>
          <a href="#bagian-perubahan">Perubahan &amp; Kontak</a>
        </nav>

        <div className="auth-policy-body">
          <section id="bagian-ketentuan">
            <h2>1. Ketentuan Penggunaan &amp; Batas Akurasi</h2>
            <p>
              Jakarta SmartTax AI disediakan untuk pengujian terbatas dan pendampingan informasi
              perpajakan daerah DKI Jakarta. Anda bertanggung jawab menjaga kerahasiaan kata sandi
              dan sesi akun Anda.
            </p>
            <p>
              Jawaban AI dapat mengandung kekeliruan atau keterbatasan cakupan dokumen. Anda wajib
              memeriksa kembali rujukan pasal, peraturan daerah, serta hasil perhitungan sebelum
              menggunakannya untuk keputusan resmi.
            </p>
          </section>

          <section id="bagian-data">
            <h2>2. Kebijakan Privasi — Data Akun, Sesi &amp; Riwayat</h2>
            <p>
              Untuk menjalankan akun, server JST menyimpan nama lengkap, username, email, unit
              kerja (opsional), hash kata sandi (Argon2id), token sesi ter-hash, preferensi tampilan,
              catatan penerimaan versi kebijakan, serta riwayat percakapan akun Anda.
            </p>
            <p>
              Di browser perangkat Anda, tersimpan salinan sementara pemulihan draf dan preferensi
              tema pengunjung. Saat Anda memberi reaksi 👍/👎 pada jawaban chat, penilaian dan
              pasangan pertanyaan–jawaban yang lolos penyaringan disimpan di server JST untuk
              pemantauan tim admin. Jangan memasukkan NIK, NOP, NPWP, nomor telepon, alamat pribadi
              wajib pajak, atau dokumen rahasia ke dalam kolom chat maupun komentar masukan.
            </p>
          </section>

          <section id="bagian-kontribusi">
            <h2>3. Kontribusi untuk Pengembangan AI</h2>
            <p>
              <strong>Yang aktif saat ini (Versi 1.2):</strong> Hanya klik 👍 atau 👎 baru yang
              mengirim penilaian beserta satu pasangan pertanyaan–jawaban terkait ke tim admin
              internal untuk pemantauan mutu. Kategori dan komentar boleh dikosongkan. Riwayat
              percakapan lain dan reaksi lokal lama tidak diunggah otomatis. Tidak ada pelatihan
              model otomatis dan tidak ada pengiriman data ke layanan AI eksternal.
            </p>
            <p>
              <strong>Catatan pembaruan versi kebijakan:</strong> Akun yang mendaftar pada versi
              sebelumnya (mis. Versi 1.1) tetap mempertahankan catatan persetujuan awalnya tanpa
              diubah. Pemberitahuan feedback Versi 1.3 (terpisah dari versi ketentuan akun 1.2)
              tersedia melalui tooltip dan deskripsi aksesibel ikon 👍/👎 serta menu Privasi &amp;
              Data.
            </p>
          </section>

          <section id="bagian-anonimisasi">
            <h2>4. Penyaringan Data, Pembatasan Akses &amp; Pihak Penerima</h2>
            <p>
              Relasi privat pemilik akun dan identitas ruang chat dipisahkan dari tampilan
              pemantauan Evaluasi AI. Sebelum pasangan teks disimpan di server, sistem menyamarkan
              pengenal berformat jelas (email, telepon, NIK, NOP, NPWP) menjadi penanda seperti{" "}
              <code>[email disamarkan]</code> dan mempertahankan konteks aman. Bila masih terdapat
              risiko tersisa, identitas/alamat yang tidak dapat dipisahkan, token, markup berbahaya,
              atau teks melebihi batas panjang, reaksi tetap dicatat tanpa kedua teks tersebut.
            </p>
            <p>
              Penyaringan pola tidak menjamin anonimitas permanen atas teks bebas. Karena itu akses
              pemantauan dibatasi hanya bagi Administrator aktif pada server JST, tanpa tautan ke
              ruang chat pribadi Anda dan tanpa penyerahan ke pihak eksternal.
            </p>
          </section>

          <section id="bagian-simpan">
            <h2>5. Penyimpanan, Retensi 90 Hari, Penghapusan &amp; Hak Pengguna</h2>
            <p>
              Data masukan disimpan di server lokal maksimal <strong>90 hari</strong> sejak waktu
              klik. Item berusia 90 hari atau lebih dikecualikan dari setiap akses dan dibersihkan
              secara fisik pada akses fitur berikutnya (dapat terdapat jeda hingga akses berikutnya;
              salinan cadangan basis data mengikuti jadwal retensi backup operator).
            </p>
            <p>
              Anda berhak menarik masukan kapan saja melalui tombol <strong>Cancel</strong> pada
              pop-up masukan maupun melalui tombol <strong>Tarik masukan</strong> di menu{" "}
              <strong>Pengaturan → Privasi &amp; Data</strong> (termasuk setelah ruang chat
              dihapus). Penghapusan akun permanen juga menghapus seluruh masukan terkait.
            </p>
            <p>
              Anda dapat mengubah profil, memperbarui kata sandi, dan mencabut sesi perangkat kapan
              saja melalui menu <strong>Profil</strong> dan <strong>Pengaturan</strong>.
            </p>
          </section>

          <section id="bagian-perubahan">
            <h2>6. Perubahan Kebijakan, Versi &amp; Kontak Pengelola</h2>
            <p>
              Dokumen ini berstatus <strong>Draf Uji Lokal (Versi {CURRENT_POLICY_VERSION})</strong>.
              Pembaruan ketentuan atau perubahan cara pemrosesan data akan menaikkan nomor versi dan
              diberitahukan sebelum berlaku. Masa simpan rinci dan alamat kontak resmi unit pengelola
              akan dikonfirmasi sebelum layanan dibuka di luar pengujian terbatas.
            </p>
          </section>
        </div>

        {mode === "acceptance" && (
          <form className="auth-policy-accept" onSubmit={handleSubmit}>
            {errorMessage && (
              <p className="auth-feedback is-error" role="alert">
                {errorMessage}
              </p>
            )}
            <label className="auth-terms-check">
              <input
                type="checkbox"
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
                disabled={busy}
              />
              <span>
                Saya telah membaca dan menyetujui Ketentuan Penggunaan &amp; Kebijakan Privasi
                Jakarta SmartTax AI (Versi {CURRENT_POLICY_VERSION}) serta memahami pemberitahuan
                pengembangan AI di atas.
              </span>
            </label>
            <div className="auth-policy-actions">
              {onBack && (
                <button type="button" className="jst-float-btn" onClick={onBack} disabled={busy}>
                  Kembali ke Formulir
                </button>
              )}
              <button
                type="submit"
                className="auth-primary-btn"
                disabled={!accepted || busy}
              >
                {busy ? "Memproses…" : actionLabel}
              </button>
            </div>
          </form>
        )}
      </article>
    </main>
  );
}
