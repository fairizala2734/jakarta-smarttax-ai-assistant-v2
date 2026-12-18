"use client";

import AccountTrash, { labels, type TrashRow } from "./AccountTrash";
import React, { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { AppRole, LocalUser } from "@/lib/account";

interface InvitationRow {
  id: string;
  email: string;
  role: AppRole;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

/**
 * Admin Dashboard user management panel (13B-2):
 * - Approve / reject pending registrations
 * - Enable / disable accounts & switch role (Admin / User) with last-admin protection
 * - Issue one-time password reset token & revoke sessions
 * - Create recipient-bound single-use invitations
 * - Create accounts by Admin with one-time self-service activation token (Admin never sees password)
 */
export default function UserManagement() {
  const [users, setUsers] = useState<(LocalUser & { account_state: keyof typeof labels })[]>([]);
  const [trash, setTrash] = useState<TrashRow[] | null>(null);
  const [loadedAt, setLoadedAt] = useState(0);
  const [showTrash, switchTab] = useState(false);
  const submitting = React.useRef(false);
  const [invitations, setInvitations] = useState<InvitationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [issuedTokenBanner, setIssuedTokenBanner] = useState<{ label: string; token: string; expiresAt: string } | null>(null);

  // Invite form
  const [invEmail, setInvEmail] = useState("");
  const [invRole, setInvRole] = useState<AppRole>("user");

  // Create user form
  const [newName, setNewName] = useState("");
  const [newUsername, setNewUsername] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newUnit, setNewUnit] = useState("");
  const [newRole, setNewRole] = useState<AppRole>("user");

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, iRes, items] = await Promise.all([
        apiFetch("/api/admin/users"),
        apiFetch("/api/admin/invitations"),
        apiFetch("/api/admin/trash")
          .then(async res => res.ok ? (await res.json()).items : null)
          .catch(() => null),
      ]);
      setTrash(Array.isArray(items) ? items : null);
      setLoadedAt(Date.now());
      if (uRes.ok) {
        const uData = await uRes.json();
        setUsers(Array.isArray(uData.users) ? uData.users : []);
      }
      if (iRes.ok) {
        const iData = await iRes.json();
        setInvitations(Array.isArray(iData.invitations) ? iData.invitations : []);
      }
    } catch {
      setTrash(null);
      setStatusMsg({ kind: "err", text: "Gagal memuat daftar pengguna." });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const runAction = async (path: string, body?: Record<string, unknown>, successText?: string) => {
    if (submitting.current) return null;
    submitting.current = true;
    setBusy(true);
    setIssuedTokenBanner(null);
    setStatusMsg(null);
    try {
      const res = await apiFetch(path, {
        method: "POST",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ kind: "err", text: data?.message || "Aksi gagal dijalankan." });
        return null;
      }
      if (successText) setStatusMsg({ kind: "ok", text: successText });
      await loadData();
      return data;
    } catch {
      setStatusMsg({ kind: "err", text: "Gagal terhubung ke server." });
      return null;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invEmail.trim()) return;
    const data = await runAction(
      "/api/admin/invitations",
      { email: invEmail.trim(), role: invRole, expires_hours: 48 },
      "Kode undangan sekali pakai berhasil dibuat.",
    );
    if (data?.invite_token) {
      setIssuedTokenBanner({
        label: `Kode Undangan untuk ${data.email} (${data.role})`,
        token: data.invite_token,
        expiresAt: data.expires_at,
      });
      setInvEmail("");
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newUsername.trim() || !newEmail.trim()) return;
    const data = await runAction(
      "/api/admin/users",
      {
        name: newName.trim(),
        username: newUsername.trim(),
        email: newEmail.trim(),
        unit_kerja: newUnit.trim() || null,
        role: newRole,
      },
      "Akun dibuat. Berikan token aktivasi satu kali agar pengguna menetapkan kata sandinya sendiri.",
    );
    if (data?.activation_token) {
      setIssuedTokenBanner({
        label: `Token Aktivasi (Masuk → Aktivasi Akun, 24 jam) untuk @${data.user?.username}`,
        token: data.activation_token,
        expiresAt: data.expires_at,
      });
      setNewName("");
      setNewUsername("");
      setNewEmail("");
      setNewUnit("");
    }
  };

  const handleIssueReset = async (u: LocalUser) => {
    const data = await runAction(
      `/api/admin/users/${encodeURIComponent(u.id)}/reset-password-token`,
      undefined,
      `Token pemulihan singkat diterbitkan untuk @${u.username} dan semua sesi lama dicabut.`,
    );
    if (data?.reset_token) {
      setIssuedTokenBanner({
        label: `Token Pemulihan Kata Sandi (Masuk → Lupa Kata Sandi, 30 menit) untuk @${u.username}`,
        token: data.reset_token,
        expiresAt: data.expires_at,
      });
    }
  };

  return (
    <div className="q-lab-root">
      {statusMsg && (
        <div className={statusMsg.kind === "err" ? "q-status-err" : "q-status-ok"} role="status">
          {statusMsg.text}
        </div>
      )}

      {issuedTokenBanner && (
        <div className="q-notice-warn" role="status">
          <strong>{issuedTokenBanner.label}</strong>
          <div style={{ marginTop: 6, wordBreak: "break-all" }}>
            <code>{issuedTokenBanner.token}</code>
          </div>
          <small>
            Berlaku hingga {new Date(issuedTokenBanner.expiresAt).toLocaleString("id-ID")} ·
            Salin sekarang; token tidak ditampilkan ulang.
          </small>
          <button className="q-btn" onClick={() => setIssuedTokenBanner(null)}>Tutup</button>
        </div>
      )}

      <div className="q-toolbar-row" role="group" aria-label="Manajemen pengguna">
        <button className="q-btn" aria-pressed={!showTrash} onClick={() => switchTab(false)}>Pengguna</button>
        <button className="q-btn" aria-pressed={showTrash} onClick={() => switchTab(true)}>Trash ({trash?.length ?? "–"})</button>
      </div>
      {showTrash ? (trash ? <AccountTrash items={trash} loadedAt={loadedAt} busy={busy} run={runAction} />
        : <p role="status">{loading ? "Memuat…" : "Trash belum tersedia. Periksa migrasi 0014 dan koneksi."}</p>) : <>
      <section className="q-section-card">
        <h3>Daftar Pengguna ({users.length})</h3>
        {loading ? (
          <p className="q-muted">Memuat daftar pengguna…</p>
        ) : users.length === 0 ? (
          <p className="q-muted">Belum ada akun lokal terdaftar.</p>
        ) : (
          <div className="q-table-wrap">
            <table className="q-table">
              <thead>
                <tr>
                  <th>Pengguna</th>
                  <th>Email &amp; Unit</th>
                  <th>Peran</th>
                  <th>Status</th>
                  <th>Tindakan</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <strong>{u.name}</strong>
                      <div className="q-muted">@{u.username}</div>
                    </td>
                    <td>
                      {u.email}
                      {u.unit_kerja && <div className="q-muted">{u.unit_kerja}</div>}
                    </td>
                    <td>{u.role === "admin" ? "Admin" : "User"}</td>
                    <td>{labels[u.account_state] ?? labels.ambiguous}</td>
                    <td>
                      <div className="q-toolbar-row">
                        {u.account_state === "awaiting_activation" && (
                          <button className="q-btn" disabled={busy} onClick={async () => {
                            if (!window.confirm("Batalkan token lama dan terbitkan token aktivasi baru?")) return;
                            const data = await runAction(`/api/admin/users/${u.id}/activation-token`);
                            if (data?.activation_token) setIssuedTokenBanner({
                              label: `Token Aktivasi (Masuk → Aktivasi Akun, 24 jam) untuk @${u.username}`,
                              token: data.activation_token, expiresAt: data.expires_at,
                            });
                          }}>Terbitkan Ulang Token Aktivasi</button>
                        )}
                        {u.account_state === "awaiting_approval" && (
                          <>
                            <button
                              type="button"
                              className="q-btn primary"
                              disabled={busy}
                              onClick={() =>
                                void runAction(`/api/admin/users/${u.id}/approve`, undefined, "Akun disetujui.")
                              }
                            >
                              Setujui
                            </button>
                            <button
                              type="button"
                              className="q-btn danger"
                              disabled={busy}
                              onClick={() =>
                                window.confirm("Tolak pendaftaran ini?") && void runAction(`/api/admin/users/${u.id}/reject`, undefined, "Pendaftaran ditolak.")
                              }
                            >
                              Tolak
                            </button>
                          </>
                        )}
                        {u.account_state === "active" && (
                          <>
                            <button
                              type="button"
                              className="q-btn"
                              disabled={busy}
                              onClick={() =>
                                void runAction(
                                  `/api/admin/users/${u.id}/role`,
                                  { role: u.role === "admin" ? "user" : "admin" },
                                  "Peran diperbarui dan sesi dicabut.",
                                )
                              }
                            >
                              Ubah ke {u.role === "admin" ? "User" : "Admin"}
                            </button>
                            <button
                              type="button"
                              className="q-btn"
                              disabled={busy}
                              onClick={() => void handleIssueReset(u)}
                            >
                              Reset Password
                            </button>
                            <button
                              type="button"
                              className="q-btn"
                              disabled={busy}
                              onClick={() =>
                                void runAction(
                                  `/api/admin/users/${u.id}/revoke-sessions`,
                                  undefined,
                                  "Semua sesi pengguna dicabut.",
                                )
                              }
                            >
                              Cabut Sesi
                            </button>
                            <button
                              type="button"
                              className="q-btn danger"
                              disabled={busy}
                              onClick={() =>
                                window.confirm("Nonaktifkan akun dan cabut semua sesi?") && void runAction(`/api/admin/users/${u.id}/disable`, undefined, "Akun dinonaktifkan.")
                              }
                            >
                              Nonaktifkan
                            </button>
                          </>
                        )}
                        {u.account_state === "disabled" && (
                          <button
                            type="button"
                            className="q-btn primary"
                            disabled={busy}
                            onClick={() =>
                              void runAction(`/api/admin/users/${u.id}/enable`, undefined, "Akun diaktifkan kembali.")
                            }
                          >
                            Aktifkan Kembali
                          </button>
                        )}
                        {["awaiting_activation", "awaiting_approval", "disabled", "rejected"].includes(u.account_state) &&
                          <button className="q-btn danger" disabled={busy || !trash} onClick={() => {
                            if (window.confirm(`Pindahkan @${u.username} ke Trash? Sesi dan token dicabut. Akun dihapus permanen setelah 30 hari.`))
                              void runAction(`/api/admin/users/${u.id}/trash`, undefined, "Akun dipindahkan ke Trash.");
                          }}>Hapus</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="q-side-by-side">
        <section className="q-section-card">
          <h3>Buat Undangan Sekali Pakai</h3>
          <form className="jst-float-form" onSubmit={handleCreateInvite}>
            <input
              type="email"
              value={invEmail}
              onChange={(e) => setInvEmail(e.target.value)}
              placeholder="Email penerima undangan"
              required
            />
            <select value={invRole} onChange={(e) => setInvRole(e.target.value as AppRole)}>
              <option value="user">User</option>
              <option value="admin">Admin</option>
            </select>
            <button type="submit" className="q-btn primary" disabled={busy}>
              Terbitkan Kode Undangan
            </button>
          </form>
          {invitations.length > 0 && (
            <ul className="q-findings-list" style={{ marginTop: 10 }}>
              {invitations.slice(0, 6).map((inv) => (
                <li key={inv.id}>
                  {inv.email} ({inv.role}) — {inv.used_at ? "Terpakai" : "Aktif"}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="q-section-card">
          <h3>Buat Akun Oleh Admin</h3>
          <p className="q-muted">
            Admin tidak menetapkan kata sandi. Pengguna menerima token aktivasi satu kali untuk
            membuat kata sandinya sendiri.
          </p>
          <form className="jst-float-form" onSubmit={handleCreateUser}>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Nama lengkap"
              required
            />
            <input
              type="text"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="Username (tanpa @)"
              required
            />
            <input
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="Email"
              required
            />
            <input
              type="text"
              value={newUnit}
              onChange={(e) => setNewUnit(e.target.value)}
              placeholder="Unit kerja (opsional)"
            />
            <select value={newRole} onChange={(e) => setNewRole(e.target.value as AppRole)}>
              <option value="user">User</option>
              <option value="admin">Admin</option>
            </select>
            <button type="submit" className="q-btn primary" disabled={busy}>
              Buat Akun &amp; Token Aktivasi
            </button>
          </form>
        </section>
      </div>
    </>}
    </div>
  );
}
