"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CURRENT_POLICY_VERSION, type UserPreferences } from "@/lib/account";
import {
  type ChatFeedbackRecord,
  listMyFeedback,
  withdrawChatFeedback,
} from "@/lib/chatFeedback";

export interface PrivacyChoicesProps {
  preferences: UserPreferences;
  isLocalDev?: boolean;
  disabled?: boolean;
  onWithdrawLegacyContribution?: () => Promise<void> | void;
  initialMyFeedback?: ChatFeedbackRecord[];
}

/**
 * Settings -> Privasi & Data panel (v1.2):
 * - Displays accurate program status, recorded policy version (never overwriting historical v1.0/v1.1),
 *   feedback notice (90-day retention & withdrawal right), and opens /ketentuan-privasi in a new tab.
 * - Preserves withdrawal path ONLY for legacy v1.0 accounts that opted into full/selective.
 * - Lists user's own submitted feedback (including after room deletion) with a "Tarik masukan" action.
 */
export default function PrivacyChoices({
  preferences,
  isLocalDev = false,
  disabled = false,
  onWithdrawLegacyContribution,
  initialMyFeedback,
}: PrivacyChoicesProps) {
  const [myFeedback, setMyFeedback] = useState<ChatFeedbackRecord[]>(initialMyFeedback ?? []);
  const [fbLoading, setFbLoading] = useState<boolean>(false);
  const [fbError, setFbError] = useState<string | null>(null);
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);

  const hasLegacyOptIn =
    !isLocalDev &&
    (preferences.privacy_contribution === "full" || preferences.privacy_contribution === "selective");

  const acceptedDateLabel = preferences.terms_accepted_at
    ? new Date(preferences.terms_accepted_at).toLocaleString("id-ID", {
        day: "2-digit",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : null;

  const policyVersionLabel = isLocalDev
    ? `Mode lokal (v${CURRENT_POLICY_VERSION})`
    : !preferences.terms_accepted_at ||
        !preferences.privacy_version ||
        preferences.privacy_version === "unaccepted"
      ? "Belum tercatat"
      : `v${preferences.privacy_version}`;

  const loadMine = useCallback(async () => {
    if (isLocalDev || initialMyFeedback !== undefined) return;
    setFbLoading(true);
    setFbError(null);
    try {
      const res = await listMyFeedback();
      setMyFeedback(res.items || []);
    } catch (err) {
      setFbError(err instanceof Error ? err.message : "Gagal memuat daftar masukan.");
    } finally {
      setFbLoading(false);
    }
  }, [isLocalDev, initialMyFeedback]);

  useEffect(() => {
    void loadMine();
  }, [loadMine]);

  const handleWithdrawItem = async (feedbackId: string) => {
    if (disabled || withdrawingId) return;
    setWithdrawingId(feedbackId);
    setFbError(null);
    try {
      await withdrawChatFeedback(feedbackId);
      setMyFeedback((prev) => prev.filter((item) => item.id !== feedbackId));
    } catch (err) {
      setFbError(err instanceof Error ? err.message : "Gagal menarik masukan.");
    } finally {
      setWithdrawingId(null);
    }
  };

  return (
    <div className="jst-privacy-panel">
      <div className="jst-privacy-status-box">
        <strong>Pemantauan Masukan Chat (Kebijakan v{CURRENT_POLICY_VERSION})</strong>
        {isLocalDev ? (
          <p>
            Mode pengembangan lokal aktif. Tidak ada pencatatan persetujuan akun atau pengumpulan
            percakapan terpusat.
          </p>
        ) : (
          <p>
            Saat Anda mengklik 👍 atau 👎 pada jawaban chat, penilaian beserta pasangan
            pertanyaan–jawaban yang telah disamarkan/disaring privasinya dikirim ke tim admin untuk
            pemantauan mutu (retensi maksimal 90 hari). Anda dapat menarik masukan kapan saja
            melalui Cancel pada pop-up atau tombol Tarik masukan di bawah ini tanpa memengaruhi
            akses chat. Reaksi lokal lama tidak diunggah otomatis.
          </p>
        )}
      </div>

      <dl className="jst-privacy-meta">
        <div>
          <dt>Versi Ketentuan Tercatat</dt>
          <dd>{policyVersionLabel}</dd>
        </div>
        <div>
          <dt>Waktu Persetujuan</dt>
          <dd>{acceptedDateLabel || (isLocalDev ? "Tidak berlaku pada mode lokal" : "Belum tercatat")}</dd>
        </div>
      </dl>

      {hasLegacyOptIn && (
        <div className="jst-privacy-legacy-box">
          <p>
            Akun ini masih menyimpan preferensi kontribusi versi lama (
            <strong>{preferences.privacy_contribution}</strong>). Anda dapat menarik preferensi
            tersebut kapan saja tanpa memengaruhi akses chat.
          </p>
          {onWithdrawLegacyContribution && (
            <button
              type="button"
              className="jst-float-btn"
              disabled={disabled}
              onClick={() => void onWithdrawLegacyContribution()}
            >
              Tarik Persetujuan Lama
            </button>
          )}
        </div>
      )}

      {!isLocalDev && (
        <div className="jst-privacy-feedback-box">
          <strong>Masukan Anda ({myFeedback.length})</strong>
          {fbLoading && <p className="jst-note">Memuat masukan Anda…</p>}
          {fbError && (
            <p className="jst-note" role="alert">
              {fbError}
            </p>
          )}
          {!fbLoading && myFeedback.length === 0 && !fbError && (
            <p className="jst-note">Belum ada masukan aktif yang tersimpan di server.</p>
          )}
          {myFeedback.length > 0 && (
            <ul className="jst-privacy-feedback-list">
              {myFeedback.map((item) => (
                <li key={item.id} className="jst-privacy-feedback-item">
                  <span>
                    {item.vote === "up" ? "👍" : "👎"} · {item.theme}
                    {item.category ? ` · ${item.category}` : ""}
                  </span>
                  <button
                    type="button"
                    className="jst-float-btn"
                    disabled={disabled || withdrawingId === item.id}
                    onClick={() => void handleWithdrawItem(item.id)}
                  >
                    {withdrawingId === item.id ? "Menarik…" : "Tarik masukan"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="jst-privacy-actions">
        <a
          href="/ketentuan-privasi"
          target="_blank"
          rel="noopener noreferrer"
          className="jst-float-btn"
        >
          <span>Baca Ketentuan &amp; Kebijakan Privasi</span>
          <ArrowSquareOutIcon size={15} aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}
