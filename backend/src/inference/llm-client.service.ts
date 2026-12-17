import { Injectable, Logger } from '@nestjs/common';
import { loadAppConfig } from '../config/env';
import { getProfileStrategy } from '../config/profile-strategy';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamChunk {
  type: 'thinking' | 'token';
  content: string;
}

export interface StreamCompletionResult {
  model: string;
  totalMs: number;
  finishReason: string | null;
  completionTokens: number | null;
}

@Injectable()
export class LlmClientService {
  private readonly logger = new Logger(LlmClientService.name);

  async completeShort(
    messages: ChatMessage[],
    options?: { temperature?: number; maxTokens?: number; timeoutMs?: number },
  ): Promise<string> {
    const cfg = loadAppConfig();
    const url = `${cfg.llmBaseUrl.replace(/\/+$/, '')}/chat/completions`;
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      options?.timeoutMs ?? 15_000,
    );
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: cfg.llmModel,
          messages,
          stream: false,
          temperature: options?.temperature ?? 0,
          max_tokens: options?.maxTokens ?? 48,
          repeat_penalty: 1.15,
          // Router/classifier calls only need compact JSON, never chain-of-thought reasoning
          // (otherwise thinking models like Gemma 4 E4B spend all 96 tokens in reasoning_content
          // and return empty message.content, silently bypassing the semantic router).
          chat_template_kwargs: { enable_thinking: false },
          reasoning_effort: 'none',
        }),
      });
      if (!response.ok) return '';
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return (data.choices?.[0]?.message?.content || '').trim();
    } catch {
      return '';
    } finally {
      clearTimeout(timeout);
    }
  }

  async *streamChatCompletion(
    messages: ChatMessage[],
    signal?: AbortSignal,
    options?: {
      temperature?: number;
      maxTokens?: number;
      disableThinking?: boolean;
      timeoutMs?: number;
    },
  ): AsyncGenerator<StreamChunk, StreamCompletionResult, void> {
    const cfg = loadAppConfig();
    const start = Date.now();
    const url = `${cfg.llmBaseUrl.replace(/\/+$/, '')}/chat/completions`;

    const controller = new AbortController();
    const effectiveTimeoutMs =
      typeof options?.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : cfg.llmTimeoutMs;
    const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    if (signal) {
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    const sampling = getProfileStrategy(cfg.aiProfile).sampling;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: cfg.llmModel,
          messages,
          stream: true,
          temperature: options?.temperature ?? sampling.ragTemperature,
          max_tokens: options?.maxTokens ?? 1024,
          repeat_penalty: sampling.repeatPenalty,
          ...(sampling.frequencyPenalty > 0
            ? { frequency_penalty: sampling.frequencyPenalty }
            : {}),
          ...(sampling.presencePenalty > 0
            ? { presence_penalty: sampling.presencePenalty }
            : {}),
          ...(!cfg.llmThinking || options?.disableThinking
            ? { chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' }
            : {}),
        }),
      });

      if (!response.ok || !response.body) {
        const errText = await response.text().catch(() => '');
        throw new Error(
          `LLM endpoint error (${response.status}): ${errText.slice(0, 200)}`,
        );
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let insideThink = false;
      let finishReason: string | null = null;
      let completionTokens: number | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{
                finish_reason?: string | null;
                delta?: {
                  content?: string;
                  reasoning_content?: string;
                  reasoning?: string;
                };
              }>;
              usage?: {
                completion_tokens?: number;
              };
            };
            if (typeof parsed.usage?.completion_tokens === 'number') {
              completionTokens = parsed.usage.completion_tokens;
            }
            const choice = parsed.choices?.[0];
            if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
              finishReason = choice.finish_reason;
            }
            const delta = choice?.delta;
            if (!delta) continue;

            const reasoning = delta.reasoning_content || delta.reasoning;
            if (reasoning) {
              yield { type: 'thinking', content: reasoning };
            }

            if (delta.content) {
              let chunk = delta.content;
              if (chunk.includes('<think>')) {
                insideThink = true;
                chunk = chunk.replace('<think>', '');
              }
              if (chunk.includes('</think>')) {
                const [before, after] = chunk.split('</think>');
                if (before) yield { type: 'thinking', content: before };
                insideThink = false;
                if (after) yield { type: 'token', content: after };
                continue;
              }
              if (chunk) {
                yield { type: insideThink ? 'thinking' : 'token', content: chunk };
              }
            }
          } catch {
            // Ignore malformed SSE keepalive frames
          }
        }
      }

      return {
        model: cfg.llmModel,
        totalMs: Date.now() - start,
        finishReason,
        completionTokens,
      };
    } catch (err) {
      this.logger.error(
        `LLM stream failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }
}
