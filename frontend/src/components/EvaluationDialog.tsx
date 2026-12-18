"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  CaseOrigin,
  ContextMessageSnapshot,
  EvaluationCase,
  EvaluationRun,
  EvaluationTrace,
  HumanAuthorRole,
  HumanFeedback,
  QUALITY_SCHEMA_VERSION,
  TaskType,
} from "../types/responseQuality";
import { createStableQualityId } from "../lib/qualityRubric";
import {
  buildRunFromCapturedStream,
  buildRunFromMarkedTurn,
  ChatTurnMessageLike,
  MISSING_TRACE_NOTICE,
} from "../lib/qualityCapture";
import {
  createIndexedDbQualityStorageAdapter,
  QualityRepository,
} from "../lib/qualityRepository";
import { runAutomatedMechanicalChecks } from "../lib/qualityReplay";

export interface EvaluationDialogProps {
  open: boolean;
  onClose: () => void;
  userKey?: string;
  workspaceKey?: string;
  roomId: string | null;
  theme: string;
  assistantMessage: ChatTurnMessageLike;
  pairedUserMessage: ChatTurnMessageLike | null;
  candidateUserMessages: ChatTurnMessageLike[];
  priorMessages: ContextMessageSnapshot[];
  capturedTrace?: EvaluationTrace | null;
  onSaved?: (result: { caseItem: EvaluationCase; run: EvaluationRun; feedback?: HumanFeedback }) => void;
  returnFocusTo?: HTMLElement | null;
}

const TASK_TYPE_OPTIONS: Array<{ value: TaskType; label: string }> = [
  { value: "factual_lookup", label: "Pencarian Fakta" },
  { value: "cross_chapter_summary", label: "Ringkasan Lintas BAB" },
  { value: "table_narrative_conflict", label: "Perbandingan Tabel & Narasi" },
  { value: "partial_source", label: "Sumber Parsial" },
  { value: "missing_source", label: "Sumber Tidak Ditemukan" },
  { value: "multi_turn", label: "Multi-Turn / Lanjutan" },
  { value: "dual_scenario_simulation", label: "Simulasi Kalkulator" },
  { value: "catalog", label: "Katalog Regulasi" },
  { value: "procedural", label: "Prosedural / Layanan" },
  { value: "greeting", label: "Sapaan / Umum" },
  { value: "other", label: "Lainnya" },
];

export default function EvaluationDialog({
  open,
  onClose,
  userKey = "local-user",
  workspaceKey = "default",
  roomId,
  theme,
  assistantMessage,
  pairedUserMessage,
  candidateUserMessages,
  priorMessages,
  capturedTrace = null,
  onSaved,
  returnFocusTo,
}: EvaluationDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  const [existingCases, setExistingCases] = useState<EvaluationCase[]>([]);
  const [targetMode, setTargetMode] = useState<"new" | "existing">("new");
  const [selectedCaseId, setSelectedCaseId] = useState<string>("");
  const [selectedQuestionId, setSelectedQuestionId] = useState<string>(
    pairedUserMessage?.id || candidateUserMessages[candidateUserMessages.length - 1]?.id || "",
  );
  const [caseTitle, setCaseTitle] = useState<string>("");
  const [caseObjective, setCaseObjective] = useState<string>("");
  const [taskType, setTaskType] = useState<TaskType>("factual_lookup");
  const [origin, setOrigin] = useState<CaseOrigin>(capturedTrace ? "planned_test" : "normal_chat");
  const [selectedContextIdx, setSelectedContextIdx] = useState<number[]>([]);
  const [authorRole, setAuthorRole] = useState<HumanAuthorRole>("developer");
  const [authorLabel, setAuthorLabel] = useState<string>("Pengembang");
  const [narrative, setNarrative] = useState<string>("");
  const [optionalScoreRaw, setOptionalScoreRaw] = useState<string>("");
  const [buildId, setBuildId] = useState<string>("");
  const [corpusVersion, setCorpusVersion] = useState<string>("");
  const [expectedSourcesRaw, setExpectedSourcesRaw] = useState<string>("");
  const [expectedCalcTotal, setExpectedCalcTotal] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const defaultQuestion =
      pairedUserMessage?.content ||
      candidateUserMessages[candidateUserMessages.length - 1]?.content ||
      "";
    setCaseTitle(defaultQuestion.slice(0, 72) || "Kasus Evaluasi Baru");
    setSelectedQuestionId(
      pairedUserMessage?.id || candidateUserMessages[candidateUserMessages.length - 1]?.id || "",
    );
    setOrigin(capturedTrace ? "planned_test" : "normal_chat");
    setErrorMsg(null);
    setNarrative("");
    setOptionalScoreRaw("");

    const repo = new QualityRepository(
      createIndexedDbQualityStorageAdapter(userKey, workspaceKey),
      userKey,
      workspaceKey,
    );
    repo
      .listCases()
      .then((cases) => {
        setExistingCases(cases);
        if (cases.length > 0 && !selectedCaseId) {
          setSelectedCaseId(cases[0].id);
        }
      })
      .catch(() => setExistingCases([]));

    const focusTimer = setTimeout(() => {
      titleInputRef.current?.focus();
    }, 30);

    return () => {
      clearTimeout(focusTimer);
    };
  }, [open, pairedUserMessage, candidateUserMessages, capturedTrace, userKey, workspaceKey]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving]);

  const handleClose = () => {
    onClose();
    if (returnFocusTo && typeof returnFocusTo.focus === "function") {
      setTimeout(() => returnFocusTo.focus(), 0);
    }
  };

  if (!open) return null;

  const activeUserMessage =
    pairedUserMessage ||
    candidateUserMessages.find((m) => m.id === selectedQuestionId) ||
    null;

  const toggleContext = (idx: number) => {
    setSelectedContextIdx((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b),
    );
  };

  const handleSave = async () => {
    setErrorMsg(null);
    if (!activeUserMessage || !activeUserMessage.content.trim()) {
      setErrorMsg("Pilih pertanyaan pengguna yang berpasangan dengan jawaban ini terlebih dahulu.");
      return;
    }

    let parsedScore: number | null = null;
    if (optionalScoreRaw.trim() !== "") {
      const n = Number(optionalScoreRaw);
      if (!Number.isFinite(n) || n < 0 || n > 10) {
        setErrorMsg("Skor opsional harus berupa angka 0 hingga 10 atau dikosongkan.");
        return;
      }
      parsedScore = n;
    }

    setSaving(true);
    try {
      const repo = new QualityRepository(
        createIndexedDbQualityStorageAdapter(userKey, workspaceKey),
        userKey,
        workspaceKey,
      );
      await repo.syncVersion();

      const nowIso = new Date().toISOString();
      let caseItem: EvaluationCase;
      let isNewCase = false;

      if (targetMode === "existing" && selectedCaseId) {
        const found = await repo.getCase(selectedCaseId);
        if (!found) {
          throw new Error("Kasus yang dipilih tidak ditemukan. Coba muat ulang.");
        }
        caseItem = found;
      } else {
        isNewCase = true;
        const parsedExpectedSources = expectedSourcesRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const expectedCalc = expectedCalcTotal.trim()
          ? { total: expectedCalcTotal.trim() }
          : null;
        caseItem = {
          id: createStableQualityId("case"),
          title: caseTitle.trim() || activeUserMessage.content.slice(0, 72),
          objective: caseObjective.trim() || "Evaluasi kualitas jawaban aktual JST.",
          question: activeUserMessage.content.trim(),
          theme: theme || "PBB-P2",
          task_type: taskType,
          origin,
          success_criteria: [],
          expected_sources: parsedExpectedSources,
          expected_calculator: expectedCalc,
          requires_partial_disclosure: taskType === "partial_source",
          tags: [theme || "PBB-P2", taskType],
          curation: {
            collections: [],
            reference_run_id: null,
            preference_pair: null,
            approval_history: [],
          },
          revision: 1,
          created_at: nowIso,
          updated_at: nowIso,
          schema_version: QUALITY_SCHEMA_VERSION,
        };
      }

      const existingRuns = isNewCase ? [] : await repo.listRuns(caseItem.id);
      const nextRunNumber = existingRuns.length + 1;
      const chosenContext = selectedContextIdx
        .map((i) => priorMessages[i])
        .filter(Boolean);

      const metaOverrides = {
        ...(buildId.trim()
          ? { build_id: { value: buildId.trim(), provenance: "user_input" as const } }
          : {}),
        ...(corpusVersion.trim()
          ? { corpus_version: { value: corpusVersion.trim(), provenance: "user_input" as const } }
          : {}),
      };

      let run: EvaluationRun;
      if (capturedTrace) {
        run = buildRunFromCapturedStream({
          caseId: caseItem.id,
          runNumber: nextRunNumber,
          origin: "explicit_capture",
          roomId,
          question: activeUserMessage.content.trim(),
          selectedContext: chosenContext,
          terminalStatus: "done",
          donePayload: {
            answer: assistantMessage.content,
            references: assistantMessage.references,
            model_used: assistantMessage.model_used,
            mode_kapabilitas: assistantMessage.mode_kapabilitas,
            request_id: assistantMessage.request_id,
            turn_id: assistantMessage.turn_id,
            timings: assistantMessage.timings,
            evaluation_trace: capturedTrace,
          },
          startedAtIso: nowIso,
          completedAtIso: nowIso,
          metadataOverrides: metaOverrides,
        });
      } else {
        const marked = buildRunFromMarkedTurn({
          caseId: caseItem.id,
          runNumber: nextRunNumber,
          roomId,
          assistantMessage,
          pairedUserMessage: activeUserMessage,
          candidateUserMessages,
          selectedContext: chosenContext,
          metadataOverrides: metaOverrides,
        });
        if (!marked.ok) {
          throw new Error("Pertanyaan tidak dapat dipasangkan. Pilih pertanyaan dari daftar.");
        }
        run = marked.run;
      }

      if (run.terminal_status === "done") {
        run.automated_checks = runAutomatedMechanicalChecks(caseItem, run);
      }

      let pendingFeedback: HumanFeedback | undefined;
      if (narrative.trim()) {
        pendingFeedback = {
          id: createStableQualityId("fb"),
          case_id: caseItem.id,
          run_id: run.id,
          author_role: authorRole,
          author_label:
            authorLabel.trim() ||
            (authorRole === "supervisor"
              ? "Atasan"
              : authorRole === "developer"
                ? "Pengembang"
                : "Penguji"),
          original_narrative: narrative.trim(),
          optional_score: parsedScore,
          ai_interpreted_categories: [],
          version: 1,
          supersedes_feedback_id: null,
          created_at: nowIso,
          schema_version: QUALITY_SCHEMA_VERSION,
        };
      }

      const atomicSaved = await repo.saveMarkedEvaluationAtomic({
        ...(isNewCase ? { newCase: caseItem } : { existingCaseId: caseItem.id }),
        run,
        feedback: pendingFeedback,
      });

      onSaved?.({
        caseItem: atomicSaved.caseItem,
        run: atomicSaved.run,
        feedback: atomicSaved.feedback,
      });
      handleClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal menyimpan data evaluasi lokal. Silakan coba lagi.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="jst-eval-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="jst-eval-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) handleClose();
      }}
    >
      <div className="jst-eval-modal" ref={dialogRef}>
        <div className="jst-eval-header">
          <div>
            <h2 id="jst-eval-dialog-title" className="jst-eval-title">
              Tandai untuk Evaluasi Kualitas
            </h2>
            <p className="jst-eval-subtitle">
              Disimpan lokal pada browser (IndexedDB). Tidak mengirim data ke pihak luar.
            </p>
          </div>
          <button
            type="button"
            className="jst-eval-close"
            onClick={handleClose}
            disabled={saving}
            aria-label="Tutup dialog evaluasi"
          >
            ✕
          </button>
        </div>

        <div className="jst-eval-body">
          <div className="jst-eval-summary-box">
            <div className="jst-eval-badge-row">
              <span className={`jst-eval-badge ${capturedTrace ? "ok" : "warn"}`}>
                {capturedTrace
                  ? `Jejak retrieval terekam (${capturedTrace.retrieved_hits.length} hit · ${capturedTrace.final_citations.length} sitasi)`
                  : MISSING_TRACE_NOTICE}
              </span>
              {capturedTrace?.truncated && (
                <span className="jst-eval-badge warn">Jejak dipotong (batas ukuran)</span>
              )}
              <span className="jst-eval-badge neutral">
                {assistantMessage.references?.length || 0} sumber panel
              </span>
            </div>
            <div className="jst-eval-preview-text">
              <strong>Pertanyaan:</strong>{" "}
              {activeUserMessage?.content || "(Belum terpasang — pilih di bawah)"}
            </div>
            <div className="jst-eval-preview-text">
              <strong>Ringkasan jawaban:</strong>{" "}
              {assistantMessage.content.slice(0, 220)}
              {assistantMessage.content.length > 220 ? "…" : ""}
            </div>
          </div>

          {!pairedUserMessage && (
            <div className="jst-eval-field">
              <label htmlFor="eval-select-question">Pilih Pertanyaan Terkait</label>
              <select
                id="eval-select-question"
                value={selectedQuestionId}
                onChange={(e) => setSelectedQuestionId(e.target.value)}
              >
                <option value="">-- Pilih pertanyaan --</option>
                {candidateUserMessages.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.content.slice(0, 100)}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="jst-eval-row">
            <label className="jst-eval-radio">
              <input
                type="radio"
                name="eval-target-mode"
                checked={targetMode === "new"}
                onChange={() => setTargetMode("new")}
              />
              <span>Buat kasus baru</span>
            </label>
            <label className="jst-eval-radio">
              <input
                type="radio"
                name="eval-target-mode"
                checked={targetMode === "existing"}
                onChange={() => setTargetMode("existing")}
                disabled={existingCases.length === 0}
              />
              <span>Tambahkan putaran ke kasus lama ({existingCases.length})</span>
            </label>
          </div>

          {targetMode === "existing" ? (
            <div className="jst-eval-field">
              <label htmlFor="eval-existing-case">Pilih Kasus Evaluasi</label>
              <select
                id="eval-existing-case"
                value={selectedCaseId}
                onChange={(e) => setSelectedCaseId(e.target.value)}
              >
                {existingCases.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} ({c.theme})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <>
              <div className="jst-eval-field">
                <label htmlFor="eval-case-title">Judul Kasus</label>
                <input
                  ref={titleInputRef}
                  id="eval-case-title"
                  type="text"
                  value={caseTitle}
                  onChange={(e) => setCaseTitle(e.target.value)}
                  placeholder="Contoh: Uji tarif dan syarat pembebasan"
                />
              </div>

              <div className="jst-eval-grid-2">
                <div className="jst-eval-field">
                  <label htmlFor="eval-task-type">Tipe Tugas</label>
                  <select
                    id="eval-task-type"
                    value={taskType}
                    onChange={(e) => setTaskType(e.target.value as TaskType)}
                  >
                    {TASK_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="jst-eval-field">
                  <label htmlFor="eval-origin">Asal Pengujian</label>
                  <select
                    id="eval-origin"
                    value={origin}
                    onChange={(e) => setOrigin(e.target.value as CaseOrigin)}
                  >
                    <option value="normal_chat">Chat Biasa (Ditandai Belakangan)</option>
                    <option value="planned_test">Uji Terencana</option>
                    <option value="leader_session">Sesi Pengujian Atasan</option>
                  </select>
                </div>
              </div>

              <div className="jst-eval-field">
                <label htmlFor="eval-objective">Tujuan / Kriteria Keberhasilan (opsional)</label>
                <input
                  id="eval-objective"
                  type="text"
                  value={caseObjective}
                  onChange={(e) => setCaseObjective(e.target.value)}
                  placeholder="Apa yang harus dijawab benar oleh JST?"
                />
              </div>

              <div className="jst-eval-grid-2">
                <div className="jst-eval-field">
                  <label htmlFor="eval-expected-sources">Sumber Diharapkan (opsional, pisah koma)</label>
                  <input
                    id="eval-expected-sources"
                    type="text"
                    value={expectedSourcesRaw}
                    onChange={(e) => setExpectedSourcesRaw(e.target.value)}
                    placeholder="Contoh: Peraturan Daerah, Pasal 5"
                  />
                </div>
                <div className="jst-eval-field">
                  <label htmlFor="eval-expected-calc">Angka Kalkulator Diharapkan (opsional)</label>
                  <input
                    id="eval-expected-calc"
                    type="text"
                    value={expectedCalcTotal}
                    onChange={(e) => setExpectedCalcTotal(e.target.value)}
                    placeholder="Contoh: 1250000"
                  />
                </div>
              </div>
            </>
          )}

          {priorMessages.length > 0 && (
            <div className="jst-eval-field">
              <label>Pilih Konteks Percakapan Sebelumnya (opsional)</label>
              <div className="jst-eval-context-list">
                {priorMessages.slice(-6).map((msg, idx) => {
                  const realIdx = Math.max(0, priorMessages.length - 6) + idx;
                  return (
                    <label key={msg.message_id || realIdx} className="jst-eval-context-item">
                      <input
                        type="checkbox"
                        checked={selectedContextIdx.includes(realIdx)}
                        onChange={() => toggleContext(realIdx)}
                      />
                      <span>
                        <strong>{msg.role === "user" ? "Pengguna" : "Asisten"}:</strong>{" "}
                        {msg.content.slice(0, 110)}
                        {msg.content.length > 110 ? "…" : ""}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="jst-eval-grid-2">
            <div className="jst-eval-field">
              <label htmlFor="eval-build-id">Label Build (opsional)</label>
              <input
                id="eval-build-id"
                type="text"
                value={buildId}
                onChange={(e) => setBuildId(e.target.value)}
                placeholder="Kosongkan jika unknown"
              />
            </div>
            <div className="jst-eval-field">
              <label htmlFor="eval-corpus-ver">Versi Korpus (opsional)</label>
              <input
                id="eval-corpus-ver"
                type="text"
                value={corpusVersion}
                onChange={(e) => setCorpusVersion(e.target.value)}
                placeholder="Kosongkan jika unknown"
              />
            </div>
          </div>

          <hr className="jst-eval-divider" />

          <div className="jst-eval-grid-2">
            <div className="jst-eval-field">
              <label htmlFor="eval-author-role">Pemberi Masukan</label>
              <select
                id="eval-author-role"
                value={authorRole}
                onChange={(e) => {
                  const role = e.target.value as HumanAuthorRole;
                  setAuthorRole(role);
                  setAuthorLabel(
                    role === "supervisor" ? "Atasan" : role === "developer" ? "Pengembang" : "Penguji",
                  );
                }}
              >
                <option value="developer">Pengembang</option>
                <option value="supervisor">Atasan</option>
                <option value="tester">Penguji Lain</option>
              </select>
            </div>
            <div className="jst-eval-field">
              <label htmlFor="eval-optional-score">Skor Manusia (Sepenuhnya Opsional, 0–10)</label>
              <input
                id="eval-optional-score"
                type="number"
                min={0}
                max={10}
                step={0.5}
                value={optionalScoreRaw}
                onChange={(e) => setOptionalScoreRaw(e.target.value)}
                placeholder="Boleh dikosongkan"
              />
            </div>
          </div>

          <div className="jst-eval-field">
            <label htmlFor="eval-narrative">
              Catatan / Masukan Naratif Bebas (disimpan utuh apa adanya)
            </label>
            <textarea
              id="eval-narrative"
              rows={3}
              value={narrative}
              onChange={(e) => setNarrative(e.target.value)}
              placeholder="Tulis pengamatan bebas dari pengembang atau atasan tanpa perlu memberi skor angka…"
            />
          </div>

          {errorMsg && (
            <div className="jst-eval-error" role="alert">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="jst-eval-footer">
          <button
            type="button"
            className="jst-eval-btn secondary"
            onClick={handleClose}
            disabled={saving}
          >
            Batal
          </button>
          <button
            type="button"
            className="jst-eval-btn primary"
            onClick={handleSave}
            disabled={saving}
          >
            {saving ? "Menyimpan…" : "Simpan ke Lab Evaluasi"}
          </button>
        </div>
      </div>
    </div>
  );
}
