import { EvaluationTrace, TerminalStatus } from '../types/responseQuality';

export interface NdjsonChatEvent {
  type?: string;
  text?: string;
  delta?: string;
  answer?: string;
  references?: Array<Record<string, unknown>>;
  model_used?: string;
  mode_kapabilitas?: string;
  request_id?: string;
  turn_id?: string;
  duration_ms?: number;
  timings?: {
    first_token_ms?: number | null;
    total_ms?: number | null;
    [key: string]: unknown;
  };
  evaluation_trace?: EvaluationTrace;
  [key: string]: unknown;
}

export interface ChatStreamReaderOptions {
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  onEvent?: (evt: NdjsonChatEvent) => void;
  now?: () => number;
}

export interface ChatStreamReadResult {
  terminal_status: TerminalStatus;
  terminal_error: string | null;
  done_event: NdjsonChatEvent | null;
  accumulated_tokens: string;
  sources_events: NdjsonChatEvent[];
  ttft_ms: number | null;
  total_ms: number;
  events_after_terminal_ignored: number;
}

/**
 * Shared NDJSON stream reader for `/api/chat/stream`.
 * - Handles split UTF-8 multi-byte sequences across chunks.
 * - Handles heartbeats without UI side-effects.
 * - Flushes trailing buffer without a final newline.
 * - Enforces strictly ONE effective terminal (ignores any event after `done` or `error`,
 *   including `error` emitted after `done`).
 * - Handles early EOF, idle timeout, and AbortSignal cancellation.
 */
export async function readChatNdjsonStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options: ChatStreamReaderOptions = {},
): Promise<ChatStreamReadResult> {
  const nowFn = options.now ?? (() => Date.now());
  const startedAt = nowFn();
  const decoder = new TextDecoder('utf-8');

  let buffer = '';
  let accumulatedTokens = '';
  const sourcesEvents: NdjsonChatEvent[] = [];
  let ttftMs: number | null = null;
  let terminalStatus: TerminalStatus | null = null;
  let terminalError: string | null = null;
  let doneEvent: NdjsonChatEvent | null = null;
  let eventsAfterTerminalIgnored = 0;

  let timedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;

  const clearTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const processLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let evt: NdjsonChatEvent;
    try {
      evt = JSON.parse(trimmed) as NdjsonChatEvent;
    } catch {
      return;
    }

    if (evt.type === 'heartbeat') {
      return;
    }

    if (terminalStatus !== null) {
      eventsAfterTerminalIgnored++;
      return;
    }

    options.onEvent?.(evt);

    if (evt.type === 'token') {
      if (ttftMs === null) {
        ttftMs = Math.max(0, nowFn() - startedAt);
      }
      accumulatedTokens += evt.delta || '';
      return;
    }

    if (evt.type === 'sources') {
      sourcesEvents.push(evt);
      return;
    }

    if (evt.type === 'done') {
      terminalStatus = 'done';
      doneEvent = evt;
      return;
    }

    if (evt.type === 'error') {
      terminalStatus = 'error';
      terminalError = evt.text || 'Terjadi kesalahan pada stream chat.';
      return;
    }
  };

  const readNextWithGuard = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new DOMException('Dibatalkan', 'AbortError'));
        return;
      }

      const onAbort = () => {
        clearTimer();
        reject(new DOMException('Dibatalkan', 'AbortError'));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      if (idleTimeoutMs > 0) {
        clearTimer();
        idleTimer = setTimeout(() => {
          timedOut = true;
          options.signal?.removeEventListener('abort', onAbort);
          reader.cancel().catch(() => undefined);
          reject(new Error('Stream timeout: tidak ada data dalam batas waktu.'));
        }, idleTimeoutMs);
      }

      reader
        .read()
        .then((res) => {
          clearTimer();
          options.signal?.removeEventListener('abort', onAbort);
          resolve(res);
        })
        .catch((err) => {
          clearTimer();
          options.signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
    });
  };

  try {
    while (true) {
      const { value, done } = await readNextWithGuard();
      if (done) break;
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      }
    }

    // Flush remaining decoder bytes and trailing line without newline
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        processLine(line);
      }
    }
  } catch (err) {
    if (terminalStatus === null) {
      if (timedOut) {
        terminalStatus = 'timeout';
        terminalError = err instanceof Error ? err.message : 'Stream timeout.';
      } else if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError') ||
        options.signal?.aborted
      ) {
        terminalStatus = 'aborted';
        terminalError = 'Pengujian dibatalkan oleh pengguna.';
      } else {
        terminalStatus = 'error';
        terminalError = err instanceof Error ? err.message : String(err);
      }
    }
  } finally {
    clearTimer();
  }

  if (terminalStatus === null) {
    terminalStatus = 'incomplete_eof';
    terminalError = 'Stream berakhir sebelum menerima event done.';
  }

  return {
    terminal_status: terminalStatus,
    terminal_error: terminalError,
    done_event: doneEvent,
    accumulated_tokens: accumulatedTokens,
    sources_events: sourcesEvents,
    ttft_ms: ttftMs,
    total_ms: Math.max(0, nowFn() - startedAt),
    events_after_terminal_ignored: eventsAfterTerminalIgnored,
  };
}
