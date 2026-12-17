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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Pool } from 'pg';
import { PG_POOL } from '../db/database.module';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';
import { InferenceQueueService } from '../inference/inference-queue.service';
import { LlmClientService } from '../inference/llm-client.service';
import { HybridSearchService } from '../retrieval/hybrid-search.service';
import { OnnxEmbeddingService } from '../retrieval/onnx-embedding.service';
import { KmUploadService } from './km-upload.service';
import { KmIngestionService } from './km-ingestion.service';
import { DirectSourceIngestionService } from './direct-source-ingestion.service';

const ALLOWED_DOMAINS = new Set(['PBB-P2', 'JPB', 'PBJT', 'BPHTB', 'REKLAME', 'PAT']);

interface EvalGoldenCase {
  id: string;
  domain: string;
  pertanyaan: string;
  referensi_regulasi: string;
  kunci_jawaban: string;
  expected_keywords: string[];
  expected_doc_pattern: RegExp;
}

const EVAL_DATASET: EvalGoldenCase[] = [
  {
    id: 'T01',
    domain: 'PBB-P2',
    pertanyaan: 'Berdasarkan UU HKPD, apa yang dimaksud dengan Pajak Bumi dan Bangunan Perdesaan dan Perkotaan (PBB-P2)? Sebutkan dasar hukum dan pasalnya.',
    referensi_regulasi: 'UU Nomor 1 Tahun 2022 Pasal 38-39',
    kunci_jawaban: 'PBB-P2 adalah pajak atas bumi dan/atau bangunan yang dimiliki, dikuasai, dan/atau dimanfaatkan oleh orang pribadi atau Badan, dengan pengecualian objek tertentu.',
    expected_keywords: ['bumi', 'bangunan', 'pasal 38'],
    expected_doc_pattern: /undang[- ]?undang\s+nomor\s+1\s+tahun\s+2022/i,
  },
  {
    id: 'T02',
    domain: 'PBB-P2',
    pertanyaan: 'Berapa tarif PBB-P2 DKI Jakarta menurut Pasal 34 Perda 1/2024?',
    referensi_regulasi: 'Perda DKI Jakarta Nomor 1 Tahun 2024 Pasal 34',
    kunci_jawaban: 'Tarif umum PBB-P2 sebesar 0,5% dan tarif lahan produksi pangan dan ternak sebesar 0,25%.',
    expected_keywords: ['0,5%', '0,25%', 'pasal 34'],
    expected_doc_pattern: /peraturan\s+daerah\s+nomor\s+1\s+tahun\s+2024/i,
  },
  {
    id: 'T03',
    domain: 'PBB-P2',
    pertanyaan: 'Apa ketentuan persentase dasar pengenaan PBB-P2 untuk hunian dan selain hunian pada Pergub 17/2024?',
    referensi_regulasi: 'Pergub DKI Jakarta Nomor 17 Tahun 2024 Pasal 2-3',
    kunci_jawaban: 'Persentase NJOP ditetapkan 40% untuk objek hunian dan 60% untuk objek selain hunian termasuk tanah kosong.',
    expected_keywords: ['40%', '60%', 'hunian'],
    expected_doc_pattern: /peraturan\s+gubernur\s+nomor\s+17\s+tahun\s+2024/i,
  },
  {
    id: 'B1',
    domain: 'PBB-P2',
    pertanyaan: 'Apakah Perda DKI Jakarta Nomor 16 Tahun 2011 tentang PBB-P2 masih berlaku? Sebutkan aturan dan pasal yang mencabutnya.',
    referensi_regulasi: 'Perda DKI Jakarta Nomor 1 Tahun 2024 Pasal 116 huruf k',
    kunci_jawaban: 'Perda 16 Tahun 2011 telah dicabut dan dinyatakan tidak berlaku berdasarkan Pasal 116 huruf k Perda Nomor 1 Tahun 2024.',
    expected_keywords: ['dicabut', 'pasal 116', 'huruf k'],
    expected_doc_pattern: /peraturan\s+daerah\s+nomor\s+1\s+tahun\s+2024/i,
  },
  {
    id: 'I1',
    domain: 'PBB-P2',
    pertanyaan: 'Saya punya dua rumah di Jakarta. Apakah pengurang NJOPTKP Rp60 juta bisa dipakai untuk keduanya pada tahun pajak yang sama? Cantumkan dasar hukumnya.',
    referensi_regulasi: 'Perda DKI Jakarta Nomor 1 Tahun 2024 Pasal 33 ayat (4)-(5)',
    kunci_jawaban: 'NJOPTKP Rp60 juta hanya diberikan untuk 1 objek pajak per Wajib Pajak per tahun pajak (Pasal 33 ayat (4) dan (5) Perda 1/2024).',
    expected_keywords: ['60', 'satu', 'pasal 33'],
    expected_doc_pattern: /peraturan\s+daerah\s+nomor\s+1\s+tahun\s+2024/i,
  },
  {
    id: 'M1',
    domain: 'PBB-P2',
    pertanyaan: 'Bagaimana cara mengajukan keberatan kalau nilai SPPT PBB-P2 saya keliru? Jelaskan batas waktu dan syaratnya dengan rujukan.',
    referensi_regulasi: 'PP 35/2023 Pasal 89 ayat (3) & Pergub DKI 115/2017 Pasal 5 ayat (2) huruf f',
    kunci_jawaban: 'Keberatan diajukan paling lama 3 bulan sejak pengiriman/tanggal SPPT kecuali keadaan kahar.',
    expected_keywords: ['3', 'bulan', 'keberatan'],
    expected_doc_pattern: /(?:peraturan\s+pemerintah\s+nomor\s+35\s+tahun\s+2023|peraturan\s+gubernur\s+nomor\s+115\s+tahun\s+2017)/i,
  },
  {
    id: 'R1',
    domain: 'PBB-P2',
    pertanyaan: 'Apakah data yang saya laporkan untuk PBB-P2 boleh diberikan kepada siapa saja menurut Pergub 21 Tahun 2023? Jelaskan singkat dan sebut pasalnya.',
    referensi_regulasi: 'Pergub DKI Jakarta Nomor 21 Tahun 2023 Pasal 21',
    kunci_jawaban: 'Tidak bebas dibagikan; pejabat wajib menjaga kerahasiaan data Wajib Pajak berdasarkan Pasal 21 ayat (1) Pergub 21/2023.',
    expected_keywords: ['rahasia', 'pasal 21'],
    expected_doc_pattern: /peraturan\s+gubernur\s+nomor\s+21\s+tahun\s+2023/i,
  },
];

const EVAL_SNAPSHOT_PATH = path.resolve(process.cwd(), 'data', 'eval-snapshots.json');

@Controller('api/rag')
export class KnowledgeController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly kmUploadService: KmUploadService,
    private readonly kmIngestionService: KmIngestionService,
    private readonly directSourceIngestionService: DirectSourceIngestionService,
    private readonly inferenceQueueService: InferenceQueueService,
    private readonly embeddingService: OnnxEmbeddingService,
    private readonly hybridSearchService: HybridSearchService,
    private readonly llmClientService: LlmClientService,
  ) {}

  private loadEvalSnapshots(): Array<Record<string, unknown>> {
    try {
      if (!fs.existsSync(EVAL_SNAPSHOT_PATH)) return [];
      const raw = fs.readFileSync(EVAL_SNAPSHOT_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveEvalSnapshots(snapshots: Array<Record<string, unknown>>): void {
    try {
      const dir = path.dirname(EVAL_SNAPSHOT_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(EVAL_SNAPSHOT_PATH, JSON.stringify(snapshots.slice(-30), null, 2), 'utf-8');
    } catch {
      // Non-fatal: snapshot persistence error must not break telemetry response
    }
  }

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

  @Post('ingest-pdf')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  async ingestPdf(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('domain') rawDomain?: string,
    @Body('kontributor') rawContributor?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('File PDF wajib diunggah.');
    }
    const domain = (rawDomain || 'PBB-P2').trim();
    if (!ALLOWED_DOMAINS.has(domain)) {
      throw new UnprocessableEntityException('Kategori pajak tidak valid.');
    }
    const contributor = (rawContributor || 'Internal Bapenda').trim();
    const ingestion = await this.directSourceIngestionService.ingestPdf(
      file.buffer,
      file.originalname || 'dokumen.pdf',
      domain,
      contributor,
    );
    const dashboard = await this.getTelemetry();
    return { ingestion, dashboard };
  }

  @Post('ingest-excel')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  async ingestExcel(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('category') rawCategory?: string,
    @Body('domain') rawDomain?: string,
    @Body('kontributor') rawContributor?: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('File Excel (.xlsx) atau CSV wajib diunggah.');
    }
    const domain = (rawCategory || rawDomain || 'PBB-P2').trim();
    if (!ALLOWED_DOMAINS.has(domain)) {
      throw new UnprocessableEntityException('Kategori pajak tidak valid.');
    }
    const contributor = (rawContributor || 'Internal Bapenda').trim();
    const ingestion = await this.directSourceIngestionService.ingestExcelOrCsv(
      file.buffer,
      file.originalname || 'data.xlsx',
      domain,
      contributor,
    );
    const dashboard = await this.getTelemetry();
    return { ingestion, dashboard };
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
      contributor: string;
      created_at: Date;
      chunk_count: number;
    }>(`
      SELECT d.id, d.title, d.theme_code, d.source_format,
             COALESCE(NULLIF(d.metadata_json->>'contributor', ''), NULLIF(d.portal_label, ''), 'KM Collector') AS contributor,
             d.created_at, COUNT(c.id)::int AS chunk_count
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
      contributor: r.contributor || 'KM Collector',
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
      hardware: (() => {
        const strategy = getProfileStrategy(cfg.aiProfile);
        const embTel = this.embeddingService.getTelemetry() as { model?: string; dim?: number };
        const embModel =
          embTel.model ||
          (cfg.embeddingDim === 1024 ? 'bge-m3-onnx' : 'multilingual-e5-small-onnx');
        return {
          system: `JST v2.0 (${cfg.aiProfile})`,
          gpu: cfg.aiProfile === 'lite' ? 'CPU-only (llama.cpp + ONNX)' : 'GPU (llama.cpp + ONNX)',
          vram_gb: null,
          llm_engine: 'llama.cpp',
          primary_llm: cfg.llmModel,
          embedding_model: embModel,
          embedding_dim: cfg.embeddingDim,
          flash_attention: cfg.aiProfile === 'original',
          kv_cache_type: 'q4_k_m',
          num_ctx: cfg.aiProfile === 'original' ? 12288 : 8192,
          temperature: strategy.sampling.ragTemperature,
          top_p: 0.9,
          top_k: 40,
          llm_online: llmOnline,
          ollama_online: llmOnline,
          installed_models: [cfg.llmModel],
          queue: this.inferenceQueueService.getStats(),
        };
      })(),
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
      latest_snapshot: (() => {
        const snaps = this.loadEvalSnapshots();
        return snaps.length > 0 ? snaps[snaps.length - 1] : null;
      })(),
      evaluation_readiness: {
        ready: totalChunks > 0,
        live_llm_ready: totalChunks > 0 && llmOnline,
        source_chunks: totalChunks,
        golden_items: EVAL_DATASET.length,
        reason:
          totalChunks === 0
            ? 'Belum ada dokumen terindeks.'
            : !llmOnline
              ? 'Korpus siap untuk uji retrieval_only; llama-server belum terhubung untuk uji live_llm.'
              : `Korpus (${totalChunks} chunk) dan llama-server siap untuk evaluasi retrieval_only & live_llm (${EVAL_DATASET.length} kasus).`,
      },
      history_timeline: this.loadEvalSnapshots().map((s) => ({
        timestamp: s.timestamp,
        mode: s.evaluation_mode ?? 'retrieval_only',
        smarttax_iq_percentage: s.smarttax_iq_percentage,
        answer_quality_measured: s.answer_quality_measured ?? false,
        profile: s.profile,
        model: s.model,
      })),
    };
  }

  @Post('evaluate')
  async runEvaluation(
    @Body()
    body?: {
      mode?: 'retrieval_only' | 'live_llm';
      use_live_llm?: boolean;
      trigger_event?: string;
    },
  ) {
    const cfg = loadAppConfig();
    const evalMode: 'retrieval_only' | 'live_llm' =
      body?.mode === 'live_llm' || body?.use_live_llm === true ? 'live_llm' : 'retrieval_only';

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

    if (evalMode === 'live_llm' && !llmOnline) {
      throw new ServiceUnavailableException(
        'Mode live_llm memerlukan layanan llama-server aktif. Gunakan mode retrieval_only atau nyalakan llama-server terlebih dahulu.',
      );
    }

    const previousSnapshots = this.loadEvalSnapshots();
    const prevScore =
      previousSnapshots.length > 0
        ? Number(previousSnapshots[previousSnapshots.length - 1].smarttax_iq_percentage || 0)
        : 0;

    const itemResults: Array<Record<string, unknown>> = [];
    let retrievalHitSum = 0;
    let keywordHitSum = 0;
    let answerScoreSum = 0;

    for (const tc of EVAL_DATASET) {
      const t0 = Date.now();
      const searchRes = await this.hybridSearchService.search(tc.pertanyaan, tc.domain, 5);
      const retrievalMs = Date.now() - t0;
      const docRankIdx = searchRes.hits.findIndex((h) => tc.expected_doc_pattern.test(h.title));
      const retrievalHit = docRankIdx >= 0 ? 100 : 0;
      retrievalHitSum += retrievalHit;

      const combinedContext = searchRes.hits.map((h) => h.content).join('\n').toLowerCase();
      let liveAnswer: string | null = null;
      let generationMs = 0;

      if (evalMode === 'live_llm') {
        const g0 = Date.now();
        const ctxBlock = searchRes.hits
          .slice(0, 5)
          .map((h, idx) => `[${idx + 1}] ${h.title} (${h.legal_path || 'Bagian'})\n${h.content.slice(0, 700)}`)
          .join('\n\n');
        const release = await this.inferenceQueueService.acquire();
        try {
          liveAnswer = await this.llmClientService.completeShort(
            [
              {
                role: 'system',
                content:
                  'Anda asisten perpajakan DKI Jakarta. Jawab akurat dan ringkas hanya berdasarkan kutipan bernomor [1], [2], dst.',
              },
              {
                role: 'user',
                content: `Kutipan:\n${ctxBlock}\n\nPertanyaan: ${tc.pertanyaan}`,
              },
            ],
            { maxTokens: 320, temperature: 0.1, timeoutMs: 45_000 },
          );
        } finally {
          release();
        }
        generationMs = Date.now() - g0;
      }

      const evalTargetText = (liveAnswer ?? combinedContext).toLowerCase();
      const matchedKw = tc.expected_keywords.filter((kw) => evalTargetText.includes(kw.toLowerCase()));
      const missingKw = tc.expected_keywords.filter((kw) => !evalTargetText.includes(kw.toLowerCase()));
      const kwRatio = tc.expected_keywords.length > 0 ? (matchedKw.length / tc.expected_keywords.length) * 100 : 100;
      keywordHitSum += kwRatio;

      const caseScore =
        evalMode === 'live_llm'
          ? Number((0.4 * retrievalHit + 0.6 * kwRatio).toFixed(1))
          : Number((0.6 * retrievalHit + 0.4 * kwRatio).toFixed(1));
      answerScoreSum += caseScore;
      const status = caseScore >= 75 ? 'PASS' : caseScore >= 60 ? 'PARTIAL' : 'FAIL';

      itemResults.push({
        id: tc.id,
        domain: tc.domain,
        pertanyaan: tc.pertanyaan,
        referensi_regulasi: tc.referensi_regulasi,
        kunci_jawaban: tc.kunci_jawaban,
        current_score: caseScore,
        previous_score: 0,
        score_delta: caseScore,
        status,
        verification_status: evalMode === 'live_llm' ? (matchedKw.length === tc.expected_keywords.length ? 'verified_heuristic' : 'unverified') : 'retrieval_only',
        previous_answer: '—',
        current_answer:
          evalMode === 'live_llm'
            ? liveAnswer || '(kosong)'
            : `[Mode retrieval_only — tidak menilai jawaban LLM] Dokumen acuan ${docRankIdx >= 0 ? `ditemukan di peringkat #${docRankIdx + 1}` : 'belum masuk top-5'}.`,
        cosine_similarity_pct: retrievalHit,
        keyword_hit_ratio_pct: Number(kwRatio.toFixed(1)),
        faithfulness_pct: evalMode === 'live_llm' ? Number(kwRatio.toFixed(1)) : 0,
        missing_keywords: missingKw,
        timings_ms: { retrieval_ms: retrievalMs, generation_ms: generationMs, total_ms: retrievalMs + generationMs },
        retrieved_sources: searchRes.hits.slice(0, 5).map((h) => ({
          chunk_id: h.chunk_id,
          doc_name: h.title,
          domain: h.theme_code,
          source_type: 'pdf_regulasi',
          similarity: Number((h.scores.vector * 100).toFixed(1)),
          fusion_rrf_score: Number(h.scores.final.toFixed(4)),
          rerank_logit: h.scores.rerank_logit,
          excerpt: h.content.slice(0, 260),
        })),
      });
    }

    const n = EVAL_DATASET.length;
    const avgRetrieval = Number((retrievalHitSum / n).toFixed(2));
    const avgKeyword = Number((keywordHitSum / n).toFixed(2));
    const overallScore = Number((answerScoreSum / n).toFixed(2));
    const deltaChange = Number((overallScore - prevScore).toFixed(2));

    const snapshot = {
      timestamp: new Date().toISOString(),
      trigger_event: body?.trigger_event || 'Manual Benchmark Audit Execution',
      evaluation_mode: evalMode,
      answer_quality_measured: evalMode === 'live_llm',
      profile: cfg.aiProfile,
      model: cfg.llmModel,
      dataset_count: n,
      rubrik_lama_avg_10: evalMode === 'live_llm' ? Number((overallScore / 10).toFixed(2)) : null,
      rubrik_mutu_usulan: evalMode === 'live_llm'
        ? {
            measured: true,
            note: 'Skor heuristik otomatis; substansi hukum kritis tetap wajib diverifikasi terhadap bunyi sumber.',
            weighted_score_10: Number((overallScore / 10).toFixed(2)),
          }
        : {
            measured: false,
            note: 'Mode retrieval_only hanya mengukur pencarian sumber (bukan mutu jawaban LLM).',
            weighted_score_10: null,
          },
      smarttax_iq_percentage: overallScore,
      delta_change: deltaChange,
      golden_eval_accuracy: evalMode === 'live_llm' ? avgKeyword : 0,
      faithfulness_score: evalMode === 'live_llm' ? avgKeyword : 0,
      retrieval_precision: avgRetrieval,
      domain_coverage: avgRetrieval,
      items: itemResults,
    };

    this.saveEvalSnapshots([...previousSnapshots, snapshot]);
    const dashboard = await this.getTelemetry();
    return { snapshot, dashboard };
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
