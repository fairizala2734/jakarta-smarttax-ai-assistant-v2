'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadFrontendTs,
  createSyntheticCaseScenario,
  createTwelveFFixtures,
} = require('./quality-fixtures.cjs');

const replay = loadFrontendTs('lib/qualityReplay.ts');
const repoMod = loadFrontendTs('lib/qualityRepository.ts');
const captureMod = loadFrontendTs('lib/qualityCapture.ts');
const cmpMod = loadFrontendTs('lib/qualityComparison.ts');

function mockStreamResponse(events) {
  const enc = new TextEncoder();
  const payload = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  let sent = false;
  return {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: enc.encode(payload) };
          },
          async cancel() {
            sent = true;
          },
        };
      },
    },
  };
}

test('12F / AC07: replay calls /api/chat/stream in isolated eval_replay_* room and preserves baseline run', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await repo.saveCase(scenario.caseItem);
  await repo.saveRun(scenario.runs[0]);

  const capturedCalls = [];
  const fakeApiFetch = async (url, init) => {
    capturedCalls.push({ url, body: JSON.parse(init.body) });
    return mockStreamResponse([
      { type: 'token', delta: 'Tarif pajak hunian 0,25% sesuai Perda Sintetis 77/2099 [1].' },
      {
        type: 'done',
        answer: 'Tarif pajak hunian 0,25% sesuai Perda Sintetis 77/2099 [1].',
        references: [{ citation_number: 1, document_name: 'Perda Sintetis 77/2099', page: 14 }],
        model_used: 'gemma-4-e4b-local',
        request_id: 'req_replay_1',
        turn_id: 'turn_replay_1',
        timings: { first_token_ms: 210, total_ms: 900 },
        evaluation_trace: {
          schema_version: '1.0.0',
          capture_mode: 'explicit_opt_in',
          retrieved_hits: [{ evidence_id: 'ev1', rank: 1, title: 'Perda Sintetis 77/2099' }],
          model_context_evidence: [{ evidence_id: 'ev1', rank: 1, title: 'Perda Sintetis 77/2099' }],
          final_citations: [{ citation_number: 1, title: 'Perda Sintetis 77/2099', page: 14 }],
          marker_mapping: [{ prompt_marker: 1, answer_marker: 1, evidence_id: 'ev1', complete: true }],
          incomplete_mapping: false,
          truncated: false,
          max_hits_limit: 24,
          max_bytes_limit: 131072,
          trace_bytes: 512,
          profile: 'original',
          model: 'gemma-4-e4b-local',
          mode: 'passage_rag',
          route: 'passage_rag',
        },
      },
    ]);
  };

  const result = await replay.replayCaseViaActualChat(scenario.caseItem, scenario.runs[0], {
    apiFetchImpl: fakeApiFetch,
    repository: repo,
    buildId: 'build-replay-test',
    corpusVersion: 'corpus-synth-v1',
  });

  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].url, '/api/chat/stream');
  assert.equal(capturedCalls[0].body.evaluation_capture, true);
  assert.ok(capturedCalls[0].body.room_id.startsWith('eval_replay_'));
  assert.notEqual(capturedCalls[0].body.room_id, scenario.runs[0].room_id);

  const runs = await repo.listRuns(scenario.caseItem.id);
  assert.equal(runs.length, 2); // Baseline untouched + new replay run added
  assert.equal(runs[0].id, scenario.runs[0].id);
  assert.equal(result.run.origin, 'regression_replay');
  assert.equal(result.run.automated_checks.awaiting_evaluator_assessment, true);
  assert.equal(result.run.automated_checks.overall_mechanical_status, 'pass');
});

test('12F / AC08: all 9 synthetic 12F task fixtures pass automated mechanical checks across both original and lite profiles', () => {
  const fixtures = createTwelveFFixtures();
  assert.equal(fixtures.length, 9);

  for (const profile of ['original', 'lite']) {
    for (const fx of fixtures) {
      const caseItem = {
        id: `${fx.id}_${profile}`,
        title: fx.title,
        objective: 'Uji offline 12F',
        question: fx.question,
        theme: 'PBB-P2',
        task_type: fx.task_type,
        origin: 'planned_test',
        success_criteria: [],
        expected_sources: fx.expected_sources,
        expected_calculator: fx.expected_calculator || null,
        requires_partial_disclosure: fx.requires_partial_disclosure,
        tags: [fx.task_type, profile],
        curation: { collections: [], approval_history: [] },
        revision: 1,
        created_at: '2026-12-17T08:00:00.000Z',
        updated_at: '2026-12-17T08:00:00.000Z',
        schema_version: '1.0.0',
      };

      const syntheticAnswer = [
        fx.expected_sources.length > 0 ? `Merujuk ${fx.expected_sources[0]} [1].` : 'Halo, ada yang bisa dibantu?',
        fx.requires_partial_disclosure ? 'Catatan: korpus hanya mencakup sebagian BAB.' : '',
        fx.expected_calculator
          ? `Pokok Rp${fx.expected_calculator.pokok}, denda Rp${fx.expected_calculator.denda}, total Rp${fx.expected_calculator.total}.`
          : '',
      ]
        .filter(Boolean)
        .join(' ');

      const run = {
        id: `run_${fx.id}_${profile}`,
        case_id: caseItem.id,
        run_number: 1,
        origin: 'regression_replay',
        request_id: 'req_1',
        turn_id: 'turn_1',
        room_id: `eval_replay_${fx.id}`,
        terminal_status: 'done',
        exact_question: fx.question,
        selected_context: fx.selected_context || [],
        final_answer: syntheticAnswer,
        sources:
          fx.expected_sources.length > 0
            ? [{ citation_number: 1, title: fx.expected_sources[0], article: 'Pasal 1', page: 2 }]
            : [],
        evaluation_trace: null,
        evidence_completeness: 'complete',
        metadata: {
          profile: { value: profile, provenance: 'runtime' },
          model: { value: profile === 'original' ? 'gemma-4-e4b' : 'qwen3-1.7b', provenance: 'runtime' },
          build_id: { value: 'build-synth-1', provenance: 'user_input' },
          corpus_version: { value: 'corpus-synth-v1', provenance: 'user_input' },
          mode: { value: 'konsultasi', provenance: 'runtime' },
          route: { value: 'passage_rag', provenance: 'runtime' },
          started_at: { value: '2026-12-17T08:00:00.000Z', provenance: 'runtime' },
          completed_at: { value: '2026-12-17T08:00:01.500Z', provenance: 'runtime' },
          ttft_ms: { value: profile === 'original' ? 350 : 1200, provenance: 'runtime' },
          total_ms: { value: profile === 'original' ? 1800 : 6500, provenance: 'runtime' },
        },
        created_at: '2026-12-17T08:00:01.500Z',
        schema_version: '1.0.0',
        rubric_version: '1.0.0',
      };

      const check = replay.runAutomatedMechanicalChecks(caseItem, run);
      assert.equal(check.awaiting_evaluator_assessment, true);
      assert.equal(check.overall_mechanical_status, 'pass', `Failed for ${fx.id} on ${profile}`);
    }
  }
});

test('12F / AC08: replayMultipleCasesSequentially executes all 9 fixture types via /api/chat/stream across original and lite profiles', async () => {
  const fixtures = createTwelveFFixtures();

  for (const profile of ['original', 'lite']) {
    const backing = repoMod.createSharedMemoryBacking();
    const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
    const items = [];

    for (const fx of fixtures) {
      const caseItem = {
        id: `seq_${fx.id}_${profile}`,
        title: fx.title,
        objective: 'Uji replay 12F',
        question: fx.question,
        theme: 'PBB-P2',
        task_type: fx.task_type,
        origin: 'planned_test',
        success_criteria: [],
        expected_sources: fx.expected_sources,
        expected_calculator: fx.expected_calculator || null,
        requires_partial_disclosure: fx.requires_partial_disclosure,
        tags: [fx.task_type, profile],
        curation: { collections: [], approval_history: [] },
        revision: 1,
        created_at: '2026-12-17T08:00:00.000Z',
        updated_at: '2026-12-17T08:00:00.000Z',
        schema_version: '1.0.0',
      };

      const baselineRun = captureMod.buildRunFromCapturedStream({
        caseId: caseItem.id,
        runNumber: 1,
        origin: 'explicit_capture',
        roomId: `room_base_${fx.id}`,
        question: fx.question,
        selectedContext: fx.selected_context || [],
        terminalStatus: 'done',
        donePayload: {
          answer: 'Jawaban acuan awal.',
          references: [],
          model_used: profile === 'original' ? 'gemma-4-e4b-local' : 'qwen3-1.7b-q4_k_m',
          evaluation_trace: {
            schema_version: '1.0.0',
            capture_mode: 'explicit_opt_in',
            retrieved_hits: [],
            model_context_evidence: [],
            final_citations: [],
            marker_mapping: [],
            incomplete_mapping: false,
            truncated: false,
            max_hits_limit: 24,
            max_bytes_limit: 131072,
            trace_bytes: 128,
            profile,
          },
        },
        startedAtIso: '2026-12-17T08:00:00.000Z',
        metadataOverrides: {
          build_id: { value: 'build-v1', provenance: 'user_input' },
          corpus_version: { value: 'corpus-synth-v1', provenance: 'user_input' },
        },
      });
      await repo.saveCase(caseItem);
      await repo.saveRun(baselineRun);
      items.push({ caseItem, baselineRun, fx });
    }

    const calledRooms = [];
    const fakeFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      calledRooms.push(body.room_id);
      const match = items.find((it) => it.fx.question === body.message);
      const fx = match.fx;
      const ans = [
        fx.expected_sources.length > 0 ? `Berdasarkan ${fx.expected_sources[0]} [1].` : 'Halo!',
        fx.requires_partial_disclosure ? 'Korpus hanya mencakup sebagian BAB.' : '',
        fx.expected_calculator
          ? `Pokok Rp${fx.expected_calculator.pokok}, denda Rp${fx.expected_calculator.denda}, total Rp${fx.expected_calculator.total}.`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      const refs =
        fx.expected_sources.length > 0
          ? [{ citation_number: 1, document_name: fx.expected_sources[0], article: 'Pasal 1', page: 2 }]
          : [];
      return mockStreamResponse([
        {
          type: 'done',
          answer: ans,
          references: refs,
          model_used: profile === 'original' ? 'gemma-4-e4b-local' : 'qwen3-1.7b-q4_k_m',
          timings: {
            first_token_ms: profile === 'original' ? 300 : 1100,
            total_ms: profile === 'original' ? 1500 : 4500,
          },
          evaluation_trace: {
            schema_version: '1.0.0',
            capture_mode: 'explicit_opt_in',
            retrieved_hits: refs.map((r, i) => ({ evidence_id: `ev_${i}`, rank: i + 1, title: r.document_name })),
            model_context_evidence: refs.map((r, i) => ({ evidence_id: `ev_${i}`, rank: i + 1, title: r.document_name })),
            final_citations: refs.map((r) => ({ citation_number: r.citation_number, title: r.document_name, page: r.page })),
            marker_mapping: refs.map((r, i) => ({ prompt_marker: 1, answer_marker: 1, evidence_id: `ev_${i}`, complete: true })),
            incomplete_mapping: false,
            truncated: false,
            max_hits_limit: 24,
            max_bytes_limit: 131072,
            trace_bytes: 256,
            profile,
          },
        },
      ]);
    };

    const results = await replay.replayMultipleCasesSequentially(
      items.map(({ caseItem, baselineRun }) => ({ caseItem, baselineRun })),
      {
        apiFetchImpl: fakeFetch,
        repository: repo,
        buildId: 'build-v2',
        corpusVersion: 'corpus-synth-v1',
      },
    );

    assert.equal(results.length, 9);
    assert.equal(calledRooms.length, 9);
    for (const r of results) {
      assert.ok(r.isolated_room_id.startsWith('eval_replay_'));
      assert.equal(r.run.metadata.profile.value, profile);
      assert.equal(r.run.metadata.corpus_version.value, 'corpus-synth-v1');
      assert.equal(r.run.automated_checks.overall_mechanical_status, 'pass');
    }
  }
});

test('12F / AC08: replay-vs-baseline comparison detects mechanical regression from marked baseline run', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const caseItem = {
    id: 'case_mech_reg_001',
    title: 'Uji Regresi Mekanis Sumber Wajib',
    objective: 'Pastikan sumber wajib dan angka kalkulator tidak hilang saat replay',
    question: 'Hitung PBB sintetis berdasarkan Perda Sintetis 77/2099.',
    theme: 'PBB-P2',
    task_type: 'dual_scenario_simulation',
    origin: 'normal_chat',
    success_criteria: ['Menyebut Perda Sintetis 77/2099 dan total 1.250.000'],
    expected_sources: ['Perda Sintetis 77/2099'],
    expected_calculator: { total: '1.250.000' },
    requires_partial_disclosure: false,
    tags: ['PBB-P2'],
    curation: { collections: [], approval_history: [] },
    revision: 1,
    created_at: '2026-12-17T08:00:00.000Z',
    updated_at: '2026-12-17T08:00:00.000Z',
    schema_version: '1.0.0',
  };

  // Real marked baseline run (normal_chat_marked) with automated_checks attached via ensureRunAutomatedChecks
  const marked = captureMod.buildRunFromMarkedTurn({
    caseId: caseItem.id,
    runNumber: 1,
    roomId: 'room_user_1',
    assistantMessage: {
      id: 'msg_a1',
      role: 'assistant',
      content: 'Berdasarkan Perda Sintetis 77/2099 [1], total tagihan adalah Rp1.250.000.',
      references: [{ citation_number: 1, document_name: 'Perda Sintetis 77/2099', article: 'Pasal 12', page: 14 }],
      model_used: 'gemma-4-e4b-local',
    },
    pairedUserMessage: { id: 'msg_u1', role: 'user', content: caseItem.question },
    metadataOverrides: {
      profile: { value: 'original', provenance: 'runtime' },
      build_id: { value: 'build-a', provenance: 'user_input' },
      corpus_version: { value: 'corpus-v1', provenance: 'user_input' },
    },
  });
  assert.equal(marked.ok, true);
  const baselineRun = replay.ensureRunAutomatedChecks(caseItem, marked.run);
  assert.equal(baselineRun.automated_checks.overall_mechanical_status, 'pass');

  await repo.saveCase(caseItem);
  await repo.saveRun(baselineRun);

  // Replay returns a regressed answer missing expected source and with wrong calculator number
  const regressedFetch = async () =>
    mockStreamResponse([
      {
        type: 'done',
        answer: 'Total tagihan sekitar Rp999.000 tanpa rujukan.',
        references: [],
        model_used: 'gemma-4-e4b-local',
        timings: { first_token_ms: 250, total_ms: 900 },
        evaluation_trace: {
          schema_version: '1.0.0',
          capture_mode: 'explicit_opt_in',
          retrieved_hits: [],
          model_context_evidence: [],
          final_citations: [],
          marker_mapping: [],
          incomplete_mapping: false,
          truncated: false,
          max_hits_limit: 24,
          max_bytes_limit: 131072,
          trace_bytes: 128,
          profile: 'original',
        },
      },
    ]);

  const replayRes = await replay.replayCaseViaActualChat(caseItem, baselineRun, {
    apiFetchImpl: regressedFetch,
    repository: repo,
    buildId: 'build-b',
    corpusVersion: 'corpus-v1',
  });

  assert.equal(replayRes.run.automated_checks.overall_mechanical_status, 'fail');

  const analysis = cmpMod.compareRuns(baselineRun, replayRes.run, [], []);
  assert.equal(analysis.comparability.comparable, true);
  assert.equal(analysis.is_regression, true);
  assert.ok(analysis.regression_reasons.length >= 1);
  assert.equal(analysis.citation_number_diff.numbers_changed, true);
});

test('13E / AC7: replay never copies baseline app_version, build_id, or corpus_version when omitted and marks manual inputs as user_input', async () => {
  const scenario = createSyntheticCaseScenario();
  const baselineRun = {
    ...scenario.runs[0],
    metadata: {
      ...scenario.runs[0].metadata,
      app_version: { value: 'v2.0.0-baseline', provenance: 'user_input' },
      build_id: { value: 'build-baseline-99', provenance: 'user_input' },
      corpus_version: { value: 'corpus-baseline-99', provenance: 'user_input' },
    },
  };

  const persisted = [];
  const fakeFetch = async () =>
    mockStreamResponse([
      {
        type: 'done',
        answer: 'Jawaban uji ulang bersih.',
        references: [],
        model_used: 'gemma-4-e4b-local',
        timings: { first_token_ms: 150, total_ms: 600 },
      },
    ]);

  const resUnknown = await replay.replayCaseViaActualChat(scenario.caseItem, baselineRun, {
    apiFetchImpl: fakeFetch,
    persistRun: async (run) => {
      persisted.push(run);
      return run;
    },
  });
  assert.equal(persisted.length, 1);
  assert.deepEqual(resUnknown.run.metadata.app_version, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(resUnknown.run.metadata.build_id, { value: 'unknown', provenance: 'unknown' });
  assert.deepEqual(resUnknown.run.metadata.corpus_version, { value: 'unknown', provenance: 'unknown' });

  const resManual = await replay.replayCaseViaActualChat(scenario.caseItem, baselineRun, {
    apiFetchImpl: fakeFetch,
    appVersion: 'v2.1.0-rc.1',
    buildId: 'build-manual-2',
    corpusVersion: 'corpus-manual-2',
  });
  assert.deepEqual(resManual.run.metadata.app_version, { value: 'v2.1.0-rc.1', provenance: 'user_input' });
  assert.deepEqual(resManual.run.metadata.build_id, { value: 'build-manual-2', provenance: 'user_input' });
  assert.deepEqual(resManual.run.metadata.corpus_version, { value: 'corpus-manual-2', provenance: 'user_input' });
});
