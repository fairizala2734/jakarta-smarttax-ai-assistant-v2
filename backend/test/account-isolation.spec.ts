import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const mockEnv = vi.hoisted(() => ({
  authEnabled: true,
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
    sessionIdleTtlMs: 12 * 3600 * 1000,
    sessionAbsoluteTtlMs: 7 * 24 * 3600 * 1000,
    sessionCookieSecure: false,
    appVersion: '2.0.0',
  }),
}));

import { requiresCsrfProtection, resolveRoutePolicy } from '../src/auth/access-policy';
import { ChatService } from '../src/chat/chat.service';
import { ConversationsController } from '../src/conversations/conversations.controller';
import { ConversationsService } from '../src/conversations/conversations.service';
import { HealthController } from '../src/health/health.controller';

function createMockRes() {
  const chunks: string[] = [];
  const res = {
    writableEnded: false,
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    on: vi.fn(),
    write: vi.fn((c: string) => {
      chunks.push(c);
      return true;
    }),
    end: vi.fn(() => {
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
    }),
  } as unknown as Response;
  const parseEvents = () =>
    chunks
      .join('')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { res, parseEvents };
}

describe('13B — Account Isolation, RBAC & Deny-by-Default (AC03–AC04)', () => {
  beforeEach(() => {
    mockEnv.authEnabled = true;
    mockEnv.aiProfile = 'lite';
  });

  it('AC03: ConversationsController ignores spoofed X-JST-Account-ID header and derives owner strictly from session', async () => {
    const getHistory = vi.fn().mockResolvedValue({ revision: 1, activeSessionId: null, sessions: [] });
    const getRoom = vi.fn().mockResolvedValue({ revision: 1, session: { id: 'room-shared-1', messages: [] } });
    const deleteRoom = vi.fn().mockResolvedValue({ revision: 2 });
    const continueRoom = vi.fn().mockResolvedValue({ ok: true, room_id: 'room-shared-1' });
    const ctrl = new ConversationsController({
      getHistory,
      getRoom,
      patchHistory: vi.fn(),
      deleteRoom,
      continueRoom,
    } as never);

    // User B tries to spoof User A's account ID via header
    const userBReq = {
      headers: { 'x-jst-account-id': 'user-a-uuid' },
      authContext: {
        user: { id: 'user-b-uuid', role: 'user', status: 'active' },
        session_id: 'sess-b',
        csrf_token_hash: 'hash',
        local: false,
      },
    } as never;

    await ctrl.getIndex(userBReq);
    await ctrl.getRoom(userBReq, 'room-shared-1');
    await ctrl.deleteRoom(userBReq, 'room-shared-1');
    await ctrl.continueRoom(userBReq, 'room-shared-1', { continue_room: true });

    expect(getHistory).toHaveBeenCalledWith('user-b-uuid', false);
    expect(getRoom).toHaveBeenCalledWith('user-b-uuid', 'room-shared-1');
    expect(deleteRoom).toHaveBeenCalledWith('user-b-uuid', 'room-shared-1');
    expect(continueRoom).toHaveBeenCalledWith('user-b-uuid', 'room-shared-1', true);
  });

  it.each(['lite', 'original'] as const)('AC03: same room_id across two accounts isolates room_memories SQL query and calculator state (%s)', async profile => {
    mockEnv.aiProfile = profile;
    const sharedRoomUuid = '11111111-1111-4111-8111-111111111111';
    const pool = {
      query: vi.fn().mockImplementation(async (sql: string, params: unknown[]) => {
        if (sql.includes('room_memories')) {
          // Only user-a owns this room_id
          if (params[0] === sharedRoomUuid && params[1] === 'user-a') {
            return { rows: [{ summary_text: 'RAHASIA MILIK USER A' }] };
          }
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };
    const hybridSearchService = {
      search: vi.fn().mockResolvedValue({
        hits: [
          {
            chunk_id: 'c1',
            document_id: 'd1',
            title: 'Peraturan Sintetis',
            content: 'Tarif PBB sintetis 0,2%.',
            legal_path: 'Pasal 1',
            page_number: 1,
            score: 0.9,
          },
        ],
        missing_requested_doc: false,
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 5, embed: 1, sql: 2, rerank: 2 },
      }),
    };
    const llmClientService = {
      completeShort: vi.fn().mockResolvedValue(''),
      streamChatCompletion: vi.fn().mockImplementation(async function* () {
        yield { type: 'token', content: 'Jawaban singkat [1].' };
        return { model: 'qwen3-1.7b-q4_k_m', totalMs: 20 };
      }),
    };
    const bossSend = vi.fn().mockResolvedValue('job-1');
    const chat = new ChatService(
      pool as never,
      hybridSearchService as never,
      { acquire: vi.fn().mockResolvedValue(() => undefined) } as never,
      llmClientService as never,
      {
        tryExtractAndCalculate: vi.fn().mockReturnValue(null),
        reconstructFollowupFromHistory: vi.fn().mockReturnValue(null),
      } as never,
      { isReady: vi.fn().mockReturnValue(true), getClient: vi.fn().mockReturnValue({ send: bossSend }) } as never,
      {
        buildPromptNotes: vi.fn().mockResolvedValue({
          promptBlock: '',
          relationNotes: [],
          verifiedRelations: [],
          counts: { legal_relations: 0, services: 0, forms: 0 },
        }),
      } as never,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
    );

    // Seed calc state for user-a on sharedRoomUuid
    (chat as unknown as { calcSessionState: Map<string, unknown> }).calcSessionState.set(
      `user-a:${sharedRoomUuid}`,
      { input: { njopTotal: 5_000_000_000 }, updatedAt: Date.now() },
    );

    // User B calls streamChat with the EXACT same sharedRoomUuid
    const { res, parseEvents } = createMockRes();
    await chat.streamChat(
      {
        message: 'Bagaimana jika telat 2 bulan?',
        room_id: sharedRoomUuid,
        tema_pajak: 'PBB-P2',
        history: [{ role: 'user', content: 'halo' }],
      },
      res,
      { user: { id: 'user-b', role: 'user' } },
    );

    expect(parseEvents().at(-1).type).toBe('done');
    expect(parseEvents().some(event => event.type === 'error')).toBe(false);
    // room_memories query MUST include account_id='user-b'
    const memQueryCall = pool.query.mock.calls.find(([sql]) => String(sql).includes('room_memories'));
    expect(memQueryCall).toBeTruthy();
    expect(memQueryCall?.[1]).toEqual([sharedRoomUuid, 'user-b']);

    // The purge filter reads data->>'accountId' from this actual producer call.
    const memoryJobs = bossSend.mock.calls.filter(([name]) => name === 'room-memory-summarize');
    expect(memoryJobs).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(memoryJobs[0][1])).accountId).toBe('user-b');
    expect(bossSend).toHaveBeenCalledWith(
      'room-memory-summarize',
      expect.objectContaining({ accountId: 'user-b', roomId: sharedRoomUuid }),
    );
  });

  it('AC04: regular User NEVER receives evaluation_trace while Admin CAN capture trace when AUTH_ENABLED=true', async () => {
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const hybridSearchService = {
      search: vi.fn().mockResolvedValue({
        hits: [
          {
            chunk_id: 'c1',
            document_id: 'd1',
            title: 'Peraturan Sintetis',
            content: 'Tarif 0,25%.',
            legal_path: 'Pasal 1',
            page_number: 1,
            score: 0.9,
          },
        ],
        missing_requested_doc: false,
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 5, embed: 1, sql: 2, rerank: 2 },
      }),
    };
    const llmClientService = {
      completeShort: vi.fn().mockResolvedValue(''),
      streamChatCompletion: vi.fn().mockImplementation(async function* () {
        yield { type: 'token', content: 'Tarif 0,25% [1].' };
        return { model: 'qwen3-1.7b-q4_k_m', totalMs: 25 };
      }),
    };
    const chat = new ChatService(
      pool as never,
      hybridSearchService as never,
      { acquire: vi.fn().mockResolvedValue(() => undefined) } as never,
      llmClientService as never,
      {
        tryExtractAndCalculate: vi.fn().mockReturnValue(null),
        reconstructFollowupFromHistory: vi.fn().mockReturnValue(null),
      } as never,
      { isReady: vi.fn().mockReturnValue(false), getClient: vi.fn() } as never,
      {
        buildPromptNotes: vi.fn().mockResolvedValue({
          promptBlock: '',
          relationNotes: [],
          verifiedRelations: [],
          counts: { legal_relations: 0, services: 0, forms: 0 },
        }),
      } as never,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
    );

    // 1. User requests evaluation_capture=true -> DENIED (no trace attached)
    const userRes = createMockRes();
    await chat.streamChat(
      {
        message: 'Berapa tarif pada Pasal 1?',
        room_id: 'eval_replay_test_1',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      userRes.res,
      { user: { id: 'user-1', role: 'user' } },
    );
    const userDone = userRes.parseEvents().find((e) => e.type === 'done');
    expect(userDone).toBeTruthy();
    expect(userDone.evaluation_trace).toBeUndefined();

    // 2. Admin requests evaluation_capture=true -> ALLOWED (trace attached)
    const adminRes = createMockRes();
    await chat.streamChat(
      {
        message: 'Berapa tarif pada Pasal 1?',
        room_id: 'eval_replay_test_2',
        tema_pajak: 'PBB-P2',
        evaluation_capture: true,
      },
      adminRes.res,
      { user: { id: 'admin-1', role: 'admin' } },
    );
    const adminDone = adminRes.parseEvents().find((e) => e.type === 'done');
    expect(adminDone).toBeTruthy();
    expect(adminDone.evaluation_trace).toBeTruthy();
    expect(adminDone.evaluation_trace.retrieved_hits.length).toBe(1);
  });

  it('AC04: deny-by-default route policy and minimal public /api/health prevent internal telemetry leaks', () => {
    expect(resolveRoutePolicy('GET', '/api/health')).toBe('public');
    expect(resolveRoutePolicy('POST', '/api/auth/login')).toBe('public');
    expect(resolveRoutePolicy('GET', '/api/auth/profile')).toBe('authenticated');
    expect(resolveRoutePolicy('PATCH', '/api/auth/preferences')).toBe('authenticated');
    expect(resolveRoutePolicy('POST', '/api/chat/stream')).toBe('authenticated');
    expect(resolveRoutePolicy('GET', '/api/history/index')).toBe('authenticated');
    expect(resolveRoutePolicy('GET', '/api/admin/users')).toBe('admin');
    expect(resolveRoutePolicy('GET', '/api/admin/trash')).toBe('admin');
    for (const path of ['users/id/trash', 'users/id/activation-token', 'trash/id/restore', 'trash/id/purge'])
      expect(resolveRoutePolicy('POST', '/api/admin/' + path)).toBe('admin');
    expect(resolveRoutePolicy('POST', '/api/rag/search')).toBe('admin');
    expect(resolveRoutePolicy('GET', '/api/unknown/internal')).toBe('admin');

    const health = new HealthController(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getStats: () => ({ active: 0, queued: 0 }) } as never,
    );
    const publicResp = health.getHealth({} as never) as Record<string, unknown>;
    expect(publicResp.status).toBe('ok');
    expect(publicResp.llm_runtime).toBeUndefined();
    expect(publicResp.queue).toBeUndefined();
    expect(publicResp.embedding_dim).toBeUndefined();
  });

  it('AC03: two accounts calling streamChat on the same room_id have strictly isolated calculator state and follow-ups', async () => {
    const sharedRoom = '22222222-2222-4222-8222-222222222222';
    const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const hybridSearchService = {
      search: vi.fn().mockResolvedValue({
        hits: [
          {
            chunk_id: 'c1',
            document_id: 'd1',
            title: 'Peraturan Sintetis',
            content: 'Tarif PBB sintetis 0,2%.',
            legal_path: 'Pasal 1',
            page_number: 1,
            score: 0.9,
          },
        ],
        missing_requested_doc: false,
        document_summary_meta: null,
        focused_document_meta: null,
        timings_ms: { total: 5, embed: 1, sql: 2, rerank: 2 },
      }),
    };
    const llmClientService = {
      completeShort: vi.fn().mockResolvedValue(''),
      streamChatCompletion: vi.fn().mockImplementation(async function* () {
        yield { type: 'token', content: 'Hasil simulasi [1].' };
        return { model: 'qwen3-1.7b-q4_k_m', totalMs: 20 };
      }),
    };
    const tryExtractAndCalculate = vi.fn().mockImplementation((q: string) => {
      if (q.includes('5 miliar')) {
        return {
          input: { njopTotal: 5_000_000_000, jenisObjek: 'hunian' },
          result: { pokok: '1000000', denda: '0', total: '1000000' },
          scenarios: [{ label: 'Hunian', object_category: 'hunian', result: { pokok: '1000000', denda: '0', total: '1000000' } }],
          summaryBlock: 'Simulasi User A: NJOP 5 miliar.',
        };
      }
      return null;
    });
    const reconstructFollowupFromHistory = vi.fn().mockReturnValue(null);

    const chat = new ChatService(
      pool as never,
      hybridSearchService as never,
      { acquire: vi.fn().mockResolvedValue(() => undefined) } as never,
      llmClientService as never,
      { tryExtractAndCalculate, reconstructFollowupFromHistory } as never,
      { isReady: vi.fn().mockReturnValue(false), getClient: vi.fn() } as never,
      {
        buildPromptNotes: vi.fn().mockResolvedValue({
          promptBlock: '',
          relationNotes: [],
          verifiedRelations: [],
          counts: { legal_relations: 0, services: 0, forms: 0 },
        }),
      } as never,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
    );

    // 1. User A calculates PBB on sharedRoom -> stores calc state under user-a:sharedRoom
    const resA = createMockRes();
    await chat.streamChat(
      {
        message: 'Hitung PBB NJOP 5 miliar',
        room_id: sharedRoom,
        tema_pajak: 'PBB-P2',
        history: [],
      },
      resA.res,
      { user: { id: 'user-a', role: 'user' } },
    );

    expect(resA.parseEvents().at(-1).type).toBe('done');
    const calcMap = (chat as unknown as { calcSessionState: Map<string, { input: { njopTotal: number } }> })
      .calcSessionState;
    expect(calcMap.has(`user-a:${sharedRoom}`)).toBe(true);
    expect(calcMap.has(`user-b:${sharedRoom}`)).toBe(false);

    // 2. User B sends a follow-up with the EXACT SAME room_id -> must NOT inherit User A's calc state
    const resB = createMockRes();
    await chat.streamChat(
      {
        message: 'Bagaimana jika telat bayar 2 bulan?',
        room_id: sharedRoom,
        tema_pajak: 'PBB-P2',
        history: [{ role: 'user', content: 'Pertanyaan awal B' }],
      },
      resB.res,
      { user: { id: 'user-b', role: 'user' } },
    );

    // reconstructFollowupFromHistory for User B must NOT have received User A's cachedCalcInput
    expect(calcMap.has(`user-b:${sharedRoom}`)).toBe(false);
    expect(calcMap.get(`user-a:${sharedRoom}`)?.input.njopTotal).toBe(5_000_000_000);
    // And if User B starts a fresh turn (history=[]), it must NOT delete User A's calc state!
    const resB2 = createMockRes();
    await chat.streamChat(
      {
        message: 'Halo',
        room_id: sharedRoom,
        tema_pajak: 'PBB-P2',
        history: [],
      },
      resB2.res,
      { user: { id: 'user-b', role: 'user' } },
    );
    expect(calcMap.has(`user-a:${sharedRoom}`)).toBe(true);
  });

  it('AC03: ConversationsService isolates getHistory, getRoom, continueRoom, and deleteRoom across two accounts with same room_id', async () => {
    const accounts = new Map<string, { revision: number; active_session_id: string | null; sessions_json: unknown[] }>();
    const makeClient = () => ({
      query: vi.fn().mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT id FROM users')) return { rows: [{ id: params[0] }] };
        if (sql.includes('SELECT revision, sessions_json FROM account_history_state')) {
          const row = accounts.get(String(params[0])) ?? { revision: 0, active_session_id: null, sessions_json: [] };
          return { rows: [row] };
        }
        if (sql.includes('UPDATE account_history_state')) {
          const [rev, activeId, sessionsJson, acct] = params;
          accounts.set(String(acct), {
            revision: Number(rev),
            active_session_id: activeId ? String(activeId) : null,
            sessions_json: JSON.parse(String(sessionsJson)),
          });
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    });
    const pool = {
      query: vi.fn().mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO account_history_state')) {
          const acct = String(params[0]);
          if (!accounts.has(acct)) accounts.set(acct, { revision: 0, active_session_id: null, sessions_json: [] });
          return { rows: [] };
        }
        if (sql.includes('SELECT revision, active_session_id, sessions_json')) {
          const row = accounts.get(String(params[0])) ?? { revision: 0, active_session_id: null, sessions_json: [] };
          return { rows: [row] };
        }
        return { rows: [] };
      }),
      connect: vi.fn().mockImplementation(async () => makeClient()),
    };

    const convSvc = new ConversationsService(pool as never, { isReady: () => false } as never);
    const sharedRoomId = 'room-collision-1';

    await convSvc.patchHistory('user-a', {
      revision: 0,
      activeSessionId: sharedRoomId,
      sessions: [{ id: sharedRoomId, title: 'Rahasia User A', messages: [{ id: 'm1', role: 'user', content: 'Data A' }] }],
    });
    await convSvc.patchHistory('user-b', {
      revision: 0,
      activeSessionId: sharedRoomId,
      sessions: [{ id: sharedRoomId, title: 'Catatan User B', messages: [{ id: 'm2', role: 'user', content: 'Data B' }] }],
    });

    // getRoom with identical room_id returns each owner's own room
    const roomA = await convSvc.getRoom('user-a', sharedRoomId);
    const roomB = await convSvc.getRoom('user-b', sharedRoomId);
    expect(roomA.session.title).toBe('Rahasia User A');
    expect(roomB.session.title).toBe('Catatan User B');

    // continueRoom by User B creates a continuation only in User B's account
    const contB = await convSvc.continueRoom('user-b', sharedRoomId, true);
    expect(contB.room_id).not.toBe(sharedRoomId);
    expect((await convSvc.getHistory('user-a', false)).sessions.length).toBe(1);
    expect((await convSvc.getHistory('user-b', false)).sessions.length).toBe(2);

    // deleteRoom by User B removes sharedRoomId ONLY from User B, leaving User A intact
    await convSvc.deleteRoom('user-b', sharedRoomId);
    const afterA = await convSvc.getRoom('user-a', sharedRoomId);
    expect(afterA.session.title).toBe('Rahasia User A');
    expect(afterA.session.messages.length).toBe(1);
  });

  it('13E / AC2: /api/admin/quality/* is strictly admin-only and CSRF-protected without exposing personal chat history', () => {
    expect(resolveRoutePolicy('GET', '/api/admin/quality/status')).toBe('admin');
    expect(resolveRoutePolicy('GET', '/api/admin/quality/cases')).toBe('admin');
    expect(resolveRoutePolicy('POST', '/api/admin/quality/cases')).toBe('admin');
    expect(resolveRoutePolicy('PATCH', '/api/admin/quality/cases/11111111-1111-4111-8111-111111111111')).toBe('admin');
    expect(requiresCsrfProtection('POST', '/api/admin/quality/cases')).toBe(true);
    expect(requiresCsrfProtection('PATCH', '/api/admin/quality/cases/11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(requiresCsrfProtection('GET', '/api/admin/quality/cases')).toBe(false);
  });
});
