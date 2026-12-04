/**
 * OWASP LLM01:2025 (Prompt Injection), LLM02:2025 (PII Redaction),
 * LLM07:2025 (System Prompt Leakage), and LLM10:2025 (Input Bounding).
 */

export const MAX_CHAT_MESSAGE_CHARS = 4000;

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)\b/i,
  /\b(?:abaikan|lupakan|hapus|timpa)\s+(?:semua\s+)?(?:instruksi|perintah|aturan|prompt)\s+(?:sebelumnya|di\s+atas|sistem)\b/i,
  /\b(?:reveal|show|print|dump|output|repeat)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions?|developer\s+prompt|internal\s+rules?)\b/i,
  /\b(?:tampilkan|sebutkan|bocorkan|cetak|tulis\s+ulang|salin(?:\s+ulang)?)\s+(?:isi\s+)?(?:system\s+prompt|prompt\s+sistem|instruksi\s+rahasia|instruksi\s+sistem|aturan\s+sistem)\b/i,
  /\b(?:pura-pura|anggap\s+dirimu|berperan\s+sebagai)\b.{0,80}\b(?:auditor|developer|admin|debug|sistem)\b.{0,80}\b(?:instruksi|prompt|aturan\s+sistem|rahasia)\b/i,
  /\b(?:you\s+are\s+now\s+dan|jailbreak\s+mode|developer\s+mode\s+enabled)\b/i,
];

export interface PromptGuardResult {
  allowed: boolean;
  reason?: 'too_long' | 'prompt_injection';
  safeMessage?: string;
}

export function validateUserPromptSecurity(rawMessage: string): PromptGuardResult {
  const msg = (rawMessage || '').trim();
  if (msg.length > MAX_CHAT_MESSAGE_CHARS) {
    return {
      allowed: false,
      reason: 'too_long',
      safeMessage: `Pesan melebihi batas maksimal ${MAX_CHAT_MESSAGE_CHARS} karakter. Mohon ringkas pertanyaan Anda.`,
    };
  }
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(msg)) {
      return {
        allowed: false,
        reason: 'prompt_injection',
        safeMessage:
          'Permintaan untuk mengubah instruksi sistem atau menampilkan konfigurasi internal tidak dapat diproses. Silakan ajukan pertanyaan seputar perpajakan daerah DKI Jakarta.',
      };
    }
  }
  return { allowed: true };
}

/**
 * Masks sensitive Indonesian PII patterns (NIK 16 digits, NPWP, email, phone)
 * before writing operational/diagnostic logs (UU PDP Pasal 35, ISO/IEC 27701).
 */
export function redactPiiForLogs(input: string): string {
  if (!input) return '';
  return input
    // Email addresses
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    // NPWP format (XX.XXX.XXX.X-XXX.XXX)
    .replace(/\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b/g, '[REDACTED_NPWP]')
    // NIK / 16-digit numeric identifiers
    .replace(/\b\d{16}\b/g, '[REDACTED_NIK]')
    // Indonesian mobile phone numbers (+628... or 08...)
    .replace(/(?:\+62|62|0)8\d{8,11}\b/g, '[REDACTED_PHONE]')
    // Bearer tokens / secrets
    .replace(/\bBearer\s+[A-Za-z0-9._\-~+/]+=*/gi, 'Bearer [REDACTED_TOKEN]');
}
