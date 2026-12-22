const USERNAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

export function validateUsername(
  raw: string,
): { ok: true; value: string; normalized: string } | { ok: false; message: string } {
  const value = String(raw || '').trim();
  if (!value) return { ok: false, message: 'Username wajib diisi.' };
  if (value.includes('@')) {
    return { ok: false, message: 'Username tidak boleh mengandung karakter @.' };
  }
  if (!USERNAME_REGEX.test(value)) {
    return {
      ok: false,
      message: 'Username harus 3–32 karakter (huruf, angka, titik, garis bawah, atau tanda hubung).',
    };
  }
  return { ok: true, value, normalized: value.toLowerCase() };
}

export function validateEmail(
  raw: string,
): { ok: true; value: string; normalized: string } | { ok: false; message: string } {
  const value = String(raw || '').trim();
  if (!value || value.length > 254 || !EMAIL_REGEX.test(value)) {
    return { ok: false, message: 'Format email tidak valid.' };
  }
  return { ok: true, value, normalized: value.toLowerCase() };
}

export function validateDisplayName(
  raw: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const value = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (value.length < 2 || value.length > 100) {
    return { ok: false, message: 'Nama lengkap harus 2–100 karakter.' };
  }
  return { ok: true, value };
}

export function validateUnitKerjaInput(
  raw: string | null | undefined,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const cleaned = String(raw)
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return { ok: true, value: null };
  if (cleaned.length > 120) {
    return { ok: false, message: 'Unit kerja maksimal 120 karakter.' };
  }
  return { ok: true, value: cleaned };
}
