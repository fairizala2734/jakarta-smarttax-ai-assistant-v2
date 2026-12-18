import type { FontSizePreference, ThemePreference } from './account';

export type EffectiveTheme = 'light' | 'dark';

const VISITOR_THEME_KEY = 'jst_visitor_theme_v1';

export function resolveEffectiveTheme(
  pref: ThemePreference,
  systemPrefersDark: boolean,
): EffectiveTheme {
  if (pref === 'light') return 'light';
  if (pref === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

export function readVisitorTheme(storage?: Pick<Storage, 'getItem'>): ThemePreference | null {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return null;
  try {
    const val = store.getItem(VISITOR_THEME_KEY);
    if (val === 'light' || val === 'dark' || val === 'system') return val;
    return null;
  } catch {
    return null;
  }
}

export function saveVisitorTheme(
  theme: ThemePreference,
  storage?: Pick<Storage, 'setItem'>,
): boolean {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return false;
  try {
    store.setItem(VISITOR_THEME_KEY, theme);
    return true;
  } catch {
    return false;
  }
}

export function clearVisitorTheme(storage?: Pick<Storage, 'removeItem'>): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return;
  try {
    store.removeItem(VISITOR_THEME_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

/**
 * Applies the unified JST theme and font size across document root and chat surfaces
 * so pre-login pages, chat, sidebar, popovers, and portaled modals always stay in sync.
 */
export function applyAppearanceToDocument(
  effectiveTheme: EffectiveTheme,
  fontSize: FontSizePreference = 'normal',
): void {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-theme', effectiveTheme);
  document.documentElement.setAttribute('data-chat-theme', effectiveTheme);
  document.documentElement.setAttribute('data-font-size', fontSize);
}
