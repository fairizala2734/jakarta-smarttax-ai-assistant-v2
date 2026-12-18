import { Controller, Get, HttpStatus, Inject, Query, Req, Res } from '@nestjs/common';
import { Response } from 'express';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { Pool } from 'pg';
import type { AuthenticatedRequest } from '../auth/session.guard';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';
import { BossService } from '../db/boss.service';
import { PG_POOL } from '../db/database.module';
import { InferenceQueueService } from '../inference/inference-queue.service';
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
    private readonly inferenceQueueService: InferenceQueueService,
  ) {}

  @Get('health')
  getHealth(@Req() req?: AuthenticatedRequest) {
    const cfg = loadAppConfig();
    if (cfg.authEnabled && !req?.authContext) {
      return {
        status: 'ok',
        service: 'jst-v2-backend',
        auth_enabled: true,
        app_version: cfg.appVersion,
        timestamp: new Date().toISOString(),
      };
    }
    const strategy = getProfileStrategy(cfg.aiProfile);
    const contextLimit = cfg.aiProfile === 'original' ? 12288 : 8192;
    const roomBudget = cfg.aiProfile === 'original' ? 8800 : 5600;
    const sourceReserve = cfg.aiProfile === 'original' ? 4000 : 2400;
    return {
      status: 'ok',
      service: 'jst-v2-backend',
      profile: cfg.aiProfile,
      embedding_dim: cfg.embeddingDim,
      auth_enabled: cfg.authEnabled,
      share_feature_enabled: cfg.shareFeatureEnabled,
      context_policy: {
        limit: contextLimit,
        roomBudget,
        replyReserve: strategy.budget.ragMaxTokens,
        sourceReserve,
        systemReserve: 1200,
      },
      llm_runtime: {
        engine: 'llama.cpp',
        default_model: cfg.llmModel,
        installed_local_models: [cfg.llmModel],
      },
      ollama: {
        engine: 'llama.cpp',
        default_model: cfg.llmModel,
        installed_local_models: [cfg.llmModel],
      },
      queue: this.inferenceQueueService.getStats(),
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async getReady(@Res() res: Response, @Req() req?: AuthenticatedRequest) {
    const cfg = loadAppConfig();
    const isUnauthenticatedPublic = cfg.authEnabled && !req?.authContext;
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

      const embTelemetry = this.embeddingService.getTelemetry();
      const rerankTelemetry = this.rerankerService.getTelemetry();
      checks.onnx_embedding = embTelemetry;
      checks.onnx_reranker = rerankTelemetry;

      let llmOnline = false;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 1200);
        const r = await fetch(`${cfg.llmBaseUrl.replace(/\/$/, '')}/models`, { signal: ac.signal });
        clearTimeout(t);
        llmOnline = r.ok;
      } catch {
        llmOnline = false;
      }
      checks.llm = { reachable: llmOnline, engine: 'llama.cpp', model: cfg.llmModel };
      checks.queue = this.inferenceQueueService.getStats();

      const allExtensionsReady =
        extensions.includes('vector') &&
        extensions.includes('pg_trgm') &&
        extensions.includes('pgcrypto');

      const storageReady = Boolean(
        checks.database && allExtensionsReady && checks.pg_boss,
      );
      const chatReady = Boolean(
        storageReady &&
          llmOnline &&
          Boolean((embTelemetry as { ready?: boolean }).ready ?? true) &&
          Boolean((rerankTelemetry as { ready?: boolean }).ready ?? true),
      );

      if (isUnauthenticatedPublic) {
        return res.status(storageReady ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
          status: storageReady ? 'ready' : 'not_ready',
          timestamp: new Date().toISOString(),
        });
      }

      return res.status(storageReady ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
        status: storageReady ? 'ready' : 'not_ready',
        storage_ready: storageReady,
        chat_ready: chatReady,
        profile: cfg.aiProfile,
        embedding_dim: cfg.embeddingDim,
        context_limit: cfg.aiProfile === 'original' ? 12288 : 8192,
        checks,
        corpus: {
          active_documents: Number(statsRes.rows[0]?.active_documents || 0),
          active_chunks: Number(statsRes.rows[0]?.active_chunks || 0),
          embedded_chunks: Number(statsRes.rows[0]?.embedded_chunks || 0),
        },
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (isUnauthenticatedPublic) {
        return res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
          status: 'not_ready',
          timestamp: new Date().toISOString(),
        });
      }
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
        postgres: dbOnline,
        qdrant: dbOnline,
        llama_server: llmOnline,
        ollama: llmOnline,
      },
      queue: (() => {
        const q = this.inferenceQueueService.getStats();
        return {
          active: q.active,
          queued: q.queued,
          max_concurrent: q.max_concurrent,
          pending: q.queued,
          capacity: q.max_concurrent,
        };
      })(),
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
