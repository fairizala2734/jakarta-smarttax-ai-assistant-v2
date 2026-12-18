"use client";

import React from "react";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CURRENT_POLICY_VERSION, type UserPreferences } from "@/lib/account";

export interface PrivacyChoicesProps {
  preferences: UserPreferences;
  isLocalDev?: boolean;
  disabled?: boolean;
  onWithdrawLegacyContribution?: () => Promise<void> | void;
}

/**
 * Simplified Settings -> Privasi & Data panel (13C-7 & AC05):
 * - Displays accurate program status, policy version, acceptance date (if recorded),
 *   and opens /ketentuan-privasi in a separate tab (noopener, noreferrer) without losing drafts.
 * - Preserves withdrawal path ONLY for legacy v1.0 accounts that opted into full/selective.
 * - Never displays fake consent status for local-developer or legacy accounts.
 */
export default function PrivacyChoices({
  preferences,
  isLocalDev = false,
  disabled = false,
  onWithdrawLegacyContribution,
}: PrivacyChoicesProps) {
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

  return (
    <div className="jst-privacy-panel">
      <div className="jst-privacy-status-box">
        <strong>Status Program Pengembangan AI</strong>
        {isLocalDev ? (
          <p>
            Mode pengembangan lokal aktif. Tidak ada pencatatan persetujuan akun atau pengumpulan
            percakapan terpusat. Masukan sederhana tetap tersimpan di perangkat ini.
          </p>
        ) : (
          <p>
            Akun ini mengikuti program pengembangan Jakarta SmartTax AI. Pengumpulan evaluasi
            terpusat belum aktif. Masukan Anda masih tersimpan di perangkat ini.
          </p>
        )}
      </div>

      <dl className="jst-privacy-meta">
        <div>
          <dt>Versi Ketentuan</dt>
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
