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
            <strong>Ringkasan singkat:</strong> Dengan membuat akun, Anda ikut membantu
            mengembangkan Jakarta SmartTax AI. Saat ini, masukan Anda tersimpan di perangkat ini.
            JST belum mengumpulkan percakapan untuk evaluasi bersama. Jangan tulis NIK, NOP, NPWP,
            atau identitas wajib pajak di chat.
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
              Di browser perangkat Anda, tersimpan salinan sementara pemulihan draf, preferensi tema
              pengunjung, dan reaksi masukan sederhana (👍/👎) yang terpisah per akun. Jangan
              memasukkan NIK, NOP, NPWP, nomor telepon, alamat pribadi wajib pajak, atau dokumen
              rahasia ke dalam kolom chat.
            </p>
          </section>

          <section id="bagian-kontribusi">
            <h2>3. Kontribusi untuk Pengembangan AI</h2>
            <p>
              <strong>Yang aktif saat ini:</strong> Pengumpulan percakapan secara terpusat untuk
              evaluasi belum aktif. Reaksi masukan (👍/👎) hanya tersimpan lokal di browser
              perangkat Anda dan tidak dikirim otomatis ke server maupun pihak luar.
            </p>
            <p>
              <strong>Rencana tahap pengembangan berikutnya:</strong> Evaluasi mutu internal dapat
              menggunakan statistik agregat anonim serta contoh pertanyaan, jawaban, dan masukan baru
              yang telah benar-benar dianonimkan untuk ditinjau oleh tim pengelola manusia. Materi
              sensitif dikecualikan, tidak ada pelatihan model otomatis, dan tidak ada pengiriman
              percakapan ke layanan AI eksternal.
            </p>
          </section>

          <section id="bagian-anonimisasi">
            <h2>4. Anonimisasi, Pembatasan Akses &amp; Pihak Penerima</h2>
            <p>
              Sebelum teks dapat dipakai untuk evaluasi bersama di tahap berikutnya, identitas akun
              dipisahkan dari statistik dan seluruh pengenal langsung maupun tidak langsung—termasuk
              NIK, NOP, NPWP, kontak, alamat, dan gabungan ciri kasus yang unik—wajib dihapus.
            </p>
            <p>
              Menyamarkan nama, hash, atau ID akun saja tidak cukup untuk menganggap teks anonim.
              Jika suatu contoh masih memungkinkan pengenalan seseorang, contoh tersebut tidak boleh
              diteruskan dan evaluasi dibatasi pada statistik agregat anonim.
            </p>
          </section>

          <section id="bagian-simpan">
            <h2>5. Penyimpanan, Keamanan, Penghapusan &amp; Hak Pengguna</h2>
            <p>
              Data akun dan riwayat pribadi disimpan pada server lokal selama akun aktif atau hingga
              dihapus sesuai ketentuan pengelola. Masukan lokal di browser dapat dibatalkan kapan
              saja dari pesan terkait. Jika di masa mendatang hasil evaluasi telah dianonimkan secara
              permanen sehingga tidak lagi terhubung ke akun Anda, data agregat tersebut tidak dapat
              ditarik kembali secara individual.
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
