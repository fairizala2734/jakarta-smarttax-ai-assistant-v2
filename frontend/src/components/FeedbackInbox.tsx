"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ThumbsUpIcon } from "@phosphor-icons/react/dist/csr/ThumbsUp";
import { ThumbsDownIcon } from "@phosphor-icons/react/dist/csr/ThumbsDown";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import {
  type AdminFeedbackDetail,
  type AdminFeedbackListResponse,
  type FeedbackOrigin,
  type FeedbackVote,
  getAdminFeedbackDetail,
  listAdminFeedback,
} from "@/lib/chatFeedback";

export interface FeedbackInboxProps {
  userKey: string;
}

function formatWibDate(iso?: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function formatOriginLabel(origin: FeedbackOrigin): string {
  return origin === "internal_admin" ? "Internal Admin" : "Pengguna";
}

function formatExclusionReason(reason?: string | null): string {
  if (reason === "too_long") return "Teks pasangan dikecualikan (melebihi batas panjang)";
  return "Teks pasangan dikecualikan (terdeteksi informasi sensitif)";
}

/**
 * Read-only Evaluasi AI monitoring inbox (Tahap 2).
 * Displays 3 simple reaction stat cards, negative category summary, filters,
 * paginated feedback list, and plain-text detail panel without admin mutation controls.
 */
export default function FeedbackInbox({ userKey }: FeedbackInboxProps) {
  const [data, setData] = useState<AdminFeedbackListResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [page, setPage] = useState<number>(1);
  const [answerVersion, setAnswerVersion] = useState<string>("");
  const [theme, setTheme] = useState<string>("");
  const [vote, setVote] = useState<"" | FeedbackVote>("");
  const [origin, setOrigin] = useState<"" | FeedbackOrigin>("");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminFeedbackDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  // Reset all state on account switch or logout so no prior account data remains
  useEffect(() => {
    listSeqRef.current += 1;
    detailSeqRef.current += 1;
    setData(null);
    setError(null);
    setPage(1);
    setAnswerVersion("");
    setTheme("");
    setVote("");
    setOrigin("");
    setSelectedId(null);
    setDetail(null);
    setDetailError(null);
  }, [userKey]);

  const loadList = useCallback(async () => {
    if (!userKey) {
      setData(null);
      setLoading(false);
      return;
    }
    const seq = ++listSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listAdminFeedback({
        page,
        pageSize: 20,
        answerVersion: answerVersion || undefined,
        theme: theme || undefined,
        vote: vote || undefined,
        origin: origin || undefined,
      });
      if (seq !== listSeqRef.current) return;
      setData(res);
    } catch (err) {
      if (seq !== listSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Gagal memuat data masukan.");
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [userKey, page, answerVersion, theme, vote, origin]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const openDetail = useCallback(async (feedbackId: string) => {
    const seq = ++detailSeqRef.current;
    setSelectedId(feedbackId);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await getAdminFeedbackDetail(feedbackId);
      if (seq !== detailSeqRef.current) return;
      setDetail(res);
    } catch (err) {
      if (seq !== detailSeqRef.current) return;
      setDetailError(err instanceof Error ? err.message : "Gagal memuat detail masukan.");
    } finally {
      if (seq === detailSeqRef.current) setDetailLoading(false);
    }
  }, []);

  const closeDetail = useCallback(() => {
    detailSeqRef.current += 1;
    setSelectedId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDetail();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectedId, closeDetail]);

  const summary = data?.summary;
  const versionOptions = Array.from(
    new Set(["unknown", ...(data?.available_versions || [])]),
  );
  const themeOptions = Array.from(
    new Set(["PBB-P2", "BPHTB", "PBJT", "PAT", "REKLAME", ...(data?.available_themes || [])]),
  );

  if (selectedId) {
    return (
      <section className="jst-section jst-fbinbox-detail" aria-label="Detail masukan pengguna">
        <div className="jst-fbinbox-detail-bar">
          <button type="button" className="jst-button" onClick={closeDetail}>
            <ArrowLeftIcon size={15} aria-hidden="true" />
            <span>Kembali ke daftar masukan</span>
          </button>
          <span className="jst-note">Tampilan baca-saja</span>
        </div>

        {detailLoading && <p className="jst-note">Memuat detail masukan…</p>}
        {detailError && (
          <div className="q-status-err" role="alert">
            {detailError}{" "}
            <button type="button" className="jst-button" onClick={() => void openDetail(selectedId)}>
              Coba lagi
            </button>
          </div>
        )}

        {detail && !detailLoading && (
          <div className="jst-fbinbox-detail-body">
            <div className="jst-fbinbox-meta-row">
              <span className={`jst-fbinbox-badge is-vote-${detail.vote}`}>
                {detail.vote === "up" ? "👍 Membantu" : "👎 Perlu diperbaiki"}
              </span>
              <span className={`jst-fbinbox-badge is-origin-${detail.origin}`}>
                {formatOriginLabel(detail.origin)}
              </span>
              <span className="jst-fbinbox-badge">{detail.theme}</span>
              <span className="jst-fbinbox-badge">Versi jawaban: {detail.answer_version}</span>
              <span className="jst-note">{formatWibDate(detail.clicked_at)} WIB</span>
            </div>

            <div className="jst-fbinbox-card">
              <h3>Keterangan Masukan</h3>
              {detail.category || detail.comment ? (
                <>
                  {detail.category && (
                    <p className="jst-fbinbox-kv">
                      <strong>Kategori:</strong> {detail.category}
                    </p>
                  )}
                  {detail.comment && (
                    <div className="jst-fbinbox-text-block">
                      <strong>Komentar:</strong>
                      <pre className="jst-fbinbox-plain">{detail.comment}</pre>
                    </div>
                  )}
                </>
              ) : (
                <p className="jst-note">Tanpa keterangan</p>
              )}
            </div>

            <div className="jst-fbinbox-card">
              <h3>Pasangan Pertanyaan &amp; Jawaban</h3>
              {detail.text_excluded ? (
                <p className="jst-fbinbox-excluded" role="note">
                  {formatExclusionReason(detail.text_exclusion_reason)}. Reaksi tetap dicatat pada
                  statistik.
                </p>
              ) : (
                <>
                  <div className="jst-fbinbox-text-block">
                    <strong>Pertanyaan</strong>
                    <pre className="jst-fbinbox-plain">{detail.question_text || "—"}</pre>
                  </div>
                  <div className="jst-fbinbox-text-block">
                    <strong>Jawaban AI</strong>
                    <pre className="jst-fbinbox-plain">{detail.answer_text || "—"}</pre>
                  </div>
                </>
              )}
            </div>

            <p className="jst-note">
              Reaksi mencerminkan pengalaman pengguna dan bukan bukti otomatis ketepatan hukum atau
              kelayakan pelatihan. Sumber versi jawaban: {detail.answer_version_source}.
            </p>
          </div>
        )}
      </section>
    );
  }

  return (
    <div className="jst-fbinbox">
      <div className="jst-fbinbox-notice" role="note">
        <strong>Pemantauan Masukan (Baca-Saja):</strong> Reaksi 👍/👎 langsung masuk ke ringkasan
        ini untuk memantau pengalaman pengguna dan tim internal (retensi {data?.retention_days ?? 90}{" "}
        hari). Reaksi tidak membuktikan ketepatan hukum secara otomatis.
      </div>

      {/* 3 Simple Stat Cards */}
      <div className="jst-fbinbox-stats" aria-label="Ringkasan statistik masukan">
        <div className="jst-fbinbox-stat-card">
          <span className="jst-fbinbox-stat-label">Total Reaksi</span>
          <strong className="jst-fbinbox-stat-value">{summary?.total_count ?? 0}</strong>
          <span className="jst-fbinbox-stat-sub">
            Pengguna: {summary?.origin_counts.user ?? 0} · Internal Admin:{" "}
            {summary?.origin_counts.internal_admin ?? 0}
          </span>
        </div>

        <div className="jst-fbinbox-stat-card is-positive">
          <span className="jst-fbinbox-stat-label">
            <ThumbsUpIcon size={15} aria-hidden="true" /> Membantu (👍)
          </span>
          <strong className="jst-fbinbox-stat-value">
            {summary?.up_count ?? 0}{" "}
            <span className="jst-fbinbox-stat-pct">({summary?.up_percent ?? 0}%)</span>
          </strong>
        </div>

        <div className="jst-fbinbox-stat-card is-negative">
          <span className="jst-fbinbox-stat-label">
            <ThumbsDownIcon size={15} aria-hidden="true" /> Perlu Diperbaiki (👎)
          </span>
          <strong className="jst-fbinbox-stat-value">
            {summary?.down_count ?? 0}{" "}
            <span className="jst-fbinbox-stat-pct">({summary?.down_percent ?? 0}%)</span>
          </strong>
        </div>
      </div>

      {/* Negative Categories Summary */}
      <section className="jst-section jst-fbinbox-neg-section" aria-label="Ringkasan kategori negatif">
        <div className="jst-section-heading">
          <div>
            <span className="jst-eyebrow">RINGKASAN KATEGORI 👎</span>
            <h2>Sebaran alasan reaksi negatif</h2>
          </div>
          <span className="jst-count">
            Tanpa kategori: {summary?.uncategorized_negative_count ?? 0}
          </span>
        </div>
        <div className="jst-fbinbox-cat-grid">
          {(summary?.negative_categories || []).map((item) => (
            <div key={item.category} className="jst-fbinbox-cat-chip">
              <span>{item.category}</span>
              <strong>{item.count}</strong>
            </div>
          ))}
          <div className="jst-fbinbox-cat-chip is-uncat">
            <span>Tanpa kategori</span>
            <strong>{summary?.uncategorized_negative_count ?? 0}</strong>
          </div>
        </div>
      </section>

      {/* Filters */}
      <section className="jst-section" aria-label="Filter dan daftar masukan">
        <div className="jst-fbinbox-filters">
          <label>
            <span>Versi jawaban</span>
            <select
              aria-label="Filter versi jawaban"
              value={answerVersion}
              onChange={(e) => {
                setAnswerVersion(e.target.value);
                setPage(1);
              }}
            >
              <option value="">Semua versi</option>
              {versionOptions.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>Tema</span>
            <select
              aria-label="Filter tema"
              value={theme}
              onChange={(e) => {
                setTheme(e.target.value);
                setPage(1);
              }}
            >
              <option value="">Semua tema</option>
              {themeOptions.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>Reaksi</span>
            <select
              aria-label="Filter reaksi"
              value={vote}
              onChange={(e) => {
                setVote(e.target.value as "" | FeedbackVote);
                setPage(1);
              }}
            >
              <option value="">Semua reaksi</option>
              <option value="up">👍 Membantu</option>
              <option value="down">👎 Perlu diperbaiki</option>
            </select>
          </label>

          <label>
            <span>Asal</span>
            <select
              aria-label="Filter asal masukan"
              value={origin}
              onChange={(e) => {
                setOrigin(e.target.value as "" | FeedbackOrigin);
                setPage(1);
              }}
            >
              <option value="">Semua asal</option>
              <option value="user">Pengguna</option>
              <option value="internal_admin">Internal Admin</option>
            </select>
          </label>

          <button
            type="button"
            className="jst-button"
            onClick={() => void loadList()}
            disabled={loading}
          >
            <ArrowsClockwiseIcon size={15} aria-hidden="true" />
            <span>Muat ulang</span>
          </button>
        </div>

        {error && (
          <div className="q-status-err" role="alert">
            {error}{" "}
            <button type="button" className="jst-button" onClick={() => void loadList()}>
              Coba lagi
            </button>
          </div>
        )}

        {loading && !data && <p className="jst-note">Memuat daftar masukan…</p>}

        {!loading && !error && data && data.items.length === 0 && (
          <p className="jst-note">Belum ada masukan yang sesuai dengan filter saat ini.</p>
        )}

        {data && data.items.length > 0 && (
          <>
            <div className="jst-table-scroll">
              <table className="jst-table jst-fbinbox-table">
                <caption className="jst-sr-only">Daftar masukan roomchat</caption>
                <thead>
                  <tr>
                    <th>Waktu (WIB)</th>
                    <th>Tema</th>
                    <th>Versi</th>
                    <th>Asal</th>
                    <th>Reaksi</th>
                    <th>Kategori / Keterangan</th>
                    <th>Cuplikan Pertanyaan</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id}>
                      <td>{formatWibDate(item.clicked_at)}</td>
                      <td>{item.theme}</td>
                      <td>{item.answer_version}</td>
                      <td>
                        <span className={`jst-fbinbox-badge is-origin-${item.origin}`}>
                          {formatOriginLabel(item.origin)}
                        </span>
                      </td>
                      <td>
                        <span className={`jst-fbinbox-badge is-vote-${item.vote}`}>
                          {item.vote === "up" ? "👍" : "👎"}
                        </span>
                      </td>
                      <td>
                        {item.category
                          ? item.category
                          : item.has_comment
                            ? "Ada komentar"
                            : "Tanpa keterangan"}
                      </td>
                      <td className="jst-fbinbox-snippet">
                        {item.text_excluded
                          ? "Teks dikecualikan"
                          : item.question_snippet || "—"}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="jst-button"
                          onClick={() => void openDetail(item.id)}
                        >
                          Lihat
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {data.total_pages > 1 && (
              <div className="jst-fbinbox-pagination">
                <button
                  type="button"
                  className="jst-button"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Sebelumnya
                </button>
                <span className="jst-note">
                  Halaman {data.page} dari {data.total_pages} ({data.total_count} masukan)
                </span>
                <button
                  type="button"
                  className="jst-button"
                  disabled={page >= data.total_pages || loading}
                  onClick={() => setPage((p) => Math.min(data.total_pages, p + 1))}
                >
                  Berikutnya
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
