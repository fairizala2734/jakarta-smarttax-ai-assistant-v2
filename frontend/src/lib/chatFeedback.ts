import { apiFetch, ApiRequestLimitError } from '@/lib/api';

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

export interface ChatFeedbackRecord {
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

export function feedbackKey(roomId: string, messageId: string): string {
  return `${roomId}::${messageId}`;
}

export function extractAppVersionFromHealth(health: unknown): string | null {
  if (!health || typeof health !== 'object') return null;
  const raw = (health as { app_version?: unknown }).app_version;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || null;
}

/**
 * Client-side privacy & safety pre-check mirroring backend rules.
 * Returns a machine reason if risky, or null if safe.
 */
export function detectSensitiveFeedbackText(text: string): string | null {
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
    /(?<!\d)\d{2}[.\-\s]?\d{2}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{3}[.\-\s]?\d{4}[.\-\s]?\d(?!\d)/.test(
      raw,
    )
  ) {
    return 'nop_detected';
  }

  if (
    /(?<!\d)\d{2}[.\-\s]\d{3}[.\-\s]\d{3}[.\-\s]\d[.\-\s]\d{3}[.\-\s]\d{3}(?!\d)/.test(raw) ||
    /\bnpwp\b[^\n]{0,18}\d{9,16}/i.test(raw)
  ) {
    return 'npwp_detected';
  }

  if (
    /(?<!\d)\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}[.\-\s]?\d{4}(?!\d)/.test(raw) ||
    /\b(?:nik|no\.?\s*ktp|nomor\s+ktp)\b[^\n]{0,18}\d{8,16}/i.test(raw)
  ) {
    return 'nik_detected';
  }

  if (/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/.test(raw)) {
    return 'email_detected';
  }

  if (
    /(?<!\d)(?:\+62|62|0)8\d[\d\s\-]{7,13}(?!\d)/.test(raw) ||
    /\b(?:no\.?\s*(?:hp|wa|telp|telepon)|whatsapp)\b[^\n]{0,16}\d{7,14}/i.test(raw)
  ) {
    return 'phone_detected';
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
 * Pure-JS SHA-256 fallback (for non-secure HTTP contexts where crypto.subtle may be absent),
 * returning the same 32-char lowercase hex prefix as backend computeMessageFingerprint().
 */
function sha256HexFallback(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
      const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map((v) => v.toString(16).padStart(8, '0')).join('').slice(0, 32);
}

export async function computeMessageFingerprint(content: string): Promise<string> {
  const normalized = String(content || '').trim();
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const data = new TextEncoder().encode(normalized);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 32);
    } catch {
      // Fallback below
    }
  }
  return sha256HexFallback(normalized);
}

async function parseJsonError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string | string[] };
    if (Array.isArray(body?.message) && body.message[0]) return String(body.message[0]);
    if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim();
  } catch {
    // ignore
  }
  return fallback;
}

export class ChatFeedbackApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ChatFeedbackApiError';
    this.status = status;
  }
}

export async function submitChatFeedback(input: {
  roomId: string;
  messageId: string;
  vote: FeedbackVote;
  answerContent: string;
  noticeVersion?: string;
}): Promise<ChatFeedbackRecord> {
  const fingerprint = await computeMessageFingerprint(input.answerContent);
  try {
    const res = await apiFetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        room_id: input.roomId,
        message_id: input.messageId,
        vote: input.vote,
        notice_version: input.noticeVersion || FEEDBACK_NOTICE_VERSION,
        message_fingerprint: fingerprint,
      }),
    });
    if (!res.ok) {
      const msg = await parseJsonError(res, 'Gagal menyimpan masukan.');
      throw new ChatFeedbackApiError(res.status, msg);
    }
    return (await res.json()) as ChatFeedbackRecord;
  } catch (err) {
    if (err instanceof ApiRequestLimitError) {
      throw new ChatFeedbackApiError(429, err.message);
    }
    throw err;
  }
}

export async function updateChatFeedback(
  feedbackId: string,
  input: {
    expectedRevision: number;
    vote?: FeedbackVote;
    category?: string | null;
    comment?: string | null;
  },
): Promise<ChatFeedbackRecord> {
  const payload: Record<string, unknown> = {
    expected_revision: input.expectedRevision,
  };
  if (input.vote !== undefined) payload.vote = input.vote;
  if (input.category !== undefined) payload.category = input.category;
  if (input.comment !== undefined) payload.comment = input.comment;

  try {
    const res = await apiFetch(`/api/feedback/${encodeURIComponent(feedbackId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const msg = await parseJsonError(res, 'Gagal memperbarui detail masukan.');
      throw new ChatFeedbackApiError(res.status, msg);
    }
    return (await res.json()) as ChatFeedbackRecord;
  } catch (err) {
    if (err instanceof ApiRequestLimitError) {
      throw new ChatFeedbackApiError(429, err.message);
    }
    throw err;
  }
}

export async function listMyFeedback(): Promise<{
  items: ChatFeedbackRecord[];
  retention_days: number;
  notice_version: string;
}> {
  const res = await apiFetch('/api/feedback/mine', { method: 'GET' });
  if (!res.ok) {
    const msg = await parseJsonError(res, 'Gagal memuat daftar masukan Anda.');
    throw new ChatFeedbackApiError(res.status, msg);
  }
  return (await res.json()) as {
    items: ChatFeedbackRecord[];
    retention_days: number;
    notice_version: string;
  };
}

export async function withdrawChatFeedback(feedbackId: string): Promise<{ withdrawn: true; id: string }> {
  try {
    const res = await apiFetch(`/api/feedback/${encodeURIComponent(feedbackId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const msg = await parseJsonError(res, 'Gagal menarik masukan.');
      throw new ChatFeedbackApiError(res.status, msg);
    }
    return (await res.json()) as { withdrawn: true; id: string };
  } catch (err) {
    if (err instanceof ApiRequestLimitError) {
      throw new ChatFeedbackApiError(429, err.message);
    }
    throw err;
  }
}

export async function listAdminFeedback(params?: {
  page?: number;
  pageSize?: number;
  answerVersion?: string;
  theme?: string;
  vote?: '' | FeedbackVote;
  origin?: '' | FeedbackOrigin;
}): Promise<AdminFeedbackListResponse> {
  const qs = new URLSearchParams();
  if (params?.page) qs.set('page', String(params.page));
  if (params?.pageSize) qs.set('page_size', String(params.pageSize));
  if (params?.answerVersion) qs.set('answer_version', params.answerVersion);
  if (params?.theme) qs.set('theme', params.theme);
  if (params?.vote) qs.set('vote', params.vote);
  if (params?.origin) qs.set('origin', params.origin);
  const queryStr = qs.toString();
  const res = await apiFetch(`/api/admin/feedback${queryStr ? `?${queryStr}` : ''}`, {
    method: 'GET',
  });
  if (!res.ok) {
    const msg = await parseJsonError(res, 'Gagal memuat data pemantauan feedback.');
    throw new ChatFeedbackApiError(res.status, msg);
  }
  return (await res.json()) as AdminFeedbackListResponse;
}

export async function getAdminFeedbackDetail(feedbackId: string): Promise<AdminFeedbackDetail> {
  const res = await apiFetch(`/api/admin/feedback/${encodeURIComponent(feedbackId)}`, {
    method: 'GET',
  });
  if (!res.ok) {
    const msg = await parseJsonError(res, 'Gagal memuat detail masukan.');
    throw new ChatFeedbackApiError(res.status, msg);
  }
  return (await res.json()) as AdminFeedbackDetail;
}

/**
 * Serializes mutations per response so rapid clicks, detail saves, and withdrawals
 * never race or revive a withdrawn feedback via a late server response.
 */
export function createFeedbackMutationQueue() {
  let chain: Promise<unknown> = Promise.resolve();
  let epoch = 0;

  return {
    getEpoch: () => epoch,
    bumpEpoch: () => {
      epoch += 1;
      return epoch;
    },
    enqueue: <T>(task: (runEpoch: number) => Promise<T>): Promise<T> => {
      const capturedEpoch = epoch;
      const next = chain.then(
        () => task(capturedEpoch),
        () => task(capturedEpoch),
      );
      chain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}
