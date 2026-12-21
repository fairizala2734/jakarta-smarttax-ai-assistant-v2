/**
 * Shared pure helper for building the `history` array sent to `/api/chat/stream`.
 *
 * Used identically by:
 * - Main chat (`frontend/src/app/page.tsx`) with original message IDs
 * - Admin Panel Uji Live LLM (`frontend/src/components/AdminTestPanel.tsx`) with synthetic IDs
 * - Quality Lab Replay (`frontend/src/lib/qualityReplay.ts`) with synthetic IDs
 *
 * Contract:
 * 1. Exclude empty, streaming, or failed messages BEFORE computing the reference window.
 * 2. Preserve exact chronological order and original message content.
 * 3. Attach `references` ONLY on `assistant` messages within the last 4 valid messages.
 *    The 4-message window limits references only — never text history length.
 */

export const CHAT_HISTORY_REFERENCE_WINDOW = 4;

export interface ChatHistorySourceMessage<TRef = Record<string, unknown>> {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  isStreaming?: boolean;
  failed?: boolean;
  references?: TRef[];
}

export interface ChatRequestHistoryEntry<TRef = Record<string, unknown>> {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  references?: TRef[];
}

export interface BuildChatRequestHistoryOptions {
  /** When true, always emit synthetic IDs instead of any incoming message ID. */
  syntheticIds?: boolean;
  /** Prefix for synthetic IDs (default: `eval_ctx`). */
  syntheticIdPrefix?: string;
}

export function buildChatRequestHistory<TRef = Record<string, unknown>>(
  messages: readonly ChatHistorySourceMessage<TRef>[],
  options?: BuildChatRequestHistoryOptions,
): ChatRequestHistoryEntry<TRef>[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  const validHistoryMsgs = messages.filter(
    (m) =>
      Boolean(m) &&
      (m.role === 'user' || m.role === 'assistant') &&
      typeof m.content === 'string' &&
      m.content.trim().length > 0 &&
      !m.isStreaming &&
      !m.failed,
  );

  const useSyntheticIds = Boolean(options?.syntheticIds);
  const prefix = options?.syntheticIdPrefix?.trim() || 'eval_ctx';
  const refWindowStart = Math.max(0, validHistoryMsgs.length - CHAT_HISTORY_REFERENCE_WINDOW);

  return validHistoryMsgs.map((m, idx) => {
    const id =
      useSyntheticIds || !m.id || !m.id.trim()
        ? `${prefix}_${idx + 1}`
        : m.id;

    const shouldIncludeRefs =
      m.role === 'assistant' &&
      idx >= refWindowStart &&
      Array.isArray(m.references) &&
      m.references.length > 0;

    return {
      id,
      role: m.role,
      content: m.content,
      ...(shouldIncludeRefs ? { references: m.references } : {}),
    };
  });
}
