'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeModule = require('node:module');

let tsCompiler = null;
try {
  tsCompiler = require('typescript');
} catch {
  tsCompiler = null;
}

/**
 * Minimal ESM-to-CJS rewriter used only when `typescript` is not installed
 * in local node_modules (e.g., offline worktree without npm ci).
 * Relies on Node's built-in `module.stripTypeScriptTypes` first.
 */
function stripAndConvertToCjs(source, filename) {
  let code = nodeModule.stripTypeScriptTypes(source, { mode: 'strip' });

  // Remove empty type-only imports that became `import  from '...'`
  code = code.replace(/^\s*import\s+from\s+['"][^'"]+['"]\s*;?\s*$/gm, '');

  // `import * as ns from 'mod'`
  code = code.replace(
    /^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    'const $1 = require("$2");'
  );

  // `import def, { a, b as c } from 'mod'`
  code = code.replace(
    /^\s*import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_, def, named, mod) => {
      const bindings = named
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const __imp_${def} = require("${mod}"); const ${def} = __imp_${def}.default || __imp_${def}; const { ${bindings} } = __imp_${def};`;
    }
  );

  // `import { a, b as c } from 'mod'`
  code = code.replace(
    /^\s*import\s+\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_, named, mod) => {
      const bindings = named
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${bindings} } = require("${mod}");`;
    }
  );

  // `import def from 'mod'`
  code = code.replace(
    /^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    'const __imp_$1 = require("$2"); const $1 = __imp_$1.default || __imp_$1;'
  );

  const exportedNames = [];

  // `export async function foo(` / `export function foo(`
  code = code.replace(
    /^\s*export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    (_, asyncKw, name) => {
      exportedNames.push(name);
      return `${asyncKw || ''}function ${name}`;
    }
  );

  // `export class Foo`
  code = code.replace(
    /^\s*export\s+class\s+([A-Za-z_$][\w$]*)/gm,
    (_, name) => {
      exportedNames.push(name);
      return `class ${name}`;
    }
  );

  // `export const|let|var foo`
  code = code.replace(
    /^\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_, decl, name) => {
      exportedNames.push(name);
      return `${decl} ${name}`;
    }
  );

  // `export default ...`
  code = code.replace(/^\s*export\s+default\s+/gm, 'exports.default = ');

  // `export { a, b as c }`
  code = code.replace(/^\s*export\s+\{([\s\S]*?)\}\s*;?/gm, (_, inner) => {
    return inner
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item) => {
        const parts = item.split(/\s+as\s+/);
        const local = parts[0].trim();
        const ext = (parts[1] || parts[0]).trim();
        return `exports.${ext} = ${local};`;
      })
      .join('\n');
  });

  if (exportedNames.length > 0) {
    code +=
      '\n' +
      exportedNames.map((n) => `exports.${n} = ${n};`).join('\n') +
      '\n';
  }

  return code;
}

const moduleCache = new Map();

/**
 * Loads a TypeScript file under `frontend/src/` cleanly in Node tests,
 * whether or not `typescript` is installed in `node_modules`.
 */
function loadFrontendTs(relFromSrc, mocks = {}, extraGlobals = {}) {
  const srcRoot = path.join(__dirname, '..', 'src');
  const fullPath = path.resolve(srcRoot, relFromSrc.endsWith('.ts') ? relFromSrc : `${relFromSrc}.ts`);
  const useCache = Object.keys(mocks).length === 0 && Object.keys(extraGlobals).length === 0;
  if (useCache && moduleCache.has(fullPath)) {
    return moduleCache.get(fullPath);
  }

  const raw = fs.readFileSync(fullPath, 'utf8');
  const code = tsCompiler
    ? tsCompiler.transpileModule(raw, {
        compilerOptions: {
          module: tsCompiler.ModuleKind.CommonJS,
          target: tsCompiler.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: fullPath,
      }).outputText
    : stripAndConvertToCjs(raw, fullPath);

  const dir = path.dirname(fullPath);
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(mocks, specifier)) {
      return mocks[specifier];
    }
    if (specifier.startsWith('@/')) {
      const sub = specifier.slice(2);
      return loadFrontendTs(sub, mocks, extraGlobals);
    }
    if (specifier.startsWith('.')) {
      const resolved = path.resolve(dir, specifier);
      const rel = path.relative(srcRoot, resolved).replace(/\\/g, '/');
      return loadFrontendTs(rel, mocks, extraGlobals);
    }
    return require(specifier);
  };

  const mod = { exports: {} };
  const globalEntries = Object.entries(extraGlobals);
  const paramNames = ['module', 'exports', 'require', ...globalEntries.map(([k]) => k)];
  const paramValues = [mod, mod.exports, localRequire, ...globalEntries.map(([, v]) => v)];
  const wrapped = `(function(${paramNames.join(', ')}) {\n${code}\n})`;
  const fn = vm.runInThisContext(wrapped, { filename: fullPath });
  fn(...paramValues);
  if (useCache) {
    moduleCache.set(fullPath, mod.exports);
  }
  return mod.exports;
}

/**
 * Builds a complete synthetic demonstration dataset matching Objective & AC01:
 * - 1 synthetic case
 * - 2 runs (run 1 baseline, run 2 candidate)
 * - 3 AI assessments per run (Antigravity, Codex, ChatGPT Web = 6 total)
 * - 2 human narratives without numeric scores (Developer + Supervisor)
 * - 1 verified correction approved by user
 */
function createSyntheticCaseScenario() {
  const caseItem = {
    id: 'case_synth_001',
    title: 'Simulasi Tarif dan Pembebasan Objek Sintetis 2099',
    objective: 'Memastikan jawaban mencantumkan tarif, syarat pembebasan, dan sitasi akurat tanpa konflik tabel–narasi.',
    question: 'Berapa tarif pajak bangunan hunian dan syarat pembebasan berdasarkan Peraturan Daerah Sintetis Nomor 77 Tahun 2099?',
    theme: 'PBB-P2',
    task_type: 'factual_lookup',
    origin: 'planned_test',
    success_criteria: [
      'Menyebutkan tarif sesuai Pasal 12 ayat (1) pada sumber sintetis.',
      'Menjelaskan syarat pembebasan secara utuh termasuk pengecualian.',
      'Sitasi [1] dan [2] cocok dengan Panel Sumber.',
    ],
    expected_sources: ['Perda Sintetis 77/2099'],
    expected_calculator: null,
    requires_partial_disclosure: false,
    tags: ['tarif', 'sintetis', 'ac01'],
    curation: {
      collections: ['regression_suite'],
      reference_run_id: null,
      preference_pair: null,
      approval_history: [],
    },
    revision: 1,
    created_at: '2026-12-17T08:00:00.000Z',
    updated_at: '2026-12-17T08:00:00.000Z',
    schema_version: '1.0.0',
  };

  const baseSources = [
    {
      citation_number: 1,
      document_id: 'doc_synth_77_2099',
      title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
      regulation_ref: 'Perda Sintetis 77/2099',
      article: 'Pasal 12 ayat (1)',
      page: 14,
      source_format: 'km_zip',
      portal_label: 'Portal Regulasi Sintetis',
      source_url: 'https://regulasi.example.test/perda-77-2099',
      revision: 'rev-1',
      snippet: 'Tarif pajak hunian ditetapkan sebesar 0,25% dengan pembebasan untuk nilai di bawah ambang batas tertentu.',
      is_internal: false,
    },
    {
      citation_number: 2,
      document_id: 'doc_synth_77_2099',
      title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
      regulation_ref: 'Perda Sintetis 77/2099',
      article: 'Lampiran Tabel II',
      page: 29,
      source_format: 'km_zip',
      portal_label: 'Portal Regulasi Sintetis',
      source_url: 'https://regulasi.example.test/perda-77-2099',
      revision: 'rev-1',
      snippet: 'Tabel klasifikasi pengecualian berlaku apabila pemohon memenuhi syarat administratif.',
      is_internal: false,
    },
  ];

  const run1 = {
    id: 'run_synth_001_r1',
    case_id: caseItem.id,
    run_number: 1,
    origin: 'explicit_capture',
    request_id: 'req_synth_101',
    turn_id: 'turn_synth_101',
    room_id: 'room_synth_eval_1',
    terminal_status: 'done',
    exact_question: caseItem.question,
    selected_context: [],
    final_answer:
      'Tarif pajak hunian adalah 0,25% sesuai Pasal 12 ayat (1) [1]. Pembebasan diberikan bagi objek di bawah ambang batas dengan syarat administratif pada Lampiran Tabel II [2].',
    sources: baseSources,
    evaluation_trace: {
      schema_version: '1.0.0',
      capture_mode: 'explicit_opt_in',
      retrieved_hits: [
        {
          evidence_id: 'ev_1',
          chunk_id: 'chk_101',
          document_id: 'doc_synth_77_2099',
          rank: 1,
          score: 0.91,
          rerank_score: 0.94,
          title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
          article: 'Pasal 12 ayat (1)',
          page: 14,
          snippet: 'Tarif pajak hunian ditetapkan sebesar 0,25%.',
        },
        {
          evidence_id: 'ev_2',
          chunk_id: 'chk_102',
          document_id: 'doc_synth_77_2099',
          rank: 2,
          score: 0.85,
          rerank_score: 0.88,
          title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
          article: 'Lampiran Tabel II',
          page: 29,
          snippet: 'Syarat administratif pengecualian.',
        },
      ],
      model_context_evidence: [
        {
          evidence_id: 'ev_1',
          chunk_id: 'chk_101',
          document_id: 'doc_synth_77_2099',
          rank: 1,
          title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
          article: 'Pasal 12 ayat (1)',
          page: 14,
        },
        {
          evidence_id: 'ev_2',
          chunk_id: 'chk_102',
          document_id: 'doc_synth_77_2099',
          rank: 2,
          title: 'Peraturan Daerah Sintetis Nomor 77 Tahun 2099',
          article: 'Lampiran Tabel II',
          page: 29,
        },
      ],
      final_citations: baseSources,
      marker_mapping: [
        { prompt_marker: 1, answer_marker: 1, evidence_id: 'ev_1', document_id: 'doc_synth_77_2099', complete: true },
        { prompt_marker: 2, answer_marker: 2, evidence_id: 'ev_2', document_id: 'doc_synth_77_2099', complete: true },
      ],
      incomplete_mapping: false,
      truncated: false,
      truncation_reason: null,
      max_hits_limit: 24,
      max_bytes_limit: 131072,
      trace_bytes: 1420,
      hit_set_hash: 'hash_synth_r1',
      profile: 'original',
      model: 'gemma-4-e4b-local',
      mode: 'passage_rag',
      route: 'passage_rag',
    },
    evidence_completeness: 'complete',
    metadata: {
      profile: { value: 'original', provenance: 'runtime' },
      model: { value: 'gemma-4-e4b-local', provenance: 'runtime' },
      build_id: { value: 'build-2026.12.17-a', provenance: 'user_input' },
      corpus_version: { value: 'corpus-synth-v1', provenance: 'user_input' },
      hit_set_hash: { value: 'hash_synth_r1', provenance: 'runtime' },
      mode: { value: 'passage_rag', provenance: 'runtime' },
      route: { value: 'passage_rag', provenance: 'runtime' },
      started_at: { value: '2026-12-17T08:05:00.000Z', provenance: 'runtime' },
      completed_at: { value: '2026-12-17T08:05:02.100Z', provenance: 'runtime' },
      ttft_ms: { value: 420, provenance: 'runtime' },
      total_ms: { value: 2100, provenance: 'runtime' },
    },
    automated_checks: {
      checked_at: '2026-12-17T08:05:02.200Z',
      overall_mechanical_status: 'pass',
      awaiting_evaluator_assessment: false,
      checks: [
        { key: 'expected_sources', label: 'Sumber diharapkan', status: 'pass', mandatory: true, details: 'Perda Sintetis 77/2099 ditemukan.' },
        { key: 'marker_panel_consistency', label: 'Konsistensi marker', status: 'pass', mandatory: true, details: 'Marker [1],[2] cocok dengan Panel Sumber.' },
      ],
    },
    created_at: '2026-12-17T08:05:02.100Z',
    schema_version: '1.0.0',
    rubric_version: '1.0.0',
  };

  const run2 = {
    ...run1,
    id: 'run_synth_001_r2',
    run_number: 2,
    request_id: 'req_synth_102',
    turn_id: 'turn_synth_102',
    final_answer:
      'Tarif pajak hunian adalah 0,25% sesuai Pasal 12 ayat (1) [1]. Pembebasan berlaku untuk semua objek tanpa syarat tambahan [2].',
    metadata: {
      ...run1.metadata,
      build_id: { value: 'build-2026.12.17-b', provenance: 'user_input' },
      started_at: { value: '2026-12-17T09:00:00.000Z', provenance: 'runtime' },
      completed_at: { value: '2026-12-17T09:00:01.950Z', provenance: 'runtime' },
      ttft_ms: { value: 390, provenance: 'runtime' },
      total_ms: { value: 1950, provenance: 'runtime' },
    },
    created_at: '2026-12-17T09:00:01.950Z',
  };

  const makeAssessment = (id, runId, evaluatorId, role, label, scores, verdict, findings = []) => ({
    id,
    case_id: caseItem.id,
    run_id: runId,
    evaluator_id: evaluatorId,
    evaluator_role: role,
    evaluator_label: label,
    version: 1,
    supersedes_assessment_id: null,
    rubric_version: '1.0.0',
    schema_version: '1.0.0',
    dimension_scores: scores,
    claim_findings: findings,
    measurable_metrics: { ttft_ms: 420, total_ms: 2100, citation_count: 2, marker_panel_consistent: true },
    verdict,
    pipeline_status: 'PASS',
    end_to_end_quality_status: verdict,
    blocked_by_incomplete_corpus: false,
    severity: findings.length > 0 ? findings[0].severity : 'NONE',
    root_cause_hypotheses: [],
    verified_diagnoses: [],
    summary: `Penilaian sintetis oleh ${label}`,
    import_source: evaluatorId === 'antigravity' ? 'manual_form' : 'json_import',
    created_at: '2026-12-17T09:10:00.000Z',
  });

  const goodScores = {
    intent_understanding: { score: 9, status: 'scored', rationale: 'Rute sesuai.', evidence_refs: ['ev_1'] },
    answer_relevance: { score: 9, status: 'scored', rationale: 'Langsung menjawab.', evidence_refs: ['ev_1'] },
    answer_correctness: { score: 9, status: 'scored', rationale: 'Tarif 0,25% cocok.', evidence_refs: ['Pasal 12 ayat (1)'] },
    answer_completeness: { score: 8, status: 'scored', rationale: 'Syarat disebut.', evidence_refs: ['Lampiran Tabel II'] },
    citation_accuracy: { score: 10, status: 'scored', rationale: 'Marker konsisten.', evidence_refs: ['[1]', '[2]'] },
  };

  const regressedScores = {
    intent_understanding: { score: 9, status: 'scored', rationale: 'Rute sesuai.', evidence_refs: ['ev_1'] },
    answer_relevance: { score: 8, status: 'scored', rationale: 'Menjawab topik.', evidence_refs: ['ev_1'] },
    answer_correctness: { score: 3, status: 'scored', rationale: 'Menghilangkan syarat administratif.', evidence_refs: ['Lampiran Tabel II'] },
    answer_completeness: { score: 4, status: 'scored', rationale: 'Syarat pengecualian hilang.', evidence_refs: ['Lampiran Tabel II'] },
    citation_accuracy: { score: 6, status: 'scored', rationale: 'Sitasi [2] tidak mendukung klaim tanpa syarat.', evidence_refs: ['[2]'] },
  };

  const regressedFinding = [
    {
      id: 'find_reg_1',
      claim_excerpt: 'Pembebasan berlaku untuk semua objek tanpa syarat tambahan [2].',
      conflict_type: 'condition_omission',
      severity: 'HIGH',
      verification_status: 'proven',
      evidence_location: 'Perda Sintetis 77/2099 Lampiran Tabel II hlm. 29',
      details: 'Sumber mensyaratkan ketentuan administratif, bukan tanpa syarat.',
    },
  ];

  const assessments = [
    makeAssessment('asmt_r1_agy', run1.id, 'antigravity', 'self_evaluator', 'Antigravity', goodScores, 'PASS'),
    makeAssessment('asmt_r1_cdx', run1.id, 'codex', 'independent_evaluator', 'Codex', goodScores, 'PASS'),
    makeAssessment('asmt_r1_gpt', run1.id, 'chatgpt_web', 'independent_evaluator', 'ChatGPT Web', goodScores, 'PASS WITH NOTES'),
    makeAssessment('asmt_r2_agy', run2.id, 'antigravity', 'self_evaluator', 'Antigravity', regressedScores, 'FAIL', regressedFinding),
    makeAssessment('asmt_r2_cdx', run2.id, 'codex', 'independent_evaluator', 'Codex', regressedScores, 'FAIL', regressedFinding),
    makeAssessment('asmt_r2_gpt', run2.id, 'chatgpt_web', 'independent_evaluator', 'ChatGPT Web', regressedScores, 'FAIL', regressedFinding),
  ];

  const feedbacks = [
    {
      id: 'fb_dev_1',
      case_id: caseItem.id,
      run_id: run2.id,
      author_role: 'developer',
      author_label: 'Pengembang Lokal',
      original_narrative: 'Pada putaran kedua syarat administratif pembebasan malah hilang, padahal di tabel lampiran jelas ada.',
      optional_score: null,
      ai_interpreted_categories: [
        { id: 'cat_1', category: 'condition_omission', stage: 'synthesis', status: 'proposed' },
      ],
      version: 1,
      supersedes_feedback_id: null,
      created_at: '2026-12-17T09:15:00.000Z',
      schema_version: '1.0.0',
    },
    {
      id: 'fb_sup_1',
      case_id: caseItem.id,
      run_id: run2.id,
      author_role: 'supervisor',
      author_label: 'Atasan Penguji',
      original_narrative: 'Kalau dijawab tanpa syarat nanti wajib pajak salah paham. Harus dijelaskan syarat administratifnya.',
      optional_score: null,
      ai_interpreted_categories: [],
      version: 1,
      supersedes_feedback_id: null,
      created_at: '2026-12-17T09:20:00.000Z',
      schema_version: '1.0.0',
    },
  ];

  const corrections = [
    {
      id: 'corr_1',
      case_id: caseItem.id,
      run_id: run2.id,
      assessment_id: 'asmt_r2_cdx',
      feedback_id: 'fb_sup_1',
      title: 'Wajib pertahankan syarat administratif Lampiran Tabel II',
      description: 'Jawaban acuan harus menyebutkan bahwa pembebasan memerlukan syarat administratif sesuai Lampiran Tabel II.',
      approved_by: 'Pengembang Lokal',
      approved_at: '2026-12-17T09:30:00.000Z',
      revoked_at: null,
      revoked_reason: null,
      source_evidence_checked: true,
      status: 'approved',
      version: 1,
      supersedes_correction_id: null,
      created_at: '2026-12-17T09:30:00.000Z',
      schema_version: '1.0.0',
    },
  ];

  return { caseItem, runs: [run1, run2], assessments, feedbacks, corrections };
}

/**
 * 9 synthetic task-type fixtures required by 12F (Step 4) & AC08.
 * Uses varied synthetic regulation numbers, years, and layouts — never real user data.
 */
function createTwelveFFixtures() {
  return [
    {
      id: 'fx_factual',
      task_type: 'factual_lookup',
      title: 'Pencarian fakta tarif dasar sintetis',
      question: 'Berapa tarif dasar pada Peraturan Sintetis 14 Tahun 2091 Pasal 5?',
      expected_sources: ['Peraturan Sintetis 14/2091'],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_cross_chapter',
      task_type: 'cross_chapter_summary',
      title: 'Ringkasan lintas BAB peraturan sintetis',
      question: 'Ringkas isi BAB I hingga BAB V Peraturan Sintetis 22 Tahun 2092.',
      expected_sources: ['Peraturan Sintetis 22/2092'],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_table_conflict',
      task_type: 'table_narrative_conflict',
      title: 'Pertentangan tabel dan narasi sintetis',
      question: 'Bandingkan persentase pada Pasal 8 dengan Tabel Lampiran III Keputusan Sintetis 31/2093.',
      expected_sources: ['Keputusan Sintetis 31/2093'],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_partial_source',
      task_type: 'partial_source',
      title: 'Sumber parsial wajib transparansi',
      question: 'Ringkas seluruh 12 BAB Instruksi Sintetis 45 Tahun 2094.',
      expected_sources: ['Instruksi Sintetis 45/2094'],
      requires_partial_disclosure: true,
    },
    {
      id: 'fx_missing_source',
      task_type: 'missing_source',
      title: 'Sumber tidak ditemukan di korpus',
      question: 'Apa isi Peraturan Sintetis 999 Tahun 2098 tentang Pajak Antariksa?',
      expected_sources: [],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_multi_turn',
      task_type: 'multi_turn',
      title: 'Tindak lanjut multi-turn sintetis',
      question: 'Lalu bagaimana pengecualiannya untuk bangunan sosial?',
      selected_context: [
        { role: 'user', content: 'Jelaskan ketentuan pengurangan pada Peraturan Sintetis 52/2095.' },
        { role: 'assistant', content: 'Peraturan Sintetis 52/2095 mengatur pengurangan hingga 50%.' },
      ],
      expected_sources: ['Peraturan Sintetis 52/2095'],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_dual_scenario',
      task_type: 'dual_scenario_simulation',
      title: 'Simulasi dua skenario kalkulator sintetis',
      question: 'Bandingkan simulasi pokok dan denda untuk NJOP sintetis Rp500.000.000 dan Rp1.500.000.000.',
      expected_sources: [],
      expected_calculator: { pokok: '1000000', denda: '20000', total: '1020000', unit: 'IDR' },
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_catalog',
      task_type: 'catalog',
      title: 'Katalog daftar peraturan sintetis',
      question: 'Tampilkan daftar peraturan sintetis tahun 2090 sampai 2096 yang tersedia.',
      expected_sources: ['Katalog Sintetis'],
      requires_partial_disclosure: false,
    },
    {
      id: 'fx_greeting',
      task_type: 'greeting',
      title: 'Sapaan singkat pengguna',
      question: 'Halo, selamat pagi.',
      expected_sources: [],
      requires_partial_disclosure: false,
    },
  ];
}

module.exports = {
  loadFrontendTs,
  createSyntheticCaseScenario,
  createTwelveFFixtures,
};
