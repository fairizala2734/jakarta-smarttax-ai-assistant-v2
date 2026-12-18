"use client";

import React, { useEffect, useRef, useState } from "react";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { SignOutIcon } from "@phosphor-icons/react/dist/csr/SignOut";
import { UserIcon } from "@phosphor-icons/react/dist/csr/User";
import { getUserInitials } from "@/lib/account";
import { useAuth } from "./AuthProvider";
import AccountDialog, { type AccountDialogMode } from "./AccountDialog";

/**
 * Sidebar bottom account widget (13D-3):
 * - Initials avatar, name, and @username trigger opening an upward popover with
 *   EXACTLY three actions: Profil, Pengaturan, Keluar.
 */
export default function AccountMenu() {
  const { user, logout } = useAuth();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<AccountDialogMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    const onOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPopoverOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onOutsideClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onOutsideClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  const openModal = (mode: AccountDialogMode) => {
    setPopoverOpen(false);
    setDialogMode(mode);
  };

  const handleLogout = async () => {
    setBusy(true);
    setError("");
    try {
      await logout();
    } catch {
      setError("Belum bisa keluar. Coba lagi.");
      setBusy(false);
    }
  };

  const displayName = user.local ? "Pengguna Lokal" : user.name || user.username;
  const displayHandle = `@${user.username || (user.local ? "local-developer" : "pengguna")}`;

  return (
    <div className="jst-account-wrap" ref={containerRef}>
      {popoverOpen && (
        <div className="jst-account-popover" role="menu" aria-label="Menu akun">
          <div className="jst-account-popover-head">
            <strong>{displayName}</strong>
            <span>{displayHandle}</span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="jst-account-popover-item"
            onClick={() => openModal("profile")}
          >
            <UserIcon size={16} aria-hidden="true" />
            <span>Profil</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="jst-account-popover-item"
            onClick={() => openModal("settings")}
          >
            <GearIcon size={16} aria-hidden="true" />
            <span>Pengaturan</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="jst-account-popover-item is-danger"
            disabled={busy}
            onClick={() => void handleLogout()}
          >
            <SignOutIcon size={16} aria-hidden="true" />
            <span>{busy ? "Keluar…" : "Keluar"}</span>
          </button>
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        className="jst-account-trigger"
        aria-haspopup="menu"
        aria-expanded={popoverOpen}
        onClick={() => setPopoverOpen((v) => !v)}
      >
        <span className="jst-account-avatar" aria-hidden="true">
          {getUserInitials(displayName, user.username)}
        </span>
        <span className="jst-account-meta">
          <strong>{displayName}</strong>
          <span>{displayHandle}</span>
        </span>
      </button>

      {error && (
        <small className="jst-account-err" role="alert">
          {error}
        </small>
      )}

      <AccountDialog
        open={dialogMode !== null}
        mode={dialogMode || "profile"}
        onClose={() => setDialogMode(null)}
        returnFocusTo={triggerRef.current}
      />
    </div>
  );
}
