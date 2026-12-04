import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { OnnxEmbeddingService } from './onnx-embedding.service';
import { OnnxRerankerService } from './onnx-reranker.service';
import {
  documentMatches,
  expandTaxQuery,
  legalQueries,
  lexicalExpansions,
  normalizeLegalQuery,
  pasalMatchScore,
  passageScore,
  requestedDocumentLabel,
  requestedPasals,
  stripDocumentFilter,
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
    const docRefMatch = normQuery.match(
      /\b(pergub|perda|kepgub|kepbapenda|pmk|pp|uu)\s+(?:nomor\s+)?(\d+)\s+(?:tahun\s+)?(\d{4})\b/i,
    );
    const isHkpdQuery = /\b(?:uu|undang[ -]undang)\s+hkpd\b/i.test(normQuery);
    const fullKindMap: Record<string, string> = {
      pergub: 'peraturan gubernur',
      perda: 'peraturan daerah',
      kepgub: 'keputusan gubernur',
      kepbapenda: 'keputusan kepala badan',
      pmk: 'peraturan menteri keuangan',
      pp: 'peraturan pemerintah',
      uu: 'undang-undang',
    };
    const docPattern = docRefMatch
      ? `%${fullKindMap[docRefMatch[1].toLowerCase()] || docRefMatch[1]}%${docRefMatch[2]}%${docRefMatch[3]}%`
      : isHkpdQuery
        ? '%undang-undang%1%2022%'
        : null;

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

      docPattern && queryVecLiteral
        ? this.pool
            .query<RawRow>(
              `SELECT
                c.id AS chunk_id, d.id AS document_id, c.chunk_index, d.title, d.theme_code,
                c.page_number, c.legal_path, c.content,
                d.source_url, d.pdf_url, d.portal_label, d.pdf_mode, d.legal_status,
                (1 - (c.embedding <=> $1::vector))::float AS score
               FROM document_chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.status = 'active' AND d.theme_code = $2
                 AND d.title ILIKE $3 AND c.embedding IS NOT NULL
               ORDER BY c.embedding <=> $1::vector ASC
               LIMIT 20`,
              [queryVecLiteral, domain, docPattern],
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

    const asksSanctionRate =
      !docPattern &&
      /\b(?:denda|telat|terlambat|keterlambatan|sanksi\s+(?:bunga|administratif)|angsuran|mencicil|cicil|ditunda|penundaan)\b/i.test(
        normQuery,
      ) &&
      !/\b(?:pembebasan|penghapusan)\s+sanksi\b/i.test(normQuery);
    const asksKeberatan = !docPattern && /\bkeberatan\b/i.test(normQuery);
    const asksKelebihan =
      !docPattern &&
      /\b(?:kelebihan\s+pembayaran|kelebihan\s+bayar|lebih\s+bayar|restitusi|bayar\s+dua\s+kali|double\s+bayar|bayar\s+ganda)\b/i.test(
        normQuery,
      );
    const asksServiceSyarat =
      !docPattern &&
      /\b(?:syarat|persyaratan|dokumen|berkas)\b/i.test(normQuery) &&
      /\b(?:pendaftaran|mendaftarkan|daftar|pemecahan|pecah\s+sertifikat|pembatalan|pembetulan|mutasi|objek\s+(?:pbb-?p2\s+)?baru|sppt)\b/i.test(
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

    const allCandidates = Array.from(map.values()).filter((h) =>
      documentMatches(query, h.title),
    );
    const poolCandidates =
      allCandidates.length > 0 ? allCandidates : Array.from(map.values());

    const asksExemption =
      !docPattern && /\b(?:pembebasan|keringanan|pengurangan)\b/i.test(normQuery);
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
      if (asksKeberatan && /keberatan\s+pajak\s+daerah/.test(titleLower)) {
        hit.scores.passage_boost += 10;
      }
      if (asksKelebihan && /kelebihan\s+pembayaran/.test(titleLower)) {
        hit.scores.passage_boost += 12;
      }
      if (
        asksServiceSyarat &&
        /persyaratan\s+administrasi\s+pelayanan/.test(titleLower)
      ) {
        hit.scores.passage_boost += 12;
      }
      if (asksExemption) {
        if (titleLower.includes('pembebasan') || titleLower.includes('keringanan')) {
          hit.scores.passage_boost += /\b202[4-9]\b/.test(titleLower) ? 14 : 4;
        }
      }
      hit.scores.final +=
        hit.scores.pasal_boost * 0.04 + hit.scores.passage_boost * 0.015;
    }

    poolCandidates.sort((a, b) => b.scores.final - a.scores.final);
    const toRerank = poolCandidates.slice(0, 20);

    // 4. ONNX Reranker
    const tRerankStart = Date.now();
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
              ? -2.5
              : 0;
          const legalPathTrim = (hit.legal_path || '').trim();
          const summaryAdjust =
            asksSummary && !asksDef
              ? /^pasal\s+1\b/i.test(legalPathTrim)
                ? -3.5
                : /^pasal\s+[23]\b/i.test(legalPathTrim)
                  ? 1.5
                  : 0
              : 0;
          const kelebihanAdjust =
            asksKelebihan &&
            /nomor\s+86\s+tahun\s+2020/i.test(hit.title) &&
            !/^pasal\s+1\b/i.test(legalPathTrim)
              ? 2.5
              : 0;
          const syaratAdjust =
            asksServiceSyarat &&
            /persyaratan\s+administrasi\s+pelayanan/i.test(hit.title)
              ? 2.5
              : 0;
          hit.scores.final =
            logit +
            hit.scores.pasal_boost * 0.35 +
            hit.scores.passage_boost * 0.1 +
            repealedPenalty +
            summaryAdjust +
            kelebihanAdjust +
            syaratAdjust;
        }
      }
      toRerank.sort((a, b) => b.scores.final - a.scores.final);
    }
    const rerankMs = Date.now() - tRerankStart;

    // Filter out clearly irrelevant chunks (exact v1 Lite RERANK_MIN_LOGIT = -5.0)
    const filtered = toRerank.filter((h) => {
      if (h.scores.pasal_boost > 0) return true;
      if (h.scores.rerank_logit !== null) {
        return h.scores.rerank_logit >= -5.0;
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
}
