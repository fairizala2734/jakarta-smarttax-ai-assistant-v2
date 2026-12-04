import { Injectable, NestMiddleware } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { loadAppConfig } from '../config/env';
import { AuditLogService } from './audit-log.service';

interface RateBucket {
  timestamps: number[];
}

const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 2000;

function classifyPath(path: string): {
  category: 'auth' | 'chat' | 'document' | 'system';
  action: string;
  component: string;
} {
  if (path.startsWith('/api/auth')) {
    return { category: 'auth', action: path, component: 'auth' };
  }
  if (path.startsWith('/api/chat') || path.startsWith('/api/history')) {
    return { category: 'chat', action: path, component: 'chat' };
  }
  if (path.startsWith('/api/rag')) {
    return { category: 'document', action: path, component: 'knowledge' };
  }
  return { category: 'system', action: path, component: 'system' };
}

function errorCodeForStatus(status: number): string | undefined {
  if (status === 401) return 'authentication_required';
  if (status === 403) return 'access_denied';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'request_rejected';
  return undefined;
}

/**
 * Unified HTTP security middleware implementing:
 * - OWASP Security Headers (CSP, HSTS, X-Content-Type-Options, X-Frame-Options, Permissions-Policy, COOP/CORP)
 * - Sliding-window per-IP rate limiting (OWASP A04, OWASP LLM10)
 * - Per-route Content-Length body size caps (33 MiB KM ZIP, 9 MiB history, 2 MiB default)
 * - Fail-closed Auth + Origin/CSRF enforcement when AUTH_ENABLED=true (UU PDP, ISO 27001 A.8.5)
 * - Privacy-preserving Audit Logging (ISO 27001 A.8.15, PerBSSN 4/2021)
 */
@Injectable()
export class SecurityMiddleware implements NestMiddleware {
  private readonly buckets = new Map<string, RateBucket>();

  constructor(private readonly auditLogService: AuditLogService) {}

  private checkRateLimit(key: string, limit: number): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= MAX_TRACKED_KEYS) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey) this.buckets.delete(oldestKey);
      }
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
    if (bucket.timestamps.length >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.timestamps[0] + RATE_WINDOW_MS - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    bucket.timestamps.push(now);
    return { allowed: true, retryAfterSec: 0 };
  }

  use(req: Request, res: Response, next: NextFunction): void {
    const started = Date.now();
    const cfg = loadAppConfig();
    const path = (req.originalUrl || req.url || req.path || '/').split('?')[0];
    const requestId =
      (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].slice(0, 64)) ||
      crypto.randomUUID();

    // 1. Apply strict HTTP security headers
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=(), usb=()');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    if (path.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-store');
    }

    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').toLowerCase();
    if (proto === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    // 2. Audit log hook on response finish (excludes high-frequency admin polling from noise)
    if (path.startsWith('/api/') && path !== '/api/admin/operations' && path !== '/api/admin/events') {
      res.on('finish', () => {
        const meta = classifyPath(path);
        this.auditLogService.record({
          category: meta.category,
          action: meta.action,
          method: req.method,
          status: res.statusCode,
          duration_ms: Date.now() - started,
          request_id: requestId,
          error_code: errorCodeForStatus(res.statusCode),
          component: meta.component,
        });
      });
    }

    // 3. Body size guard (Content-Length check)
    const contentLength = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      const maxBytes = path.startsWith('/api/rag/km-drafts') || path.startsWith('/api/rag/ingest')
        ? 33 * 1024 * 1024
        : path.startsWith('/api/history')
          ? 9 * 1024 * 1024
          : 2 * 1024 * 1024;
      if (contentLength > maxBytes) {
        res.status(413).json({
          statusCode: 413,
          code: 'payload_too_large',
          message: 'Ukuran permintaan melebihi batas yang diizinkan.',
          request_id: requestId,
        });
        return;
      }
    }

    // 4. Sliding-window rate limit per IP + bucket group
    if (path.startsWith('/api/') && req.method !== 'OPTIONS') {
      const clientIp = (req.ip || req.socket?.remoteAddress || 'local').slice(0, 64);
      let group = 'general';
      let limit = 180;
      if (path.startsWith('/api/chat/stream')) {
        group = 'chat';
        limit = 30;
      } else if (path.startsWith('/api/rag/km-drafts') || path.startsWith('/api/rag/ingest')) {
        group = 'upload';
        limit = 10;
      }
      const rl = this.checkRateLimit(`${clientIp}:${group}`, limit);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        res.status(429).json({
          statusCode: 429,
          code: 'rate_limited',
          message: 'Terlalu banyak permintaan. Silakan tunggu beberapa saat lalu coba lagi.',
          request_id: requestId,
        });
        return;
      }
    }

    // 5. Fail-closed Auth + Origin/CSRF enforcement when AUTH_ENABLED=true
    if (cfg.authEnabled && path.startsWith('/api/') && req.method !== 'OPTIONS') {
      const isPublicHealth = path === '/api/health' || path === '/api/ready' || path.startsWith('/api/auth/');
      if (!isPublicHealth) {
        const hasSessionCookie = Boolean(
          req.headers.cookie && /(?:__Host-)?jst_session=/.test(req.headers.cookie),
        );
        const hasBearer = Boolean(
          typeof req.headers.authorization === 'string' &&
            req.headers.authorization.startsWith('Bearer ') &&
            req.headers.authorization.length > 16,
        );
        if (!hasSessionCookie && !hasBearer) {
          res.status(401).json({
            statusCode: 401,
            code: 'authentication_required',
            message: 'Autentikasi diperlukan untuk mengakses layanan ini.',
            request_id: requestId,
          });
          return;
        }
        // Origin check on state-changing requests (CSRF defense)
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
          const origin = String(req.headers.origin || '').replace(/\/+$/, '');
          const allowedOrigin = cfg.frontendOrigin.replace(/\/+$/, '');
          if (origin && origin !== allowedOrigin) {
            res.status(403).json({
              statusCode: 403,
              code: 'csrf_origin_mismatch',
              message: 'Permintaan lintas origin tidak diizinkan.',
              request_id: requestId,
            });
            return;
          }
        }
      }
    }

    next();
  }
}
