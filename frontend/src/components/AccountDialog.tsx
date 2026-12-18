"use client";

import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { UserIcon } from "@phosphor-icons/react/dist/csr/User";
import { SlidersHorizontalIcon } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { ShieldCheckIcon } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { LockKeyIcon } from "@phosphor-icons/react/dist/csr/LockKey";
import { apiFetch } from "@/lib/api";
import {
  type FontSizePreference,
  type PrivacyContributionChoice,
  type SessionInfo,
  validatePasswordInput,
  validateUsernameInput,
} from "@/lib/account";
import { useAuth } from "./AuthProvider";
import PrivacyChoices from "./PrivacyChoices";

export type AccountDialogMode = "profile" | "settings";
export type SettingsTab = "general" | "privacy" | "security";

export interface AccountDialogProps {
  open: boolean;
  mode: AccountDialogMode;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}

export default function AccountDialog({
  open,
  mode,
  onClose,
  returnFocusTo,
}: AccountDialogProps) {
  const { user, preferences, appVersion, updateUser, updatePreferences } = useAuth();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);

  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [busy, setBusy] = useState(false);
  const [feedbackMsg, setFeedbackMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Profile form state
  const [name, setName] = useState(user.name || "");
  const [username, setUsername] = useState(user.username || "");
  const [unitKerja, setUnitKerja] = useState(user.unit_kerja || "");
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  // Security tab state
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState("");
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const profileDirty =
    mode === "profile" &&
    (name.trim() !== (user.name || "").trim() ||
      username.trim() !== (user.username || "").trim() ||
      unitKerja.trim() !== (user.unit_kerja || "").trim());

  const passwordDirty =
    mode === "settings" &&
    settingsTab === "security" &&
    Boolean(currentPassword || newPassword || newPasswordConfirm);

  const hasUnsavedChanges = profileDirty || passwordDirty;

  useEffect(() => {
    if (!open) return;
    setName(user.name || "");
    setUsername(user.username || "");
    setUnitKerja(user.unit_kerja || "");
    setCurrentPassword("");
    setNewPassword("");
    setNewPasswordConfirm("");
    setFeedbackMsg(null);
    setConfirmDiscardOpen(false);
    setTimeout(() => {
      dialogRef.current?.focus({ preventScroll: true });
    }, 10);
  }, [open, mode, user.name, user.username, user.unit_kerja]);

  const loadSessions = async () => {
    if (user.local) {
      setSessions([]);
      return;
    }
    setSessionsLoading(true);
    try {
      const res = await apiFetch("/api/auth/sessions");
      if (res.ok) {
        const data = await res.json();
        setSessions(Array.isArray(data.sessions) ? data.sessions : []);
      }
    } finally {
      setSessionsLoading(false);
    }
  };

  useEffect(() => {
    if (open && mode === "settings" && settingsTab === "security") {
      void loadSessions();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, settingsTab]);

  const finishClose = () => {
    setConfirmDiscardOpen(false);
    onClose();
    if (returnFocusTo && typeof returnFocusTo.focus === "function") {
      setTimeout(() => returnFocusTo.focus({ preventScroll: true }), 0);
    }
  };

  const requestClose = () => {
    if (busy) return;
    if (hasUnsavedChanges && !confirmDiscardOpen) {
      setConfirmDiscardOpen(true);
      return;
    }
    finishClose();
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        requestClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, busy, hasUnsavedChanges, confirmDiscardOpen]);

  if (!open || !mounted) return null;

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedbackMsg(null);
    if (user.local) {
      setFeedbackMsg({ kind: "err", text: "Profil lokal pengembangan tidak disimpan ke basis data akun." });
      return;
    }
    const cleanName = name.trim().replace(/\s+/g, " ");
    if (cleanName.length < 2 || cleanName.length > 100) {
      setFeedbackMsg({ kind: "err", text: "Nama lengkap harus 2–100 karakter." });
      return;
    }
    const uErr = validateUsernameInput(username);
    if (uErr) {
      setFeedbackMsg({ kind: "err", text: uErr });
      return;
    }
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: cleanName,
          username: username.trim(),
          unit_kerja: unitKerja.trim() || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedbackMsg({ kind: "err", text: data?.message || "Gagal memperbarui profil." });
        return;
      }
      if (data.user) updateUser(data.user);
      setFeedbackMsg({ kind: "ok", text: "Profil berhasil diperbarui." });
    } catch {
      setFeedbackMsg({ kind: "err", text: "Gagal terhubung ke server." });
    } finally {
      setBusy(false);
    }
  };

  const handlePatchPreferences = async (patch: {
    font_size?: FontSizePreference;
    privacy_contribution?: PrivacyContributionChoice;
  }) => {
    setFeedbackMsg(null);
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedbackMsg({ kind: "err", text: data?.message || "Gagal menyimpan pengaturan." });
        return;
      }
      if (data.preferences) updatePreferences(data.preferences);
      setFeedbackMsg({ kind: "ok", text: "Pengaturan tersimpan untuk akun ini." });
    } catch {
      setFeedbackMsg({ kind: "err", text: "Gagal terhubung ke server." });
    } finally {
      setBusy(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedbackMsg(null);
    if (user.local) {
      setFeedbackMsg({ kind: "err", text: "Ubah kata sandi hanya tersedia pada mode akun lokal." });
      return;
    }
    const pErr = validatePasswordInput(newPassword);
    if (pErr) {
      setFeedbackMsg({ kind: "err", text: pErr });
      return;
    }
    if (newPassword !== newPasswordConfirm) {
      setFeedbackMsg({ kind: "err", text: "Konfirmasi kata sandi baru tidak cocok." });
      return;
    }
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
          new_password_confirm: newPasswordConfirm,
          revoke_other_sessions: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedbackMsg({ kind: "err", text: data?.message || "Gagal mengubah kata sandi." });
        return;
      }
      setCurrentPassword("");
      setNewPassword("");
      setNewPasswordConfirm("");
      setFeedbackMsg({
        kind: "ok",
        text: "Kata sandi berhasil diubah dan sesi perangkat lain telah dicabut.",
      });
      void loadSessions();
    } catch {
      setFeedbackMsg({ kind: "err", text: "Gagal terhubung ke server." });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setBusy(true);
    setFeedbackMsg(null);
    try {
      const res = await apiFetch(`/api/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, {
        method: "POST",
      });
      if (res.ok) {
        setFeedbackMsg({ kind: "ok", text: "Sesi perangkat dicabut." });
        await loadSessions();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAllOther = async () => {
    setBusy(true);
    setFeedbackMsg(null);
    try {
      const res = await apiFetch("/api/auth/sessions/revoke-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ include_current: false }),
      });
      if (res.ok) {
        setFeedbackMsg({ kind: "ok", text: "Semua sesi perangkat lain telah dikeluarkan." });
        await loadSessions();
      }
    } finally {
      setBusy(false);
    }
  };

  const modalNode = (
    <div
      className="jst-float-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="jst-account-dialog-title"
        className={`jst-float-modal ${mode === "profile" ? "is-profile" : "is-settings"}`}
      >
        <header className="jst-float-header">
          <h2 id="jst-account-dialog-title">
            {mode === "profile" ? "Profil Akun" : "Pengaturan"}
          </h2>
          <button
            type="button"
            className="jst-float-close"
            onClick={requestClose}
            aria-label="Tutup dialog"
          >
            <XIcon size={18} />
          </button>
        </header>

        {confirmDiscardOpen && (
          <div className="jst-float-discard" role="alert">
            <span>Perubahan belum disimpan. Tutup dialog dan buang perubahan?</span>
            <div className="jst-float-discard-actions">
              <button type="button" className="jst-float-btn danger" onClick={finishClose}>
                Buang Perubahan
              </button>
              <button
                type="button"
                className="jst-float-btn"
                onClick={() => setConfirmDiscardOpen(false)}
              >
                Lanjutkan Mengedit
              </button>
            </div>
          </div>
        )}

        {mode === "profile" ? (
          <div className="jst-float-body">
            <form className="jst-float-form" onSubmit={handleSaveProfile}>
              <div className="jst-float-field">
                <label htmlFor="prof-name">Nama Lengkap</label>
                <input
                  id="prof-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={busy || Boolean(user.local)}
                  required
                />
              </div>

              <div className="jst-float-field">
                <label htmlFor="prof-username">Username</label>
                <input
                  id="prof-username"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  disabled={busy || Boolean(user.local)}
                  required
                />
              </div>

              <div className="jst-float-field">
                <label htmlFor="prof-unit">Unit Kerja (Opsional)</label>
                <input
                  id="prof-unit"
                  type="text"
                  value={unitKerja}
                  onChange={(e) => setUnitKerja(e.target.value)}
                  placeholder="Contoh: UPPPD / Bidang"
                  disabled={busy || Boolean(user.local)}
                />
              </div>

              <div className="jst-float-field">
                <label htmlFor="prof-email">Email (Hanya-Baca)</label>
                <input id="prof-email" type="email" value={user.email} readOnly disabled />
                <small className="jst-float-hint">
                  Perubahan email memerlukan autentikasi ulang dan verifikasi kepemilikan.
                </small>
              </div>

              {feedbackMsg && (
                <p
                  className={`jst-float-msg ${feedbackMsg.kind === "err" ? "is-error" : "is-ok"}`}
                  role="status"
                >
                  {feedbackMsg.text}
                </p>
              )}

              <div className="jst-float-actions">
                <button type="button" className="jst-float-btn" onClick={requestClose}>
                  Tutup
                </button>
                {!user.local && (
                  <button type="submit" className="jst-float-btn primary" disabled={busy || !profileDirty}>
                    {busy ? "Menyimpan…" : "Simpan Profil"}
                  </button>
                )}
              </div>
            </form>
          </div>
        ) : (
          <div className="jst-settings-shell">
            <nav className="jst-settings-nav" aria-label="Kategori pengaturan">
              <button
                type="button"
                className={settingsTab === "general" ? "is-active" : ""}
                aria-current={settingsTab === "general" ? "page" : undefined}
                onClick={() => {
                  setSettingsTab("general");
                  setFeedbackMsg(null);
                }}
              >
                <SlidersHorizontalIcon size={16} />
                <span>Umum</span>
              </button>
              <button
                type="button"
                className={settingsTab === "privacy" ? "is-active" : ""}
                aria-current={settingsTab === "privacy" ? "page" : undefined}
                onClick={() => {
                  setSettingsTab("privacy");
                  setFeedbackMsg(null);
                }}
              >
                <ShieldCheckIcon size={16} />
                <span>Privasi &amp; Data</span>
              </button>
              <button
                type="button"
                className={settingsTab === "security" ? "is-active" : ""}
                aria-current={settingsTab === "security" ? "page" : undefined}
                onClick={() => {
                  setSettingsTab("security");
                  setFeedbackMsg(null);
                }}
              >
                <LockKeyIcon size={16} />
                <span>Keamanan</span>
              </button>
            </nav>

            <div className="jst-settings-content">
              {feedbackMsg && (
                <p
                  className={`jst-float-msg ${feedbackMsg.kind === "err" ? "is-error" : "is-ok"}`}
                  role="status"
                >
                  {feedbackMsg.text}
                </p>
              )}

              {settingsTab === "general" && (
                <div className="jst-settings-pane">
                  <div className="jst-float-field">
                    <label>Ukuran Teks</label>
                    <div className="jst-seg-row" role="radiogroup" aria-label="Ukuran teks">
                      {(
                        [
                          ["small", "Kecil"],
                          ["normal", "Normal"],
                          ["large", "Besar"],
                        ] as const
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          className={`jst-seg-btn ${preferences.font_size === val ? "is-active" : ""}`}
                          disabled={busy}
                          onClick={() => void handlePatchPreferences({ font_size: val })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="jst-version-row">
                    <UserIcon size={15} />
                    <span>Jakarta SmartTax AI v{appVersion} · Preferensi tersimpan per akun</span>
                  </div>
                </div>
              )}

              {settingsTab === "privacy" && (
                <div className="jst-settings-pane">
                  <PrivacyChoices
                    preferences={preferences}
                    isLocalDev={Boolean(user.local)}
                    disabled={busy}
                    onWithdrawLegacyContribution={() =>
                      handlePatchPreferences({ privacy_contribution: "none" })
                    }
                  />
                </div>
              )}

              {settingsTab === "security" && (
                <div className="jst-settings-pane">
                  <form className="jst-password-form" onSubmit={handleChangePassword}>
                    <h3>Ubah Kata Sandi</h3>
                    <div className="jst-float-field">
                      <label htmlFor="sec-cur-pw">Kata Sandi Saat Ini</label>
                      <input
                        id="sec-cur-pw"
                        type="password"
                        autoComplete="current-password"
                        value={currentPassword}
                        onChange={(e) => setCurrentPassword(e.target.value)}
                        disabled={busy || Boolean(user.local)}
                        required
                      />
                    </div>
                    <div className="jst-float-field">
                      <label htmlFor="sec-new-pw">Kata Sandi Baru (8–128 karakter)</label>
                      <input
                        id="sec-new-pw"
                        type="password"
                        autoComplete="new-password"
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        disabled={busy || Boolean(user.local)}
                        required
                      />
                    </div>
                    <div className="jst-float-field">
                      <label htmlFor="sec-new-pw2">Konfirmasi Kata Sandi Baru</label>
                      <input
                        id="sec-new-pw2"
                        type="password"
                        autoComplete="new-password"
                        value={newPasswordConfirm}
                        onChange={(e) => setNewPasswordConfirm(e.target.value)}
                        disabled={busy || Boolean(user.local)}
                        required
                      />
                    </div>
                    <button
                      type="submit"
                      className="jst-float-btn primary"
                      disabled={busy || Boolean(user.local) || !passwordDirty}
                    >
                      {busy ? "Menyimpan…" : "Simpan Kata Sandi Baru"}
                    </button>
                  </form>

                  <div className="jst-sessions-block">
                    <div className="jst-sessions-head">
                      <h3>Sesi Aktif</h3>
                      {!user.local && sessions.length > 1 && (
                        <button
                          type="button"
                          className="jst-float-btn danger"
                          disabled={busy}
                          onClick={() => void handleRevokeAllOther()}
                        >
                          Keluar Semua Perangkat Lain
                        </button>
                      )}
                    </div>
                    {user.local ? (
                      <p className="jst-float-hint">Mode pengembangan lokal menggunakan satu sesi privat.</p>
                    ) : sessionsLoading ? (
                      <p className="jst-float-hint">Memuat daftar sesi…</p>
                    ) : sessions.length === 0 ? (
                      <p className="jst-float-hint">Tidak ada sesi aktif lainnya.</p>
                    ) : (
                      <ul className="jst-sessions-list">
                        {sessions.map((s) => (
                          <li key={s.id}>
                            <div>
                              <strong>{s.current ? "Perangkat ini (aktif)" : s.user_agent?.slice(0, 48) || "Perangkat lain"}</strong>
                              <small>
                                Terakhir aktif: {new Date(s.last_seen_at).toLocaleString("id-ID")}
                              </small>
                            </div>
                            {!s.current && (
                              <button
                                type="button"
                                className="jst-float-btn"
                                disabled={busy}
                                onClick={() => void handleRevokeSession(s.id)}
                              >
                                Keluar
                              </button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(modalNode, document.body);
}
