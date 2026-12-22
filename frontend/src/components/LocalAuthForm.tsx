"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { EyeIcon } from "@phosphor-icons/react/dist/csr/Eye";
import { EyeSlashIcon } from "@phosphor-icons/react/dist/csr/EyeSlash";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { apiFetch, setCsrfToken } from "@/lib/api";
import { validatePasswordInput, validateRegisterStep1 } from "@/lib/account";
import { useAuthShell } from "./AuthProvider";

export interface LocalAuthFormProps {
  pageMode: "login" | "register";
}

export default function LocalAuthForm({ pageMode }: LocalAuthFormProps) {
  const router = useRouter();
  const {
    connectionError,
    effectiveTheme,
    toggleTheme,
    registrationDraft,
    setRegistrationDraft,
    clearRegistrationDraft,
    authNotice,
    setAuthNotice,
    completeAuthentication,
  } = useAuthShell();

  const [subMode, setSubMode] = useState<"default" | "activate" | "reset">(registrationDraft?.flow === "activate" ? "activate" : "default");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [infoNotice, setInfoNotice] = useState(authNotice || "");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // Login fields
  const [identifier, setIdentifier] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [showLoginPass, setShowLoginPass] = useState(false);

  // Register fields (hydrated from in-memory draft if user clicked Back from /ketentuan-privasi)
  const [name, setName] = useState(registrationDraft?.flow === "register" ? registrationDraft.name : "");
  const [username, setUsername] = useState(
    registrationDraft?.flow === "register" ? registrationDraft.username : "",
  );
  const [email, setEmail] = useState(registrationDraft?.flow === "register" ? registrationDraft.email : "");
  const [unitKerja, setUnitKerja] = useState(
    registrationDraft?.flow === "register" ? registrationDraft.unitKerja : "",
  );
  const [password, setPassword] = useState(
    registrationDraft ? registrationDraft.password : "",
  );
  const [passwordConfirm, setPasswordConfirm] = useState(
    registrationDraft ? registrationDraft.passwordConfirm : "",
  );
  const [inviteToken, setInviteToken] = useState(
    registrationDraft?.flow === "register" ? registrationDraft.inviteToken : "",
  );
  const [showRegPass, setShowRegPass] = useState(false);

  // Activate / Reset token fields
  const [actionToken, setActionToken] = useState(
    registrationDraft?.flow === "activate" ? registrationDraft.actionToken : "",
  );

  useEffect(() => {
    if (authNotice) {
      setInfoNotice(authNotice);
    }
  }, [authNotice]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    setInfoNotice("");
    setAuthNotice("");
    if (!identifier.trim() || !loginPassword) {
      setFormError("Masukkan username atau email serta kata sandi Anda.");
      return;
    }
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: identifier.trim(), password: loginPassword }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(
          data?.message || "Username/email atau kata sandi tidak valid, atau akun belum aktif.",
        );
        return;
      }
      setCsrfToken(data.csrf_token || null);
      completeAuthentication({
        user: data.user,
        preferences: data.preferences ?? null,
        csrf_token: data.csrf_token ?? null,
      });
    } catch {
      setFormError("Belum dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
    } finally {
      setBusy(false);
    }
  };

  const handleContinueRegisterToTerms = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    setInfoNotice("");
    const errs = validateRegisterStep1({
      name,
      username,
      email,
      password,
      passwordConfirm,
    });
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) {
      const firstKey = Object.keys(errs)[0];
      const mapId: Record<string, string> = {
        name: "jst-reg-name",
        username: "jst-reg-user",
        email: "jst-reg-email",
        password: "jst-reg-pw",
        passwordConfirm: "jst-reg-pw2",
      };
      const el = document.getElementById(mapId[firstKey]);
      el?.focus();
      return;
    }

    // Store draft ONLY in parent React memory (never in URL, history state, or browser storage)
    setRegistrationDraft({
      flow: "register",
      name: name.trim(),
      username: username.trim(),
      email: email.trim(),
      unitKerja: unitKerja.trim(),
      password,
      passwordConfirm,
      inviteToken: inviteToken.trim(),
      actionToken: "",
    });
    router.push("/ketentuan-privasi");
  };

  const handleContinueActivateToTerms = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    if (!actionToken.trim()) {
      setFormError("Masukkan token aktivasi satu kali dari Admin.");
      return;
    }
    const pErr = validatePasswordInput(password);
    if (pErr) {
      setFormError(pErr);
      return;
    }
    if (password !== passwordConfirm) {
      setFormError("Konfirmasi kata sandi tidak cocok.");
      return;
    }
    setRegistrationDraft({
      flow: "activate",
      name: "",
      username: "",
      email: "",
      unitKerja: "",
      password,
      passwordConfirm,
      inviteToken: "",
      actionToken: actionToken.trim(),
    });
    router.push("/ketentuan-privasi");
  };

  const resetting = React.useRef(false);
  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    setInfoNotice("");
    if (!actionToken.trim()) {
      setFormError("Masukkan token pemulihan dari Admin.");
      return;
    }
    const pErr = validatePasswordInput(password);
    if (pErr) {
      setFormError(pErr);
      return;
    }
    if (password !== passwordConfirm) {
      setFormError("Konfirmasi kata sandi baru tidak cocok.");
      return;
    }
    if (resetting.current) return;
    resetting.current = true;
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: actionToken.trim(),
          new_password: password,
          new_password_confirm: passwordConfirm,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(data?.message || "Token pemulihan tidak valid, sudah digunakan, atau kedaluwarsa.");
        return;
      }
      clearRegistrationDraft();
      setActionToken("");
      setPassword("");
      setPasswordConfirm("");
      setSubMode("default");
      setInfoNotice(
        data?.message || "Kata sandi berhasil diperbarui. Silakan masuk dengan kata sandi baru.",
      );
    } catch {
      setFormError("Belum dapat terhubung ke server. Coba lagi sebentar.");
    } finally {
      resetting.current = false;
      setBusy(false);
    }
  };

  const showLoginForm = pageMode === "login" && subMode === "default";
  const showRegisterForm = pageMode === "register";
  const showActivateForm = pageMode === "login" && subMode === "activate";
  const showResetForm = pageMode === "login" && subMode === "reset";

  return (
    <main className="auth-screen">
      <section className={`auth-card ${showRegisterForm ? "is-register" : ""}`}>
        <div className="auth-header-row">
          <p className="auth-brand-title">Jakarta SmartTax AI</p>
          <button
            type="button"
            className="auth-theme-btn"
            onClick={() => void toggleTheme()}
            aria-label={effectiveTheme === "dark" ? "Ganti ke tema terang" : "Ganti ke tema gelap"}
            title={effectiveTheme === "dark" ? "Tema terang" : "Tema gelap"}
          >
            {effectiveTheme === "dark" ? <SunIcon size={18} /> : <MoonIcon size={18} />}
          </button>
        </div>

        <h1 className="auth-heading-center">
          {showLoginForm
            ? "Masuk"
            : showRegisterForm
              ? "Buat Akun"
              : showActivateForm
                ? "Aktivasi Akun"
                : "Pemulihan Kata Sandi"}
        </h1>

        {(connectionError || formError) && (
          <p className="auth-feedback is-error" role="alert">
            {formError || connectionError}
          </p>
        )}
        {infoNotice && (
          <p className="auth-feedback is-info" role="status">
            {infoNotice}
          </p>
        )}

        {showLoginForm && (
          <form className="auth-form" onSubmit={handleLogin} noValidate>
            <div className="auth-field">
              <label htmlFor="jst-login-id">Username atau Email</label>
              <input
                id="jst-login-id"
                type="text"
                autoComplete="username"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder="nama.pengguna atau email@instansi.go.id"
                required
              />
            </div>

            <div className="auth-field">
              <label htmlFor="jst-login-pw">Kata Sandi</label>
              <div className="auth-password-wrap">
                <input
                  id="jst-login-pw"
                  type={showLoginPass ? "text" : "password"}
                  autoComplete="current-password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Masukkan kata sandi"
                  required
                />
                <button
                  type="button"
                  className="auth-pw-toggle"
                  onClick={() => setShowLoginPass((v) => !v)}
                  aria-label={showLoginPass ? "Sembunyikan kata sandi" : "Tampilkan kata sandi"}
                >
                  {showLoginPass ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
                </button>
              </div>
            </div>

            <div className="auth-forgot-row">
              <button
                type="button"
                className="auth-inline-link"
                onClick={() => {
                  setSubMode("reset");
                  setFormError("");
                  setInfoNotice("");
                }}
              >
                Lupa kata sandi?
              </button>
            </div>

            <button type="submit" className="auth-primary-btn" disabled={busy}>
              {busy ? "Memeriksa…" : "Masuk"}
            </button>

            <p className="auth-switch-line">
              Belum punya akun?{" "}
              <Link href="/register" className="auth-strong-link">
                Daftar
              </Link>
            </p>

            <div className="auth-secondary-row">
              <button
                type="button"
                className="auth-inline-link"
                onClick={() => {
                  setSubMode("activate");
                  setFormError("");
                  setInfoNotice("");
                }}
              >
                Aktivasi akun buatan Admin
              </button>
              <Link href="/ketentuan-privasi" className="auth-inline-link">
                Ketentuan &amp; Privasi
              </Link>
            </div>
          </form>
        )}

        {showRegisterForm && (
          <form className="auth-form" onSubmit={handleContinueRegisterToTerms} noValidate>
            <div className="auth-grid-2">
              <div className="auth-field">
                <label htmlFor="jst-reg-name">Nama Lengkap</label>
                <input
                  id="jst-reg-name"
                  type="text"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Nama lengkap"
                  required
                />
                {fieldErrors.name && <small className="auth-field-err">{fieldErrors.name}</small>}
              </div>

              <div className="auth-field">
                <label htmlFor="jst-reg-user">Username (tanpa @)</label>
                <input
                  id="jst-reg-user"
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="mis. budi.santoso"
                  required
                />
                {fieldErrors.username && <small className="auth-field-err">{fieldErrors.username}</small>}
              </div>
            </div>

            <div className="auth-grid-2">
              <div className="auth-field">
                <label htmlFor="jst-reg-email">Email</label>
                <input
                  id="jst-reg-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="nama@instansi.go.id"
                  required
                />
                {fieldErrors.email && <small className="auth-field-err">{fieldErrors.email}</small>}
              </div>

              <div className="auth-field">
                <label htmlFor="jst-reg-unit">Unit Kerja (Opsional)</label>
                <input
                  id="jst-reg-unit"
                  type="text"
                  value={unitKerja}
                  onChange={(e) => setUnitKerja(e.target.value)}
                  placeholder="Contoh: UPPPD / Bidang"
                />
              </div>
            </div>

            <div className="auth-grid-2">
              <div className="auth-field">
                <label htmlFor="jst-reg-pw">Kata Sandi (8–128 karakter)</label>
                <div className="auth-password-wrap">
                  <input
                    id="jst-reg-pw"
                    type={showRegPass ? "text" : "password"}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimal 8 karakter"
                    required
                  />
                  <button
                    type="button"
                    className="auth-pw-toggle"
                    onClick={() => setShowRegPass((v) => !v)}
                    aria-label={showRegPass ? "Sembunyikan kata sandi" : "Tampilkan kata sandi"}
                  >
                    {showRegPass ? <EyeSlashIcon size={18} /> : <EyeIcon size={18} />}
                  </button>
                </div>
                {fieldErrors.password && <small className="auth-field-err">{fieldErrors.password}</small>}
              </div>

              <div className="auth-field">
                <label htmlFor="jst-reg-pw2">Konfirmasi Kata Sandi</label>
                <input
                  id="jst-reg-pw2"
                  type={showRegPass ? "text" : "password"}
                  autoComplete="new-password"
                  value={passwordConfirm}
                  onChange={(e) => setPasswordConfirm(e.target.value)}
                  placeholder="Ulangi kata sandi"
                  required
                />
                {fieldErrors.passwordConfirm && (
                  <small className="auth-field-err">{fieldErrors.passwordConfirm}</small>
                )}
              </div>
            </div>

            <div className="auth-field">
              <label htmlFor="jst-reg-invite">Kode Undangan (Opsional)</label>
              <input
                id="jst-reg-invite"
                type="text"
                value={inviteToken}
                onChange={(e) => setInviteToken(e.target.value)}
                placeholder="Kosongkan jika mendaftar dengan persetujuan Admin"
              />
            </div>

            <button type="submit" className="auth-primary-btn" disabled={busy}>
              Lanjut ke ketentuan
            </button>

            <p className="auth-switch-line">
              Sudah punya akun?{" "}
              <Link href="/login" className="auth-strong-link">
                Masuk
              </Link>
            </p>
          </form>
        )}

        {showActivateForm && (
          <form className="auth-form" onSubmit={handleContinueActivateToTerms} noValidate>
            <p className="auth-helper">
              Masukkan token aktivasi satu kali dari Admin dan tetapkan kata sandi Anda sendiri.
            </p>
            <div className="auth-field">
              <label htmlFor="jst-act-token">Token Aktivasi</label>
              <input
                id="jst-act-token"
                type="text"
                value={actionToken}
                onChange={(e) => setActionToken(e.target.value)}
                placeholder="Tempel token aktivasi"
                required
              />
            </div>
            <div className="auth-field">
              <label htmlFor="jst-act-pw">Kata Sandi Baru (8–128 karakter)</label>
              <input
                id="jst-act-pw"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <div className="auth-field">
              <label htmlFor="jst-act-pw2">Konfirmasi Kata Sandi Baru</label>
              <input
                id="jst-act-pw2"
                type="password"
                autoComplete="new-password"
                value={passwordConfirm}
                onChange={(e) => setPasswordConfirm(e.target.value)}
                required
              />
            </div>
            <button type="submit" className="auth-primary-btn" disabled={busy}>
              Lanjut ke ketentuan
            </button>
            <div className="auth-secondary-row">
              <button type="button" className="auth-inline-link" disabled={busy} onClick={() => {
                clearRegistrationDraft();
                setActionToken("");
                setPassword("");
                setPasswordConfirm("");
                setFormError("");
                setSubMode("default");
              }}>
                Kembali ke Masuk
              </button>
            </div>
          </form>
        )}

        {showResetForm && (
          <form className="auth-form" onSubmit={handleResetPassword} noValidate>
            <p className="auth-helper">
              Hubungi Admin setelah verifikasi identitas di luar aplikasi untuk memperoleh token
              pemulihan singkat sekali pakai.
            </p>
            <div className="auth-field">
              <label htmlFor="jst-rst-token">Token Pemulihan Kata Sandi</label>
              <input
                id="jst-rst-token"
                type="text"
                value={actionToken}
                onChange={(e) => setActionToken(e.target.value)}
                placeholder="Tempel token pemulihan"
                required
              />
            </div>
            <div className="auth-field">
              <label htmlFor="jst-rst-pw">Kata Sandi Baru (8–128 karakter)</label>
              <input
                id="jst-rst-pw"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <div className="auth-field">
              <label htmlFor="jst-rst-pw2">Konfirmasi Kata Sandi Baru</label>
              <input
                id="jst-rst-pw2"
                type="password"
                autoComplete="new-password"
                value={passwordConfirm}
                onChange={(e) => setPasswordConfirm(e.target.value)}
                required
              />
            </div>
            <button type="submit" className="auth-primary-btn" disabled={busy}>
              {busy ? "Menyimpan…" : "Simpan Kata Sandi Baru"}
            </button>
            <div className="auth-secondary-row">
              <button type="button" className="auth-inline-link" disabled={busy} onClick={() => {
                clearRegistrationDraft();
                setActionToken("");
                setPassword("");
                setPasswordConfirm("");
                setFormError("");
                setSubMode("default");
              }}>
                Kembali ke Masuk
              </button>
            </div>
          </form>
        )}
      </section>
    </main>
  );
}
