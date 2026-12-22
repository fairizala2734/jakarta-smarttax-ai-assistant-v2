"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { apiFetch, ApiRequestLimitError, flushChatHistory, setCsrfToken } from "@/lib/api";
import {
  clearTransientAccountState,
  CURRENT_POLICY_VERSION,
  isAdminUser,
  type LocalUser,
  type RegistrationDraft,
  type ThemePreference,
  type UserPreferences,
} from "@/lib/account";
import {
  applyAppearanceToDocument,
  type EffectiveTheme,
  readVisitorTheme,
  resolveEffectiveTheme,
  saveVisitorTheme,
} from "@/lib/appearance";

interface SessionPayload {
  configured: boolean;
  mode?: "local_accounts";
  app_version?: string;
  user: LocalUser | null;
  preferences?: UserPreferences | null;
  csrf_token: string | null;
}

export interface AuthShellContextValue {
  user: LocalUser | null;
  preferences: UserPreferences;
  appVersion: string;
  isAdmin: boolean;
  loading: boolean;
  connectionError: string;
  effectiveTheme: EffectiveTheme;
  toggleTheme: () => Promise<void>;
  registrationDraft: RegistrationDraft | null;
  setRegistrationDraft: (draft: RegistrationDraft | null) => void;
  clearRegistrationDraft: () => void;
  authNotice: string;
  setAuthNotice: (msg: string) => void;
  completeAuthentication: (payload: {
    user: LocalUser;
    preferences: UserPreferences | null;
    csrf_token: string | null;
  }) => void;
  refresh: () => Promise<void>;
  updateUser: (next: LocalUser) => void;
  updatePreferences: (next: UserPreferences) => void;
  logout: () => Promise<void>;
}

export interface AuthContextValue extends Omit<AuthShellContextValue, "user"> {
  user: LocalUser;
}

const DEFAULT_PREFS: UserPreferences = {
  user_id: "visitor",
  theme: "system",
  font_size: "normal",
  privacy_contribution: "none",
  privacy_version: CURRENT_POLICY_VERSION,
};

const AuthShellContext = createContext<AuthShellContextValue | null>(null);

export function useAuthShell(): AuthShellContextValue {
  const ctx = useContext(AuthShellContext);
  if (!ctx) throw new Error("Component requires AuthProvider");
  return ctx;
}

export function useAuth(): AuthContextValue {
  const ctx = useAuthShell();
  if (!ctx.user) throw new Error("Authenticated content requires an active session");
  return ctx as AuthContextValue;
}

const LOGOUT_KEY = "jakarta_smarttax_logout_event";

function isPublicAuthPath(pathname: string): boolean {
  return (
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/ketentuan-privasi"
  );
}

export default function AuthProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || "/";
  const router = useRouter();
  const [session, setSession] = useState<SessionPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [connectionError, setConnectionError] = useState("");
  const [authNotice, setAuthNotice] = useState("");
  const [registrationDraft, setRegistrationDraft] = useState<RegistrationDraft | null>(null);
  const [visitorTheme, setVisitorTheme] = useState<ThemePreference>(() => readVisitorTheme() ?? "system");
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(true);
  const userRef = useRef<LocalUser | null>(null);
  const requestVersion = useRef(0);

  const clearRegistrationDraft = useCallback(() => {
    setRegistrationDraft(null);
  }, []);

  const clearSession = useCallback((removeTransient = false) => {
    requestVersion.current += 1;
    if (removeTransient && userRef.current) {
      clearTransientAccountState(userRef.current.id);
    }
    userRef.current = null;
    setCsrfToken(null);
    setSession((previous) =>
      previous ? { ...previous, user: null, preferences: null, csrf_token: null } : null,
    );
  }, []);

  const refresh = useCallback(async () => {
    const version = ++requestVersion.current;
    try {
      const response = await apiFetch("/api/auth/session");
      if (!response.ok) throw new Error("Sesi tidak dapat diperiksa.");
      const next: SessionPayload = await response.json();
      if (version !== requestVersion.current) return;
      userRef.current = next.user;
      if (next.csrf_token) {
        setCsrfToken(next.csrf_token);
      } else if (!next.user) {
        setCsrfToken(null);
      }
      setSession(next);
      setConnectionError("");
    } catch (cause) {
      if (cause instanceof ApiRequestLimitError) {
        setConnectionError(cause.message);
        setLoading(false);
        return;
      }
      if (version === requestVersion.current) {
        setConnectionError("Belum dapat terhubung ke server. Coba lagi sebentar.");
        clearSession(false);
        setSession(null);
        setLoading(false);
      }
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [clearSession]);

  // Listen to OS prefers-color-scheme
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    setSystemPrefersDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  const activePrefs: UserPreferences = session?.preferences ?? {
    ...DEFAULT_PREFS,
    user_id: session?.user?.id || "visitor",
  };

  // Single unified theme source (13D-7):
  // - Logged in: prioritize account preference (if 'system', follows OS)
  // - Logged out: visitor explicit choice (default 'system')
  const themePref: ThemePreference = session?.user ? activePrefs.theme : visitorTheme;
  const effectiveTheme: EffectiveTheme = resolveEffectiveTheme(themePref, systemPrefersDark);

  useEffect(() => {
    applyAppearanceToDocument(effectiveTheme, session?.user ? activePrefs.font_size : "normal");
  }, [effectiveTheme, session?.user, activePrefs.font_size]);

  const toggleTheme = useCallback(async () => {
    const nextTheme: EffectiveTheme = effectiveTheme === "dark" ? "light" : "dark";
    if (!session?.user) {
      setVisitorTheme(nextTheme);
      saveVisitorTheme(nextTheme);
      return;
    }

    // Immediate UI update
    const optimistic: UserPreferences = { ...activePrefs, theme: nextTheme };
    setSession((prev) => (prev ? { ...prev, preferences: optimistic } : prev));

    try {
      const res = await apiFetch("/api/auth/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: nextTheme }),
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data?.preferences) {
          setSession((prev) => (prev ? { ...prev, preferences: data.preferences } : prev));
        }
      }
    } catch {
      // In local dev without DB, keep immediate visual toggle without crashing
    }
  }, [effectiveTheme, session?.user, activePrefs]);

  useEffect(() => {
    void refresh();
    function storage(event: StorageEvent) {
      if (event.key === LOGOUT_KEY) {
        clearSession(true);
        void refresh();
      }
    }
    function expired() {
      clearSession(false);
    }
    function visible() {
      if (document.visibilityState === "visible") void refresh();
    }
    window.addEventListener("storage", storage);
    window.addEventListener("jst-session-expired", expired);
    document.addEventListener("visibilitychange", visible);
    return () => {
      requestVersion.current += 1;
      window.removeEventListener("storage", storage);
      window.removeEventListener("jst-session-expired", expired);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [clearSession, refresh]);

  // Redirect authenticated users away from /login or /register to /,
  // and redirect unauthenticated guests on private routes to /login (unless connection failed).
  useEffect(() => {
    if (loading) return;
    if (session?.user && (pathname === "/login" || pathname === "/register")) {
      router.replace("/");
      return;
    }
    if (!session?.user && !isPublicAuthPath(pathname) && !connectionError) {
      router.replace("/login");
    }
  }, [loading, session?.user, pathname, connectionError, router]);

  const logout = useCallback(async () => {
    await flushChatHistory();
    const response = await apiFetch("/api/auth/logout", { method: "POST" });
    if (!response.ok && response.status !== 401) {
      throw new Error("Belum bisa keluar. Coba lagi.");
    }
    clearSession(true);
    setRegistrationDraft(null);
    setVisitorTheme(readVisitorTheme() ?? "system");
    try {
      localStorage.setItem(LOGOUT_KEY, String(Date.now()));
    } catch {
      // Current tab still logs out
    }
    router.replace("/login");
  }, [clearSession, router]);

  const updateUser = useCallback((nextUser: LocalUser) => {
    userRef.current = nextUser;
    setSession((prev) => (prev ? { ...prev, user: nextUser } : prev));
  }, []);

  const updatePreferences = useCallback((nextPrefs: UserPreferences) => {
    setSession((prev) => (prev ? { ...prev, preferences: nextPrefs } : prev));
  }, []);

  const completeAuthentication = useCallback(
    (payload: {
      user: LocalUser;
      preferences: UserPreferences | null;
      csrf_token: string | null;
    }) => {
      userRef.current = payload.user;
      setCsrfToken(payload.csrf_token);
      setSession({
        configured: true,
        mode: "local_accounts",
        app_version: session?.app_version || "2.0.0",
        user: payload.user,
        preferences: payload.preferences,
        csrf_token: payload.csrf_token,
      });
      setConnectionError("");
      setAuthNotice("");
      setRegistrationDraft(null);
      if (pathname === "/login" || pathname === "/register" || pathname === "/ketentuan-privasi") {
        router.replace("/");
      }
    },
    [pathname, router, session?.app_version],
  );

  const adminAllowed = isAdminUser(session?.user);

  const shellValue: AuthShellContextValue = {
    user: session?.user ?? null,
    preferences: activePrefs,
    appVersion: session?.app_version || "2.0.0",
    isAdmin: adminAllowed,
    loading,
    connectionError,
    effectiveTheme,
    toggleTheme,
    registrationDraft,
    setRegistrationDraft,
    clearRegistrationDraft,
    authNotice,
    setAuthNotice,
    completeAuthentication,
    refresh,
    updateUser,
    updatePreferences,
    logout,
  };

  const publicRoute = isPublicAuthPath(pathname);

  // /ketentuan-privasi, /login, and /register always render inside AuthShellContext
  if (publicRoute) {
    return <AuthShellContext.Provider value={shellValue}>{children}</AuthShellContext.Provider>;
  }

  if (loading) {
    return (
      <AuthShellContext.Provider value={shellValue}>
        <main className="auth-screen">
          <p role="status">Memeriksa sesi…</p>
        </main>
      </AuthShellContext.Provider>
    );
  }

  if (!session?.user) {
    if (connectionError) {
      return (
        <AuthShellContext.Provider value={shellValue}>
          <main className="auth-screen">
            <section className="auth-card" role="alert">
              <p className="auth-brand-title">Jakarta SmartTax AI</p>
              <h1 className="auth-heading-center">Belum dapat memeriksa sesi</h1>
              <p className="auth-helper">{connectionError}</p>
              <button
                type="button"
                className="auth-primary-btn"
                onClick={() => {
                  setLoading(true);
                  void refresh();
                }}
              >
                Coba lagi
              </button>
            </section>
          </main>
        </AuthShellContext.Provider>
      );
    }

    return (
      <AuthShellContext.Provider value={shellValue}>
        <main className="auth-screen">
          <p role="status">Mengarahkan ke halaman masuk…</p>
        </main>
      </AuthShellContext.Provider>
    );
  }

  const restricted = ["/admin", "/audit"].some(
    (route) => pathname === route || pathname.startsWith(route + "/"),
  );

  if (restricted && !adminAllowed) {
    return (
      <AuthShellContext.Provider value={shellValue}>
        <main className="auth-screen">
          <section className="auth-card">
            <p className="auth-brand-title">Jakarta SmartTax AI</p>
            <h1 className="auth-heading-center">Akses khusus Administrator</h1>
            <p className="auth-helper">
              Akun Anda dapat menggunakan layanan chat secara penuh. Dashboard Admin hanya tersedia
              untuk Administrator yang berwenang.
            </p>
            <a className="auth-primary-btn" href="/">
              <ArrowLeftIcon size={17} aria-hidden="true" />
              Kembali ke ruang chat
            </a>
          </section>
        </main>
      </AuthShellContext.Provider>
    );
  }

  return (
    <AuthShellContext.Provider value={shellValue}>
      <div key={session.user.id} className="auth-content">
        {children}
      </div>
    </AuthShellContext.Provider>
  );
}

export { default as AccountMenu } from "./AccountMenu";
