import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';
import { OnnxEmbeddingService } from './onnx-embedding.service';
import { OnnxRerankerService } from './onnx-reranker.service';
import {
  documentMatches,
  expandTaxQuery,
  extractKindAndNumberWithoutYear,
  legalQueries,
  lexicalExpansions,
  normalizeLegalQuery,
  pasalMatchScore,
  passageScore,
  requestedDocumentLabel,
  requestedPasals,
  stripDocumentFilter,
  stripNegatedRegulations,
} from './legal-parser';

export interface SearchHit {
  chunk_id: string;
  document_id: string;
  chunk_index?: number;
  title: string;
  theme_code: string;
  page_number: number | null;
  legal_path: string | null;
  content: string;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
  legal_status: string | null;
  context_role?: 'primary' | 'expanded';
  scores: {
    vector: number;
    fts: number;
    trgm: number;
    pasal_boost: number;
    passage_boost: number;
    rerank_logit: number | null;
    final: number;
  };
}

export interface SearchResponse {
  hits: SearchHit[];
  missing_requested_doc: string | null;
  timings_ms: { embed: number; sql: number; rerank: number; total: number };
  candidates_considered: number;
}

const GENERIC_TITLE_TOPIC_STOPWORDS = new Set([
  'yang', 'dan', 'atau', 'untuk', 'dari', 'pada', 'dengan', 'dalam', 'oleh', 'tentang',
  'atas', 'sebagai', 'adalah', 'bisa', 'dapat', 'harus', 'wajib', 'jika', 'kalau', 'bila',
  'apa', 'berapa', 'bagaimana', 'gimana', 'kapan', 'dimana', 'siapa', 'kenapa', 'mengapa',
  'ada', 'tidak', 'bukan', 'belum', 'sudah', 'masih', 'akan', 'saja', 'aja', 'dong', 'nih',
  'ya', 'min', 'kak', 'pak', 'bu', 'saya', 'aku', 'kita', 'anda', 'kamu', 'ini', 'itu',
  'cara', 'syarat', 'persyaratan', 'berkas', 'dokumen', 'prosedur', 'tata', 'proses', 'langkah',
  'mengajukan', 'ajukan', 'pengajuan', 'minta', 'urus', 'ngurus', 'buat', 'bikin', 'cek',
  'jelaskan', 'jelasin', 'ringkas', 'ringkasin', 'sebutkan', 'sebutin', 'tanya', 'nanya',
  'pajak', 'bumi', 'bangunan', 'perdesaan', 'perkotaan', 'pbb', 'pbbp2', 'daerah', 'dki',
  'jakarta', 'provinsi', 'retribusi', 'peraturan', 'keputusan', 'undang', 'pemerintah',
  'menteri', 'keuangan', 'gubernur', 'kepala', 'badan', 'surat', 'edaran', 'instruksi',
  'pergub', 'perda', 'kepgub', 'pmk', 'kepbapenda', 'ingub', 'nomor', 'tahun', 'pasal',
  'ayat', 'objek', 'subjek', 'tarif', 'nilai', 'jual', 'njop', 'sppt', 'nop',
  'baru', 'lama', 'terbaru', 'sekarang', 'saat', 'hari', 'bulan', 'jenis', 'jumlah', 'total',
  'rumah', 'tinggal', 'tanah', 'kosong', 'ruko', 'apartemen', 'rusun', 'bayar', 'pembayaran',
]);

/**
 * Universal title-topic alignment helper: counts how many distinctive topic terms
 * from the user's query appear in a regulation's official title (ignoring generic
 * tax/administrative stopwords). Helps topical regulations (keberatan, pemeriksaan,
 * penagihan, pembetulan, penilaian, pendaftaran, mutasi, etc.) rank above generic
 * documents without hardcoding per-topic branches or document numbers.
 */
export function computeTitleTopicOverlap(query: string, title: string): number {
  const qTokens = (query || '')
    .toLowerCase()
    .replace(/pbb-?p2/gi, ' ')
    .match(/[a-z]{5,}/g);
  if (!qTokens || qTokens.length === 0) return 0;

  const titleTokens = new Set((title || '').toLowerCase().match(/[a-z]{5,}/g) || []);
  if (titleTokens.size === 0) return 0;

  const seen = new Set<string>();
  let matches = 0;
  for (const tok of qTokens) {
    if (GENERIC_TITLE_TOPIC_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    if (titleTokens.has(tok)) {
      matches += 1;
    }
  }
  return matches;
}

/**
 * Extracts a regulation (number, 4-digit year) pair from free-form shorthand queries
 * (e.g. "peraturan menkeu no71 tahun 2026", "aturan menkeu 71/26", "pgub 11 th 2026")
 * without needing a static slang dictionary.
 */
export function extractNumberYearPair(
  query: string,
): { num: string; year: string } | null {
  const text = (query || '').trim();
  if (!text) return null;
  const expandYear = (raw: string): string | null => {
    if (raw.length === 4) {
      const n = Number(raw);
      return n >= 1990 && n <= 2035 ? raw : null;
    }
    if (raw.length === 2) {
      const n = Number(raw);
      return n >= 10 && n <= 35 ? `20${raw}` : null;
    }
    return null;
  };
  const m1 = text.match(
    /\b(?:no\.?|nomor)\s*(\d{1,4})\s*(?:\/|(?:tahun|thn|th)\.?\s+)((?:19|20)\d{2}|\d{2})\b/i,
  );
  if (m1) {
    const year = expandYear(m1[2]);
    if (year) return { num: String(Number(m1[1])), year };
  }
  const m2 = text.match(/(?<!\/\s*)\b(\d{1,4})\s*\/\s*((?:19|20)\d{2}|\d{2})\b(?!\s*\/)/);
  if (m2) {
    const year = expandYear(m2[2]);
    if (year && (m2[2].length === 4 || !/\b(?:tanggal|tgl)\b/i.test(text))) {
      return { num: String(Number(m2[1])), year };
    }
  }
  const m3 = text.match(
    /\b([a-z.]{2,20})\s+(\d{1,4})\s+(?:tahun|thn|th)\.?\s+((?:19|20)\d{2})\b/i,
  );
  if (
    m3 &&
    !/^(?:juta|ribu|miliar|milyar|triliun|rp|rupiah|persen|pasal|ayat|bulan|hari|objek|rumah|unit|poin|tahap|pajak|pbb|njop|tarif|denda|bayar|selama)$/i.test(
      m3[1],
    )
  ) {
    const year = expandYear(m3[3]);
    if (year) return { num: String(Number(m3[2])), year };
  }
  return null;
}

export interface CatalogDocumentItem {
  document_id: string;
  title: string;
  year: number | null;
  hierarchy_rank: number;
  legal_status: string | null;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
}

export interface DocumentCatalogResponse {
  total_active: number;
  filtered_count: number;
  year_min: number | null;
  year_max: number | null;
  type_counts: Array<{ label: string; count: number }>;
  items: CatalogDocumentItem[];
  sql_ms: number;
}

interface RawRow {
  chunk_id: string;
  document_id: string;
  chunk_index: number;
  title: string;
  theme_code: string;
  page_number: number | null;
  legal_path: string | null;
  content: string;
  source_url: string | null;
  pdf_url: string | null;
  portal_label: string | null;
  pdf_mode: string | null;
  legal_status: string | null;
  score: number;
}

@Injectable()
export class HybridSearchService implements OnApplicationBootstrap {
  private readonly logger = new Logger(HybridSearchService.name);
  private backfillInFlight: Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> | null = null;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly embeddingService: OnnxEmbeddingService,
    private readonly rerankerService: OnnxRerankerService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.embeddingService.isReady()) return;
    const timer = setTimeout(() => {
      void this.backfillMissingEmbeddings()
        .then((res) => {
          if (res.total_missing > 0) {
            this.logger.log(
              `Startup embedding backfill finished: ${res.embedded}/${res.total_missing} chunks in ${res.duration_ms}ms`,
            );
          }
        })
        .catch((err) => {
          this.logger.warn(
            `Startup embedding backfill skipped/failed: ${String(err)}`,
          );
        });
    }, 2000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  async backfillMissingEmbeddings(): Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> {
    if (this.backfillInFlight) {
      return this.backfillInFlight;
    }
    this.backfillInFlight = this.runBackfillMissingEmbeddings().finally(() => {
      this.backfillInFlight = null;
    });
    return this.backfillInFlight;
  }

  private async runBackfillMissingEmbeddings(): Promise<{
    total_missing: number;
    embedded: number;
    duration_ms: number;
  }> {
    const start = Date.now();
    const res = await this.pool.query<{
      id: string;
      title: string;
      legal_path: string | null;
      content: string;
    }>(`
      SELECT c.id, d.title, c.legal_path, c.content
      FROM document_chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.embedding IS NULL AND d.status = 'active'
      ORDER BY c.created_at ASC
    `);

    const rows = res.rows;
    if (rows.length === 0) {
      return { total_missing: 0, embedded: 0, duration_ms: Date.now() - start };
    }

    const batchSize = 16;
    let embedded = 0;

    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      const texts = slice.map(
        (r) =>
          `${r.title}${r.legal_path ? ` — ${r.legal_path}` : ''}\n${r.content}`,
      );
      const vectors = await this.embeddingService.embedPassages(texts);

      for (let j = 0; j < slice.length; j++) {
        const vecLiteral = `[${vectors[j].join(',')}]`;
        await this.pool.query(
          `UPDATE document_chunks SET embedding = $1::vector WHERE id = $2`,
          [vecLiteral, slice[j].id],
        );
        embedded++;
      }
      // Yield between batches so concurrent chat/rerank requests never stutter
      await new Promise((r) => setTimeout(r, 80));
    }

    const durationMs = Date.now() - start;
    this.logger.log(
      `Backfilled ${embedded}/${rows.length} chunk embeddings in ${durationMs}ms`,
    );
    return { total_missing: rows.length, embedded, duration_ms: durationMs };
  }

  /**
   * Public search entrypoint with:
   * - Split comparison (legal_queries) for 2-6 regulations
   * - Missing requested document detection + alternative fallback
   * - Article neighbor expansion (same Pasal adjacent chunks)
   */
  async search(
    query: string,
    domain = 'PBB-P2',
    topK = 6,
  ): Promise<SearchResponse> {
    const t0 = Date.now();

    // 1. Multi-regulation comparison split (paritas v1 legal_queries)
    const splitQueries = legalQueries(query);
    if (splitQueries.length >= 2) {
      const perBranchK = Math.max(2, Math.ceil(topK / splitQueries.length) + 1);
      const branchResults = await Promise.all(
        splitQueries.map((subQ) => this.searchSingle(subQ, domain, perBranchK)),
      );
      const merged: SearchHit[] = [];
      const seen = new Set<string>();
      const maxLen = Math.max(...branchResults.map((b) => b.hits.length));
      for (let idx = 0; idx < maxLen; idx++) {
        for (const br of branchResults) {
          const hit = br.hits[idx];
          if (hit && !seen.has(hit.chunk_id)) {
            seen.add(hit.chunk_id);
            merged.push(hit);
          }
        }
      }
      const missingDocs = branchResults
        .map((b) => b.missing_requested_doc)
        .filter((x): x is string => Boolean(x));

      return {
        hits: merged.slice(0, topK),
        missing_requested_doc: missingDocs.length ? missingDocs.join(', ') : null,
        timings_ms: {
          embed: branchResults.reduce((s, b) => s + b.timings_ms.embed, 0),
          sql: branchResults.reduce((s, b) => s + b.timings_ms.sql, 0),
          rerank: branchResults.reduce((s, b) => s + b.timings_ms.rerank, 0),
          total: Date.now() - t0,
        },
        candidates_considered: branchResults.reduce(
          (s, b) => s + b.candidates_considered,
          0,
        ),
      };
    }

    return this.searchSingle(query, domain, topK);
  }

  private async hasMatchingDocument(query: string, domain: string): Promise<boolean> {
    const res = await this.pool.query<{ title: string }>(
      `SELECT title FROM documents WHERE status = 'active' AND theme_code = $1`,
      [domain],
    );
    return res.rows.some((r) => documentMatches(query, r.title));
  }

  private async expandArticleNeighbors(
    primaryHits: SearchHit[],
    maxExpanded = 4,
  ): Promise<SearchHit[]> {
    if (primaryHits.length === 0 || maxExpanded <= 0) return primaryHits;
    const seen = new Set(primaryHits.map((h) => h.chunk_id));
    const expanded: SearchHit[] = [];

    for (const hit of primaryHits.slice(0, 3)) {
      if (expanded.length >= maxExpanded) break;
      if (hit.chunk_index === undefined || !hit.legal_path) continue;
      const pasalMatch = hit.legal_path.match(/\bpasal\s+\d+\b/i);
      if (!pasalMatch) continue;
      const pasalPrefix = pasalMatch[0];

      const res = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          0.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE c.document_id = $1
           AND c.chunk_index BETWEEN $2 AND $3
           AND c.chunk_index <> $4
           AND (c.legal_path ILIKE $5 OR c.legal_path ILIKE $6)
         ORDER BY c.chunk_index ASC
         LIMIT 6`,
        [
          hit.document_id,
          Math.max(0, hit.chunk_index - 3),
          hit.chunk_index + 3,
          hit.chunk_index,
          pasalPrefix,
          `${pasalPrefix} %`,
        ],
      );

      for (const row of res.rows) {
        if (seen.has(row.chunk_id) || expanded.length >= maxExpanded) continue;
        seen.add(row.chunk_id);
        expanded.push({
          chunk_id: row.chunk_id,
          document_id: row.document_id,
          chunk_index: row.chunk_index,
          title: row.title,
          theme_code: row.theme_code,
          page_number: row.page_number,
          legal_path: row.legal_path,
          content: row.content,
          source_url: row.source_url,
          pdf_url: row.pdf_url,
          portal_label: row.portal_label,
          pdf_mode: row.pdf_mode,
          legal_status: row.legal_status,
          context_role: 'expanded',
          scores: {
            vector: 0,
            fts: 0,
            trgm: 0,
            pasal_boost: hit.scores.pasal_boost,
            passage_boost: 0,
            rerank_logit: hit.scores.rerank_logit,
            final: hit.scores.final - 0.01,
          },
        });
      }
    }

    return [...primaryHits, ...expanded];
  }

  private async searchSingle(
    rawQuery: string,
    domain: string,
    topK: number,
  ): Promise<SearchResponse> {
    const t0 = Date.now();

    // Check missing requested document (paritas v1 missing_requested_doc)
    let missingRequestedDoc: string | null = null;
    let query = rawQuery;
    const requestedLabel = requestedDocumentLabel(rawQuery);
    if (requestedLabel) {
      const exists = await this.hasMatchingDocument(rawQuery, domain);
      if (!exists) {
        missingRequestedDoc = requestedLabel;
        const altQuery = stripDocumentFilter(rawQuery);
        if (altQuery.length >= 3) {
          query = altQuery;
        }
      }
    }

    const expandedQuery = expandTaxQuery(query);
    const normQuery = normalizeLegalQuery(query);
    const pasals = requestedPasals(query);
    const lexTerms = lexicalExpansions(query);
    const ftsQueryText = [normQuery, ...lexTerms].join(' ').trim();

    // 1. Vector embedding
    const tEmbedStart = Date.now();
    let queryVecLiteral: string | null = null;
    if (this.embeddingService.isReady()) {
      const vec = await this.embeddingService.embedQuery(expandedQuery);
      queryVecLiteral = `[${vec.join(',')}]`;
    }
    const embedMs = Date.now() - tEmbedStart;

    // 2. Hybrid SQL: pgvector HNSW + tsvector GIN + pg_trgm GIN + Pasal & Explicit Doc match
    const tSqlStart = Date.now();
    const effectiveQuery = stripNegatedRegulations(query);
    const effectiveNorm = effectiveQuery.toLowerCase();
    const docRefMatch = effectiveNorm.match(
      /\b(pergub|perda|kepgub|kepbapenda|pmk|pp|uu)\s+(?:nomor\s+)?(\d+)\s+(?:tahun\s+)?(\d{4})\b/i,
    );
    const isHkpdQuery = /\b(?:uu|undang[ -]undang)\s+hkpd\b/i.test(effectiveNorm);
    const fullKindMap: Record<string, string> = {
      pergub: 'peraturan gubernur',
      perda: 'peraturan daerah',
      kepgub: 'keputusan gubernur',
      kepbapenda: 'keputusan kepala badan',
      pmk: 'peraturan menteri keuangan',
      pp: 'peraturan pemerintah',
      uu: 'undang-undang',
    };
    // Use exact word-boundary regex so "Nomor 7 Tahun 2025" NEVER substring-matches 17, 27, 71, or 857
    const docPattern = docRefMatch
      ? `${fullKindMap[docRefMatch[1].toLowerCase()] || docRefMatch[1]}.*\\mNomor\\s+${Number(docRefMatch[2])}\\s+Tahun\\s+${docRefMatch[3]}\\M`
      : isHkpdQuery
        ? 'undang-?undang.*\\mNomor\\s+1\\s+Tahun\\s+2022\\M'
        : null;

    // Zero-dictionary SQL fallback:
    // (a) Year-less explicit doc like "pmk no7" -> latest active PMK Nomor 7 Tahun YYYY
    // (b) Unstandardized shorthand like "aturan menkeu 71/26" -> Nomor + Tahun + pg_trgm similarity
    let fuzzyDocId: string | null = null;
    if (!docPattern) {
      const kindNum = extractKindAndNumberWithoutYear(effectiveQuery);
      if (kindNum) {
        const fullKind = fullKindMap[kindNum.kind] || kindNum.kind;
        const kindRes = await this.pool.query<{ id: string }>(
          `SELECT id
           FROM documents
           WHERE status = 'active' AND theme_code = $1
             AND title ~* $2
           ORDER BY COALESCE((regexp_match(title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC
           LIMIT 1`,
          [domain, `${fullKind}.*\\mNomor\\s+${kindNum.num}\\s+Tahun\\s+\\d{4}\\M`],
        );
        if (kindRes.rows.length === 1) {
          fuzzyDocId = kindRes.rows[0].id;
        }
      }
      if (!fuzzyDocId) {
        const pair = extractNumberYearPair(effectiveQuery);
        if (pair) {
          const fuzzyRes = await this.pool.query<{ id: string; sim: number }>(
            `SELECT id, similarity(title, $3)::float AS sim
             FROM documents
             WHERE status = 'active' AND theme_code = $1
               AND title ~* $2
             ORDER BY sim DESC
             LIMIT 2`,
            [domain, `\\mNomor\\s+${pair.num}\\s+Tahun\\s+${pair.year}\\M`, effectiveQuery],
          );
          if (fuzzyRes.rows.length === 1) {
            fuzzyDocId = fuzzyRes.rows[0].id;
          } else if (
            fuzzyRes.rows.length >= 2 &&
            fuzzyRes.rows[0].sim >= 0.08 &&
            fuzzyRes.rows[0].sim >= fuzzyRes.rows[1].sim + 0.03
          ) {
            fuzzyDocId = fuzzyRes.rows[0].id;
          }
        }
      }
    }
    const hasExplicitDoc = Boolean(docPattern || fuzzyDocId);

    const [vecRows, ftsRows, trgmRows, pasalRows, docRows] = await Promise.all([
      queryVecLiteral
        ? this.pool
            .query<RawRow>(
              `SELECT
                c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                c.page_number, c.legal_path, c.content,
                d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                (1 - (c.embedding <=> $1::vector))::float AS score
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.status = 'active' AND d.theme_code = $2 AND c.embedding IS NOT NULL
               ORDER BY c.embedding <=> $1::vector ASC
               LIMIT 30`,
              [queryVecLiteral, domain],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),

      this.pool
        .query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            ts_rank_cd(c.tsv, plainto_tsquery('indonesian', $1))::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active' AND d.theme_code = $2
             AND c.tsv @@ plainto_tsquery('indonesian', $1)
           ORDER BY score DESC
           LIMIT 30`,
          [ftsQueryText, domain],
        )
        .then((r) => r.rows),

      this.pool
        .query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            similarity(c.content, $1)::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active' AND d.theme_code = $2
             AND similarity(c.content, $1) > 0.05
           ORDER BY score DESC
           LIMIT 20`,
          [normQuery, domain],
        )
        .then((r) => r.rows),

      pasals.size > 0
        ? this.pool
            .query<RawRow>(
              `SELECT
                c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                c.page_number, c.legal_path, c.content,
                d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                1.0::float AS score
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.status = 'active' AND d.theme_code = $1
                 AND (c.legal_path ~* $2 OR c.content ~* $2)
               LIMIT 25`,
              [domain, `\\mPasal\\s+(${Array.from(pasals).join('|')})\\M`],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),

      (docPattern || fuzzyDocId) && queryVecLiteral
        ? this.pool
            .query<RawRow>(
              fuzzyDocId
                ? `SELECT
                    c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                    c.page_number, c.legal_path, c.content,
                    d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                    (1 - (c.embedding <=> $1::vector))::float AS score
                   FROM document_chunks c
                   JOIN documents d ON d.id = c.document_id
                   WHERE d.status = 'active' AND d.theme_code = $2
                     AND d.id = $3 AND c.embedding IS NOT NULL
                   ORDER BY c.embedding <=> $1::vector ASC
                   LIMIT 20`
                : `SELECT
                    c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                    c.page_number, c.legal_path, c.content,
                    d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                    (1 - (c.embedding <=> $1::vector))::float AS score
                   FROM document_chunks c
                   JOIN documents d ON d.id = c.document_id
                   WHERE d.status = 'active' AND d.theme_code = $2
                     AND d.title ~* $3 AND c.embedding IS NOT NULL
                   ORDER BY c.embedding <=> $1::vector ASC
                   LIMIT 20`,
              [queryVecLiteral, domain, fuzzyDocId ?? docPattern],
            )
            .then((r) => r.rows)
        : Promise.resolve([] as RawRow[]),
    ]);
    const sqlMs = Date.now() - tSqlStart;

    // 3. Merge + RRF + Legal Boost
    const map = new Map<string, SearchHit>();
    const upsert = (row: RawRow) => {
      let existing = map.get(row.chunk_id);
      if (!existing) {
        existing = {
          chunk_id: row.chunk_id,
          document_id: row.document_id,
          chunk_index: row.chunk_index,
          title: row.title,
          theme_code: row.theme_code,
          page_number: row.page_number,
          legal_path: row.legal_path,
          content: row.content,
          source_url: row.source_url,
          pdf_url: row.pdf_url,
          portal_label: row.portal_label,
          pdf_mode: row.pdf_mode,
          legal_status: row.legal_status,
          context_role: 'primary',
          scores: {
            vector: 0,
            fts: 0,
            trgm: 0,
            pasal_boost: 0,
            passage_boost: 0,
            rerank_logit: null,
            final: 0,
          },
        };
        map.set(row.chunk_id, existing);
      }
      return existing;
    };

    const rrfK = 60;
    vecRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.vector = r.score;
      h.scores.final += 1.0 / (rrfK + idx + 1);
    });
    ftsRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.fts = r.score;
      h.scores.final += 0.9 / (rrfK + idx + 1);
    });
    trgmRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.trgm = r.score;
      h.scores.final += 0.5 / (rrfK + idx + 1);
    });
    pasalRows.forEach((r) => {
      upsert(r);
    });
    docRows.forEach((r, idx) => {
      const h = upsert(r);
      h.scores.vector = Math.max(h.scores.vector, r.score);
      h.scores.final += 1.1 / (rrfK + idx + 1);
    });

    const asksLatePenalty =
      !docPattern &&
      /\b(?:denda|telat|terlambat|keterlambatan|sanksi\s+(?:bunga|administratif)|bunga\s+(?:keterlambatan|per\s+bulan|tunggakan)|menunggak|nunggak)\b/i.test(
        normQuery,
      ) &&
      !/\b(?:pembebasan|penghapusan)\s+sanksi\b/i.test(normQuery);
    const asksSanctionRate =
      asksLatePenalty ||
      (!docPattern &&
        /\b(?:angsuran|mencicil|cicil|ditunda|penundaan)\b/i.test(normQuery) &&
        !/\b(?:pembebasan|penghapusan)\s+sanksi\b/i.test(normQuery));
    const asksKeberatan = !docPattern && /\bkeberatan\b/i.test(normQuery);
    const asksKelebihan =
      !docPattern &&
      /\b(?:kelebihan\s+pembayaran|kelebihan\s+bayar|lebih\s+bayar|restitusi|bayar\s+dua\s+kali|double\s+bayar|bayar\s+ganda|salah\s+transfer|balikin\s+uang|kembalikan\s+uang)\b/i.test(
        normQuery,
      );
    const asksPemindahbukuan = /\b(?:pemindahbukuan|pbk)\b/i.test(normQuery);
    const asksTanahKosong =
      !docPattern &&
      (/\btanah\s+kosong\b/i.test(normQuery) ||
        /\b(?:persentase\s+(?:njop|njkp)|njkp\s+(?:hunian|non-?hunian))\b/i.test(normQuery) ||
        (/40\s*%/i.test(query) && /60\s*%/i.test(query)));
    const asksJatuhTempo =
      !docPattern &&
      /\b(?:jatuh\s+tempo|batas\s+waktu\s+(?:bayar|pembayaran|penyetoran)|tenggat\s+(?:bayar|pembayaran))\b/i.test(
        normQuery,
      );
    const asksRepealStatus =
      hasExplicitDoc &&
      /\b(?:masih\s+berlaku|sudah\s+dicabut|dicabut|berlaku\s+sekarang|pengganti(?:nya)?)\b/i.test(
        query,
      );
    const asksHistoricalYear = /\b20(?:1\d|2[0-3])\b/.test(query);
    const asksExemption =
      !hasExplicitDoc &&
      !asksHistoricalYear &&
      /\b(?:pembebasan\b|keringanan\b|pengurangan\b|bebas\s+(?:pbb\b|100%|pajak\b|pokok\b))/i.test(
        normQuery,
      );
    const asksServiceSyarat =
      !docPattern &&
      !asksExemption &&
      /\b(?:syarat|persyaratan|dokumen|berkas)\b/i.test(normQuery) &&
      /\b(?:pendaftaran|mendaftarkan|daftar|pemecahan|pecah\s+sertifikat|penggabungan|pembatalan|pembetulan|mutasi|balik\s+nama|keberatan|pengembalian|restitusi|salinan|permohonan|pengajuan|objek\s+(?:pbb-?p2\s+)?baru|sppt)\b/i.test(
        normQuery,
      );

    if (asksSanctionRate) {
      const sanctionRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND c.content ~* '(sanksi administratif berupa bunga|bunga sebesar)'
           AND c.content ~* '(per bulan|paling lama 24)'
           AND c.content !~* '(pembebasan sanksi|penghapusan sanksi)'
         ORDER BY
           CASE WHEN d.title ~* '(Nomor 1 Tahun 2024|Nomor 35 Tahun 2023)' THEN 0 ELSE 1 END,
           c.page_number ASC
         LIMIT 6`,
        [domain],
      );
      sanctionRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.2 / (rrfK + idx + 1);
      });
    }

    if (asksKelebihan) {
      const kelebihanRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'kelebihan pembayaran'
         ORDER BY
           CASE WHEN d.title ~* 'Nomor 86 Tahun 2020' THEN 0 ELSE 1 END,
           CASE WHEN COALESCE(c.legal_path, '') ~* '^pasal\\s+1\\b' THEN 1 ELSE 0 END,
           c.page_number ASC,
           c.chunk_index ASC
         LIMIT 6`,
        [domain],
      );
      kelebihanRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.4 / (rrfK + idx + 1);
      });
    }

    if (asksPemindahbukuan && !asksKelebihan && !docPattern) {
      const pbkRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'pemindahbukuan'
         ORDER BY
           CASE WHEN d.title ~* 'Nomor 527 Tahun 2026' THEN 0 ELSE 1 END,
           c.page_number ASC,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      pbkRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksServiceSyarat) {
      const syaratRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'persyaratan administrasi pelayanan'
         ORDER BY c.page_number ASC, c.chunk_index ASC
         LIMIT 6`,
        [domain],
      );
      syaratRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.1 / (rrfK + idx + 1);
      });
    }

    if (asksExemption) {
      const currentExemptionRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'Nomor 339 Tahun 2026'
         ORDER BY
           CASE
             WHEN c.content ~* '(pembebasan pokok|2\\.000\\.000\\.000|650\\.000\\.000)' THEN 0
             WHEN c.content ~* '(pengurangan pokok|keringanan pokok)' THEN 1
             ELSE 2
           END,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      currentExemptionRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksTanahKosong) {
      const tanahKosongRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND d.title ~* 'persentase nilai jual objek pajak'
           AND COALESCE(c.legal_path, '') ~* '^pasal\\s+[23]\\b'
         ORDER BY
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 5`,
        [domain],
      );
      tanahKosongRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    if (asksJatuhTempo) {
      const jatuhTempoRes = await this.pool.query<RawRow>(
        `SELECT
          c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
          c.page_number, c.legal_path, c.content,
          d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
          1.0::float AS score
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.status = 'active'
           AND d.theme_code = $1
           AND (
             d.title ~* '(jatuh tempo|batas waktu pembayaran)'
             OR c.content ~* '(tanggal jatuh tempo pembayaran|paling lama 6 \\(enam\\) bulan|batas waktu pembayaran atau penyetoran)'
           )
         ORDER BY
           CASE WHEN d.title ~* '(jatuh tempo|batas waktu pembayaran)' THEN 0 ELSE 1 END,
           COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
           c.chunk_index ASC
         LIMIT 4`,
        [domain],
      );
      jatuhTempoRes.rows.forEach((r, idx) => {
        const h = upsert(r);
        h.scores.final += 1.3 / (rrfK + idx + 1);
      });
    }

    const repealEvidenceIds = new Set<string>();
    if (asksRepealStatus) {
      const pair = extractNumberYearPair(query);
      if (pair) {
        const queryRank =
          /\b(?:uu|undang-?undang)\b/i.test(query)
            ? 5
            : /\b(?:pp|peraturan\s+pemerintah)\b/i.test(query)
              ? 4
              : /\b(?:perda|peraturan\s+daerah|pmk|peraturan\s+menteri)\b/i.test(query)
                ? 3
                : /\b(?:pergub|peraturan\s+gubernur)\b/i.test(query)
                  ? 2
                  : 1;
        const repealRes = await this.pool.query<RawRow>(
          `SELECT
            c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
            c.page_number, c.legal_path, c.content,
            d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
            1.0::float AS score
           FROM document_chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.status = 'active'
             AND d.theme_code = $1
             AND d.title !~* $2
             AND c.content ~* $2
             AND (
               CASE
                 WHEN d.title ~* '^(undang-?undang|uu\\b)' THEN 5
                 WHEN d.title ~* '^(peraturan\\s+pemerintah|pp\\b)' THEN 4
                 WHEN d.title ~* '^(peraturan\\s+daerah|perda\\b|peraturan\\s+menteri|pmk\\b)' THEN 3
                 WHEN d.title ~* '^(peraturan\\s+gubernur|pergub\\b)' THEN 2
                 ELSE 1
               END
             ) >= $3
           ORDER BY
             CASE WHEN c.content ~* '(dicabut|tidak berlaku)' THEN 0 ELSE 1 END,
             CASE WHEN COALESCE(c.legal_path, '') ~* 'pasal\\s+(?:1[0-2]\\d|penutup)' THEN 0 ELSE 1 END,
             COALESCE((regexp_match(d.title, 'Tahun\\s+(\\d{4})', 'i'))[1]::int, 0) DESC,
             c.chunk_index ASC
           LIMIT 3`,
          [domain, `Nomor\\s+${pair.num}\\s+Tahun\\s+${pair.year}`, queryRank],
        );
        repealRes.rows.forEach((r, idx) => {
          const h = upsert(r);
          repealEvidenceIds.add(h.chunk_id);
          h.scores.final += 1.5 / (rrfK + idx + 1);
        });
        // If the matched repeal article splits across adjacent chunks (e.g. list of revoked
        // regulations in chunk N and "dicabut dan dinyatakan tidak berlaku" in chunk N+1),
        // fetch chunk N+1 so the LLM has the explicit revocation clause.
        const splitTop = repealRes.rows.find(
          (r) => !/(?:dicabut|tidak\s+berlaku)/i.test(r.content) && r.chunk_index !== undefined,
        );
        if (splitTop) {
          const contRes = await this.pool.query<RawRow>(
            `SELECT
              c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
              c.page_number, c.legal_path, c.content,
              d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
              1.0::float AS score
             FROM document_chunks c
             JOIN documents d ON d.id = c.document_id
             WHERE d.id = $1 AND c.chunk_index = $2
               AND c.content ~* '(dicabut|tidak berlaku)'
             LIMIT 1`,
            [splitTop.document_id, splitTop.chunk_index + 1],
          );
          contRes.rows.forEach((r) => {
            // Stitch chunk N+1 directly onto chunk N so the full revocation clause
            // (list of revoked regulations + "dicabut dan dinyatakan tidak berlaku")
            // stays in one contiguous, properly ordered citation instead of two out-of-order hits.
            const parentHit = map.get(splitTop.chunk_id);
            if (parentHit && !parentHit.content.includes(r.content.slice(0, 40))) {
              parentHit.content = `${parentHit.content.trim()}\n${r.content.trim()}`;
            }
          });
        }
      }
    }

    const allCandidates = Array.from(map.values()).filter((h) =>
      repealEvidenceIds.has(h.chunk_id)
        ? true
        : fuzzyDocId
          ? h.document_id === fuzzyDocId
          : documentMatches(query, h.title),
    );
    const poolCandidates =
      allCandidates.length > 0 ? allCandidates : Array.from(map.values());

    const asksSummary =
      /\b(?:ringkas|rangkum|poin-poin|poin\s+utama|poin\s+inti|inti\s+dari|fungsi\s+utama|bandingkan)\b/i.test(
        normQuery,
      );
    const asksDef =
      /\b(?:apa\s+itu|pengertian|definisi|yang\s+dimaksud|pasal\s+1\b)\b/i.test(
        normQuery,
      );

    for (const hit of poolCandidates) {
      hit.scores.pasal_boost = pasalMatchScore(hit.content, hit.legal_path, pasals);
      hit.scores.passage_boost = Math.max(0, passageScore(query, hit.content, hit.title));
      const titleLower = hit.title.toLowerCase();
      const isRepealedPerda16 =
        !docPattern &&
        /peraturan\s+daerah\s+nomor\s+16\s+tahun\s+2011/.test(titleLower);

      if (!docPattern) {
        // Gentle recency preference: current 2024-2026 regulations outrank older 2012-2022 stimulus/SEs
        // Skip recency penalty for active procedural/sanction regs (e.g. Pergub 115/2017 Keberatan, Pergub 86/2020 Kelebihan, PP 35/2023)
        if (/\b202[4-9]\b/.test(titleLower)) {
          if (!asksSanctionRate || /nomor\s+1\s+tahun\s+2024/.test(titleLower)) {
            hit.scores.passage_boost += 6;
          }
        } else if (/\b(?:201\d|202[0-2])\b/.test(titleLower)) {
          const isActiveKeberatanReg =
            asksKeberatan && /keberatan\s+pajak\s+daerah/.test(titleLower);
          const isActiveKelebihanReg =
            asksKelebihan && /kelebihan\s+pembayaran/.test(titleLower);
          if (!isActiveKeberatanReg && !isActiveKelebihanReg) {
            hit.scores.passage_boost = Math.max(0, hit.scores.passage_boost - 3);
            if (!asksDef && /^pasal\s+1\b/i.test((hit.legal_path || '').trim())) {
              hit.scores.passage_boost = Math.max(0, hit.scores.passage_boost - 6);
            }
          }
        }
        if (isRepealedPerda16) {
          hit.scores.passage_boost -= 12;
        }
      }
      if (
        asksSummary &&
        !asksDef &&
        /^pasal\s+1\b/i.test((hit.legal_path || '').trim())
      ) {
        hit.scores.passage_boost -= 6;
      }
      const isPenalizedOldExemption =
        asksExemption &&
        (titleLower.includes('pembebasan') || titleLower.includes('keringanan')) &&
        /\b(?:201\d|202[0-3])\b/.test(titleLower);
      if (
        !docPattern &&
        !isRepealedPerda16 &&
        !isPenalizedOldExemption &&
        !/^pasal\s+1\b/i.test((hit.legal_path || '').trim())
      ) {
        const topicOverlap = computeTitleTopicOverlap(query, hit.title);
        if (topicOverlap > 0) {
          hit.scores.passage_boost += Math.min(12, topicOverlap * 6);
        }
      }
      if (asksKelebihan && /kelebihan\s+pembayaran/.test(titleLower)) {
        hit.scores.passage_boost += 12;
      }
      if (
        asksTanahKosong &&
        /persentase\s+nilai\s+jual\s+objek\s+pajak/.test(titleLower)
      ) {
        hit.scores.passage_boost += 14;
      }
      if (
        asksServiceSyarat &&
        /persyaratan\s+administrasi\s+pelayanan/.test(titleLower)
      ) {
        hit.scores.passage_boost += 12;
      }
      if (asksExemption) {
        const isCurrentKebijakanPbb =
          /kebijakan\s+pajak\s+bumi\s+dan\s+bangunan.*202[5-9]/.test(titleLower);
        if (
          isCurrentKebijakanPbb ||
          titleLower.includes('pembebasan') ||
          titleLower.includes('keringanan')
        ) {
          if (/\b202[5-9]\b/.test(titleLower)) {
            hit.scores.passage_boost += 18;
          } else if (/\b2024\b/.test(titleLower)) {
            hit.scores.passage_boost += 10;
          } else if (/\b(?:201\d|202[0-3])\b/.test(titleLower)) {
            hit.scores.passage_boost -= 8;
          }
        }
      }
      hit.scores.final +=
        hit.scores.pasal_boost * 0.04 + hit.scores.passage_boost * 0.015;
    }

    poolCandidates.sort((a, b) => b.scores.final - a.scores.final);
    const toRerank = poolCandidates.slice(0, 20);

    // 4. ONNX Reranker (profile-isolated weights via ProfileStrategy)
    const rw = getProfileStrategy(loadAppConfig().aiProfile).retrievalWeights;
    const tRerankStart = Date.now();
    const protectedChunkIds = new Set<string>();
    if (this.rerankerService.isReady() && toRerank.length > 0) {
      const rerankScores = await this.rerankerService.rerank(
        query,
        toRerank.map((h) => ({
          id: h.chunk_id,
          text: `${h.title}${h.legal_path ? ` (${h.legal_path})` : ''}\n${h.content}`,
        })),
      );
      for (const hit of toRerank) {
        const logit = rerankScores.get(hit.chunk_id);
        if (logit !== undefined) {
          hit.scores.rerank_logit = Number(logit.toFixed(4));
          const repealedPenalty =
            !docPattern &&
            /peraturan\s+daerah\s+nomor\s+16\s+tahun\s+2011/i.test(hit.title)
              ? rw.repealedPenalty
              : 0;
          const legalPathTrim = (hit.legal_path || '').trim();
          const isPerda1CorePbb =
            /peraturan\s+daerah\s+nomor\s+1\s+tahun\s+2024/i.test(hit.title) &&
            /^pasal\s+(?:3[1-6])\b/i.test(legalPathTrim);
          const isUuHkpdCorePbb =
            /undang-?undang\s+nomor\s+1\s+tahun\s+2022/i.test(hit.title) &&
            /^pasal\s+(?:3[89]|4[0-3])\b/i.test(legalPathTrim);
          const summaryAdjust =
            asksSummary && !asksDef
              ? /^pasal\s+1\b/i.test(legalPathTrim)
                ? rw.summaryPasal1Penalty
                : isPerda1CorePbb || isUuHkpdCorePbb || /^pasal\s+[23]\b/i.test(legalPathTrim)
                  ? rw.summarySubstantiveBoost
                  : 0
              : 0;
          const kelebihanAdjust = asksKelebihan
            ? /kelebihan\s+pembayaran/i.test(hit.title) &&
              !/^pasal\s+1\b/i.test(legalPathTrim)
              ? rw.kelebihanBoost
              : !asksPemindahbukuan && /pemindahbukuan/i.test(hit.title)
                ? -2.0
                : 0
            : 0;
          const isSubstantive339 =
            /nomor\s+339\s+tahun\s+2026/i.test(hit.title) &&
            /(?:pembebasan\s+pokok|2\.000\.000\.000|650\.000\.000|pengurangan\s+pokok|keringanan\s+pokok)/i.test(
              hit.content,
            );
          const exemptionRecencyAdjust = asksExemption
            ? isSubstantive339
              ? 4.0
              : /(?:pembebasan|keringanan)/i.test(hit.title) &&
                  /\b(?:201\d|202[0-3])\b/.test(hit.title)
                ? -3.5
                : 0
            : 0;
          const tanahKosongAdjust =
            asksTanahKosong &&
            /persentase\s+nilai\s+jual\s+objek\s+pajak/i.test(hit.title) &&
            /^pasal\s+[23]\b/i.test(legalPathTrim)
              ? 3.5
              : 0;
          const pbkAdjust =
            asksPemindahbukuan &&
            !asksKelebihan &&
            /pemindahbukuan/i.test(hit.title) &&
            !/^pasal\s+1\b/i.test(legalPathTrim)
              ? 2.8
              : 0;
          const sanctionAdjust =
            asksLatePenalty &&
            /(?:paling\s+lama\s+24|sanksi\s+administratif\s+berupa\s+bunga|bunga\s+sebesar)/i.test(
              hit.content,
            ) &&
            /\b202[3-9]\b/.test(hit.title)
              ? 3.0
              : 0;
          const jatuhTempoAdjust =
            asksJatuhTempo &&
            (/(?:jatuh\s+tempo|batas\s+waktu\s+pembayaran)/i.test(hit.title) ||
              /(?:tanggal\s+jatuh\s+tempo\s+pembayaran|paling\s+lama\s+6\s*\(enam\)\s+bulan|batas\s+waktu\s+pembayaran\s+atau\s+penyetoran)/i.test(
                hit.content,
              ))
              ? 3.0
              : 0;
          const repealStatusAdjust = repealEvidenceIds.has(hit.chunk_id) ? 3.5 : 0;
          const syaratAdjust =
            asksServiceSyarat &&
            /persyaratan\s+administrasi\s+pelayanan/i.test(hit.title)
              ? rw.syaratBoost
              : 0;
          const titleTopicOverlap =
            !docPattern &&
            repealedPenalty >= 0 &&
            exemptionRecencyAdjust >= 0 &&
            kelebihanAdjust >= 0 &&
            !/^pasal\s+1\b/i.test(legalPathTrim)
              ? computeTitleTopicOverlap(query, hit.title)
              : 0;
          const titleTopicAdjust =
            titleTopicOverlap > 0 ? Math.min(2.6, titleTopicOverlap * 1.5) : 0;
          if (
            kelebihanAdjust > 0 ||
            pbkAdjust > 0 ||
            sanctionAdjust > 0 ||
            jatuhTempoAdjust > 0 ||
            repealStatusAdjust > 0 ||
            exemptionRecencyAdjust > 0 ||
            tanahKosongAdjust > 0 ||
            syaratAdjust > 0 ||
            (titleTopicAdjust > 0 && logit >= rw.rerankMinLogit - 1.5)
          ) {
            protectedChunkIds.add(hit.chunk_id);
          }
          hit.scores.final =
            logit +
            hit.scores.pasal_boost * rw.pasalBoostWeight +
            hit.scores.passage_boost * rw.passageBoostWeight +
            repealedPenalty +
            summaryAdjust +
            kelebihanAdjust +
            pbkAdjust +
            sanctionAdjust +
            jatuhTempoAdjust +
            repealStatusAdjust +
            exemptionRecencyAdjust +
            tanahKosongAdjust +
            syaratAdjust +
            titleTopicAdjust;
        }
      }
      toRerank.sort((a, b) => b.scores.final - a.scores.final);
    }
    const rerankMs = Date.now() - tRerankStart;

    // Filter out clearly irrelevant chunks (profile-isolated RERANK_MIN_LOGIT),
    // while preserving chunks that received a positive targeted domain adjustment.
    const filtered = toRerank.filter((h) => {
      if (h.scores.pasal_boost > 0 || protectedChunkIds.has(h.chunk_id)) return true;
      if (h.scores.rerank_logit !== null) {
        return h.scores.rerank_logit >= rw.rerankMinLogit;
      }
      return true;
    });

    const primaryTop = filtered.slice(0, Math.max(1, topK - 2));
    const expandedHits = await this.expandArticleNeighbors(
      primaryTop,
      Math.max(0, topK - primaryTop.length),
    );

    return {
      hits: expandedHits.slice(0, topK),
      missing_requested_doc: missingRequestedDoc,
      timings_ms: {
        embed: embedMs,
        sql: sqlMs,
        rerank: rerankMs,
        total: Date.now() - t0,
      },
      candidates_considered: poolCandidates.length,
    };
  }

  /**
   * Direct metadata catalog lookup for regulatory_discovery queries
   * (e.g. "regulasi PBB-P2 terbaru apa aja", "aturan tahun 2026 apa saja").
   * Sorts deterministically by regulation year DESC and legal hierarchy, enforcing LIMIT
   * before sending compact verified metadata to the LLM.
   */
  async getDocumentCatalog(
    domain = 'PBB-P2',
    options?: {
      yearFrom?: number | null;
      yearTo?: number | null;
      limit?: number;
      hierarchyRank?: number | null;
      hierarchyRanks?: number[] | null;
    },
  ): Promise<DocumentCatalogResponse> {
    const t0 = Date.now();
    const limit = Math.min(20, Math.max(1, options?.limit ?? 10));
    const res = await this.pool.query<{
      id: string;
      title: string;
      legal_status: string | null;
      source_url: string | null;
      pdf_url: string | null;
      portal_label: string | null;
      pdf_mode: string | null;
    }>(
      `SELECT id, title, legal_status, source_url, pdf_url, portal_label, pdf_mode
       FROM documents
       WHERE status = 'active' AND theme_code = $1`,
      [domain],
    );

    const parseYear = (title: string): number | null => {
      const m = title.match(/\btahun\s+(19\d{2}|20\d{2})\b/i) || title.match(/\b(20\d{2}|19\d{2})\b/);
      return m ? Number(m[1]) : null;
    };

    const parseHierarchyRank = (title: string): number => {
      const t = title.toLowerCase();
      if (/^undang-?undang\b/.test(t)) return 1;
      if (/^peraturan\s+pemerintah\b/.test(t)) return 2;
      if (/^peraturan\s+daerah\b/.test(t)) return 3;
      if (/^peraturan\s+menteri\b/.test(t)) return 4;
      if (/^peraturan\s+gubernur\b/.test(t)) return 5;
      if (/^keputusan\s+gubernur\b/.test(t)) return 6;
      if (/^keputusan\s+kepala\s+badan\b/.test(t)) return 7;
      if (/^surat\s+edaran\b/.test(t)) return 8;
      if (/^instruksi\s+gubernur\b/.test(t)) return 9;
      return 10;
    };

    const allItems: CatalogDocumentItem[] = res.rows.map((r) => ({
      document_id: r.id,
      title: r.title,
      year: parseYear(r.title),
      hierarchy_rank: parseHierarchyRank(r.title),
      legal_status: r.legal_status,
      source_url: r.source_url,
      pdf_url: r.pdf_url,
      portal_label: r.portal_label,
      pdf_mode: r.pdf_mode,
    }));

    const years = allItems.map((x) => x.year).filter((y): y is number => y !== null);
    const yearMin = years.length > 0 ? Math.min(...years) : null;
    const yearMax = years.length > 0 ? Math.max(...years) : null;

    let filtered = allItems;
    if (options?.yearFrom) {
      filtered = filtered.filter((x) => x.year !== null && x.year >= options.yearFrom!);
    }
    if (options?.yearTo) {
      filtered = filtered.filter((x) => x.year !== null && x.year <= options.yearTo!);
    }
    if (options?.hierarchyRanks && options.hierarchyRanks.length > 0) {
      const rankSet = new Set(options.hierarchyRanks);
      filtered = filtered.filter((x) => rankSet.has(x.hierarchy_rank));
    } else if (options?.hierarchyRank) {
      filtered = filtered.filter((x) => x.hierarchy_rank === options.hierarchyRank);
    }

    filtered.sort((a, b) => {
      const ya = a.year ?? 0;
      const yb = b.year ?? 0;
      if (yb !== ya) return yb - ya;
      if (a.hierarchy_rank !== b.hierarchy_rank) return a.hierarchy_rank - b.hierarchy_rank;
      return a.title.localeCompare(b.title, 'id');
    });

    const hierarchyLabels: Record<number, string> = {
      1: 'Undang-Undang (UU)',
      2: 'Peraturan Pemerintah (PP)',
      3: 'Peraturan Daerah (Perda)',
      4: 'Peraturan Menteri Keuangan (PMK)',
      5: 'Peraturan Gubernur (Pergub)',
      6: 'Keputusan Gubernur (Kepgub)',
      7: 'Keputusan Kepala Badan (Kepbapenda)',
      8: 'Surat Edaran (SE)',
      9: 'Instruksi Gubernur (Ingub)',
      10: 'Regulasi Lainnya',
    };
    const countByRank = new Map<number, number>();
    for (const item of allItems) {
      countByRank.set(item.hierarchy_rank, (countByRank.get(item.hierarchy_rank) ?? 0) + 1);
    }
    const typeCounts = Array.from(countByRank.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rank, count]) => ({
        label: hierarchyLabels[rank] || 'Regulasi Lainnya',
        count,
      }));

    let selectedItems: CatalogDocumentItem[];
    if (options?.hierarchyRanks && options.hierarchyRanks.length > 1) {
      // Round-robin balanced sampling across requested regulation types so no requested type is starved
      const perRank = Math.max(1, Math.ceil(limit / options.hierarchyRanks.length));
      const picked: CatalogDocumentItem[] = [];
      for (const rank of options.hierarchyRanks) {
        const group = filtered.filter((x) => x.hierarchy_rank === rank).slice(0, perRank);
        picked.push(...group);
      }
      selectedItems = picked.slice(0, Math.max(limit, options.hierarchyRanks.length * 2));
    } else {
      selectedItems = filtered.slice(0, limit);
    }

    return {
      total_active: allItems.length,
      filtered_count: filtered.length,
      year_min: yearMin,
      year_max: yearMax,
      type_counts: typeCounts,
      items: selectedItems,
      sql_ms: Date.now() - t0,
    };
  }
}
