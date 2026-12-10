import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

export interface PbbCalcInput {
  njopTotal?: string | number;
  luasTanah?: string | number;
  njopTanahPerM2?: string | number;
  luasBangunan?: string | number;
  njopBangunanPerM2?: string | number;
  njoptkp?: string | number;
  njkpPersen?: string | number;
  tarifPersen?: string | number;
  pembebasanPersen?: string | number;
  bulanTerlambat?: number;
  tarifDendaPerBulanPersen?: string | number;
}

export interface PbbCalcResult {
  njop_total: string;
  njoptkp: string;
  njopkp: string;
  njkp_persen: string;
  dasar_pengenaan: string;
  tarif_persen: string;
  pokok_sebelum_pembebasan: string;
  pembebasan_persen: string;
  pokok: string;
  bulan_terlambat: number;
  denda: string;
  total: string;
  formula_summary: string;
}

export interface DetectedCalculation {
  input: PbbCalcInput;
  result: PbbCalcResult;
  markdown: string;
  inputOnly: boolean;
}

function parseIndonesianAmount(rawNum: string, unit?: string): string | null {
  const cleaned = rawNum.trim().replace(/\s+/g, '');
  let normalized: string;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(cleaned)) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else {
    normalized = cleaned.replace(',', '.');
  }
  try {
    let val = new Decimal(normalized);
    const u = (unit || '').toLowerCase();
    if (u.startsWith('m') || u.includes('miliar') || u.includes('milyar')) {
      val = val.mul(1_000_000_000);
    } else if (u.startsWith('jt') || u.includes('juta')) {
      val = val.mul(1_000_000);
    } else if (u.startsWith('rb') || u.includes('ribu')) {
      val = val.mul(1_000);
    }
    return val.toFixed();
  } catch {
    return null;
  }
}

function formatRupiah(valStr: string): string {
  const d = new Decimal(valStr);
  const [intPart, decPart] = d.toFixed(2).split('.');
  const withDots = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return decPart === '00' ? `Rp ${withDots}` : `Rp ${withDots},${decPart}`;
}

@Injectable()
export class CalculatorService {
  calculatePbb(input: PbbCalcInput): PbbCalcResult {
    Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

    let njopTotal: Decimal;
    if (input.njopTotal !== undefined && input.njopTotal !== null) {
      njopTotal = new Decimal(input.njopTotal);
    } else {
      const lt = new Decimal(input.luasTanah || 0);
      const nt = new Decimal(input.njopTanahPerM2 || 0);
      const lb = new Decimal(input.luasBangunan || 0);
      const nb = new Decimal(input.njopBangunanPerM2 || 0);
      njopTotal = lt.mul(nt).plus(lb.mul(nb));
    }

    const njoptkp = new Decimal(input.njoptkp ?? 60_000_000);
    const njopkp = Decimal.max(0, njopTotal.minus(njoptkp));
    const njkpPersen = new Decimal(input.njkpPersen ?? 100);
    const dasarPengenaan = njopkp.mul(njkpPersen).div(100);
    const tarifPersen = new Decimal(input.tarifPersen ?? '0.5');
    const pokokSebelum = dasarPengenaan.mul(tarifPersen).div(100);

    const pembebasanPersen = Decimal.min(
      100,
      Decimal.max(0, new Decimal(input.pembebasanPersen ?? 0)),
    );
    const pokok = pokokSebelum.mul(new Decimal(100).minus(pembebasanPersen)).div(100);

    const bulan = Math.min(24, Math.max(0, Math.floor(Number(input.bulanTerlambat || 0))));
    const tarifDenda = new Decimal(input.tarifDendaPerBulanPersen ?? 1);
    const denda = pokok.mul(tarifDenda).mul(bulan).div(100);
    const total = pokok.plus(denda);

    return {
      njop_total: njopTotal.toFixed(),
      njoptkp: njoptkp.toFixed(),
      njopkp: njopkp.toFixed(),
      njkp_persen: njkpPersen.toFixed(),
      dasar_pengenaan: dasarPengenaan.toFixed(),
      tarif_persen: tarifPersen.toFixed(),
      pokok_sebelum_pembebasan: pokokSebelum.toFixed(),
      pembebasan_persen: pembebasanPersen.toFixed(),
      pokok: pokok.toFixed(),
      bulan_terlambat: bulan,
      denda: denda.toFixed(),
      total: total.toFixed(),
      formula_summary:
        `NJOP (${njopTotal.toFixed()}) - NJOPTKP (${njoptkp.toFixed()}) = NJOPKP (${njopkp.toFixed()}); ` +
        `Dasar Pengenaan (${njkpPersen.toFixed()}%) = ${dasarPengenaan.toFixed()}; ` +
        `Pokok (${tarifPersen.toFixed()}%, pembebasan ${pembebasanPersen.toFixed()}%) = ${pokok.toFixed()}; ` +
        `Denda (${bulan} bln × ${tarifDenda.toFixed()}%) = ${denda.toFixed()}; ` +
        `Total = ${total.toFixed()}`,
    };
  }

  /**
   * Auto-detects PBB-P2 simulation parameters from a natural Indonesian user query
   * and produces an exact decimal.js calculation worksheet (paritas v1 build_calculation).
   */
  tryExtractAndCalculate(query: string): DetectedCalculation | null {
    if (
      !/\b(?:hitung(?:in|kan)?|itung(?:in|kan)?|simulasi(?:in|kan)?|kalkulasi|estimasi|berapa\s+(?:pbb|pajak|denda|tagihan)|pokok\s+pbb)\b/i.test(
        query,
      )
    ) {
      return null;
    }

    // Do not hijack multi-asset policy/eligibility comparison questions
    // (e.g. "punya 2 aset rumah 1,9M dan tanah kosong 3M, mana yang bebas pokok PBB 100% dan mana 40%/60%?")
    // into a single-object Rupiah calculator unless the user explicitly asks to calculate a Rupiah amount.
    const explicitCalcVerb =
      /\b(?:hitung(?:in|kan)?|itung(?:in|kan)?|simulasi(?:in|kan)?|kalkulasi|estimasi|berapa\s+(?:rupiah|bayar|tagihan|denda|pbb\s+yang\s+harus\s+dibayar))\b/i.test(
        query,
      );
    const amountMentions = Array.from(
      query.matchAll(/\b\d+(?:[.,]\d+)?\s*(?:miliar|milyar|m\b|juta|jt\b)/gi),
    );
    const isMultiAssetOrPolicyQuestion =
      amountMentions.length >= 2 ||
      /\b(?:2|dua|beberapa|lebih\s+dari\s+satu)\s+(?:aset|objek|rumah|properti)\b/i.test(query) ||
      /(?:\b(?:mana\s+yang|yang\s+mana|apakah\s+(?:masih\s+)?(?:bebas|kena))\b|\b40\s*%\s*(?:atau|\/)\s*60\s*%)/i.test(
        query,
      );
    if (isMultiAssetOrPolicyQuestion && !explicitCalcVerb) {
      return null;
    }

    const njopMatch = query.match(
      /\bnjop(?:-?nya)?(?:\s+(?:total|objek|rumah|properti))?\s*(?:=|adalah|sebesar|senilai|rp\.?)?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(miliar|milyar|m\b|juta|jt\b|ribu|rb\b)?/i,
    );
    if (!njopMatch) return null;

    const njopTotal = parseIndonesianAmount(njopMatch[1], njopMatch[2]);
    if (!njopTotal || new Decimal(njopTotal).lte(0)) return null;

    const njoptkpMatch = query.match(
      /\bnjoptkp(?:-?nya)?\s*(?:=|sebesar|rp\.?)?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(miliar|milyar|m\b|juta|jt\b|ribu|rb\b)?/i,
    );
    const njkpMatch = query.match(
      /\b(?:njkp|persentase\s+penilaian|persentase\s+njop|(?:non[ -]?|selain\s+)?hunian)\s*(?:=|sebesar)?\s*(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );
    const tarifMatch = query.match(
      /\btarif\s*(?:=|sebesar)?\s*(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );
    const bulanMatch = query.match(
      /\b(?:telat|terlambat|tunggakan|denda)(?:\s+(?:bayar|membayar|pembayaran))?\s*(?:selama\s*)?(\d{1,2})\s*bulan/i,
    );
    const pembebasanMatch = query.match(
      /\b(?:pembebasan|pengurangan|keringanan)\s*(?:sebesar\s*)?(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );

    let inferredNjkp = '40';
    if (njkpMatch) {
      inferredNjkp = njkpMatch[1].replace(',', '.');
    } else if (
      /\b(?:non[ -]?hunian|selain\s+hunian|tanah\s+kosong|lahan\s+kosong|kavling|ruko|rumah\s+toko|komersial|kantor|gedung|toko|gudang)\b/i.test(
        query,
      )
    ) {
      inferredNjkp = '60';
    } else if (
      /\b(?:hunian|rumah\s+tinggal|tempat\s+tinggal|dihuni|rumah(?:ku|nya)?|rumah\s+saya|rumah\s+tapak|apartemen|rusun)\b/i.test(
        query,
      )
    ) {
      inferredNjkp = '40';
    }

    const input: PbbCalcInput = {
      njopTotal,
      njoptkp: njoptkpMatch
        ? parseIndonesianAmount(njoptkpMatch[1], njoptkpMatch[2]) ?? 60_000_000
        : 60_000_000,
      njkpPersen: inferredNjkp,
      tarifPersen: tarifMatch ? tarifMatch[1].replace(',', '.') : '0.5',
      pembebasanPersen: pembebasanMatch ? pembebasanMatch[1].replace(',', '.') : '0',
      bulanTerlambat: bulanMatch ? Number(bulanMatch[1]) : 0,
    };

    const result = this.calculatePbb(input);
    const asksRegulation =
      /\b(?:resmi|aturan(?:nya)?|peraturan(?:nya)?|dasar\s+hukum(?:nya)?|pasal(?:nya)?|menurut|berdasarkan|regulasi|perda|pergub|kepgub|uu\b|hkpd|sumber|rujukan|syarat)\b/i.test(
        query,
      );

    const lines = [
      'Berikut simulasi perhitungan PBB-P2 (dihitung eksak menggunakan kalkulator deterministik):',
      '',
      `1. **NJOP Total:** ${formatRupiah(result.njop_total)}`,
      `2. **NJOPTKP:** ${formatRupiah(result.njoptkp)}`,
      `3. **NJOPKP (NJOP − NJOPTKP):** ${formatRupiah(result.njopkp)}`,
      `4. **Dasar Pengenaan (${result.njkp_persen}%):** ${formatRupiah(result.dasar_pengenaan)}`,
      `5. **Pokok PBB-P2 (Tarif ${result.tarif_persen}%${Number(result.pembebasan_persen) > 0 ? `, pembebasan ${result.pembebasan_persen}%` : ''}):** **${formatRupiah(result.pokok)}**`,
    ];
    if (result.bulan_terlambat > 0) {
      lines.push(
        `6. **Denda Keterlambatan (${result.bulan_terlambat} bulan × 1%):** **${formatRupiah(result.denda)}**`,
      );
      lines.push(`7. **Total Tagihan (Pokok + Denda):** **${formatRupiah(result.total)}**`);
    }
    lines.push(
      '',
      '*Catatan: Angka ini merupakan simulasi berdasarkan data yang Anda masukkan; untuk nominal resmi, silakan cek SPPT PBB-P2 Anda.*',
    );

    return {
      input,
      result,
      markdown: lines.join('\n'),
      inputOnly: !asksRegulation,
    };
  }
}
