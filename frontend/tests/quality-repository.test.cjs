'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadFrontendTs, createSyntheticCaseScenario } = require('./quality-fixtures.cjs');

const repoMod = loadFrontendTs('lib/qualityRepository.ts');

test('12B / AC02: retains 31+ runs without auto-eviction and survives simulated reload', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repoA = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(backing),
    'dev-local',
    'ws-synth',
  );
  const scenario = createSyntheticCaseScenario();
  await repoA.saveCase(scenario.caseItem);

  for (let i = 1; i <= 31; i++) {
    await repoA.saveRun({
      ...scenario.runs[0],
      id: `run_synth_31_${i}`,
      run_number: i,
    });
  }

  // Simulate full browser reload with a brand-new repository instance reading serialized backing
  const repoAfterReload = new repoMod.QualityRepository(
    repoMod.createMemoryQualityStorageAdapter(backing),
    'dev-local',
    'ws-synth',
  );
  const runs = await repoAfterReload.listRuns(scenario.caseItem.id);
  assert.equal(runs.length, 31);
  assert.equal(runs[0].id, 'run_synth_31_1');
  assert.equal(runs[30].id, 'run_synth_31_31');
});

test('12B / AC02: backup export, restore preview, and transactional restore work cleanly', async () => {
  const backing1 = repoMod.createSharedMemoryBacking();
  const repo1 = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing1));
  const scenario = createSyntheticCaseScenario();

  await repo1.saveCase(scenario.caseItem);
  for (const r of scenario.runs) await repo1.saveRun(r);
  for (const a of scenario.assessments) await repo1.addAssessment(a);
  for (const f of scenario.feedbacks) await repo1.addFeedback(f);
  for (const c of scenario.corrections) await repo1.addCorrection(c);

  const backup = await repo1.exportBackup();
  assert.equal(backup.bundle_type, 'jst_quality_backup');

  // Restore into a fresh empty repository
  const backing2 = repoMod.createSharedMemoryBacking();
  const repo2 = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing2));
  const preview = await repo2.previewRestore(JSON.stringify(backup));
  assert.equal(preview.valid, true);
  assert.equal(preview.counts.cases.new_items, 1);
  assert.equal(preview.counts.runs.new_items, 2);
  assert.equal(preview.counts.assessments.new_items, 6);
  assert.equal(preview.counts.feedbacks.new_items, 2);

  const applied = await repo2.applyRestore(JSON.stringify(backup), { mode: 'merge_safe' });
  assert.equal(applied.applied, true);
  const restoredSnap = await repo2.syncVersion();
  assert.equal((await repo2.listRuns()).length, 2);
  assert.equal(restoredSnap.assessments.length, 6);
  assert.equal(restoredSnap.feedbacks.length, 2);
});

test('12B / AC02: rejects duplicate ID with different content and prevents silent two-tab overwrite', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const tab1 = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const tab2 = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await tab1.saveCase(scenario.caseItem);
  await tab2.syncVersion();

  // Duplicate ID with different content must throw QualityConflictError
  await assert.rejects(
    () =>
      tab1.saveCase({
        ...scenario.caseItem,
        title: 'Judul Berbeda Dengan ID Sama',
      }),
    (err) => err.name === 'QualityConflictError' && err.reason === 'id_content_conflict',
  );

  // Tab 1 writes a run -> advances version_token
  await tab1.saveRun(scenario.runs[0]);

  // Tab 2 still holds stale version_token -> concurrent write must be blocked
  await assert.rejects(
    () => tab2.saveRun(scenario.runs[1]),
    (err) => err.name === 'QualityConflictError' && err.reason === 'concurrent_tab_write',
  );

  // After syncing, Tab 2 can save safely without losing Tab 1's run
  await tab2.syncVersion();
  await tab2.saveRun(scenario.runs[1]);
  assert.equal((await tab1.listRuns()).length, 2);
});

test('12B / AC02: quota failure preserves existing data and canceled deletion keeps case intact', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await repo.saveCase(scenario.caseItem);
  await repo.saveRun(scenario.runs[0]);

  // Simulate browser quota failure
  backing.failNextWriteWithQuota = true;
  await assert.rejects(
    () => repo.saveRun(scenario.runs[1]),
    (err) => err.name === 'QualityQuotaError',
  );

  // Existing data must remain completely intact
  assert.equal((await repo.listCases()).length, 1);
  assert.equal((await repo.listRuns()).length, 1);

  // Unconfirmed deletion must cancel without deleting anything
  const cancelRes = await repo.deleteCase(scenario.caseItem.id, { confirmed: false });
  assert.equal(cancelRes.deleted, false);
  assert.equal((await repo.listCases()).length, 1);

  // Confirmed deletion removes case and its child records cleanly
  const delRes = await repo.deleteCase(scenario.caseItem.id, { confirmed: true });
  assert.equal(delRes.deleted, true);
  assert.equal((await repo.listCases()).length, 0);
  assert.equal((await repo.listRuns()).length, 0);
});

test('12B / AC02: replace_confirmed rejects orphan partial bundles, requires second confirmation, and returns auto_backup', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  await repo.saveCase(scenario.caseItem);
  await repo.saveRun(scenario.runs[0]);

  // 1. Partial bundle referencing an existing case NOT inside the bundle itself -> replace_valid MUST be false
  const partialBundle = {
    bundle_type: 'jst_quality_backup',
    schema_version: '1.0.0',
    rubric_version: '1.0.0',
    exported_at: '2026-12-17T10:00:00.000Z',
    workspace_key: 'default',
    user_key: 'local-user',
    cases: [],
    runs: [scenario.runs[1]], // references scenario.caseItem.id which is missing from partialBundle.cases
    assessments: [],
    feedbacks: [],
    corrections: [],
    comparisons: [],
  };

  const partialPreview = await repo.previewRestore(partialBundle);
  assert.equal(partialPreview.valid, true); // valid for merge_safe because current workspace has the case
  assert.equal(partialPreview.replace_valid, false); // MUST be invalid for replace_confirmed!
  assert.ok(partialPreview.replace_errors.length > 0);

  await assert.rejects(
    () =>
      repo.applyRestore(partialBundle, {
        mode: 'replace_confirmed',
        confirmed: true,
        secondConfirmation: true,
      }),
    (err) => err.name === 'QualityValidationError',
  );

  // 2. Self-contained replacement bundle with different case
  const replacementCase = {
    ...scenario.caseItem,
    id: 'case_replacement_001',
    title: 'Kasus Pengganti Mandiri',
  };
  const replacementRun = {
    ...scenario.runs[0],
    id: 'run_replacement_001',
    case_id: replacementCase.id,
  };
  const selfContainedBundle = {
    bundle_type: 'jst_quality_backup',
    schema_version: '1.0.0',
    rubric_version: '1.0.0',
    exported_at: '2026-12-17T11:00:00.000Z',
    workspace_key: 'default',
    user_key: 'local-user',
    cases: [replacementCase],
    runs: [replacementRun],
    assessments: [],
    feedbacks: [],
    corrections: [],
    comparisons: [],
  };

  // Single confirmation without secondConfirmation must NOT apply
  const notApplied = await repo.applyRestore(selfContainedBundle, {
    mode: 'replace_confirmed',
    confirmed: true,
  });
  assert.equal(notApplied.applied, false);
  assert.equal((await repo.listCases())[0].id, scenario.caseItem.id);

  // Full double confirmation applies and returns automatic pre-replace backup of previous data
  const replaced = await repo.applyRestore(selfContainedBundle, {
    mode: 'replace_confirmed',
    confirmed: true,
    secondConfirmation: true,
  });
  assert.equal(replaced.applied, true);
  assert.ok(replaced.auto_backup);
  assert.equal(replaced.auto_backup.cases.length, 1);
  assert.equal(replaced.auto_backup.cases[0].id, scenario.caseItem.id);
  assert.equal((await repo.listCases())[0].id, 'case_replacement_001');
});

test('12B / AC02: merge_safe restore rejects conflicting IDs and atomic save leaves zero orphans on quota failure', async () => {
  const backing = repoMod.createSharedMemoryBacking();
  const repo = new repoMod.QualityRepository(repoMod.createMemoryQualityStorageAdapter(backing));
  const scenario = createSyntheticCaseScenario();

  const fbRun = scenario.runs.find((r) => r.id === scenario.feedbacks[0].run_id) || scenario.runs[0];

  // Atomic save failure under quota leaves 0 cases, 0 runs, 0 feedbacks
  backing.failNextWriteWithQuota = true;
  await assert.rejects(
    () =>
      repo.saveMarkedEvaluationAtomic({
        newCase: scenario.caseItem,
        run: fbRun,
        feedback: scenario.feedbacks[0],
      }),
    (err) => err.name === 'QualityQuotaError',
  );
  assert.equal((await repo.listCases()).length, 0);
  assert.equal((await repo.listRuns()).length, 0);
  assert.equal((await repo.syncVersion()).feedbacks.length, 0);

  // Successful atomic save commits all 3 entities together
  await repo.saveMarkedEvaluationAtomic({
    newCase: scenario.caseItem,
    run: fbRun,
    feedback: scenario.feedbacks[0],
  });
  assert.equal((await repo.listCases()).length, 1);
  assert.equal((await repo.listRuns()).length, 1);
  assert.equal((await repo.syncVersion()).feedbacks.length, 1);

  // merge_safe conflict when incoming bundle has same case ID with modified title
  const conflictingBundle = {
    bundle_type: 'jst_quality_backup',
    schema_version: '1.0.0',
    rubric_version: '1.0.0',
    exported_at: '2026-12-17T12:00:00.000Z',
    workspace_key: 'default',
    user_key: 'local-user',
    cases: [{ ...scenario.caseItem, title: 'Konflik Judul Restore' }],
    runs: [],
    assessments: [],
    feedbacks: [],
    corrections: [],
    comparisons: [],
  };
  await assert.rejects(
    () => repo.applyRestore(conflictingBundle, { mode: 'merge_safe' }),
    (err) => err.name === 'QualityConflictError',
  );
});
