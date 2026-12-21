import {
  readChatNdjsonStream,
  resolveFinalStreamAnswer,
  type ChatStreamReadResult,
  type NdjsonChatEvent,
} from './chatStreamReader';
import { suggestedTaxTargets } from './taxNavigation';
import type { ContextPolicy } from './chatContext';
import type { TaxThemeCode } from '../config/smarttaxConfig';
import type { AnswerReference } from '../types/sources';

export interface MainChatMessageLike {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  statusText?: string;
  isStreaming?: boolean;
  failed?: boolean;
  theme?: TaxThemeCode;
  suggestedTheme?: TaxThemeCode;
  suggestedThemes?: TaxThemeCode[];
  modelUsed?: string;
  references?: AnswerReference[];
  durationMs?: number;
  evidencePoolIds?: string[];
  conversationScope?: unknown;
  requestId?: string;
  turnId?: string;
  timings?: {
    router_ms?: number | null;
    retrieval_ms?: number | null;
    embed_ms?: number | null;
    sql_ms?: number | null;
    rerank_ms?: number | null;
    generation_ms?: number | null;
    first_token_ms?: number | null;
    total_ms?: number | null;
    [key: string]: unknown;
  };
  routing?: {
    request_kind?: string | null;
    status?: string | null;
    evidence_action?: string | null;
    router_called?: boolean;
  };
  llmCalls?: number;
  evidenceReused?: boolean;
  retrievalSkipped?: boolean;
  followUps?: string[];
}

export interface MainChatSessionLike<M extends MainChatMessageLike = MainChatMessageLike> {
  id: string;
  updatedAt?: number;
  unread?: boolean;
  messages: M[];
}

export interface DeltaFrameScheduler {
  schedule: (cb: () => void) => number;
  cancel: (id: number) => void;
}

const defaultFrameScheduler: DeltaFrameScheduler = {
  schedule: (cb) =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(cb)
      : (setTimeout(cb, 0) as unknown as number),
  cancel: (id) => {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(id);
    } else {
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    }
  },
};

export interface ConsumeChatMainStreamParams<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
> {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  targetSessionId: string;
  assistantMsgId: string;
  effectiveTheme: TaxThemeCode;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  updateSessions: (updater: (prev: S[]) => S[]) => void;
  onContextPolicy?: (policy: ContextPolicy) => void;
  isRoomUnreadOnDone?: (session: S) => boolean;
  scheduler?: DeltaFrameScheduler;
  now?: () => number;
}

function mapTargetMessage<M extends MainChatMessageLike, S extends MainChatSessionLike<M>>(
  sessions: S[],
  targetSessionId: string,
  assistantMsgId: string,
  mapMessage: (m: M) => M,
  sessionPatch?: (s: S) => Partial<S>,
): S[] {
  return sessions.map((s) => {
    if (s.id !== targetSessionId) return s;
    const extra = sessionPatch ? sessionPatch(s) : undefined;
    return {
      ...s,
      ...(extra || {}),
      messages: s.messages.map((m) => (m.id === assistantMsgId ? mapMessage(m) : m)),
    };
  });
}

/**
 * Pure transition for applying a non-delta NDJSON event (`status`, `sources`, `done`)
 * to the target assistant message inside the target session.
 */
export function applyChatStreamEvent<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
>(
  sessions: S[],
  params: {
    targetSessionId: string;
    assistantMsgId: string;
    effectiveTheme: TaxThemeCode;
    event: NdjsonChatEvent;
    accumulatedTokens?: string;
    isRoomUnreadOnDone?: (session: S) => boolean;
    now?: () => number;
  },
): S[] {
  const {
    targetSessionId,
    assistantMsgId,
    effectiveTheme,
    event,
    accumulatedTokens = '',
    isRoomUnreadOnDone,
    now = () => Date.now(),
  } = params;

  if (event.type === 'status') {
    return mapTargetMessage(sessions, targetSessionId, assistantMsgId, (m) => ({
      ...m,
      statusText: event.text,
    }));
  }

  if (event.type === 'sources' && event.suggested_theme) {
    return mapTargetMessage(sessions, targetSessionId, assistantMsgId, (m) => ({
      ...m,
      suggestedTheme: event.suggested_theme as TaxThemeCode,
    }));
  }

  if (event.type === 'done') {
    return mapTargetMessage(
      sessions,
      targetSessionId,
      assistantMsgId,
      (m) => {
        const finalContent =
          typeof event.answer === 'string'
            ? event.answer
            : accumulatedTokens || m.content;
        return {
          ...m,
          isStreaming: false,
          failed: false,
          statusText: undefined,
          modelUsed: event.model_used,
          references: Array.isArray(event.references)
            ? (event.references as unknown as AnswerReference[])
            : [],
          content: finalContent,
          durationMs: event.duration_ms,
          evidencePoolIds: event.evidence_pool_ids,
          conversationScope: event.conversation_scope,
          requestId: event.request_id,
          turnId: event.turn_id,
          timings: event.timings,
          routing: event.routing
            ? {
                request_kind: event.routing.request_kind ?? null,
                status: event.routing.status ?? null,
                evidence_action: event.routing.evidence_action ?? null,
                router_called: event.routing.router_called ?? false,
              }
            : undefined,
          llmCalls: event.llm_calls,
          evidenceReused: event.evidence_reused,
          retrievalSkipped: event.retrieval_skipped,
          suggestedTheme: (event.suggested_theme as TaxThemeCode) || undefined,
          suggestedThemes: suggestedTaxTargets(
            event.suggested_themes || event.suggested_theme,
            m.theme || effectiveTheme,
          ),
          followUps: Array.isArray(event.follow_ups) ? event.follow_ups : [],
        };
      },
      (s) =>
        ({
          updatedAt: now(),
          unread: isRoomUnreadOnDone ? isRoomUnreadOnDone(s) : false,
        }) as Partial<S>,
    );
  }

  return sessions;
}

/**
 * Applies the terminal outcome of `readChatNdjsonStream` to the target message.
 * - `done`: already finalized cleanly; never downgraded to failed.
 * - `aborted`: manual stop by user (`failed: false`, never a false failure).
 * - `timeout` / `error` / `incomplete_eof`: marks `failed: true` with explicit user-safe message.
 */
export function finalizeChatStreamMessage<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
>(
  sessions: S[],
  params: {
    targetSessionId: string;
    assistantMsgId: string;
    result: ChatStreamReadResult;
  },
): S[] {
  const { targetSessionId, assistantMsgId, result } = params;

  if (result.terminal_status === 'done') {
    return mapTargetMessage(sessions, targetSessionId, assistantMsgId, (m) => ({
      ...m,
      isStreaming: false,
      failed: false,
      statusText: undefined,
      content: resolveFinalStreamAnswer(result.done_event, result.accumulated_tokens),
    }));
  }

  if (result.terminal_status === 'aborted') {
    return mapTargetMessage(sessions, targetSessionId, assistantMsgId, (m) => {
      const trimmed = m.content.trim();
      const alreadyAnnotated =
        trimmed.includes('Respons dihentikan oleh pengguna.') ||
        trimmed.includes('dihentikan sebelum selesai');
      return {
        ...m,
        isStreaming: false,
        failed: false,
        statusText: undefined,
        content: trimmed
          ? alreadyAnnotated
            ? m.content
            : `${trimmed}\n\nRespons dihentikan oleh pengguna.`
          : 'Respons dihentikan oleh pengguna.',
      };
    });
  }

  const fallbackErrorText =
    result.terminal_status === 'timeout'
      ? 'Koneksi melampaui batas waktu tunggu. Silakan coba lagi.'
      : result.terminal_status === 'incomplete_eof'
        ? 'Jawaban terhenti sebelum selesai. Silakan coba lagi.'
        : result.terminal_error || 'Model lokal tidak dapat dihubungi.';

  return mapTargetMessage(sessions, targetSessionId, assistantMsgId, (m) => {
    const trimmed = m.content.trim();
    return {
      ...m,
      failed: true,
      isStreaming: false,
      statusText: undefined,
      content: trimmed
        ? `${trimmed}\n\n*[Respons belum lengkap — ${
            result.terminal_status === 'timeout'
              ? 'batas waktu tunggu terlampaui'
              : 'koneksi terputus sebelum selesai'
          }. Silakan coba lagi.]*`
        : fallbackErrorText,
    };
  });
}

/**
 * Shared production stream consumer for the main chatbot (`page.tsx`).
 * Delegates NDJSON framing, UTF-8 decoding, heartbeats, EOF flushing, single-terminal
 * enforcement, idle timeout, and cancellation to `readChatNdjsonStream`.
 */
export async function consumeChatMainStream<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
>(params: ConsumeChatMainStreamParams<M, S>): Promise<ChatStreamReadResult> {
  const {
    reader,
    targetSessionId,
    assistantMsgId,
    effectiveTheme,
    signal,
    idleTimeoutMs = 120_000,
    updateSessions,
    onContextPolicy,
    isRoomUnreadOnDone,
    scheduler = defaultFrameScheduler,
    now = () => Date.now(),
  } = params;

  let pendingToken = '';
  let pendingThinking = '';
  let frameId: number | null = null;
  let terminalApplied = false;
  let streamedTokens = '';

  const cancelPendingFrame = () => {
    if (frameId !== null) {
      scheduler.cancel(frameId);
      frameId = null;
    }
  };

  const flushPendingDeltas = () => {
    cancelPendingFrame();
    if (terminalApplied) {
      pendingToken = '';
      pendingThinking = '';
      return;
    }
    if (!pendingToken && !pendingThinking) return;
    const tok = pendingToken;
    const thk = pendingThinking;
    pendingToken = '';
    pendingThinking = '';
    updateSessions((prev) =>
      mapTargetMessage(prev, targetSessionId, assistantMsgId, (m) => ({
        ...m,
        ...(thk && !tok ? { statusText: 'Model sedang memproses jawaban…' } : {}),
        ...(tok ? { statusText: undefined } : {}),
        ...(thk ? { thinking: (m.thinking || '') + thk } : {}),
        ...(tok ? { content: m.content + tok } : {}),
      })),
    );
  };

  const scheduleDeltaFlush = () => {
    if (frameId !== null || terminalApplied) return;
    frameId = scheduler.schedule(() => {
      frameId = null;
      flushPendingDeltas();
    });
  };

  let result: ChatStreamReadResult;
  try {
    result = await readChatNdjsonStream(reader, {
      signal,
      idleTimeoutMs,
      now,
      onEvent: (evt) => {
        if (terminalApplied) return;
        if (evt.type === 'context' && evt.policy) {
          onContextPolicy?.(evt.policy);
          return;
        }
        if (evt.type === 'thinking') {
          pendingThinking += evt.delta || '';
          scheduleDeltaFlush();
          return;
        }
        if (evt.type === 'token') {
          const delta = evt.delta || '';
          streamedTokens += delta;
          pendingToken += delta;
          scheduleDeltaFlush();
          return;
        }
        if (evt.type === 'done') {
          // Flush pending thinking/tokens in safe order BEFORE locking terminal so no
          // deferred animation frame can ever overwrite `done.answer`.
          flushPendingDeltas();
          terminalApplied = true;
          pendingToken = '';
          pendingThinking = '';
          cancelPendingFrame();
          updateSessions((prev) =>
            applyChatStreamEvent(prev, {
              targetSessionId,
              assistantMsgId,
              effectiveTheme,
              event: evt,
              accumulatedTokens: streamedTokens,
              isRoomUnreadOnDone,
              now,
            }),
          );
          return;
        }
        if (evt.type === 'error') {
          flushPendingDeltas();
          terminalApplied = true;
          pendingToken = '';
          pendingThinking = '';
          cancelPendingFrame();
          return;
        }
        flushPendingDeltas();
        updateSessions((prev) =>
          applyChatStreamEvent(prev, {
            targetSessionId,
            assistantMsgId,
            effectiveTheme,
            event: evt,
            accumulatedTokens: streamedTokens,
            isRoomUnreadOnDone,
            now,
          }),
        );
      },
    });
  } finally {
    // Ensure any queued delta is flushed before non-done finalization, and cancel any live frame.
    if (!terminalApplied) {
      flushPendingDeltas();
    }
    terminalApplied = true;
    pendingToken = '';
    pendingThinking = '';
    cancelPendingFrame();
  }

  updateSessions((prev) =>
    finalizeChatStreamMessage(prev, {
      targetSessionId,
      assistantMsgId,
      result,
    }),
  );

  return result;
}

export interface ExecuteMainChatTurnParams<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
> {
  targetSessionId: string;
  assistantMsgId: string;
  effectiveTheme: TaxThemeCode;
  requestBody: Record<string, unknown>;
  controller: AbortController;
  cooldownMs: number;
  idleTimeoutMs?: number;
  apiFetchImpl: (path: string, init: RequestInit) => Promise<Response>;
  isRequestLimitError?: (err: unknown) => boolean;
  updateSessions: (updater: (prev: S[]) => S[]) => void;
  onSyncSessionsRef?: (next: S[]) => void;
  onReleaseController?: () => void;
  onContextPolicy?: (policy: ContextPolicy) => void;
  onContextLimitReached?: (budget: number | undefined) => void;
  isRoomUnreadOnDone?: (session: S) => boolean;
  scheduler?: DeltaFrameScheduler;
  now?: () => number;
}

export interface ExecuteMainChatTurnOutcome {
  completed: boolean;
  aborted: boolean;
  streamHandled: boolean;
  terminalStatus: ChatStreamReadResult['terminal_status'] | 'pre_stream_error' | 'pre_stream_aborted';
}

/**
 * Full production turn lifecycle used by `page.tsx` (`runTurn`):
 * cooldown -> `/api/chat/stream` fetch -> 409/non-OK handling -> shared NDJSON consumption
 * -> error/abort separation -> guaranteed cleanup & ref sync.
 */
export async function executeMainChatTurn<
  M extends MainChatMessageLike,
  S extends MainChatSessionLike<M>,
>(params: ExecuteMainChatTurnParams<M, S>): Promise<ExecuteMainChatTurnOutcome> {
  const {
    targetSessionId,
    assistantMsgId,
    effectiveTheme,
    requestBody,
    controller,
    cooldownMs,
    idleTimeoutMs = 120_000,
    apiFetchImpl,
    isRequestLimitError,
    updateSessions,
    onSyncSessionsRef,
    onReleaseController,
    onContextPolicy,
    onContextLimitReached,
    isRoomUnreadOnDone,
    scheduler,
    now,
  } = params;

  let completed = false;
  let streamHandled = false;
  let aborted = false;
  let terminalStatus: ExecuteMainChatTurnOutcome['terminalStatus'] = 'pre_stream_error';

  try {
    if (controller.signal.aborted) {
      aborted = true;
      terminalStatus = 'pre_stream_aborted';
      return { completed, aborted, streamHandled, terminalStatus };
    }
    if (cooldownMs > 0) {
      updateSessions((prev) =>
        mapTargetMessage(prev, targetSessionId, assistantMsgId, (m) =>
          m.isStreaming ? { ...m, statusText: 'Menelaah pertanyaan…' } : m,
        ),
      );
      await new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(new DOMException('Dibatalkan', 'AbortError'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Dibatalkan', 'AbortError'));
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, cooldownMs);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (controller.signal.aborted) {
      aborted = true;
      terminalStatus = 'pre_stream_aborted';
      return { completed, aborted, streamHandled, terminalStatus };
    }

    updateSessions((prev) =>
      mapTargetMessage(prev, targetSessionId, assistantMsgId, (m) =>
        m.isStreaming ? { ...m, statusText: 'Menghubungi model lokal…' } : m,
      ),
    );

    const response = await apiFetchImpl('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (response.status === 409) {
      const body = (await response.json().catch(() => ({}))) as {
        detail?: { code?: string; message?: string; context_policy?: ContextPolicy };
      };
      if (body.detail?.code === 'room_context_limit') {
        const policy = body.detail.context_policy;
        if (policy) onContextPolicy?.(policy);
        onContextLimitReached?.(policy?.roomBudget);
        throw new Error(body.detail.message || 'Konteks percakapan sudah penuh.');
      }
    }
    if (!response.ok || !response.body) {
      throw new Error(
        response.status >= 500
          ? 'Layanan sedang sibuk. Coba lagi sebentar.'
          : `Permintaan belum berhasil (HTTP ${response.status}).`,
      );
    }

    const streamResult = await consumeChatMainStream({
      reader: response.body.getReader(),
      targetSessionId,
      assistantMsgId,
      effectiveTheme,
      signal: controller.signal,
      idleTimeoutMs,
      updateSessions,
      onContextPolicy,
      isRoomUnreadOnDone,
      scheduler,
      now,
    });
    streamHandled = true;
    completed = streamResult.terminal_status === 'done';
    aborted = streamResult.terminal_status === 'aborted';
    terminalStatus = streamResult.terminal_status;
    return { completed, aborted, streamHandled, terminalStatus };
  } catch (err: unknown) {
    const errName = err instanceof Error ? err.name : '';
    const errMsg = err instanceof Error ? err.message : '';
    if (errName === 'AbortError' || controller.signal.aborted) {
      aborted = true;
      terminalStatus = 'pre_stream_aborted';
    } else {
      terminalStatus = 'pre_stream_error';
      updateSessions((prev) =>
        mapTargetMessage(prev, targetSessionId, assistantMsgId, (m) => ({
          ...m,
          failed: true,
          isStreaming: false,
          statusText: undefined,
          content: m.content.trim()
            ? `${m.content.trim()}\n\n*[Respons belum lengkap — koneksi terputus sebelum selesai. Silakan coba lagi.]*`
            : isRequestLimitError?.(err)
              ? errMsg
              : err instanceof TypeError
                ? 'Belum dapat terhubung ke server. Periksa koneksi lalu coba lagi.'
                : errMsg || 'Jawaban belum dapat diselesaikan. Coba lagi.',
        })),
      );
    }
    return { completed, aborted, streamHandled, terminalStatus };
  } finally {
    onReleaseController?.();
    updateSessions((previous) => {
      const next = streamHandled
        ? previous
        : mapTargetMessage(previous, targetSessionId, assistantMsgId, (message) => ({
            ...message,
            failed: aborted ? false : !completed ? true : Boolean(message.failed),
            content: message.content.trim()
              ? aborted && !message.content.includes('Respons dihentikan oleh pengguna.')
                ? `${message.content.trim()}\n\nRespons dihentikan oleh pengguna.`
                : message.content
              : aborted
                ? 'Respons dihentikan oleh pengguna.'
                : 'Jawaban belum tersedia. Silakan coba lagi.',
            isStreaming: false,
            statusText: undefined,
          }));
      onSyncSessionsRef?.(next);
      return next;
    });
  }
}
