import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { normalizeLegalQuery } from './legal-parser';
import { SearchHit } from './hybrid-search.service';

export interface LegalRelationItem {
  source_title?: string;
  target_regulation?: string;
  relation?: string;
  page?: number;
  status?: string;
}

export interface ServiceProcedureItem {
  title?: string;
  service_name?: string;
  summary?: string;
  requirements?: string[];
  pdf_url?: string;
  source_url?: string;
  year?: number;
}

export interface FormIndexItem {
  title?: string;
  year?: number;
  pdf_url?: string;
  source_url?: string;
  page_count?: number;
}

export interface VerifiedLegalRelation {
  target_regulation: string;
  target_key: string;
  source_title: string;
  source_pasal: string | null;
  item_letter: string | null;
  action: 'repealed_full' | 'repealed_partial' | 'transitional_conditional' | 'amended';
  condition_note: string | null;
  citation_number: number;
}

export interface StructuredContextResult {
  promptBlock: string;
  relationNotes: string[];
  verifiedRelations: VerifiedLegalRelation[];
  counts: {
    legal_relations: number;
    services: number;
    forms: number;
  };
}

interface DomainCacheEntry {
  loadedAt: number;
  legalRelations: LegalRelationItem[];
  services: ServiceProcedureItem[];
  forms: FormIndexItem[];
}

const REG_KEY_RE =
  /\b(pergub|perda|kepgub|kepbapenda|pmk|pp|uu)\s+(?:nomor\s+)?(\d+)\s+(?:tahun\s+)?(\d{4})\b/gi;

const FULL_REG_MENTION_RE =
  /\b((?:Peraturan\s+(?:Daerah|Gubernur|Pemerintah|Menteri\s+Keuangan)|Keputusan\s+(?:Gubernur|Kepala\s+Badan)|Undang[- ]Undang|Perda|Pergub|Kepgub|PP|PMK|UU)(?:\s+(?:Provinsi\s+)?(?:Daerah\s+Khusus\s+Ibukota\s+|DKI\s+)?Jakarta)?\s+(?:Nomor|No\.?)\s*\d+\s+Tahun\s+\d{4}(?:\s+tentang\s+[^;\n.]{3,120})?)/gi;

export function extractVerifiedRelationsFromHits(
  query: string,
  hits: SearchHit[],
): VerifiedLegalRelation[] {
  if (!query.trim() || !hits.length) return [];
  const queryKeys = extractRegulationKeys(query);
  const queriedLetterMatch = query.match(/\bhuruf\s+([a-z]{1,2})\b/i);
  const queriedLetter = queriedLetterMatch ? queriedLetterMatch[1].toLowerCase() : null;
  if (queryKeys.size === 0 && !queriedLetter) return [];

  const results: VerifiedLegalRelation[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i];
    const citationNumber = i + 1;
    const content = (hit.content || '').replace(/\r/g, '');
    const low = content.toLowerCase();

    const hasRepealVerb = /dicabut\s+dan\s+dinyatakan\s+tidak\s+berlaku|dinyatakan\s+tidak\s+berlaku|\bdicabut\b/.test(low);
    const hasTransitionalVerb =
      /(?:masih\s+)?tetap\s+berlaku\s+(?:sepanjang\s+tidak\s+bertentangan|sampai\s+dengan)/i.test(low);
    const hasPartialVerb = /dicabut\s+sebagian|sebagian\s+dicabut|sepanjang\s+mengatur/i.test(low);
    const hasAmendVerb = /\b(?:diubah\s+dengan|mengubah\s+peraturan)\b/i.test(low);

    if (!hasRepealVerb && !hasTransitionalVerb && !hasAmendVerb) continue;

    // Parse lettered list items (a. ..., b. ..., k. ..., l. ...)
    const letterItems: Array<{ letter: string; text: string }> = [];
    const itemRe = /(?:^|\n)\s*([a-z]{1,2})\.\s+([^\n]+(?:\n(?!\s*[a-z]{1,2}\.\s|\s*(?:Pasal|BAB)\s+\d|\s*dicabut\b)[^\n]+)*)/gim;
    for (const m of content.matchAll(itemRe)) {
      const letter = m[1].toLowerCase();
      const itemText = m[2].replace(/\s+/g, ' ').trim();
      if (itemText.length >= 10) {
        letterItems.push({ letter, text: itemText });
      }
    }

    const resolveAction = (segmentText: string): VerifiedLegalRelation['action'] => {
      const segLow = segmentText.toLowerCase();
      if (/(?:masih\s+)?tetap\s+berlaku\s+(?:sepanjang|sampai)/i.test(segLow) && !hasRepealVerb) {
        return 'transitional_conditional';
      }
      if (hasPartialVerb || /sepanjang\s+mengatur/i.test(segLow)) {
        return 'repealed_partial';
      }
      if (hasRepealVerb) {
        return hasTransitionalVerb && !/dicabut\s+dan\s+dinyatakan\s+tidak\s+berlaku/i.test(low)
          ? 'transitional_conditional'
          : 'repealed_full';
      }
      return hasTransitionalVerb ? 'transitional_conditional' : 'amended';
    };

    const conditionNote = hasTransitionalVerb
      ? 'ketentuan pelaksanaan masih tetap berlaku sepanjang tidak bertentangan dengan peraturan baru'
      : hasPartialVerb
        ? 'pencabutan berlaku sebagian sesuai cakupan pasal'
        : null;

    const sourcePasal = (hit.legal_path || '').replace(/\s{2,}/g, ' ').trim() || null;

    // Case A: Lettered list items present — match by target regulation key OR queried letter
    if (letterItems.length > 0) {
      for (const item of letterItems) {
        const itemKeys = extractRegulationKeys(item.text);
        const matchesQueryKey = Array.from(itemKeys).some((k) => queryKeys.has(k));
        const matchesLetter = Boolean(queriedLetter && item.letter === queriedLetter);
        if (!matchesQueryKey && !matchesLetter) continue;

        const targetKey = matchesQueryKey
          ? Array.from(itemKeys).find((k) => queryKeys.has(k))!
          : Array.from(itemKeys)[0] || `huruf:${item.letter}`;
        const regMention = item.text.match(FULL_REG_MENTION_RE)?.[0]?.trim() || item.text.slice(0, 140);
        const dedupKey = `${targetKey}|${item.letter}|${sourcePasal || ''}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        results.push({
          target_regulation: regMention,
          target_key: targetKey,
          source_title: hit.title,
          source_pasal: sourcePasal,
          item_letter: item.letter,
          action: resolveAction(item.text),
          condition_note: conditionNote,
          citation_number: citationNumber,
        });
      }
    }

    // Case B: Non-lettered repeal/transitional clause mentioning queried regulation directly
    if (queryKeys.size > 0 && results.length === 0) {
      const hitKeys = extractRegulationKeys(content);
      const srcKeys = extractRegulationKeys(hit.title);
      for (const qk of queryKeys) {
        if (!hitKeys.has(qk) || srcKeys.has(qk)) continue;
        const dedupKey = `${qk}|none|${sourcePasal || ''}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const regMention =
          Array.from(content.matchAll(FULL_REG_MENTION_RE))
            .map((m) => m[1].trim())
            .find((txt) => extractRegulationKeys(txt).has(qk)) || qk;
        results.push({
          target_regulation: regMention,
          target_key: qk,
          source_title: hit.title,
          source_pasal: sourcePasal,
          item_letter: null,
          action: resolveAction(content),
          condition_note: conditionNote,
          citation_number: citationNumber,
        });
      }
    }
  }

  return results;
}

export function buildVerifiedLegalOpening(relations: VerifiedLegalRelation[]): string {
  if (!relations.length) return '';
  const rel = relations[0];
  const locParts = [rel.source_title, rel.source_pasal, rel.item_letter ? `huruf ${rel.item_letter}` : null].filter(Boolean);
  const loc = locParts.join(' ');
  const cite = `[${rel.citation_number}]`;
  if (rel.action === 'repealed_full') {
    return `Berdasarkan ${loc} ${cite}, **${rel.target_regulation}** telah **dicabut dan dinyatakan tidak berlaku**.`;
  }
  if (rel.action === 'repealed_partial') {
    return `Berdasarkan ${loc} ${cite}, **${rel.target_regulation}** telah **dicabut sebagian** (${rel.condition_note || 'sesuai ruang lingkup yang diatur'}).`;
  }
  if (rel.action === 'transitional_conditional') {
    return `Berdasarkan ${loc} ${cite}, **${rel.target_regulation}** berstatus **berlaku bersyarat/peralihan** (${rel.condition_note || 'sepanjang tidak bertentangan'}).`;
  }
  return `Berdasarkan ${loc} ${cite}, **${rel.target_regulation}** telah **diubah** oleh peraturan tersebut.`;
}

export function detectLegalConclusionContradiction(
  openingText: string,
  relations: VerifiedLegalRelation[],
): boolean {
  if (!openingText.trim() || !relations.length) return false;
  const rel = relations[0];
  const low = openingText.toLowerCase();

  if (rel.action === 'repealed_full') {
    const deniesRepeal =
      /\b(?:tidak\s+(?:dicabut|tercantum|termasuk\s+dalam\s+daftar\s+yang\s+dicabut)|belum\s+dicabut|masih\s+berlaku(?:\s+secara\s+penuh)?|bukan\s+(?:termasuk|bagian\s+dari)\s+(?:peraturan\s+yang\s+)?dicabut)\b/i.test(
        low,
      );
    if (deniesRepeal) return true;
  }

  // Detect letter-to-regulation misattribution (e.g. V5: attributing Perda 3/2012 to huruf k)
  if (rel.item_letter) {
    const letterMentionRe = new RegExp(`\\bhuruf\\s+${rel.item_letter}\\b`, 'i');
    if (letterMentionRe.test(low)) {
      const mentionedKeys = extractRegulationKeys(openingText);
      const foreignKey = Array.from(mentionedKeys).find(
        (k) => k !== rel.target_key && !extractRegulationKeys(rel.source_title).has(k),
      );
      if (foreignKey) return true;
    }
  }

  return false;
}

const SERVICE_FORM_QUERY_RE =
  /\b(?:syarat|persyaratan|berkas|prosedur|tata\s+cara|formulir|spop|lspop|pendaftaran|pendataan|keberatan|pengurangan|pembetulan|permohonan|pengembalian)\b/i;

export function extractRegulationKeys(text: string): Set<string> {
  const keys = new Set<string>();
  const norm = normalizeLegalQuery(text || '').toLowerCase();
  for (const m of norm.matchAll(REG_KEY_RE)) {
    keys.add(`${m[1]}:${m[2]}:${m[3]}`);
  }
  return keys;
}

export function regulationHierarchyRank(text: string): number {
  const norm = normalizeLegalQuery(text || '').toLowerCase();
  if (/\buu\b|undang[- ]undang/.test(norm)) return 5;
  if (/\bpp\b|peraturan\s+pemerintah/.test(norm)) return 4;
  if (/\b(?:perda|pmk)\b|peraturan\s+(?:daerah|menteri)/.test(norm)) return 3;
  if (/\bpergub\b|peraturan\s+gubernur/.test(norm)) return 2;
  if (/\b(?:kepgub|kepbapenda|kepkaban)\b|keputusan\s+|surat\s+edaran|instruksi/.test(norm)) return 1;
  return 0;
}

export function matchLegalRelations(
  query: string,
  hitTitles: string[],
  relations: LegalRelationItem[],
  maxItems = 3,
): string[] {
  if (!relations.length) return [];
  const queryKeys = extractRegulationKeys(query);
  const topHitKeys = hitTitles.length > 0 ? extractRegulationKeys(hitTitles[0]) : new Set<string>();
  if (queryKeys.size === 0 && topHitKeys.size === 0) return [];

  const notes: string[] = [];
  const seen = new Set<string>();
  for (const rel of relations) {
    if (notes.length >= maxItems) break;
    const target = (rel.target_regulation || '').trim();
    const source = (rel.source_title || '').trim();
    const kind = (rel.relation || '').trim();
    if (!target || !source || !kind) continue;

    // Guard hierarki perundang-undangan RI: regulasi lebih rendah (mis. Kepgub)
    // tidak mungkin mencabut/mengubah regulasi lebih tinggi (Perda, PP, UU).
    const srcRank = regulationHierarchyRank(source);
    const tgtRank = regulationHierarchyRank(target);
    if (srcRank > 0 && tgtRank > 0 && srcRank < tgtRank) continue;

    const targetKeys = extractRegulationKeys(target);
    const lowKind = kind.toLowerCase();
    const isRepeal = lowKind.includes('cabut') || lowKind.includes('tidak berlaku');
    // Amendment notes ("mengubah/diubah") only fire when the user explicitly asked about
    // that regulation in their query (prevents unrelated "Kepgub 458/2026 mengubah Kepgub 857/2025"
    // leaks when Kepgub 857/2025 merely appears as a secondary retrieved hit).
    // Repeal notes ("dicabut") fire on explicit query OR when the top-1 hit itself is repealed.
    const matchedQuery = Array.from(targetKeys).some((k) => queryKeys.has(k));
    const matchedTopHitRepeal = isRepeal && Array.from(targetKeys).some((k) => topHitKeys.has(k));
    if (!matchedQuery && !matchedTopHitRepeal) continue;

    const dedupKey = `${Array.from(targetKeys).join(',')}|${kind}|${source.slice(0, 48).toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const pageNote = rel.page ? ` (hlm. ${rel.page})` : '';
    if (isRepeal) {
      notes.push(
        `Relasi regulasi resmi: ${target} TELAH DICABUT dan TIDAK BERLAKU LAGI oleh ${source}${pageNote}.`,
      );
    } else if (lowKind.includes('ubah')) {
      notes.push(
        `Relasi regulasi resmi: ${target} TELAH DIUBAH oleh ${source}${pageNote} (${source} mengubah ${target}, bukan sebaliknya).`,
      );
    } else {
      notes.push(
        `Relasi regulasi resmi: ${target} terkait (${kind}) dengan ${source}${pageNote}.`,
      );
    }
  }
  return notes;
}

export function matchServicesAndForms(
  query: string,
  services: ServiceProcedureItem[],
  forms: FormIndexItem[],
  maxServices = 2,
  maxForms = 2,
): { serviceNotes: string[]; formNotes: string[] } {
  if (!SERVICE_FORM_QUERY_RE.test(query || '')) {
    return { serviceNotes: [], formNotes: [] };
  }

  const qTokens = new Set(
    (query || '')
      .toLowerCase()
      .match(/[a-z0-9]{3,}/g) || [],
  );

  const scoreText = (text: string): number => {
    const low = text.toLowerCase();
    let score = 0;
    for (const t of qTokens) {
      if (low.includes(t)) score += 1;
    }
    return score;
  };

  const rankedServices = services
    .map((s) => ({
      item: s,
      score: scoreText(
        `${s.title || ''} ${s.service_name || ''} ${s.summary || ''} ${(s.requirements || []).join(' ')}`,
      ),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxServices);

  const serviceNotes = rankedServices.map(({ item }) => {
    const label = item.service_name || item.title || 'Layanan PBB-P2';
    const summary = (item.summary || '').trim().slice(0, 220);
    const reqs = Array.isArray(item.requirements) && item.requirements.length
      ? ` Syarat: ${item.requirements.slice(0, 6).join('; ')}.`
      : '';
    return `Informasi layanan ${label}: ${summary}${reqs}`.trim();
  });

  const rankedForms = forms
    .map((f) => ({
      item: f,
      score: scoreText(`${f.title || ''} ${f.year || ''}`),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxForms);

  const formNotes = rankedForms.map(({ item }) => {
    const yr = item.year ? ` (${item.year})` : '';
    return `Referensi formulir/pedoman: ${item.title || 'Dokumen Formulir'}${yr}.`;
  });

  return { serviceNotes, formNotes };
}

@Injectable()
export class StructuredContextService {
  private readonly logger = new Logger(StructuredContextService.name);
  private readonly cache = new Map<string, DomainCacheEntry>();
  private readonly cacheTtlMs = 60_000;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  invalidateCache(domain?: string) {
    if (domain) {
      this.cache.delete(domain);
    } else {
      this.cache.clear();
    }
  }

  private async loadDomainArtifacts(domain: string): Promise<DomainCacheEntry> {
    const now = Date.now();
    const cached = this.cache.get(domain);
    if (cached && now - cached.loadedAt < this.cacheTtlMs) {
      return cached;
    }

    const entry: DomainCacheEntry = {
      loadedAt: now,
      legalRelations: [],
      services: [],
      forms: [],
    };

    try {
      const res = await this.pool.query<{
        artifact_type: string;
        payload_json: { items?: unknown[] } | null;
      }>(
        `SELECT DISTINCT ON (artifact_path) artifact_type, payload_json
         FROM km_structured_artifacts
         WHERE domain = $1
           AND artifact_type IN ('legal_relations', 'services', 'forms')
         ORDER BY artifact_path, created_at DESC`,
        [domain],
      );

      for (const row of res.rows) {
        const items = Array.isArray(row.payload_json?.items)
          ? row.payload_json!.items
          : [];
        if (row.artifact_type === 'legal_relations') {
          entry.legalRelations.push(...(items as LegalRelationItem[]));
        } else if (row.artifact_type === 'services') {
          entry.services.push(...(items as ServiceProcedureItem[]));
        } else if (row.artifact_type === 'forms') {
          entry.forms.push(...(items as FormIndexItem[]));
        }
      }
    } catch (err) {
      this.logger.warn(`Failed loading structured artifacts for ${domain}: ${String(err)}`);
    }

    this.cache.set(domain, entry);
    return entry;
  }

  async buildPromptNotes(
    query: string,
    domain: string,
    hits: SearchHit[],
  ): Promise<StructuredContextResult> {
    const empty: StructuredContextResult = {
      promptBlock: '',
      relationNotes: [],
      verifiedRelations: [],
      counts: { legal_relations: 0, services: 0, forms: 0 },
    };
    if (!query.trim()) return empty;

    const data = await this.loadDomainArtifacts(domain);
    const dbRelationNotes = matchLegalRelations(
      query,
      hits.map((h) => h.title),
      data.legalRelations,
      3,
    );
    const verifiedRelations = extractVerifiedRelationsFromHits(query, hits);
    const evidenceRelationNotes = verifiedRelations.map((rel) => {
      const loc = [rel.source_title, rel.source_pasal, rel.item_letter ? `huruf ${rel.item_letter}` : null]
        .filter(Boolean)
        .join(' ');
      if (rel.action === 'repealed_full') {
        return `Bukti pencabutan langsung [${rel.citation_number}]: ${rel.target_regulation} TELAH DICABUT dan TIDAK BERLAKU berdasarkan ${loc} (JANGAN menyangkal pencabutan dan JANGAN menukar butir huruf dengan regulasi lain).`;
      }
      if (rel.action === 'repealed_partial') {
        return `Bukti pencabutan sebagian [${rel.citation_number}]: ${rel.target_regulation} dicabut sebagian berdasarkan ${loc}.`;
      }
      if (rel.action === 'transitional_conditional') {
        return `Bukti ketentuan peralihan [${rel.citation_number}]: ${rel.target_regulation} berlaku bersyarat berdasarkan ${loc} (${rel.condition_note || 'sepanjang tidak bertentangan'}).`;
      }
      return `Bukti perubahan [${rel.citation_number}]: ${rel.target_regulation} diubah berdasarkan ${loc}.`;
    });

    const relationNotes = [...evidenceRelationNotes, ...dbRelationNotes].slice(0, 4);
    const { serviceNotes, formNotes } = matchServicesAndForms(
      query,
      data.services,
      data.forms,
      2,
      2,
    );

    const lines = [...relationNotes, ...serviceNotes, ...formNotes];
    if (lines.length === 0) return empty;

    const promptBlock =
      `CATATAN RELASI REGULASI & LAYANAN (fakta pendukung resmi — gunakan hanya jika relevan dengan pertanyaan; JANGAN pernah menyebut istilah internal seperti "Catatan Terstruktur KM"):\n` +
      lines.map((l) => `- ${l}`).join('\n') +
      `\n\n`;

    return {
      promptBlock,
      relationNotes,
      verifiedRelations,
      counts: {
        legal_relations: relationNotes.length,
        services: serviceNotes.length,
        forms: formNotes.length,
      },
    };
  }
}
