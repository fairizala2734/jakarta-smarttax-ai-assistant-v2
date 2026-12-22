import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { isAdminRole } from '../auth/access-policy';
import { loadAppConfig } from '../config/env';
import { PG_POOL } from '../db/database.module';

export const FEEDBACK_NOTICE_VERSION = '1.3';
export const FEEDBACK_RETENTION_DAYS = 90;
export const FEEDBACK_MAX_COMMENT_CHARS = 500;
export const FEEDBACK_MAX_QUESTION_CHARS = 4000;
export const FEEDBACK_MAX_ANSWER_CHARS = 16000;

export const FEEDBACK_NEGATIVE_CATEGORIES = [
  'Jawaban tidak akurat',
  'Dasar hukum salah',
  'Perhitungan salah',
  'Jawaban tidak lengkap',
  'Tidak relevan',
  'Sumber tidak sesuai',
  'Lainnya',
] as const;

export type FeedbackVote = 'up' | 'down';
export type FeedbackOrigin = 'user' | 'internal_admin';
export type FeedbackNegativeCategory = (typeof FEEDBACK_NEGATIVE_CATEGORIES)[number];

const NEGATIVE_CATEGORY_SET = new Set<string>(FEEDBACK_NEGATIVE_CATEGORIES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_THEMES = new Set(['PBB-P2', 'BPHTB', 'PBJT', 'PAT', 'REKLAME', 'LAINNYA']);

const ALLOWED_CREATE_KEYS = new Set([
  'room_id',
  'message_id',
  'vote',
  'notice_version',
  'message_fingerprint',
]);

const ALLOWED_UPDATE_KEYS = new Set([
  'expected_revision',
  'vote',
  'category',
  'comment',
]);

export interface FeedbackOwnerSummary {
  id: string;
  room_id: string;
  message_id: string;
  vote: FeedbackVote;
  category: string | null;
  comment: string | null;
  text_excluded: boolean;
  text_exclusion_reason: string | null;
  theme: string;
  answer_version: string;
  answer_version_source: string;
  submit_app_version: string;
  notice_version: string;
  revision: number;
  clicked_at: string;
  updated_at: string;
}

export interface AdminFeedbackListItem {
  id: string;
  clicked_at: string;
  updated_at: string;
  theme: string;
  answer_version: string;
  answer_version_source: string;
  submit_app_version: string;
  origin: FeedbackOrigin;
  vote: FeedbackVote;
  category: string | null;
  has_comment: boolean;
  text_excluded: boolean;
  text_exclusion_reason: string | null;
  question_snippet: string | null;
}

export interface AdminFeedbackDetail {
  id: string;
  clicked_at: string;
  updated_at: string;
  theme: string;
  answer_version: string;
  answer_version_source: string;
  submit_app_version: string;
  build_id: string;
  corpus_version: string;
  notice_version: string;
  origin: FeedbackOrigin;
  vote: FeedbackVote;
  category: string | null;
  comment: string | null;
  question_text: string | null;
  answer_text: string | null;
  text_excluded: boolean;
  text_exclusion_reason: string | null;
}

export interface AdminFeedbackSummary {
  total_count: number;
  up_count: number;
  up_percent: number;
  down_count: number;
  down_percent: number;
  origin_counts: {
    user: number;
    internal_admin: number;
  };
  negative_categories: Array<{
    category: string;
    count: number;
  }>;
  uncategorized_negative_count: number;
}

export interface AdminFeedbackListResponse {
  items: AdminFeedbackListItem[];
  page: number;
  page_size: number;
  total_count: number;
  total_pages: number;
  summary: AdminFeedbackSummary;
  available_versions: string[];
  available_themes: string[];
  retention_days: number;
}

interface StoredHistoryMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  isStreaming?: unknown;
  failed?: unknown;
  appVersion?: unknown;
  app_version?: unknown;
}

interface StoredHistorySession {
  id?: unknown;
  theme?: unknown;
  messages?: unknown;
}

/**
 * Computes a deterministic SHA-256 fingerprint for a finalized assistant message
 * so the server can verify the client is rating the exact synced message content.
 */
export function computeMessageFingerprint(content: string): string {
  return crypto
    .createHash('sha256')
    .update(String(content || '').trim())
    .digest('hex')
    .slice(0, 32);
}

/**
 * Inspects free text for sensitive personal identifiers, credentials, or dangerous markup.
 * Returns a machine reason if risky, or null if safe.
 */
export function detectSensitiveFeedbackText(text: string): string | null {
  const raw = String(text || '');
  if (!raw.trim()) return null;

  // Dangerous markup / XSS payloads
  if (
    /<\s*(?:script|iframe|object|embed|svg|style)\b/i.test(raw) ||
    /\bjavascript\s*:/i.test(raw) ||
    /\bon(?:error|load|click|mouseover|focus)\s*=/i.test(raw)
  ) {
    return 'unsafe_markup';
  }

  // Credentials / tokens / secrets
  if (
    /\b(?:bearer\s+[a-z0-9._-]{12,}|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,})\b/.test(
      raw,
    ) ||
    /\b(?:password|kata\s+sandi|pin\s+bank|token\s+sesi|api[_-]?key)\s*[:=]\s*\S+/i.test(raw)
  ) {
    return 'credential_or_token';
  }

  // NOP (18 digits with optional dots/dashes/spaces)
  if (
    /(?<!\d)\d{2}[.\-\s]?\d{2}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{4}[.\-\s]?\d(?!\d)/.test(
      raw,
    )
  ) {
    return 'nop_detected';
  }

  // NPWP (15 or 16 digits with standard separators)
  if (
    /(?<!\d)\d{2}[.\-\s]\d{3}[.\-\s]\d{3}[.\-\s]\d[.\-\s]\d{3}[.\-\s]\d{3}(?!\d)/.test(raw) ||
    /\bnpwp\b[^\n]{0,18}\d{9,16}/i.test(raw)
  ) {
    return 'npwp_detected';
  }

  // NIK (16 digits with optional separators)
  if (
    /(?<!\d)\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}(?!\d)/.test(raw) ||
    /\b(?:nik|no\.?\s*ktp|nomor\s+ktp)\b[^\n]{0,18}\d{8,16}/i.test(raw)
  ) {
    return 'nik_detected';
  }

  // Email address
  if (/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/.test(raw)) {
    return 'email_detected';
  }

  // Phone number (Indonesia mobile/landline)
  if (
    /(?<!\d)(?:\+62|62|0)8\d[\d\s\-]{7,13}(?!\d)/.test(raw) ||
    /\b(?:no\.?\s*(?:hp|wa|telp|telepon)|whatsapp)\b[^\n]{0,16}\d{7,14}/i.test(raw)
  ) {
    return 'phone_detected';
  }

  // Personal street/RT-RW address or explicit personal identity declaration
  if (
    /\b(?:jl\.?|jalan)\s+[a-z0-9\s.'-]{3,40}\b(?:no\.?\s*\d+|blok\s+[a-z0-9]+|rt\.?\s*\d+)/i.test(
      raw,
    ) ||
    /\brt\.?\s*\d{1,3}\s*[/\-]\s*rw\.?\s*\d{1,3}\b/i.test(raw) ||
    /\b(?:nama\s+(?:saya|wajib\s+pajak|pemilik)|atas\s+nama\s+[A-Z][a-z]+)\s*[:=]?\s*[A-Za-z]{3,}/i.test(
      raw,
    )
  ) {
    return 'personal_identity_or_address';
  }

  return null;
}

const REDACTION_MARKER_RE = /\[(?:email|telepon|NIK|NOP|NPWP) disamarkan\]/g;

function detectUnredactableFeedbackRisk(text: string): string | null {
  const raw = String(text || '');
  if (!raw.trim()) return null;

  if (
    /<\s*(?:script|iframe|object|embed|svg|style)\b/i.test(raw) ||
    /\bjavascript\s*:/i.test(raw) ||
    /\bon(?:error|load|click|mouseover|focus)\s*=/i.test(raw)
  ) {
    return 'unsafe_markup';
  }

  if (
    /\b(?:bearer\s+[a-z0-9._-]{12,}|eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}|sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,})\b/.test(
      raw,
    ) ||
    /\b(?:password|kata\s+sandi|pin\s+bank|token\s+sesi|api[_-]?key)\s*[:=]\s*\S+/i.test(raw)
  ) {
    return 'credential_or_token';
  }

  if (
    /\b(?:jl\.?|jalan)\s+[a-z0-9\s.'-]{3,40}\b(?:no\.?\s*\d+|blok\s+[a-z0-9]+|rt\.?\s*\d+)/i.test(
      raw,
    ) ||
    /\brt\.?\s*\d{1,3}\s*[/\-]\s*rw\.?\s*\d{1,3}\b/i.test(raw) ||
    /\b(?:nama\s+(?:saya|wajib\s+pajak|pemilik)|atas\s+nama\s+[A-Z][a-z]+)\s*[:=]?\s*[A-Za-z]{3,}/i.test(
      raw,
    )
  ) {
    return 'personal_identity_or_address';
  }

  return null;
}

/**
 * Redacts clear-boundary personal identifiers in a copy of feedback Q&A text
 * while preserving safe context, punctuation, tax amounts, regulation years, articles, and citations.
 */
export function redactSensitiveFeedbackText(text: string): { text: string; redacted: boolean } {
  const original = String(text || '');
  if (!original.trim()) return { text: original, redacted: false };

  let out = original;

  // 1. Email address
  out = out.replace(
    /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/g,
    '[email disamarkan]',
  );

  // 2. NOP (18 digits with optional dots/dashes/spaces) — match before 16/15-digit IDs
  out = out.replace(
    /(?<!\d)\d{2}[.\-\s]?\d{2}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{4}[.\-\s]?\d(?!\d)/g,
    '[NOP disamarkan]',
  );

  // 3. Labeled NPWP (15 or 16 digits with optional separators)
  out = out.replace(
    /\b(npwp\b(?:\s*(?:saya|wajib\s+pajak|pribadi))?\s*[:=]?\s*)(?:\d{2}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d[.\-\s]?\d{3}[.\-\s]?\d{3}|\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4})(?!\d)/gi,
    '$1[NPWP disamarkan]',
  );

  // 4. Standard formatted 15-digit NPWP
  out = out.replace(
    /(?<!\d)\d{2}[.\-\s]\d{3}[.\-\s]\d{3}[.\-\s]\d[.\-\s]\d{3}[.\-\s]\d{3}(?!\d)/g,
    '[NPWP disamarkan]',
  );

  // 5. NIK (16 digits with optional separators)
  out = out.replace(
    /(?<!\d)\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}(?!\d)/g,
    '[NIK disamarkan]',
  );

  // 6. Labeled phone number (HP/WA/Telp/Telepon/WhatsApp)
  out = out.replace(
    /\b((?:no\.?\s*(?:hp|wa|telp|telepon)|whatsapp)\s*[:=]?\s*)(?:\+?\d[\d\s\-()]{6,16}\d)(?!\d)/gi,
    '$1[telepon disamarkan]',
  );

  // 7. Unlabeled Indonesia mobile phone (+62/62/0 + 8...)
  out = out.replace(
    /(?<!\d)(?:(?:\+62|62)[\s\-]?|0)8\d(?:[\s\-]?\d){7,12}(?!\d)/g,
    '[telepon disamarkan]',
  );

  return { text: out, redacted: out !== original };
}

function hasMeaningfulTextAfterRedaction(text: string): boolean {
  const withoutMarkers = text.replace(REDACTION_MARKER_RE, ' ');
  const alnum = withoutMarkers.replace(/[^a-zA-Z0-9]+/g, '');
  return alnum.length >= 3;
}

function assertAllowedKeys(
  raw: unknown,
  allowed: Set<string>,
  contextLabel: string,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException(`Payload ${contextLabel} tidak valid.`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new BadRequestException(`Field tidak diizinkan pada ${contextLabel}: ${key}.`);
    }
  }
  return obj;
}

function normalizeTheme(raw: unknown): string {
  const s = String(raw || 'PBB-P2').trim().toUpperCase();
  if (SAFE_THEMES.has(s)) return s;
  return 'PBB-P2';
}

function normalizeAnswerVersion(raw: unknown): { version: string; source: 'client_metadata' | 'unknown' } {
  if (typeof raw !== 'string') return { version: 'unknown', source: 'unknown' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown' || trimmed.length > 48) {
    return { version: 'unknown', source: 'unknown' };
  }
  if (!/^[a-zA-Z0-9._+\- ]{1,48}$/.test(trimmed)) {
    return { version: 'unknown', source: 'unknown' };
  }
  return { version: trimmed, source: 'client_metadata' };
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value || '');
}

function isUndefinedTableError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === '42P01';
}

@Injectable()
export class ChatFeedbackService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
  ) {}

  private getRetentionCutoff(now: Date = new Date()): Date {
    return new Date(now.getTime() - FEEDBACK_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private async assertSchemaReady(queryable: Pick<Pool, 'query'>): Promise<void> {
    try {
      const res = await queryable.query<{ items_tbl: string | null; links_tbl: string | null }>(
        `SELECT to_regclass('public.chat_feedback_items') AS items_tbl,
                to_regclass('public.chat_feedback_links') AS links_tbl`,
      );
      if (!res.rows[0]?.items_tbl || !res.rows[0]?.links_tbl) {
        throw new ServiceUnavailableException(
          'Tabel feedback (migrasi 0016_chat_feedback.sql) belum tersedia. Chat tetap berjalan normal.',
        );
      }
    } catch (err) {
      if (err instanceof ServiceUnavailableException) throw err;
      if (isUndefinedTableError(err)) {
        throw new ServiceUnavailableException(
          'Tabel feedback (migrasi 0016_chat_feedback.sql) belum tersedia. Chat tetap berjalan normal.',
        );
      }
      throw err;
    }
  }

  private async assertActiveAccount(
    queryable: Pick<Pool, 'query'>,
    userId: string,
    requireAdmin: boolean,
    forShare = false,
  ): Promise<{ role: string }> {
    const lockClause = forShare ? ' FOR SHARE' : '';
    const res = await queryable.query<{ role: string; status: string; trashed_at?: string | null }>(
      `SELECT role, status, to_jsonb(users)->>'trashed_at' AS trashed_at
       FROM users
       WHERE id = $1::text::uuid${lockClause}`,
      [userId],
    );
    const row = res.rows[0];
    if (!row || row.status !== 'active' || row.trashed_at) {
      throw new ForbiddenException('Akun tidak aktif atau sedang berada di Trash.');
    }
    if (requireAdmin && !isAdminRole(row.role)) {
      throw new ForbiddenException('Akses pemantauan Evaluasi AI terbatas untuk Administrator aktif.');
    }
    return { role: row.role };
  }

  private async purgeExpired(queryable: Pick<Pool, 'query'>, cutoff: Date): Promise<void> {
    await queryable.query(
      `DELETE FROM chat_feedback_items WHERE clicked_at <= $1`,
      [cutoff.toISOString()],
    );
  }

  private async resolveVerifiedPairFromHistory(
    queryable: Pick<Pool, 'query'>,
    ownerUserId: string,
    roomId: string,
    messageId: string,
    expectedFingerprint?: string,
  ): Promise<{
    questionText: string;
    answerText: string;
    theme: string;
    answerVersion: string;
    answerVersionSource: 'client_metadata' | 'unknown';
    messageContentHash: string;
  }> {
    const histRes = await queryable.query<{ sessions_json: unknown }>(
      `SELECT sessions_json FROM account_history_state WHERE account_id = $1 LIMIT 1`,
      [ownerUserId],
    );
    const rawSessions = histRes.rows[0]?.sessions_json;
    if (!Array.isArray(rawSessions)) {
      throw new ConflictException(
        'Riwayat percakapan belum tersinkronisasi di server. Tunggu sebentar lalu coba lagi.',
      );
    }

    const matchingRooms = rawSessions.filter(
      (s): s is StoredHistorySession =>
        Boolean(s && typeof s === 'object' && String((s as StoredHistorySession).id || '') === roomId),
    );
    if (matchingRooms.length === 0) {
      throw new ConflictException(
        'Ruang percakapan belum tersinkronisasi di server. Coba lagi setelah riwayat tersimpan.',
      );
    }
    if (matchingRooms.length > 1) {
      throw new ConflictException('Identitas ruang percakapan ambigu di riwayat tersimpan.');
    }

    const room = matchingRooms[0];
    const messages = Array.isArray(room.messages) ? (room.messages as StoredHistoryMessage[]) : [];
    const matchingIndices: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m && typeof m === 'object' && String(m.id || '') === messageId) {
        matchingIndices.push(i);
      }
    }
    if (matchingIndices.length === 0) {
      throw new ConflictException(
        'Jawaban belum tersinkronisasi di riwayat server. Tunggu sebentar lalu coba lagi.',
      );
    }
    if (matchingIndices.length > 1) {
      throw new ConflictException('Identitas pesan ambigu di riwayat tersimpan.');
    }

    const msgIdx = matchingIndices[0];
    const assistantMsg = messages[msgIdx];
    if (assistantMsg.role !== 'assistant') {
      throw new BadRequestException('Masukan hanya dapat diberikan untuk jawaban asisten.');
    }
    if (assistantMsg.isStreaming === true || assistantMsg.failed === true) {
      throw new ConflictException('Masukan hanya dapat dikirim untuk jawaban yang sudah selesai.');
    }

    const answerText = typeof assistantMsg.content === 'string' ? assistantMsg.content.trim() : '';
    if (!answerText) {
      throw new ConflictException('Isi jawaban kosong atau belum selesai disimpan.');
    }

    const actualHash = computeMessageFingerprint(answerText);
    if (expectedFingerprint && expectedFingerprint !== actualHash) {
      throw new ConflictException(
        'Isi jawaban telah berubah atau belum cocok dengan riwayat server. Muat ulang lalu coba lagi.',
      );
    }

    // Find immediately preceding user question in the same room
    let questionText = '';
    for (let i = msgIdx - 1; i >= 0; i--) {
      const prev = messages[i];
      if (prev && typeof prev === 'object' && prev.role === 'user' && typeof prev.content === 'string') {
        questionText = prev.content.trim();
        break;
      }
    }
    if (!questionText) {
      throw new ConflictException('Pertanyaan pasangan untuk jawaban ini tidak ditemukan di riwayat.');
    }

    const versionMeta = normalizeAnswerVersion(assistantMsg.appVersion ?? assistantMsg.app_version);

    return {
      questionText,
      answerText,
      theme: normalizeTheme(room.theme),
      answerVersion: versionMeta.version,
      answerVersionSource: versionMeta.source,
      messageContentHash: actualHash,
    };
  }

  private evaluatePairSafety(questionText: string, answerText: string): {
    safeQuestion: string | null;
    safeAnswer: string | null;
    textExcluded: boolean;
    exclusionReason: string | null;
  } {
    if (
      questionText.length > FEEDBACK_MAX_QUESTION_CHARS ||
      answerText.length > FEEDBACK_MAX_ANSWER_CHARS
    ) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: 'too_long',
      };
    }

    // Hard-exclude non-redactable risks detected on original texts before redaction
    const qHardRisk = detectUnredactableFeedbackRisk(questionText);
    if (qHardRisk) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: `question:${qHardRisk}`,
      };
    }
    const aHardRisk = detectUnredactableFeedbackRisk(answerText);
    if (aHardRisk) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: `answer:${aHardRisk}`,
      };
    }

    // Redact clear-boundary identifiers on copies of both texts
    const qRedacted = redactSensitiveFeedbackText(questionText);
    const aRedacted = redactSensitiveFeedbackText(answerText);

    if (
      qRedacted.text.length > FEEDBACK_MAX_QUESTION_CHARS ||
      aRedacted.text.length > FEEDBACK_MAX_ANSWER_CHARS
    ) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: 'too_long',
      };
    }

    // Re-check both redacted texts for any residual sensitive risk
    const qResidualRisk = detectSensitiveFeedbackText(qRedacted.text);
    if (qResidualRisk) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: `question:${qResidualRisk}`,
      };
    }
    const aResidualRisk = detectSensitiveFeedbackText(aRedacted.text);
    if (aResidualRisk) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: `answer:${aResidualRisk}`,
      };
    }

    // Ensure meaningful context remains when redaction occurred
    if (qRedacted.redacted && !hasMeaningfulTextAfterRedaction(qRedacted.text)) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: 'question:no_meaningful_context',
      };
    }
    if (aRedacted.redacted && !hasMeaningfulTextAfterRedaction(aRedacted.text)) {
      return {
        safeQuestion: null,
        safeAnswer: null,
        textExcluded: true,
        exclusionReason: 'answer:no_meaningful_context',
      };
    }

    return {
      safeQuestion: qRedacted.text,
      safeAnswer: aRedacted.text,
      textExcluded: false,
      exclusionReason: null,
    };
  }

  private validateCategoryAndComment(
    vote: FeedbackVote,
    rawCategory: unknown,
    rawComment: unknown,
  ): { category: string | null; comment: string | null } {
    let category: string | null = null;
    if (rawCategory !== undefined && rawCategory !== null && rawCategory !== '') {
      if (typeof rawCategory !== 'string') {
        throw new BadRequestException('Kategori masukan tidak valid.');
      }
      if (vote !== 'down') {
        throw new BadRequestException('Kategori hanya berlaku untuk reaksi kurang membantu (👎).');
      }
      const trimmedCat = rawCategory.trim();
      if (!NEGATIVE_CATEGORY_SET.has(trimmedCat)) {
        throw new BadRequestException('Kategori masukan tidak dikenali.');
      }
      category = trimmedCat;
    }

    let comment: string | null = null;
    if (rawComment !== undefined && rawComment !== null && rawComment !== '') {
      if (typeof rawComment !== 'string') {
        throw new BadRequestException('Komentar masukan tidak valid.');
      }
      const trimmedComment = rawComment.trim();
      if (trimmedComment.length > FEEDBACK_MAX_COMMENT_CHARS) {
        throw new BadRequestException(
          `Komentar maksimal ${FEEDBACK_MAX_COMMENT_CHARS} karakter.`,
        );
      }
      const risk = detectSensitiveFeedbackText(trimmedComment);
      if (risk) {
        throw new BadRequestException(
          'Komentar mengandung informasi sensitif atau format tidak aman. Hapus data pribadi (NIK, NOP, NPWP, kontak, alamat) lalu coba lagi. Penilaian Anda tetap tersimpan.',
        );
      }
      comment = trimmedComment;
    }

    return { category, comment };
  }

  async submitFeedback(
    ownerUserId: string,
    body: unknown,
    now: Date = new Date(),
  ): Promise<FeedbackOwnerSummary> {
    const dto = assertAllowedKeys(body, ALLOWED_CREATE_KEYS, 'masukan');
    const roomId = typeof dto.room_id === 'string' ? dto.room_id.trim() : '';
    const messageId = typeof dto.message_id === 'string' ? dto.message_id.trim() : '';
    const vote = dto.vote;
    const noticeVersion = typeof dto.notice_version === 'string' ? dto.notice_version.trim() : '';
    const fingerprint =
      typeof dto.message_fingerprint === 'string' ? dto.message_fingerprint.trim() : '';

    if (!roomId || roomId.length > 160 || !messageId || messageId.length > 160) {
      throw new BadRequestException('Identitas ruang dan pesan wajib diisi.');
    }
    if (vote !== 'up' && vote !== 'down') {
      throw new BadRequestException('Nilai reaksi harus "up" atau "down".');
    }
    if (noticeVersion !== FEEDBACK_NOTICE_VERSION) {
      throw new BadRequestException(
        `Versi pemberitahuan masukan tidak cocok (diperlukan ${FEEDBACK_NOTICE_VERSION}).`,
      );
    }
    if (!fingerprint || !/^[0-9a-f]{16,64}$/i.test(fingerprint)) {
      throw new BadRequestException('Sidik isi jawaban wajib disertakan untuk verifikasi.');
    }

    const cfg = loadAppConfig();
    const submitAppVersion = cfg.appVersion || 'unknown';
    const cutoff = this.getRetentionCutoff(now);

    return this.withTransaction(async (client) => {
      await this.assertSchemaReady(client);
      const actor = await this.assertActiveAccount(client, ownerUserId, false, true);
      await this.purgeExpired(client, cutoff);

      const origin: FeedbackOrigin = isAdminRole(actor.role) ? 'internal_admin' : 'user';

      // Check existing feedback for (owner_user_id, room_id, message_id)
      const existingRes = await client.query<{
        id: string;
        room_id: string;
        message_id: string;
        vote: FeedbackVote;
        category: string | null;
        comment: string | null;
        text_excluded: boolean;
        text_exclusion_reason: string | null;
        theme: string;
        answer_version: string;
        answer_version_source: string;
        submit_app_version: string;
        notice_version: string;
        revision: number;
        clicked_at: Date;
        updated_at: Date;
      }>(
        `SELECT i.id, l.room_id, l.message_id, i.vote, i.category, i.comment,
                i.text_excluded, i.text_exclusion_reason, i.theme,
                i.answer_version, i.answer_version_source, i.submit_app_version,
                i.notice_version, i.revision, i.clicked_at, i.updated_at
         FROM chat_feedback_links l
         JOIN chat_feedback_items i ON i.id = l.feedback_id
         WHERE l.owner_user_id = $1::text::uuid
           AND l.room_id = $2
           AND l.message_id = $3
           AND i.clicked_at > $4
         FOR UPDATE OF i`,
        [ownerUserId, roomId, messageId, cutoff.toISOString()],
      );

      if (existingRes.rows[0]) {
        const cur = existingRes.rows[0];
        if (cur.vote === vote) {
          // Idempotent retry / double-click: return existing without duplicating
          return {
            id: cur.id,
            room_id: cur.room_id,
            message_id: cur.message_id,
            vote: cur.vote,
            category: cur.category,
            comment: cur.comment,
            text_excluded: cur.text_excluded,
            text_exclusion_reason: cur.text_exclusion_reason,
            theme: cur.theme,
            answer_version: cur.answer_version,
            answer_version_source: cur.answer_version_source,
            submit_app_version: cur.submit_app_version,
            notice_version: cur.notice_version,
            revision: cur.revision,
            clicked_at: toIsoString(cur.clicked_at),
            updated_at: toIsoString(cur.updated_at),
          };
        }

        // Opposite vote on same message: update existing row, clear incompatible category/comment
        const updRes = await client.query<{ revision: number; updated_at: Date }>(
          `UPDATE chat_feedback_items
           SET vote = $1,
               category = NULL,
               comment = NULL,
               revision = revision + 1,
               updated_at = $2
           WHERE id = $3::uuid
           RETURNING revision, updated_at`,
          [vote, now.toISOString(), cur.id],
        );
        return {
          id: cur.id,
          room_id: cur.room_id,
          message_id: cur.message_id,
          vote,
          category: null,
          comment: null,
          text_excluded: cur.text_excluded,
          text_exclusion_reason: cur.text_exclusion_reason,
          theme: cur.theme,
          answer_version: cur.answer_version,
          answer_version_source: cur.answer_version_source,
          submit_app_version: cur.submit_app_version,
          notice_version: cur.notice_version,
          revision: updRes.rows[0].revision,
          clicked_at: toIsoString(cur.clicked_at),
          updated_at: toIsoString(updRes.rows[0].updated_at),
        };
      }

      // First click: verify Q&A pair from owner's server-side account_history_state
      const pair = await this.resolveVerifiedPairFromHistory(
        client,
        ownerUserId,
        roomId,
        messageId,
        fingerprint,
      );
      const safety = this.evaluatePairSafety(pair.questionText, pair.answerText);

      const newId = crypto.randomUUID();
      const clickedIso = now.toISOString();

      await client.query(
        `INSERT INTO chat_feedback_items (
          id, vote, category, comment, question_text, answer_text,
          text_excluded, text_exclusion_reason, theme, origin,
          answer_version, answer_version_source, submit_app_version,
          build_id, corpus_version, notice_version, revision,
          clicked_at, created_at, updated_at
        ) VALUES (
          $1::uuid, $2, NULL, NULL, $3, $4,
          $5, $6, $7, $8,
          $9, $10, $11,
          'unknown', 'unknown', $12, 1,
          $13, $13, $13
        )`,
        [
          newId,
          vote,
          safety.safeQuestion,
          safety.safeAnswer,
          safety.textExcluded,
          safety.exclusionReason,
          pair.theme,
          origin,
          pair.answerVersion,
          pair.answerVersionSource,
          submitAppVersion,
          FEEDBACK_NOTICE_VERSION,
          clickedIso,
        ],
      );

      await client.query(
        `INSERT INTO chat_feedback_links (
          feedback_id, owner_user_id, room_id, message_id, message_content_hash, created_at
        ) VALUES ($1::uuid, $2::text::uuid, $3, $4, $5, $6)`,
        [newId, ownerUserId, roomId, messageId, pair.messageContentHash, clickedIso],
      );

      return {
        id: newId,
        room_id: roomId,
        message_id: messageId,
        vote,
        category: null,
        comment: null,
        text_excluded: safety.textExcluded,
        text_exclusion_reason: safety.exclusionReason,
        theme: pair.theme,
        answer_version: pair.answerVersion,
        answer_version_source: pair.answerVersionSource,
        submit_app_version: submitAppVersion,
        notice_version: FEEDBACK_NOTICE_VERSION,
        revision: 1,
        clicked_at: clickedIso,
        updated_at: clickedIso,
      };
    });
  }

  async updateFeedback(
    ownerUserId: string,
    feedbackId: string,
    body: unknown,
    now: Date = new Date(),
  ): Promise<FeedbackOwnerSummary> {
    if (!UUID_RE.test(feedbackId)) {
      throw new BadRequestException('ID masukan tidak valid.');
    }
    const dto = assertAllowedKeys(body, ALLOWED_UPDATE_KEYS, 'pembaruan masukan');
    const expectedRevision = dto.expected_revision;
    if (
      typeof expectedRevision !== 'number' ||
      !Number.isInteger(expectedRevision) ||
      expectedRevision < 1
    ) {
      throw new BadRequestException('expected_revision wajib berupa bilangan bulat >= 1.');
    }
    if (dto.vote !== undefined && dto.vote !== 'up' && dto.vote !== 'down') {
      throw new BadRequestException('Nilai reaksi harus "up" atau "down".');
    }

    const cutoff = this.getRetentionCutoff(now);

    return this.withTransaction(async (client) => {
      await this.assertSchemaReady(client);
      await this.assertActiveAccount(client, ownerUserId, false, true);
      await this.purgeExpired(client, cutoff);

      const curRes = await client.query<{
        id: string;
        owner_user_id: string;
        room_id: string;
        message_id: string;
        vote: FeedbackVote;
        category: string | null;
        comment: string | null;
        text_excluded: boolean;
        text_exclusion_reason: string | null;
        theme: string;
        answer_version: string;
        answer_version_source: string;
        submit_app_version: string;
        notice_version: string;
        revision: number;
        clicked_at: Date;
        updated_at: Date;
      }>(
        `SELECT i.id, l.owner_user_id, l.room_id, l.message_id, i.vote, i.category, i.comment,
                i.text_excluded, i.text_exclusion_reason, i.theme,
                i.answer_version, i.answer_version_source, i.submit_app_version,
                i.notice_version, i.revision, i.clicked_at, i.updated_at
         FROM chat_feedback_links l
         JOIN chat_feedback_items i ON i.id = l.feedback_id
         WHERE i.id = $1::uuid
           AND l.owner_user_id = $2::text::uuid
           AND i.clicked_at > $3
         FOR UPDATE OF i`,
        [feedbackId, ownerUserId, cutoff.toISOString()],
      );

      const cur = curRes.rows[0];
      if (!cur) {
        throw new NotFoundException('Masukan tidak ditemukan atau sudah ditarik.');
      }
      if (cur.revision !== expectedRevision) {
        throw new ConflictException(
          'Masukan telah diperbarui di tempat lain. Muat ulang status terbaru sebelum mengubah.',
        );
      }

      const nextVote: FeedbackVote = (dto.vote as FeedbackVote | undefined) ?? cur.vote;
      const voteChanged = nextVote !== cur.vote;

      let nextCategory: string | null;
      let nextComment: string | null;

      if (voteChanged && dto.category === undefined && dto.comment === undefined) {
        // Switching vote clears incompatible details from the prior reaction
        nextCategory = null;
        nextComment = null;
      } else {
        const validated = this.validateCategoryAndComment(
          nextVote,
          dto.category !== undefined ? dto.category : voteChanged ? null : cur.category,
          dto.comment !== undefined ? dto.comment : voteChanged ? null : cur.comment,
        );
        nextCategory = validated.category;
        nextComment = validated.comment;
      }

      const updatedIso = now.toISOString();
      const updRes = await client.query<{ revision: number; updated_at: Date }>(
        `UPDATE chat_feedback_items
         SET vote = $1,
             category = $2,
             comment = $3,
             revision = revision + 1,
             updated_at = $4
         WHERE id = $5::uuid
         RETURNING revision, updated_at`,
        [nextVote, nextCategory, nextComment, updatedIso, feedbackId],
      );

      return {
        id: cur.id,
        room_id: cur.room_id,
        message_id: cur.message_id,
        vote: nextVote,
        category: nextCategory,
        comment: nextComment,
        text_excluded: cur.text_excluded,
        text_exclusion_reason: cur.text_exclusion_reason,
        theme: cur.theme,
        answer_version: cur.answer_version,
        answer_version_source: cur.answer_version_source,
        submit_app_version: cur.submit_app_version,
        notice_version: cur.notice_version,
        revision: updRes.rows[0].revision,
        clicked_at: toIsoString(cur.clicked_at),
        updated_at: toIsoString(updRes.rows[0].updated_at),
      };
    });
  }

  async listMyFeedback(
    ownerUserId: string,
    now: Date = new Date(),
  ): Promise<{ items: FeedbackOwnerSummary[]; retention_days: number; notice_version: string }> {
    const cutoff = this.getRetentionCutoff(now);
    await this.assertSchemaReady(this.pool);
    await this.assertActiveAccount(this.pool, ownerUserId, false);
    await this.purgeExpired(this.pool, cutoff);

    const res = await this.pool.query<{
      id: string;
      room_id: string;
      message_id: string;
      vote: FeedbackVote;
      category: string | null;
      comment: string | null;
      text_excluded: boolean;
      text_exclusion_reason: string | null;
      theme: string;
      answer_version: string;
      answer_version_source: string;
      submit_app_version: string;
      notice_version: string;
      revision: number;
      clicked_at: Date;
      updated_at: Date;
    }>(
      `SELECT i.id, l.room_id, l.message_id, i.vote, i.category, i.comment,
              i.text_excluded, i.text_exclusion_reason, i.theme,
              i.answer_version, i.answer_version_source, i.submit_app_version,
              i.notice_version, i.revision, i.clicked_at, i.updated_at
       FROM chat_feedback_links l
       JOIN chat_feedback_items i ON i.id = l.feedback_id
       WHERE l.owner_user_id = $1::text::uuid
         AND i.clicked_at > $2
       ORDER BY i.clicked_at DESC
       LIMIT 200`,
      [ownerUserId, cutoff.toISOString()],
    );

    return {
      items: res.rows.map((r) => ({
        id: r.id,
        room_id: r.room_id,
        message_id: r.message_id,
        vote: r.vote,
        category: r.category,
        comment: r.comment,
        text_excluded: r.text_excluded,
        text_exclusion_reason: r.text_exclusion_reason,
        theme: r.theme,
        answer_version: r.answer_version,
        answer_version_source: r.answer_version_source,
        submit_app_version: r.submit_app_version,
        notice_version: r.notice_version,
        revision: r.revision,
        clicked_at: toIsoString(r.clicked_at),
        updated_at: toIsoString(r.updated_at),
      })),
      retention_days: FEEDBACK_RETENTION_DAYS,
      notice_version: FEEDBACK_NOTICE_VERSION,
    };
  }

  async withdrawFeedback(
    ownerUserId: string,
    feedbackId: string,
    now: Date = new Date(),
  ): Promise<{ withdrawn: true; id: string }> {
    if (!UUID_RE.test(feedbackId)) {
      throw new BadRequestException('ID masukan tidak valid.');
    }
    const cutoff = this.getRetentionCutoff(now);

    return this.withTransaction(async (client) => {
      await this.assertSchemaReady(client);
      await this.assertActiveAccount(client, ownerUserId, false, true);
      await this.purgeExpired(client, cutoff);

      const delRes = await client.query<{ id: string }>(
        `DELETE FROM chat_feedback_items i
         USING chat_feedback_links l
         WHERE l.feedback_id = i.id
           AND i.id = $1::uuid
           AND l.owner_user_id = $2::text::uuid
         RETURNING i.id`,
        [feedbackId, ownerUserId],
      );
      if (!delRes.rows[0]) {
        throw new NotFoundException('Masukan tidak ditemukan atau bukan milik akun ini.');
      }
      return { withdrawn: true, id: delRes.rows[0].id };
    });
  }

  async listAdminFeedback(
    adminUserId: string,
    filters: {
      page?: number;
      pageSize?: number;
      answerVersion?: string;
      theme?: string;
      vote?: string;
      origin?: string;
    },
    now: Date = new Date(),
  ): Promise<AdminFeedbackListResponse> {
    const cutoff = this.getRetentionCutoff(now);
    await this.assertSchemaReady(this.pool);
    await this.assertActiveAccount(this.pool, adminUserId, true);
    await this.purgeExpired(this.pool, cutoff);

    const page = Number.isFinite(filters.page) && (filters.page as number) >= 1
      ? Math.floor(filters.page as number)
      : 1;
    const pageSize =
      Number.isFinite(filters.pageSize) &&
      (filters.pageSize as number) >= 1 &&
      (filters.pageSize as number) <= 100
        ? Math.floor(filters.pageSize as number)
        : 20;

    const whereParts: string[] = ['clicked_at > $1'];
    const params: unknown[] = [cutoff.toISOString()];

    if (filters.answerVersion && filters.answerVersion.trim()) {
      params.push(filters.answerVersion.trim());
      whereParts.push(`answer_version = $${params.length}`);
    }
    if (filters.theme && filters.theme.trim()) {
      params.push(filters.theme.trim().toUpperCase());
      whereParts.push(`theme = $${params.length}`);
    }
    if (filters.vote === 'up' || filters.vote === 'down') {
      params.push(filters.vote);
      whereParts.push(`vote = $${params.length}`);
    }
    if (filters.origin === 'user' || filters.origin === 'internal_admin') {
      params.push(filters.origin);
      whereParts.push(`origin = $${params.length}`);
    }

    const whereSql = whereParts.join(' AND ');

    // 1. Summary computed across ALL matching filtered rows BEFORE pagination
    const summaryRes = await this.pool.query<{
      vote: FeedbackVote;
      origin: FeedbackOrigin;
      category: string | null;
      cnt: string;
    }>(
      `SELECT vote, origin, category, COUNT(*)::text AS cnt
       FROM chat_feedback_items
       WHERE ${whereSql}
       GROUP BY vote, origin, category`,
      params,
    );

    let totalCount = 0;
    let upCount = 0;
    let downCount = 0;
    let userOriginCount = 0;
    let internalOriginCount = 0;
    let uncategorizedNegativeCount = 0;
    const negCategoryCounts = new Map<string, number>(
      FEEDBACK_NEGATIVE_CATEGORIES.map((c) => [c, 0]),
    );

    for (const row of summaryRes.rows) {
      const n = Number(row.cnt) || 0;
      totalCount += n;
      if (row.vote === 'up') upCount += n;
      if (row.vote === 'down') {
        downCount += n;
        if (row.category && negCategoryCounts.has(row.category)) {
          negCategoryCounts.set(row.category, (negCategoryCounts.get(row.category) || 0) + n);
        } else {
          uncategorizedNegativeCount += n;
        }
      }
      if (row.origin === 'internal_admin') internalOriginCount += n;
      else userOriginCount += n;
    }

    const upPercent = totalCount > 0 ? Math.round((upCount / totalCount) * 1000) / 10 : 0;
    const downPercent = totalCount > 0 ? Math.round((downCount / totalCount) * 1000) / 10 : 0;

    // 2. Paginated items (newest first, ZERO private user/room/message IDs)
    const offset = (page - 1) * pageSize;
    const pageParams = [...params, pageSize, offset];
    const itemsRes = await this.pool.query<{
      id: string;
      clicked_at: Date;
      updated_at: Date;
      theme: string;
      answer_version: string;
      answer_version_source: string;
      submit_app_version: string;
      origin: FeedbackOrigin;
      vote: FeedbackVote;
      category: string | null;
      comment: string | null;
      text_excluded: boolean;
      text_exclusion_reason: string | null;
      question_text: string | null;
    }>(
      `SELECT id, clicked_at, updated_at, theme, answer_version, answer_version_source,
              submit_app_version, origin, vote, category, comment,
              text_excluded, text_exclusion_reason, question_text
       FROM chat_feedback_items
       WHERE ${whereSql}
       ORDER BY clicked_at DESC, id DESC
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams,
    );

    // 3. Available filter facets across all non-expired items
    const facetsRes = await this.pool.query<{ answer_version: string; theme: string }>(
      `SELECT DISTINCT answer_version, theme
       FROM chat_feedback_items
       WHERE clicked_at > $1`,
      [cutoff.toISOString()],
    );
    const availableVersions = Array.from(
      new Set(facetsRes.rows.map((r) => r.answer_version).filter(Boolean)),
    ).sort();
    const availableThemes = Array.from(
      new Set(facetsRes.rows.map((r) => r.theme).filter(Boolean)),
    ).sort();

    return {
      items: itemsRes.rows.map((r) => ({
        id: r.id,
        clicked_at: toIsoString(r.clicked_at),
        updated_at: toIsoString(r.updated_at),
        theme: r.theme,
        answer_version: r.answer_version,
        answer_version_source: r.answer_version_source,
        submit_app_version: r.submit_app_version,
        origin: r.origin,
        vote: r.vote,
        category: r.category,
        has_comment: Boolean(r.comment && r.comment.trim()),
        text_excluded: r.text_excluded,
        text_exclusion_reason: r.text_exclusion_reason,
        question_snippet:
          !r.text_excluded && r.question_text
            ? r.question_text.length > 140
              ? `${r.question_text.slice(0, 140).trimEnd()}…`
              : r.question_text
            : null,
      })),
      page,
      page_size: pageSize,
      total_count: totalCount,
      total_pages: totalCount > 0 ? Math.ceil(totalCount / pageSize) : 0,
      summary: {
        total_count: totalCount,
        up_count: upCount,
        up_percent: upPercent,
        down_count: downCount,
        down_percent: downPercent,
        origin_counts: {
          user: userOriginCount,
          internal_admin: internalOriginCount,
        },
        negative_categories: FEEDBACK_NEGATIVE_CATEGORIES.map((category) => ({
          category,
          count: negCategoryCounts.get(category) || 0,
        })),
        uncategorized_negative_count: uncategorizedNegativeCount,
      },
      available_versions: availableVersions,
      available_themes: availableThemes,
      retention_days: FEEDBACK_RETENTION_DAYS,
    };
  }

  async getAdminFeedbackDetail(
    adminUserId: string,
    feedbackId: string,
    now: Date = new Date(),
  ): Promise<AdminFeedbackDetail> {
    if (!UUID_RE.test(feedbackId)) {
      throw new BadRequestException('ID masukan tidak valid.');
    }
    const cutoff = this.getRetentionCutoff(now);
    await this.assertSchemaReady(this.pool);
    await this.assertActiveAccount(this.pool, adminUserId, true);
    await this.purgeExpired(this.pool, cutoff);

    const res = await this.pool.query<{
      id: string;
      clicked_at: Date;
      updated_at: Date;
      theme: string;
      answer_version: string;
      answer_version_source: string;
      submit_app_version: string;
      build_id: string;
      corpus_version: string;
      notice_version: string;
      origin: FeedbackOrigin;
      vote: FeedbackVote;
      category: string | null;
      comment: string | null;
      question_text: string | null;
      answer_text: string | null;
      text_excluded: boolean;
      text_exclusion_reason: string | null;
    }>(
      `SELECT id, clicked_at, updated_at, theme, answer_version, answer_version_source,
              submit_app_version, build_id, corpus_version, notice_version,
              origin, vote, category, comment, question_text, answer_text,
              text_excluded, text_exclusion_reason
       FROM chat_feedback_items
       WHERE id = $1::uuid
         AND clicked_at > $2
       LIMIT 1`,
      [feedbackId, cutoff.toISOString()],
    );

    const r = res.rows[0];
    if (!r) {
      throw new NotFoundException('Detail masukan tidak ditemukan atau sudah melewati masa retensi.');
    }

    return {
      id: r.id,
      clicked_at: toIsoString(r.clicked_at),
      updated_at: toIsoString(r.updated_at),
      theme: r.theme,
      answer_version: r.answer_version,
      answer_version_source: r.answer_version_source,
      submit_app_version: r.submit_app_version,
      build_id: r.build_id,
      corpus_version: r.corpus_version,
      notice_version: r.notice_version,
      origin: r.origin,
      vote: r.vote,
      category: r.category,
      comment: r.comment,
      question_text: r.text_excluded ? null : r.question_text,
      answer_text: r.text_excluded ? null : r.answer_text,
      text_excluded: r.text_excluded,
      text_exclusion_reason: r.text_exclusion_reason,
    };
  }
}
