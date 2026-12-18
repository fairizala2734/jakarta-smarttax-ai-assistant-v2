export type AppRole = 'admin' | 'user';
export type AccountStatus = 'pending' | 'active' | 'disabled' | 'rejected' | 'locked_legacy';
export type ThemePreference = 'light' | 'dark' | 'system';
export type FontSizePreference = 'small' | 'normal' | 'large';
export type PrivacyContributionChoice = 'full' | 'selective' | 'none';

export interface LocalUser {
  id: string;
  username: string;
  email: string;
  email_verified?: boolean;
  name: string;
  unit_kerja?: string | null;
  role: AppRole;
  status?: AccountStatus;
  local?: boolean;
  created_at?: string;
}

export interface UserPreferences {
  user_id: string;
  theme: ThemePreference;
  font_size: FontSizePreference;
  privacy_contribution: PrivacyContributionChoice;
  privacy_version: string;
  terms_accepted_at?: string | null;
  updated_at?: string;
}

export interface SessionInfo {
  id: string;
  current: boolean;
  user_agent: string | null;
  ip_hint: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

export interface LocalFeedbackReaction {
  message_id: string;
  vote: 'up' | 'down';
  reason?: string;
  comment?: string;
  updated_at: string;
  storage_scope: 'device_local_only';
}

export const NEGATIVE_FEEDBACK_REASONS = [
  'Jawaban kurang tepat',
  'Sumber atau pasal kurang jelas',
  'Perhitungan atau angka tidak sesuai',
  'Penjelasan terlalu panjang atau membingungkan',
  'Lainnya',
] as const;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
export const CURRENT_POLICY_VERSION = '1.1';
export const CURRENT_POLICY_EFFECTIVE_LABEL = '18 Desember 2026 (Draf Uji Lokal)';

/** Counts Unicode code points consistently with backend password.ts (no trimming). */
export function countUnicodeChars(raw: string): number {
  return [...raw].length;
}

export interface RegistrationDraft {
  flow: 'register' | 'activate';
  name: string;
  username: string;
  email: string;
  unitKerja: string;
  password: string;
  passwordConfirm: string;
  inviteToken: string;
  actionToken: string;
}

export function isAdminUser(user: Pick<LocalUser, 'role' | 'local'> | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  // Legacy local dev fallback only when local === true
  if (user.local === true && String(user.role) === 'developer') return true;
  return false;
}

export function getUserInitials(name?: string | null, username?: string | null): string {
  const source = (name || username || 'J').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function resolveEffectiveTheme(
  pref: ThemePreference,
  systemPrefersDark: boolean,
): 'light' | 'dark' {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

export function validateUsernameInput(raw: string): string | null {
  const v = raw.trim();
  if (!v) return 'Username wajib diisi.';
  if (v.includes('@')) return 'Username tidak boleh mengandung karakter @.';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/.test(v)) {
    return 'Username harus 3–32 karakter (huruf, angka, titik, garis bawah, atau tanda hubung).';
  }
  return null;
}

export function validateEmailInput(raw: string): string | null {
  const v = raw.trim();
  if (!v || v.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) {
    return 'Format email tidak valid.';
  }
  return null;
}

export function validatePasswordInput(raw: string): string | null {
  const count = countUnicodeChars(raw);
  if (count < PASSWORD_MIN_LENGTH) {
    return `Kata sandi minimal ${PASSWORD_MIN_LENGTH} karakter (frasa sandi diperbolehkan).`;
  }
  if (count > PASSWORD_MAX_LENGTH) {
    return `Kata sandi maksimal ${PASSWORD_MAX_LENGTH} karakter.`;
  }
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    return 'Kata sandi tidak boleh mengandung karakter kontrol.';
  }
  return null;
}

export function validateRegisterStep1(input: {
  name: string;
  username: string;
  email: string;
  password: string;
  passwordConfirm: string;
}): Record<string, string> {
  const errors: Record<string, string> = {};
  const cleanName = input.name.trim().replace(/\s+/g, ' ');
  if (cleanName.length < 2 || cleanName.length > 100) {
    errors.name = 'Nama lengkap harus 2–100 karakter.';
  }
  const uErr = validateUsernameInput(input.username);
  if (uErr) errors.username = uErr;
  const eErr = validateEmailInput(input.email);
  if (eErr) errors.email = eErr;
  const pErr = validatePasswordInput(input.password);
  if (pErr) errors.password = pErr;
  if (input.password !== input.passwordConfirm) {
    errors.passwordConfirm = 'Konfirmasi kata sandi tidak cocok.';
  }
  return errors;
}

export function validateRegisterForm(input: {
  name: string;
  username: string;
  email: string;
  password: string;
  passwordConfirm: string;
  termsAccepted: boolean;
}): Record<string, string> {
  const errors = validateRegisterStep1(input);
  if (!input.termsAccepted) {
    errors.termsAccepted = 'Anda wajib menyetujui Ketentuan Penggunaan & Kebijakan Privasi.';
  }
  return errors;
}

function localFeedbackKey(userId: string): string {
  return `jst_local_feedback_v1_${userId || 'local-developer'}`;
}

/**
 * Transitional per-account local feedback storage (13D-2).
 * Stores ONLY reaction metadata (message_id, vote, optional reason/comment) —
 * NEVER copies chat content or forwards data to external services.
 */
export function loadLocalFeedbackMap(
  userId: string,
  storage?: Pick<Storage, 'getItem'>,
): Record<string, LocalFeedbackReaction> {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return {};
  try {
    const raw = store.getItem(localFeedbackKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, LocalFeedbackReaction>) : {};
  } catch {
    return {};
  }
}

export function saveLocalFeedbackReaction(
  userId: string,
  reaction: Omit<LocalFeedbackReaction, 'updated_at' | 'storage_scope'>,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): { ok: true; record: LocalFeedbackReaction } | { ok: false; error: string } {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return { ok: false, error: 'Penyimpanan perangkat tidak tersedia.' };
  try {
    const map = loadLocalFeedbackMap(userId, store);
    const record: LocalFeedbackReaction = {
      message_id: reaction.message_id,
      vote: reaction.vote,
      reason: reaction.reason?.trim() || undefined,
      comment: reaction.comment?.trim().slice(0, 500) || undefined,
      updated_at: new Date().toISOString(),
      storage_scope: 'device_local_only',
    };
    map[reaction.message_id] = record;
    store.setItem(localFeedbackKey(userId), JSON.stringify(map));
    return { ok: true, record };
  } catch {
    return { ok: false, error: 'Gagal menyimpan masukan di perangkat ini.' };
  }
}

export function removeLocalFeedbackReaction(
  userId: string,
  messageId: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): boolean {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return false;
  try {
    const map = loadLocalFeedbackMap(userId, store);
    if (!(messageId in map)) return true;
    delete map[messageId];
    store.setItem(localFeedbackKey(userId), JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function clearTransientAccountState(
  userId: string,
  storage?: Pick<Storage, 'removeItem'>,
): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store || !userId) return;
  try {
    store.removeItem(`jakarta_smarttax_sessions_v3_user_${userId}`);
    store.removeItem(`jakarta_smarttax_recovery_v1_${userId}`);
    store.removeItem('jst-request-budget-chat');
    store.removeItem('jst-request-budget-general');
  } catch {
    // Ignore storage unavailability
  }
}
