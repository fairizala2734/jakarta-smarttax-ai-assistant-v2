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

export interface StructuredContextResult {
  promptBlock: string;
  relationNotes: string[];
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
      ? ` Syarat: ${item.requirements.slice(0, 4).join('; ')}.`
      : '';
    return `Prosedur layanan (${label}): ${summary}${reqs}`.trim();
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
      counts: { legal_relations: 0, services: 0, forms: 0 },
    };
    if (!query.trim()) return empty;

    const data = await this.loadDomainArtifacts(domain);
    const relationNotes = matchLegalRelations(
      query,
      hits.map((h) => h.title),
      data.legalRelations,
      3,
    );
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
      counts: {
        legal_relations: relationNotes.length,
        services: serviceNotes.length,
        forms: formNotes.length,
      },
    };
  }
}
