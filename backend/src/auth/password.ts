import * as crypto from 'node:crypto';

/**
 * Narrow local type definition for Node's native `crypto.argon2` (Node 24.7+),
 * kept compatible with `@types/node` v22 without adding external dependencies.
 */
interface NodeArgon2Parameters {
  message: string | Buffer;
  nonce: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
}

type NodeArgon2Fn = (
  algorithm: 'argon2d' | 'argon2i' | 'argon2id',
  parameters: NodeArgon2Parameters,
  callback: (err: Error | null, derivedKey: Buffer) => void,
) => void;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/** Counts Unicode code points consistently between frontend and backend without trimming. */
export function countUnicodeChars(value: string): number {
  return [...value].length;
}

/** OWASP / NIST compliant Argon2id defaults: 19 MiB (19456 KiB), 2 passes, parallelism 1, 32-byte tag. */
export const ARGON2ID_DEFAULTS = {
  version: 19,
  memoryKiB: 19456,
  passes: 2,
  parallelism: 1,
  tagLength: 32,
  saltLength: 16,
} as const;

export class Argon2UnavailableError extends Error {
  constructor() {
    super(
      'Mode akun lokal membutuhkan dukungan crypto.argon2 (Node.js 24.7+). Hashing tidak akan dilemahkan.',
    );
    this.name = 'Argon2UnavailableError';
  }
}

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PasswordPolicyError';
  }
}

function getNativeArgon2(): NodeArgon2Fn | null {
  const candidate = (crypto as unknown as { argon2?: NodeArgon2Fn }).argon2;
  return typeof candidate === 'function' ? candidate : null;
}

export function isArgon2Available(): boolean {
  return getNativeArgon2() !== null;
}

/**
 * Bounded concurrency semaphore for Argon2id operations so concurrent login/register
 * attempts cannot exhaust server memory/CPU.
 */
const MAX_CONCURRENT_ARGON2 = 4;
let activeArgon2Ops = 0;
const argon2WaitQueue: Array<() => void> = [];

async function withArgon2Slot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeArgon2Ops >= MAX_CONCURRENT_ARGON2) {
    await new Promise<void>((resolve) => {
      argon2WaitQueue.push(resolve);
    });
  }
  activeArgon2Ops += 1;
  try {
    return await fn();
  } finally {
    activeArgon2Ops -= 1;
    const next = argon2WaitQueue.shift();
    if (next) next();
  }
}

/**
 * Validates passphrase/password policy for local/LAN testing (8–128 Unicode characters,
 * no truncation, no silent whitespace trimming, supports passphrases & password managers).
 * Note: minimum 8 is intentionally scoped for local/LAN pilot testing (not NIST single-factor public policy).
 */
export function validatePasswordPolicy(password: string): { ok: true } | { ok: false; message: string } {
  if (typeof password !== 'string') {
    return { ok: false, message: 'Kata sandi wajib diisi.' };
  }
  const charCount = countUnicodeChars(password);
  if (charCount < PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      message: `Kata sandi minimal ${PASSWORD_MIN_LENGTH} karakter (frasa sandi diperbolehkan).`,
    };
  }
  if (charCount > PASSWORD_MAX_LENGTH) {
    return {
      ok: false,
      message: `Kata sandi maksimal ${PASSWORD_MAX_LENGTH} karakter.`,
    };
  }
  if (/[\u0000-\u001F\u007F]/.test(password)) {
    return {
      ok: false,
      message: 'Kata sandi tidak boleh mengandung karakter kontrol.',
    };
  }
  return { ok: true };
}

function runArgon2id(
  password: string,
  salt: Buffer,
  memoryKiB: number,
  passes: number,
  parallelism: number,
  tagLength: number,
): Promise<Buffer> {
  const argon2Fn = getNativeArgon2();
  if (!argon2Fn) {
    return Promise.reject(new Argon2UnavailableError());
  }
  return withArgon2Slot(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        argon2Fn(
          'argon2id',
          {
            message: password,
            nonce: salt,
            memory: memoryKiB,
            passes,
            parallelism,
            tagLength,
          },
          (err, derivedKey) => {
            if (err) {
              reject(err);
            } else {
              resolve(derivedKey);
            }
          },
        );
      }),
  );
}

/**
 * Hashes a password with Argon2id using a unique random 16-byte salt and versioned PHC-style string.
 */
export async function hashPassword(password: string): Promise<string> {
  const policy = validatePasswordPolicy(password);
  if (!policy.ok) {
    throw new PasswordPolicyError(policy.message);
  }
  const salt = crypto.randomBytes(ARGON2ID_DEFAULTS.saltLength);
  const derived = await runArgon2id(
    password,
    salt,
    ARGON2ID_DEFAULTS.memoryKiB,
    ARGON2ID_DEFAULTS.passes,
    ARGON2ID_DEFAULTS.parallelism,
    ARGON2ID_DEFAULTS.tagLength,
  );
  return `$argon2id$v=${ARGON2ID_DEFAULTS.version}$m=${ARGON2ID_DEFAULTS.memoryKiB},t=${ARGON2ID_DEFAULTS.passes},p=${ARGON2ID_DEFAULTS.parallelism}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * Verifies a plaintext password against a stored Argon2id hash using constant-time comparison.
 */
export async function verifyPassword(password: string, storedHash: string | null | undefined): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash) {
    return false;
  }
  if (countUnicodeChars(password) > PASSWORD_MAX_LENGTH) {
    return false;
  }
  const parts = storedHash.split('$');
  // Expected: ['', 'argon2id', 'v=19', 'm=19456,t=2,p=1', '<salt_b64>', '<hash_b64>']
  if (parts.length !== 6 || parts[1] !== 'argon2id') {
    return false;
  }
  const paramMap = new Map<string, number>();
  for (const kv of parts[3].split(',')) {
    const [k, v] = kv.split('=');
    const num = Number(v);
    if (k && Number.isInteger(num) && num > 0) {
      paramMap.set(k, num);
    }
  }
  const memoryKiB = paramMap.get('m');
  const passes = paramMap.get('t');
  const parallelism = paramMap.get('p');
  if (!memoryKiB || !passes || !parallelism) {
    return false;
  }
  // Guard against absurd stored parameters
  if (memoryKiB < 19456 || memoryKiB > 262144 || passes < 2 || passes > 10 || parallelism > 8) {
    return false;
  }

  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4], 'base64');
    expected = Buffer.from(parts[5], 'base64');
  } catch {
    return false;
  }
  if (salt.length < 8 || expected.length < 16) {
    return false;
  }

  const actual = await runArgon2id(password, salt, memoryKiB, passes, parallelism, expected.length);
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

/** Generates a cryptographically strong opaque token (base64url). */
export function generateOpaqueToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

/** Computes a SHA-256 hex digest of an opaque token for database storage (never store raw tokens). */
export function hashOpaqueToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/** Constant-time string equality for CSRF token verification. */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Derives a deterministic session-bound CSRF token from the server-only session token hash
 * and session ID. Safe to re-issue on GET /api/auth/session after page reload or in new tabs
 * without invalidating other active tabs of the same session.
 */
export function deriveSessionCsrfToken(sessionId: string, tokenHash: string): string {
  return crypto
    .createHmac('sha256', tokenHash)
    .update(`jst-csrf:${sessionId}`, 'utf8')
    .digest('base64url');
}
