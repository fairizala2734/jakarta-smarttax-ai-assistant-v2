/**
 * 1-to-1 port of v1 Lite engagement.py + tax_navigation.py.
 */

import { normalizeLegalQuery } from '../retrieval/legal-parser';

export const TAX_CODES = new Set(['PBB-P2', 'PBJT', 'BPHTB', 'REKLAME', 'PAT']);

export const TAX_THEME_NAMES: Record<string, string> = {
  'PBB-P2': 'PBB-P2 (Pajak Bumi dan Bangunan Perdesaan dan Perkotaan)',
  PBJT: 'PBJT (Pajak Barang dan Jasa Tertentu)',
  BPHTB: 'BPHTB (Bea Perolehan Hak atas Tanah dan Bangunan)',
  REKLAME: 'Pajak Reklame',
  PAT: 'PAT (Pajak Air Tanah)',
};

const TAX_NAME_PATTERNS: Record<string, RegExp> = {
  'PBB-P2': /\bpbb(?:[ -]?p2)?\b|pajak\s+bumi\s+dan\s+bangunan/i,
  PBJT: /\bpbjt\b|pajak\s+(?:barang\s+dan\s+jasa\s+tertentu|restoran|hotel|parkir|hiburan|listrik|makanan)/i,
  BPHTB: /\bbphtb\b|bea\s+perolehan\s+hak\s+atas\s+tanah/i,
  REKLAME: /\breklame\b/i,
  PAT: /\bpat\b|\bair\s+tanah\b/i,
};

/**
 * Exact port of engagement.py fast_route(question).
 * Only complete, unambiguous social messages may bypass semantic classification.
 */
export function fastRoute(question: string): { kind: 'social'; answer: string } | null {
  const text = question.toLowerCase().replace(/\s+/g, ' ').trim();
  const clean = text
    .replace(/[.!?,;…]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;

  const greeting =
    '(?:h+a+l+o+|h+e+l+o+|h+a+i+|h+i+|selamat (?:pagi|siang|sore|malam)|pagi|siang|sore|malam|assalamualaikum|assalamu[’\']alaikum|ass wr wb|ass|permisi|punten|cek(?: 123)?|tes(?: 123)?|test(?: 123)?|ping|p)';
  const address = '(?: jst| kak| pak| bu| min| admin| bang| mas| mbak)?';

  if (new RegExp(`^(?:${greeting}${address})(?: ${greeting}${address})*$`).test(clean)) {
    return { kind: 'social', answer: 'Halo! Ada yang bisa saya bantu?' };
  }
  if (
    new RegExp(
      `^(?:(?:oke|ok|siap|baik|sip|mantap|keren)${address}(?: (?:oke|ok|siap|baik|sip|mantap|keren)${address})* )?(?:terima kasih|terimakasih|makasih|trims|thanks|thank you|thx)(?: banyak)?(?: ya| kak| min| admin| pak| bu| mas| mbak| bang| infonya| jawabannya| penjelasannya| bantuannya| sangat membantu| membantu banget)*${address}$`,
    ).test(clean)
  ) {
    return { kind: 'social', answer: 'Sama-sama!' };
  }
  if (
    new RegExp(
      `^(?:(?:oke|ok|siap|baik|sip|mantap)${address}(?: (?:oke|ok|siap|baik|sip|mantap)${address})*)(?: (?:sangat membantu|membantu banget|jelas|paham|mengerti|terima kasih|makasih|ya|infonya|penjelasannya))*${address}$`,
    ).test(clean)
  ) {
    return { kind: 'social', answer: 'Baik, saya siap membantu jika diperlukan.' };
  }
  // Any short closing/thank-you message (<= 14 words) with no question mark and no tax/legal query terms
  const words = clean.split(' ');
  const hasTaxOrQuestionCue =
    question.includes('?') ||
    /\b(?:pbb|pbjt|bphtb|reklame|pat|pajak|njop|njoptkp|njkp|tarif|pasal|ayat|perda|pergub|kepgub|uu|hkpd|pp|pmk|sppt|spop|denda|sanksi|hitung|itung|simulasi|syarat|prosedur|cara|berapa|bagaimana|apa)\b/i.test(
      clean,
    );
  if (
    !hasTaxOrQuestionCue &&
    words.length <= 14 &&
    /\b(?:terima kasih|terimakasih|makasih|trims|thanks|thank you|thx|sangat membantu|membantu banget)\b/i.test(
      clean,
    )
  ) {
    return { kind: 'social', answer: 'Sama-sama!' };
  }
  return null;
}

/** Exact port of tax_navigation.py explicit_other_tax(question, current). */
export function explicitOtherTax(question: string, current: string): string | null {
  const matches = Object.entries(TAX_NAME_PATTERNS)
    .filter(([, re]) => re.test(question))
    .map(([code]) => code);
  return matches.length === 1 && matches[0] !== current ? matches[0] : null;
}

/** Exact port of tax_navigation.py validated_destinations(values, confidence, current). */
export function validatedDestinations(
  values: unknown,
  confidence: string | undefined,
  current: string,
): string[] {
  if (confidence !== 'high' || !Array.isArray(values)) return [];
  const result: string[] = [];
  for (const v of values) {
    if (
      typeof v === 'string' &&
      TAX_CODES.has(v) &&
      v !== current &&
      !result.includes(v)
    ) {
      result.push(v);
    }
    if (result.length === 2) break;
  }
  return result;
}

const DOC_REF_RE =
  /\b(?:(?:uu|undang[ -]undang)\s+hkpd|(?:peraturan\s+daerah|peraturan\s+gubernur|keputusan\s+gubernur|keputusan\s+kepala\s+(?:badan\s+pendapatan\s+daerah|bapenda|badan)|kepkaban|peraturan\s+menteri\s+keuangan|peraturan\s+pemerintah|undang[ -]undang|perda|pergub|kepgub|kepbapenda|pmk|pp|uu)(?:\s+(?:provinsi\s+)?dki(?:\s+jakarta)?)?\s+(?:no\.?|nomor)?\s*\d+\s*(?:\/|tahun\s+)\d{4})\b/i;

export function hasRequestedDocument(query: string): boolean {
  return DOC_REF_RE.test(normalizeLegalQuery(query || ''));
}

/** Exact port of ollama_service.py lines 692-702 (is_opening_intent & factual_cue). */
export function isMustGroundQuery(query: string, otherTax: string | null): boolean {
  if (otherTax) return false;
  const isOpeningIntent =
    /\b(?:mau|ingin|pengen|hendak)\s+(?:nanya(?:-nanya)?|tanya(?:-nanya)?|konsultasi|bertanya)\b/i.test(
      query,
    ) &&
    !query.includes('?') &&
    !hasRequestedDocument(query);

  const factualCue =
    !isOpeningIntent &&
    /\b(?:sebut(?:in|kan)|jelas(?:in|kan)|apa\s+(?:itu|saja|yang\s+dimaksud)|itu\s+apa|berdasarkan\s+apa|pengertian|definisi|maksud\s+dari|dokumen\s+apa|wajib\s+disiapkan|berkas|berapa|tarif|pasal|ayat|objek(?:\s+khusus|\s+pajak)?|subjek\s+pajak|wajib\s+pajak|njop\w*|sppt|nop\b|denda|sanksi|pengurangan|pembebasan|keringanan|syarat|persyaratan|kriteria|prosedur|tata\s+cara|dasar\s+hukum|perhitungan|rumus|lampiran)\b/i.test(
      query,
    );

  return hasRequestedDocument(query) || factualCue;
}

export function buildV1RouterSystemPrompt(theme: string): string {
  const themeLabel = TAX_THEME_NAMES[theme] || theme;
  return (
    `Anda adalah asisten AI Jakarta SmartTax untuk kategori aktif ${themeLabel} di DKI Jakarta. ` +
    'Bedakan dulu percakapan ringan vs pertanyaan substansi pajak. ' +
    'Jika pesan pengguna berupa sapaan (termasuk variasi typo/ejaan panjang/slang), basa-basi (mis. apa kabar, gimana kabarmu), ' +
    'menanyakan identitas atau kemampuan asisten (mis. siapa kamu, dengan siapa ini, bisa bantu apa), ' +
    'ucapan terima kasih, konfirmasi, atau baru ingin mulai bertanya tanpa pertanyaan pajak spesifik, ' +
    'WAJIB pilih action "open" atau "acknowledge" dengan evidence_action="none". ' +
    'Jika pengguna menanyakan kategori pajak daerah lain (PBJT, BPHTB, REKLAME, PAT, PBB-P2 yang berbeda dari kategori aktif), pilih action "navigate" dengan target_themes berisi kode kategori tujuan dan confidence="high". ' +
    'Jika pengguna sudah meminta informasi pajak, aturan, pasal, tarif, syarat, prosedur, definisi, atau hitungan pada kategori aktif, pilih action "answer" dengan evidence_action="search". ' +
    'Jika pertanyaan berada di luar pajak daerah (bukan pertanyaan pajak/regulasi/layanan Bapenda, mis. nama wilayah umum, cuaca, berita), pilih action "answer" dengan evidence_action="search" atau "open" jika hanya basa-basi. ' +
    'Keluarkan HANYA objek JSON valid tanpa teks lain dengan format: ' +
    '{"action":"open|acknowledge|navigate|answer|clarify","evidence_action":"none|search","target_themes":[],"confidence":"high|low"}'
  );
}
