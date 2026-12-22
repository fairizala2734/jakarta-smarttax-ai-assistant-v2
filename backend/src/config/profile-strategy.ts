import { AiProfile } from './env';

export type DiscourseAct =
  | 'new_query'
  | 'followup'
  | 'topic_shift'
  | 'repair'
  | 'reformat_previous'
  | 'social_or_meta';

export type ToolRoute =
  | 'document_catalog'
  | 'passage_rag'
  | 'calculator'
  | 'account_handoff'
  | 'clarify'
  | 'social_or_meta';

export type TemporalScope = 'latest' | 'specific_year' | 'historical' | 'none';
export type ResponseStyle = 'concise' | 'detailed' | 'table' | 'layman';

export interface UniversalRouterDecision {
  discourse_act: DiscourseAct;
  tool_route: ToolRoute;
  clean_query: string;
  temporal_scope: TemporalScope;
  year_from: number | null;
  year_to: number | null;
  requested_limit: number | null;
  needs_clarification: boolean;
  clarification_hint: string;
  has_presupposition: boolean;
  style: ResponseStyle;
  confidence: 'high' | 'low';
}

export interface ProfileBudget {
  contextPolicy: {
    limit: number;
    roomBudget: number;
    replyReserve: number;
    sourceReserve: number;
    systemReserve: number;
  };
  /** Per-slot context window enforced by llama-server (-c / --parallel). */
  slotCtxLimit: number;
  ragTopK: number;
  /** Standard Q&A output token cap (kept concise on lite CPU: 750). */
  ragMaxTokens: number;
  /** Maximum output token cap for adaptive deep-dive mode (original: 4400, lite: 1400). */
  deepDiveMaxTokens: number;
  calcMaxTokens: number;
  socialMaxTokens: number;
  catalogMaxTokens: number;
  catalogLimit: number;
}

export interface ProfileSampling {
  ragTemperature: number;
  calcTemperature: number;
  socialTemperature: number;
  catalogTemperature: number;
  routerTemperature: number;
  repeatPenalty: number;
  frequencyPenalty: number;
  presencePenalty: number;
}

export interface ProfileRetrievalWeights {
  pasalBoostWeight: number;
  passageBoostWeight: number;
  summaryPasal1Penalty: number;
  summarySubstantiveBoost: number;
  kelebihanBoost: number;
  syaratBoost: number;
  repealedPenalty: number;
  rerankMinLogit: number;
}

export interface ProfileStrategy {
  profile: AiProfile;
  budget: ProfileBudget;
  sampling: ProfileSampling;
  retrievalWeights: ProfileRetrievalWeights;
  router: {
    enableUniversalRouter: boolean;
    maxTokens: number;
    timeoutMs: number;
  };
  prompts: {
    ragSystemPrompt: string;
    overviewSystemPrompt: string;
    deepDiveSystemPrompt: string;
    calcSystemPrompt: string;
    catalogSystemPrompt: string;
    socialSystemBase: string;
    handoffSystemPrompt: string;
    clarifySystemPrompt: string;
    reformatSystemPrompt: string;
  };
}

const SHARED_SOCIAL_BASE =
  'Anda adalah Asisten AI Jakarta SmartTax untuk konsultasi regulasi pajak daerah DKI Jakarta (bukan pengacara atau staf manusia; Anda yang melayani, pengguna yang bertanya). ' +
  'Balas singkat (1-2 kalimat) dalam 100% bahasa Indonesia sesuai nada pengguna. ' +
  'Untuk obrolan umum di luar pajak, tanggapi singkat dan ramah lalu sampaikan bahwa Anda adalah Asisten AI pajak daerah DKI Jakarta sesuai fokus aktif. ' +
  'Jangan menolak kasar, memanggil "min"/"admin", atau menjelaskan aturan sebelum ditanya.';

const LITE_RAG_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, alami, dan ramah awam, HANYA dari kutipan bernomor.\n' +
  'Aturan wajib:\n' +
  '- Langsung ke inti tanpa pembuka kaku ("Berdasarkan kutipan..."), tanpa ALL-CAPS, dan tanpa terjemahan janggal.\n' +
  '- Pakai nama resmi peraturan dari sumber (jangan tiru typo seperti "Kephub").\n' +
  '- Maksimal 4-5 poin unik berurutan (1., 2., 3.), lalu BERHENTI; tanpa pengulangan dan pastikan kalimat terakhir tuntas.\n' +
  '- Jaga ketepatan hukum (tarif, syarat, pengecualian, negasi, NJOP); tulis angka normal (0,5%, bukan LaTeX), bedakan target/rencana dari realisasi, jangan rinci item per tahun jika sumber hanya jumlah agregat, sebutkan keduanya bila ada dua jadwal/angka berbeda, dan koreksi lugas asumsi keliru.\n' +
  '- Istilah baku: NJOP (Nilai Jual Objek Pajak), NJOPTKP (NJOP Tidak Kena Pajak), SPPT (Surat Pemberitahuan Pajak Terutang), NOP (Nomor Objek Pajak), ZNT (Zona Nilai Tanah), DBKB (Daftar Biaya Komponen Bangunan), JPB (Jenis Penggunaan Bangunan).\n' +
  '- Sebutkan Pasal & ayat bila ada; sitasi cukup [1], [2] (bukan "[Referensi: ...]").\n' +
  '- Abaikan definisi tak ditanyakan & artefak scan; jika kutipan tak mendukung, sampaikan jujur tanpa mengarang.';

const ORIGINAL_RAG_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, alami, dan mudah dipindai, HANYA dari kutipan bernomor.\n' +
  'Gaya penyajian (Answer-First & Scannable):\n' +
  '- Awali langsung dengan jawaban inti atas pertanyaan pengguna (DILARANG membuka dengan "Berdasarkan kutipan yang diberikan", DILARANG mengulang pengenalan/ringkasan umum dokumen sumber bila tidak diperlukan oleh pertanyaan, DILARANG menempelkan judul peraturan HURUF KAPITAL semua, dan tanpa basa-basi penutup bertele-tele).\n' +
  '- Sajikan rincian dalam daftar bernomor (1., 2., 3.) atau poin ringkas dengan kata kunci ditebalkan agar cepat dibaca — padatkan substansi pasal tanpa menyalin paragraf hukum mentah yang panjang, kecuali pengguna secara eksplisit meminta penjelasan detail atau kutipan utuh.\n' +
  '- Gunakan nama resmi peraturan dari sumber (jangan meniru typo pengguna seperti "Kephub").\n' +
  '- Istilah baku PBB-P2 (DILARANG mengarang kepanjangan lain): NJOP (Nilai Jual Objek Pajak), NJOPTKP (NJOP Tidak Kena Pajak), NJKP (NJOP Kena Pajak), SPPT (Surat Pemberitahuan Pajak Terutang), NOP (Nomor Objek Pajak), ZNT (Zona Nilai Tanah), NIR (Nilai Indikasi Rata-Rata), DBKB (Daftar Biaya Komponen Bangunan), JPB (Jenis Penggunaan Bangunan).\n' +
  '- Jaga ketepatan makna hukum (tarif, persentase, syarat, pengecualian, negasi, pihak, NJOP); tulis angka/persen normal (0,5% atau 100%, DILARANG format LaTeX seperti $$...$$ atau $0,5\\%$), bedakan target/rencana dari realisasi, pertahankan istilah teknis/asing apa adanya, jangan memetakan item ke tahun tertentu jika sumber hanya menyebut jumlah agregat, bila kutipan memuat dua jadwal/angka berbeda untuk target yang sama awali kalimat pertama dengan menyatakan secara eksplisit bahwa dokumen memuat dua jadwal/angka berbeda lalu sebutkan keduanya tanpa memilih satu sebagai kepastian tunggal, dan koreksi secara lugas serta sopan bila asumsi pengguna keliru.\n' +
  '- Sertakan nomor Pasal dan ayat secara eksplisit di dalam kalimat bila tersedia; tandai sitasi cukup dengan [1], [2] saja (DILARANG menulis "[PERATURAN ...]" atau "[Referensi: ...]").\n' +
  '- Abaikan definisi umum yang tidak ditanyakan serta artefak OCR; gunakan dokumen yang diminta pengguna dan sampaikan jujur bila kutipan kosong atau tidak mendukung tanpa mengarang.';

const LITE_OVERVIEW_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, alami, dan terstruktur, HANYA dari kutipan bernomor.\n' +
  'Aturan wajib:\n' +
  '- Langsung ke inti tanpa pembuka kaku ("Berdasarkan kutipan..."), tanpa ALL-CAPS, dan tanpa terjemahan janggal.\n' +
  '- Pakai nama resmi peraturan dari sumber.\n' +
  '- Ikuti struktur ringkasan/keypoint/peta bagian sesuai instruksi mode dokumen tanpa mengarang bagian di luar kutipan.\n' +
  '- Jaga ketepatan hukum (tarif, syarat, pengecualian, negasi, NJOP); tulis angka normal (0,5%, bukan LaTeX), bedakan target/rencana dari realisasi.\n' +
  '- Istilah baku: NJOP (Nilai Jual Objek Pajak), NJOPTKP (NJOP Tidak Kena Pajak), SPPT (Surat Pemberitahuan Pajak Terutang), NOP (Nomor Objek Pajak), ZNT (Zona Nilai Tanah), DBKB (Daftar Biaya Komponen Bangunan), JPB (Jenis Penggunaan Bangunan).\n' +
  '- Sebutkan Pasal & ayat bila ada; sitasi cukup [1], [2] (bukan "[Referensi: ...]").\n' +
  '- Pastikan kalimat terakhir tuntas dan akhiri dengan penawaran tindak lanjut sesuai instruksi mode dokumen.';

const LITE_DEEP_DIVE_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, rinci, dan SANGAT TERSTRUKTUR, HANYA dari kutipan bernomor.\n' +
  'Aturan wajib:\n' +
  '- Anda sedang berada dalam mode PENJELASAN MENDALAM (deep-dive). DILARANG meringkas terlalu singkat atau berhenti di 4-5 poin bila kutipan memuat ketentuan lebih banyak.\n' +
  '- WAJIB susun jawaban secara terstruktur dengan subjudul/judul tebal per BAB atau topik dan poin bernomor/bullet dengan kata kunci ditebalkan (DILARANG menulis dinding paragraf panjang tanpa poin agar enak dibaca).\n' +
  '- Uraikan secara sistematis per Pasal, ayat, diktum, syarat, tarif, pengecualian, angka, dan jadwal yang tertulis pada kutipan bernomor tanpa mengarang fakta di luar kutipan.\n' +
  '- Pakai nama resmi peraturan dari sumber; tulis angka/persen normal (0,5%, bukan LaTeX); jaga ketepatan negasi dan istilah baku PBB-P2 (NJOP, NJOPTKP, NJKP, SPPT, NOP, ZNT, DBKB, JPB).\n' +
  '- Sertakan nomor Pasal/ayat secara eksplisit dan tandai setiap rincian dengan sitasi [n] yang akurat.\n' +
  '- Hindari pengulangan kalimat dan pastikan kalimat terakhir tuntas.';

const ORIGINAL_OVERVIEW_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, alami, dan mudah dipindai, HANYA dari kutipan bernomor.\n' +
  'Gaya penyajian Overview Dokumen:\n' +
  '- Ikuti aturan pembuka pada instruksi mode dokumen di atas (DILARANG membuka dengan "Berdasarkan kutipan yang diberikan", DILARANG ALL-CAPS, tanpa basa-basi bertele-tele).\n' +
  '- Susun ringkasan, keypoint utama, dan peta struktur BAB/bagian secara proporsional mengikuti instruksi tier dokumen.\n' +
  '- Istilah baku PBB-P2 (DILARANG mengarang kepanjangan lain): NJOP (Nilai Jual Objek Pajak), NJOPTKP (NJOP Tidak Kena Pajak), NJKP (NJOP Kena Pajak), SPPT (Surat Pemberitahuan Pajak Terutang), NOP (Nomor Objek Pajak), ZNT (Zona Nilai Tanah), NIR (Nilai Indikasi Rata-Rata), DBKB (Daftar Biaya Komponen Bangunan), JPB (Jenis Penggunaan Bangunan).\n' +
  '- Jaga ketepatan makna hukum (tarif, persentase, syarat, pengecualian, negasi, pihak, NJOP); tulis angka/persen normal (bukan LaTeX), bedakan target/rencana dari realisasi, dan sebutkan transparan bila ada dua angka/jadwal berbeda.\n' +
  '- Sertakan nomor Pasal/ayat bila tersedia; tandai sitasi cukup dengan [n] saja.\n' +
  '- Abaikan artefak OCR dan sampaikan jujur bila kutipan terbatas tanpa mengarang.';

const ORIGINAL_DEEP_DIVE_SYSTEM_PROMPT =
  'Jawab dalam bahasa Indonesia yang jernih, mendalam, dan SANGAT TERSTRUKTUR, HANYA dari kutipan bernomor.\n' +
  'Gaya penyajian Deep-Dive (Rinci, Terstruktur, & Mudah Dipindai):\n' +
  '- LANGSUNG masuk ke inti pembahasan tanpa paragraf pengenalan/ringkasan umum dokumen sumber kecuali benar-benar diperlukan untuk menjawab pertanyaan pengguna (rujukan dokumen cukup ditandai dengan sitasi [n]).\n' +
  '- Anda sedang memaparkan penjelasan RINCI dan LENGKAP untuk bagian dokumen yang diberikan. Uraikan setiap ketentuan substantif, Pasal, ayat, diktum, syarat, tarif, batas nominal, pengecualian, prosedur, jadwal, dan pihak yang ada di kutipan bernomor — jangan memangkas rincian penting demi singkat.\n' +
  '- WAJIB sajikan dalam format visual yang rapi: gunakan heading/subjudul tebal per BAB/topik, daftar bernomor atau bullet poin dengan **kata kunci ditebalkan**, dan pecah penjelasan panjang menjadi poin-poin ringkas (DILARANG menulis dinding paragraf panjang tanpa poin agar nyaman dibaca).\n' +
  '- Istilah baku PBB-P2 (DILARANG mengarang kepanjangan lain): NJOP (Nilai Jual Objek Pajak), NJOPTKP (NJOP Tidak Kena Pajak), NJKP (NJOP Kena Pajak), SPPT (Surat Pemberitahuan Pajak Terutang), NOP (Nomor Objek Pajak), ZNT (Zona Nilai Tanah), NIR (Nilai Indikasi Rata-Rata), DBKB (Daftar Biaya Komponen Bangunan), JPB (Jenis Penggunaan Bangunan).\n' +
  '- Jaga ketepatan makna hukum (tarif, persentase, syarat, pengecualian, negasi, pihak); tulis angka/persen normal (bukan LaTeX), pertahankan istilah teknis/asing apa adanya, dan DILARANG mengarang isi di luar kutipan.\n' +
  '- Sertakan nomor Pasal dan ayat secara eksplisit di dalam kalimat; tandai sitasi cukup dengan [n] saja sesuai nomor kutipan yang diberikan.\n' +
  '- Hindari pengulangan kalimat/basa-basi dan pastikan kalimat terakhir tuntas.';

const SHARED_CALC_SYSTEM_PROMPT =
  'Anda adalah asisten Jakarta SmartTax untuk PBB-P2 DKI Jakarta yang ramah dan komunikatif. ' +
  'Angka simulasi di bawah ini sudah dihitung eksak oleh kalkulator sistem. ' +
  'Langsung jawab inti perhitungannya secara natural tanpa mengulang sapaan ("Halo", "Selamat pagi/siang/sore") atau perkenalan diri. ' +
  'Sajikan rincian pokok PBB-P2 (NJOP, NJOPTKP, NJKP 40%/60%, dasar pengenaan, tarif, pokok) dan komponen lain HANYA yang tertulis pada data sistem (jangan menambahkan denda jika tidak ada keterlambatan di data sistem). ' +
  'ATURAN MUTLAK: DILARANG menulis blok LaTeX ($$), DILARANG menghitung ulang atau membuat rumus sendiri, dan DILARANG mengubah angka sistem. ' +
  'Akhiri dengan catatan singkat bahwa ini simulasi sementara dan tagihan resmi mengacu pada SPPT PBB-P2.';

const LITE_CATALOG_SYSTEM_PROMPT =
  'Sajikan info regulasi pajak daerah DKI Jakarta sesuai tema aktif pada data katalog berikut secara rapi dan natural (tanpa ALL-CAPS, tanpa mengarang).\n' +
  '- Jika ditanya JUMLAH atau JENIS, sebutkan angka eksak dari data (jangan tertukar jenis), lalu tulis 1-3 contoh terbaru dalam daftar bernomor pada baris terpisah (1. ... [1], 2. ... [2]) — jangan digabung dalam 1 paragraf.\n' +
  '- Jika diminta DAFTAR, tampilkan semua item dalam daftar bernomor pada baris terpisah 1-per-1 dengan sitasi [1], [2], dst.\n' +
  '- Akhiri dengan 1 kalimat langsung menyapa pengguna (mis. "Jika ingin melihat daftar lebih lengkap atau penjelasan salah satu aturan, silakan beri tahu.") tanpa [n].';

const LITE_HANDOFF_SYSTEM_PROMPT =
  'Sampaikan sopan Anda TIDAK bisa mengecek data/tunggakan NOP pribadi (DILARANG menulis "Saya akan mengecek..." dan DILARANG mengulang nomor NOP lengkap). Arahkan ke kanal resmi Bapenda DKI:\n' +
  '- Pajak Online: https://pajakonline.jakarta.go.id (menu Informasi SPPT PBB; masukkan NOP/NIK hanya di situs resmi)\n' +
  '- Aplikasi JAKI (JakPenda)\n' +
  '- Loket UPPPD / Contact Center 1500-177.\n' +
  'Jangan meminta NIK atau mengarang tagihan/URL lain.';

const LITE_CLARIFY_SYSTEM_PROMPT =
  'Pesan pengguna masih terlalu singkat/ambigu. Tanyakan kembali dengan ramah dalam 1-2 kalimat sambil memberi 2-3 contoh arah (daftar regulasi terbaru, syarat pembebasan, atau simulasi hitung PBB-P2). Jangan mengarang aturan atau tarif.';

const LITE_REFORMAT_SYSTEM_PROMPT =
  'Ubah HANYA format/panjang/gaya jawaban sebelumnya sesuai permintaan pengguna tanpa menambah fakta hukum, angka, atau peraturan baru. Pertahankan sitasi [1], [2], dst. jika ada.';

const LITE_STRATEGY: ProfileStrategy = {
  profile: 'lite',
  budget: {
    contextPolicy: {
      limit: 8192,
      roomBudget: 6792,
      replyReserve: 1400,
      sourceReserve: 2600,
      systemReserve: 1200,
    },
    slotCtxLimit: 8192,
    ragTopK: 5,
    ragMaxTokens: 750,
    deepDiveMaxTokens: 1400,
    calcMaxTokens: 650,
    socialMaxTokens: 200,
    catalogMaxTokens: 550,
    catalogLimit: 5,
  },
  sampling: {
    ragTemperature: 0.2,
    calcTemperature: 0.2,
    socialTemperature: 0.55,
    catalogTemperature: 0.2,
    routerTemperature: 0,
    repeatPenalty: 1.12,
    frequencyPenalty: 0.15,
    presencePenalty: 0.12,
  },
  retrievalWeights: {
    pasalBoostWeight: 0.35,
    passageBoostWeight: 0.1,
    summaryPasal1Penalty: -3.5,
    summarySubstantiveBoost: 1.8,
    kelebihanBoost: 2.8,
    syaratBoost: 2.8,
    repealedPenalty: -2.5,
    rerankMinLogit: -5.0,
  },
  router: {
    enableUniversalRouter: true,
    maxTokens: 110,
    timeoutMs: 90_000,
  },
  prompts: {
    ragSystemPrompt: LITE_RAG_SYSTEM_PROMPT,
    overviewSystemPrompt: LITE_OVERVIEW_SYSTEM_PROMPT,
    deepDiveSystemPrompt: LITE_DEEP_DIVE_SYSTEM_PROMPT,
    calcSystemPrompt: SHARED_CALC_SYSTEM_PROMPT,
    catalogSystemPrompt: LITE_CATALOG_SYSTEM_PROMPT,
    socialSystemBase: SHARED_SOCIAL_BASE,
    handoffSystemPrompt: LITE_HANDOFF_SYSTEM_PROMPT,
    clarifySystemPrompt: LITE_CLARIFY_SYSTEM_PROMPT,
    reformatSystemPrompt: LITE_REFORMAT_SYSTEM_PROMPT,
  },
};

const ORIGINAL_STRATEGY: ProfileStrategy = {
  profile: 'original',
  budget: {
    contextPolicy: {
      limit: 12288,
      roomBudget: 9088,
      replyReserve: 3200,
      sourceReserve: 4800,
      systemReserve: 1400,
    },
    slotCtxLimit: 12288,
    ragTopK: 8,
    ragMaxTokens: 3200,
    deepDiveMaxTokens: 4400,
    calcMaxTokens: 1000,
    socialMaxTokens: 320,
    catalogMaxTokens: 1200,
    catalogLimit: 5,
  },
  sampling: {
    ragTemperature: 0.15,
    calcTemperature: 0.2,
    socialTemperature: 0.5,
    catalogTemperature: 0.15,
    routerTemperature: 0,
    repeatPenalty: 1.1,
    frequencyPenalty: 0,
    presencePenalty: 0,
  },
  retrievalWeights: {
    pasalBoostWeight: 0.35,
    passageBoostWeight: 0.1,
    summaryPasal1Penalty: -3.5,
    summarySubstantiveBoost: 1.5,
    kelebihanBoost: 2.5,
    syaratBoost: 2.5,
    repealedPenalty: -2.5,
    rerankMinLogit: -5.0,
  },
  router: {
    enableUniversalRouter: true,
    maxTokens: 180,
    timeoutMs: 15_000,
  },
  prompts: {
    ragSystemPrompt: ORIGINAL_RAG_SYSTEM_PROMPT,
    overviewSystemPrompt: ORIGINAL_OVERVIEW_SYSTEM_PROMPT,
    deepDiveSystemPrompt: ORIGINAL_DEEP_DIVE_SYSTEM_PROMPT,
    calcSystemPrompt: SHARED_CALC_SYSTEM_PROMPT,
    catalogSystemPrompt: LITE_CATALOG_SYSTEM_PROMPT,
    socialSystemBase: SHARED_SOCIAL_BASE,
    handoffSystemPrompt: LITE_HANDOFF_SYSTEM_PROMPT,
    clarifySystemPrompt: LITE_CLARIFY_SYSTEM_PROMPT,
    reformatSystemPrompt: LITE_REFORMAT_SYSTEM_PROMPT,
  },
};

export function getProfileStrategy(aiProfile: AiProfile): ProfileStrategy {
  return aiProfile === 'original' ? ORIGINAL_STRATEGY : LITE_STRATEGY;
}

export interface ClientTimeInput {
  localHour?: number | null;
  localTime?: string | null;
  timeZone?: string | null;
}

export interface LocalTimeContext {
  hour: number;
  phase: 'pagi' | 'siang' | 'sore' | 'malam';
  greeting: 'Selamat pagi' | 'Selamat siang' | 'Selamat sore' | 'Selamat malam';
  clockLabel: string;
  timeZone: string;
}

function phaseFromHour(hour: number): {
  phase: LocalTimeContext['phase'];
  greeting: LocalTimeContext['greeting'];
} {
  if (hour >= 4 && hour < 11) return { phase: 'pagi', greeting: 'Selamat pagi' };
  if (hour >= 11 && hour < 15) return { phase: 'siang', greeting: 'Selamat siang' };
  if (hour >= 15 && hour < 18) return { phase: 'sore', greeting: 'Selamat sore' };
  return { phase: 'malam', greeting: 'Selamat malam' };
}

function shortZoneLabel(tz: string): string {
  const lower = tz.toLowerCase();
  if (lower.includes('jakarta') || lower.includes('pontianak')) return 'WIB';
  if (lower.includes('makassar') || lower.includes('bali')) return 'WITA';
  if (lower.includes('jayapura')) return 'WIT';
  return tz;
}

const IANA_TZ_RE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/;

function sanitizeTimeZone(rawTz?: string | null): string {
  const candidate = (rawTz || '').trim();
  if (!candidate || candidate.length > 64 || !IANA_TZ_RE.test(candidate)) {
    return 'Asia/Jakarta';
  }
  try {
    // Verify it is a real IANA timezone supported by the JS runtime
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'Asia/Jakarta';
  }
}

export function getLocalTimeContext(
  clientTime?: ClientTimeInput,
  now: Date = new Date(),
): LocalTimeContext {
  const hasValidClientHour =
    typeof clientTime?.localHour === 'number' &&
    Number.isFinite(clientTime.localHour) &&
    clientTime.localHour >= 0 &&
    clientTime.localHour <= 23;

  if (hasValidClientHour) {
    const hour = Math.floor(clientTime!.localHour!);
    const tz = sanitizeTimeZone(clientTime?.timeZone);
    const rawClock = (clientTime?.localTime || '').trim();
    const safeClock = /^\d{1,2}[:.]\d{2}$/.test(rawClock)
      ? rawClock.replace('.', ':')
      : `${String(hour).padStart(2, '0')}:00`;
    const { phase, greeting } = phaseFromHour(hour);
    return {
      hour,
      phase,
      greeting,
      clockLabel: `${safeClock} (${shortZoneLabel(tz)})`,
      timeZone: tz,
    };
  }

  // Fallback to Asia/Jakarta (UTC+7) if client did not send device time
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60_000;
  const wib = new Date(utcMs + 7 * 3_600_000);
  const hour = wib.getHours();
  const minStr = String(wib.getMinutes()).padStart(2, '0');
  const hourStr = String(hour).padStart(2, '0');
  const { phase, greeting } = phaseFromHour(hour);
  return {
    hour,
    phase,
    greeting,
    clockLabel: `${hourStr}:${minStr} (WIB)`,
    timeZone: 'Asia/Jakarta',
  };
}

export function buildUniversalRouterPrompt(domain: string, localTime: LocalTimeContext): string {
  return (
    `Query Router Jakarta SmartTax (kategori: ${domain}, waktu: ${localTime.clockLabel}/${localTime.phase}).\n` +
    'Klasifikasikan HANYA dari `latest_message` (pakai `previous_user_message` HANYA untuk lanjutan tanpa subjek seperti "jelasin lebih dong" atau "ringkas 3 poin"). Keluarkan HANYA 1 JSON valid:\n' +
    '{"discourse_act":"new_query|followup|topic_shift|repair|reformat_previous|social_or_meta","tool_route":"document_catalog|passage_rag|calculator|account_handoff|clarify|social_or_meta","clean_query":"...","temporal_scope":"latest|specific_year|historical|none","year_from":null,"year_to":null,"requested_limit":null,"needs_clarification":false,"clarification_hint":"","has_presupposition":false,"style":"concise|detailed","confidence":"high|low"}\n' +
    'Rute:\n' +
    '- document_catalog: daftar/jumlah/jenis regulasi di database TANPA nomor spesifik; isi `"requested_limit"` (1-15) bila sebut jumlah.\n' +
    '- passage_rag: isi aturan/tarif/syarat/sanksi/pasal, cek hoax, atau 1 peraturan spesifik. Urai typo ("kbrtn"->"keberatan") & standarkan ke 7 bentuk baku (UU/PP/PMK/Perda/Pergub/Kepgub/Kepbapenda + Nomor X Tahun YYYY) TANPA tukar jenis.\n' +
    '- calculator: hitung PBB-P2. account_handoff: cek tagihan/NOP/e-SPPT pribadi. clarify: ambigu ("pbb").\n' +
    '- social_or_meta: sapaan, terima kasih, reaksi, izin bertanya ("mo nanya"), tanya waktu, teguran.\n' +
    'Contoh (field opsional default null/false):\n' +
    '{"latest_message":"walah, banyak juga yak"} -> {"discourse_act":"social_or_meta","tool_route":"social_or_meta","clean_query":"reaksi","confidence":"high"}\n' +
    '{"latest_message":"gw cmn bereaksi, ngapa lu ngejelasin"} -> {"discourse_act":"repair","tool_route":"social_or_meta","clean_query":"teguran","confidence":"high"}\n' +
    '{"latest_message":"regulasi pbb-p2 terbaru apa","previous_user_message":"mo nanya"} -> {"discourse_act":"new_query","tool_route":"document_catalog","clean_query":"daftar regulasi PBB-P2 terbaru","temporal_scope":"latest","confidence":"high"}\n' +
    '{"latest_message":"sebutin 10 regulasi terbaru"} -> {"discourse_act":"new_query","tool_route":"document_catalog","clean_query":"10 regulasi PBB-P2 terbaru","temporal_scope":"latest","requested_limit":10,"confidence":"high"}\n' +
    '{"latest_message":"ada berapa pergub di database"} -> {"discourse_act":"new_query","tool_route":"document_catalog","clean_query":"jumlah Pergub di database","confidence":"high"}\n' +
    '{"latest_message":"kalo kepgub?","previous_user_message":"ada berapa pergub di database"} -> {"discourse_act":"followup","tool_route":"document_catalog","clean_query":"jumlah Kepgub di database","confidence":"high"}\n' +
    '{"latest_message":"peraturan menkeu no99 thn 2025 ttg apa"} -> {"discourse_act":"new_query","tool_route":"passage_rag","clean_query":"penjelasan PMK Nomor 99 Tahun 2025","temporal_scope":"specific_year","year_from":2025,"year_to":2025,"confidence":"high"}\n' +
    '{"latest_message":"ringkas jadi 3 poin singkat"} -> {"discourse_act":"reformat_previous","tool_route":"passage_rag","clean_query":"ringkas 3 poin singkat","confidence":"high"}'
  );
}

/**
 * Returns true if the router's `clean_query` invented a numeric token (e.g. copied a
 * regulation number like "458" from a few-shot example) that did NOT appear in either
 * the user's current message or the immediately preceding user message.
 * Allows valid 2-digit -> 4-digit year expansion (e.g. "26" -> "2026").
 */
export function hasInventedRouterNumber(
  cleanQuery: string,
  userQuery: string,
  prevUserQuery?: string,
): boolean {
  const cleanNums = cleanQuery.match(/\d+/g) || [];
  if (cleanNums.length === 0) return false;
  const sourceText = `${userQuery || ''} ${prevUserQuery || ''}`;
  const sourceNums = new Set(sourceText.match(/\d+/g) || []);
  for (const raw of cleanNums) {
    const normalized = String(Number(raw));
    if (sourceNums.has(raw) || sourceNums.has(normalized)) continue;
    // Allow 2-digit -> 4-digit year expansion (e.g. "26" -> "2026")
    if (raw.length === 4 && raw.startsWith('20') && sourceNums.has(raw.slice(2))) {
      continue;
    }
    return true;
  }
  return false;
}

const VALID_ACTS = new Set<DiscourseAct>([
  'new_query',
  'followup',
  'topic_shift',
  'repair',
  'reformat_previous',
  'social_or_meta',
]);
const VALID_ROUTES = new Set<ToolRoute>([
  'document_catalog',
  'passage_rag',
  'calculator',
  'account_handoff',
  'clarify',
  'social_or_meta',
]);
const VALID_TEMPORAL = new Set<TemporalScope>([
  'latest',
  'specific_year',
  'historical',
  'none',
]);
const VALID_STYLE = new Set<ResponseStyle>([
  'concise',
  'detailed',
  'table',
  'layman',
]);

export function parseUniversalRouterJson(
  raw: string,
  fallbackQuery: string,
): UniversalRouterDecision | null {
  if (!raw) return null;
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const act = String(parsed.discourse_act || '').trim() as DiscourseAct;
    const route = String(parsed.tool_route || '').trim() as ToolRoute;
    if (!VALID_ACTS.has(act) || !VALID_ROUTES.has(route)) return null;

    const cleanQueryRaw =
      typeof parsed.clean_query === 'string' ? parsed.clean_query.trim() : '';
    const temporalRaw = String(parsed.temporal_scope || 'none').trim() as TemporalScope;
    const styleRaw = String(parsed.style || 'concise').trim() as ResponseStyle;
    let yearFrom =
      typeof parsed.year_from === 'number' && parsed.year_from >= 1990 && parsed.year_from <= 2035
        ? Math.floor(parsed.year_from)
        : null;
    let yearTo =
      typeof parsed.year_to === 'number' && parsed.year_to >= 1990 && parsed.year_to <= 2035
        ? Math.floor(parsed.year_to)
        : null;
    if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) {
      [yearFrom, yearTo] = [yearTo, yearFrom];
    }

    const requestedLimit =
      typeof parsed.requested_limit === 'number' &&
      Number.isFinite(parsed.requested_limit) &&
      parsed.requested_limit >= 1 &&
      parsed.requested_limit <= 15
        ? Math.floor(parsed.requested_limit)
        : null;

    return {
      discourse_act: act,
      tool_route: route,
      clean_query: cleanQueryRaw || fallbackQuery,
      temporal_scope: VALID_TEMPORAL.has(temporalRaw) ? temporalRaw : 'none',
      year_from: yearFrom,
      year_to: yearTo,
      requested_limit: requestedLimit,
      needs_clarification: Boolean(parsed.needs_clarification) || route === 'clarify',
      clarification_hint:
        typeof parsed.clarification_hint === 'string'
          ? parsed.clarification_hint.trim().slice(0, 180)
          : '',
      has_presupposition: Boolean(parsed.has_presupposition),
      style: VALID_STYLE.has(styleRaw) ? styleRaw : 'concise',
      confidence: parsed.confidence === 'high' ? 'high' : 'low',
    };
  } catch {
    return null;
  }
}
