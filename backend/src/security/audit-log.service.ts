import { Injectable } from '@nestjs/common';

export interface AuditEventRecord {
  id: number;
  at: number;
  category: 'auth' | 'chat' | 'document' | 'system';
  action: string;
  method: string;
  status: number;
  duration_ms: number;
  request_id?: string;
  error_code?: string;
  component?: string;
}

const MAX_AUDIT_EVENTS = 5000;
const RETENTION_SECONDS = 7 * 24 * 3600;

/**
 * Privacy-preserving operational audit trail (ISO/IEC 27001 A.8.15, PerBSSN 4/2021, UU PDP).
 * Records metadata only — never stores chat contents, tokens, emails, or PII.
 */
@Injectable()
export class AuditLogService {
  private seq = 0;
  private events: AuditEventRecord[] = [];

  record(entry: Omit<AuditEventRecord, 'id' | 'at'>): AuditEventRecord {
    const nowSec = Math.floor(Date.now() / 1000);
    const rec: AuditEventRecord = {
      id: ++this.seq,
      at: nowSec,
      ...entry,
    };
    this.events.push(rec);
    if (this.events.length > MAX_AUDIT_EVENTS) {
      this.events = this.events.slice(this.events.length - MAX_AUDIT_EVENTS);
    }
    return rec;
  }

  private pruneOld(): AuditEventRecord[] {
    const cutoff = Math.floor(Date.now() / 1000) - RETENTION_SECONDS;
    if (this.events.length > 0 && this.events[0].at < cutoff) {
      this.events = this.events.filter((e) => e.at >= cutoff);
    }
    return this.events;
  }

  query(options: {
    category?: string;
    problemsOnly?: boolean;
    offset?: number;
    limit?: number;
  }): { items: AuditEventRecord[]; total: number } {
    const all = this.pruneOld();
    const filtered = all
      .filter((e) => {
        if (options.category && e.category !== options.category) return false;
        if (options.problemsOnly && e.status < 400 && !e.error_code) return false;
        return true;
      })
      .slice()
      .reverse();

    const offset = Math.max(0, Number(options.offset || 0));
    const limit = Math.min(100, Math.max(1, Number(options.limit || 20)));
    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  }

  getTrafficSummary24h(): {
    requests: number;
    errors: number;
    median_chat_ms: number | null;
    series: Array<{ at: number; requests: number; errors: number }>;
    recent: AuditEventRecord[];
  } {
    const nowSec = Math.floor(Date.now() / 1000);
    const cutoff24h = nowSec - 24 * 3600;
    const recent24 = this.pruneOld().filter((e) => e.at >= cutoff24h);

    const errors = recent24.filter((e) => e.status >= 400 || Boolean(e.error_code)).length;
    const chatDurations = recent24
      .filter((e) => e.category === 'chat' && e.status < 400)
      .map((e) => e.duration_ms)
      .sort((a, b) => a - b);

    const medianChatMs =
      chatDurations.length > 0
        ? chatDurations[Math.floor(chatDurations.length / 2)]
        : null;

    // 12 two-hour bins over 24 hours
    const binSize = 2 * 3600;
    const startBin = Math.floor(cutoff24h / binSize) * binSize;
    const bins = new Map<number, { at: number; requests: number; errors: number }>();
    for (let i = 0; i < 12; i++) {
      const b = startBin + i * binSize;
      bins.set(b, { at: b, requests: 0, errors: 0 });
    }
    for (const e of recent24) {
      const b = Math.floor(e.at / binSize) * binSize;
      const slot = bins.get(b);
      if (slot) {
        slot.requests += 1;
        if (e.status >= 400 || e.error_code) slot.errors += 1;
      }
    }

    return {
      requests: recent24.length,
      errors,
      median_chat_ms: medianChatMs,
      series: Array.from(bins.values()),
      recent: recent24.slice(-10).reverse(),
    };
  }
}
