"use client";

import React, { useEffect, useRef, useState } from "react";

export const labels = {
  awaiting_activation: "Menunggu Aktivasi", awaiting_approval: "Menunggu Persetujuan",
  disabled: "Nonaktif", rejected: "Ditolak", active: "Aktif", ambiguous: "Perlu pemeriksaan",
};
export interface TrashRow {
  id: string;
  username: string;
  previous_account_state: keyof typeof labels;
  trashed_at: string;
  trash_purge_after: string;
  trash_cycle_id: string;
  remaining_ms: number;
  conversation_count: number;
}

const wib = (value: string) => new Date(value).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" }) + " WIB";

export default function AccountTrash({ items, busy, run, loadedAt }: {
  items: TrashRow[];
  busy: boolean;
  loadedAt: number;
  run: (path: string, body: Record<string, unknown>, success: string) => Promise<unknown>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, select] = useState<TrashRow | null>(null);
  const [username, setUsername] = useState("");
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  return <section className="q-section-card account-trash">
    <h3>Trash ({items.length})</h3>
    <p>Pemulihan tersedia selama 30 × 24 jam. Setelah itu akun akan dihapus otomatis.</p>
    {!items.length && <p>Trash kosong.</p>}
    {items.map(row => {
      const left = row.remaining_ms - Math.max(0, now - loadedAt);
      return <article key={row.trash_cycle_id}>
        <strong>@{row.username} · {labels[row.previous_account_state]}</strong>
        <p>Masuk {wib(row.trashed_at)} · Batas pemulihan {wib(row.trash_purge_after)}</p>
        <p>{left <= 0 ? "Waktu habis" : "Sisa " + Math.floor(left / 3600000) + " jam " + Math.floor(left / 60000 % 60) + " menit"} · {row.conversation_count} percakapan</p>
        <div className="q-toolbar-row">
          <button className="q-btn" disabled={busy || left <= 0} onClick={() => void run(
            "/api/admin/trash/" + row.id + "/restore", { cycle: row.trash_cycle_id },
            "Akun dipulihkan. Untuk akun yang menunggu aktivasi, terbitkan token baru.",
          )}>Pulihkan</button>
          <button className="q-btn danger" disabled={busy} onClick={() => { setUsername(""); select(row); }}>Hapus Permanen</button>
        </div>
      </article>;
    })}
    <dialog ref={dialog} aria-labelledby="purge-title" onClose={() => select(null)}>
      {target && <form onSubmit={event => {
        event.preventDefault();
        if (busy || !username || username !== target.username) return;
        dialog.current?.close();
        void run("/api/admin/trash/" + target.id + "/purge", {
          cycle: target.trash_cycle_id, count: target.conversation_count, username,
        }, "Akun dihapus permanen.");
      }}>
        <h3 id="purge-title">Hapus permanen @{target.username}?</h3>
        <p>Akun, {target.conversation_count} percakapan, memori dan preferensi akan dihapus. Tindakan ini tidak dapat dibatalkan.</p>
        <label>Ketik {target.username} untuk mengonfirmasi
          <input autoComplete="off" required value={username} onChange={e => setUsername(e.target.value)} />
        </label>
        <div className="q-toolbar-row">
          <button type="button" className="q-btn" onClick={() => dialog.current?.close()}>Batal</button>
          <button className="q-btn danger" disabled={busy || !username || username !== target.username}>Hapus Permanen</button>
        </div>
      </form>}
    </dialog>
  </section>;
}
