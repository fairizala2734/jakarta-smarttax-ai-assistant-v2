import { Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

export type CalcObjectCategory = 'hunian' | 'non_hunian';

export interface CalcAssumptionSources {
  njop: 'user' | 'inherited';
  njoptkp: 'user' | 'default' | 'inherited';
  njkp: 'user' | 'inferred_category' | 'default' | 'inherited';
  tarif: 'user' | 'default' | 'inherited';
  pembebasan: 'user' | 'default' | 'inherited';
  denda: 'user' | 'default' | 'inherited';
}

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
  objectCategory?: CalcObjectCategory;
  scenarioLabel?: string;
  assumptionSources?: CalcAssumptionSources;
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
  tarif_denda_per_bulan_persen: string;
  denda: string;
  total: string;
  object_category?: CalcObjectCategory;
  scenario_label?: string;
  assumption_sources?: CalcAssumptionSources;
  formula_summary: string;
}

export interface CalcScenario {
  label: string;
  object_category: CalcObjectCategory;
  input: PbbCalcInput;
  result: PbbCalcResult;
  markdown: string;
}

export interface DetectedCalculation {
  input: PbbCalcInput;
  result: PbbCalcResult;
  scenarios: CalcScenario[];
  markdown: string;
  inputOnly: boolean;
}

export interface CalcDelta {
  njopTotal?: string;
  njoptkp?: string;
  objectCategory?: CalcObjectCategory;
  njkpPersen?: string;
  tarifPersen?: string;
  pembebasanPersen?: string;
  bulanTerlambat?: number;
  tarifDendaPerBulanPersen?: string;
  explicitNoPembebasan?: boolean;
  isObjectSwitch?: boolean;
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
      tarif_denda_per_bulan_persen: tarifDenda.toFixed(),
      denda: denda.toFixed(),
      total: total.toFixed(),
      ...(input.objectCategory ? { object_category: input.objectCategory } : {}),
      ...(input.scenarioLabel ? { scenario_label: input.scenarioLabel } : {}),
      ...(input.assumptionSources ? { assumption_sources: input.assumptionSources } : {}),
      formula_summary:
        `NJOP (${njopTotal.toFixed()}) - NJOPTKP (${njoptkp.toFixed()}) = NJOPKP (${njopkp.toFixed()}); ` +
        `Dasar Pengenaan (${njkpPersen.toFixed()}%) = ${dasarPengenaan.toFixed()}; ` +
        `Pokok (${tarifPersen.toFixed()}%, pembebasan ${pembebasanPersen.toFixed()}%) = ${pokok.toFixed()}; ` +
        `Denda (${bulan} bln × ${tarifDenda.toFixed()}%) = ${denda.toFixed()}; ` +
        `Total = ${total.toFixed()}`,
    };
  }

  private buildScenarioMarkdown(result: PbbCalcResult, label?: string): string {
    const heading = label
      ? `### ${label}`
      : 'Berikut simulasi perhitungan PBB-P2 (dihitung eksak menggunakan kalkulator deterministik):';
    const lines = [
      heading,
      '',
      `1. **NJOP Total:** ${formatRupiah(result.njop_total)}`,
      `2. **NJOPTKP:** ${formatRupiah(result.njoptkp)}`,
      `3. **NJOPKP (NJOP − NJOPTKP):** ${formatRupiah(result.njopkp)}`,
      `4. **Dasar Pengenaan (${result.njkp_persen}%):** ${formatRupiah(result.dasar_pengenaan)}`,
      `5. **Pokok PBB-P2 (Tarif ${result.tarif_persen}%${Number(result.pembebasan_persen) > 0 ? `, pembebasan ${result.pembebasan_persen}%` : ''}):** **${formatRupiah(result.pokok)}**`,
    ];
    if (result.bulan_terlambat > 0) {
      lines.push(
        `6. **Denda Keterlambatan (${result.bulan_terlambat} bulan × ${result.tarif_denda_per_bulan_persen}%):** **${formatRupiah(result.denda)}**`,
      );
      lines.push(`7. **Total Tagihan (Pokok + Denda):** **${formatRupiah(result.total)}**`);
    }
    return lines.join('\n');
  }

  extractCalcDelta(query: string): CalcDelta {
    const delta: CalcDelta = {};
    const njopMatch = query.match(
      /\bnjop(?:-?nya)?(?:\s+(?:total|objek|rumah|properti|ruko|tanah))?\s*(?:=|adalah|sebesar|senilai|jadi|menjadi|rp\.?)?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(miliar|milyar|m\b|juta|jt\b|ribu|rb\b)?/i,
    );
    if (njopMatch) {
      const parsed = parseIndonesianAmount(njopMatch[1], njopMatch[2]);
      if (parsed && new Decimal(parsed).gt(0)) {
        delta.njopTotal = parsed;
      }
    }

    const njoptkpMatch = query.match(
      /\bnjoptkp(?:-?nya)?\s*(?:=|sebesar|jadi|menjadi|rp\.?)?\s*(?:rp\.?\s*)?(\d+(?:[.,]\d+)*)\s*(miliar|milyar|m\b|juta|jt\b|ribu|rb\b)?/i,
    );
    if (njoptkpMatch) {
      const parsed = parseIndonesianAmount(njoptkpMatch[1], njoptkpMatch[2]);
      if (parsed) delta.njoptkp = parsed;
    }

    const njkpMatch = query.match(
      /\b(?:njkp|persentase\s+penilaian|persentase\s+njop|(?:non[ -]?|selain\s+)?hunian)\s*(?:=|sebesar|jadi|menjadi)?\s*(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );
    if (njkpMatch) {
      delta.njkpPersen = njkpMatch[1].replace(',', '.');
    }

    const tarifMatch = query.match(
      /\btarif(?:\s+pbb(?:-p2)?)?\s*(?:=|sebesar|jadi|menjadi)?\s*(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );
    if (tarifMatch) {
      delta.tarifPersen = tarifMatch[1].replace(',', '.');
    }

    const bulanMatch = query.match(
      /\b(?:telat|terlambat|tunggakan|denda)(?:\s+(?:bayar|membayar|pembayaran))?\s*(?:selama\s*)?(\d{1,2})\s*bulan/i,
    );
    if (bulanMatch) {
      delta.bulanTerlambat = Number(bulanMatch[1]);
    }

    const tarifDendaMatch = query.match(
      /\bdenda\s*(?:sebesar\s*)?(\d+(?:[.,]\d+)?)\s*(?:%|persen)(?:\s*(?:per|\/)\s*bulan)?/i,
    );
    if (tarifDendaMatch) {
      delta.tarifDendaPerBulanPersen = tarifDendaMatch[1].replace(',', '.');
    }

    const pembebasanMatch = query.match(
      /\b(?:pembebasan|pengurangan|keringanan)\s*(?:sebesar\s*)?(\d+(?:[.,]\d+)?)\s*(?:%|persen)/i,
    );
    if (pembebasanMatch) {
      delta.pembebasanPersen = pembebasanMatch[1].replace(',', '.');
    } else if (/\btanpa\s+(?:pembebasan|pengurangan|keringanan)\b/i.test(query)) {
      delta.pembebasanPersen = '0';
      delta.explicitNoPembebasan = true;
    }

    const hasNonHunian =
      /\b(?:non[ -]?hunian|selain\s+hunian|tanah\s+kosong|lahan\s+kosong|kavling|ruko|rumah\s+toko|komersial|kantor|gedung|toko|gudang)\b/i.test(
        query,
      );
    const hasHunian =
      /\b(?:hunian|rumah\s+tinggal|tempat\s+tinggal|dihuni|rumah(?:ku|nya)?|rumah\s+saya|rumah\s+tapak|apartemen|rusun|rumah\s+susun)\b/i.test(
        query,
      );
    // Avoid misclassifying "ruko" (rumah toko) as hunian
    if (hasNonHunian && !(/\b(?:dua\s+skenario|2\s+skenario|hunian\s+atau\s+bukan)\b/i.test(query))) {
      delta.objectCategory = 'non_hunian';
    } else if (hasHunian && !hasNonHunian) {
      delta.objectCategory = 'hunian';
    }

    if (
      /\b(?:ganti\s+(?:objek|ke|jadi)|objek\s+(?:lain|baru)|kalau\s+(?:untuk\s+)?(?:rumah\s+tinggal|rumah\s+tapak|rumah\s+susun|rusun|apartemen|ruko|tanah\s+kosong|kantor|gudang))\b/i.test(
        query,
      )
    ) {
      delta.isObjectSwitch = true;
    }

    return delta;
  }

  private buildDetectedFromInput(
    input: PbbCalcInput,
    query: string,
    dualScenario = false,
  ): DetectedCalculation {
    const asksRegulation =
      /\b(?:resmi|aturan(?:nya)?|peraturan(?:nya)?|dasar\s+hukum(?:nya)?|pasal(?:nya)?|menurut|berdasarkan|regulasi|perda|pergub|kepgub|uu\b|hkpd|sumber|rujukan|syarat)\b/i.test(
        query,
      );
    const footer =
      '\n\n*Catatan: Angka ini merupakan simulasi berdasarkan data yang Anda masukkan; untuk nominal resmi, silakan cek SPPT PBB-P2 Anda.*';

    if (dualScenario) {
      const hunianInput: PbbCalcInput = {
        ...input,
        njkpPersen: '40',
        objectCategory: 'hunian',
        scenarioLabel: 'Skenario 1: Hunian (NJKP 40%)',
      };
      const nonHunianInput: PbbCalcInput = {
        ...input,
        njkpPersen: '60',
        objectCategory: 'non_hunian',
        scenarioLabel: 'Skenario 2: Selain Hunian / Non-Hunian (NJKP 60%)',
      };
      const resHunian = this.calculatePbb(hunianInput);
      const resNonHunian = this.calculatePbb(nonHunianInput);
      const mdHunian = this.buildScenarioMarkdown(resHunian, hunianInput.scenarioLabel);
      const mdNonHunian = this.buildScenarioMarkdown(resNonHunian, nonHunianInput.scenarioLabel);
      const scenarios: CalcScenario[] = [
        {
          label: hunianInput.scenarioLabel!,
          object_category: 'hunian',
          input: hunianInput,
          result: resHunian,
          markdown: mdHunian,
        },
        {
          label: nonHunianInput.scenarioLabel!,
          object_category: 'non_hunian',
          input: nonHunianInput,
          result: resNonHunian,
          markdown: mdNonHunian,
        },
      ];
      return {
        input: hunianInput,
        result: resHunian,
        scenarios,
        markdown: `${mdHunian}\n\n${mdNonHunian}${footer}`,
        inputOnly: !asksRegulation,
      };
    }

    const cat: CalcObjectCategory =
      input.objectCategory || (Number(input.njkpPersen) === 60 ? 'non_hunian' : 'hunian');
    const label =
      input.scenarioLabel ||
      (cat === 'non_hunian' ? 'Selain Hunian / Non-Hunian' : 'Hunian');
    const normalizedInput: PbbCalcInput = {
      ...input,
      objectCategory: cat,
      scenarioLabel: label,
    };
    const result = this.calculatePbb(normalizedInput);
    const md = this.buildScenarioMarkdown(result);
    return {
      input: normalizedInput,
      result,
      scenarios: [
        {
          label,
          object_category: cat,
          input: normalizedInput,
          result,
          markdown: md,
        },
      ],
      markdown: `${md}${footer}`,
      inputOnly: !asksRegulation,
    };
  }

  mergeCalcFollowup(prevInput: PbbCalcInput, currentQuery: string): DetectedCalculation | null {
    if (!prevInput.njopTotal) return null;
    const delta = this.extractCalcDelta(currentQuery);
    const hasAnyDelta =
      delta.njopTotal !== undefined ||
      delta.njoptkp !== undefined ||
      delta.njkpPersen !== undefined ||
      delta.tarifPersen !== undefined ||
      delta.pembebasanPersen !== undefined ||
      delta.bulanTerlambat !== undefined ||
      delta.tarifDendaPerBulanPersen !== undefined ||
      delta.objectCategory !== undefined;
    if (!hasAnyDelta) return null;

    const categoryChanged = Boolean(
      delta.objectCategory &&
        prevInput.objectCategory &&
        delta.objectCategory !== prevInput.objectCategory,
    );
    const switchedObject = Boolean(delta.isObjectSwitch || categoryChanged);

    const nextCategory: CalcObjectCategory =
      delta.objectCategory ||
      prevInput.objectCategory ||
      (Number(prevInput.njkpPersen) === 60 ? 'non_hunian' : 'hunian');

    let nextNjkp: string | number;
    if (delta.njkpPersen !== undefined) {
      nextNjkp = delta.njkpPersen;
    } else if (categoryChanged) {
      nextNjkp = nextCategory === 'non_hunian' ? '60' : '40';
    } else {
      nextNjkp = prevInput.njkpPersen ?? (nextCategory === 'non_hunian' ? '60' : '40');
    }

    const nextInput: PbbCalcInput = {
      njopTotal: delta.njopTotal ?? prevInput.njopTotal,
      njoptkp: delta.njoptkp ?? prevInput.njoptkp ?? 60_000_000,
      objectCategory: nextCategory,
      njkpPersen: nextNjkp,
      tarifPersen: delta.tarifPersen ?? prevInput.tarifPersen ?? '0.5',
      // Do NOT inherit old exemption or late penalty when switching to a different object
      pembebasanPersen: switchedObject
        ? (delta.pembebasanPersen ?? '0')
        : (delta.pembebasanPersen ?? prevInput.pembebasanPersen ?? '0'),
      bulanTerlambat: switchedObject
        ? (delta.bulanTerlambat ?? 0)
        : (delta.bulanTerlambat ?? prevInput.bulanTerlambat ?? 0),
      tarifDendaPerBulanPersen: switchedObject
        ? (delta.tarifDendaPerBulanPersen ?? '1')
        : (delta.tarifDendaPerBulanPersen ?? prevInput.tarifDendaPerBulanPersen ?? '1'),
      assumptionSources: {
        njop: delta.njopTotal !== undefined ? 'user' : 'inherited',
        njoptkp: delta.njoptkp !== undefined ? 'user' : 'inherited',
        njkp:
          delta.njkpPersen !== undefined
            ? 'user'
            : categoryChanged
              ? 'inferred_category'
              : 'inherited',
        tarif: delta.tarifPersen !== undefined ? 'user' : 'inherited',
        pembebasan: delta.pembebasanPersen !== undefined ? 'user' : switchedObject ? 'default' : 'inherited',
        denda:
          delta.bulanTerlambat !== undefined || delta.tarifDendaPerBulanPersen !== undefined
            ? 'user'
            : switchedObject
              ? 'default'
              : 'inherited',
      },
    };

    const dualScenario = /\b(?:dua\s+skenario|2\s+skenario|hunian\s+atau\s+bukan|hunian\s+maupun\s+non[- ]?hunian)\b/i.test(
      currentQuery,
    );
    return this.buildDetectedFromInput(nextInput, currentQuery, dualScenario);
  }

  reconstructFollowupFromHistory(
    history: Array<{ role?: string; content?: string }>,
    currentQuery: string,
    cachedInput?: PbbCalcInput | null,
  ): DetectedCalculation | null {
    // If history is empty (fresh session), NEVER inherit cached state
    if (!Array.isArray(history) || history.length === 0) return null;

    let activeInput: PbbCalcInput | null = cachedInput ?? null;
    if (!activeInput) {
      const userTurns = history
        .filter((h) => h && h.role === 'user' && h.content && h.content.trim() !== currentQuery.trim())
        .slice(-8);
      for (const turn of userTurns) {
        const text = String(turn.content || '');
        const base = this.tryExtractAndCalculate(text);
        if (base) {
          activeInput = base.input;
        } else if (activeInput) {
          const merged = this.mergeCalcFollowup(activeInput, text);
          if (merged) activeInput = merged.input;
        }
      }
    }

    if (!activeInput) return null;
    return this.mergeCalcFollowup(activeInput, currentQuery);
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

    const explicitCalcVerb =
      /\b(?:hitung(?:in|kan)?|itung(?:in|kan)?|simulasi(?:in|kan)?|kalkulasi|estimasi|berapa\s+(?:rupiah|bayar|tagihan|denda|pbb\s+yang\s+harus\s+dibayar))\b/i.test(
        query,
      );
    const dualScenario =
      /\b(?:dua\s+skenario|2\s+skenario|hunian\s+atau\s+bukan|hunian\s+maupun\s+non[- ]?hunian|40\s*%\s*dan\s*60\s*%)\b/i.test(
        query,
      );
    const amountMentions = Array.from(
      query.matchAll(/\b\d+(?:[.,]\d+)?\s*(?:miliar|milyar|m\b|juta|jt\b)/gi),
    );
    const isMultiAssetOrPolicyQuestion =
      !dualScenario &&
      (amountMentions.length >= 2 ||
        /\b(?:2|dua|beberapa|lebih\s+dari\s+satu)\s+(?:aset|objek|rumah|properti)\b/i.test(query) ||
        /(?:\b(?:mana\s+yang|yang\s+mana|apakah\s+(?:masih\s+)?(?:bebas|kena))\b|\b40\s*%\s*(?:atau|\/)\s*60\s*%)/i.test(
          query,
        ));
    if (isMultiAssetOrPolicyQuestion && !explicitCalcVerb) {
      return null;
    }

    const delta = this.extractCalcDelta(query);
    if (!delta.njopTotal) return null;

    const inferredCat: CalcObjectCategory =
      delta.objectCategory || (delta.njkpPersen === '60' ? 'non_hunian' : 'hunian');
    const inferredNjkp = delta.njkpPersen ?? (inferredCat === 'non_hunian' ? '60' : '40');

    const input: PbbCalcInput = {
      njopTotal: delta.njopTotal,
      njoptkp: delta.njoptkp ?? 60_000_000,
      objectCategory: inferredCat,
      njkpPersen: inferredNjkp,
      tarifPersen: delta.tarifPersen ?? '0.5',
      pembebasanPersen: delta.pembebasanPersen ?? '0',
      bulanTerlambat: delta.bulanTerlambat ?? 0,
      tarifDendaPerBulanPersen: delta.tarifDendaPerBulanPersen ?? '1',
      assumptionSources: {
        njop: 'user',
        njoptkp: delta.njoptkp !== undefined ? 'user' : 'default',
        njkp: delta.njkpPersen !== undefined ? 'user' : delta.objectCategory ? 'inferred_category' : 'default',
        tarif: delta.tarifPersen !== undefined ? 'user' : 'default',
        pembebasan: delta.pembebasanPersen !== undefined ? 'user' : 'default',
        denda: delta.bulanTerlambat !== undefined || delta.tarifDendaPerBulanPersen !== undefined ? 'user' : 'default',
      },
    };

    return this.buildDetectedFromInput(input, query, dualScenario);
  }
}

/**
 * Validates that every scenario's verified final amount appears in the LLM answer
 * AND that for multi-scenario answers, labels (hunian/40% vs non-hunian/60%) are not swapped.
 */
export function validateCalculationAnswer(
  answer: string,
  scenarios: CalcScenario[],
): boolean {
  if (!answer.trim() || !scenarios.length) return false;
  const digitsOnly = answer.replace(/[.,\s]/g, '');

  for (const s of scenarios) {
    const expectedDigits = (
      s.result.bulan_terlambat > 0 ? s.result.total : s.result.pokok
    ).split('.')[0];
    if (!digitsOnly.includes(expectedDigits)) return false;
  }

  if (scenarios.length >= 2) {
    const hunian = scenarios.find((s) => s.object_category === 'hunian');
    const nonHunian = scenarios.find((s) => s.object_category === 'non_hunian');
    if (hunian && nonHunian) {
      const hDigits = (hunian.result.bulan_terlambat > 0 ? hunian.result.total : hunian.result.pokok).split('.')[0];
      const nhDigits = (nonHunian.result.bulan_terlambat > 0 ? nonHunian.result.total : nonHunian.result.pokok).split('.')[0];
      if (hDigits !== nhDigits) {
        // Check line/segment-level pairing: ensure hunian label is not paired exclusively with non-hunian total
        const normLines = answer.split(/\n+/).map((l) => ({
          low: l.toLowerCase(),
          digits: l.replace(/[.,\s]/g, ''),
        }));
        for (const line of normLines) {
          const mentionsNonHunian = /\b(?:non[- ]?hunian|selain\s+hunian|ruko|tanah\s+kosong|60\s*%)\b/.test(line.low);
          const mentionsHunianOnly = /\b(?:hunian|rumah\s+tinggal|40\s*%)\b/.test(line.low) && !mentionsNonHunian;
          if (mentionsHunianOnly && line.digits.includes(nhDigits) && !line.digits.includes(hDigits)) {
            return false;
          }
          if (mentionsNonHunian && !/\b40\s*%/.test(line.low) && line.digits.includes(hDigits) && !line.digits.includes(nhDigits)) {
            return false;
          }
        }
      }
    }
  }

  return true;
}
