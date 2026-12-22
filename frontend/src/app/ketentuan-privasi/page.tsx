"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { CURRENT_POLICY_VERSION } from "@/lib/account";
import { useAuthShell } from "@/components/AuthProvider";
import TermsPrivacy from "@/components/TermsPrivacy";

export default function TermsPrivacyPage() {
  const router = useRouter();
  const {
    user,
    effectiveTheme,
    toggleTheme,
    registrationDraft,
    clearRegistrationDraft,
    setAuthNotice,
  } = useAuthShell();

  const sending = React.useRef(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const isAcceptanceMode = Boolean(!user && registrationDraft);

  const handleConfirmAccept = async () => {
    if (!registrationDraft || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    setErrorMessage("");
    try {
      const isActivate = registrationDraft.flow === "activate";
      const endpoint = isActivate ? "/api/auth/activate" : "/api/auth/register";
      const body = isActivate
        ? {
            token: registrationDraft.actionToken,
            password: registrationDraft.password,
            password_confirm: registrationDraft.passwordConfirm,
            terms_accepted: true,
            policy_version: CURRENT_POLICY_VERSION,
          }
        : {
            name: registrationDraft.name,
            username: registrationDraft.username,
            email: registrationDraft.email,
            unit_kerja: registrationDraft.unitKerja || null,
            password: registrationDraft.password,
            password_confirm: registrationDraft.passwordConfirm,
            terms_accepted: true,
            policy_version: CURRENT_POLICY_VERSION,
            invite_token: registrationDraft.inviteToken || undefined,
          };

      const res = await apiFetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrorMessage(
          data?.message ||
            "Pendaftaran tidak dapat diproses. Klik Kembali untuk memeriksa data Anda.",
        );
        return;
      }

      clearRegistrationDraft();
      setAuthNotice(
        data?.message ||
          (isActivate
            ? "Akun berhasil diaktifkan. Silakan masuk."
            : "Pendaftaran diterima. Akun Anda menunggu persetujuan Admin sebelum dapat masuk."),
      );
      router.push("/login");
    } catch {
      setErrorMessage("Belum dapat terhubung ke server. Coba lagi sebentar.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <TermsPrivacy
      mode={isAcceptanceMode ? "acceptance" : "readonly"}
      actionLabel={
        registrationDraft?.flow === "activate"
          ? "Setuju dan aktifkan akun"
          : "Setuju dan buat akun"
      }
      busy={busy}
      errorMessage={errorMessage}
      backHref={user ? "/" : "/login"}
      onBack={
        isAcceptanceMode
          ? () => router.push(registrationDraft?.flow === "activate" ? "/login" : "/register")
          : undefined
      }
      onConfirmAccept={isAcceptanceMode ? handleConfirmAccept : undefined}
      effectiveTheme={effectiveTheme}
      onToggleTheme={() => void toggleTheme()}
    />
  );
}
