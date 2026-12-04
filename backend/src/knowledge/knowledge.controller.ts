import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { loadAppConfig } from '../config/env';
import { KmUploadService } from './km-upload.service';
import { KmIngestionService } from './km-ingestion.service';

const ALLOWED_DOMAINS = new Set(['PBB-P2', 'PBJT', 'BPHTB', 'REKLAME', 'PAT']);

@Controller('api/rag')
export class KnowledgeController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly kmUploadService: KmUploadService,
    private readonly kmIngestionService: KmIngestionService,
  ) {}

  @Post('km-drafts')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 33 * 1024 * 1024 },
    }),
  )
  async uploadKmDraft(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('domain') rawDomain?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('File ZIP Knowledge Management wajib diunggah.');
    }

    const domain = (rawDomain || 'PBB-P2').trim();
    if (!ALLOWED_DOMAINS.has(domain)) {
      throw new UnprocessableEntityException('Kategori pajak tidak valid.');
    }

    const staged = await this.kmUploadService.receivePackage(
      file.buffer,
      file.originalname,
    );

    try {
      const result = await this.kmIngestionService.indexPackage(
        staged.stagedPath,
        staged.fingerprint,
        domain,
        file.originalname,
      );
      return {
        batch_id: staged.batch_id,
        documents: staged.documents,
        selected_records: staged.selected_records,
        fingerprint: staged.fingerprint,
        duplicate: staged.duplicate,
        ...result,
      };
    } catch (error) {
      throw new ServiceUnavailableException(
        'ZIP tersimpan. Pengindeksan belum selesai. Unggah ulang ZIP yang sama untuk melanjutkan.',
      );
    }
  }

  @Get('documents')
  async listDocuments(@Query('domain') domain?: string) {
    const params: unknown[] = [];
    let where = `WHERE d.status = 'active'`;
    if (domain && ALLOWED_DOMAINS.has(domain)) {
      params.push(domain);
      where += ` AND d.theme_code = $1`;
    }

    const res = await this.pool.query(
      `SELECT
        d.id, d.external_doc_id, d.theme_code, d.title, d.source_format,
        d.status, d.source_url, d.pdf_url, d.portal_label, d.pdf_mode,
        d.km_revision, d.km_revision_at, d.legal_status, d.created_at,
        COUNT(c.id)::int AS chunk_count
       FROM documents d
       LEFT JOIN document_chunks c ON c.document_id = d.id
       ${where}
       GROUP BY d.id
       ORDER BY d.created_at DESC`,
      params,
    );

    return {
      total_documents: res.rows.length,
      total_chunks: res.rows.reduce((sum, row) => sum + Number(row.chunk_count || 0), 0),
      documents: res.rows,
    };
  }

  @Get('jobs')
  async listJobs() {
    const res = await this.pool.query(
      `SELECT id, job_type, status, file_name, fingerprint, domain, stats_json, error_message, created_at, updated_at
       FROM ingestion_jobs
       ORDER BY created_at DESC
       LIMIT 50`,
    );
    return { jobs: res.rows };
  }

  @Get('import-status')
  getImportStatus() {
    return { active: false, status: 'idle', operation: null };
  }

  @Get('telemetry')
  async getTelemetry() {
    const cfg = loadAppConfig();
    const counts = await this.pool.query<{
      total_docs: string;
      total_chunks: string;
      embedded_chunks: string;
    }>(`
      SELECT
        (SELECT COUNT(*)::text FROM documents WHERE status = 'active') AS total_docs,
        (SELECT COUNT(*)::text FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active') AS total_chunks,
        (SELECT COUNT(*)::text FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active' AND c.embedding IS NOT NULL) AS embedded_chunks
    `);

    const matrixRes = await this.pool.query<{
      theme_code: string;
      source_format: string;
      chunk_count: string;
    }>(`
      SELECT d.theme_code, d.source_format, COUNT(c.id)::text AS chunk_count
      FROM documents d
      LEFT JOIN document_chunks c ON c.document_id = d.id
      WHERE d.status = 'active'
      GROUP BY d.theme_code, d.source_format
    `);

    const recent = await this.pool.query<{
      id: string;
      title: string;
      theme_code: string;
      source_format: string;
      created_at: Date;
      chunk_count: number;
    }>(`
      SELECT d.id, d.title, d.theme_code, d.source_format, d.created_at, COUNT(c.id)::int AS chunk_count
      FROM documents d
      LEFT JOIN document_chunks c ON c.document_id = d.id
      WHERE d.status = 'active'
      GROUP BY d.id
      ORDER BY d.created_at DESC
      LIMIT 25
    `);

    let llmOnline = false;
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1500);
      const r = await fetch(`${cfg.llmBaseUrl.replace(/\/+$/, '')}/models`, { signal: ac.signal });
      clearTimeout(t);
      llmOnline = r.ok;
    } catch {
      llmOnline = false;
    }

    const mapSourceType = (fmt: string): 'pdf_regulasi' | 'excel_data' | 'user_reasoning' => {
      const f = (fmt || '').toLowerCase();
      if (f.includes('excel') || f.includes('csv') || f.includes('xlsx')) return 'excel_data';
      if (f.includes('reason') || f.includes('case')) return 'user_reasoning';
      return 'pdf_regulasi';
    };

    const domains = ['PBB-P2', 'JPB', 'PBJT', 'BPHTB', 'REKLAME', 'PAT'] as const;
    const bySourceType: Record<'pdf_regulasi' | 'excel_data' | 'user_reasoning', number> = {
      pdf_regulasi: 0,
      excel_data: 0,
      user_reasoning: 0,
    };
    const domainMatrix: Record<string, Record<'pdf_regulasi' | 'excel_data' | 'user_reasoning', number>> = {};
    for (const d of domains) {
      domainMatrix[d] = { pdf_regulasi: 0, excel_data: 0, user_reasoning: 0 };
    }
    for (const row of matrixRes.rows) {
      const st = mapSourceType(row.source_format);
      const cnt = Number(row.chunk_count || 0);
      bySourceType[st] += cnt;
      if (domainMatrix[row.theme_code]) {
        domainMatrix[row.theme_code][st] += cnt;
      }
    }

    let coveredSlots = 0;
    let fullDomainsCount = 0;
    for (const d of domains) {
      const vals = Object.values(domainMatrix[d]);
      const filled = vals.filter((v) => v > 0).length;
      coveredSlots += filled;
      if (filled === 3) fullDomainsCount++;
    }

    const totalDocuments = Number(counts.rows[0]?.total_docs || 0);
    const totalChunks = Number(counts.rows[0]?.total_chunks || 0);
    const embeddedChunks = Number(counts.rows[0]?.embedded_chunks || 0);

    const recentSources = recent.rows.map((r) => ({
      source_type: mapSourceType(r.source_format),
      doc_name: r.title,
      domain: r.theme_code,
      contributor: 'KM Collector',
      ingested_at: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
    }));

    return {
      status: 'ok',
      profile: cfg.aiProfile,
      engine: 'NestJS + PostgreSQL 16 (pgvector) + llama.cpp + ONNX Runtime',
      llm_model: cfg.llmModel,
      total_documents: totalDocuments,
      total_chunks: totalChunks,
      embedded_chunks: embeddedChunks,
      hardware: {
        system: `JST v2.0 (${cfg.aiProfile})`,
        gpu: cfg.aiProfile === 'lite' ? 'CPU-only (llama.cpp + ONNX)' : 'GPU',
        vram_gb: null,
        primary_llm: cfg.llmModel,
        embedding_model: 'multilingual-e5-small-onnx',
        flash_attention: false,
        kv_cache_type: 'q4_k_m',
        num_ctx: 8192,
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
        ollama_online: llmOnline,
        installed_models: [cfg.llmModel],
      },
      vector_store: {
        collection: 'postgresql.document_chunks (pgvector HNSW)',
        persist_dir: 'PostgreSQL 16 (jst_v2)',
        distance_metric: 'Cosine',
        total_chunks: totalChunks,
        total_documents: totalDocuments,
        by_source_type: bySourceType,
        domain_matrix: domainMatrix,
        covered_slots: coveredSlots,
        total_slots: domains.length * 3,
        full_domains_count: fullDomainsCount,
        domain_coverage_percentage: Number(((coveredSlots / (domains.length * 3)) * 100).toFixed(1)),
        recent_sources: recentSources,
        last_ingested_source: recentSources[0] ?? null,
      },
      latest_snapshot: null,
      evaluation_readiness: {
        ready: totalChunks > 0 && llmOnline,
        source_chunks: totalChunks,
        golden_items: 12,
        reason:
          totalChunks === 0
            ? 'Belum ada dokumen terindeks.'
            : !llmOnline
              ? 'Layanan model AI (llama-server) belum terhubung.'
              : 'Korpus dan model AI siap untuk evaluasi Fase 4.',
      },
      history_timeline: [],
    };
  }

  @Get('chunks')
  async listChunks(
    @Query('q') q?: string,
    @Query('source_id') sourceId?: string,
    @Query('offset') rawOffset?: string,
    @Query('limit') rawLimit?: string,
  ) {
    const offset = Math.max(0, Number(rawOffset || 0) || 0);
    const limit = Math.min(50, Math.max(1, Number(rawLimit || 12) || 12));
    const search = (q || '').trim();

    const totalsRes = await this.pool.query<{ total_docs: string; total_chunks: string }>(`
      SELECT
        (SELECT COUNT(*)::text FROM documents WHERE status = 'active') AS total_docs,
        (SELECT COUNT(*)::text FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active') AS total_chunks
    `);

    const docsRes = await this.pool.query<{ id: string; name: string; chunk_count: number }>(`
      SELECT d.id, d.title AS name, COUNT(c.id)::int AS chunk_count
      FROM documents d
      LEFT JOIN document_chunks c ON c.document_id = d.id
      WHERE d.status = 'active'
      GROUP BY d.id
      ORDER BY d.title ASC
    `);

    const filters: string[] = [`d.status = 'active'`];
    const params: unknown[] = [];
    if (sourceId) {
      params.push(sourceId);
      filters.push(`d.id = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      filters.push(`(c.content ILIKE $${params.length} OR d.title ILIKE $${params.length})`);
    }
    const whereClause = `WHERE ${filters.join(' AND ')}`;

    const matchedRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       ${whereClause}`,
      params,
    );

    const itemsRes = await this.pool.query<{
      id: string;
      chunk_index: number;
      document_name: string;
      source_type: string;
      page: number | null;
      text: string;
    }>(
      `SELECT c.id, c.chunk_index, d.title AS document_name, d.source_type, c.page_number AS page, c.content AS text
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
       ${whereClause}
       ORDER BY d.title ASC, c.chunk_index ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      total_documents: Number(totalsRes.rows[0]?.total_docs || 0),
      total_chunks: Number(totalsRes.rows[0]?.total_chunks || 0),
      matched_chunks: Number(matchedRes.rows[0]?.cnt || 0),
      documents: docsRes.rows,
      items: itemsRes.rows,
    };
  }

  @Get('sources')
  async listSources(
    @Query('q') q?: string,
    @Query('domain') domain?: string,
    @Query('offset') rawOffset?: string,
    @Query('limit') rawLimit?: string,
  ) {
    const offset = Math.max(0, Number(rawOffset || 0) || 0);
    const limit = Math.min(50, Math.max(1, Number(rawLimit || 20) || 20));
    const search = (q || '').trim();

    const filters: string[] = [];
    const params: unknown[] = [];
    if (domain && ALLOWED_DOMAINS.has(domain)) {
      params.push(domain);
      filters.push(`d.theme_code = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      filters.push(`d.title ILIKE $${params.length}`);
    }
    const whereClause = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    const totalRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM documents d ${whereClause}`,
      params,
    );

    const rowsRes = await this.pool.query<{
      id: string;
      doc_name: string;
      status: string;
      domain: string;
      source_format: string;
      external_doc_id: string | null;
      source_url: string | null;
      pdf_url: string | null;
      chunk_count: number;
    }>(
      `SELECT
        d.id, d.title AS doc_name,
        CASE WHEN d.status = 'active' THEN 'approved' ELSE d.status END AS status,
        d.theme_code AS domain, d.source_format, d.external_doc_id,
        d.source_url, d.pdf_url, COUNT(c.id)::int AS chunk_count
       FROM documents d
       LEFT JOIN document_chunks c ON c.document_id = d.id
       ${whereClause}
       GROUP BY d.id
       ORDER BY d.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      total: Number(totalRes.rows[0]?.cnt || 0),
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        doc_name: r.doc_name,
        status: r.status,
        domain: r.domain,
        source_format: r.source_format,
        external_doc_id: r.external_doc_id,
        chunk_count: r.chunk_count,
        source_urls: [r.source_url, r.pdf_url].filter(Boolean),
      })),
    };
  }

  @Get('sources/:id')
  async getSourceDetail(
    @Param('id') id: string,
    @Query('offset') rawOffset?: string,
    @Query('limit') rawLimit?: string,
  ) {
    const offset = Math.max(0, Number(rawOffset || 0) || 0);
    const limit = Math.min(50, Math.max(1, Number(rawLimit || 10) || 10));

    const docRes = await this.pool.query<{
      id: string;
      doc_name: string;
      status: string;
      domain: string;
      source_format: string;
      external_doc_id: string | null;
      source_url: string | null;
      pdf_url: string | null;
    }>(
      `SELECT id, title AS doc_name,
        CASE WHEN status = 'active' THEN 'approved' ELSE status END AS status,
        theme_code AS domain, source_format, external_doc_id, source_url, pdf_url
       FROM documents WHERE id = $1`,
      [id],
    );
    const doc = docRes.rows[0];
    if (!doc) throw new NotFoundException('Dokumen tidak ditemukan.');

    const totalRes = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM document_chunks WHERE document_id = $1`,
      [id],
    );
    const chunksRes = await this.pool.query<{
      id: string;
      number: number;
      page: number | null;
    }>(
      `SELECT id, (chunk_index + 1) AS number, page_number AS page
       FROM document_chunks
       WHERE document_id = $1
       ORDER BY chunk_index ASC
       LIMIT $2 OFFSET $3`,
      [id, limit, offset],
    );

    return {
      ...doc,
      chunk_count: Number(totalRes.rows[0]?.cnt || 0),
      source_urls: [doc.source_url, doc.pdf_url].filter(Boolean),
      chunks: chunksRes.rows,
      total: Number(totalRes.rows[0]?.cnt || 0),
      offset,
      limit,
    };
  }

  @Get('sources/:id/chunks/:chunkId')
  async getSourceChunk(
    @Param('id') id: string,
    @Param('chunkId') chunkId: string,
  ) {
    const res = await this.pool.query<{ id: string; text: string }>(
      `SELECT id, content AS text FROM document_chunks WHERE document_id = $1 AND id = $2`,
      [id, chunkId],
    );
    if (!res.rows[0]) throw new NotFoundException('Bagian teks tidak ditemukan.');
    return res.rows[0];
  }

  @Get('structured')
  async listStructuredArtifacts(
    @Query('domain') domain = 'PBB-P2',
    @Query('type') artifactType?: string,
  ) {
    const params: unknown[] = [ALLOWED_DOMAINS.has(domain) ? domain : 'PBB-P2'];
    let where = 'WHERE domain = $1';
    if (artifactType) {
      params.push(artifactType.trim());
      where += ` AND artifact_type = $${params.length}`;
    }
    const res = await this.pool.query(
      `SELECT DISTINCT ON (artifact_path)
        id, package_fingerprint, domain, artifact_type, artifact_path, row_count, payload_json, created_at
       FROM km_structured_artifacts
       ${where}
       ORDER BY artifact_path, created_at DESC`,
      params,
    );
    return { domain: params[0], count: res.rows.length, artifacts: res.rows };
  }
}
