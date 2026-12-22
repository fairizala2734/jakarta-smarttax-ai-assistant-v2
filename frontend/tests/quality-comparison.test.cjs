'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const cmp = loadFrontendTs('lib/qualityComparison.ts');

test('12E / AC06 / AC08: comparable runs across two builds compute per-dimension deltas and detect regression', () => {
  const scenario = createSyntheticCaseScenario();
  const [run1, run2] = scenario.runs;
  const r1Asmts = scenario.assessments.filter((a) => a.run_id === run1.id);
  const r2Asmts = scenario.assessments.filter((a) => a.run_id === run2.id);

  const analysis = cmp.compareRuns(run1, run2, r1Asmts, r2Asmts, 'codex');

  assert.equal(analysis.comparability.comparable, true);
  assert.equal(analysis.comparability.build_label.changed, true);
  assert.equal(analysis.comparability.build_label.baseline, 'build-2026.12.17-a');
  assert.equal(analysis.comparability.build_label.candidate, 'build-2026.12.17-b');
  assert.ok(Array.isArray(analysis.dimension_deltas));
  const correctnessRow = analysis.dimension_deltas.find((d) => d.dimension === 'answer_correctness');
  assert.equal(correctnessRow.delta, -6); // 3 - 9
  // Unscored dimension must remain null delta, NEVER 0
  const latencyRow = analysis.dimension_deltas.find((d) => d.dimension === 'response_latency');
  assert.equal(latencyRow.delta, null);

  assert.equal(analysis.is_regression, true);
  assert.equal(analysis.candidate_pass_blocked, true);
  assert.equal(analysis.candidate_verdict, 'FAIL');
});

test('12E / AC06 / AC08: different profile or missing corpus_version marks runs NOT comparable with null deltas', () => {
  const scenario = createSyntheticCaseScenario();
  const [run1, run2] = scenario.runs;
  const r1Asmts = scenario.assessments.filter((a) => a.run_id === run1.id);
  const r2Asmts = scenario.assessments.filter((a) => a.run_id === run2.id);

  // Different profile (original vs lite)
  const liteRun2 = {
    ...run2,
    metadata: {
      ...run2.metadata,
      profile: { value: 'lite', provenance: 'runtime' },
    },
  };
  const diffProfile = cmp.compareRuns(run1, liteRun2, r1Asmts, r2Asmts, 'codex');
  assert.equal(diffProfile.comparability.comparable, false);
  assert.equal(diffProfile.dimension_deltas, null);
  assert.equal(diffProfile.is_regression, false);
  assert.deepEqual(diffProfile.regression_reasons, []);
  assert.ok(diffProfile.comparability.reasons.some((r) => r.includes('Profil berbeda')));

  // Missing corpus_version (unknown)
  const noCorpusRun2 = {
    ...run2,
    metadata: {
      ...run2.metadata,
      corpus_version: { value: 'unknown', provenance: 'unknown' },
    },
  };
  const noCorpus = cmp.compareRuns(run1, noCorpusRun2, r1Asmts, r2Asmts, 'codex');
  assert.equal(noCorpus.comparability.comparable, false);
  assert.equal(noCorpus.dimension_deltas, null);
  assert.equal(noCorpus.is_regression, false);
  assert.deepEqual(noCorpus.regression_reasons, []);
  assert.ok(noCorpus.comparability.reasons.some((r) => r.includes('Versi korpus hilang')));
});

test('12E / AC06: filterQualityCases supports model, build_id, and date range filters', () => {
  const scenario = createSyntheticCaseScenario();
  const matched = cmp.filterQualityCases(
    [scenario.caseItem],
    scenario.runs,
    scenario.assessments,
    scenario.feedbacks,
    {
      model: scenario.runs[0].metadata.model.value,
      build_id: 'build-2026.12.17-a',
      from_date: '2026-12-01',
      to_date: '2026-12-31',
    },
  );
  assert.equal(matched.length, 1);

  const excludedByDate = cmp.filterQualityCases(
    [scenario.caseItem],
    scenario.runs,
    scenario.assessments,
    scenario.feedbacks,
    { from_date: '2027-01-01' },
  );
  assert.equal(excludedByDate.length, 0);
});

test('12E / AC06: evaluator disagreement and proven critical defects remain visible even with high scores', () => {
  const scenario = createSyntheticCaseScenario();
  const r1Asmts = scenario.assessments.filter((a) => a.run_id === scenario.runs[0].id);

  const disagreement = cmp.summarizeEvaluatorDisagreement(r1Asmts, scenario.caseItem.task_type);
  // Antigravity=PASS, Codex=PASS, ChatGPT Web=PASS WITH NOTES -> disagreement detected
  assert.equal(disagreement.has_disagreement, true);
  assert.equal(disagreement.verdicts_by_evaluator.length, 3);

  // Latency summary includes sample size
  const lat = cmp.computeLatencySummary(scenario.runs);
  assert.equal(lat.sample_size, 2);
  assert.equal(lat.ttft_p50_ms, 390);
  assert.equal(lat.total_p95_ms, 2100);
});
