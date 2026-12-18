'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const types = loadFrontendTs('types/responseQuality.ts');
const rubric = loadFrontendTs('lib/qualityRubric.ts');

test('12A: rubric v1 exposes all 14 standardized dimensions with 0/5/10 anchors', () => {
  assert.equal(types.QUALITY_SCHEMA_VERSION, '1.0.0');
  assert.equal(types.QUALITY_RUBRIC_VERSION, '1.0.0');
  assert.equal(rubric.QUALITY_RUBRIC_V1.length, 14);

  const orders = rubric.QUALITY_RUBRIC_V1.map((d) => d.order);
  assert.deepEqual(orders, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

  for (const dim of rubric.QUALITY_RUBRIC_V1) {
    assert.ok(dim.label && dim.label_id && dim.description);
    assert.ok(dim.anchors[0] && dim.anchors[5] && dim.anchors[10]);
    assert.ok(dim.kind === 'qualitative' || dim.kind === 'measurable');
  }
});

test('12A: applicable dimensions adapt proportionally to query type (greeting vs factual)', () => {
  const greetingDims = rubric.getApplicableDimensions('greeting').map((d) => d.key);
  const factualDims = rubric.getApplicableDimensions('factual_lookup').map((d) => d.key);

  assert.equal(factualDims.length, 14);
  assert.ok(!greetingDims.includes('citation_accuracy'));
  assert.ok(!greetingDims.includes('context_coverage'));
  assert.ok(greetingDims.includes('intent_understanding'));
  assert.ok(greetingDims.includes('clarity_readability'));
});

test('12A: validateDimensionScore distinguishes 0, N/A, UNVERIFIED and enforces substantive evidence', () => {
  assert.equal(
    rubric.validateDimensionScore('answer_correctness', {
      score: 0,
      status: 'scored',
      rationale: 'Angka bertentangan dengan bukti.',
      evidence_refs: ['Pasal 12'],
    }, true).length,
    0
  );

  assert.equal(
    rubric.validateDimensionScore('citation_accuracy', { score: null, status: 'na' }).length,
    0
  );

  assert.equal(
    rubric.validateDimensionScore('answer_correctness', { score: null, status: 'unverified' }).length,
    0
  );

  // N/A with numeric score must fail
  assert.ok(
    rubric.validateDimensionScore('citation_accuracy', { score: 5, status: 'na' }).length > 0
  );

  // Out of range score must fail
  assert.ok(
    rubric.validateDimensionScore('answer_correctness', { score: 11, status: 'scored' }).length > 0
  );
  assert.ok(
    rubric.validateDimensionScore('answer_correctness', { score: -1, status: 'scored' }).length > 0
  );

  // Substantive verdict without rationale/evidence must fail
  const missingEvidenceIssues = rubric.validateDimensionScore(
    'answer_correctness',
    { score: 8, status: 'scored' },
    true
  );
  assert.equal(missingEvidenceIssues.length, 2);
});

test('12A: coverage never converts N/A or UNVERIFIED into 0 and separates qualitative vs measurable', () => {
  const coverage = rubric.computeDimensionCoverage(
    {
      intent_understanding: { score: 10, status: 'scored' },
      answer_correctness: { score: 0, status: 'scored' },
      citation_accuracy: { score: null, status: 'na' },
      context_coverage: { score: null, status: 'unverified' },
      response_latency: { score: 8, status: 'scored' },
    },
    'factual_lookup'
  );

  assert.equal(coverage.scored_count, 3);
  assert.equal(coverage.na_count, 1);
  assert.equal(coverage.unverified_count, 1);
  assert.equal(coverage.qualitative_average, 5); // (10 + 0) / 2 — N/A and UNVERIFIED excluded!
  assert.equal(coverage.measurable_average, 8);
});

test('12A: guardrails block PASS on proven substantive defects even with high scores, separate disputed & incomplete corpus', () => {
  const blocked = rubric.evaluateVerdictGuardrails({
    verdict: 'PASS',
    pipeline_status: 'PASS',
    end_to_end_quality_status: 'PASS',
    blocked_by_incomplete_corpus: false,
    severity: 'HIGH',
    claim_findings: [
      {
        id: 'f1',
        claim_excerpt: 'Sitasi palsu [3]',
        conflict_type: 'fabricated_citation',
        severity: 'HIGH',
        verification_status: 'proven',
        details: 'Sumber [3] tidak ada.',
      },
    ],
  });
  assert.equal(blocked.pass_blocked, true);
  assert.equal(blocked.effective_verdict, 'FAIL');
  assert.equal(blocked.effective_end_to_end_status, 'FAIL');

  const disputed = rubric.evaluateVerdictGuardrails({
    verdict: 'PASS',
    pipeline_status: 'PASS',
    end_to_end_quality_status: 'PASS',
    blocked_by_incomplete_corpus: false,
    severity: 'MEDIUM',
    claim_findings: [
      {
        id: 'f2',
        claim_excerpt: 'Klaim sengketa',
        conflict_type: 'other',
        severity: 'MEDIUM',
        verification_status: 'disputed',
        details: 'Perlu verifikasi tambahan.',
      },
    ],
  });
  assert.equal(disputed.needs_review, true);
  assert.equal(disputed.effective_verdict, 'PASS WITH NOTES');

  const incompleteCorpus = rubric.evaluateVerdictGuardrails({
    verdict: 'PASS',
    pipeline_status: 'PASS',
    end_to_end_quality_status: 'PASS',
    blocked_by_incomplete_corpus: true,
    severity: 'HIGH',
    claim_findings: [],
  });
  assert.equal(incompleteCorpus.pass_blocked, true);
  assert.equal(incompleteCorpus.effective_pipeline_status, 'PASS');
  assert.equal(incompleteCorpus.effective_end_to_end_status, 'FAIL');
});

test('12A / AC01: synthetic scenario holds 1 case, 2 runs, 6 AI assessments, 2 scoreless narratives, and revision chaining', () => {
  const scenario = createSyntheticCaseScenario();
  assert.equal(scenario.runs.length, 2);
  assert.equal(scenario.assessments.length, 6);
  assert.equal(scenario.feedbacks.length, 2);
  assert.equal(scenario.corrections.length, 1);

  for (const fb of scenario.feedbacks) {
    assert.equal(fb.optional_score, null);
    assert.ok(fb.original_narrative.length > 0);
  }

  // Revision chaining preserves older assessment and points to it
  const v1 = scenario.assessments[0];
  const v2 = {
    ...v1,
    id: 'asmt_r1_agy_v2',
    version: v1.version + 1,
    supersedes_assessment_id: v1.id,
  };
  assert.equal(v2.version, 2);
  assert.equal(v2.supersedes_assessment_id, v1.id);

  // Unknown metadata never guesses build SHA or substitutes hit_set_hash for corpus_version
  const meta = rubric.createUnknownRunMetadata();
  assert.equal(meta.build_id.value, 'unknown');
  assert.equal(meta.corpus_version.value, 'unknown');
  assert.equal(meta.hit_set_hash.value, null);
});
