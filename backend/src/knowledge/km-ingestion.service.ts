import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import * as yauzl from 'yauzl';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { BossService } from '../db/boss.service';
import { HybridSearchService } from '../retrieval/hybrid-search.service';
import {
  EvidenceRef,
  extractReferenceSourceMeta,
  safeHttpUrl,
} from './portal-meta';
import { KmManifest } from './km-upload.service';

interface KmDocumentJson {
  metadata?: { title?: string };
  extraction: {
    revision_id?: string;
    created_at?: string;
    pages: Array<{ number: number; raw_text: string }>;
  };
}

interface KmRecordJson {
  document_id: string;
  record_id: string;
  text: string;
  unit_ids: string[];
  evidence_refs: EvidenceRef[];
  legal_path?: unknown;
  scope_context?: string;
  legal_status?: string;
  topic_tags?: string[];
  is_primary_domain?: boolean;
}

interface CandidateRecord {
  recordId: string;
  text: string;
  docTitle: string;
  externalDocId: string;
  kmRevision: string | null;
  kmRevisionAt: string | null;
  kmPackage: string;
  sourceUrls: string[];
  pageNumber: number;
  evidenceRefs: EvidenceRef[];
  kmLegalPath: unknown;
  scopeContext: string | null;
  legalStatus: string | null;
  topicTags: string[];
  isPrimaryDomain: boolean;
}

export interface IngestionResult {
  status: 'indexed' | 'held';
  indexed_documents: number;
  superseded_documents: number;
  indexed_records: number;
  existing_records: number;
  held_records: number;
  held: Array<{ record_id: string; reason: string }>;
  structured_artifacts?: Record<string, number>;
}

const STRUCTURED_PREFIXES = ['services/', 'rules/', 'metadata/', 'forms/', 'tables/'];

function classifyArtifactType(relPath: string): string {
  if (relPath.startsWith('services/')) return 'services';
  if (relPath.startsWith('rules/')) return 'rules';
  if (relPath.startsWith('metadata/')) return 'legal_relations';
  if (relPath.startsWith('forms/')) return 'forms';
  if (relPath === 'tables/tables_index.json') return 'tables_index';
  if (relPath.startsWith('tables/') && relPath.endsWith('.csv')) return 'table_csv';
  return 'other';
}

export function parseCsvToObjects(rawCsv: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < rawCsv.length; i++) {
    const ch = rawCsv[i];
    if (inQuotes) {
      if (ch === '"' && rawCsv[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && rawCsv[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cols) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      obj[h] = (cols[idx] || '').trim();
    });
    return obj;
  });
}

function normalized(text: string): string {
  return text.trim().split(/\s+/).join(' ');
}

function sliceByCodePoints(text: string, start: number, end: number): string {
  const chars = Array.from(text);
  return chars.slice(start, end).join('');
}

function parseRevisionTime(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function readZipFilesMap(zipPath: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (err, zip) => {
      if (err || !zip) return reject(err || new Error('Failed to open ZIP'));
      const map = new Map<string, Buffer>();
      zip.on('entry', (entry: yauzl.Entry) => {
        const isStructured =
          STRUCTURED_PREFIXES.some((p) => entry.fileName.startsWith(p)) &&
          (entry.fileName.endsWith('.json') || entry.fileName.endsWith('.csv'));
        if (
          entry.fileName === 'manifest.json' ||
          entry.fileName === 'knowledge_records.jsonl' ||
          (entry.fileName.startsWith('documents/') && entry.fileName.endsWith('.json')) ||
          isStructured
        ) {
          zip.openReadStream(entry, (sErr, stream) => {
            if (sErr || !stream) {
              zip.close();
              return reject(sErr || new Error('Failed to read entry'));
            }
            const chunks: Buffer[] = [];
            stream.on('data', (c: Buffer) => chunks.push(c));
            stream.on('end', () => {
              map.set(entry.fileName, Buffer.concat(chunks));
              zip.readEntry();
            });
            stream.on('error', (e) => {
              zip.close();
              reject(e);
            });
          });
        } else {
          zip.readEntry();
        }
      });
      zip.on('end', () => {
        zip.close();
        resolve(map);
      });
      zip.on('error', (e) => {
        zip.close();
        reject(e);
      });
      zip.readEntry();
    });
  });
}

@Injectable()
export class KmIngestionService {
  private readonly logger = new Logger(KmIngestionService.name);

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly bossService: BossService,
    @Optional() private readonly hybridSearchService?: HybridSearchService,
  ) {}

  async indexPackage(
    zipPath: string,
    fingerprint: string,
    domain: string,
    fileName: string,
  ): Promise<IngestionResult> {
    const jobRes = await this.pool.query<{ id: string }>(
      `INSERT INTO ingestion_jobs (job_type, status, file_name, fingerprint, domain)
       VALUES ('km_zip', 'running', $1, $2, $3)
       RETURNING id`,
      [fileName, fingerprint, domain],
    );
    const jobId = jobRes.rows[0].id;

    try {
      const files = await readZipFilesMap(zipPath);
      const manifest = JSON.parse(
        files.get('manifest.json')!.toString('utf-8'),
      ) as KmManifest;

      const docsMap = new Map<string, KmDocumentJson>();
      const pagesMap = new Map<string, Map<number, string>>();

      for (const item of manifest.documents) {
        const docJson = JSON.parse(
          files.get(item.files.json.path)!.toString('utf-8'),
        ) as KmDocumentJson;
        docsMap.set(item.document_id, docJson);
        const pageLookup = new Map<number, string>();
        for (const p of docJson.extraction.pages) {
          pageLookup.set(p.number, p.raw_text);
        }
        pagesMap.set(item.document_id, pageLookup);
      }

      const groups = new Map<string, Map<string, CandidateRecord>>();
      const held: Array<{ record_id: string; reason: string }> = [];

      const lines = files
        .get('knowledge_records.jsonl')!
        .toString('utf-8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);

      for (const line of lines) {
        const record = JSON.parse(line) as KmRecordJson;
        const documentId = record.document_id;
        const doc = docsMap.get(documentId)!;
        const pageLookup = pagesMap.get(documentId)!;
        const refs = record.evidence_refs;

        const evidenceParts = refs.map((ref) =>
          sliceByCodePoints(pageLookup.get(ref.page) || '', ref.start, ref.end),
        );
        const evidence = evidenceParts.join(' ');

        const urls: string[] = [];
        for (const ref of refs) {
          const u = safeHttpUrl(ref.pdf_url) || safeHttpUrl(ref.source_url);
          if (u && !urls.includes(u)) urls.push(u);
        }

        if (
          urls.length === 0 ||
          !normalized(evidence).includes(normalized(record.text))
        ) {
          held.push({
            record_id: record.record_id,
            reason: 'Bukti teks atau URL tidak cocok.',
          });
          continue;
        }

        const candidate: CandidateRecord = {
          recordId: record.record_id,
          text: record.text,
          docTitle: doc.metadata?.title || documentId,
          externalDocId: documentId,
          kmRevision: doc.extraction.revision_id || null,
          kmRevisionAt: doc.extraction.created_at || null,
          kmPackage: fingerprint,
          sourceUrls: urls,
          pageNumber: refs[0].page,
          evidenceRefs: refs,
          kmLegalPath: record.legal_path ?? null,
          scopeContext: record.scope_context ?? null,
          legalStatus: record.legal_status ?? null,
          topicTags: Array.isArray(record.topic_tags)
            ? record.topic_tags.filter((t): t is string => typeof t === 'string' && t.length > 0)
            : [],
          isPrimaryDomain:
            typeof record.is_primary_domain === 'boolean'
              ? record.is_primary_domain
              : true,
        };

        if (!groups.has(documentId)) {
          groups.set(documentId, new Map());
        }
        groups.get(documentId)!.set(record.record_id, candidate);
      }

      let indexedDocuments = 0;
      let supersededDocuments = 0;
      let indexedRecords = 0;
      let existingRecords = 0;
      let structuredSummary: Record<string, number> = {};

      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        for (const [externalDocId, candidates] of groups.entries()) {
          const activeRes = await client.query<{
            id: string;
            km_revision_at: Date | null;
          }>(
            `SELECT id, km_revision_at FROM documents
             WHERE source_format = 'km_zip' AND external_doc_id = $1 AND theme_code = $2 AND status = 'active'
             LIMIT 1`,
            [externalDocId, domain],
          );
          const activeDoc = activeRes.rows[0] || null;

          const existingMap = new Map<string, CandidateRecord>();
          if (activeDoc) {
            const existingChunksRes = await client.query<{
              km_record_id: string;
              content: string;
              page_number: number;
              evidence_refs_json: EvidenceRef[] | null;
              scope_context: string | null;
              metadata_json: Record<string, unknown> | null;
            }>(
              `SELECT km_record_id, content, page_number, evidence_refs_json, scope_context, metadata_json
               FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index ASC`,
              [activeDoc.id],
            );
            for (const row of existingChunksRes.rows) {
              const meta = (row.metadata_json || {}) as Record<string, unknown>;
              existingMap.set(row.km_record_id, {
                recordId: row.km_record_id,
                text: row.content,
                docTitle: String(meta.doc_name || externalDocId),
                externalDocId,
                kmRevision: (meta.km_revision as string) || null,
                kmRevisionAt: (meta.km_revision_at as string) || null,
                kmPackage: (meta.km_package as string) || fingerprint,
                sourceUrls: (meta.source_urls as string[]) || [],
                pageNumber: row.page_number || 1,
                evidenceRefs: row.evidence_refs_json || [],
                kmLegalPath: meta.km_legal_path ?? null,
                scopeContext: row.scope_context,
                legalStatus: (meta.legal_status as string) || null,
                topicTags: Array.isArray(meta.topic_tags)
                  ? (meta.topic_tags as string[])
                  : [],
                isPrimaryDomain:
                  typeof meta.is_primary_domain === 'boolean'
                    ? meta.is_primary_domain
                    : true,
              });
            }
          }

          let changed = !activeDoc || existingMap.size !== candidates.size;
          const nextRecords: CandidateRecord[] = [];
          for (const [recordId, candidate] of candidates.entries()) {
            const previous = existingMap.get(recordId);
            if (previous) {
              const isNewer =
                parseRevisionTime(candidate.kmRevisionAt) >
                parseRevisionTime(previous.kmRevisionAt);
              const exactSameText = candidate.text === previous.text;
              const normSameText = normalized(candidate.text) === normalized(previous.text);
              if (!isNewer && !normSameText) {
                held.push({
                  record_id: recordId,
                  reason: 'Versi lebih baru tidak dapat dibuktikan.',
                });
                nextRecords.push(previous);
                continue;
              }
              const sameTopicTags =
                candidate.topicTags.length === previous.topicTags.length &&
                candidate.topicTags.every((t, i) => t === previous.topicTags[i]);
              if (exactSameText && !isNewer && sameTopicTags && candidate.isPrimaryDomain === previous.isPrimaryDomain) {
                existingRecords++;
                nextRecords.push(previous);
                continue;
              }
              // Formatting upgrade (e.g. dewrap_text) or newer revision: replace cleanly
              changed = true;
              nextRecords.push(candidate);
              continue;
            }
            changed = true;
            nextRecords.push(candidate);
          }

          if (!changed || nextRecords.length === 0) {
            continue;
          }

          const mergedList = nextRecords;
          const first = mergedList[0];
          const docPortal = extractReferenceSourceMeta(
            first.evidenceRefs,
            first.sourceUrls,
            first.kmLegalPath,
          );

          const docKey = `${domain}:${externalDocId}:${fingerprint.slice(0, 12)}:${Date.now()}:${indexedDocuments}`;

          if (activeDoc) {
            await client.query(
              `UPDATE documents SET status = 'superseded', updated_at = NOW() WHERE id = $1`,
              [activeDoc.id],
            );
            supersededDocuments++;
          }

          const insertDocRes = await client.query<{ id: string }>(
            `INSERT INTO documents (
              document_key, external_doc_id, theme_code, title, source_type, source_format,
              contributor, status, source_url, pdf_url, portal_label, pdf_mode,
              km_revision, km_revision_at, km_package, legal_status, supersedes_id, metadata_json
            ) VALUES (
              $1, $2, $3, $4, 'pdf_regulasi', 'km_zip',
              'Knowledge Management', 'active', $5, $6, $7, $8,
              $9, $10, $11, $12, $13, $14
            ) RETURNING id`,
            [
              docKey,
              externalDocId,
              domain,
              first.docTitle,
              docPortal.sourceUrl,
              docPortal.pdfUrl,
              docPortal.portalLabel,
              docPortal.pdfMode,
              first.kmRevision,
              first.kmRevisionAt ? new Date(first.kmRevisionAt) : null,
              fingerprint,
              first.legalStatus,
              activeDoc ? activeDoc.id : null,
              JSON.stringify({
                km_import_package: fingerprint,
                km_base_id: activeDoc ? activeDoc.id : null,
                source_urls: first.sourceUrls,
              }),
            ],
          );
          const newDocId = insertDocRes.rows[0].id;

          for (let idx = 0; idx < mergedList.length; idx++) {
            const rec = mergedList[idx];
            const refMeta = extractReferenceSourceMeta(
              rec.evidenceRefs,
              rec.sourceUrls,
              rec.kmLegalPath,
            );
            await client.query(
              `INSERT INTO document_chunks (
                document_id, km_record_id, chunk_index, page_number, legal_path,
                scope_context, content, evidence_refs_json, metadata_json
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [
                newDocId,
                rec.recordId,
                idx,
                rec.pageNumber,
                refMeta.legalPath ? refMeta.legalPath.replace(/\s{2,}/g, ' ').trim() : null,
                rec.scopeContext,
                rec.text,
                JSON.stringify(rec.evidenceRefs),
                JSON.stringify({
                  doc_name: rec.docTitle,
                  domain,
                  source_format: 'km_zip',
                  external_doc_id: externalDocId,
                  km_record_id: rec.recordId,
                  km_revision: rec.kmRevision,
                  km_revision_at: rec.kmRevisionAt,
                  km_package: rec.kmPackage,
                  source_urls: rec.sourceUrls,
                  source_url: refMeta.sourceUrl,
                  pdf_url: refMeta.pdfUrl,
                  portal_label: refMeta.portalLabel,
                  pdf_mode: refMeta.pdfMode,
                  km_legal_path: rec.kmLegalPath,
                  legal_status: rec.legalStatus,
                  ...(rec.topicTags.length > 0 ? { topic_tags: rec.topicTags } : {}),
                  is_primary_domain: rec.isPrimaryDomain,
                }),
              ],
            );
          }

          indexedDocuments++;
          indexedRecords += mergedList.length;
        }

        // Persist multi-format structured artifacts (services, rules, legal_relations, forms, tables)
        const structuredCounts: Record<string, number> = {};
        for (const [relPath, buf] of files.entries()) {
          if (!STRUCTURED_PREFIXES.some((p) => relPath.startsWith(p))) continue;
          const artType = classifyArtifactType(relPath);
          let payloadObj: unknown;
          let rowCount = 0;
          if (relPath.endsWith('.csv')) {
            const parsedRows = parseCsvToObjects(buf.toString('utf-8'));
            rowCount = parsedRows.length;
            payloadObj = { rows: parsedRows };
          } else {
            payloadObj = JSON.parse(buf.toString('utf-8'));
            const asRec = payloadObj as { count?: number; items?: unknown[]; tables?: unknown[] };
            rowCount =
              typeof asRec?.count === 'number'
                ? asRec.count
                : Array.isArray(asRec?.items)
                  ? asRec.items.length
                  : Array.isArray(asRec?.tables)
                    ? asRec.tables.length
                    : 0;
          }
          await client.query(
            `INSERT INTO km_structured_artifacts (
              package_fingerprint, domain, artifact_type, artifact_path, row_count, payload_json
            ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
            ON CONFLICT (package_fingerprint, artifact_path)
            DO UPDATE SET row_count = EXCLUDED.row_count, payload_json = EXCLUDED.payload_json`,
            [fingerprint, domain, artType, relPath, rowCount, JSON.stringify(payloadObj)],
          );
          structuredCounts[artType] = (structuredCounts[artType] || 0) + rowCount;
        }

        await client.query('COMMIT');
        structuredSummary = structuredCounts;
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      const result: IngestionResult = {
        status: indexedRecords > 0 || existingRecords > 0 ? 'indexed' : 'held',
        indexed_documents: indexedDocuments,
        superseded_documents: supersededDocuments,
        indexed_records: indexedRecords,
        existing_records: existingRecords,
        held_records: held.length,
        held: held.slice(0, 25),
        structured_artifacts: structuredSummary,
      };

      await this.pool.query(
        `UPDATE ingestion_jobs SET status = $1, stats_json = $2, updated_at = NOW() WHERE id = $3`,
        [result.status, JSON.stringify(result), jobId],
      );

      if (this.bossService.isReady() && indexedRecords > 0) {
        await this.bossService
          .getClient()
          .send('km-post-ingest', { jobId, fingerprint, domain, indexedRecords });
      }

      if (indexedRecords > 0 && this.hybridSearchService) {
        void this.hybridSearchService
          .backfillMissingEmbeddings()
          .catch((err) =>
            this.logger.warn(`Auto-backfill embeddings failed: ${String(err)}`),
          );
      }

      this.logger.log(
        `KM ingest ${fingerprint.slice(0, 12)} (${domain}): docs=${indexedDocuments}, chunks=${indexedRecords}, existing=${existingRecords}, held=${held.length}`,
      );

      return result;
    } catch (error) {
      await this.pool.query(
        `UPDATE ingestion_jobs SET status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2`,
        [error instanceof Error ? error.message : String(error), jobId],
      );
      throw error;
    }
  }
}
