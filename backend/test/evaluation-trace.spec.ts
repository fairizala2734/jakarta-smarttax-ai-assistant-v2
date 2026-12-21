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

  it('1B-1a / AC3: captures finite scores.rerank_logit (including 0 and negative), excerpt/text fallback with pre-truncation redaction, and reversed same-page chunk mapping on both lite & original', () => {
    const prodHits: SearchHit[] = [
      {
        chunk_id: 'chk_p12_pasal2',
        document_id: 'doc_perda_1',
        title: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        theme_code: 'PBB-P2',
        page_number: 12,
        legal_path: 'Pasal 2 ayat (1)',
        content: 'Tarif hunian 40% pada halaman 12.',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
        context_role: 'primary',
        scores: { vector: 0.88, fts: 0.5, trgm: 0.2, pasal_boost: 0, passage_boost: 0, rerank_logit: 0, final: 0.9 },
      },
      {
        chunk_id: 'chk_p12_pasal3',
        document_id: 'doc_perda_1',
        title: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        theme_code: 'PBB-P2',
        page_number: 12,
        legal_path: 'Pasal 3 ayat (2)',
        content: 'Tanah kosong termasuk selain hunian 60% pada halaman 12.',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
        context_role: 'primary',
        scores: { vector: 0.82, fts: 0.4, trgm: 0.1, pasal_boost: 0, passage_boost: 0, rerank_logit: -2.35, final: 0.75 },
      },
      {
        chunk_id: 'chk_legacy_score',
        document_id: 'doc_legacy',
        title: 'Peraturan Legacy',
        theme_code: 'PBB-P2',
        page_number: 3,
        legal_path: 'Pasal 1',
        content: 'Ketentuan legacy.',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
        context_role: 'primary',
        scores: { vector: 0.7, fts: 0, trgm: 0, pasal_boost: 0, passage_boost: 0, rerank_logit: null, final: 0.7 },
        rerank_score: 1.5,
      } as SearchHit,
    ];

    // Reversed order in model_context_evidence vs retrieved_hits, and reversed again in final_citations
    const modelContextHits = [prodHits[1], prodHits[0]];
    const finalRefs: AnswerReference[] = [
      {
        number: 1,
        index: 1,
        document_id: 'doc_perda_1',
        chunk_id: 'chk_p12_pasal2',
        document_name: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        doc_name: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        title: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        source_type: 'pdf_regulasi',
        page: 12,
        page_number: 12,
        legal_path: 'Pasal 2 ayat (1)',
        text: 'Teks lengkap dengan NOP 31.71.010.001.001-0123.0',
        excerpt: 'Tarif hunian 40% NOP 31.71.010.001.001-0123.0 pada halaman 12.',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
      },
      {
        number: 2,
        index: 2,
        document_id: 'doc_perda_1',
        chunk_id: 'chk_p12_pasal3',
        document_name: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        doc_name: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        title: 'Peraturan Sintetis Nomor 1 Tahun 2099',
        source_type: 'pdf_regulasi',
        page: 12,
        page_number: 12,
        legal_path: 'Pasal 3 ayat (2)',
        text: 'Fallback text NIK 3171010101900001 ' + 'x'.repeat(400),
        excerpt: '',
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
      },
    ];

    for (const profile of ['lite', 'original'] as const) {
      const trace = buildEvaluationTrace({
        retrievedHits: prodHits,
        modelContextHits,
        finalReferences: finalRefs,
        profile,
        model: profile === 'original' ? 'gemma-4-e4b-local' : 'qwen3-1.7b-q4_k_m',
        mode: 'konsultasi',
        route: 'passage_rag',
      });

      expect(trace.retrieved_hits[0].rerank_score).toBe(0);
      expect(trace.retrieved_hits[1].rerank_score).toBe(-2.35);
      expect(trace.retrieved_hits[2].rerank_score).toBe(1.5);

      expect(trace.final_citations[0].snippet).toContain('[NOP_REDACTED]');
      expect(trace.final_citations[0].snippet).not.toContain('31.71.010.001.001-0123.0');
      expect(trace.final_citations[1].snippet).toContain('[NIK_REDACTED]');
      expect(trace.final_citations[1].snippet).not.toContain('3171010101900001');
      expect((trace.final_citations[1].snippet || '').length).toBeLessThanOrEqual(320);

      // Reversed same-page chunks map to their exact prompt_marker in model_context_evidence
      expect(trace.incomplete_mapping).toBe(false);
      expect(trace.marker_mapping[0]).toMatchObject({
        prompt_marker: 2,
        answer_marker: 1,
        evidence_id: 'chk_p12_pasal2',
        complete: true,
      });
      expect(trace.marker_mapping[1]).toMatchObject({
        prompt_marker: 1,
        answer_marker: 2,
        evidence_id: 'chk_p12_pasal3',
        complete: true,
      });
    }
  });

  it('1B-1a / AC3: rejects ID conflicts, ambiguous legacy same-page candidates, and truncated/missing context evidence (no false complete)', () => {
    const hitA = makeHit(1, { chunk_id: 'chk_a', document_id: 'doc_1', page_number: 5, legal_path: 'Pasal 1' });
    const hitB = makeHit(2, { chunk_id: 'chk_b', document_id: 'doc_1', page_number: 5, legal_path: 'Pasal 2' });

    // 1. Conflicting document_id for matching chunk_id
    const conflictTrace = buildEvaluationTrace({
      retrievedHits: [hitA],
      modelContextHits: [hitA],
      finalReferences: [
        {
          number: 1,
          index: 1,
          chunk_id: 'chk_a',
          document_id: 'doc_OTHER_CONFLICT',
          document_name: hitA.title,
          doc_name: hitA.title,
          title: hitA.title,
          page: 5,
          page_number: 5,
          legal_path: 'Pasal 1',
          text: hitA.content,
          excerpt: hitA.content,
        } as AnswerReference,
      ],
      profile: 'original',
      model: 'gemma-4-e4b-local',
      mode: 'konsultasi',
      route: 'passage_rag',
    });
    expect(conflictTrace.incomplete_mapping).toBe(true);
    expect(conflictTrace.marker_mapping[0].complete).toBe(false);
    expect(conflictTrace.marker_mapping[0].prompt_marker).toBeNull();

    // 2. Ambiguous legacy reference (no chunk_id, no distinguishing legal_path, 2 chunks on same doc+page)
    const ambiguousTrace = buildEvaluationTrace({
      retrievedHits: [hitA, hitB],
      modelContextHits: [hitA, hitB],
      finalReferences: [
        {
          number: 1,
          index: 1,
          document_id: 'doc_1',
          document_name: hitA.title,
          doc_name: hitA.title,
          title: hitA.title,
          page: 5,
          page_number: 5,
          legal_path: null,
          text: 'Isi ambigu',
          excerpt: 'Isi ambigu',
        } as unknown as AnswerReference,
      ],
      profile: 'lite',
      model: 'qwen3-1.7b-q4_k_m',
      mode: 'konsultasi',
      route: 'passage_rag',
    });
    expect(ambiguousTrace.incomplete_mapping).toBe(true);
    expect(ambiguousTrace.marker_mapping[0].complete).toBe(false);
    expect(ambiguousTrace.marker_mapping[0].prompt_marker).toBeNull();

    // 3. Truncated model_context_evidence (maxHits = 1 drops hitB) -> ref to hitB MUST NOT claim complete
    const truncatedTrace = buildEvaluationTrace({
      retrievedHits: [hitA, hitB],
      modelContextHits: [hitA, hitB],
      finalReferences: [
        {
          number: 1,
          index: 1,
          chunk_id: 'chk_b',
          document_id: 'doc_1',
          document_name: hitB.title,
          doc_name: hitB.title,
          title: hitB.title,
          page: 5,
          page_number: 5,
          legal_path: 'Pasal 2',
          text: hitB.content,
          excerpt: hitB.content,
        } as AnswerReference,
      ],
      profile: 'original',
      model: 'gemma-4-e4b-local',
      mode: 'konsultasi',
      route: 'passage_rag',
      maxHits: 1,
    });
    expect(truncatedTrace.truncated).toBe(true);
    expect(truncatedTrace.incomplete_mapping).toBe(true);
    expect(truncatedTrace.marker_mapping[0].complete).toBe(false);
    expect(truncatedTrace.marker_mapping[0].prompt_marker).toBeNull();
  });

  it('1B-1a / AC3: redacts NOP/NIK straddling the 320-char truncation boundary BEFORE slicing and ignores non-finite rerank/score values (NaN, Infinity, -Infinity)', () => {
    const pad310 = 'a'.repeat(310);
    const nonFiniteHits: SearchHit[] = [
      {
        ...makeHit(1, { chunk_id: 'chk_nan', document_id: 'doc_nf' }),
        score: Number.NaN,
        scores: {
          vector: 0.8,
          fts: 0.2,
          trgm: 0.1,
          pasal_boost: 0,
          passage_boost: 0,
          rerank_logit: Number.NaN,
          final: Number.POSITIVE_INFINITY,
        },
      } as SearchHit,
      {
        ...makeHit(2, { chunk_id: 'chk_inf_fallback', document_id: 'doc_nf' }),
        score: Number.NEGATIVE_INFINITY,
        scores: {
          vector: 0.7,
          fts: 0.2,
          trgm: 0.1,
          pasal_boost: 0,
          passage_boost: 0,
          rerank_logit: Number.POSITIVE_INFINITY,
          final: 0.55,
        },
        rerank_score: 0.42,
      } as SearchHit,
      {
        ...makeHit(3, { chunk_id: 'chk_neg_inf', document_id: 'doc_nf' }),
        score: 0.5,
        scores: {
          vector: 0.6,
          fts: 0.1,
          trgm: 0.1,
          pasal_boost: 0,
          passage_boost: 0,
          rerank_logit: Number.NEGATIVE_INFINITY,
          final: 0.5,
        },
      } as SearchHit,
    ];

    const refsStraddlingBoundary: AnswerReference[] = [
      {
        number: 1,
        index: 1,
        document_id: 'doc_nf',
        chunk_id: 'chk_nan',
        document_name: 'Dokumen Batas Redaksi',
        doc_name: 'Dokumen Batas Redaksi',
        title: 'Dokumen Batas Redaksi',
        source_type: 'pdf_regulasi',
        page: 11,
        page_number: 11,
        legal_path: 'Pasal 1 ayat (1)',
        // NOP starts at char 310 and straddles the 320-char truncation boundary
        excerpt: `${pad310} 31.71.010.001.001-0123.0 tail`,
        text: `${pad310} 31.71.010.001.001-0123.0 tail`,
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
      },
      {
        number: 2,
        index: 2,
        document_id: 'doc_nf',
        chunk_id: 'chk_inf_fallback',
        document_name: 'Dokumen Batas Redaksi',
        doc_name: 'Dokumen Batas Redaksi',
        title: 'Dokumen Batas Redaksi',
        source_type: 'pdf_regulasi',
        page: 12,
        page_number: 12,
        legal_path: 'Pasal 2 ayat (1)',
        // NIK starts at char 310 and straddles the 320-char truncation boundary via fallback `text`
        excerpt: '',
        text: `${pad310} 3171010101900001 tail`,
        source_url: null,
        pdf_url: null,
        portal_label: null,
        pdf_mode: null,
        legal_status: 'active',
      },
    ];

    const trace = buildEvaluationTrace({
      retrievedHits: nonFiniteHits,
      modelContextHits: nonFiniteHits,
      finalReferences: refsStraddlingBoundary,
      profile: 'original',
      model: 'gemma-4-e4b-local',
      mode: 'konsultasi',
      route: 'passage_rag',
    });

    // Non-finite scores never leak as NaN/Infinity; fallback to finite legacy field works
    expect(trace.retrieved_hits[0].rerank_score).toBeNull();
    expect(trace.retrieved_hits[0].score).toBeNull();
    expect(trace.retrieved_hits[1].rerank_score).toBe(0.42);
    expect(trace.retrieved_hits[1].score).toBe(0.55);
    expect(trace.retrieved_hits[2].rerank_score).toBeNull();

    // Redaction happens BEFORE 320-char truncation: no partial NOP/NIK prefix leaks at boundary
    const snip1 = trace.final_citations[0].snippet || '';
    const snip2 = trace.final_citations[1].snippet || '';
    expect(snip1.length).toBeLessThanOrEqual(320);
    expect(snip2.length).toBeLessThanOrEqual(320);
    expect(snip1).not.toContain('31.71.010');
    expect(snip1).toContain('[NOP_RED');
    expect(snip2).not.toContain('31710101');
    expect(snip2).toContain('[NIK_RED');
  });
});
