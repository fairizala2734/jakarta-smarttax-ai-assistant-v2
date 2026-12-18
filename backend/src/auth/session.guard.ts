import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { loadAppConfig } from '../config/env';
import { isAdminRole, requiresCsrfProtection, resolveRoutePolicy } from './access-policy';
import { type AuthenticatedContext, AuthService } from './auth.service';

export interface AuthenticatedRequest extends Request {
  authContext?: AuthenticatedContext;
}

export function extractSessionCookie(req: Request): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === '__Host-jst_session' || key === 'jst_session') {
      const val = part.slice(idx + 1).trim();
      if (val) return decodeURIComponent(val);
    }
  }
  return null;
}

export function buildSessionCookieHeader(
  rawToken: string,
  expiresAt: Date,
  secure: boolean,
): string {
  const name = secure ? '__Host-jst_session' : 'jst_session';
  const attrs = [
    `${name}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Expires=${expiresAt.toUTCString()}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookieHeader(secure: boolean): string {
  const name = secure ? '__Host-jst_session' : 'jst_session';
  const attrs = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Global server-side session, CSRF, and RBAC guard.
 * Enforces deny-by-default access policy BEFORE any controller or streaming handler runs.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly authService: AuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const cfg = loadAppConfig();
    const path = (req.originalUrl || req.url || req.path || '/').split('?')[0];
    const policy = resolveRoutePolicy(req.method, path);

    const rawToken = extractSessionCookie(req);
    const authCtx = await this.authService.authenticateRequest(rawToken);
    if (authCtx) {
      req.authContext = authCtx;
    }

    if (policy === 'public') {
      // Origin defense on mutating public auth routes when Origin header is present
      if (cfg.authEnabled && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
        const origin = String(req.headers.origin || '').replace(/\/+$/, '');
        const allowedOrigin = cfg.frontendOrigin.replace(/\/+$/, '');
        if (origin && origin !== allowedOrigin) {
          throw new ForbiddenException('Permintaan lintas origin tidak diizinkan.');
        }
      }
      return true;
    }

    if (!authCtx) {
      throw new UnauthorizedException('Sesi tidak valid atau telah berakhir. Silakan masuk kembali.');
    }

    // Enforce Origin + CSRF token on state-changing requests when AUTH_ENABLED=true
    if (cfg.authEnabled && requiresCsrfProtection(req.method, path)) {
      const origin = String(req.headers.origin || '').replace(/\/+$/, '');
      const allowedOrigin = cfg.frontendOrigin.replace(/\/+$/, '');
      if (origin && origin !== allowedOrigin) {
        throw new ForbiddenException('Permintaan lintas origin tidak diizinkan.');
      }
      const csrfHeader =
        typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'].trim() : '';
      if (!this.authService.verifyCsrfToken(authCtx, csrfHeader)) {
        throw new ForbiddenException('Token keamanan (CSRF) tidak valid atau hilang.');
      }
    }

    if (policy === 'admin' && !isAdminRole(authCtx.user.role, cfg.authEnabled)) {
      throw new ForbiddenException('Akses terbatas untuk Administrator.');
    }

    return true;
  }
}
