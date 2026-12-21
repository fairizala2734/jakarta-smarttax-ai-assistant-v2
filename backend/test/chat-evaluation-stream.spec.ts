import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

// Mock env before importing ChatService so dotenv is never read from real workspace secrets
const mockEnv = vi.hoisted(() => ({
  authEnabled: false,
  aiProfile: 'lite' as 'lite' | 'original',
}));

vi.mock('../src/config/env', () => ({
  loadAppConfig: () => ({
    aiProfile: mockEnv.aiProfile,
    port: 8020,
    frontendOrigin: 'http://localhost:3002',
    databaseUrl: 'postgresql://mock:mock@127.0.0.1:5432/mock',
    llmBaseUrl: 'http://127.0.0.1:8080/v1',
    llmModel: mockEnv.aiProfile === 'original' ? 'gemma-4-e4b-local' : 'qwen3-1.7b-q4_k_m',
    llmThinking: false,
    llmTimeoutMs: 10000,
    llmDeepDiveTimeoutMs: 10000,
    embeddingDim: mockEnv.aiProfile === 'original' ? 1024 : 384,
    embeddingModelDir: './models/mock',
    rerankerModelDir: './models/mock',
    uploadStagingDir: './staging',
    kmMaxUploadBytes: 32 * 1024 * 1024,
    authEnabled: mockEnv.authEnabled,
    shareFeatureEnabled: false,
  }),
}));

import { ChatService } from '../src/chat/chat.service';

function createMockResponse() {
  const chunks: string[] = [];
  let ended = false;
  const res = {
    writableEnded: false,
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    on: vi.fn(),
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return true;
    }),
    end: vi.fn(() => {
      ended = true;
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    }),
  } as unknown as Response;

  const parseEvents = () =>
    chunks
      .join('')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  return { res, parseEvents, isEnded: () => ended };
}

function createMockChatService() {
  const bossSend = vi.fn().mockResolvedValue('job_1');
  const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
  const hybridSearchService = {
    search: vi.fn().mockResolvedValue({
      hits: [
        {
          chunk_id: 'chk_synth_1',
          document_id: 'doc_synth_1',
          title: 'Peraturan Sintetis Nomor 77 Tahun 2099',
          content: 'Tarif pajak hunian sintetis adalah 0,25% sesuai Pasal 12.',
          legal_path: 'Pasal 12',
          page_number: 14,
          score: 0.92,
        },
      ],
      missing_requested_doc: false,
      document_summary_meta: null,
      focused_document_meta: null,
      timings_ms: { total: 12, embed: 3, sql: 4, rerank: 5 },
    }),
  };
  const structuredContextService = {
    buildPromptNotes: vi.fn().mockResolvedValue({
      promptBlock: '',
      relationNotes: [],
      verifiedRelations: [],
      counts: { legal_relations: 0, services: 0, forms: 0 },
    }),
  };
  const inferenceQueueService = {
    acquire: vi.fn().mockResolvedValue(() => undefined),
  };
  const llmClientService = {
    completeShort: vi.fn().mockResolvedValue(''),
    streamChatCompletion: vi.fn().mockImplementation(async function* () {
      yield { type: 'token', content: 'Tarif pajak hunian sintetis adalah 0,25% [1].' };
      return { model: 'qwen3-1.7b-q4_k_m', totalMs: 42 };
    }),
  };
  const calculatorService = {
    tryExtractAndCalculate: vi.fn().mockReturnValue(null),
    reconstructFollowupFromHistory: vi.fn().mockReturnValue(null),
  };
  const bossService = {
    isReady: vi.fn().mockReturnValue(true),
    getClient: vi.fn().mockReturnValue({ send: bossSend }),
  };
  const auditLogService = {
    record: vi.fn().mockResolvedValue(undefined),
  };

  const service = new ChatService(
    pool as never,
    hybridSearchService as never,
    inferenceQueueService as never,
    llmClientService as never,
    calculatorService as never,
    bossService as never,
    structuredContextService as never,
    auditLogService as never,
  );

  return { service, bossSend, hybridSearchService };
}

describe('ChatService streamChat opt-in evaluation_trace (12B / AC03 / AC07)', () => {
  const adminAuthCtx = {
    user: { id: 'admin-eval-1', role: 'admin', status: 'active' },
    session_id: 'sess-admin-1',
    csrf_token_hash: 'h',
    local: false,
  } as never;

  const userAuthCtx = {
    user: { id: 'user-eval-1', role: 'user', status: 'active' },
    session_id: 'sess-user-1',
    csrf_token_hash: 'h',
    local: false,
  } as never;

  beforeEach(() => {
    mockEnv.authEnabled = true;
    mockEnv.aiProfile = 'lite';
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('rejects unauthenticated streamChat calls with HTTP 401 and zero local-developer fallback', async () => {
    const { service } = createMockChatService();
    let statusCode = 0;
    let body: unknown = null;
    const res = {
      status: vi.fn((code: number) => {
        statusCode = code;
        return { json: vi.fn((payload: unknown) => { body = payload; }) };
      }),
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      on: vi.fn(),
      writableEnded: false,
    } as never;

    await service.streamChat(
      {
        message: 'Halo tanpa sesi',
        room_id: 'room_unauth_1',
        tema_pajak: 'PBB-P2',
      },
      res,
      undefined,
    );

    expect(statusCode).toBe(401);
    expect((body as { code?: string })?.code).toBe('authentication_required');
  });

  it('normal chat does NOT emit evaluation_trace and emits exactly one terminal done event', async () => {
    const { service, bossSend } = createMockChatService();
    const { res, parseEvents } = createMockResponse();

    await service.streamChat(
      {
        message: 'Berapa tarif pajak hunian sintetis pada Pasal 12?',
        room_id: 'room_normal_1',
        tema_pajak: 'PBB-P2',
      },
      res,
      userAuthCtx,
    );

    const events = parseEvents();
    const doneEvents = events.filter((e) => e.type === 'done');
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(doneEvents.length).toBe(1);
    expect(errorEvents.length).toBe(0);
    expect(doneEvents[0].evaluation_trace).toBeUndefined();
    expect(bossSend).toHaveBeenCalledTimes(1);
  });

  it('opt-in Admin capture attaches evaluation_trace without altering answer and skips room-memory on isolated replay rooms', async () => {
    const { service, bossSend } = createMockChatService();
    const { res, parseEvents } = createMockResponse();

    await service.streamChat(
      {
        message: 'Berapa tarif pajak hunian sintetis pada Pasal 12?',
        room_id: 'eval_replay_case_synth_001',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      res,
      adminAuthCtx,
    );

    const events = parseEvents();
    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent).toBeTruthy();
    expect(doneEvent.answer).toContain('0,25%');
    expect(doneEvent.evaluation_trace).toBeTruthy();
    expect(doneEvent.evaluation_trace.retrieved_hits.length).toBe(1);
    expect(doneEvent.evaluation_trace.model_context_evidence.length).toBe(1);
    expect(doneEvent.evaluation_trace.final_citations.length).toBe(1);
    expect(bossSend).not.toHaveBeenCalled();
  });

  it('refuses evaluation_trace for regular User even if client sets evaluation_capture=true', async () => {
    const { service } = createMockChatService();
    const { res, parseEvents } = createMockResponse();

    await service.streamChat(
      {
        message: 'Berapa tarif pajak hunian sintetis pada Pasal 12?',
        room_id: 'room_auth_1',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      res,
      userAuthCtx,
    );

    const doneEvent = parseEvents().find((e) => e.type === 'done');
    expect(doneEvent).toBeTruthy();
    expect(doneEvent.evaluation_trace).toBeUndefined();
  });

  it('supports opt-in evaluation_trace on original profile (GPU/1024 strategy) without altering answer', async () => {
    mockEnv.aiProfile = 'original';
    const { service, bossSend } = createMockChatService();
    const { res, parseEvents } = createMockResponse();

    await service.streamChat(
      {
        message: 'Berapa tarif pajak hunian sintetis pada Pasal 12?',
        room_id: 'eval_replay_original_001',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      res,
      adminAuthCtx,
    );

    const events = parseEvents();
    const doneEvents = events.filter((e) => e.type === 'done');
    expect(doneEvents.length).toBe(1);
    expect(doneEvents[0].answer).toContain('0,25%');
    expect(doneEvents[0].evaluation_trace).toBeTruthy();
    expect(doneEvents[0].evaluation_trace.profile).toBe('original');
    expect(doneEvents[0].evaluation_trace.retrieved_hits.length).toBe(1);
    expect(bossSend).not.toHaveBeenCalled();
  });

  it('emits evaluation_trace on insufficient-evidence terminal path when evaluation_capture=true', async () => {
    mockEnv.aiProfile = 'original';
    const { service, hybridSearchService } = createMockChatService();
    hybridSearchService.search.mockResolvedValueOnce({
      hits: [],
      missing_requested_doc: true,
      document_summary_meta: null,
      focused_document_meta: null,
      timings_ms: { total: 8, embed: 2, sql: 3, rerank: 3 },
    });
    const { res, parseEvents } = createMockResponse();

    await service.streamChat(
      {
        message: 'Apa isi Peraturan Sintetis Nomor 999 Tahun 2099 yang tidak ada di korpus?',
        room_id: 'eval_replay_missing_001',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      res,
      adminAuthCtx,
    );

    const events = parseEvents();
    const doneEvents = events.filter((e) => e.type === 'done');
    const errorEvents = events.filter((e) => e.type === 'error');
    expect(doneEvents.length).toBe(1);
    expect(errorEvents.length).toBe(0);
    expect(doneEvents[0].evaluation_trace).toBeTruthy();
    expect(doneEvents[0].evaluation_trace.retrieved_hits).toEqual([]);
    expect(doneEvents[0].evaluation_trace.final_citations).toEqual([]);
    expect(doneEvents[0].evaluation_trace.profile).toBe('original');
  });

  it('1B-1a / AC3–AC4: emits production rerank_logit, sanitized excerpt, and accurate reversed same-page chunk mapping on both lite & original', async () => {
    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;
      const { service, hybridSearchService } = createMockChatService();
      hybridSearchService.search.mockResolvedValueOnce({
        hits: [
          {
            chunk_id: 'chk_same_page_1',
            document_id: 'doc_synth_same',
            title: 'Peraturan Sintetis Nomor 88 Tahun 2099',
            theme_code: 'PBB-P2',
            content: 'Ketentuan Pasal 4 ayat (1) pada halaman 20.',
            legal_path: 'Pasal 4 ayat (1)',
            page_number: 20,
            source_url: null,
            pdf_url: null,
            portal_label: null,
            pdf_mode: null,
            legal_status: 'active',
            context_role: 'primary',
            scores: {
              vector: 0.91,
              fts: 0.5,
              trgm: 0.2,
              pasal_boost: 0,
              passage_boost: 0,
              rerank_logit: -0.75,
              final: 1.15,
            },
          },
          {
            chunk_id: 'chk_same_page_2',
            document_id: 'doc_synth_same',
            title: 'Peraturan Sintetis Nomor 88 Tahun 2099',
            theme_code: 'PBB-P2',
            content: 'Ketentuan Pasal 5 ayat (2) pada halaman 20.',
            legal_path: 'Pasal 5 ayat (2)',
            page_number: 20,
            source_url: null,
            pdf_url: null,
            portal_label: null,
            pdf_mode: null,
            legal_status: 'active',
            context_role: 'primary',
            scores: {
              vector: 0.89,
              fts: 0.4,
              trgm: 0.1,
              pasal_boost: 0,
              passage_boost: 0,
              rerank_logit: 0,
              final: 1.05,
            },
          },
        ],
        missing_requested_doc: null,
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 10, embed: 2, sql: 4, rerank: 4 },
      });

      const { res, parseEvents } = createMockResponse();
      await service.streamChat(
        {
          message: 'Jelaskan Pasal 4 ayat (1) dan Pasal 5 ayat (2) pada Peraturan Sintetis Nomor 88 Tahun 2099',
          room_id: `eval_test_${profile}_01`,
          tema_pajak: 'PBB-P2',
          evaluation_capture: true,
        },
        res,
        adminAuthCtx,
      );

      const doneEvent = parseEvents().find((e) => e.type === 'done');
      expect(doneEvent).toBeTruthy();
      expect(doneEvent.evaluation_trace.profile).toBe(profile);
      expect(doneEvent.evaluation_trace.retrieved_hits[0].rerank_score).toBe(-0.75);
      expect(doneEvent.evaluation_trace.retrieved_hits[1].rerank_score).toBe(0);
      expect(doneEvent.evaluation_trace.final_citations[0].snippet).toContain('Pasal 4 ayat (1)');
      expect(doneEvent.evaluation_trace.incomplete_mapping).toBe(false);
      expect(doneEvent.evaluation_trace.marker_mapping[0]).toMatchObject({
        prompt_marker: 1,
        answer_marker: 1,
        evidence_id: 'chk_same_page_1',
        complete: true,
      });
    }
  });
});
