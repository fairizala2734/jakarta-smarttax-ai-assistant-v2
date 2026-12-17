/**
 * Port of v1 Lite retrieval_text.py:
 * Lightweight retrieval normalization, legal query expansion, Pasal boost, and passage scoring.
 */

const STOP = new Set(
  'apa yang di dan atau untuk dari dalam ada saja aja sebutkan jelaskan tolong bagaimana tentang berapa saya aku minta menurut nomor tahun kalau kalo punya dengan sebesar tersebut berupa paling pertanyaan terbaru belum pakai jelasin dong eh gimana masih tetap perlu nggak gak kena sama sekali siapa'.split(
    ' ',
  ),
);

const TAX_QUERY_ALIASES: Array<[RegExp, string]> = [
  [
    /\b(?:pajak\s+(?:rumah|tanah)|pbb(?:[ -]?p2)?)\b/i,
    'PBB-P2 Pajak Bumi dan Bangunan Perdesaan dan Perkotaan',
  ],
  [/\bapartemen\b/i, 'rumah susun satuan rumah susun'],
  [
    /\bpajak\s+(?:restoran|makan(?:an)?|kafe|cafe)\b/i,
    'PBJT Makanan dan/atau Minuman',
  ],
  [/\bpajak\s+hotel\b/i, 'PBJT Perhotelan'],
  [/\b(?:pajak\s+hiburan|konser)\b/i, 'PBJT Kesenian dan Hiburan'],
  [/\bpajak\s+parkir\b/i, 'PBJT Jasa Parkir'],
  [/\bpajak\s+listrik\b/i, 'PBJT Tenaga Listrik'],
  [/\bpajak\s+(?:motor|mobil|stnk)\b/i, 'PKB Pajak Kendaraan Bermotor'],
  [
    /\bjual\s+beli\s+(?:rumah|tanah|bangunan)\b/i,
    'BPHTB Bea Perolehan Hak atas Tanah dan Bangunan',
  ],
  [
    /\b(?:denda(?:\s+(?:pbb(?:-?p2)?|keterlambatan|telat))?|sanksi\s+(?:telat|terlambat|keterlambatan|administratif)|telat\s+bayar|terlambat\s+(?:bayar|membayar))\b/i,
    'sanksi administratif berupa bunga keterlambatan pembayaran pajak daerah per bulan maksimal 24 bulan',
  ],
  [
    /\b(?:pembebasan\s+(?:pbb\b|pokok\b|100%)|bebas\s+(?:pbb\b|100%|pajak\b)|di\s*bawah\s*[25]\s*m(?:iliar)?\b|batas\s+njop\b)/i,
    'pembebasan pokok PBB-P2 100% rumah tapak NJOP sampai Rp2.000.000.000 rumah susun Rp650.000.000 1 objek NJOP terbesar Kepgub 339 tahun 2026 Pergub 16 tahun 2024',
  ],
  [
    /\b(?:njkp|persentase\s+(?:njkp|njop)|tanah\s+kosong)\b/i,
    'persentase nilai jual objek pajak NJOP hunian 40% selain hunian 60% tanah kosong dikategorikan selain hunian Pasal 3 ayat 2 Pergub 17 tahun 2024',
  ],
  [
    /\b(?:kelebihan\s+bayar|lebih\s+bayar|restitusi|salah\s+transfer|bayar\s+dua\s+kali|double\s+bayar|bayar\s+ganda|balikin\s+uang)\b/i,
    'tata cara pengembalian kelebihan pembayaran pajak daerah Pergub 86 tahun 2020',
  ],
  [
    /\b(?:keberatan(?:\s+(?:sppt|pbb|pajak))?|ngajuin\s+keberatan|ajukan\s+keberatan)\b/i,
    'tata cara pengajuan dan penyelesaian keberatan pajak daerah DKI Jakarta Pergub 115 tahun 2017',
  ],
  [/\bjst\b/i, 'Jakarta SmartTax'],
];

export function taxQueryExpansions(query: string): string[] {
  const additions: string[] = [];
  for (const [pattern, official] of TAX_QUERY_ALIASES) {
    if (pattern.test(query)) additions.push(official);
  }
  if (/\bbalik\s+nama\b/i.test(query)) {
    const vehicle = /\b(?:kendaraan|motor|mobil|stnk|bpkb|bbnkb|pkb)\b/i.test(query);
    const property =
      /\b(?:tanah|bangunan|rumah|apartemen|sertifikat|bphtb)\b/i.test(query);
    if (vehicle || !property) {
      additions.push('BBNKB Bea Balik Nama Kendaraan Bermotor');
    }
    if (property || !vehicle) {
      additions.push('BPHTB Bea Perolehan Hak atas Tanah dan Bangunan');
    }
  }
  return Array.from(new Set(additions));
}

export function expandTaxQuery(query: string): string {
  const low = query.toLowerCase();
  const additions = taxQueryExpansions(query).filter(
    (label) => !low.includes(label.toLowerCase()),
  );
  return additions.length > 0
    ? `${query}\nIstilah terkait: ${additions.join('; ')}`
    : query;
}

export function normalizeLegalQuery(input: string): string {
  let text = input
    .replace(/\btarip\b/gi, 'tarif')
    .replace(/\bjkt\b/gi, 'jakarta')
    .replace(/\bjst\b/gi, 'Jakarta SmartTax')
    .replace(/\bbrp\b/gi, 'berapa')
    .replace(/\bitungin\b/gi, 'hitung')
    .replace(/\b(?:dapet|dpt)\b/gi, 'dapat')
    .replace(/\b(?:thn|th)\.?\s*(?=\d{4}\b)/gi, 'tahun ')
    .replace(/\b(?:uu|undang[ -]undang)\s+hkpd\s+(?:no\.?|nomor)?\s*1\s+(?:tahun\s+)?2022\b/gi, 'uu 1 tahun 2022');
  const replacements: Array<[string, string]> = [
    ['peraturan gubernur', 'pergub'],
    ['peraturan daerah', 'perda'],
    ['keputusan gubernur', 'kepgub'],
    ['keputusan kepala badan pendapatan daerah', 'kepbapenda'],
    ['keputusan kepala bapenda', 'kepbapenda'],
    ['keputusan kepala badan', 'kepbapenda'],
    ['kepkaban', 'kepbapenda'],
    ['peraturan menteri keuangan', 'pmk'],
    ['peraturan pemerintah', 'pp'],
    ['undang[ -]undang', 'uu'],
  ];
  for (const [full, short] of replacements) {
    text = text.replace(
      new RegExp(`\\b${full}(?:\\s+(?:provinsi\\s+)?dki(?:\\s+jakarta)?)?\\b`, 'gi'),
      short,
    );
  }

  const kinds = 'pergub|perda|kepgub|kepbapenda|pmk|pp|uu';
  text = text.replace(
    new RegExp(
      `\\b(${kinds})\\s+(?:(?:provinsi\\s+)?dki(?:\\s+jakarta)?\\s+)?(?:no\\.?|nomor)?\\s*(\\d+)\\s*[/]\\s*(\\d{4})\\b`,
      'gi',
    ),
    (_, k, n, y) => `${k} ${n} tahun ${y}`,
  );
  text = text.replace(
    new RegExp(
      `\\b(${kinds})\\s+(?:(?:provinsi\\s+)?dki(?:\\s+jakarta)?\\s+)?(?:no\\.?|nomor)\\s*(\\d+)\\s+(?:tahun\\s+)?(\\d{4})\\b`,
      'gi',
    ),
    (_, k, n, y) => `${k} ${n} tahun ${y}`,
  );
  text = text.replace(
    new RegExp(
      `\\b(${kinds})\\s+(?:provinsi\\s+)?dki(?:\\s+jakarta)?\\s+(\\d+)\\s+(?:tahun\\s+)?(\\d{4})\\b`,
      'gi',
    ),
    (_, k, n, y) => `${k} ${n} tahun ${y}`,
  );

  const first = text.match(
    new RegExp(`\\b(${kinds})\\s+(?:nomor\\s+)?\\d+\\s+(?:tahun\\s+)?\\d{4}\\b`, 'i'),
  );
  if (first) {
    text = text.replace(
      /\b(dan|sama|dengan|vs)\s+(\d+)\s*\/\s*(\d{4})\b/gi,
      (_, conj, n, y) => `${conj} ${first[1]} ${n} tahun ${y}`,
    );
    text = text.replace(
      /\b(dan|sama|dengan|vs)\s+(\d+)\s+tahun\s+(\d{4})\b/gi,
      (_, conj, n, y) => `${conj} ${first[1]} ${n} tahun ${y}`,
    );
  }
  return text;
}

export function normalizedTerms(input: string): Set<string> {
  let text = normalizeLegalQuery(input).toLowerCase();
  text = text.replace(
    /\b(?:(?:nggak|gak|tidak) (?:kena|dikenai|dikenakan)|dikecualikan|pengecualian|kecuali)\b/g,
    'pengecualian',
  );
  text = text.replace(
    /\b(?:nggak|gak|tidak)\s+(?:perlu\s+)?bayar\s+(?:pokok\s+)?pbb\s+sama sekali\b/g,
    'pembebasan penuh pbb',
  );
  text = text.replace(/\b(?:siapa (?:aja |saja )?yang|berhak)\b/g, 'syarat');
  if (/\b(?:bebas|pembebasan)\b/.test(text) && text.includes('penuh')) {
    text += ' 100';
  }
  text = text.replace(/\bpersentase\b/g, 'persen');
  text = text.replace(/\b(?:bebas|pembebasan|dibebaskan)\b/g, 'pembebasan');
  text = text.replace(/\b(?:syarat|persyaratan|kriteria)\b/g, 'syarat');
  text = text.replace(
    /\b(?:dua|2(?=\s+(?:rumah|objek))|lebih dari (?:1|satu))\b/g,
    'multiobjek',
  );
  const tokens = text.match(/[a-z0-9]+/g) || [];
  return new Set(tokens.filter((t) => t.length > 1 && !STOP.has(t)));
}

export function stripNegatedRegulations(query: string): string {
  const norm = normalizeLegalQuery(query || '');
  const kinds = 'pergub|perda|kepgub|kepbapenda|pmk|pp|uu';
  const negatedRe = new RegExp(
    `\\b(?:kenapa\\s+(?:jadi|malah|muncul)|kok\\s+(?:jadi|malah)|bukan(?:\\s+(?:yang|tentang|soal))?|jangan(?:\\s+(?:bahas|jelas(?:in|kan)))?)\\s+(?:${kinds})\\s+(?:nomor\\s+|no\\.?\\s*)?\\d+(?:\\s+tahun\\s+\\d{4})?\\b`,
    'gi',
  );
  const stripped = norm.replace(negatedRe, ' ').replace(/\s+/g, ' ').trim();
  const anyDocRe = new RegExp(
    `\\b(?:${kinds})\\s+(?:nomor\\s+|no\\.?\\s*)?\\d+(?:\\s+tahun\\s+\\d{4})?\\b`,
    'i',
  );
  return anyDocRe.test(stripped) ? stripped : norm;
}

export function extractKindAndNumberWithoutYear(
  query: string,
): { kind: string; num: string } | null {
  const norm = stripNegatedRegulations(query).toLowerCase();
  const kinds = 'pergub|perda|kepgub|kepbapenda|pmk|pp|uu';
  // Only trigger when there is NO 4-digit year attached to this regulation
  const m =
    norm.match(
      new RegExp(`\\b(${kinds})\\s+(?:nomor|no\\.?)\\s*(\\d{1,4})\\b(?!\\s*(?:\\/|tahun|thn|th))`, 'i'),
    ) ||
    norm.match(
      new RegExp(`\\b(${kinds})\\s+(\\d{1,4})\\b(?!\\s*(?:\\/|tahun|thn|th|\\d))`, 'i'),
    );
  if (!m) return null;
  return { kind: m[1].toLowerCase(), num: String(Number(m[2])) };
}

export function documentMatches(query: string, title: string): boolean {
  const kinds = 'pergub|perda|kepgub|kepbapenda|pmk|pp|uu';
  const normQuery = stripNegatedRegulations(query).toLowerCase();
  const normTitle = normalizeLegalQuery(title).toLowerCase();

  const regRe = new RegExp(
    `\\b(${kinds})\\s+(?:nomor\\s+)?(\\d+)\\s+(?:tahun\\s+)?(\\d{4})\\b`,
    'g',
  );
  const expected = Array.from(normQuery.matchAll(regRe)).map((m) => [m[1], m[2], m[3]]);
  const hkpdExpected = /\b(?:uu|undang[ -]undang)\s+hkpd\b/.test(normQuery);

  if (expected.length === 0 && !hkpdExpected) return true;

  const actual = Array.from(normTitle.matchAll(regRe)).map((m) => [m[1], m[2], m[3]]);
  if (
    expected.some(([k, n, y]) =>
      actual.some(([ak, an, ay]) => ak === k && an === n && ay === y),
    )
  ) {
    return true;
  }

  if (expected.length > 0) {
    const titleYears = new Set(
      Array.from(normTitle.matchAll(/\b(?:tahun\s+)?(19\d{2}|20\d{2})\b/g)).map(
        (m) => m[1],
      ),
    );
    const titleKindNums = Array.from(
      normTitle.matchAll(new RegExp(`\\b(${kinds})\\s+(?:nomor\\s+)?(\\d+)\\b`, 'g')),
    ).map((m) => `${m[1]}:${m[2]}`);
    const kindNumSet = new Set(titleKindNums);
    if (
      expected.some(
        ([k, n, y]) =>
          kindNumSet.has(`${k}:${n}`) && (titleYears.size === 0 || titleYears.has(y)),
      )
    ) {
      return true;
    }
  }

  if (
    hkpdExpected &&
    (/\bhkpd\b/.test(normTitle) ||
      actual.some(([ak, an, ay]) => ak === 'uu' && an === '1' && ay === '2022'))
  ) {
    return true;
  }

  return false;
}

const DOC_REF_RE =
  /\b(?:(?:uu|undang[ -]undang)\s+hkpd|(?:peraturan\s+daerah|peraturan\s+gubernur|keputusan\s+gubernur|keputusan\s+kepala\s+(?:badan\s+pendapatan\s+daerah|bapenda|badan)|kepkaban|peraturan\s+menteri\s+keuangan|peraturan\s+pemerintah|undang[ -]undang|perda|pergub|kepgub|kepbapenda|pmk|pp|uu)(?:\s+(?:provinsi\s+)?dki(?:\s+jakarta)?)?\s+(?:no\.?|nomor)?\s*\d+\s*(?:\/|tahun\s+)\d{4})\b/i;

export function requestedDocumentLabel(query: string): string | null {
  const m = (query || '').match(DOC_REF_RE);
  return m ? m[0].trim() : null;
}

export function stripDocumentFilter(query: string): string {
  return (query || '')
    .replace(new RegExp(DOC_REF_RE.source, 'gi'), ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,.;:?]+|[\s,.;:?]+$/g, '');
}

const LEGAL_ID_RE =
  /\b(pergub|perda|kepgub|kepbapenda|pmk|pp|uu)\s+(?:nomor\s+)?(\d+)\s+(?:tahun\s+)?(\d{4})\b/gi;

/**
 * Port of retrieval_text.py legal_queries(query):
 * Splits explicit multi-regulation comparisons (2-6 regulations) into parallel sub-queries.
 */
export function legalQueries(query: string): string[] {
  const norm = stripNegatedRegulations(query).toLowerCase();
  const seen = new Set<string>();
  const targets: Array<[string, string, string]> = [];
  for (const m of norm.matchAll(LEGAL_ID_RE)) {
    const key = `${m[1]}:${m[2]}:${m[3]}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push([m[1], m[2], m[3]]);
    }
  }
  if (targets.length < 2 || targets.length > 6) return [];
  const topic = norm.replace(LEGAL_ID_RE, '').replace(/\s+/g, ' ').trim();
  return targets.map(([k, n, y]) => `${k} ${n} tahun ${y} ${topic}`.trim());
}

export function requestedPasals(query: string): Set<number> {
  const numbers = new Set<number>();
  const text = query || '';
  const rangeRe =
    /\bpasal\s+(\d{1,3})\s*(?:[-–—]|s\.?d\.?|sampai(?:\s+dengan)?)\s*(?:pasal\s+)?(\d{1,3})\b/gi;
  for (const m of text.matchAll(rangeRe)) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start <= end && end - start <= 20) {
      for (let i = start; i <= end; i++) numbers.add(i);
    }
  }
  for (const m of text.matchAll(/\bpasal\s+(\d{1,3})\b/gi)) {
    numbers.add(Number(m[1]));
  }
  return numbers;
}

export function pasalMatchScore(
  text: string,
  legalPath: string | null,
  pasals: Set<number>,
): number {
  if (pasals.size === 0) return 0;
  let score = 0;
  const combined = `${legalPath || ''}\n${text || ''}`;
  for (const num of pasals) {
    if (legalPath && new RegExp(`\\bpasal\\s+${num}\\b`, 'i').test(legalPath)) {
      score += 12;
    } else if (new RegExp(`(^|\\n)(?:#+\\s*|\\[)?pasal\\s+${num}\\b`, 'i').test(combined)) {
      score += 10;
    } else if (new RegExp(`\\bpasal\\s+${num}\\b`, 'i').test(combined)) {
      score += 1;
    }
  }
  return score;
}

export function asksBenefitBoundary(query: string): boolean {
  const terms = normalizedTerms(query);
  return terms.has('pembebasan') && terms.has('batas');
}

export function hasValueBoundary(text: string): boolean {
  return (
    /\bNJOP\b/i.test(text) &&
    /kurang dari|sampai dengan|paling (?:banyak|tinggi)|lebih dari|sekurang/i.test(text)
  );
}

export function passageScore(query: string, text: string, title: string): number {
  if (!/[a-zA-Z]{2,}/.test(text) || !documentMatches(query, title)) {
    return -1.0;
  }
  const q = normalizedTerms(query);
  const titleTerms = normalizedTerms(title);
  for (const t of titleTerms) q.delete(t);
  if (q.size > 3) {
    for (const generic of ['pergub', 'perda', 'kepgub', 'pbb', 'p2', 'njop']) {
      q.delete(generic);
    }
  }

  const words = normalizedTerms(text);
  let score = 0;
  for (const qt of q) {
    if (words.has(qt)) {
      score += 1;
    } else if (qt.length >= 4) {
      for (const wt of words) {
        if (wt.startsWith(qt) || wt.includes(qt)) {
          score += 0.75;
          break;
        }
      }
    }
  }

  if (asksBenefitBoundary(query) && hasValueBoundary(text)) {
    score += 12;
  }

  const qFull = normalizedTerms(query);
  const full = qFull.has('100') || qFull.has('penuh');
  if (full && qFull.has('pembebasan')) {
    if (/tidak memenuhi[^.\n]{0,120}(?:100\s*%|seratus persen)/i.test(text)) {
      score -= 7;
    }
    if (
      /(?:kriteria|syarat|hunian|orang pribadi|NIK)/i.test(text) &&
      /100\s*%|seratus persen/i.test(text)
    ) {
      score += 5;
    }
    if (/pengurangan pokok|pembebasan sebagian/i.test(text)) {
      score -= 3;
    }
  }

  if (
    qFull.has('bangunan') &&
    /termasuk dalam pengertian bangunan|kolam renang/i.test(text)
  ) {
    score += 5;
  }
  if (qFull.has('persen') && /\d+(?:[.,]\d+)?\s*%|\bpersen\b/i.test(text)) {
    score += 3;
  }
  if (qFull.has('syarat') && text.includes('a.') && text.includes('b.')) {
    score += 3;
  }
  if (qFull.has('pengecualian') && /\b(?:tidak dikenakan|dikecualikan)\b/i.test(text)) {
    score += 3;
  }
  if (qFull.has('multiobjek') && words.has('multiobjek')) {
    score += 5;
  }
  const asksSanctionRate =
    (qFull.has('denda') ||
      qFull.has('telat') ||
      qFull.has('terlambat') ||
      qFull.has('keterlambatan') ||
      qFull.has('sanksi')) &&
    !qFull.has('pembebasan') &&
    !/penghapusan\s+sanksi/i.test(query);
  if (asksSanctionRate) {
    if (
      /(?:sanksi\s+administratif\s+berupa\s+bunga|bunga\s+sebesar)/i.test(text) &&
      /(?:per\s+bulan|paling\s+lama\s+24|\d+(?:[.,]\d+)?\s*%|17o|persen)/i.test(text) &&
      !/pembebasan\s+sanksi|penghapusan\s+sanksi/i.test(text)
    ) {
      score += 10;
    } else if (
      /sanksi\s+administratif/i.test(text) &&
      /(?:bunga|keterlambatan|\d+\s*%|persen)/i.test(text) &&
      !/pembebasan\s+sanksi|penghapusan\s+sanksi/i.test(text)
    ) {
      score += 4;
    }
    if (/pembebasan\s+sanksi|penghapusan\s+sanksi|keringanan\s+pokok/i.test(text)) {
      score -= 6;
    }
  }
  if (
    qFull.has('njkp') ||
    (qFull.has('persen') && (qFull.has('hunian') || qFull.has('ruko') || qFull.has('rumah')))
  ) {
    if (/(?:40\s*%|60\s*%|selain\s+hunian)/i.test(text)) {
      score += 10;
    } else if (/persentase\s+nilai\s+jual\s+objek\s+pajak/i.test(`${title} ${text}`)) {
      score += 4;
    }
  }
  if (
    qFull.has('tarif') &&
    /(?:tarif\s+pbb(?:-?p2)?\s+ditetapkan\s+sebesar|0,5\s*%|0,25\s*%)/i.test(text)
  ) {
    score += 12;
  }
  if (
    (qFull.has('kelebihan') || qFull.has('restitusi')) &&
    /pengembalian\s+kelebihan\s+pembayaran/i.test(`${title} ${text}`)
  ) {
    score += 8;
  }
  if (qFull.has('keberatan') || qFull.has('pembetulan')) {
    if (
      qFull.has('keberatan') &&
      !/\bpmk\b|menteri\s+keuangan/i.test(query) &&
      /keberatan\s+pajak\s+daerah/i.test(title)
    ) {
      score += 7;
    }
    if (
      qFull.has('pembetulan') &&
      /persyaratan\s+administrasi\s+pelayanan/i.test(title)
    ) {
      score += 5;
    }
    if (
      !/pendidikan\s+swasta|sekolah/i.test(query) &&
      /pendidikan\s+swasta/i.test(title)
    ) {
      score -= 8;
    }
  }

  return score;
}

export function lexicalExpansions(query: string): string[] {
  const concepts = normalizedTerms(query);
  const aliases: Record<string, string[]> = {
    persen: ['persen', 'persentase'],
    pembebasan: ['pembebasan', 'bebas'],
    syarat: ['syarat', 'kriteria'],
    multiobjek: ['lebih'],
    pengecualian: ['pengecualian', 'dikecualikan', 'dikenakan'],
    denda: ['denda', 'sanksi', 'administratif', 'bunga', 'keterlambatan', 'bulan', '24'],
    telat: ['denda', 'sanksi', 'administratif', 'bunga', 'keterlambatan', 'bulan', '24'],
    terlambat: ['denda', 'sanksi', 'administratif', 'bunga', 'keterlambatan', 'bulan', '24'],
    njkp: ['persentase', 'njop', 'hunian', '40', '60'],
    kelebihan: ['pengembalian', 'kelebihan', 'pembayaran'],
    keberatan: ['keberatan', 'pengajuan', 'penyelesaian', 'sppt'],
  };
  const terms: string[] = [];
  for (const [concept, words] of Object.entries(aliases)) {
    if (concepts.has(concept)) terms.push(...words);
  }
  if (concepts.has('pembebasan') && (concepts.has('batas') || concepts.has('syarat'))) {
    terms.push('kriteria', 'hunian', 'objek');
  }
  if (/\b(?:simulasi|perhitungan|hitung|pokok)\b/i.test(query)) {
    terms.push('tarif', 'njoptkp', 'persen');
  }
  if (concepts.has('100')) terms.push('100');
  for (const label of taxQueryExpansions(query)) {
    for (const token of label.toLowerCase().match(/[a-z0-9]+/g) || []) {
      if (
        token.length > 1 &&
        !STOP.has(token) &&
        !['pajak', 'bea', 'hak', 'jasa'].includes(token)
      ) {
        terms.push(token);
      }
    }
  }
  return Array.from(new Set(terms));
}
