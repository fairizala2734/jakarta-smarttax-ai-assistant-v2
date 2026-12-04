"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { apiFetch } from "@/lib/api";

type EmbedProgress = {
  active_documents: number;
  active_chunks: number;
  embedded_chunks: number;
};

export default function KmUploadPanel({ onIndexed }: { onIndexed: () => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [embed, setEmbed] = useState<EmbedProgress | null>(null);
  const wasPendingRef = useRef(false);

  const pollReady = useCallback(async () => {
    try {
      const response = await apiFetch("/api/ready");
      if (!response.ok) return;
      const data = await response.json().catch(() => null);
      const corpus = data?.corpus;
      if (
        corpus &&
        typeof corpus.active_chunks === "number" &&
        typeof corpus.embedded_chunks === "number"
      ) {
        setEmbed({
          active_documents: Number(corpus.active_documents || 0),
          active_chunks: corpus.active_chunks,
          embedded_chunks: corpus.embedded_chunks,
        });
        const isPending = corpus.active_chunks > 0 && corpus.embedded_chunks < corpus.active_chunks;
        if (wasPendingRef.current && !isPending) {
          wasPendingRef.current = false;
          window.dispatchEvent(new Event("jst-source-uploaded"));
          onIndexed();
        } else if (isPending) {
          wasPendingRef.current = true;
        }
      }
    } catch {
      // Ignore transient network errors during background polling
    }
  }, [onIndexed]);

  useEffect(() => {
    void pollReady();
  }, [pollReady]);

  const isEmbedding =
    embed !== null && embed.active_chunks > 0 && embed.embedded_chunks < embed.active_chunks;
  const embedPct =
    embed && embed.active_chunks > 0
      ? Math.min(100, Math.round((embed.embedded_chunks / embed.active_chunks) * 100))
      : 0;

  useEffect(() => {
    if (!isEmbedding) return;
    const timer = window.setInterval(() => {
      void pollReady();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [isEmbedding, pollReady]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = new FormData(form);
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const response = await apiFetch("/api/rag/km-drafts", { method: "POST", body });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) {
        throw new Error(typeof result?.detail === "string" ? result.detail : "Upload ZIP gagal.");
      }
      setNotice(`ZIP tersimpan. ${result.indexed_records} record diindeks, ${result.existing_records} sudah aktif, dan ${result.held_records} ditahan.`);
      if (result.held?.length) setNotice(current => current + " " + result.held[0].reason);
      if (result.indexed_records) {
        wasPendingRef.current = true;
        window.dispatchEvent(new Event("jst-source-uploaded"));
        onIndexed();
      }
      void pollReady();
      form.reset();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Upload ZIP gagal.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="km-upload-title">
      <h3 id="km-upload-title">Upload paket Knowledge Management</h3>
      <p className="jst-note">Pilih ZIP KM hingga 32 MiB. Record terpilih yang lolos validasi otomatis masuk RAG dan langsung di-embed di background.</p>
      <form className="jst-document-search" onSubmit={upload}>
        <select name="domain" aria-label="Kategori pajak paket KM" disabled={busy}>
          {["PBB-P2", "PBJT", "BPHTB", "REKLAME", "PAT"].map(domain => <option key={domain}>{domain}</option>)}
        </select>
        <input type="file" name="file" aria-label="ZIP draf Knowledge Management" accept=".zip,application/zip" required disabled={busy} />
        <button className="jst-button" type="submit" disabled={busy}>{busy ? "Memproses ZIP…" : "Upload dan indeks"}</button>
      </form>
      {embed && embed.active_chunks > 0 && (
        <div
          role="status"
          aria-live="polite"
          style={{
            marginTop: "0.75rem",
            padding: "0.65rem 0.85rem",
            borderRadius: "8px",
            border: "1px solid var(--border-subtle, #cbd5e1)",
            background: "var(--surface-muted, rgba(148, 163, 184, 0.08))",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.875rem", marginBottom: "0.35rem" }}>
            <span>
              {isEmbedding
                ? "Mengindeks vektor ONNX di background…"
                : "Indeks vektor siap dicari"}
            </span>
            <strong>
              {embed.embedded_chunks.toLocaleString("id-ID")} / {embed.active_chunks.toLocaleString("id-ID")} chunk ({embedPct}%)
            </strong>
          </div>
          <div
            style={{
              height: "8px",
              width: "100%",
              borderRadius: "999px",
              background: "rgba(148, 163, 184, 0.25)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                height: "100%",
                width: `${embedPct}%`,
                borderRadius: "999px",
                background: isEmbedding ? "#2563eb" : "#16a34a",
                transition: "width 300ms ease",
              }}
            />
          </div>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
