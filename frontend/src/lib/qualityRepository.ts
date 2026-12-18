import {
  AiCategoryProposal,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  HumanFeedback,
  QUALITY_RUBRIC_VERSION,
  QUALITY_SCHEMA_VERSION,
  QualityWorkspaceBundle,
  RunComparisonRecord,
  VerifiedCorrection,
} from '../types/responseQuality';

export const QUALITY_DB_PREFIX = 'jst-response-quality-v1';
export const QUALITY_IDB_VERSION = 1;
export const QUALITY_STORAGE_WARNING =
  'Data Response Quality Lab disimpan secara lokal pada browser ini (origin & profil browser saat ini). ' +
  'Menghapus data situs, berpindah perangkat, atau kehabisan kuota browser dapat memengaruhi ketersediaan data. ' +
  'Penyimpanan browser tidak menyediakan enkripsi atau isolasi keamanan antarpengguna sistem operasi. Gunakan Cadangan JSON berkala.';

export class QualityConflictError extends Error {
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: 'id_content_conflict' | 'stale_revision' | 'concurrent_tab_write';

  constructor(
    message: string,
    entityType: string,
    entityId: string,
    reason: 'id_content_conflict' | 'stale_revision' | 'concurrent_tab_write',
  ) {
    super(message);
    this.name = 'QualityConflictError';
    this.entityType = entityType;
    this.entityId = entityId;
    this.reason = reason;
  }
}

export class QualityQuotaError extends Error {
  constructor(message = 'Kuota penyimpanan lokal penuh. Data lama tetap dipertahankan; ekspor cadangan atau hapus kasus uji yang tidak diperlukan.') {
    super(message);
    this.name = 'QualityQuotaError';
  }
}

export class QualityValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QualityValidationError';
  }
}

export interface QualityWorkspaceSnapshot {
  version_token: number;
  updated_at: string;
  cases: EvaluationCase[];
  runs: EvaluationRun[];
  assessments: EvaluatorAssessment[];
  feedbacks: HumanFeedback[];
  corrections: VerifiedCorrection[];
  comparisons: RunComparisonRecord[];
}

export interface QualityStorageAdapter {
  readonly kind: 'indexeddb' | 'memory';
  readSnapshot(): Promise<QualityWorkspaceSnapshot>;
  writeSnapshot(
    next: QualityWorkspaceSnapshot,
    expectedVersionToken: number,
  ): Promise<QualityWorkspaceSnapshot>;
}

function createEmptySnapshot(): QualityWorkspaceSnapshot {
  return {
    version_token: 0,
    updated_at: new Date().toISOString(),
    cases: [],
    runs: [],
    assessments: [],
    feedbacks: [],
    corrections: [],
    comparisons: [],
  };
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Memory backing store that can be shared across multiple repository instances
 * to test two-tab concurrency, reload persistence, and quota error resilience.
 */
export interface SharedMemoryBacking {
  serialized: string;
  failNextWriteWithQuota: boolean;
}

export function createSharedMemoryBacking(initial?: QualityWorkspaceSnapshot): SharedMemoryBacking {
  return {
    serialized: JSON.stringify(initial ?? createEmptySnapshot()),
    failNextWriteWithQuota: false,
  };
}

export function createMemoryQualityStorageAdapter(
  backing: SharedMemoryBacking = createSharedMemoryBacking(),
): QualityStorageAdapter & { backing: SharedMemoryBacking } {
  return {
    kind: 'memory',
    backing,
    async readSnapshot(): Promise<QualityWorkspaceSnapshot> {
      return JSON.parse(backing.serialized) as QualityWorkspaceSnapshot;
    },
    async writeSnapshot(
      next: QualityWorkspaceSnapshot,
      expectedVersionToken: number,
    ): Promise<QualityWorkspaceSnapshot> {
      const current = JSON.parse(backing.serialized) as QualityWorkspaceSnapshot;
      if (current.version_token !== expectedVersionToken) {
        throw new QualityConflictError(
          'Terdeteksi perubahan bersamaan dari tab atau sesi lain. Muat ulang data sebelum menyimpan agar perubahan tidak tertimpa.',
          'workspace',
          'snapshot',
          'concurrent_tab_write',
        );
      }
      if (backing.failNextWriteWithQuota) {
        backing.failNextWriteWithQuota = false;
        throw new QualityQuotaError();
      }
      const committed: QualityWorkspaceSnapshot = {
        ...deepClone(next),
        version_token: current.version_token + 1,
        updated_at: new Date().toISOString(),
      };
      backing.serialized = JSON.stringify(committed);
      return deepClone(committed);
    },
  };
}

/**
 * Browser IndexedDB adapter with explicit schema version, atomic readwrite
 * transaction, optimistic version token check, and user/workspace isolation.
 */
export function createIndexedDbQualityStorageAdapter(
  userKey = 'local-user',
  workspaceKey = 'default',
): QualityStorageAdapter {
  const safeUser = (userKey || 'local-user').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeWorkspace = (workspaceKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dbName = `${QUALITY_DB_PREFIX}__${safeUser}__${safeWorkspace}`;
  const storeName = 'workspace_state';
  const recordKey = 'singleton';

  const openDb = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB tidak tersedia pada lingkungan ini.'));
        return;
      }
      const req = indexedDB.open(dbName, QUALITY_IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Gagal membuka IndexedDB.'));
    });

  return {
    kind: 'indexeddb',
    async readSnapshot(): Promise<QualityWorkspaceSnapshot> {
      const db = await openDb();
      try {
        return await new Promise<QualityWorkspaceSnapshot>((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly');
          const store = tx.objectStore(storeName);
          const getReq = store.get(recordKey);
          getReq.onsuccess = () => {
            const val = getReq.result as QualityWorkspaceSnapshot | undefined;
            resolve(val ? deepClone(val) : createEmptySnapshot());
          };
          getReq.onerror = () => reject(getReq.error || new Error('Gagal membaca snapshot IndexedDB.'));
        });
      } finally {
        db.close();
      }
    },
    async writeSnapshot(
      next: QualityWorkspaceSnapshot,
      expectedVersionToken: number,
    ): Promise<QualityWorkspaceSnapshot> {
      const db = await openDb();
      try {
        return await new Promise<QualityWorkspaceSnapshot>((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const getReq = store.get(recordKey);
          let committedSnapshot: QualityWorkspaceSnapshot | null = null;

          getReq.onsuccess = () => {
            const existing = (getReq.result as QualityWorkspaceSnapshot | undefined) ?? createEmptySnapshot();
            if (existing.version_token !== expectedVersionToken) {
              tx.abort();
              reject(
                new QualityConflictError(
                  'Terdeteksi perubahan bersamaan dari tab lain. Muat ulang sebelum menyimpan.',
                  'workspace',
                  'snapshot',
                  'concurrent_tab_write',
                ),
              );
              return;
            }
            committedSnapshot = {
              ...deepClone(next),
              version_token: existing.version_token + 1,
              updated_at: new Date().toISOString(),
            };
            const putReq = store.put(committedSnapshot, recordKey);
            putReq.onerror = () => {
              const err = putReq.error;
              if (err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED')) {
                reject(new QualityQuotaError());
              } else {
                reject(err || new Error('Gagal menulis ke IndexedDB.'));
              }
            };
          };
          getReq.onerror = () => reject(getReq.error || new Error('Gagal membaca versi IndexedDB.'));

          tx.oncomplete = () => {
            resolve(deepClone(committedSnapshot!));
          };
          tx.onerror = () => {
            const err = tx.error;
            if (err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED')) {
              reject(new QualityQuotaError());
            } else {
              reject(err || new Error('Transaksi IndexedDB gagal.'));
            }
          };
          tx.onabort = () => {
            const err = tx.error;
            if (err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED')) {
              reject(new QualityQuotaError());
            }
          };
        });
      } finally {
        db.close();
      }
    },
  };
}

export interface RestorePreviewConflict {
  entity_type: 'case' | 'run' | 'assessment' | 'feedback' | 'correction' | 'comparison';
  id: string;
  reason: string;
}

export interface RestorePreviewResult {
  valid: boolean;
  errors: string[];
  /** Whether the bundle is self-contained and safe for replace_confirmed without leaving orphan relations. */
  replace_valid: boolean;
  replace_errors: string[];
  warnings: string[];
  counts: {
    cases: { incoming: number; new_items: number; identical: number; conflicts: number };
    runs: { incoming: number; new_items: number; identical: number; conflicts: number };
    assessments: { incoming: number; new_items: number; identical: number; conflicts: number };
    feedbacks: { incoming: number; new_items: number; identical: number; conflicts: number };
    corrections: { incoming: number; new_items: number; identical: number; conflicts: number };
    comparisons: { incoming: number; new_items: number; identical: number; conflicts: number };
  };
  conflicts: RestorePreviewConflict[];
  bundle?: QualityWorkspaceBundle;
}

export interface RestoreApplyResult {
  applied: boolean;
  mode: 'merge_safe' | 'replace_confirmed';
  added_count: number;
  skipped_identical_count: number;
  conflict_count: number;
  /** Automatic pre-replace backup snapshot created before replace_confirmed mutates the workspace. */
  auto_backup?: QualityWorkspaceBundle;
}

export class QualityRepository {
  private lastKnownVersionToken: number | null = null;
  private readonly adapter: QualityStorageAdapter;
  readonly userKey: string;
  readonly workspaceKey: string;

  constructor(
    adapter: QualityStorageAdapter,
    userKey = 'local-user',
    workspaceKey = 'default',
  ) {
    this.adapter = adapter;
    this.userKey = userKey;
    this.workspaceKey = workspaceKey;
  }

  getStorageInfo() {
    return {
      adapter_kind: this.adapter.kind,
      user_key: this.userKey,
      workspace_key: this.workspaceKey,
      warning: QUALITY_STORAGE_WARNING,
    };
  }

  async syncVersion(): Promise<QualityWorkspaceSnapshot> {
    const snap = await this.adapter.readSnapshot();
    this.lastKnownVersionToken = snap.version_token;
    return snap;
  }

  private async mutate<T>(
    updater: (snap: QualityWorkspaceSnapshot) => T,
    options?: { expectedVersionToken?: number },
  ): Promise<T> {
    const snap = await this.adapter.readSnapshot();
    const expectedToken =
      options?.expectedVersionToken !== undefined
        ? options.expectedVersionToken
        : this.lastKnownVersionToken !== null
          ? this.lastKnownVersionToken
          : snap.version_token;

    if (snap.version_token !== expectedToken) {
      throw new QualityConflictError(
        'Tab atau sesi lain telah memperbarui repositori. Muat ulang terlebih dahulu agar tidak terjadi penimpaan diam-diam.',
        'workspace',
        'snapshot',
        'concurrent_tab_write',
      );
    }

    const draft = deepClone(snap);
    const result = updater(draft);
    const committed = await this.adapter.writeSnapshot(draft, expectedToken);
    this.lastKnownVersionToken = committed.version_token;
    return result;
  }

  async listCases(): Promise<EvaluationCase[]> {
    const snap = await this.syncVersion();
    return snap.cases;
  }

  async getCase(caseId: string): Promise<EvaluationCase | null> {
    const snap = await this.syncVersion();
    return snap.cases.find((c) => c.id === caseId) ?? null;
  }

  async saveCase(
    caseItem: EvaluationCase,
    options?: { expectedRevision?: number; allowUpdate?: boolean },
  ): Promise<EvaluationCase> {
    if (!caseItem.id || !caseItem.question?.trim()) {
      throw new QualityValidationError('Kasus wajib memiliki id dan pertanyaan.');
    }
    return this.mutate((snap) => {
      const idx = snap.cases.findIndex((c) => c.id === caseItem.id);
      if (idx >= 0) {
        const existing = snap.cases[idx];
        if (!options?.allowUpdate) {
          if (canonicalJson(existing) === canonicalJson(caseItem)) {
            return existing;
          }
          throw new QualityConflictError(
            `Kasus dengan ID "${caseItem.id}" sudah ada dengan isi berbeda.`,
            'case',
            caseItem.id,
            'id_content_conflict',
          );
        }
        if (
          options.expectedRevision !== undefined &&
          existing.revision !== options.expectedRevision
        ) {
          throw new QualityConflictError(
            `Revisi kasus "${caseItem.id}" sudah berubah (diharapkan ${options.expectedRevision}, aktual ${existing.revision}).`,
            'case',
            caseItem.id,
            'stale_revision',
          );
        }
        const updated: EvaluationCase = {
          ...deepClone(caseItem),
          revision: existing.revision + 1,
          updated_at: new Date().toISOString(),
        };
        snap.cases[idx] = updated;
        return updated;
      }
      const created = deepClone(caseItem);
      snap.cases.push(created);
      return created;
    });
  }

  async deleteCase(
    caseId: string,
    options: { confirmed: boolean },
  ): Promise<{ deleted: boolean; reason?: string }> {
    if (!options || options.confirmed !== true) {
      return { deleted: false, reason: 'Penghapusan dibatalkan karena belum dikonfirmasi.' };
    }
    return this.mutate((snap) => {
      const exists = snap.cases.some((c) => c.id === caseId);
      if (!exists) return { deleted: false, reason: 'Kasus tidak ditemukan.' };
      snap.cases = snap.cases.filter((c) => c.id !== caseId);
      snap.runs = snap.runs.filter((r) => r.case_id !== caseId);
      snap.assessments = snap.assessments.filter((a) => a.case_id !== caseId);
      snap.feedbacks = snap.feedbacks.filter((f) => f.case_id !== caseId);
      snap.corrections = snap.corrections.filter((c) => c.case_id !== caseId);
      snap.comparisons = snap.comparisons.filter((c) => c.case_id !== caseId);
      return { deleted: true };
    });
  }

  async listRuns(caseId?: string): Promise<EvaluationRun[]> {
    const snap = await this.syncVersion();
    return caseId ? snap.runs.filter((r) => r.case_id === caseId) : snap.runs;
  }

  async getRun(runId: string): Promise<EvaluationRun | null> {
    const snap = await this.syncVersion();
    return snap.runs.find((r) => r.id === runId) ?? null;
  }

  async saveRun(run: EvaluationRun): Promise<EvaluationRun> {
    if (!run.id || !run.case_id) {
      throw new QualityValidationError('Putaran wajib memiliki id dan case_id.');
    }
    return this.mutate((snap) => {
      if (!snap.cases.some((c) => c.id === run.case_id)) {
        throw new QualityValidationError(`Kasus induk "${run.case_id}" tidak ditemukan.`);
      }
      const existing = snap.runs.find((r) => r.id === run.id);
      if (existing) {
        if (canonicalJson(existing) === canonicalJson(run)) {
          return existing;
        }
        throw new QualityConflictError(
          `Putaran dengan ID "${run.id}" sudah ada dengan isi berbeda.`,
          'run',
          run.id,
          'id_content_conflict',
        );
      }
      const created = deepClone(run);
      // No 30-run eviction: every run is preserved permanently until user explicitly deletes it.
      snap.runs.push(created);
      return created;
    });
  }

  async listAssessments(filter?: { caseId?: string; runId?: string }): Promise<EvaluatorAssessment[]> {
    const snap = await this.syncVersion();
    return snap.assessments.filter((a) => {
      if (filter?.caseId && a.case_id !== filter.caseId) return false;
      if (filter?.runId && a.run_id !== filter.runId) return false;
      return true;
    });
  }

  async addAssessment(assessment: EvaluatorAssessment): Promise<EvaluatorAssessment> {
    if (!assessment.id || !assessment.case_id || !assessment.run_id) {
      throw new QualityValidationError('Penilaian wajib memiliki id, case_id, dan run_id.');
    }
    return this.mutate((snap) => {
      if (!snap.runs.some((r) => r.id === assessment.run_id && r.case_id === assessment.case_id)) {
        throw new QualityValidationError(
          `Putaran "${assessment.run_id}" untuk kasus "${assessment.case_id}" tidak ditemukan.`,
        );
      }
      const existing = snap.assessments.find((a) => a.id === assessment.id);
      if (existing) {
        if (canonicalJson(existing) === canonicalJson(assessment)) return existing;
        throw new QualityConflictError(
          `Penilaian dengan ID "${assessment.id}" sudah ada dengan isi berbeda.`,
          'assessment',
          assessment.id,
          'id_content_conflict',
        );
      }
      const created = deepClone(assessment);
      snap.assessments.push(created);
      return created;
    });
  }

  async listFeedbacks(filter?: { caseId?: string; runId?: string }): Promise<HumanFeedback[]> {
    const snap = await this.syncVersion();
    return snap.feedbacks.filter((f) => {
      if (filter?.caseId && f.case_id !== filter.caseId) return false;
      if (filter?.runId && f.run_id !== filter.runId) return false;
      return true;
    });
  }

  async addFeedback(feedback: HumanFeedback): Promise<HumanFeedback> {
    if (!feedback.id || !feedback.case_id || !feedback.run_id) {
      throw new QualityValidationError('Masukan manusia wajib memiliki id, case_id, dan run_id.');
    }
    if (!feedback.original_narrative || !feedback.original_narrative.trim()) {
      throw new QualityValidationError('Narasi asli masukan tidak boleh kosong.');
    }
    return this.mutate((snap) => {
      if (!snap.runs.some((r) => r.id === feedback.run_id && r.case_id === feedback.case_id)) {
        throw new QualityValidationError(
          `Putaran "${feedback.run_id}" untuk kasus "${feedback.case_id}" tidak ditemukan.`,
        );
      }
      const existing = snap.feedbacks.find((f) => f.id === feedback.id);
      if (existing) {
        if (canonicalJson(existing) === canonicalJson(feedback)) return existing;
        throw new QualityConflictError(
          `Masukan dengan ID "${feedback.id}" sudah ada dengan isi berbeda.`,
          'feedback',
          feedback.id,
          'id_content_conflict',
        );
      }
      const created = deepClone(feedback);
      snap.feedbacks.push(created);
      return created;
    });
  }

  /**
   * Update AI-interpreted categories on a HumanFeedback without ever modifying `original_narrative`.
   */
  async updateFeedbackCategories(
    feedbackId: string,
    nextCategories: AiCategoryProposal[],
  ): Promise<HumanFeedback> {
    return this.mutate((snap) => {
      const idx = snap.feedbacks.findIndex((f) => f.id === feedbackId);
      if (idx < 0) {
        throw new QualityValidationError(`Masukan "${feedbackId}" tidak ditemukan.`);
      }
      const existing = snap.feedbacks[idx];
      const updated: HumanFeedback = {
        ...existing,
        // original_narrative is preserved verbatim and never overwritten.
        ai_interpreted_categories: deepClone(nextCategories),
      };
      snap.feedbacks[idx] = updated;
      return updated;
    });
  }

  /**
   * Atomically persist a marked turn (optional new case + run + optional human feedback)
   * inside a single repository transaction so quota or concurrency failures leave no orphan records.
   */
  async saveMarkedEvaluationAtomic(params: {
    newCase?: EvaluationCase;
    existingCaseId?: string;
    run: EvaluationRun;
    feedback?: HumanFeedback;
  }): Promise<{
    caseItem: EvaluationCase;
    run: EvaluationRun;
    feedback?: HumanFeedback;
  }> {
    if (!params.newCase && !params.existingCaseId) {
      throw new QualityValidationError('Evaluasi wajib merujuk kasus baru atau existingCaseId.');
    }
    if (!params.run.id || !params.run.case_id) {
      throw new QualityValidationError('Putaran evaluasi wajib memiliki id dan case_id.');
    }
    if (params.feedback && (!params.feedback.original_narrative || !params.feedback.original_narrative.trim())) {
      throw new QualityValidationError('Narasi asli masukan tidak boleh kosong.');
    }

    return this.mutate((snap) => {
      let resolvedCase: EvaluationCase;
      if (params.newCase) {
        if (!params.newCase.id || !params.newCase.question.trim()) {
          throw new QualityValidationError('Kasus baru wajib memiliki id dan pertanyaan.');
        }
        const existingCase = snap.cases.find((c) => c.id === params.newCase!.id);
        if (existingCase) {
          if (canonicalJson(existingCase) !== canonicalJson(params.newCase)) {
            throw new QualityConflictError(
              `Kasus "${params.newCase.id}" sudah ada dengan isi berbeda.`,
              'case',
              params.newCase.id,
              'id_content_conflict',
            );
          }
          resolvedCase = existingCase;
        } else {
          resolvedCase = deepClone(params.newCase);
          snap.cases.push(resolvedCase);
        }
      } else {
        const found = snap.cases.find((c) => c.id === params.existingCaseId);
        if (!found) {
          throw new QualityValidationError(`Kasus "${params.existingCaseId}" tidak ditemukan.`);
        }
        resolvedCase = found;
      }

      if (params.run.case_id !== resolvedCase.id) {
        throw new QualityValidationError('case_id pada putaran tidak cocok dengan kasus tujuan.');
      }
      const existingRun = snap.runs.find((r) => r.id === params.run.id);
      let savedRun: EvaluationRun;
      if (existingRun) {
        if (canonicalJson(existingRun) !== canonicalJson(params.run)) {
          throw new QualityConflictError(
            `Putaran "${params.run.id}" sudah ada dengan isi berbeda.`,
            'run',
            params.run.id,
            'id_content_conflict',
          );
        }
        savedRun = existingRun;
      } else {
        savedRun = deepClone(params.run);
        snap.runs.push(savedRun);
      }

      let savedFeedback: HumanFeedback | undefined;
      if (params.feedback) {
        if (params.feedback.case_id !== resolvedCase.id || params.feedback.run_id !== savedRun.id) {
          throw new QualityValidationError('Masukan manusia tidak cocok dengan kasus/putaran.');
        }
        const existingFb = snap.feedbacks.find((f) => f.id === params.feedback!.id);
        if (existingFb) {
          if (canonicalJson(existingFb) !== canonicalJson(params.feedback)) {
            throw new QualityConflictError(
              `Masukan "${params.feedback.id}" sudah ada dengan isi berbeda.`,
              'feedback',
              params.feedback.id,
              'id_content_conflict',
            );
          }
          savedFeedback = existingFb;
        } else {
          savedFeedback = deepClone(params.feedback);
          snap.feedbacks.push(savedFeedback);
        }
      }

      return { caseItem: resolvedCase, run: savedRun, feedback: savedFeedback };
    });
  }

  /**
   * Atomically import a historical case + run + assessment in one transaction.
   */
  async importHistoricalCaseAtomic(params: {
    caseItem: EvaluationCase;
    run: EvaluationRun;
    assessment: EvaluatorAssessment;
  }): Promise<{
    caseItem: EvaluationCase;
    run: EvaluationRun;
    assessment: EvaluatorAssessment;
  }> {
    if (!params.caseItem.id || !params.caseItem.question.trim()) {
      throw new QualityValidationError('Kasus historis wajib memiliki id dan pertanyaan.');
    }
    if (!params.run.id || params.run.case_id !== params.caseItem.id) {
      throw new QualityValidationError('Putaran historis tidak cocok dengan kasus.');
    }
    if (
      !params.assessment.id ||
      params.assessment.case_id !== params.caseItem.id ||
      params.assessment.run_id !== params.run.id
    ) {
      throw new QualityValidationError('Penilaian historis tidak cocok dengan kasus/putaran.');
    }

    return this.mutate((snap) => {
      const existingCase = snap.cases.find((c) => c.id === params.caseItem.id);
      if (existingCase && canonicalJson(existingCase) !== canonicalJson(params.caseItem)) {
        throw new QualityConflictError(
          `Kasus historis "${params.caseItem.id}" bentrok dengan data yang ada.`,
          'case',
          params.caseItem.id,
          'id_content_conflict',
        );
      }
      const existingRun = snap.runs.find((r) => r.id === params.run.id);
      if (existingRun && canonicalJson(existingRun) !== canonicalJson(params.run)) {
        throw new QualityConflictError(
          `Putaran historis "${params.run.id}" bentrok dengan data yang ada.`,
          'run',
          params.run.id,
          'id_content_conflict',
        );
      }
      const existingAsmt = snap.assessments.find((a) => a.id === params.assessment.id);
      if (existingAsmt && canonicalJson(existingAsmt) !== canonicalJson(params.assessment)) {
        throw new QualityConflictError(
          `Penilaian historis "${params.assessment.id}" bentrok dengan data yang ada.`,
          'assessment',
          params.assessment.id,
          'id_content_conflict',
        );
      }

      const savedCase = existingCase ?? deepClone(params.caseItem);
      if (!existingCase) snap.cases.push(savedCase);
      const savedRun = existingRun ?? deepClone(params.run);
      if (!existingRun) snap.runs.push(savedRun);
      const savedAsmt = existingAsmt ?? deepClone(params.assessment);
      if (!existingAsmt) snap.assessments.push(savedAsmt);

      return { caseItem: savedCase, run: savedRun, assessment: savedAsmt };
    });
  }

  async listCorrections(caseId?: string): Promise<VerifiedCorrection[]> {
    const snap = await this.syncVersion();
    return caseId ? snap.corrections.filter((c) => c.case_id === caseId) : snap.corrections;
  }

  async addCorrection(correction: VerifiedCorrection): Promise<VerifiedCorrection> {
    if (!correction.id || !correction.case_id || !correction.run_id) {
      throw new QualityValidationError('Koreksi wajib memiliki id, case_id, dan run_id.');
    }
    return this.mutate((snap) => {
      if (!snap.runs.some((r) => r.id === correction.run_id && r.case_id === correction.case_id)) {
        throw new QualityValidationError(`Putaran "${correction.run_id}" tidak ditemukan.`);
      }
      const existing = snap.corrections.find((c) => c.id === correction.id);
      if (existing) {
        if (canonicalJson(existing) === canonicalJson(correction)) return existing;
        throw new QualityConflictError(
          `Koreksi dengan ID "${correction.id}" sudah ada dengan isi berbeda.`,
          'correction',
          correction.id,
          'id_content_conflict',
        );
      }
      const created = deepClone(correction);
      snap.corrections.push(created);
      return created;
    });
  }

  async revokeCorrection(
    correctionId: string,
    reason: string,
  ): Promise<VerifiedCorrection> {
    return this.mutate((snap) => {
      const idx = snap.corrections.findIndex((c) => c.id === correctionId);
      if (idx < 0) {
        throw new QualityValidationError(`Koreksi "${correctionId}" tidak ditemukan.`);
      }
      const updated: VerifiedCorrection = {
        ...snap.corrections[idx],
        status: 'revoked',
        revoked_at: new Date().toISOString(),
        revoked_reason: reason || 'Dicabut oleh pengguna.',
      };
      snap.corrections[idx] = updated;
      return updated;
    });
  }

  async listComparisons(caseId?: string): Promise<RunComparisonRecord[]> {
    const snap = await this.syncVersion();
    return caseId ? snap.comparisons.filter((c) => c.case_id === caseId) : snap.comparisons;
  }

  async saveComparison(record: RunComparisonRecord): Promise<RunComparisonRecord> {
    return this.mutate((snap) => {
      const existing = snap.comparisons.find((c) => c.id === record.id);
      if (existing) {
        if (canonicalJson(existing) === canonicalJson(record)) return existing;
        throw new QualityConflictError(
          `Pembandingan "${record.id}" sudah ada dengan isi berbeda.`,
          'comparison',
          record.id,
          'id_content_conflict',
        );
      }
      const created = deepClone(record);
      snap.comparisons.push(created);
      return created;
    });
  }

  async exportBackup(): Promise<QualityWorkspaceBundle> {
    const snap = await this.syncVersion();
    return {
      bundle_type: 'jst_quality_backup',
      schema_version: QUALITY_SCHEMA_VERSION,
      rubric_version: QUALITY_RUBRIC_VERSION,
      exported_at: new Date().toISOString(),
      workspace_key: this.workspaceKey,
      user_key: this.userKey,
      cases: snap.cases,
      runs: snap.runs,
      assessments: snap.assessments,
      feedbacks: snap.feedbacks,
      corrections: snap.corrections,
      comparisons: snap.comparisons,
    };
  }

  async previewRestore(
    rawInput: string | QualityWorkspaceBundle,
    options?: { mode?: 'merge_safe' | 'replace_confirmed' },
  ): Promise<RestorePreviewResult> {
    const errors: string[] = [];
    const replaceErrors: string[] = [];
    const warnings: string[] = [];
    const emptyCounts = () => ({ incoming: 0, new_items: 0, identical: 0, conflicts: 0 });
    const counts = {
      cases: emptyCounts(),
      runs: emptyCounts(),
      assessments: emptyCounts(),
      feedbacks: emptyCounts(),
      corrections: emptyCounts(),
      comparisons: emptyCounts(),
    };

    let parsed: QualityWorkspaceBundle;
    try {
      parsed = typeof rawInput === 'string' ? JSON.parse(rawInput) : deepClone(rawInput);
    } catch {
      return {
        valid: false,
        errors: ['Format JSON cadangan tidak valid.'],
        replace_valid: false,
        replace_errors: ['Format JSON cadangan tidak valid.'],
        warnings,
        counts,
        conflicts: [],
      };
    }

    if (!parsed || parsed.bundle_type !== 'jst_quality_backup') {
      errors.push('Berkas bukan cadangan resmi jst_quality_backup.');
    }
    if (!parsed?.schema_version) {
      errors.push('schema_version tidak ditemukan pada cadangan.');
    }
    const arraysValid =
      Array.isArray(parsed?.cases) &&
      Array.isArray(parsed?.runs) &&
      Array.isArray(parsed?.assessments) &&
      Array.isArray(parsed?.feedbacks) &&
      Array.isArray(parsed?.corrections) &&
      Array.isArray(parsed?.comparisons);
    if (!arraysValid) {
      errors.push('Struktur koleksi cadangan tidak lengkap.');
    }

    if (errors.length > 0) {
      return {
        valid: false,
        errors,
        replace_valid: false,
        replace_errors: [...errors],
        warnings,
        counts,
        conflicts: [],
      };
    }

    // Relational integrity checks:
    // 1. For merge_safe: check against merged (current + incoming) IDs.
    // 2. For replace_confirmed: check strictly against incoming-only IDs so replacing never leaves orphan relations.
    const current = await this.syncVersion();
    const mergedCaseIds = new Set([...current.cases.map((c) => c.id), ...parsed.cases.map((c) => c.id)]);
    const mergedRunIds = new Set([...current.runs.map((r) => r.id), ...parsed.runs.map((r) => r.id)]);
    const incomingCaseIds = new Set(parsed.cases.map((c) => c.id));
    const incomingRunIds = new Set(parsed.runs.map((r) => r.id));

    const checkRelations = (caseIds: Set<string>, runIds: Set<string>, targetErrors: string[], scopeLabel: string) => {
      for (const run of parsed.runs) {
        if (!caseIds.has(run.case_id)) {
          targetErrors.push(`${scopeLabel}Putaran "${run.id}" merujuk kasus tidak ada ("${run.case_id}").`);
        }
      }
      for (const asmt of parsed.assessments) {
        if (!caseIds.has(asmt.case_id) || !runIds.has(asmt.run_id)) {
          targetErrors.push(`${scopeLabel}Penilaian "${asmt.id}" merujuk kasus/putaran tidak valid.`);
        }
      }
      for (const fb of parsed.feedbacks) {
        if (!caseIds.has(fb.case_id) || !runIds.has(fb.run_id)) {
          targetErrors.push(`${scopeLabel}Masukan "${fb.id}" merujuk kasus/putaran tidak valid.`);
        }
      }
      for (const corr of parsed.corrections) {
        if (!caseIds.has(corr.case_id) || !runIds.has(corr.run_id)) {
          targetErrors.push(`${scopeLabel}Koreksi "${corr.id}" merujuk kasus/putaran tidak valid.`);
        }
      }
      for (const cmp of parsed.comparisons) {
        if (
          !caseIds.has(cmp.case_id) ||
          !runIds.has(cmp.baseline_run_id) ||
          !runIds.has(cmp.candidate_run_id)
        ) {
          targetErrors.push(`${scopeLabel}Pembandingan "${cmp.id}" merujuk kasus/putaran tidak valid.`);
        }
      }
    };

    checkRelations(mergedCaseIds, mergedRunIds, errors, '');
    checkRelations(incomingCaseIds, incomingRunIds, replaceErrors, '[Mode Ganti] ');

    if (options?.mode === 'replace_confirmed' && replaceErrors.length > 0) {
      errors.push(...replaceErrors);
    }

    const conflicts: RestorePreviewConflict[] = [];

    const inspectCollection = <T extends { id: string }>(
      entityType: RestorePreviewConflict['entity_type'],
      existingList: T[],
      incomingList: T[],
      bucket: { incoming: number; new_items: number; identical: number; conflicts: number },
    ) => {
      const existingById = new Map(existingList.map((item) => [item.id, item]));
      bucket.incoming = incomingList.length;
      for (const item of incomingList) {
        const match = existingById.get(item.id);
        if (!match) {
          bucket.new_items++;
        } else if (canonicalJson(match) === canonicalJson(item)) {
          bucket.identical++;
        } else {
          bucket.conflicts++;
          conflicts.push({
            entity_type: entityType,
            id: item.id,
            reason: `ID "${item.id}" sudah ada dengan isi berbeda.`,
          });
        }
      }
    };

    inspectCollection('case', current.cases, parsed.cases, counts.cases);
    inspectCollection('run', current.runs, parsed.runs, counts.runs);
    inspectCollection('assessment', current.assessments, parsed.assessments, counts.assessments);
    inspectCollection('feedback', current.feedbacks, parsed.feedbacks, counts.feedbacks);
    inspectCollection('correction', current.corrections, parsed.corrections, counts.corrections);
    inspectCollection('comparison', current.comparisons, parsed.comparisons, counts.comparisons);

    if (parsed.workspace_key !== this.workspaceKey || parsed.user_key !== this.userKey) {
      warnings.push(
        `Cadangan berasal dari ruang berbeda (${parsed.user_key}/${parsed.workspace_key}). Pastikan Anda ingin memulihkan ke ruang saat ini.`,
      );
    }
    if (replaceErrors.length > 0) {
      warnings.push(
        'Cadangan ini bersifat parsial (tidak memuat semua kasus/putaran induk); mode Ganti Seluruh Ruang dinonaktifkan untuk mencegah relasi yatim.',
      );
    }

    return {
      valid: errors.length === 0,
      errors,
      replace_valid: errors.length === 0 && replaceErrors.length === 0,
      replace_errors: replaceErrors,
      warnings,
      counts,
      conflicts,
      bundle: parsed,
    };
  }

  async applyRestore(
    rawInput: string | QualityWorkspaceBundle,
    options: {
      mode: 'merge_safe' | 'replace_confirmed';
      confirmed?: boolean;
      secondConfirmation?: boolean;
    },
  ): Promise<RestoreApplyResult> {
    const preview = await this.previewRestore(rawInput, { mode: options.mode });
    if (!preview.valid || !preview.bundle) {
      throw new QualityValidationError(`Pemulihan ditolak: ${preview.errors.join(' ')}`);
    }

    if (options.mode === 'replace_confirmed') {
      if (!preview.replace_valid) {
        throw new QualityValidationError(
          `Pemulihan ganti ditolak untuk mencegah relasi yatim: ${preview.replace_errors.join(' ')}`,
        );
      }
      if (options.confirmed !== true || options.secondConfirmation !== true) {
        return {
          applied: false,
          mode: options.mode,
          added_count: 0,
          skipped_identical_count: 0,
          conflict_count: preview.conflicts.length,
        };
      }
    }

    if (options.mode === 'merge_safe' && preview.conflicts.length > 0) {
      throw new QualityConflictError(
        `Pemulihan merge_safe dihentikan: terdapat ${preview.conflicts.length} konflik ID dengan isi berbeda.`,
        preview.conflicts[0].entity_type,
        preview.conflicts[0].id,
        'id_content_conflict',
      );
    }

    const bundle = preview.bundle;
    return this.mutate((snap) => {
      if (options.mode === 'replace_confirmed') {
        // Capture automatic pre-replace backup before replacing workspace contents
        const autoBackup: QualityWorkspaceBundle = {
          bundle_type: 'jst_quality_backup',
          schema_version: QUALITY_SCHEMA_VERSION,
          rubric_version: QUALITY_RUBRIC_VERSION,
          exported_at: new Date().toISOString(),
          workspace_key: this.workspaceKey,
          user_key: this.userKey,
          cases: deepClone(snap.cases),
          runs: deepClone(snap.runs),
          assessments: deepClone(snap.assessments),
          feedbacks: deepClone(snap.feedbacks),
          corrections: deepClone(snap.corrections),
          comparisons: deepClone(snap.comparisons),
        };
        snap.cases = deepClone(bundle.cases);
        snap.runs = deepClone(bundle.runs);
        snap.assessments = deepClone(bundle.assessments);
        snap.feedbacks = deepClone(bundle.feedbacks);
        snap.corrections = deepClone(bundle.corrections);
        snap.comparisons = deepClone(bundle.comparisons);
        const total =
          bundle.cases.length +
          bundle.runs.length +
          bundle.assessments.length +
          bundle.feedbacks.length +
          bundle.corrections.length +
          bundle.comparisons.length;
        return {
          applied: true,
          mode: 'replace_confirmed',
          added_count: total,
          skipped_identical_count: 0,
          conflict_count: 0,
          auto_backup: autoBackup,
        };
      }

      let addedCount = 0;
      let skippedIdentical = 0;

      const mergeList = <T extends { id: string }>(target: T[], incoming: T[]) => {
        const byId = new Map(target.map((x) => [x.id, x]));
        for (const item of incoming) {
          if (byId.has(item.id)) {
            skippedIdentical++;
          } else {
            target.push(deepClone(item));
            addedCount++;
          }
        }
      };

      mergeList(snap.cases, bundle.cases);
      mergeList(snap.runs, bundle.runs);
      mergeList(snap.assessments, bundle.assessments);
      mergeList(snap.feedbacks, bundle.feedbacks);
      mergeList(snap.corrections, bundle.corrections);
      mergeList(snap.comparisons, bundle.comparisons);

      return {
        applied: true,
        mode: 'merge_safe',
        added_count: addedCount,
        skipped_identical_count: skippedIdentical,
        conflict_count: 0,
      };
    });
  }
}
