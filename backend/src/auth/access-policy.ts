export type AppRole = 'admin' | 'user';
export type RouteAccessLevel = 'public' | 'authenticated' | 'admin';

/**
 * Normalizes a stored or runtime role into the strict two-role application model ('admin' | 'user').
 * Legacy 'developer' is mapped to 'admin' ONLY when AUTH_ENABLED=false (local private development).
 */
export function normalizeAppRole(rawRole: string | null | undefined, authEnabled: boolean): AppRole {
  const normalized = (rawRole || '').trim().toLowerCase();
  if (normalized === 'admin') return 'admin';
  if (!authEnabled && normalized === 'developer') return 'admin';
  return 'user';
}

export function isAdminRole(rawRole: string | null | undefined, authEnabled: boolean): boolean {
  return normalizeAppRole(rawRole, authEnabled) === 'admin';
}

const PUBLIC_AUTH_PATHS = new Set([
  '/api/auth/session',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/activate',
  '/api/auth/reset-password',
  '/api/auth/logout',
]);

const AUTHENTICATED_AUTH_PATHS = new Set([
  '/api/auth/profile',
  '/api/auth/preferences',
  '/api/auth/change-password',
  '/api/auth/sessions',
  '/api/auth/sessions/revoke-all',
]);

/**
 * Deny-by-default server-side route access policy.
 * - Public: minimal health/ready and pre-login auth endpoints ONLY (never the entire /api/auth prefix).
 * - Authenticated: active user or admin for chat, personal history, and own profile/preferences/sessions.
 * - Admin: all /api/admin/*, /api/rag/*, and any unrecognized /api/* route (fail-closed).
 */
export function resolveRoutePolicy(method: string, rawPath: string): RouteAccessLevel {
  const m = (method || 'GET').toUpperCase();
  if (m === 'OPTIONS') return 'public';

  const path = (rawPath || '/').split('?')[0].replace(/\/+$/, '') || '/';
  if (!path.startsWith('/api/')) return 'public';

  // Minimal public health/readiness endpoints
  if (m === 'GET' && (path === '/api/health' || path === '/api/ready')) {
    return 'public';
  }

  // Explicit pre-login auth endpoints (do NOT open entire /api/auth/* prefix)
  if (PUBLIC_AUTH_PATHS.has(path)) {
    return 'public';
  }

  // Authenticated self-service auth endpoints
  if (
    AUTHENTICATED_AUTH_PATHS.has(path) ||
    /^\/api\/auth\/sessions\/[^/]+\/revoke$/.test(path)
  ) {
    return 'authenticated';
  }

  // Chat and personal history for active authenticated accounts
  if (path === '/api/chat/stream' || path === '/api/history' || path.startsWith('/api/history/')) {
    return 'authenticated';
  }

  // Admin-only routes: admin management, operations, RAG ingestion/search/evaluation/jobs
  if (path.startsWith('/api/admin/') || path === '/api/admin' || path.startsWith('/api/rag/') || path === '/api/rag') {
    return 'admin';
  }

  // Deny-by-default: any unrecognized /api/* route requires admin
  return 'admin';
}

/**
 * Whether a route requires CSRF token + Origin validation on mutating methods
 * when AUTH_ENABLED=true.
 */
export function requiresCsrfProtection(method: string, rawPath: string): boolean {
  const m = (method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) return false;

  const path = (rawPath || '/').split('?')[0].replace(/\/+$/, '') || '/';
  if (!path.startsWith('/api/')) return false;

  // Pre-login credential submission endpoints don't have a session CSRF token yet
  // (still protected by Origin check when Origin header is present)
  if (
    path === '/api/auth/login' ||
    path === '/api/auth/register' ||
    path === '/api/auth/activate' ||
    path === '/api/auth/reset-password'
  ) {
    return false;
  }

  return true;
}
