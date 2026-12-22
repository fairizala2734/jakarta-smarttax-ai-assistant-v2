'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const insights = loadFrontendTs('lib/qualityInsights.ts');

test('12G / AC09: groups failures by stage with unique case counts and does NOT double-count evaluator revisions', () => {
  const scenario = createSyntheticCaseScenario();
  // Add a v2 revision of Codex's assessment on run2 — must NOT inflate unique case count!
  const codexR2 = scenario.assessments.find(
    (a) => a.run_id === scenario.runs[1].id && a.evaluator_id === 'codex',
  );
  const codexR2v2 = {
    ...codexR2,
    id: 'asmt_r2_cdx_v2',
    version: 2,
    supersedes_assessment_id: codexR2.id,
  };

  const patterns = insights.analyzeFailurePatterns(
    [scenario.caseItem],
    scenario.runs,
    [...scenario.assessments, codexR2v2],
    scenario.feedbacks,
  );

  assert.ok(patterns.length >= 1);
  const synthPattern = patterns.find((p) => p.stage === 'synthesis');
  assert.ok(synthPattern);
  assert.equal(synthPattern.unique_case_count, 1); // deduplicated across 3 evaluators + v2 revision!
  assert.equal(synthPattern.denominator_cases, 1);
  assert.deepEqual(synthPattern.unique_case_ids, [scenario.caseItem.id]);

  const recs = insights.buildActionRecommendations(patterns);
  assert.ok(recs.length >= 1);
  assert.deepEqual(recs[0].traceable_case_ids, [scenario.caseItem.id]);
});

test('12G / AC09: manual curation enforces source verification, rejects unverified/historical promotion, and logs approval & revocation', () => {
  const scenario = createSyntheticCaseScenario();

  // Reject unverified promotion to verified_reference
  assert.throws(() =>
    insights.approveCaseForCollection({
      caseItem: scenario.caseItem,
      collection: 'verified_reference',
      actor: 'Pengembang',
      sourceVerified: false,
      reason: 'Belum cek sumber',
      run: scenario.runs[0],
    }),
  );

  // Reject historical_import promotion to verified_reference
  const histRun = { ...scenario.runs[0], origin: 'historical_import', terminal_status: 'historical_unverified' };
  assert.throws(() =>
    insights.approveCaseForCollection({
      caseItem: scenario.caseItem,
      collection: 'verified_reference',
      actor: 'Pengembang',
      sourceVerified: true,
      reason: 'Dari arsip lama',
      run: histRun,
    }),
  );

  // Valid manual approval after checking source
  const approved = insights.approveCaseForCollection({
    caseItem: scenario.caseItem,
    collection: 'verified_reference',
    actor: 'Pengembang Lokal',
    sourceVerified: true,
    reason: 'Sudah diperiksa terhadap Pasal 12 ayat (1) dan Lampiran Tabel II.',
    run: scenario.runs[0],
  });
  assert.ok(approved.curation.collections.includes('verified_reference'));
  assert.equal(approved.curation.reference_run_id, scenario.runs[0].id);
  assert.equal(approved.curation.approval_history.length, 1);
  assert.equal(approved.curation.approval_history[0].action, 'approved');

  // Revocation preserves full audit history
  const revoked = insights.revokeCaseFromCollection({
    caseItem: approved,
    collection: 'verified_reference',
    actor: 'Pengembang Lokal',
    reason: 'Ada revisi regulasi sintetis terbaru.',
  });
  assert.ok(!revoked.curation.collections.includes('verified_reference'));
  assert.equal(revoked.curation.reference_run_id, null);
  assert.equal(revoked.curation.approval_history.length, 2);
  assert.equal(revoked.curation.approval_history[1].action, 'revoked');
});

test('12G / AC09: unverified blocked_by_incomplete_corpus from AI import MUST NOT get high confidence', () => {
  const scenario = createSyntheticCaseScenario();
  const unverifiedCorpusAsmt = {
    ...scenario.assessments[0],
    id: 'asmt_unverified_corpus_1',
    blocked_by_incomplete_corpus: true,
    verified_diagnoses: [],
    claim_findings: [],
    root_cause_hypotheses: [],
  };

  const patterns = insights.analyzeFailurePatterns(
    [scenario.caseItem],
    scenario.runs,
    [unverifiedCorpusAsmt],
    [],
  );
  const corpusPattern = patterns.find((p) => p.stage === 'corpus_coverage');
  assert.ok(corpusPattern);
  assert.notEqual(corpusPattern.confidence, 'high');
  assert.equal(corpusPattern.confidence, 'low');
});
