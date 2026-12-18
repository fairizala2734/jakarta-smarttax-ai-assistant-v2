'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const repoMod = loadFrontendTs('lib/qualityRepository.ts');
const capture = loadFrontendTs('lib/qualityCapture.ts');

test('12C / AC01: developer and supervisor narratives are stored verbatim without requiring numeric scores', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await repo.saveCase(scenario.caseItem);
  await repo.saveRun(scenario.runs[0]);
  await repo.saveRun(scenario.runs[1]);

  const devFb = {
    ...scenario.feedbacks[0],
    original_narrative: 'Narasi asli pengembang: tabel lampiran memuat syarat yang terlewat.',
    optional_score: null,
  };
  const supFb = {
    ...scenario.feedbacks[1],
    original_narrative: 'Narasi asli atasan: perlu dijelaskan syarat administratif agar tidak menyesatkan.',
    optional_score: null,
  };

  await repo.addFeedback(devFb);
  await repo.addFeedback(supFb);

  const list = await repo.listFeedbacks({ caseId: scenario.caseItem.id });
  assert.equal(list.length, 2);
  assert.equal(list[0].author_role, 'developer');
  assert.equal(list[0].optional_score, null);
  assert.equal(list[0].original_narrative, devFb.original_narrative);
  assert.equal(list[1].author_role, 'supervisor');
  assert.equal(list[1].optional_score, null);
  assert.equal(list[1].original_narrative, supFb.original_narrative);
});

test('12C: AI-interpreted category proposals stay separate from original narrative and support user correction via revision', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await repo.saveCase(scenario.caseItem);
  await repo.saveRun(scenario.runs[1]);

  const v1 = scenario.feedbacks[0];
  await repo.addFeedback(v1);

  const v2 = {
    ...v1,
    id: 'fb_dev_1_v2',
    version: 2,
    supersedes_feedback_id: v1.id,
    ai_interpreted_categories: [
      {
        id: 'cat_1',
        category: 'condition_omission',
        stage: 'synthesis',
        status: 'corrected',
        corrected_category: 'table_narrative_conflict',
        corrected_at: '2026-12-17T09:25:00.000Z',
      },
    ],
  };
  await repo.addFeedback(v2);

  const all = await repo.listFeedbacks({ runId: scenario.runs[1].id });
  assert.equal(all.length, 2);
  // Original narrative remains byte-for-byte identical across revisions
  assert.equal(all[0].original_narrative, all[1].original_narrative);
  assert.equal(all[1].ai_interpreted_categories[0].status, 'corrected');
  assert.equal(all[1].ai_interpreted_categories[0].corrected_category, 'table_narrative_conflict');
});

test('12C / AC03: arming then canceling capture creates no case and does not alter normal turns', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));

  let arm = capture.createCaptureArmState();
  arm = capture.armNextCapture(arm, { roomId: 'room_1' });
  assert.equal(arm.armed, true);

  arm = capture.disarmCapture(arm);
  assert.equal(arm.armed, false);

  const consumed = capture.consumeArmedCapture(arm, { roomId: 'room_1', turnKey: 'room_1:m1' });
  assert.equal(consumed.should_capture, false);
  assert.equal((await repo.listCases()).length, 0);
});
