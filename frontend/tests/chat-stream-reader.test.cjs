'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs } = require('./quality-fixtures.cjs');

const streamMod = loadFrontendTs('lib/chatStreamReader.ts');

function readerFromChunks(chunks) {
  let idx = 0;
  return {
    async read() {
      if (idx >= chunks.length) return { done: true, value: undefined };
      const next = chunks[idx++];
      if (typeof next === 'function') return next();
      return { done: false, value: next };
    },
    async cancel() {
      idx = chunks.length;
    },
  };
}

test('12F / AC07: handles split multi-byte UTF-8 tokens, heartbeats, trailing line without newline, and ignores error after done', async () => {
  const enc = new TextEncoder();
  // Multi-byte UTF-8 emoji + Indonesian text split right in the middle of a 3-byte char (`—` = E2 80 94)
  const fullLine1 = JSON.stringify({ type: 'token', delta: 'Tarif — 0,25% [1]' }) + '\n';
  const bytes1 = enc.encode(fullLine1);
  const splitPoint = bytes1.indexOf(0xe2) + 1; // split inside UTF-8 sequence!

  const chunkA = bytes1.slice(0, splitPoint);
  const chunkB = bytes1.slice(splitPoint);
  const heartbeat = enc.encode(JSON.stringify({ type: 'heartbeat' }) + '\n');
  // Done followed immediately by a spurious error, and NO trailing newline on the last line
  const doneAndTrailingError = enc.encode(
    JSON.stringify({ type: 'done', answer: 'Tarif — 0,25% [1]', references: [] }) +
      '\n' +
      JSON.stringify({ type: 'error', text: 'Spurious error after done' }),
  );

  const res = await streamMod.readChatNdjsonStream(
    readerFromChunks([chunkA, chunkB, heartbeat, doneAndTrailingError]),
  );

  assert.equal(res.terminal_status, 'done');
  assert.equal(res.terminal_error, null);
  assert.equal(res.accumulated_tokens, 'Tarif — 0,25% [1]');
  assert.equal(res.done_event.answer, 'Tarif — 0,25% [1]');
  assert.equal(res.events_after_terminal_ignored, 1);
});

test('12F / AC07: detects early EOF, trailing done without newline, cancellation, and timeout', async () => {
  const enc = new TextEncoder();

  // 1. Early EOF (no done event)
  const eofRes = await streamMod.readChatNdjsonStream(
    readerFromChunks([enc.encode(JSON.stringify({ type: 'token', delta: 'Sebagian' }) + '\n')]),
  );
  assert.equal(eofRes.terminal_status, 'incomplete_eof');

  // 2. Trailing done without newline
  const noNewlineRes = await streamMod.readChatNdjsonStream(
    readerFromChunks([enc.encode(JSON.stringify({ type: 'done', answer: 'Tuntas tanpa newline' }))]),
  );
  assert.equal(noNewlineRes.terminal_status, 'done');
  assert.equal(noNewlineRes.done_event.answer, 'Tuntas tanpa newline');

  // 3. Cancellation via AbortController
  const ac = new AbortController();
  ac.abort();
  const abortRes = await streamMod.readChatNdjsonStream(
    readerFromChunks([enc.encode(JSON.stringify({ type: 'token', delta: 'x' }) + '\n')]),
    { signal: ac.signal },
  );
  assert.equal(abortRes.terminal_status, 'aborted');

  // 4. Idle timeout
  const timeoutRes = await streamMod.readChatNdjsonStream(
    readerFromChunks([
      () => new Promise(() => {
        /* never resolves */
      }),
    ]),
    { idleTimeoutMs: 30 },
  );
  assert.equal(timeoutRes.terminal_status, 'timeout');
});

test('1B-1a / AC1–AC2: finishes immediately on terminal even if connection stays open, handles error-then-done, and preserves empty done.answer', async () => {
  const enc = new TextEncoder();

  // 1. Connection stays open after `done` (never resolves next read) -> resolves immediately & cancels reader
  let cancelCount = 0;
  let readCount = 0;
  const openAfterDoneReader = {
    async read() {
      readCount++;
      if (readCount === 1) {
        return {
          done: false,
          value: enc.encode(
            JSON.stringify({ type: 'token', delta: 'Parsial' }) +
              '\n' +
              JSON.stringify({ type: 'done', answer: 'Final bersih', references: [] }) +
              '\n' +
              JSON.stringify({ type: 'error', text: 'Late error in same chunk' }),
          ),
        };
      }
      return new Promise(() => {
        /* connection kept open indefinitely */
      });
    },
    async cancel() {
      cancelCount++;
    },
  };
  const openRes = await streamMod.readChatNdjsonStream(openAfterDoneReader, { idleTimeoutMs: 500 });
  assert.equal(openRes.terminal_status, 'done');
  assert.equal(openRes.done_event.answer, 'Final bersih');
  assert.equal(openRes.events_after_terminal_ignored, 1);
  assert.equal(cancelCount, 1);
  assert.equal(readCount, 1);

  // 2. Trailing `done` without newline while connection stays open -> resolves immediately
  let openNoNlReads = 0;
  let openNoNlCancels = 0;
  const openNoNlReader = {
    async read() {
      openNoNlReads++;
      if (openNoNlReads === 1) {
        return {
          done: false,
          value: enc.encode(JSON.stringify({ type: 'done', answer: '' })),
        };
      }
      return new Promise(() => {});
    },
    async cancel() {
      openNoNlCancels++;
    },
  };
  const emptyAnswerRes = await streamMod.readChatNdjsonStream(openNoNlReader, { idleTimeoutMs: 500 });
  assert.equal(emptyAnswerRes.terminal_status, 'done');
  assert.equal(openNoNlCancels, 1);
  assert.equal(streamMod.resolveFinalStreamAnswer(emptyAnswerRes.done_event, 'token lama'), '');

  // 3. `error` followed by `done` -> error remains the single effective terminal
  const errThenDoneRes = await streamMod.readChatNdjsonStream(
    readerFromChunks([
      enc.encode(
        JSON.stringify({ type: 'error', text: 'Backend gagal' }) +
          '\n' +
          JSON.stringify({ type: 'done', answer: 'Tidak boleh menggantikan error' }) +
          '\n',
      ),
    ]),
  );
  assert.equal(errThenDoneRes.terminal_status, 'error');
  assert.equal(errThenDoneRes.terminal_error, 'Backend gagal');
  assert.equal(errThenDoneRes.done_event, null);
  assert.equal(errThenDoneRes.events_after_terminal_ignored, 1);

  // 4. When `done.answer` is omitted, resolveFinalStreamAnswer keeps accumulated tokens
  assert.equal(streamMod.resolveFinalStreamAnswer({ type: 'done' }, 'Token terakumulasi'), 'Token terakumulasi');
});
