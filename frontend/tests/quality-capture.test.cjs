'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs } = require('./quality-fixtures.cjs');

const capture = loadFrontendTs('lib/qualityCapture.ts');

test('12B / AC03: one-shot capture arms, binds to matching room, deduplicates clicks, and auto-disarms', () => {
  let state = capture.createCaptureArmState();
  state = capture.armNextCapture(state, { roomId: 'room_A', caseId: 'case_1' });
  assert.equal(state.armed, true);

  // Room switch cancels capture instead of misbinding
  const wrongRoom = capture.consumeArmedCapture(state, { roomId: 'room_B', turnKey: 'turn_1' });
  assert.equal(wrongRoom.should_capture, false);
  assert.equal(wrongRoom.reason, 'room_mismatch');
  assert.equal(wrongRoom.next_state.armed, false);

  // Re-arm on room_A and consume once
  state = capture.armNextCapture(wrongRoom.next_state, { roomId: 'room_A', caseId: 'case_1' });
  const first = capture.consumeArmedCapture(state, { roomId: 'room_A', turnKey: 'turn_1' });
  assert.equal(first.should_capture, true);
  assert.equal(first.bound_case_id, 'case_1');
  assert.equal(first.next_state.armed, false);

  // Double-click on same turnKey after re-arming is deduplicated
  const rearmed = capture.armNextCapture(first.next_state, { roomId: 'room_A', caseId: 'case_1' });
  const dup = capture.consumeArmedCapture(rearmed, { roomId: 'room_A', turnKey: 'turn_1' });
  assert.equal(dup.should_capture, false);
  assert.equal(dup.reason, 'duplicate_turn');
});

test('12B / AC03: post-hoc marking of normal chat sets missing_trace notice and prompts when question is missing', () => {
  const missingQ = capture.buildRunFromMarkedTurn({
    caseId: 'case_1',
    runNumber: 1,
    roomId: 'room_normal',
    assistantMessage: { id: 'msg_a1', role: 'assistant', content: 'Jawaban normal [1].' },
    pairedUserMessage: null,
    candidateUserMessages: [{ id: 'msg_u1', role: 'user', content: 'Pertanyaan kandidat sintetis?' }],
  });
  assert.equal(missingQ.ok, false);
  assert.equal(missingQ.needs_question_selection, true);
  assert.equal(missingQ.candidate_questions.length, 1);

  const marked = capture.buildRunFromMarkedTurn({
    caseId: 'case_1',
    runNumber: 1,
    roomId: 'room_normal',
    assistantMessage: {
      id: 'msg_a1',
      role: 'assistant',
      content: 'Jawaban normal [1].',
      model_used: 'gemma-4-e4b-local',
    },
    pairedUserMessage: { id: 'msg_u1', role: 'user', content: 'Pertanyaan normal sintetis?' },
  });
  assert.equal(marked.ok, true);
  assert.equal(marked.trace_notice, capture.MISSING_TRACE_NOTICE);
  assert.equal(marked.run.evaluation_trace, null);
  assert.equal(marked.run.evidence_completeness, 'missing_trace');
});

test('12B / AC03 / AC05: explicit capture strips forbidden fields and marks truncation without changing answer', () => {
  const dirtyTrace = {
    schema_version: '1.0.0',
    capture_mode: 'explicit_opt_in',
    retrieved_hits: [{ evidence_id: 'ev1', rank: 1, title: 'Perda Sintetis' }],
    model_context_evidence: [{ evidence_id: 'ev1', rank: 1, title: 'Perda Sintetis' }],
    final_citations: [{ citation_number: 1, title: 'Perda Sintetis' }],
    marker_mapping: [{ prompt_marker: 1, answer_marker: 1, evidence_id: 'ev1', complete: true }],
    incomplete_mapping: false,
    truncated: true,
    truncation_reason: 'batas byte',
    max_hits_limit: 24,
    max_bytes_limit: 131072,
    trace_bytes: 999,
    profile: 'lite',
    model: 'qwen3-1.7b-q4_k_m',
    mode: 'konsultasi',
    route: 'passage_rag',
    // Forbidden fields injected to verify stripping:
    system_prompt: 'RAHASIA SYSTEM PROMPT',
    reasoning: 'INTERNAL THINKING',
    cookie: 'sid=secret',
    access_token: 'tok_secret',
  };

  const run = capture.buildRunFromCapturedStream({
    caseId: 'case_1',
    runNumber: 2,
    origin: 'explicit_capture',
    roomId: 'room_eval',
    question: 'Pertanyaan uji sintetis?',
    terminalStatus: 'done',
    donePayload: {
      answer: 'Jawaban aktual tidak diubah [1].',
      references: [{ citation_number: 1, document_name: 'Perda Sintetis', page: 5 }],
      model_used: 'qwen3-1.7b-q4_k_m',
      request_id: 'req_1',
      turn_id: 'turn_1',
      evaluation_trace: dirtyTrace,
    },
    startedAtIso: '2026-12-17T08:00:00.000Z',
  });

  assert.equal(run.final_answer, 'Jawaban aktual tidak diubah [1].');
  assert.equal(run.evidence_completeness, 'partial');
  assert.equal(run.evaluation_trace.truncated, true);
  assert.equal(run.evaluation_trace.system_prompt, undefined);
  assert.equal(run.evaluation_trace.reasoning, undefined);
  assert.equal(run.evaluation_trace.cookie, undefined);
  assert.equal(run.evaluation_trace.access_token, undefined);
});
