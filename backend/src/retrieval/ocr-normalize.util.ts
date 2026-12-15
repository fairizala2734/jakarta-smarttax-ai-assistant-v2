/**
 * High-precision, non-destructive OCR normalization applied right before passing
 * retrieved chunk text to the LLM (leaves PostgreSQL raw_text & evidence spans untouched).
 *
 * Strictly targets unambiguous Indonesian legal/tax OCR artifacts verified in the corpus
 * so valid numbers, terms, and formatting are never altered.
 */

function fixOcrDigits(raw: string): string {
  return raw.replace(/[lI]/g, '1').replace(/[Oo]/g, '0');
}

export function normalizeOcrForDisplay(text: string): string {
  if (!text) return '';
  let out = text;

  // 1. Unambiguous percent-sign OCR artifacts: 0/0, o/o, 0/o, O/O, %o (e.g. 7,50/0, 16,2%o, 2Oo/o, l,8o/o)
  out = out.replace(
    /\b([0-9lIOo]+(?:[.,][0-9lIOo]+)?)\s*(?:0\/0|o\/o|0\/o|O\/O|%o)\b/g,
    (_, num: string) => `${fixOcrDigits(num)}%`,
  );

  // 2. Scanned slanted '%' misread as '7o' or 'Vo' (e.g. 17o (satu persen), 1007o, 207o, O,6Vo, 6Vo)
  //    Guarded by lookahead to legal percentage contexts so normal tokens are never touched.
  out = out.replace(
    /\b([0-9lIOo]+(?:[.,][0-9lIOo]+)?)(?:7o|Vo)\b(?=\s*(?:\([^)]{2,40}persen\)|per\s+bulan|dari\b|[.,;]))/gi,
    (_, num: string) => `${fixOcrDigits(num)}%`,
  );

  // 2b. Dotted currency/number groups with OCR 'O'/'o' instead of '0' (e.g. Rp2.000.OOO.000,00, Rp650.000.OOO,00)
  out = out.replace(
    /\b(Rp\.?\s*\d{1,3}(?:\.[0-9Oo]{3})+(?:,[0-9Oo]{2})?)\b/g,
    (match: string) => match.replace(/[Oo]/g, '0'),
  );

  // 3. Unambiguous split/garbled Indonesian tax & legal terms observed in scanned PDFs
  const hasTaxContext = /\b(?:pajak|pbb|skpd|sppt|sppi|wajib\s+pajak|keberatan|ketetapan)\b/i.test(out);
  out = out
    .replace(/\bPBB\s+-P2\b/g, 'PBB-P2')
    .replace(/\bNJO\s+PTKP\b/g, 'NJOPTKP')
    .replace(/\bS\s+TPD\b/g, 'STPD')
    .replace(/\bSPPI'(?=\s|$|[.,;])/g, 'SPPT')
    .replace(/\bSPPI\b(?=\s+(?:tahun|PBB|dikirim|diterima|tersebut|sebagaimana|dimaksud|yang)\b)/gi, 'SPPT')
    .replace(
      /\b(pengiriman|penerimaan|tanggal|atas|atau|keberatan\s+atas|surat\s+ketetapan\s+atau)\s+SPPI\b/gi,
      '$1 SPPT',
    )
    .replace(/\bSPIPD\b/g, 'SPTPD')
    .replace(/\b(ayat)\s*\([lI]\)/gi, '$1 (1)')
    .replace(/(^|\n)(\s*)\(([2-9])1(?=\s+[A-Z])/gm, '$1$2($3)')
    .replace(/\b(Pasal|Ayat|BAB)\s{2,}(\d+|[IVXLCDM]+)\b/gi, '$1 $2')
    .replace(/\bPeinberitahuan\b/g, 'Pemberitahuan')
    .replace(/\bpeinberitahuan\b/g, 'pemberitahuan')
    .replace(/\bper\s+mohonan\b/g, 'permohonan')
    .replace(/\bPer\s+mohonan\b/g, 'Permohonan')
    .replace(/\bJu\s+al\b/g, 'Jual')
    .replace(/\bha1\b/g, 'hal')
    .replace(/\bbangun\s+an\b/gi, (m) => (m[0] === 'B' ? 'Bangunan' : 'bangunan'))
    .replace(/\brettribusi\b/gi, (m) => (m[0] === 'R' ? 'Retribusi' : 'retribusi'))
    .replace(/BANGUI[}\]]JAN/gi, 'BANGUNAN');

  if (hasTaxContext) {
    out = out.replace(/\bSPPI\b(?=\s*[.,;:])/g, 'SPPT');
  }

  return out;
}
