import { describe, expect, it } from 'vitest';
import {
  buildEvaluationTrace,
  canAttachEvaluationTrace,
  DEFAULT_MAX_TRACE_BYTES,
  DEFAULT_MAX_TRACE_HITS,
  isIsolatedEvaluationRoom,
  sanitizeTraceText,
} from '../src/chat/evaluation-trace.util';
import type { SearchHit } from '../src/retrieval/hybrid-search.service';
import type { AnswerReference } from '../src/chat/citation.util';

function makeHit(index: number, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    chunk_id: `chunk_synth_${index}`,
    document_id: `doc_synth_${index}`,
    title: `Peraturan Sintetis Nomor ${index} Tahun 2099`,
    content: `Ketentuan sintetis ke-${index} tentang tarif dan syarat.`,
    legal_path: `Pasal ${index} ayat (1)`,
    page_number: index + 10,
    score: 0.9 - index * 0.01,
    ...overrides,
  } as SearchHit;
}

describe('evaluation-trace.util (12B)', () => {
  it('only allows evaluation_trace for authorized Admin when explicitly opted in (no authEnabled=false bypass)', () => {
    expect(canAttachEvaluationTrace({ evaluationCapture: false, authEnabled: false, isAdmin: true })).toBe(false);
    expect(canAttachEvaluationTrace({ evaluationCapture: undefined, authEnabled: false, isAdmin: true })).toBe(false);
    expect(canAttachEvaluationTrace({ evaluationCapture: true, authEnabled: false, isAdmin: false })).toBe(false);
    expect(canAttachEvaluationTrace({ evaluationCapture: true, authEnabled: true, isAdmin: false })).toBe(false);
    expect(canAttachEvaluationTrace({ evaluationCapture: true, authEnabled: true, isAdmin: true })).toBe(true);
    expect(
      canAttachEvaluationTrace({ evaluationCapture: true, authEnabled: true, allowLocalTrace: true }),
    ).toBe(true);
  });

  it('identifies isolated evaluation rooms to suppress production room-memory jobs', () => {
    expect(isIsolatedEvaluationRoom('eval_replay_case_1')).toBe(true);
    expect(isIsolatedEvaluationRoom('eval_test_session_2')).toBe(true);
    expect(isIsolatedEvaluationRoom('room_personal_123')).toBe(false);
    expect(isIsolatedEvaluationRoom(undefined)).toBe(false);
  });

  it('redacts synthetic NOP, NIK, credentials, private URLs, and local paths', () => {
    const raw =
      'NOP 31.71.010.001.001-0123.0 NIK 3171010101900001 Bearer sk-synth-secret-999 ' +
      'http://127.0.0.1:8020/internal C:\\Users\\tester\\secret.pdf /home/dev/private.txt';
    const cleaned = sanitizeTraceText(raw, 500);

    expect(cleaned).not.toContain('31.71.010.001.001-0123.0');
    expect(cleaned).not.toContain('3171010101900001');
    expect(cleaned).not.toContain('sk-synth-secret-999');
    expect(cleaned).not.toContain('127.0.0.1');
    expect(cleaned).not.toContain('C:\\Users\\tester');
    expect(cleaned).not.toContain('/home/dev/private.txt');
    expect(cleaned).toContain('[NOP_REDACTED]');
    expect(cleaned).toContain('[NIK_REDACTED]');
    expect(cleaned).toContain('[CREDENTIAL_REDACTED]');
    expect(cleaned).toContain('[PRIVATE_URL_REDACTED]');
    expect(cleaned).toContain('[LOCAL_PATH_REDACTED]');
  });

  it('separates retrieved_hits, model_context_evidence, and final_citations with marker mapping', () => {
    const retrievedHits = [makeHit(1), makeHit(2), makeHit(3)];
    const modelContextHits = [retrievedHits[0], retrievedHits[2]];
    const finalRefs = [
      {
        citation_number: 1,
        document_id: 'doc_synth_3',
        document_name: 'Peraturan Sintetis Nomor 3 Tahun 2099',
        legal_path: 'Pasal 3 ayat (1)',
        page: 13,
      },
      {
        citation_number: 2,
        document_id: 'doc_synth_unmapped',
        document_name: 'Lampiran Gabungan Sintetis',
        legal_path: 'Lampiran I',
        page: 99,
      },
    ] as unknown as AnswerReference[];

    const trace = buildEvaluationTrace({
      retrievedHits,
      modelContextHits,
      finalReferences: finalRefs,
      profile: 'original',
      model: 'gemma-4-e4b-local',
      mode: 'konsultasi',
      route: 'passage_rag',
    });

    expect(trace.retrieved_hits.length).toBe(3);
    expect(trace.model_context_evidence.length).toBe(2);
    expect(trace.final_citations.length).toBe(2);
    expect(trace.marker_mapping[0]).toMatchObject({
      prompt_marker: 2,
      answer_marker: 1,
      evidence_id: 'chunk_synth_3',
      complete: true,
    });
    expect(trace.marker_mapping[1]).toMatchObject({
      prompt_marker: null,
      answer_marker: 2,
      complete: false,
    });
    expect(trace.incomplete_mapping).toBe(true);
    expect(trace.truncated).toBe(false);
    expect(trace.max_hits_limit).toBe(DEFAULT_MAX_TRACE_HITS);
    expect(trace.max_bytes_limit).toBe(DEFAULT_MAX_TRACE_BYTES);
    expect(trace.hit_set_hash).toBeTruthy();
  });

  it('truncates hits and bytes explicitly when limits are exceeded', () => {
    const manyHits = Array.from({ length: 30 }, (_, i) =>
      makeHit(i + 1, { content: 'Isi panjang sintetis '.repeat(80) }),
    );
    const trace = buildEvaluationTrace({
      retrievedHits: manyHits,
      modelContextHits: manyHits.slice(0, 10),
      finalReferences: [],
      profile: 'lite',
      model: 'qwen3-1.7b-q4_k_m',
      mode: 'konsultasi',
      route: 'passage_rag',
      maxHits: 24,
      maxBytes: 4096,
    });

    expect(trace.truncated).toBe(true);
    expect(trace.truncation_reason).toBeTruthy();
    expect(trace.retrieved_hits.length).toBeLessThanOrEqual(24);
    expect(trace.trace_bytes).toBeLessThanOrEqual(4096);
  });
});
