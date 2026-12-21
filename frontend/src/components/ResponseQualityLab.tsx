"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AiCategoryProposal,
  CurationCollection,
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  EvaluatorId,
  FailureStage,
  HumanAuthorRole,
  HumanFeedback,
  QUALITY_SCHEMA_VERSION,
  QualityAuditEvent,
  QualityCaseSummary,
  QualityStorageMode,
  QualityTeamStatus,
  VerifiedCorrection,
} from "../types/responseQuality";
import { apiFetch } from "./../lib/api";
import { createStableQualityId, evaluateVerdictGuardrails } from "../lib/qualityRubric";
import {
  createIndexedDbQualityStorageAdapter,
  QUALITY_STORAGE_WARNING,
  QualityRepository,
} from "../lib/qualityRepository";
import {
  QUALITY_SENSITIVE_DATA_WARNING,
  QUALITY_TEAM_AUDIENCE_NOTICE,
  QualityServerClient,
  QualityServerError,
} from "../lib/qualityServer";
import {
  compareRuns,
  computeLatencySummary,
  filterQualityCases,
  summarizeEvaluatorDisagreement,
} from "../lib/qualityComparison";
import {
  ensureRunAutomatedChecks,
  replayCaseViaActualChat,
  replayMultipleCasesSequentially,
} from "../lib/qualityReplay";
import { inspectRunContextForReplay } from "../lib/qualityContext";
import {
  analyzeFailurePatterns,
  approveCaseForCollection,
  buildActionRecommendations,
  listCasesByCuratedCollection,
  revokeCaseFromCollection,
} from "../lib/qualityInsights";
import EvaluationExchange from "./EvaluationExchange";
import AdminTestPanel from "./AdminTestPanel";

export interface ResponseQualityLabProps {
  userKey?: string;
  userRole?: string;
  workspaceKey?: string;
  initialStorageMode?: QualityStorageMode;
  serverClient?: QualityServerClient;
  onOpenLegacyArchive?: () => void;
}

function formatProvenanceBadge(provenance?: string): string {
  if (provenance === "user_input") return "input manual";
  if (provenance === "imported") return "impor";
  if (provenance === "runtime") return "runtime";
  return "unknown";
}

export default function ResponseQualityLab({
  userKey = "local-user",
  userRole = "admin",
  workspaceKey = "default",
  initialStorageMode = "device",
  serverClient: providedServerClient,
  onOpenLegacyArchive,
}: ResponseQualityLabProps) {
  const repository = useMemo(
    () =>
      new QualityRepository(
        createIndexedDbQualityStorageAdapter(userKey, workspaceKey),
        userKey,
        workspaceKey,
      ),
    [userKey, workspaceKey],
  );
  const defaultServerClient = useMemo(() => new QualityServerClient(), []);
  const serverClient = providedServerClient ?? defaultServerClient;

  const [storageMode, setStorageMode] = useState<QualityStorageMode>(initialStorageMode);
  const [teamStatus, setTeamStatus] = useState<QualityTeamStatus | null>(null);
  const [teamPage, setTeamPage] = useState<number>(1);
  const [teamTotal, setTeamTotal] = useState<number>(0);
  const [teamHasMore, setTeamHasMore] = useState<boolean>(false);
  const [includeArchived, setIncludeArchived] = useState<boolean>(false);
  const [teamSummaries, setTeamSummaries] = useState<QualityCaseSummary[]>([]);
  const [auditEvents, setAuditEvents] = useState<QualityAuditEvent[]>([]);
  const [saveStatusMsg, setSaveStatusMsg] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cases, setCases] = useState<EvaluationCase[]>([]);
  const [runs, setRuns] = useState<EvaluationRun[]>([]);
  const [assessments, setAssessments] = useState<EvaluatorAssessment[]>([]);
  const [feedbacks, setFeedbacks] = useState<HumanFeedback[]>([]);
  const [corrections, setCorrections] = useState<VerifiedCorrection[]>([]);

  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [baselineRunId, setBaselineRunId] = useState<string>("");
  const [candidateRunId, setCandidateRunId] = useState<string>("");
  const [selectedEvaluator, setSelectedEvaluator] = useState<EvaluatorId>("codex");
  const [labView, setLabView] = useState<"cases" | "admin_test" | "exchange" | "insights">("cases");
  const [replaying, setReplaying] = useState(false);
  const [replayStatus, setReplayStatus] = useState<string | null>(null);
  const [replayPreviewOpen, setReplayPreviewOpen] = useState(false);
  const [replayAppVersion, setReplayAppVersion] = useState("");
  const [replayBuildId, setReplayBuildId] = useState("");
  const [replayCorpusVersion, setReplayCorpusVersion] = useState("");
  const [selectedReplayCaseIds, setSelectedReplayCaseIds] = useState<string[]>([]);
  const [curationReason, setCurationReason] = useState("");
  const [curationSourceChecked, setCurationSourceChecked] = useState(false);
  const [curationMsg, setCurationMsg] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState("");
  const [profileFilter, setProfileFilter] = useState("ALL");
  const [modelFilter, setModelFilter] = useState("ALL");
  const [buildFilter, setBuildFilter] = useState("ALL");
  const [themeFilter, setThemeFilter] = useState("ALL");
  const [originFilter, setOriginFilter] = useState("ALL");
  const [verdictFilter, setVerdictFilter] = useState("ALL");
  const [fromDateFilter, setFromDateFilter] = useState("");
  const [toDateFilter, setToDateFilter] = useState("");

  // Quick add human narrative on selected run
  const [fbRole, setFbRole] = useState<HumanAuthorRole>("developer");
  const [fbText, setFbText] = useState("");
  const [fbStatus, setFbStatus] = useState<string | null>(null);
  const [catDraftByFb, setCatDraftByFb] = useState<Record<string, string>>({});
  const [catStageByFb, setCatStageByFb] = useState<Record<string, FailureStage>>({});
  const [catCorrectDraft, setCatCorrectDraft] = useState<Record<string, string>>({});

  // Verified correction form state
  const [corrTitle, setCorrTitle] = useState("");
  const [corrDesc, setCorrDesc] = useState("");
  const [corrSourceChecked, setCorrSourceChecked] = useState(false);
  const [corrStatus, setCorrStatus] = useState<string | null>(null);

  // Local delete confirmation OR Team Admin archive/restore confirmation + edit state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmArchiveAction, setConfirmArchiveAction] = useState<"archive" | "restore" | null>(null);
  const [archiveReason, setArchiveReason] = useState<string>("");
  const [editingCase, setEditingCase] = useState<boolean>(false);
  const [editTitle, setEditTitle] = useState<string>("");
  const [editObjective, setEditObjective] = useState<string>("");

  const applyTeamCaseDetail = useCallback((detail: {
    case_item: EvaluationCase;
    runs: EvaluationRun[];
    assessments: EvaluatorAssessment[];
    feedbacks: HumanFeedback[];
    corrections: VerifiedCorrection[];
    audit_events: QualityAuditEvent[];
  }) => {
    setCases((prev) => {
      const idx = prev.findIndex((c) => c.id === detail.case_item.id);
      if (idx === -1) return [detail.case_item, ...prev];
      const next = [...prev];
      next[idx] = detail.case_item;
      return next;
    });
    setRuns(detail.runs);
    setAssessments(detail.assessments);
    setFeedbacks(detail.feedbacks);
    setCorrections(detail.corrections);
    setAuditEvents(detail.audit_events);
  }, []);

  // Reset visible state & abort stale requests whenever account, role, or storage mode changes
  useEffect(() => {
    loadSeqRef.current += 1;
    detailSeqRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setCases([]);
    setTeamSummaries([]);
    setRuns([]);
    setAssessments([]);
    setFeedbacks([]);
    setCorrections([]);
    setAuditEvents([]);
    setSelectedCaseId(null);
    setBaselineRunId("");
    setCandidateRunId("");
    setSelectedReplayCaseIds([]);
    setConfirmDeleteId(null);
    setConfirmArchiveAction(null);
    setEditingCase(false);
    setErrorMsg(null);
    setSaveStatusMsg(null);
    setReplayStatus(null);
    setTeamPage(1);
  }, [userKey, userRole, storageMode]);

  const loadTeamCaseDetail = useCallback(
    async (caseId: string) => {
      const reqId = ++detailSeqRef.current;
      try {
        const detail = await serverClient.getCaseDetail(caseId);
        if (detailSeqRef.current !== reqId) return;
        applyTeamCaseDetail(detail);
      } catch (err) {
        if (detailSeqRef.current !== reqId) return;
        if ((err as Error)?.name === "AbortError") return;
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "Gagal memuat detail kasus Tim Admin.",
        );
      }
    },
    [serverClient, applyTeamCaseDetail],
  );

  const loadAll = useCallback(async () => {
    const reqId = ++loadSeqRef.current;
    activeAbortRef.current?.abort();
    const ac = new AbortController();
    activeAbortRef.current = ac;
    setLoading(true);
    setErrorMsg(null);

    try {
      if (storageMode === "team_admin") {
        const status = await serverClient.getStatus(ac.signal);
        if (loadSeqRef.current !== reqId) return;
        setTeamStatus(status);
        if (!status.schema_ready) {
          setCases([]);
          setTeamSummaries([]);
          setRuns([]);
          setAssessments([]);
          setFeedbacks([]);
          setCorrections([]);
          setAuditEvents([]);
          setSelectedCaseId(null);
          setErrorMsg(status.message);
          return;
        }
        const listRes = await serverClient.listCases(
          {
            page: teamPage,
            pageSize: 20,
            includeArchived,
            search,
            theme: themeFilter,
            origin: originFilter,
            profile: profileFilter,
            model: modelFilter,
            buildId: buildFilter,
            verdict: verdictFilter,
            fromDate: fromDateFilter || undefined,
            toDate: toDateFilter || undefined,
          },
          ac.signal,
        );
        if (loadSeqRef.current !== reqId) return;
        setTeamSummaries(listRes.items);
        setTeamTotal(listRes.total);
        setTeamHasMore(listRes.has_more);
        const mappedCases: EvaluationCase[] = listRes.items.map((item) => ({
          id: item.id,
          title: item.title,
          objective: item.objective,
          question: item.question,
          theme: item.theme,
          task_type: item.task_type,
          origin: item.origin,
          entry_source: item.entry_source,
          success_criteria: [],
          expected_sources: [],
          expected_calculator: null,
          requires_partial_disclosure: false,
          tags: item.tags,
          curation: item.curation,
          revision: item.revision,
          archived_at: item.archived_at,
          archive_reason: item.archive_reason,
          created_by_label: item.created_by_label,
          updated_by_label: item.updated_by_label,
          archived_by_label: item.archived_by_label,
          created_at: item.created_at,
          updated_at: item.updated_at,
          schema_version: item.schema_version,
          rubric_version: item.rubric_version,
        }));
        setCases(mappedCases);
        setSelectedCaseId((prev) =>
          prev && mappedCases.some((c) => c.id === prev)
            ? prev
            : mappedCases[0]?.id ?? null,
        );
        return;
      }

      const snap = await repository.syncVersion();
      if (loadSeqRef.current !== reqId) return;
      setCases(snap.cases);
      setRuns(snap.runs);
      setAssessments(snap.assessments);
      setFeedbacks(snap.feedbacks);
      setCorrections(snap.corrections);
      setAuditEvents([]);
      setSelectedCaseId((prev) =>
        prev && snap.cases.some((c) => c.id === prev) ? prev : snap.cases[0]?.id ?? null,
      );
    } catch (err) {
      if (loadSeqRef.current !== reqId) return;
      if ((err as Error)?.name === "AbortError") return;
      if (err instanceof QualityServerError && (err.code === "unauthorized" || err.code === "forbidden")) {
        setCases([]);
        setTeamSummaries([]);
        setRuns([]);
        setAssessments([]);
        setFeedbacks([]);
        setCorrections([]);
        setAuditEvents([]);
        setSelectedCaseId(null);
      }
      setErrorMsg(
        err instanceof Error
          ? err.message
          : storageMode === "team_admin"
            ? "Gagal memuat ruang Quality Lab Tim Admin. Penyimpanan tidak dialihkan ke perangkat."
            : "Gagal memuat repositori Response Quality Lab.",
      );
    } finally {
      if (loadSeqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [
    storageMode,
    serverClient,
    repository,
    teamPage,
    includeArchived,
    search,
    themeFilter,
    originFilter,
    profileFilter,
    modelFilter,
    buildFilter,
    verdictFilter,
    fromDateFilter,
    toDateFilter,
  ]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (storageMode !== "team_admin" || !selectedCaseId) return;
    void loadTeamCaseDetail(selectedCaseId);
  }, [storageMode, selectedCaseId, loadTeamCaseDetail]);

  const distinctModels = useMemo(
    () =>
      [...new Set(runs.map((r) => r.metadata.model.value).filter((m) => m && m !== "unknown"))].sort(),
    [runs],
  );
  const distinctBuilds = useMemo(
    () =>
      [...new Set(runs.map((r) => r.metadata.build_id.value).filter((b) => b && b !== "unknown"))].sort(),
    [runs],
  );

  const filteredCases = useMemo(() => {
    if (storageMode === "team_admin") return cases;
    return filterQualityCases(cases, runs, assessments, feedbacks, {
      search,
      profile: profileFilter,
      model: modelFilter,
      build_id: buildFilter,
      theme: themeFilter,
      origin: originFilter,
      verdict: verdictFilter,
      from_date: fromDateFilter || undefined,
      to_date: toDateFilter || undefined,
    });
  }, [
    storageMode,
    cases,
    runs,
    assessments,
    feedbacks,
    search,
    profileFilter,
    modelFilter,
    buildFilter,
    themeFilter,
    originFilter,
    verdictFilter,
    fromDateFilter,
    toDateFilter,
  ]);

  const selectedCase = useMemo(
    () => cases.find((c) => c.id === selectedCaseId) ?? null,
    [cases, selectedCaseId],
  );

  const caseRuns = useMemo(
    () =>
      selectedCase
        ? runs
            .filter((r) => r.case_id === selectedCase.id)
            .sort((a, b) => a.run_number - b.run_number)
        : [],
    [runs, selectedCase],
  );

  useEffect(() => {
    if (caseRuns.length === 0) {
      setBaselineRunId("");
      setCandidateRunId("");
      return;
    }
    setBaselineRunId((prev) =>
      caseRuns.some((r) => r.id === prev) ? prev : caseRuns[0].id,
    );
    setCandidateRunId((prev) =>
      caseRuns.some((r) => r.id === prev)
        ? prev
        : caseRuns[caseRuns.length - 1].id,
    );
  }, [caseRuns]);

  const baselineRun = caseRuns.find((r) => r.id === baselineRunId) ?? caseRuns[0] ?? null;
  const candidateRun =
    caseRuns.find((r) => r.id === candidateRunId) ?? caseRuns[caseRuns.length - 1] ?? null;

  const baseAssessments = useMemo(
    () => (baselineRun ? assessments.filter((a) => a.run_id === baselineRun.id) : []),
    [assessments, baselineRun],
  );
  const candAssessments = useMemo(
    () => (candidateRun ? assessments.filter((a) => a.run_id === candidateRun.id) : []),
    [assessments, candidateRun],
  );

  const comparison = useMemo(() => {
    if (!selectedCase || !baselineRun || !candidateRun || baselineRun.id === candidateRun.id) return null;
    const baseWithChecks = ensureRunAutomatedChecks(selectedCase, baselineRun);
    const candWithChecks = ensureRunAutomatedChecks(selectedCase, candidateRun);
    return compareRuns(
      baseWithChecks,
      candWithChecks,
      baseAssessments,
      candAssessments,
      selectedEvaluator,
      selectedCase,
    );
  }, [selectedCase, baselineRun, candidateRun, baseAssessments, candAssessments, selectedEvaluator]);

  const activeRun = candidateRun ?? baselineRun;
  const activeRunAssessments = useMemo(
    () => (activeRun ? assessments.filter((a) => a.run_id === activeRun.id) : []),
    [assessments, activeRun],
  );
  const activeRunFeedbacks = useMemo(() => {
    if (!activeRun) return [];
    const runFbs = feedbacks.filter((f) => f.run_id === activeRun.id);
    const supersededIds = new Set(
      runFbs
        .map((f) => f.supersedes_feedback_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    return runFbs.filter((f) => !supersededIds.has(f.id));
  }, [feedbacks, activeRun]);
  const caseCorrections = useMemo(
    () => (selectedCase ? corrections.filter((c) => c.case_id === selectedCase.id) : []),
    [corrections, selectedCase],
  );

  const disagreement = useMemo(
    () =>
      selectedCase
        ? summarizeEvaluatorDisagreement(activeRunAssessments, selectedCase.task_type)
        : null,
    [selectedCase, activeRunAssessments],
  );

  const latencySummary = useMemo(() => computeLatencySummary(caseRuns), [caseRuns]);
  const failurePatterns = useMemo(
    () => analyzeFailurePatterns(cases, runs, assessments, feedbacks),
    [cases, runs, assessments, feedbacks],
  );
  const recommendations = useMemo(
    () => buildActionRecommendations(failurePatterns),
    [failurePatterns],
  );
  const curatedGroups = useMemo(() => listCasesByCuratedCollection(cases), [cases]);

  const openReplayPreview = () => {
    // NEVER pre-fill app_version, build_id, or corpus_version from baselineRun.
    // Leaving fields empty records explicit `unknown` provenance on the new replay run.
    setReplayAppVersion("");
    setReplayBuildId("");
    setReplayCorpusVersion("");
    setReplayPreviewOpen(true);
  };

  const toggleReplayCaseSelection = (caseId: string) => {
    setSelectedReplayCaseIds((prev) =>
      prev.includes(caseId) ? prev.filter((id) => id !== caseId) : [...prev, caseId],
    );
  };

  const replayTargets = useMemo(() => {
    if (selectedReplayCaseIds.length > 0) {
      return selectedReplayCaseIds
        .map((cid) => {
          const c = cases.find((x) => x.id === cid);
          if (!c) return null;
          const r = runs
            .filter((x) => x.case_id === cid)
            .sort((a, b) => a.run_number - b.run_number)[0];
          return r ? { caseItem: c, baselineRun: r } : null;
        })
        .filter((x): x is { caseItem: EvaluationCase; baselineRun: EvaluationRun } => x !== null);
    }
    return selectedCase && baselineRun ? [{ caseItem: selectedCase, baselineRun }] : [];
  }, [selectedReplayCaseIds, cases, runs, selectedCase, baselineRun]);

  const handleConfirmedReplay = async () => {
    if (replayTargets.length === 0 || replaying) return;
    setReplaying(true);
    setReplayStatus(
      replayTargets.length > 1
        ? `Menjalankan ${replayTargets.length} kasus uji ulang berurutan melalui /api/chat/stream…`
        : "Menjalankan uji ulang terisolasi melalui /api/chat/stream…",
    );
    try {
      const commonOpts = {
        apiFetchImpl: apiFetch,
        ...(storageMode === "team_admin"
          ? {
              persistRun: async (run: EvaluationRun) => {
                const detail = await serverClient.addRun(run.case_id, { run });
                applyTeamCaseDetail(detail);
                return detail.runs[detail.runs.length - 1];
              },
            }
          : { repository }),
        appVersion: replayAppVersion.trim() || undefined,
        buildId: replayBuildId.trim() || undefined,
        corpusVersion: replayCorpusVersion.trim() || undefined,
      };
      if (replayTargets.length === 1) {
        const res = await replayCaseViaActualChat(
          replayTargets[0].caseItem,
          replayTargets[0].baselineRun,
          commonOpts,
        );
        setReplayStatus(
          `Uji ulang selesai (${res.run.terminal_status}) di ruang terisolasi ${res.isolated_room_id}. Putaran #${res.run.run_number} tersimpan — menunggu penilaian evaluator.${res.context_limitation_note ? ` Catatan keterbatasan: ${res.context_limitation_note}` : ""}`,
        );
      } else {
        const results = await replayMultipleCasesSequentially(replayTargets, {
          ...commonOpts,
          onProgress: (idx, total, c) => {
            setReplayStatus(`Menjalankan uji ulang ${idx + 1}/${total}: ${c.title}…`);
          },
        });
        const limitedCount = results.filter((r) => Boolean(r.context_limitation_note)).length;
        setReplayStatus(
          `Uji ulang berurutan selesai untuk ${results.length}/${replayTargets.length} kasus di ruang terisolasi.${limitedCount > 0 ? ` ${limitedCount} kasus memiliki keterbatasan konteks/state server.` : ""}`,
        );
        setSelectedReplayCaseIds([]);
      }
      setReplayPreviewOpen(false);
      await loadAll();
    } catch (err) {
      setReplayStatus(
        `Uji ulang gagal: ${err instanceof Error ? err.message : "Kesalahan tidak diketahui."}`,
      );
    } finally {
      setReplaying(false);
    }
  };

  const handleApproveCollection = async (collection: CurationCollection) => {
    if (!selectedCase) return;
    setCurationMsg(null);
    try {
      const updated = approveCaseForCollection({
        caseItem: selectedCase,
        collection,
        actor: storageMode === "team_admin" ? "Tim Admin" : userKey,
        sourceVerified: curationSourceChecked,
        reason: curationReason || `Penandaan manual ke koleksi ${collection}`,
        run: activeRun,
        preferredRunId: baselineRun?.id ?? null,
        rejectedRunId: candidateRun?.id ?? null,
      });
      if (storageMode === "team_admin") {
        const detail = await serverClient.updateCase(selectedCase.id, {
          expected_revision: selectedCase.revision,
          curation: updated.curation,
        });
        applyTeamCaseDetail(detail);
        setSaveStatusMsg(`Tersimpan ke Tim Admin (revisi ${detail.case_item.revision}).`);
      } else {
        await repository.saveCase(updated, {
          allowUpdate: true,
          expectedRevision: selectedCase.revision,
        });
      }
      setCurationReason("");
      setCurationMsg(`Kasus ditandai ke koleksi "${collection}".`);
      await loadAll();
    } catch (err) {
      setCurationMsg(err instanceof Error ? err.message : "Gagal menyetujui kurasi.");
    }
  };

  const handleRevokeCollection = async (collection: CurationCollection) => {
    if (!selectedCase) return;
    setCurationMsg(null);
    try {
      const updated = revokeCaseFromCollection({
        caseItem: selectedCase,
        collection,
        actor: storageMode === "team_admin" ? "Tim Admin" : userKey,
        reason: curationReason || "Dicabut secara manual oleh pengguna.",
      });
      if (storageMode === "team_admin") {
        const detail = await serverClient.updateCase(selectedCase.id, {
          expected_revision: selectedCase.revision,
          curation: updated.curation,
        });
        applyTeamCaseDetail(detail);
        setSaveStatusMsg(`Tersimpan ke Tim Admin (revisi ${detail.case_item.revision}).`);
      } else {
        await repository.saveCase(updated, {
          allowUpdate: true,
          expectedRevision: selectedCase.revision,
        });
      }
      setCurationMsg(`Penandaan "${collection}" dicabut dengan jejak riwayat.`);
      await loadAll();
    } catch (err) {
      setCurationMsg(err instanceof Error ? err.message : "Gagal mencabut kurasi.");
    }
  };

  const handleAddFeedback = async () => {
    setFbStatus(null);
    if (!selectedCase || !activeRun || !fbText.trim()) return;
    try {
      const fb: HumanFeedback = {
        id: createStableQualityId("fb"),
        case_id: selectedCase.id,
        run_id: activeRun.id,
        author_role: fbRole,
        author_label: fbRole === "supervisor" ? "Atasan" : fbRole === "developer" ? "Pengembang" : "Penguji",
        original_narrative: fbText.trim(),
        optional_score: null,
        ai_interpreted_categories: [],
        version: 1,
        supersedes_feedback_id: null,
        created_at: new Date().toISOString(),
        schema_version: QUALITY_SCHEMA_VERSION,
      };
      if (storageMode === "team_admin") {
        const detail = await serverClient.addFeedback(selectedCase.id, activeRun.id, fb);
        applyTeamCaseDetail(detail);
        setSaveStatusMsg(`Narasi tersimpan di Tim Admin (revisi ${detail.case_item.revision}).`);
      } else {
        await repository.addFeedback(fb);
      }
      setFbText("");
      setFbStatus("Narasi asli tersimpan (tanpa skor angka).");
      await loadAll();
    } catch (err) {
      setFbStatus(err instanceof Error ? err.message : "Gagal menyimpan narasi.");
    }
  };

  const handleAddFeedbackCategory = async (fb: HumanFeedback) => {
    const label = (catDraftByFb[fb.id] || "").trim();
    if (!label) return;
    const stage: FailureStage = catStageByFb[fb.id] || "synthesis";
    const nextProposal: AiCategoryProposal = {
      id: createStableQualityId("cat"),
      category: label,
      stage,
      status: "proposed",
    };
    const nextCats = [...(fb.ai_interpreted_categories || []), nextProposal];
    try {
      if (storageMode === "team_admin" && selectedCase) {
        const detail = await serverClient.updateFeedbackCategories(selectedCase.id, fb.id, {
          expected_revision: selectedCase.revision,
          ai_interpreted_categories: nextCats,
        });
        applyTeamCaseDetail(detail);
      } else {
        await repository.updateFeedbackCategories(fb.id, nextCats);
      }
      setCatDraftByFb((prev) => ({ ...prev, [fb.id]: "" }));
      await loadAll();
    } catch (err) {
      setFbStatus(err instanceof Error ? err.message : "Gagal menambahkan kategori interpretasi.");
    }
  };

  const handleFeedbackCategoryDecision = async (
    fb: HumanFeedback,
    catId: string,
    status: "accepted" | "corrected" | "rejected",
  ) => {
    const correctedText = (catCorrectDraft[catId] || "").trim();
    if (status === "corrected" && !correctedText) {
      setFbStatus("Isi label kategori koreksi terlebih dahulu sebelum menyimpan koreksi.");
      return;
    }
    const nextList = (fb.ai_interpreted_categories || []).map((c) =>
      c.id === catId
        ? {
            ...c,
            status,
            ...(status === "corrected"
              ? { corrected_category: correctedText, corrected_at: new Date().toISOString() }
              : { corrected_at: new Date().toISOString() }),
          }
        : c,
    );
    try {
      if (storageMode === "team_admin" && selectedCase) {
        const detail = await serverClient.updateFeedbackCategories(selectedCase.id, fb.id, {
          expected_revision: selectedCase.revision,
          ai_interpreted_categories: nextList,
        });
        applyTeamCaseDetail(detail);
      } else {
        await repository.updateFeedbackCategories(fb.id, nextList);
      }
      setFbStatus(`Kategori interpretasi diperbarui (${status}); narasi asli tetap utuh.`);
      await loadAll();
    } catch (err) {
      setFbStatus(err instanceof Error ? err.message : "Gagal memperbarui kategori.");
    }
  };

  const handleAddVerifiedCorrection = async () => {
    setCorrStatus(null);
    if (!selectedCase || !activeRun) return;
    if (!corrTitle.trim() || !corrDesc.trim()) {
      setCorrStatus("Judul dan deskripsi koreksi wajib diisi.");
      return;
    }
    try {
      if (storageMode === "team_admin") {
        const detail = await serverClient.addCorrection(selectedCase.id, activeRun.id, {
          title: corrTitle.trim(),
          description: corrDesc.trim(),
          source_evidence_checked: corrSourceChecked,
        });
        applyTeamCaseDetail(detail);
        setSaveStatusMsg(`Koreksi terverifikasi tersimpan di Tim Admin (revisi ${detail.case_item.revision}).`);
      } else {
        const correction: VerifiedCorrection = {
          id: createStableQualityId("corr"),
          case_id: selectedCase.id,
          run_id: activeRun.id,
          title: corrTitle.trim(),
          description: corrDesc.trim(),
          approved_by: userKey,
          approved_at: new Date().toISOString(),
          source_evidence_checked: corrSourceChecked,
          status: "approved",
          version: caseCorrections.length + 1,
          supersedes_correction_id: null,
          created_at: new Date().toISOString(),
          schema_version: QUALITY_SCHEMA_VERSION,
        };
        await repository.addCorrection(correction);
      }
      setCorrTitle("");
      setCorrDesc("");
      setCorrSourceChecked(false);
      setCorrStatus("Koreksi terverifikasi disimpan dan disetujui.");
      await loadAll();
    } catch (err) {
      setCorrStatus(err instanceof Error ? err.message : "Gagal menyimpan koreksi.");
    }
  };

  const handleRevokeCorrection = async (correctionId: string) => {
    setCorrStatus(null);
    try {
      if (storageMode === "team_admin" && selectedCase) {
        const detail = await serverClient.revokeCorrection(
          selectedCase.id,
          correctionId,
          {
            expected_revision: selectedCase.revision,
            reason: "Dicabut secara manual oleh Admin.",
          },
        );
        applyTeamCaseDetail(detail);
      } else {
        await repository.revokeCorrection(correctionId, "Dicabut secara manual oleh pengguna.");
      }
      setCorrStatus("Status koreksi dicabut dengan jejak riwayat.");
      await loadAll();
    } catch (err) {
      setCorrStatus(err instanceof Error ? err.message : "Gagal mencabut koreksi.");
    }
  };

  const handleDeleteCase = async (caseId: string) => {
    if (storageMode === "team_admin") return; // No permanent delete in Team Admin mode
    try {
      await repository.deleteCase(caseId, { confirmed: true });
      setConfirmDeleteId(null);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal menghapus kasus.");
    }
  };

  const handleArchiveOrRestoreCase = async (mode: "archive" | "restore") => {
    if (storageMode !== "team_admin" || !selectedCase) return;
    setErrorMsg(null);
    try {
      const payload = {
        expected_revision: selectedCase.revision,
        confirmed: true,
        reason: archiveReason.trim() || undefined,
      };
      const detail =
        mode === "archive"
          ? await serverClient.archiveCase(selectedCase.id, payload)
          : await serverClient.restoreCase(selectedCase.id, payload);
      applyTeamCaseDetail(detail);
      setConfirmArchiveAction(null);
      setArchiveReason("");
      setSaveStatusMsg(
        mode === "archive"
          ? `Kasus diarsipkan bersama pada revisi ${detail.case_item.revision}.`
          : `Kasus dipulihkan pada revisi ${detail.case_item.revision}.`,
      );
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal mengubah status arsip kasus.");
    }
  };

  const handleSaveCaseEdit = async () => {
    if (storageMode !== "team_admin" || !selectedCase) return;
    setErrorMsg(null);
    try {
      const detail = await serverClient.updateCase(selectedCase.id, {
        expected_revision: selectedCase.revision,
        title: editTitle.trim(),
        objective: editObjective.trim(),
      });
      applyTeamCaseDetail(detail);
      setEditingCase(false);
      setSaveStatusMsg(`Perubahan kasus tersimpan (revisi ${detail.case_item.revision}).`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memperbarui kasus.");
    }
  };

  if (loading) {
    return (
      <div className="q-lab-state" role="status">
        Memuat JST Response Quality Lab…
      </div>
    );
  }

  return (
    <div className="q-lab-root">
      <div className="q-mode-bar" role="region" aria-label="Pemilih ruang penyimpanan Quality Lab">
        <div className="q-mode-switcher" role="tablist" aria-label="Mode penyimpanan">
          <button
            type="button"
            role="tab"
            aria-selected={storageMode === "device"}
            className={`q-mode-btn ${storageMode === "device" ? "active" : ""}`}
            onClick={() => setStorageMode("device")}
          >
            Perangkat ini (Lokal)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={storageMode === "team_admin"}
            className={`q-mode-btn ${storageMode === "team_admin" ? "active" : ""}`}
            onClick={() => setStorageMode("team_admin")}
          >
            Tim Admin (Server Bersama)
          </button>
        </div>
        <div className="q-mode-meta">
          {storageMode === "team_admin" ? (
            <span>
              Profil server: <strong>{teamStatus?.profile ?? "—"}</strong> · Pembelajaran: <strong>Nonaktif</strong>
            </span>
          ) : (
            <span>Ruang terisolasi per akun pada browser ini</span>
          )}
        </div>
      </div>

      {storageMode === "team_admin" ? (
        <div className="q-notice-warn" role="note">
          <div>{QUALITY_TEAM_AUDIENCE_NOTICE}</div>
          <div style={{ marginTop: 4 }}>{QUALITY_SENSITIVE_DATA_WARNING}</div>
        </div>
      ) : (
        <div className="q-notice-info">{QUALITY_STORAGE_WARNING}</div>
      )}

      {saveStatusMsg && (
        <div className="q-status-ok" role="status">
          {saveStatusMsg}
        </div>
      )}

      {errorMsg && (
        <div className="q-status-err" role="alert">
          {errorMsg}{" "}
          <button type="button" className="q-btn" onClick={() => void loadAll()}>
            Muat ulang
          </button>
        </div>
      )}

      <div className="q-lab-topbar">
        <div className="q-subtab-row">
          <button
            type="button"
            className={`q-subtab ${labView === "cases" ? "active" : ""}`}
            onClick={() => setLabView("cases")}
          >
            Daftar Kasus & Perbandingan ({cases.length})
          </button>
          <button
            type="button"
            className={`q-subtab ${labView === "admin_test" ? "active" : ""}`}
            onClick={() => setLabView("admin_test")}
          >
            Pengujian
          </button>
          <button
            type="button"
            className={`q-subtab ${labView === "exchange" ? "active" : ""}`}
            onClick={() => setLabView("exchange")}
          >
            Ekspor, Impor &amp; Cadangan
          </button>
          <button
            type="button"
            className={`q-subtab ${labView === "insights" ? "active" : ""}`}
            onClick={() => setLabView("insights")}
          >
            Analisis &amp; Kurasi ({failurePatterns.length})
          </button>
        </div>
        <div className="q-toolbar-row">
          {onOpenLegacyArchive && (
            <button
              type="button"
              className="q-btn"
              onClick={onOpenLegacyArchive}
              title="Buka arsip baca-saja riwayat benchmark lama"
            >
              Riwayat evaluasi lama
            </button>
          )}
          <button type="button" className="q-btn" onClick={() => void loadAll()}>
            Segarkan Data
          </button>
        </div>
      </div>

      {labView === "admin_test" ? (
        <AdminTestPanel
          userKey={userKey}
          workspaceKey={workspaceKey}
          storageMode={storageMode}
          onStorageModeChange={setStorageMode}
          serverClient={serverClient}
          onCaseSaved={() => {
            void loadAll();
            setLabView("cases");
          }}
        />
      ) : labView === "exchange" ? (
        <EvaluationExchange
          repository={repository}
          storageMode={storageMode}
          serverClient={serverClient}
          selectedCase={selectedCase}
          selectedRun={activeRun}
          existingAssessments={activeRunAssessments}
          onDataChanged={() => void loadAll()}
        />
      ) : labView === "insights" ? (
        <div className="q-case-detail">
          <div className="q-section-card">
            <h3>Analisis Pola Kegagalan per Tahap Pipeline</h3>
            {failurePatterns.length === 0 ? (
              <p className="q-muted">Belum ada pola kegagalan yang tercatat.</p>
            ) : (
              <div className="q-table-wrap">
                <table className="q-table">
                  <thead>
                    <tr>
                      <th>Tahap</th>
                      <th>Kasus Unik / Penyebut</th>
                      <th>Keyakinan</th>
                      <th>Rekomendasi Tindakan</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recommendations.map((rec) => (
                      <tr key={rec.id}>
                        <td><strong>{rec.stage_label}</strong></td>
                        <td>{rec.unique_case_count} / {rec.denominator_cases}</td>
                        <td>{rec.confidence}</td>
                        <td>
                          {rec.action_summary}
                          <div className="q-muted">Kasus asal: {rec.traceable_case_ids.join(", ")}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="q-section-card">
            <h3>Koleksi Aset Pembelajaran Terkurasi (Persetujuan Manual Pengguna)</h3>
            <p className="q-muted">
              Tidak ada promosi otomatis, perubahan model, pengiriman data eksternal, atau modifikasi korpus RAG.
            </p>
            <div className="q-filter-grid">
              <div><strong>Jawaban Acuan Terverifikasi:</strong> {curatedGroups.verified_reference.length} kasus</div>
              <div><strong>Kasus Kegagalan:</strong> {curatedGroups.failure_case.length} kasus</div>
              <div><strong>Pasangan Preferensi:</strong> {curatedGroups.preference_pair.length} kasus</div>
              <div><strong>Suite Regresi:</strong> {curatedGroups.regression_suite.length} kasus</div>
            </div>

            {selectedCase && (
              <div className="q-redaction-summary">
                <strong>Kelola Kurasi untuk: {selectedCase.title}</strong>
                <label className="q-check-item">
                  <input
                    type="checkbox"
                    checked={curationSourceChecked}
                    onChange={(e) => setCurationSourceChecked(e.target.checked)}
                  />
                  <span>Saya telah memeriksa bukti sumber regulasi secara langsung (wajib untuk Jawaban Acuan Terverifikasi)</span>
                </label>
                <input
                  type="text"
                  value={curationReason}
                  onChange={(e) => setCurationReason(e.target.value)}
                  placeholder="Alasan persetujuan / pencabutan kurasi…"
                />
                <div className="q-toolbar-row">
                  {(["verified_reference", "failure_case", "preference_pair", "regression_suite"] as CurationCollection[]).map(
                    (col) => {
                      const active = selectedCase.curation?.collections?.includes(col);
                      return (
                        <button
                          key={col}
                          type="button"
                          className={`q-btn ${active ? "danger" : "primary"}`}
                          onClick={() =>
                            void (active ? handleRevokeCollection(col) : handleApproveCollection(col))
                          }
                        >
                          {active ? `Cabut ${col}` : `Setujui ${col}`}
                        </button>
                      );
                    },
                  )}
                </div>
                {curationMsg && <div className="q-status-ok">{curationMsg}</div>}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="q-lab-layout">
          <aside className="q-case-sidebar">
            <div className="q-filters-col">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari kasus, pertanyaan, narasi…"
                aria-label="Cari kasus kualitas respons"
              />
              <div className="q-filter-grid">
                <select value={profileFilter} onChange={(e) => setProfileFilter(e.target.value)} aria-label="Filter profil">
                  <option value="ALL">Semua profil</option>
                  <option value="original">original</option>
                  <option value="lite">lite</option>
                  <option value="unknown">unknown</option>
                </select>
                <select value={themeFilter} onChange={(e) => setThemeFilter(e.target.value)} aria-label="Filter tema">
                  <option value="ALL">Semua tema</option>
                  <option value="PBB-P2">PBB-P2</option>
                  <option value="PBJT">PBJT</option>
                  <option value="BPHTB">BPHTB</option>
                  <option value="REKLAME">REKLAME</option>
                  <option value="PAT">PAT</option>
                </select>
                <select value={originFilter} onChange={(e) => setOriginFilter(e.target.value)} aria-label="Filter asal">
                  <option value="ALL">Semua asal</option>
                  <option value="normal_chat">Chat biasa</option>
                  <option value="planned_test">Uji terencana</option>
                  <option value="leader_session">Sesi atasan</option>
                  <option value="historical_import">Historis</option>
                  <option value="regression_replay">Replay</option>
                </select>
                <select value={verdictFilter} onChange={(e) => setVerdictFilter(e.target.value)} aria-label="Filter status">
                  <option value="ALL">Semua status</option>
                  <option value="PASS">PASS</option>
                  <option value="PASS WITH NOTES">PASS WITH NOTES</option>
                  <option value="FAIL">FAIL</option>
                  <option value="UNVERIFIED">UNVERIFIED</option>
                  <option value="AWAITING">Menunggu penilaian</option>
                </select>
                <select value={modelFilter} onChange={(e) => setModelFilter(e.target.value)} aria-label="Filter model">
                  <option value="ALL">Semua model</option>
                  {distinctModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <select value={buildFilter} onChange={(e) => setBuildFilter(e.target.value)} aria-label="Filter build">
                  <option value="ALL">Semua build</option>
                  {distinctBuilds.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  value={fromDateFilter}
                  onChange={(e) => setFromDateFilter(e.target.value)}
                  aria-label="Filter tanggal mulai"
                  title="Dari tanggal"
                />
                <input
                  type="date"
                  value={toDateFilter}
                  onChange={(e) => setToDateFilter(e.target.value)}
                  aria-label="Filter tanggal akhir"
                  title="Sampai tanggal"
                />
              </div>
              {storageMode === "team_admin" && (
                <label className="q-check-item">
                  <input
                    type="checkbox"
                    checked={includeArchived}
                    onChange={(e) => {
                      setIncludeArchived(e.target.checked);
                      setTeamPage(1);
                    }}
                  />
                  <span>Tampilkan kasus yang diarsipkan</span>
                </label>
              )}
              {selectedReplayCaseIds.length > 0 && (
                <button
                  type="button"
                  className="q-btn primary"
                  disabled={replaying}
                  onClick={openReplayPreview}
                >
                  Pratinjau Uji Ulang Terpilih ({selectedReplayCaseIds.length})
                </button>
              )}
            </div>

            {filteredCases.length === 0 ? (
              <div className="q-empty-box">
                <p>
                  {cases.length === 0
                    ? 'Belum ada kasus di Response Quality Lab. Jalankan "Uji Jalur Chat Aktual" lalu klik "Simpan ke Quality Lab", atau impor kasus historis.'
                    : "Tidak ada kasus yang cocok dengan filter saat ini."}
                </p>
              </div>
            ) : (
              <div className="q-case-list">
                {filteredCases.map((c) => {
                  const summary = storageMode === "team_admin"
                    ? teamSummaries.find((s) => s.id === c.id)
                    : undefined;
                  const rCount = summary ? summary.run_count : runs.filter((r) => r.case_id === c.id).length;
                  const aCount = summary ? summary.assessment_count : assessments.filter((a) => a.case_id === c.id).length;
                  const checked = selectedReplayCaseIds.includes(c.id);
                  return (
                    <div key={c.id} className={`q-case-item ${c.id === selectedCaseId ? "active" : ""}`}>
                      <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleReplayCaseSelection(c.id)}
                          aria-label={`Pilih kasus ${c.title} untuk uji ulang berurutan`}
                        />
                        <button
                          type="button"
                          style={{ flex: 1, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit" }}
                          onClick={() => setSelectedCaseId(c.id)}
                        >
                          <strong>
                            {c.title}
                            {c.archived_at && <span className="q-archive-badge">Arsip</span>}
                          </strong>
                          <div>
                            <small>
                              {c.theme} · {c.origin} · {rCount} putaran · {aCount} penilaian
                              {c.updated_by_label ? ` · Oleh ${c.updated_by_label}` : ""}
                            </small>
                          </div>
                        </button>
                      </div>
                    </div>
                  );
                })}
                {storageMode === "team_admin" && (teamPage > 1 || teamHasMore) && (
                  <div className="q-pagination-row">
                    <button
                      type="button"
                      className="q-btn"
                      disabled={teamPage <= 1}
                      onClick={() => setTeamPage((p) => Math.max(1, p - 1))}
                    >
                      Sebelumnya
                    </button>
                    <small className="q-muted">
                      Hal. {teamPage} (total {teamTotal})
                    </small>
                    <button
                      type="button"
                      className="q-btn"
                      disabled={!teamHasMore}
                      onClick={() => setTeamPage((p) => p + 1)}
                    >
                      Berikutnya
                    </button>
                  </div>
                )}
              </div>
            )}
          </aside>

          <section className="q-case-detail">
            {!selectedCase ? (
              <div className="q-empty-box">Pilih kasus di panel kiri untuk melihat detail, bukti, dan perbandingan putaran.</div>
            ) : (
              <>
                <div className="q-detail-header">
                  <div>
                    <h2>
                      {selectedCase.title}
                      {selectedCase.archived_at && <span className="q-archive-badge">Diarsipkan</span>}
                    </h2>
                    <p className="q-muted">
                      {selectedCase.theme} · {selectedCase.task_type} · Asal: {selectedCase.origin} · Rev #{selectedCase.revision}
                      {selectedCase.created_by_label && ` · Dibuat: ${selectedCase.created_by_label}`}
                      {selectedCase.updated_by_label && ` · Diubah: ${selectedCase.updated_by_label}`}
                      {selectedCase.origin === "historical_import" && " · Data historis terbatas (UNVERIFIED)"}
                    </p>
                  </div>
                  <div className="q-toolbar-row">
                    {baselineRun && !selectedCase.archived_at && (
                      <button
                        type="button"
                        className="q-btn primary"
                        disabled={replaying}
                        onClick={openReplayPreview}
                        title="Pratinjau pertanyaan dan konteks sebelum menjalankan ulang melalui /api/chat/stream"
                      >
                        {replaying ? "Menjalankan Uji Ulang…" : "Pratinjau & Uji Ulang"}
                      </button>
                    )}
                    {storageMode === "team_admin" ? (
                      <>
                        {!selectedCase.archived_at && (
                          <button
                            type="button"
                            className="q-btn"
                            onClick={() => {
                              setEditTitle(selectedCase.title);
                              setEditObjective(selectedCase.objective);
                              setEditingCase((prev) => !prev);
                            }}
                          >
                            Ubah Metadata
                          </button>
                        )}
                        {selectedCase.archived_at ? (
                          <button
                            type="button"
                            className="q-btn primary"
                            onClick={() => setConfirmArchiveAction("restore")}
                          >
                            Pulihkan Kasus
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="q-btn"
                            onClick={() => setConfirmArchiveAction("archive")}
                          >
                            Arsipkan Kasus
                          </button>
                        )}
                      </>
                    ) : confirmDeleteId === selectedCase.id ? (
                      <>
                        <button type="button" className="q-btn danger" onClick={() => void handleDeleteCase(selectedCase.id)}>
                          Konfirmasi Hapus Kasus
                        </button>
                        <button type="button" className="q-btn" onClick={() => setConfirmDeleteId(null)}>
                          Batal
                        </button>
                      </>
                    ) : (
                      <button type="button" className="q-btn" onClick={() => setConfirmDeleteId(selectedCase.id)}>
                        Hapus Kasus
                      </button>
                    )}
                  </div>
                </div>

                {storageMode === "team_admin" && editingCase && (
                  <div className="q-section-card" role="region" aria-label="Ubah metadata kasus tim">
                    <h3>Ubah Metadata Kasus (Rev #{selectedCase.revision})</h3>
                    <p className="q-muted">
                      Mengubah metadata kasus tidak mengubah jawaban asli atau bukti putaran historis.
                    </p>
                    <div className="q-form-grid">
                      <input
                        type="text"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        aria-label="Judul kasus"
                      />
                      <input
                        type="text"
                        value={editObjective}
                        onChange={(e) => setEditObjective(e.target.value)}
                        aria-label="Tujuan kasus"
                      />
                    </div>
                    <div className="q-toolbar-row" style={{ marginTop: 8 }}>
                      <button type="button" className="q-btn primary" onClick={() => void handleSaveCaseEdit()}>
                        Simpan Perubahan
                      </button>
                      <button type="button" className="q-btn" onClick={() => setEditingCase(false)}>
                        Batal
                      </button>
                    </div>
                  </div>
                )}

                {storageMode === "team_admin" && confirmArchiveAction && (
                  <div className="q-notice-warn" role="alert">
                    <div>
                      <strong>
                        {confirmArchiveAction === "archive"
                          ? "Konfirmasi Arsipkan Kasus Tim:"
                          : "Konfirmasi Pulihkan Kasus Tim:"}
                      </strong>{" "}
                      {confirmArchiveAction === "archive"
                        ? "Kasus disembunyikan dari daftar aktif seluruh Admin dan tetap dapat dipulihkan (tanpa hapus permanen)."
                        : "Kasus akan kembali aktif dan terlihat bersama oleh seluruh Admin."}
                    </div>
                    <div className="q-toolbar-row" style={{ marginTop: 8 }}>
                      <input
                        type="text"
                        value={archiveReason}
                        onChange={(e) => setArchiveReason(e.target.value)}
                        placeholder="Alasan arsip/pemulihan (opsional)…"
                        style={{ flex: 1 }}
                      />
                      <button
                        type="button"
                        className="q-btn primary"
                        onClick={() => void handleArchiveOrRestoreCase(confirmArchiveAction)}
                      >
                        {confirmArchiveAction === "archive" ? "Konfirmasi Arsipkan" : "Konfirmasi Pulihkan"}
                      </button>
                      <button
                        type="button"
                        className="q-btn"
                        onClick={() => {
                          setConfirmArchiveAction(null);
                          setArchiveReason("");
                        }}
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                )}

                <div className="q-section-card">
                  <strong>Pertanyaan:</strong>
                  <p>{selectedCase.question}</p>
                  <div className="q-muted">
                    Latensi (n={latencySummary.sample_size}): TTFT p50 {latencySummary.ttft_p50_ms ?? "—"} ms / p95{" "}
                    {latencySummary.ttft_p95_ms ?? "—"} ms · Total p50 {latencySummary.total_p50_ms ?? "—"} ms / p95{" "}
                    {latencySummary.total_p95_ms ?? "—"} ms
                  </div>
                  {replayStatus && <div className="q-notice-info">{replayStatus}</div>}
                </div>

                {replayPreviewOpen && replayTargets.length > 0 && (
                  <div className="q-section-card" role="region" aria-label="Pratinjau Uji Ulang">
                    <h3>Pratinjau &amp; Konfirmasi Uji Ulang ({replayTargets.length} kasus)</h3>
                    <p className="q-muted">
                      Pengujian ulang akan dikirim berurutan melalui <code>/api/chat/stream</code> pada ruang terisolasi (<code>eval_replay_*</code>) dengan mode capture opt-in.
                      Replay hanya mengulang pertanyaan target dengan konteks tersimpan dan <strong>tidak memulihkan cache/state server</strong> (seperti cache kalkulator room sebelumnya).
                      Kolom versi dikosongkan secara default (tidak menyalin versi putaran lama); biarkan kosong bila bukti versi tidak diketahui (<code>unknown</code>).
                    </p>
                    <div className="q-form-grid">
                      <input
                        type="text"
                        value={replayAppVersion}
                        onChange={(e) => setReplayAppVersion(e.target.value)}
                        placeholder="Versi Aplikasi (opsional, manual; kosong = unknown)"
                        aria-label="Versi aplikasi untuk uji ulang"
                      />
                      <input
                        type="text"
                        value={replayBuildId}
                        onChange={(e) => setReplayBuildId(e.target.value)}
                        placeholder="Label Build (opsional, manual; kosong = unknown)"
                        aria-label="Label build untuk uji ulang"
                      />
                      <input
                        type="text"
                        value={replayCorpusVersion}
                        onChange={(e) => setReplayCorpusVersion(e.target.value)}
                        placeholder="Versi Korpus (opsional, manual; kosong = unknown)"
                        aria-label="Versi korpus untuk uji ulang"
                      />
                    </div>
                    <ul className="q-findings-list">
                      {replayTargets.map(({ caseItem: c, baselineRun: r }) => {
                        const inspection = inspectRunContextForReplay(c, r);
                        return (
                          <li key={c.id}>
                            <strong>{c.title}</strong>: &ldquo;{r.exact_question || c.question}&rdquo;
                            <div className="q-muted">
                              Konteks tersertakan: {inspection.message_count} pesan · {inspection.reference_count} referensi · Status:{" "}
                              <code>{inspection.completeness}</code>
                              {r.selected_context?.length
                                ? ` (${r.selected_context.map((m) => `${m.role}: ${m.content.slice(0, 60)}`).join(" | ")})`
                                : ""}
                            </div>
                            {inspection.context_limitation_note && (
                              <div className="q-notice-warn" style={{ marginTop: 4 }}>
                                <strong>Keterbatasan replay:</strong> {inspection.context_limitation_note}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    <div className="q-toolbar-row">
                      <button
                        type="button"
                        className="q-btn primary"
                        disabled={replaying}
                        onClick={() => void handleConfirmedReplay()}
                      >
                        {replaying
                          ? "Menjalankan…"
                          : replayTargets.some(({ caseItem: c, baselineRun: r }) =>
                                inspectRunContextForReplay(c, r).is_legacy_missing_evidence,
                              )
                            ? "Konfirmasi & Jalankan Uji Ulang Terbatas"
                            : "Konfirmasi & Jalankan Uji Ulang"}
                      </button>
                      <button
                        type="button"
                        className="q-btn"
                        disabled={replaying}
                        onClick={() => setReplayPreviewOpen(false)}
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                )}

                {caseRuns.length >= 2 && (
                  <div className="q-section-card">
                    <h3>Perbandingan Dua Putaran</h3>
                    <div className="q-toolbar-row">
                      <label>
                        Acuan:{" "}
                        <select value={baselineRunId} onChange={(e) => setBaselineRunId(e.target.value)}>
                          {caseRuns.map((r) => (
                            <option key={r.id} value={r.id}>
                              Putaran #{r.run_number} ({r.metadata.profile.value} · {r.metadata.build_id.value})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Kandidat:{" "}
                        <select value={candidateRunId} onChange={(e) => setCandidateRunId(e.target.value)}>
                          {caseRuns.map((r) => (
                            <option key={r.id} value={r.id}>
                              Putaran #{r.run_number} ({r.metadata.profile.value} · {r.metadata.build_id.value})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Evaluator:{" "}
                        <select value={selectedEvaluator} onChange={(e) => setSelectedEvaluator(e.target.value as EvaluatorId)}>
                          <option value="antigravity">Antigravity</option>
                          <option value="codex">Codex</option>
                          <option value="chatgpt_web">ChatGPT Web</option>
                        </select>
                      </label>
                    </div>

                    {comparison && (
                      <>
                        {!comparison.comparability.comparable ? (
                          <div className="q-notice-warn">
                            <strong>Tidak sebanding (tanpa delta otomatis):</strong>{" "}
                            {comparison.comparability.reasons.join(" ")}
                          </div>
                        ) : (
                          <div className="q-notice-info">
                            <strong>Sebanding</strong> · Build: {comparison.comparability.build_label.baseline} →{" "}
                            {comparison.comparability.build_label.candidate} · Putusan: {comparison.baseline_verdict} →{" "}
                            <strong>{comparison.candidate_verdict}</strong>
                          </div>
                        )}

                        {comparison.comparability.comparable && comparison.is_regression && (
                          <div className="q-status-err" role="alert">
                            <strong>Regresi Terdeteksi:</strong> {comparison.regression_reasons.join(" ")}
                          </div>
                        )}

                        <div className="q-redaction-summary">
                          <strong>Perubahan Sitasi &amp; Angka:</strong>{" "}
                          Sitasi ditambah: {comparison.citation_number_diff.added_citations.length} · Sitasi hilang:{" "}
                          {comparison.citation_number_diff.removed_citations.length} · Angka berubah:{" "}
                          <strong>{comparison.citation_number_diff.numbers_changed ? "YA" : "TIDAK"}</strong>
                          {comparison.citation_number_diff.added_citations.length > 0 && (
                            <div className="q-muted">
                              + Sitasi baru: {comparison.citation_number_diff.added_citations.join("; ")}
                            </div>
                          )}
                          {comparison.citation_number_diff.removed_citations.length > 0 && (
                            <div className="q-muted">
                              - Sitasi hilang: {comparison.citation_number_diff.removed_citations.join("; ")}
                            </div>
                          )}
                          {comparison.citation_number_diff.numbers_changed && (
                            <div className="q-muted">
                              Angka acuan: [{comparison.citation_number_diff.baseline_numbers.join(", ") || "—"}] → Kandidat: [
                              {comparison.citation_number_diff.candidate_numbers.join(", ") || "—"}]
                            </div>
                          )}
                        </div>

                        <div className="q-side-by-side">
                          <div className="q-answer-box">
                            <strong>Acuan (Putaran #{baselineRun?.run_number})</strong>
                            <p>{baselineRun?.final_answer || "(Kosong)"}</p>
                          </div>
                          <div className="q-answer-box">
                            <strong>Kandidat (Putaran #{candidateRun?.run_number})</strong>
                            <p>{candidateRun?.final_answer || "(Kosong)"}</p>
                          </div>
                        </div>

                        {comparison.dimension_deltas && (
                          <div className="q-table-wrap">
                            <table className="q-table">
                              <thead>
                                <tr>
                                  <th>Dimensi</th>
                                  <th>Acuan</th>
                                  <th>Kandidat</th>
                                  <th>Delta</th>
                                </tr>
                              </thead>
                              <tbody>
                                {comparison.dimension_deltas
                                  .filter((d) => d.baseline_score !== null || d.candidate_score !== null)
                                  .map((row) => (
                                    <tr key={row.dimension}>
                                      <td>{row.label_id}</td>
                                      <td>{row.baseline_score ?? row.baseline_status}</td>
                                      <td>{row.candidate_score ?? row.candidate_status}</td>
                                      <td className={row.delta != null && row.delta < 0 ? "q-neg" : row.delta != null && row.delta > 0 ? "q-pos" : ""}>
                                        {row.delta == null ? "—" : row.delta > 0 ? `+${row.delta}` : row.delta}
                                      </td>
                                    </tr>
                                  ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {activeRun && (
                  <div className="q-section-card">
                    <h3>
                      Penilaian Independen — Putaran #{activeRun.run_number} ({activeRun.evidence_completeness})
                    </h3>
                    <div className="q-redaction-summary" style={{ marginBottom: 8 }}>
                      <strong>Metadata Putaran #{activeRun.run_number}:</strong>{" "}
                      Profil: <code>{activeRun.metadata.profile.value}</code> · Model:{" "}
                      <code>{activeRun.metadata.model.value}</code> · Versi Aplikasi:{" "}
                      <code>{activeRun.metadata.app_version?.value ?? "unknown"}</code> (
                      {formatProvenanceBadge(activeRun.metadata.app_version?.provenance)}) · Build:{" "}
                      <code>{activeRun.metadata.build_id.value}</code> (
                      {formatProvenanceBadge(activeRun.metadata.build_id.provenance)}) · Korpus:{" "}
                      <code>{activeRun.metadata.corpus_version.value}</code> (
                      {formatProvenanceBadge(activeRun.metadata.corpus_version.provenance)}) · Durasi:{" "}
                      <code>{activeRun.metadata.total_ms.value != null ? `${activeRun.metadata.total_ms.value} ms` : "—"}</code> · Sitasi:{" "}
                      <code>{activeRun.sources?.length ?? 0}</code> · Konteks:{" "}
                      <code>
                        {activeRun.selected_context?.length ?? 0} pesan (
                        {activeRun.metadata.context_snapshot?.completeness ?? "unknown"})
                      </code>
                      {activeRun.created_by_label ? ` · Dicatat oleh: ${activeRun.created_by_label}` : ""}
                      {activeRun.metadata.context_snapshot?.limitations &&
                        activeRun.metadata.context_snapshot.limitations.length > 0 && (
                          <div className="q-muted" style={{ marginTop: 4 }}>
                            Keterbatasan konteks: {activeRun.metadata.context_snapshot.limitations.join(" ")}
                          </div>
                        )}
                    </div>
                    {disagreement && (
                      <p className={disagreement.has_disagreement ? "q-notice-warn" : "q-muted"}>
                        {disagreement.note}
                      </p>
                    )}
                    {activeRunAssessments.length === 0 ? (
                      <p className="q-muted">Menunggu penilaian evaluator. Gunakan tab Ekspor, Impor & Cadangan untuk mengimpor hasil Codex, ChatGPT Web, atau Antigravity.</p>
                    ) : (
                      <div className="q-eval-cards">
                        {activeRunAssessments.map((a) => {
                          const guard = evaluateVerdictGuardrails(a);
                          return (
                            <article key={a.id} className="q-eval-card">
                              <div className="q-eval-card-head">
                                <strong>
                                  {a.evaluator_label} (v{a.version} · {a.evaluator_role})
                                  {a.actor_label ? ` · Sesi: ${a.actor_label}` : ""}
                                  {a.entry_source ? ` · Asal: ${a.entry_source}` : ""}
                                </strong>
                                <span className={`q-verdict is-${guard.effective_verdict.toLowerCase().replace(/\s+/g, "-")}`}>
                                  {guard.effective_verdict}
                                </span>
                              </div>
                              <p>{a.summary}</p>
                              {guard.pass_blocked && (
                                <p className="q-status-err">{guard.reasons.join(" ")}</p>
                              )}
                              {a.claim_findings.length > 0 && (
                                <ul className="q-findings-list">
                                  {a.claim_findings.map((f) => (
                                    <li key={f.id}>
                                      <strong>[{f.severity} · {f.verification_status}]</strong> {f.conflict_type}:{" "}
                                      <span>{f.claim_excerpt ? `"${f.claim_excerpt}" — ` : ""}{f.details}</span>
                                      {f.evidence_location ? ` · Lokasi bukti: ${f.evidence_location}` : ""}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    )}
                    {activeRun.sources && activeRun.sources.length > 0 && (
                      <div style={{ marginTop: 10 }}>
                        <strong>Bukti Sumber &amp; Lokasi (Putaran #{activeRun.run_number}):</strong>
                        <ul className="q-findings-list">
                          {activeRun.sources.map((src, idx) => {
                            const safeUrl =
                              src.pdf_url && (src.pdf_url.startsWith("http://") || src.pdf_url.startsWith("https://") || src.pdf_url.startsWith("/"))
                                ? src.pdf_url
                                : src.source_url && (src.source_url.startsWith("http://") || src.source_url.startsWith("https://") || src.source_url.startsWith("/"))
                                  ? src.source_url
                                  : null;
                            const locParts = [
                              src.article,
                              src.legal_path,
                              src.page != null ? `Hal. ${src.page}` : null,
                              src.sheet ? `Sheet ${src.sheet}` : null,
                              src.row != null ? `Baris ${src.row}` : null,
                            ].filter(Boolean);
                            return (
                              <li key={`${src.document_id || src.title}-${idx}`}>
                                [{src.citation_number ?? idx + 1}] <strong>{src.title}</strong>
                                {locParts.length > 0 ? ` — ${locParts.join(" · ")}` : ""}
                                {safeUrl && (
                                  <>
                                    {" "}
                                    <a href={safeUrl} target="_blank" rel="noopener noreferrer">
                                      Buka lokasi sumber
                                    </a>
                                  </>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {activeRun && (
                  <div className="q-section-card">
                    <h3>Masukan Naratif Pengembang & Atasan (Tanpa Kewajiban Skor)</h3>
                    {activeRunFeedbacks.length === 0 ? (
                      <p className="q-muted">Belum ada narasi manusia pada putaran ini.</p>
                    ) : (
                      <div className="q-feedback-list">
                        {activeRunFeedbacks.map((fb) => (
                          <div key={fb.id} className="q-feedback-item">
                            <div className="q-muted">
                              <strong>{fb.author_label}</strong> ({fb.author_role}
                              {fb.version > 1 ? ` · v${fb.version}` : ""})
                              {fb.actor_label ? ` · Pelaku: ${fb.actor_label}` : ""}
                              {fb.entry_source ? ` · Asal: ${fb.entry_source}` : ""} ·{" "}
                              {fb.optional_score != null ? `Skor opsional: ${fb.optional_score}/10` : "Tanpa skor numerik"}
                            </div>
                            <p>{fb.original_narrative}</p>
                            <div className="q-muted" style={{ marginTop: 6 }}>
                              <strong>Kategori Interpretasi AI (terpisah dari narasi asli):</strong>
                              {(fb.ai_interpreted_categories || []).length === 0 ? (
                                <span> Belum ada usulan kategori.</span>
                              ) : (
                                <ul className="q-findings-list">
                                  {(fb.ai_interpreted_categories || []).map((cat) => (
                                    <li key={cat.id}>
                                      <span>
                                        {cat.corrected_category || cat.category} ({cat.stage || "umum"}) — <strong>{cat.status}</strong>
                                      </span>{" "}
                                      <button
                                        type="button"
                                        className="q-btn"
                                        onClick={() => void handleFeedbackCategoryDecision(fb, cat.id, "accepted")}
                                      >
                                        Terima
                                      </button>{" "}
                                      <input
                                        type="text"
                                        value={catCorrectDraft[cat.id] ?? ""}
                                        onChange={(e) =>
                                          setCatCorrectDraft((prev) => ({ ...prev, [cat.id]: e.target.value }))
                                        }
                                        placeholder="Koreksi kategori…"
                                        aria-label="Koreksi kategori interpretasi"
                                        style={{ width: 150 }}
                                      />{" "}
                                      <button
                                        type="button"
                                        className="q-btn"
                                        onClick={() => void handleFeedbackCategoryDecision(fb, cat.id, "corrected")}
                                      >
                                        Koreksi
                                      </button>{" "}
                                      <button
                                        type="button"
                                        className="q-btn danger"
                                        onClick={() => void handleFeedbackCategoryDecision(fb, cat.id, "rejected")}
                                      >
                                        Tolak
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              <div className="q-toolbar-row" style={{ marginTop: 6 }}>
                                <input
                                  type="text"
                                  value={catDraftByFb[fb.id] ?? ""}
                                  onChange={(e) =>
                                    setCatDraftByFb((prev) => ({ ...prev, [fb.id]: e.target.value }))
                                  }
                                  placeholder="Tambah usulan kategori interpretasi…"
                                  aria-label="Tambah kategori interpretasi"
                                />
                                <select
                                  value={catStageByFb[fb.id] ?? "synthesis"}
                                  onChange={(e) =>
                                    setCatStageByFb((prev) => ({
                                      ...prev,
                                      [fb.id]: e.target.value as FailureStage,
                                    }))
                                  }
                                  aria-label="Tahap kategori interpretasi"
                                >
                                  <option value="retrieval">Retrieval</option>
                                  <option value="reranking">Reranking</option>
                                  <option value="synthesis">Sintesis</option>
                                  <option value="citation">Sitasi</option>
                                  <option value="calculator">Kalkulator</option>
                                  <option value="corpus_coverage">Cakupan Korpus</option>
                                </select>
                                <button
                                  type="button"
                                  className="q-btn"
                                  onClick={() => void handleAddFeedbackCategory(fb)}
                                >
                                  Usulkan Kategori
                                </button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="q-toolbar-row">
                      <select value={fbRole} onChange={(e) => setFbRole(e.target.value as HumanAuthorRole)} aria-label="Peran pemberi masukan">
                        <option value="developer">Pengembang</option>
                        <option value="supervisor">Atasan</option>
                        <option value="tester">Penguji</option>
                      </select>
                      <input
                        type="text"
                        value={fbText}
                        onChange={(e) => setFbText(e.target.value)}
                        placeholder="Tambahkan narasi asli pengembang/atasan…"
                        style={{ flex: 1 }}
                      />
                      <button type="button" className="q-btn primary" onClick={() => void handleAddFeedback()} disabled={!fbText.trim()}>
                        Simpan Narasi
                      </button>
                    </div>
                    {fbStatus && <p className="q-status-ok">{fbStatus}</p>}
                  </div>
                )}

                {activeRun && (
                  <div className="q-section-card">
                    <h3>Koreksi Terverifikasi ({caseCorrections.length})</h3>
                    {caseCorrections.length === 0 ? (
                      <p className="q-muted">Belum ada koreksi terverifikasi untuk kasus ini.</p>
                    ) : (
                      caseCorrections.map((corr) => (
                        <div key={corr.id} className="q-feedback-item">
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                            <strong>
                              {corr.title} [{corr.status}]
                            </strong>
                            {corr.status === "approved" && (
                              <button
                                type="button"
                                className="q-btn danger"
                                onClick={() => void handleRevokeCorrection(corr.id)}
                              >
                                Cabut Koreksi
                              </button>
                            )}
                          </div>
                          <p>{corr.description}</p>
                          <small className="q-muted">
                            Disetujui oleh {corr.approved_by} pada {corr.approved_at} · Bukti diperiksa:{" "}
                            {corr.source_evidence_checked ? "Ya" : "Belum"}
                            {corr.revoked_at ? ` · Dicabut: ${corr.revoked_at} (${corr.revoked_reason || ""})` : ""}
                          </small>
                        </div>
                      ))
                    )}
                    <div className="q-form-grid" style={{ marginTop: 8 }}>
                      <input
                        type="text"
                        value={corrTitle}
                        onChange={(e) => setCorrTitle(e.target.value)}
                        placeholder="Judul koreksi terverifikasi…"
                        aria-label="Judul koreksi terverifikasi"
                      />
                      <label className="q-check-item">
                        <input
                          type="checkbox"
                          checked={corrSourceChecked}
                          onChange={(e) => setCorrSourceChecked(e.target.checked)}
                        />
                        <span>Bukti sumber utama telah diperiksa</span>
                      </label>
                    </div>
                    <textarea
                      rows={2}
                      value={corrDesc}
                      onChange={(e) => setCorrDesc(e.target.value)}
                      placeholder="Deskripsi koreksi jawaban / acuan hukum yang disetujui pengguna…"
                      aria-label="Deskripsi koreksi terverifikasi"
                    />
                    <div className="q-toolbar-row" style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="q-btn primary"
                        disabled={!corrTitle.trim() || !corrDesc.trim()}
                        onClick={() => void handleAddVerifiedCorrection()}
                      >
                        Setujui &amp; Simpan Koreksi Terverifikasi
                      </button>
                    </div>
                    {corrStatus && <p className="q-status-ok">{corrStatus}</p>}
                  </div>
                )}

                {storageMode === "team_admin" && (
                  <div className="q-section-card" role="region" aria-label="Riwayat perubahan kasus tim">
                    <h3>Riwayat Perubahan Tim ({auditEvents.length})</h3>
                    {auditEvents.length === 0 ? (
                      <p className="q-muted">Belum ada catatan riwayat perubahan.</p>
                    ) : (
                      <ul className="q-history-list">
                        {auditEvents.map((evt) => (
                          <li key={evt.id}>
                            <strong>{evt.action}</strong> ({evt.entity_type} · Rev #{evt.case_revision}) · Oleh{" "}
                            <strong>{evt.actor_label}</strong> ·{" "}
                            <time>{new Date(evt.created_at).toLocaleString("id-ID", { timeZone: "Asia/Jakarta" })} WIB</time>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
