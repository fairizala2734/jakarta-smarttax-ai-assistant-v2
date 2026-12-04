import { Controller, Get, HttpStatus, Inject, Query, Res } from '@nestjs/common';
import { Response } from 'express';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { Pool } from 'pg';
import { loadAppConfig } from '../config/env';
import { BossService } from '../db/boss.service';
import { PG_POOL } from '../db/database.module';
import { AuditLogService } from '../security/audit-log.service';
import { OnnxEmbeddingService } from '../retrieval/onnx-embedding.service';
import { OnnxRerankerService } from '../retrieval/onnx-reranker.service';

@Controller('api')
export class HealthController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly bossService: BossService,
    private readonly auditLogService: AuditLogService,
    private readonly embeddingService: OnnxEmbeddingService,
    private readonly rerankerService: OnnxRerankerService,
  ) {}

  @Get('health')
  getHealth() {
    const cfg = loadAppConfig();
    return {
      status: 'ok',
      service: 'jst-v2-backend',
      profile: cfg.aiProfile,
      auth_enabled: cfg.authEnabled,
      share_feature_enabled: cfg.shareFeatureEnabled,
      context_policy: {
        limit: 8192,
        roomBudget: 5600,
        replyReserve: 1024,
        sourceReserve: 2400,
        systemReserve: 1200,
      },
      ollama: {
        engine: 'llama.cpp',
        default_model: cfg.llmModel,
        installed_local_models: [cfg.llmModel],
      },
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async getReady(@Res() res: Response) {
    const cfg = loadAppConfig();
    const checks: Record<string, unknown> = {
      database: false,
      extensions: [] as string[],
      pg_boss: this.bossService.isReady(),
    };

    try {
      await this.pool.query('SELECT 1');
      checks.database = true;

      const extRes = await this.pool.query<{ extname: string }>(
        `SELECT extname FROM pg_extension WHERE extname IN ('vector', 'pg_trgm', 'pgcrypto') ORDER BY extname`,
      );
      const extensions = extRes.rows.map((r) => r.extname);
      checks.extensions = extensions;

      const statsRes = await this.pool.query<{
        active_documents: string;
        active_chunks: string;
        embedded_chunks: string;
      }>(`
        SELECT
          (SELECT COUNT(*)::text FROM documents WHERE status = 'active') AS active_documents,
          (SELECT COUNT(*)::text FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active') AS active_chunks,
          (SELECT COUNT(*)::text FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active' AND c.embedding IS NOT NULL) AS embedded_chunks
      `);

      checks.onnx_embedding = this.embeddingService.getTelemetry();
      checks.onnx_reranker = this.rerankerService.getTelemetry();

      const allExtensionsReady =
        extensions.includes('vector') &&
        extensions.includes('pg_trgm') &&
        extensions.includes('pgcrypto');

      const ready = Boolean(
        checks.database && allExtensionsReady && checks.pg_boss,
      );

      return res.status(ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
        status: ready ? 'ready' : 'not_ready',
        profile: cfg.aiProfile,
        embedding_dim: cfg.embeddingDim,
        checks,
        corpus: {
          active_documents: Number(statsRes.rows[0]?.active_documents || 0),
          active_chunks: Number(statsRes.rows[0]?.active_chunks || 0),
          embedded_chunks: Number(statsRes.rows[0]?.embedded_chunks || 0),
        },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        status: 'not_ready',
        profile: cfg.aiProfile,
        checks,
        error: error instanceof Error ? error.message : 'Database check failed',
        timestamp: new Date().toISOString(),
      });
    }
  }

  @Get('admin/operations')
  async getAdminOperations() {
    const cfg = loadAppConfig();
    let dbOnline = false;
    let chunks: number | null = null;
    try {
      const res = await this.pool.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.status = 'active'`,
      );
      dbOnline = true;
      chunks = Number(res.rows[0]?.c || 0);
    } catch {
      dbOnline = false;
    }

    let llmOnline = false;
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1500);
      const r = await fetch(`${cfg.llmBaseUrl.replace(/\/$/, '')}/models`, { signal: ac.signal });
      clearTimeout(t);
      llmOnline = r.ok;
    } catch {
      llmOnline = false;
    }

    const totalMemGb = Number((os.totalmem() / 1024 ** 3).toFixed(1));
    const usedMemGb = Number(((os.totalmem() - os.freemem()) / 1024 ** 3).toFixed(1));
    let diskUsedGb = 0;
    let diskTotalGb = 0;
    try {
      const st = fs.statfsSync(process.cwd());
      const totalBytes = st.blocks * st.bsize;
      const freeBytes = st.bfree * st.bsize;
      diskTotalGb = Number((totalBytes / 1024 ** 3).toFixed(1));
      diskUsedGb = Number(((totalBytes - freeBytes) / 1024 ** 3).toFixed(1));
    } catch {
      diskUsedGb = 0;
      diskTotalGb = 0;
    }
    const traffic24 = this.auditLogService.getTrafficSummary24h();

    return {
      sampled_at: new Date().toISOString(),
      uptime_seconds: Math.floor(process.uptime()),
      model: cfg.llmModel,
      auth_enabled: cfg.authEnabled,
      chunks,
      services: {
        app: true,
        qdrant: dbOnline,
        ollama: llmOnline,
      },
      queue: {
        pending: 0,
        capacity: 16,
        active: 0,
      },
      traffic: {
        requests: traffic24.requests,
        errors: traffic24.errors,
        median_chat_ms: traffic24.median_chat_ms,
        series: traffic24.series,
      },
      recent: traffic24.recent,
      hardware: {
        cpu_percent: null,
        cpu_temperature_c: null,
        ram_used_gb: usedMemGb,
        ram_total_gb: totalMemGb,
        disk_used_gb: diskUsedGb,
        disk_total_gb: diskTotalGb,
        gpu: null,
      },
    };
  }

  @Get('admin/events')
  getAdminEvents(
    @Query('category') category?: string,
    @Query('problems_only') problemsOnly?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    return this.auditLogService.query({
      category: category || undefined,
      problemsOnly: problemsOnly === 'true' || problemsOnly === '1',
      offset: Number(offset || 0),
      limit: Number(limit || 20),
    });
  }
}
