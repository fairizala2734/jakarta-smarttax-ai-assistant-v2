'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const exchange = loadFrontendTs('lib/qualityExchange.ts');

test('12D / AC05: evaluator packet redacts synthetic NOP, NIK, credentials, private URLs, local paths, and withholds internal snippets by default', () => {
  const scenario = createSyntheticCaseScenario();
  const dirtyRun = {
    ...scenario.runs[0],
    exact_question:
      'Cek NOP 31.71.010.001.001-0123.0 NIK 3171010101900001 token=sk-synth-999 http://127.0.0.1:8020/admin C:\\Users\\dev\\secret.pdf',
    sources: [
      ...scenario.runs[0].sources,
      {
        citation_number: 3,
        document_id: 'doc_internal_1',
        title: 'Memo Internal Sintetis.pdf',
        source_format: 'direct_pdf',
        is_internal: true,
        snippet: 'Isi rahasia memo internal sintetis yang tidak boleh bocor default.',
      },
    ],
  };

  const preview = exchange.buildEvaluatorPacketPreview(scenario.caseItem, dirtyRun);

  // Check redactions
  assert.ok(!preview.json.includes('31.71.010.001.001-0123.0'));
  assert.ok(!preview.json.includes('3171010101900001'));
  assert.ok(!preview.json.includes('sk-synth-999'));
  assert.ok(!preview.json.includes('127.0.0.1:8020'));
  assert.ok(!preview.json.includes('C:\\Users\\dev\\secret.pdf'));
  assert.ok(!preview.json.includes('Isi rahasia memo internal sintetis'));
  assert.equal(preview.redaction_report.nop_count, 1);
  assert.equal(preview.redaction_report.nik_count, 1);
  assert.equal(preview.redaction_report.internal_snippets_withheld, 1);

  // Blinded packet must NOT include other evaluator scores or human comments
  assert.equal(preview.packet.assessments, undefined);
  assert.equal(preview.packet.feedbacks, undefined);

  // Opt-in internal source reveals snippet only when user explicitly selects it
  const optInPreview = exchange.buildEvaluatorPacketPreview(scenario.caseItem, dirtyRun, {
    includeInternalSourceKeys: ['doc_internal_1'],
  });
  assert.ok(optInPreview.json.includes('Isi rahasia memo internal sintetis'));
});

test('12D / AC04: imports assessments from 3 evaluators separately and rejects bad JSON, duplicates, mismatched IDs, HTML, and >1 MiB', () => {
  const scenario = createSyntheticCaseScenario();
  const caseId = scenario.caseItem.id;
  const runId = scenario.runs[0].id;

  const makePayload = (evalId, label, score) =>
    JSON.stringify({
      case_id: caseId,
      run_id: runId,
      evaluator_id: evalId,
      evaluator_label: label,
      verdict: 'PASS',
      pipeline_status: 'PASS',
      end_to_end_quality_status: 'PASS',
      severity: 'NONE',
      dimension_scores: {
        answer_correctness: { score, status: 'scored', rationale: 'Cocok.', evidence_refs: ['[1]'] },
      },
      summary: `Hasil <script>alert(1)</script> dari ${label}`,
    });

  const existing = [];
  for (const [id, label, score] of [
    ['antigravity', 'Antigravity', 9],
    ['codex', 'Codex', 8],
    ['chatgpt_web', 'ChatGPT Web', 9],
  ]) {
    const res = exchange.parseEvaluatorImport(makePayload(id, label, score), {
      expectedCaseId: caseId,
      expectedRunId: runId,
      existingAssessments: existing,
    });
    assert.equal(res.ok, true);
    // HTML/script tags must be neutralized
    assert.ok(!res.assessment.summary.includes('<script>'));
    existing.push(res.assessment);
  }
  assert.equal(existing.length, 3);
  assert.equal(existing[0].evaluator_role, 'self_evaluator');
  assert.equal(existing[1].evaluator_role, 'independent_evaluator');
  assert.equal(existing[2].evaluator_role, 'independent_evaluator');

  // Duplicate rejection
  const dup = exchange.parseEvaluatorImport(makePayload('codex', 'Codex', 8), {
    expectedCaseId: caseId,
    expectedRunId: runId,
    existingAssessments: existing,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.is_duplicate, true);

  // Broken JSON rejection
  const badJson = exchange.parseEvaluatorImport('{ broken json', {
    expectedCaseId: caseId,
    expectedRunId: runId,
  });
  assert.equal(badJson.ok, false);

  // Mismatched ID rejection
  const wrongId = exchange.parseEvaluatorImport(
    JSON.stringify({ case_id: 'wrong_case', run_id: runId, evaluator_id: 'codex', verdict: 'PASS' }),
    { expectedCaseId: caseId, expectedRunId: runId },
  );
  assert.equal(wrongId.ok, false);

  // Oversized > 1 MiB rejection
  const huge = 'a'.repeat(exchange.IMPORT_MAX_BYTES + 16);
  const tooBig = exchange.parseEvaluatorImport(huge, {
    expectedCaseId: caseId,
    expectedRunId: runId,
  });
  assert.equal(tooBig.ok, false);

  // Free-form pasted text saved verbatim as UNVERIFIED without guessing scores
  const freeText = exchange.parseEvaluatorImport('Catatan bebas dari pengulas tanpa angka skor.', {
    expectedCaseId: caseId,
    expectedRunId: runId,
    fallbackEvaluatorId: 'chatgpt_web',
  });
  assert.equal(freeText.ok, true);
  assert.equal(freeText.is_unmapped_note, true);
  assert.equal(freeText.assessment.verdict, 'UNVERIFIED');
  assert.deepEqual(freeText.assessment.dimension_scores, {});
  assert.ok(freeText.assessment.unmapped_notes.includes('Catatan bebas'));
});

test('12D / AC04: historical import records missing parts explicitly and marks UNVERIFIED', () => {
  const hist = exchange.buildHistoricalImportRecords({
    title: 'Laporan Lama Tanpa Jawaban Penuh',
    question: 'Berapa tarif sintetis pada laporan lama?',
    partialAnswer: '',
    sourceLabel: 'Arsip Evaluasi Q1',
    historicalNotes: 'Pernah dinilai 6/10 oleh penilai lama tanpa bukti retrieval.',
    observedScoreText: '6/10',
  });

  assert.equal(hist.caseItem.origin, 'historical_import');
  assert.equal(hist.run.terminal_status, 'historical_unverified');
  assert.equal(hist.run.evidence_completeness, 'historical_limited');
  assert.equal(hist.assessment.verdict, 'UNVERIFIED');
  assert.ok(hist.missing_fields.includes('jawaban_lengkap'));
  assert.ok(hist.missing_fields.includes('corpus_version'));
});
