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
import { CalculatorService } from '../src/calculator/calculator.service';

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

function createMockChatService(opts?: {
  useRealCalculator?: boolean;
  llmAnswer?: string;
  routerJson?: Record<string, unknown> | null;
}) {
  const bossSend = vi.fn().mockResolvedValue('job_1');
  const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
  const capturedStreamMessages: Array<Array<{ role: string; content: string }>> = [];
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
    getDocumentCatalog: vi.fn().mockResolvedValue({
      total_active: 3,
      filtered_count: 3,
      year_min: 2024,
      year_max: 2026,
      type_counts: [{ label: 'Peraturan Daerah (Perda)', count: 3 }],
      items: [
        {
          document_id: 'doc_cat_1',
          title: 'Perda Sintetis Nomor 1 Tahun 2024',
          year: 2024,
          source_url: null,
          pdf_url: null,
          portal_label: null,
          pdf_mode: null,
          legal_status: 'active',
        },
      ],
    }),
    expandDocumentDeepening: vi.fn().mockResolvedValue(null),
    findActiveResidentialExemptionPolicy: vi.fn().mockResolvedValue(null),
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
    completeShort: vi
      .fn()
      .mockResolvedValue(opts?.routerJson ? JSON.stringify(opts.routerJson) : ''),
    streamChatCompletion: vi.fn().mockImplementation(async function* (
      messages: Array<{ role: string; content: string }>,
    ) {
      capturedStreamMessages.push(messages);
      yield {
        type: 'token',
        content: opts?.llmAnswer ?? 'Tarif pajak hunian sintetis adalah 0,25% [1].',
      };
      return {
        model: mockEnv.aiProfile === 'original' ? 'gemma-4-e4b-local' : 'qwen3-1.7b-q4_k_m',
        totalMs: 42,
      };
    }),
  };
  const realCalc = opts?.useRealCalculator ? new CalculatorService() : null;
  const calculatorService = realCalc
    ? {
        tryExtractAndCalculate: vi.fn((q: string) => realCalc.tryExtractAndCalculate(q)),
        reconstructFollowupFromHistory: vi.fn(
          (
            h: Array<{ role: string; content: string }>,
            q: string,
            cached?: Parameters<CalculatorService['reconstructFollowupFromHistory']>[2],
          ) => realCalc.reconstructFollowupFromHistory(h, q, cached),
        ),
      }
    : {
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

  return {
    service,
    bossSend,
    hybridSearchService,
    llmClientService,
    calculatorService,
    capturedStreamMessages,
  };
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
});

describe('Tahap 1B (JST-20261222-001) — Perapian Lima Konflik Logika K1–K5 (lite & original)', () => {
  const userAuthCtx = {
    user: { id: 'user-k1-k5', role: 'user', status: 'active' },
    session_id: 'sess-k1-k5',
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

  it('AC1 / K1: aligns summary opening directives and separates simple language from length cap and year override (lite & original)', async () => {
    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;
      const { service, hybridSearchService, capturedStreamMessages } = createMockChatService();
      hybridSearchService.search.mockResolvedValueOnce({
        hits: [
          {
            chunk_id: 'chk_2025_1',
            document_id: 'doc_2025',
            title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
            content: 'BAB I Ketentuan Umum dan BAB II Tarif Pajak Tahun 2025.',
            legal_path: 'BAB I',
            page_number: 1,
            score: 0.91,
          },
        ],
        missing_requested_doc: null,
        document_summary_meta: {
          document_id: 'doc_2025',
          document_title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
          is_partial_corpus_extract: false,
          is_stratified_subset: true,
          selected_chunks: 1,
          indexed_sections: ['BAB I', 'BAB II', 'BAB III'],
          page_min: 1,
          page_max: 20,
          chapter_outline: ['BAB I Ketentuan Umum', 'BAB II Tarif'],
        },
        focused_document_meta: null,
        timings_ms: { total: 10, embed: 3, sql: 4, rerank: 3 },
      });

      const { res } = createMockResponse();
      await service.streamChat(
        {
          message:
            'Jelaskan rinci per BAB dengan bahasa sederhana untuk Peraturan Sintetis Nomor 77 Tahun 2025',
          room_id: `room_k1_detail_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        res,
        userAuthCtx,
      );

      const sysPrompt = capturedStreamMessages[0]?.[0]?.content || '';
      // Must NOT simultaneously command AND forbid an intro preamble
      const commandsIntro = /Awali (?:jawaban secara natural|langsung dengan identitas resmi)/i.test(
        sysPrompt,
      );
      const forbidsIntro = /DILARANG menulis paragraf perkenalan/i.test(sysPrompt);
      expect(commandsIntro && forbidsIntro).toBe(false);
      // Must NOT impose 300-550 char cap or forbid requested year 2025
      expect(sysPrompt).not.toContain('300–550 karakter');
      expect(sysPrompt).not.toMatch(/jangan ulang tahun 2024\/2025/i);
      expect(sysPrompt).not.toMatch(/Fokus HANYA pada ketentuan tahun terbaru/i);

      // Control 1: first ordinary summary keeps official title in opening
      hybridSearchService.search.mockResolvedValueOnce({
        hits: [
          {
            chunk_id: 'chk_2025_1',
            document_id: 'doc_2025',
            title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
            content: 'BAB I Ketentuan Umum.',
            legal_path: 'BAB I',
            page_number: 1,
            score: 0.91,
          },
        ],
        missing_requested_doc: null,
        document_summary_meta: {
          document_id: 'doc_2025',
          document_title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
          is_partial_corpus_extract: false,
          is_stratified_subset: true,
          selected_chunks: 1,
          indexed_sections: ['BAB I', 'BAB II'],
          page_min: 1,
          page_max: 10,
        },
        focused_document_meta: null,
        timings_ms: { total: 10, embed: 3, sql: 4, rerank: 3 },
      });
      const { res: resOrd } = createMockResponse();
      await service.streamChat(
        {
          message: 'Ringkas Peraturan Sintetis Nomor 77 Tahun 2025',
          room_id: `room_k1_ord_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resOrd,
        userAuthCtx,
      );
      const ordPrompt = capturedStreamMessages[1]?.[0]?.content || '';
      expect(ordPrompt).toContain(
        'WAJIB sebutkan judul lengkap peraturan ("Peraturan Sintetis Nomor 77 Tahun 2025")',
      );
      expect(ordPrompt).toContain('Awali jawaban secara natural');
      expect(ordPrompt).not.toMatch(/DILARANG menulis paragraf perkenalan/i);

      // Control 2: explicit concise request still instructs concise length cap without year override
      const { res: resBrief } = createMockResponse();
      await service.streamChat(
        {
          message: 'Jelaskan lebih singkat tentang syarat keberatan PBB-P2',
          room_id: `room_k1_brief_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resBrief,
        userAuthCtx,
      );
      const briefPrompt = capturedStreamMessages[2]?.[0]?.content || '';
      expect(briefPrompt).toContain('GAYA BAHASA SEDERHANA');
      expect(briefPrompt).toContain('maksimal 1 paragraf pendek atau 3–4 poin singkat');
      expect(briefPrompt).toContain('300–550 karakter');
      expect(briefPrompt).not.toMatch(/jangan ulang tahun 2024\/2025/i);
    }

    // Original profile: (a) re-visiting same doc with prior reference on non-partial stratified summary
    // and (b) partial corpus extract — neither may emit contradictory opening directives
    mockEnv.aiProfile = 'original';
    const { service: svcOrig, hybridSearchService: hsOrig, capturedStreamMessages: msgsOrig } =
      createMockChatService();
    const priorSameDocHistory = [
      { role: 'user', content: 'Apa isi Peraturan Sintetis Nomor 77 Tahun 2025?' },
      {
        role: 'assistant',
        content: 'Ringkasan sebelumnya [1].',
        references: [
          {
            number: 1,
            index: 1,
            document_id: 'doc_2025',
            chunk_id: 'chk_2025_1',
            document_name: 'Peraturan Sintetis Nomor 77 Tahun 2025',
            doc_name: 'Peraturan Sintetis Nomor 77 Tahun 2025',
            title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
            source_type: 'pdf_regulasi',
            page: 1,
            page_number: 1,
            legal_path: 'Pasal 1',
            text: 'Pasal 1.',
            excerpt: 'Pasal 1.',
            source_url: null,
            pdf_url: null,
            portal_label: null,
            pdf_mode: null,
            legal_status: 'active',
          },
        ],
      },
    ];

    // (a) Re-visiting same doc with prior reference on non-partial stratified summary (skipSummaryIntroPreamble)
    hsOrig.search.mockResolvedValueOnce({
      hits: [
        {
          chunk_id: 'chk_2025_2',
          document_id: 'doc_2025',
          title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
          content: 'BAB II tentang tarif dan prosedur.',
          legal_path: 'BAB II',
          page_number: 4,
          score: 0.91,
        },
      ],
      missing_requested_doc: null,
      document_summary_meta: {
        document_id: 'doc_2025',
        document_title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
        is_partial_corpus_extract: false,
        is_stratified_subset: true,
        selected_chunks: 1,
        indexed_sections: ['BAB I', 'BAB II', 'BAB III'],
        page_min: 1,
        page_max: 20,
      },
      focused_document_meta: null,
      timings_ms: { total: 8, embed: 2, sql: 3, rerank: 3 },
    });
    const { res: resRevisit } = createMockResponse();
    await svcOrig.streamChat(
      {
        message: 'Ringkas Peraturan Sintetis Nomor 77 Tahun 2025',
        room_id: 'room_k1_revisit_orig',
        tema_pajak: 'PBB-P2',
        history: priorSameDocHistory,
      },
      resRevisit,
      userAuthCtx,
    );
    const revisitPrompt = msgsOrig[0]?.[0]?.content || '';
    expect(revisitPrompt).toContain('DILARANG menulis paragraf perkenalan');
    expect(revisitPrompt).not.toContain('Awali jawaban secara natural');
    expect(revisitPrompt).not.toContain('WAJIB sebutkan judul lengkap peraturan');
    expect(revisitPrompt).not.toMatch(
      /Awali langsung dengan identitas resmi dokumen dan gambaran umum tujuannya/i,
    );

    // (b) Partial corpus extract on original profile
    hsOrig.search.mockResolvedValueOnce({
      hits: [
        {
          chunk_id: 'chk_2025_2',
          document_id: 'doc_2025',
          title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
          content: 'Pasal 5 tentang tarif.',
          legal_path: 'Pasal 5',
          page_number: 3,
          score: 0.9,
        },
      ],
      missing_requested_doc: null,
      document_summary_meta: {
        document_id: 'doc_2025',
        document_title: 'Peraturan Sintetis Nomor 77 Tahun 2025',
        is_partial_corpus_extract: true,
        is_stratified_subset: false,
        selected_chunks: 1,
        indexed_sections: ['Pasal 5'],
        page_min: 3,
        page_max: 3,
      },
      focused_document_meta: null,
      timings_ms: { total: 8, embed: 2, sql: 3, rerank: 3 },
    });
    const { res: resPartial } = createMockResponse();
    await svcOrig.streamChat(
      {
        message: 'Ringkas Peraturan Sintetis Nomor 77 Tahun 2025',
        room_id: 'room_k1_partial_orig',
        tema_pajak: 'PBB-P2',
        history: priorSameDocHistory,
      },
      resPartial,
      userAuthCtx,
    );
    const partialPrompt = msgsOrig[1]?.[0]?.content || '';
    expect(partialPrompt).toContain('PERINGATAN CAKUPAN PARSIAL');
    expect(partialPrompt).toContain('Pertahankan kalimat pembuka cakupan parsial');
    expect(partialPrompt).not.toMatch(/DILARANG menulis paragraf perkenalan/i);
    expect(partialPrompt).not.toContain('WAJIB sebutkan judul lengkap peraturan');
    expect(partialPrompt).not.toMatch(
      /Awali langsung dengan identitas resmi dokumen dan gambaran umum tujuannya/i,
    );
  });

  it('AC2 / K2: honors router topic_shift so old question/doc never leaks into new topic while preserving valid followup (lite & original)', async () => {
    const priorHistory = [
      { role: 'user', content: 'Apa syarat keberatan PBB-P2?' },
      {
        role: 'assistant',
        content: 'Syarat keberatan diatur dalam dokumen lama [1].',
        references: [
          {
            number: 1,
            index: 1,
            document_id: 'doc_old_1',
            chunk_id: 'chk_old_1',
            document_name: 'Peraturan Keberatan Sintetis Nomor 10 Tahun 2024',
            doc_name: 'Peraturan Keberatan Sintetis Nomor 10 Tahun 2024',
            title: 'Peraturan Keberatan Sintetis Nomor 10 Tahun 2024',
            source_type: 'pdf_regulasi',
            page: 2,
            page_number: 2,
            legal_path: 'Pasal 4',
            text: 'Ketentuan keberatan PBB-P2.',
            excerpt: 'Ketentuan keberatan PBB-P2.',
            source_url: null,
            pdf_url: null,
            portal_label: null,
            pdf_mode: null,
            legal_status: 'active',
          },
        ],
      },
    ];

    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;
      const { service, hybridSearchService, llmClientService, capturedStreamMessages } =
        createMockChatService({
          routerJson: {
            discourse_act: 'topic_shift',
            tool_route: 'passage_rag',
            clean_query: 'Apa itu NJOP?',
            temporal_scope: 'none',
            confidence: 'high',
          },
        });

      // 1. "Apa itu NJOP?" with topic_shift -> search & prompt MUST NOT carry old question or followup label
      const { res: resNjop } = createMockResponse();
      await service.streamChat(
        {
          message: 'Apa itu NJOP?',
          room_id: `room_k2_njop_${profile}`,
          tema_pajak: 'PBB-P2',
          history: priorHistory,
        },
        resNjop,
        userAuthCtx,
      );
      const njopSearchCall = hybridSearchService.search.mock.calls[0];
      expect(String(njopSearchCall?.[0] || '')).not.toContain('keberatan');
      expect(njopSearchCall?.[3]).toBeUndefined();
      const njopSysPrompt = capturedStreamMessages[0]?.[0]?.content || '';
      expect(njopSysPrompt).not.toContain('FOKUS PERTANYAAN LANJUTAN');
      expect(njopSysPrompt).not.toContain('Apa syarat keberatan PBB-P2?');

      // 2. "Ringkas ketentuan denda PBB-P2" with topic_shift -> MUST NOT send priorDocumentId
      llmClientService.completeShort.mockResolvedValueOnce(
        JSON.stringify({
          discourse_act: 'topic_shift',
          tool_route: 'passage_rag',
          clean_query: 'Ringkas ketentuan denda PBB-P2',
          temporal_scope: 'none',
          confidence: 'high',
        }),
      );
      const { res: resDenda } = createMockResponse();
      await service.streamChat(
        {
          message: 'Ringkas ketentuan denda PBB-P2',
          room_id: `room_k2_denda_${profile}`,
          tema_pajak: 'PBB-P2',
          history: priorHistory,
        },
        resDenda,
        userAuthCtx,
      );
      const dendaSearchCall = hybridSearchService.search.mock.calls[1];
      expect(dendaSearchCall?.[3]).toBeUndefined();

      // 3. Control: followup "Ringkas dokumen itu" STILL targets priorDocumentId='doc_old_1'
      llmClientService.completeShort.mockResolvedValueOnce(
        JSON.stringify({
          discourse_act: 'followup',
          tool_route: 'passage_rag',
          clean_query: 'Ringkas dokumen itu',
          temporal_scope: 'none',
          confidence: 'high',
        }),
      );
      const { res: resFollowup } = createMockResponse();
      await service.streamChat(
        {
          message: 'Ringkas dokumen itu',
          room_id: `room_k2_follow_${profile}`,
          tema_pajak: 'PBB-P2',
          history: priorHistory,
        },
        resFollowup,
        userAuthCtx,
      );
      const followSearchCall = hybridSearchService.search.mock.calls[2];
      expect(followSearchCall?.[3]).toEqual({ priorDocumentId: 'doc_old_1' });
    }
  });

  it('AC3 / K3: aligns social and catalog prompts with active tax theme (BPHTB vs PBB-P2 control, lite & original)', async () => {
    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;
      const { service, hybridSearchService, llmClientService, capturedStreamMessages } =
        createMockChatService({ llmAnswer: 'Halo, siap membantu!' });

      // 1. "Halo" in BPHTB room -> zero PBB-P2 instructions in system & user messages
      const { res: resHalo } = createMockResponse();
      await service.streamChat(
        {
          message: 'Halo',
          room_id: `room_k3_halo_${profile}`,
          tema_pajak: 'BPHTB',
        },
        resHalo,
        userAuthCtx,
      );
      const haloMsgs = JSON.stringify(capturedStreamMessages[0] || []);
      expect(haloMsgs).toContain('BPHTB');
      expect(haloMsgs).not.toContain('PBB-P2');

      // 2. "Berapa jumlah dokumen BPHTB?" in BPHTB room -> catalog domain BPHTB, zero PBB-P2 in prompts
      llmClientService.completeShort.mockResolvedValueOnce(
        JSON.stringify({
          discourse_act: 'new_query',
          tool_route: 'document_catalog',
          clean_query: 'jumlah dokumen BPHTB',
          temporal_scope: 'none',
          confidence: 'high',
        }),
      );
      const { res: resCat } = createMockResponse();
      await service.streamChat(
        {
          message: 'Berapa jumlah dokumen BPHTB?',
          room_id: `room_k3_cat_${profile}`,
          tema_pajak: 'BPHTB',
        },
        resCat,
        userAuthCtx,
      );
      expect(hybridSearchService.getDocumentCatalog).toHaveBeenCalledWith(
        'BPHTB',
        expect.any(Object),
      );
      const catMsgs = JSON.stringify(capturedStreamMessages[1] || []);
      expect(catMsgs).toContain('BPHTB');
      expect(catMsgs).not.toContain('PBB-P2');

      // 3. Control: PBB-P2 theme still focuses on PBB-P2
      const { res: resPbbHalo } = createMockResponse();
      await service.streamChat(
        {
          message: 'Halo',
          room_id: `room_k3_pbb_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resPbbHalo,
        userAuthCtx,
      );
      const pbbHaloMsgs = JSON.stringify(capturedStreamMessages[2] || []);
      expect(pbbHaloMsgs).toContain('PBB-P2');
    }
  });

  it('AC4 / K4: prevents fallback [1] injection on missingRequestedDoc clarification without markers while keeping valid explicit citations and normal fallback (lite & original)', async () => {
    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;
      const altHit = {
        chunk_id: 'chk_alt_1',
        document_id: 'doc_alt_1',
        title: 'Peraturan Alternatif Sintetis Nomor 1 Tahun 2024',
        content: 'Ketentuan alternatif pajak bumi dan bangunan.',
        legal_path: 'Pasal 3',
        page_number: 5,
        score: 0.78,
      };

      // 1. missingRequestedDoc + clarification without markers -> NO [1] injected, references=[]
      const { service: svcMissing, hybridSearchService: hsMissing } = createMockChatService({
        llmAnswer: 'Dokumen yang diminta belum ditemukan dalam koleksi saya.',
      });
      hsMissing.search.mockResolvedValueOnce({
        hits: [altHit],
        missing_requested_doc: 'Pergub Nomor 999 Tahun 2025',
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 9, embed: 3, sql: 3, rerank: 3 },
      });
      const { res: resMissing, parseEvents: parseMissing } = createMockResponse();
      await svcMissing.streamChat(
        {
          message: 'Jelaskan Pergub Nomor 999 Tahun 2025',
          room_id: `room_k4_missing_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resMissing,
        userAuthCtx,
      );
      const doneMissing = parseMissing().find((e) => e.type === 'done');
      expect(doneMissing?.answer).not.toContain('[1]');
      expect(doneMissing?.references).toEqual([]);

      // 2. missingRequestedDoc + explicit [1] in alternative explanation -> keeps [1] and links source
      const { service: svcAlt, hybridSearchService: hsAlt } = createMockChatService({
        llmAnswer:
          'Pergub Nomor 999 Tahun 2025 belum tersedia di sistem saat ini.\n\nSebagai alternatif, Peraturan Alternatif Sintetis Nomor 1 Tahun 2024 mengatur ketentuan terkait [1].',
      });
      hsAlt.search.mockResolvedValueOnce({
        hits: [altHit],
        missing_requested_doc: 'Pergub Nomor 999 Tahun 2025',
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 9, embed: 3, sql: 3, rerank: 3 },
      });
      const { res: resAlt, parseEvents: parseAlt } = createMockResponse();
      await svcAlt.streamChat(
        {
          message: 'Jelaskan Pergub Nomor 999 Tahun 2025',
          room_id: `room_k4_alt_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resAlt,
        userAuthCtx,
      );
      const doneAlt = parseAlt().find((e) => e.type === 'done');
      expect(doneAlt?.answer).toContain('[1]');
      expect(doneAlt?.references?.length).toBe(1);

      // 3. Control: without missingRequestedDoc, normal uncited reply still gets fallback [1]
      const { service: svcNormal } = createMockChatService({
        llmAnswer: 'Tarif pajak hunian sintetis adalah 0,25% sesuai ketentuan Pasal 12.',
      });
      const { res: resNormal, parseEvents: parseNormal } = createMockResponse();
      await svcNormal.streamChat(
        {
          message: 'Berapa tarif pajak hunian sintetis?',
          room_id: `room_k4_ctrl_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resNormal,
        userAuthCtx,
      );
      const doneNormal = parseNormal().find((e) => e.type === 'done');
      expect(doneNormal?.answer).toContain('[1]');
      expect(doneNormal?.references?.length).toBe(1);
    }
  });

  it('AC5 / K5: checks active theme and explicitOtherTax before PBB-P2 calculator while keeping valid PBB-P2 simulation and followup (lite & original)', async () => {
    for (const profile of ['lite', 'original'] as const) {
      mockEnv.aiProfile = profile;

      // 1. "Hitung BPHTB untuk rumah NJOP 1 miliar" in PBB-P2 room -> BPHTB navigation, NOT PBB calculator
      const { service: svcNav, calculatorService: calcNav } = createMockChatService({
        useRealCalculator: true,
        llmAnswer: 'Silakan buka chat baru di kategori BPHTB.',
      });
      const { res: resNav, parseEvents: parseNav } = createMockResponse();
      await svcNav.streamChat(
        {
          message: 'Hitung BPHTB untuk rumah NJOP 1 miliar',
          room_id: `room_k5_nav_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resNav,
        userAuthCtx,
      );
      const doneNav = parseNav().find((e) => e.type === 'done');
      expect(calcNav.tryExtractAndCalculate).not.toHaveBeenCalled();
      expect(doneNav?.response_source).not.toBe('calculator');
      expect(doneNav?.calculation).toBeUndefined();
      expect(doneNav?.route).toBe('semantic_navigation');
      expect(doneNav?.suggested_theme).toBe('BPHTB');

      // 2. "Hitung pajak rumah NJOP 1 miliar" in BPHTB room -> MUST NOT use PBB-P2 calculator
      const { service: svcBphtb, calculatorService: calcBphtb } = createMockChatService({
        useRealCalculator: true,
        llmAnswer: 'Ketentuan perhitungan BPHTB diatur sesuai Perda [1].',
      });
      const { res: resBphtb, parseEvents: parseBphtb } = createMockResponse();
      await svcBphtb.streamChat(
        {
          message: 'Hitung pajak rumah NJOP 1 miliar',
          room_id: `room_k5_bphtb_${profile}`,
          tema_pajak: 'BPHTB',
        },
        resBphtb,
        userAuthCtx,
      );
      const doneBphtb = parseBphtb().find((e) => e.type === 'done');
      expect(calcBphtb.tryExtractAndCalculate).not.toHaveBeenCalled();
      expect(doneBphtb?.response_source).not.toBe('calculator');
      expect(doneBphtb?.calculation).toBeUndefined();

      // 3. Control: valid PBB-P2 simulation + follow-up correction in PBB-P2 room still works
      const { service: svcCtrl, calculatorService: calcCtrl } = createMockChatService({
        useRealCalculator: true,
        llmAnswer: 'Simulasi PBB-P2 hunian NJOP 1 miliar adalah Rp 1.880.000.',
      });
      const { res: resSim, parseEvents: parseSim } = createMockResponse();
      await svcCtrl.streamChat(
        {
          message: 'Hitung PBB hunian NJOP 1 miliar',
          room_id: `room_k5_ctrl_${profile}`,
          tema_pajak: 'PBB-P2',
        },
        resSim,
        userAuthCtx,
      );
      const doneSim = parseSim().find((e) => e.type === 'done');
      expect(calcCtrl.tryExtractAndCalculate).toHaveBeenCalledTimes(1);
      expect(doneSim?.response_source).toBe('calculator');
      expect(doneSim?.calculation?.pokok).toBe('1880000');

      const { res: resFollow, parseEvents: parseFollow } = createMockResponse();
      await svcCtrl.streamChat(
        {
          message: 'Kalau telat bayar 2 bulan jadi berapa?',
          room_id: `room_k5_ctrl_${profile}`,
          tema_pajak: 'PBB-P2',
          history: [
            { role: 'user', content: 'Hitung PBB hunian NJOP 1 miliar' },
            { role: 'assistant', content: String(doneSim?.answer || '') },
          ],
        },
        resFollow,
        userAuthCtx,
      );
      const doneFollow = parseFollow().find((e) => e.type === 'done');
      expect(calcCtrl.reconstructFollowupFromHistory).toHaveBeenCalledTimes(1);
      expect(doneFollow?.response_source).toBe('calculator');
      expect(doneFollow?.calculation?.bulan_terlambat).toBe(2);
    }
  });
});
