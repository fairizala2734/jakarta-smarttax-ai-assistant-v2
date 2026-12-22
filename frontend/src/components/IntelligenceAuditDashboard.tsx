"use client";

import { apiFetch, ApiRequestLimitError } from "@/lib/api";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrainIcon } from "@phosphor-icons/react/dist/csr/Brain";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CheckCircleIcon } from "@phosphor-icons/react/dist/csr/CheckCircle";
import { DatabaseIcon } from "@phosphor-icons/react/dist/csr/Database";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { FilePdfIcon } from "@phosphor-icons/react/dist/csr/FilePdf";
import { FileXlsIcon } from "@phosphor-icons/react/dist/csr/FileXls";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { SlidersHorizontalIcon } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { XCircleIcon } from "@phosphor-icons/react/dist/csr/XCircle";

import { ArrowUpRightIcon } from "@phosphor-icons/react/dist/csr/ArrowUpRight";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { SquaresFourIcon } from "@phosphor-icons/react/dist/csr/SquaresFour";
import { FoldersIcon } from "@phosphor-icons/react/dist/csr/Folders";
import { ClockCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ClockCounterClockwise";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import "@/app/dashboard.css";
import { ListIcon } from "@phosphor-icons/react/dist/csr/List";
import OperationsPanel from "@/components/OperationsPanel";
import SourceProcessingNotice from "@/components/SourceProcessingNotice";
import MarkdownImport from "@/components/MarkdownImport";
import KmUploadPanel from "@/components/KmUploadPanel";
import SourceReviewPanel from "@/components/SourceReviewPanel";
import ChunkDetailPanel from "@/components/ChunkDetailPanel";
import { UsersThreeIcon } from "@phosphor-icons/react/dist/csr/UsersThree";
import FeedbackInbox from "@/components/FeedbackInbox";
import ResponseQualityLab from "@/components/ResponseQualityLab";
import UserManagement from "@/components/UserManagement";
import { useAuth } from "@/components/AuthProvider";

import type {
  DashboardTelemetryState,
  GoldenAuditItem,
  HistoryTimelinePoint,
  RagSourceType,
  TaxDomainCode,
} from "@/types/audit";

type AdminMenuKey = "overview" | "sources" | "evaluation" | "users" | "system" | "logs";
type SystemSubTab = "health" | "config";
type StudioSource = "pdf_regulasi" | "markdown" | "excel_data" | "km_zip";

const STUDIO_TABS: { key: StudioSource; label: string }[] = [
  { key: "pdf_regulasi", label: "PDF" },
  { key: "markdown", label: "Markdown" },
  { key: "excel_data", label: "Excel / CSV" },
  { key: "km_zip", label: "Paket KM (ZIP)" },
];

const TAX_DOMAINS: TaxDomainCode[] = [
  "PBB-P2",
  "JPB",
  "PBJT",
  "BPHTB",
  "REKLAME",
  "PAT",
];

function SourceIcon({
  sourceType,
  size = 14,
}: {
  sourceType: StudioSource | RagSourceType;
  size?: number;
}) {
  if (sourceType === "km_zip") return <FoldersIcon size={size} weight="bold" />;
  if (sourceType === "markdown") return <FileTextIcon size={size} weight="bold" />;
  if (sourceType === "pdf_regulasi") {
    return <FilePdfIcon size={size} weight="bold" />;
  }
  if (sourceType === "excel_data") {
    return <FileXlsIcon size={size} weight="bold" />;
  }
  return <BrainIcon size={size} weight="bold" />;
}

const SOURCE_TYPE_LABELS: Record<RagSourceType, string> = {
  pdf_regulasi: "Dokumen PDF",
  excel_data: "Tabel Excel/CSV",
  user_reasoning: "Kasus Rujukan",
};

function DeltaPill({ delta }: { delta: number }) {
  return (
    <span
      className={`jst-delta ${delta > 0 ? "is-positive" : delta < 0 ? "is-negative" : ""}`}
      title="Perubahan dalam poin persentase"
      aria-label={`${delta >= 0 ? "Plus" : "Minus"} ${Math.abs(delta).toFixed(2)} poin persentase`}
    >
      {delta > 0 ? "+" : ""}
      {delta.toFixed(2)} pp
    </span>
  );
}

function resolveLlmOnline(hw?: DashboardTelemetryState["hardware"] | null): boolean | null {
  if (!hw) return null;
  if (typeof hw.llm_online === "boolean") return hw.llm_online;
  if (typeof hw.ollama_online === "boolean") return hw.ollama_online;
  return null;
}

function formatModeLabel(mode?: string): string {
  if (mode === "live_llm") return "Live LLM (arsip)";
  if (mode === "retrieval_only") return "Retrieval saja (arsip)";
  return mode || "—";
}

export default function IntelligenceAuditDashboard({
  onBackToChat,
  legacyEvaluationEnabled = false,
}: {
  onBackToChat?: () => void;
  legacyEvaluationEnabled?: boolean;
}) {
  const { user: memoryUser } = useAuth();
  const [navOpen, setNavOpen] = useState(false);
  const [surfaceTheme, setSurfaceTheme] = useState<"dark" | "light">("dark");
  const [page, setPage] = useState<AdminMenuKey>("overview");
  const [systemTab, setSystemTab] = useState<SystemSubTab>("health");
  const [showLegacyArchive, setShowLegacyArchive] = useState(false);
  const [chunksOpen, setChunksOpen] = useState(false);
  const firstPageRender = useRef(true);

  useEffect(() => {
    if (page !== "sources") {
      setPdfFile(null);
      setExcelFile(null);
    }
    if (page !== "evaluation") {
      setShowLegacyArchive(false);
    }
    if (firstPageRender.current) {
      firstPageRender.current = false;
      return;
    }
    document.querySelector<HTMLHeadingElement>(".jst-page-header h1")?.focus();
  }, [page, showLegacyArchive]);

  const [data, setData] = useState<DashboardTelemetryState | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [sourceProcessing, setSourceProcessing] = useState(false);
  const [isIngesting, setIsIngesting] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [activeStudioTab, setActiveStudioTab] =
    useState<StudioSource>("pdf_regulasi");

  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pdfDomain, setPdfDomain] = useState<TaxDomainCode>("PBB-P2");
  const [pdfContributor, setPdfContributor] = useState<string>("");

  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [excelDomain, setExcelDomain] = useState<TaxDomainCode>("PBB-P2");
  const [excelContributor, setExcelContributor] = useState<string>("");

  const [domainFilter, setDomainFilter] = useState<string>("ALL");
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [sourceFilter, setSourceFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});

  const telemetrySeqRef = useRef(0);
  const telemetryAbortRef = useRef<AbortController | null>(null);

  const fetchTelemetry = useCallback(async (includeDetails = false) => {
    const seq = ++telemetrySeqRef.current;
    telemetryAbortRef.current?.abort();
    const ac = new AbortController();
    telemetryAbortRef.current = ac;

    try {
      const resp = await apiFetch(`/api/rag/telemetry?include_details=${includeDetails}`, {
        signal: ac.signal,
      });
      if (telemetrySeqRef.current !== seq || ac.signal.aborted) return;
      if (resp.status === 401 || resp.status === 403) {
        const msg = "Sesi berakhir atau akses Admin tidak sah. Silakan masuk kembali.";
        if (includeDetails) {
          setArchiveError(msg);
        } else {
          setStatusBanner({ type: "error", text: msg });
        }
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json: DashboardTelemetryState = await resp.json();
      if (telemetrySeqRef.current !== seq || ac.signal.aborted) return;
      setData(json);
      setArchiveError(null);
    } catch (err: unknown) {
      if (telemetrySeqRef.current !== seq || (err as Error)?.name === "AbortError") return;
      const msg = err instanceof Error ? err.message : String(err);
      const text = err instanceof ApiRequestLimitError ? msg : `Data belum dapat dimuat. ${msg}`;
      if (includeDetails) {
        setArchiveError(text);
      } else {
        setStatusBanner({ type: "error", text });
      }
    } finally {
      if (telemetrySeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (page === "evaluation" && !legacyEvaluationEnabled) return;
    const needDetails = page === "evaluation" && legacyEvaluationEnabled && showLegacyArchive;
    void fetchTelemetry(needDetails);
  }, [fetchTelemetry, page, legacyEvaluationEnabled, showLegacyArchive, memoryUser?.id]);

  useEffect(() => {
    return () => {
      telemetrySeqRef.current += 1;
      telemetryAbortRef.current?.abort();
    };
  }, []);

  async function handlePdfSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!pdfFile || isIngesting || sourceProcessing) return;
    const submittedForm = e.currentTarget;
    window.dispatchEvent(new CustomEvent("jst-ingestion-start"));
    setIsIngesting(true);
    setStatusBanner(null);
    try {
      const formData = new FormData();
      formData.append("file", pdfFile);
      formData.append("domain", pdfDomain);
      formData.append("kontributor", pdfContributor);

      const resp = await apiFetch(`/api/rag/ingest-pdf`, {
        method: "POST",
        body: formData,
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.message || errData.detail || `HTTP ${resp.status}`);
      }
      const res = await resp.json();
      setData(res.dashboard);
      window.dispatchEvent(new Event("jst-source-uploaded"));
      setPdfFile(null);
      submittedForm.reset();
      setStatusBanner({
        type: "success",
        text: `PDF "${res.ingestion.doc_name}" aktif (${res.ingestion.chunks_ingested} bagian teks). File asli dan halaman sumber tersimpan.`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusBanner({ type: "error", text: `Ingesti PDF gagal: ${msg}` });
    } finally {
      window.dispatchEvent(new Event("jst-source-uploaded"));
      setIsIngesting(false);
      window.dispatchEvent(new Event("jst-ingestion-end"));
    }
  }

  async function handleExcelSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!excelFile || isIngesting || sourceProcessing) return;
    const submittedForm = e.currentTarget;
    window.dispatchEvent(new CustomEvent("jst-ingestion-start"));
    setIsIngesting(true);
    setStatusBanner(null);
    try {
      const formData = new FormData();
      formData.append("file", excelFile);
      formData.append("category", excelDomain);
      formData.append("kontributor", excelContributor);

      const resp = await apiFetch(`/api/rag/ingest-excel`, {
        method: "POST",
        body: formData,
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.message || errData.detail || `HTTP ${resp.status}`);
      }
      const res = await resp.json();
      setData(res.dashboard);
      window.dispatchEvent(new Event("jst-source-uploaded"));
      setExcelFile(null);
      submittedForm.reset();
      setStatusBanner({
        type: "success",
        text: `Tabel "${res.ingestion.doc_name}" aktif (${res.ingestion.rows_ingested} baris).`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusBanner({
        type: "error",
        text: `Ingesti Excel/CSV gagal: ${msg}`,
      });
    } finally {
      window.dispatchEvent(new Event("jst-source-uploaded"));
      setIsIngesting(false);
      window.dispatchEvent(new Event("jst-ingestion-end"));
    }
  }

  function toggleRowExpand(id: string) {
    setExpandedRows((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const filteredItems: GoldenAuditItem[] = useMemo(() => {
    const items = Array.isArray(data?.latest_snapshot?.items) ? data.latest_snapshot.items : [];
    return items.filter((item) => {
      if (domainFilter !== "ALL" && item.domain !== domainFilter) return false;
      if (statusFilter !== "ALL" && item.status !== statusFilter) return false;
      if (
        sourceFilter !== "ALL" &&
        !(item.retrieved_sources || []).some((s) => s.source_type === sourceFilter)
      ) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const hay = `${item.id} ${item.domain} ${item.kategori} ${item.pertanyaan} ${item.current_answer}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    data?.latest_snapshot?.items,
    domainFilter,
    statusFilter,
    sourceFilter,
    searchQuery,
  ]);

  const statusCounts = useMemo(() => {
    const items = Array.isArray(data?.latest_snapshot?.items) ? data.latest_snapshot.items : [];
    return {
      pass: items.filter((i) => i.status === "PASS").length,
      partial: items.filter((i) => i.status === "PARTIAL").length,
      fail: items.filter((i) => i.status === "FAIL").length,
      total: items.length,
    };
  }, [data?.latest_snapshot?.items]);

  const hw = data?.hardware;
  const vs = data?.vector_store;
  const snap = data?.latest_snapshot;
  const timeline: HistoryTimelinePoint[] = Array.isArray(data?.history_timeline)
    ? data.history_timeline
    : [];
  const llmOnline = resolveLlmOnline(hw);
  const busy = isIngesting || sourceProcessing || !data;

  const titles: Record<AdminMenuKey, string> = {
    overview: "Ringkasan",
    sources: "Dokumen",
    evaluation: legacyEvaluationEnabled && showLegacyArchive ? "Riwayat Evaluasi Lama" : "Evaluasi AI",
    users: "Pengguna",
    system: "Sistem",
    logs: "Log Sistem",
  };
  const descriptions: Record<AdminMenuKey, string> = {
    overview: "Pantau layanan, aktivitas, dan kesiapan pengetahuan chatbot.",
    sources: "Kelola dokumen, tabel, dan sumber resmi yang menjadi rujukan chatbot.",
    evaluation: !legacyEvaluationEnabled
      ? "Pantau reaksi 👍/👎, sebaran kategori masukan negatif, dan detail baca-saja dari roomchat."
      : showLegacyArchive
        ? "Arsip baca-saja skor benchmark heuristik lama (terpisah dari pengujian chat aktual di Quality Lab)."
        : "Pusat Quality Lab untuk uji retrieval, uji live LLM terisolasi, penyimpanan kasus, replay, perbandingan, koreksi, dan kurasi.",
    users: "Kelola akun lokal, persetujuan pendaftaran, kode undangan, peran Admin/User, dan Trash akun.",
    system: "Pantau kesehatan layanan/perangkat server dan tinjau konfigurasi model (hanya baca).",
    logs: "Telusuri aktivitas dan kegagalan tanpa membuka isi percakapan.",
  };

  const formatDate = (value?: string) => {
    if (!value) return "Belum ada evaluasi";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return "—";
    return (
      parsed.toLocaleString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) + " WIB"
    );
  };

  const timelineByMode = useMemo(() => {
    const groups = new Map<string, Array<{ id: string; value: number; label: string }>>();
    for (let idx = 0; idx < timeline.length; idx++) {
      const point = timeline[idx];
      if (
        typeof point.smarttax_iq_percentage !== "number" ||
        !Number.isFinite(point.smarttax_iq_percentage)
      ) {
        continue;
      }
      const modeKey =
        point.mode === "live_llm"
          ? "live_llm"
          : point.mode === "retrieval_only"
            ? "retrieval_only"
            : "legacy_unspecified";
      const list = groups.get(modeKey) || [];
      list.push({
        id: point.snapshot_id || `${point.timestamp}-${idx}`,
        value: point.smarttax_iq_percentage,
        label: formatDate(point.timestamp),
      });
      groups.set(modeKey, list);
    }
    return Array.from(groups.entries()).map(([modeKey, points]) => ({
      modeKey,
      modeTitle:
        modeKey === "live_llm"
          ? "Live LLM (arsip)"
          : modeKey === "retrieval_only"
            ? "Retrieval saja (arsip)"
            : "Mode tidak tercatat (arsip)",
      points,
    }));
  }, [timeline]);

  function chooseSourceTab(source: StudioSource) {
    setPdfFile(null);
    setExcelFile(null);
    setActiveStudioTab(source);
  }

  function handleOverviewNavigate(destination: "health" | "logs" | "sources") {
    if (destination === "health") {
      setPage("system");
      setSystemTab("health");
      setNavOpen(false);
      return;
    }
    setPage(destination);
    setNavOpen(false);
  }

  const navItems: ReadonlyArray<readonly [AdminMenuKey, string, React.ComponentType<{ size?: number; weight?: "fill" | "regular" }>]> = [
    ["overview", "Ringkasan", SquaresFourIcon],
    ["sources", "Dokumen", FoldersIcon],
    ["evaluation", "Evaluasi AI", BrainIcon],
    ["users", "Pengguna", UsersThreeIcon],
    ["system", "Sistem", SlidersHorizontalIcon],
    ["logs", "Log Sistem", ClockCounterClockwiseIcon],
  ];

  return (
    <div className="jst-workspace" data-jst-theme={surfaceTheme}>
      {chunksOpen && <ChunkDetailPanel onClose={() => setChunksOpen(false)} />}
      <a href="#jst-main" className="jst-skip-link">
        Lewati ke isi dashboard
      </a>
      <aside className={`jst-sidebar ${navOpen ? "jst-nav-open" : ""}`}>
        <button
          className="jst-mobile-menu"
          aria-label={navOpen ? "Tutup navigasi dashboard" : "Buka navigasi dashboard"}
          aria-expanded={navOpen}
          aria-controls="jst-dashboard-nav"
          onClick={() => setNavOpen((v) => !v)}
        >
          <ListIcon size={21} />
        </button>
        <div className="jst-brand">
          <span className="jst-monogram">ST</span>
          <div>Jakarta SmartTax</div>
        </div>

        <nav id="jst-dashboard-nav" aria-label="Navigasi dashboard">
          {navItems.map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setPage(key);
                if (key === "system") setSystemTab("health");
                if (key === "evaluation") setShowLegacyArchive(false);
                setNavOpen(false);
              }}
              aria-current={page === key ? "page" : undefined}
            >
              <Icon size={19} weight={page === key ? "fill" : "regular"} />
              <span>{label}</span>
              {key === "sources" && <small>{vs?.total_documents ?? "—"}</small>}
            </button>
          ))}
        </nav>

        <div className="jst-sidebar-bottom">
          <div className="jst-model-status">
            <i className={llmOnline === true ? "is-online" : ""} />
            <div>
              {hw?.primary_llm || "Model lokal"}
              <small>
                {llmOnline === null
                  ? "Status belum tersedia"
                  : llmOnline
                    ? "llama.cpp terhubung"
                    : "llama.cpp tidak terhubung"}
              </small>
            </div>
          </div>
          {onBackToChat && (
            <button type="button" className="jst-chat-link" onClick={onBackToChat}>
              <ArrowLeftIcon size={16} /> Buka ruang chat <ArrowUpRightIcon size={16} />
            </button>
          )}
        </div>
      </aside>

      <div className="jst-content-scroll" key={`${page}-${showLegacyArchive ? "archive" : "main"}`}>
        <div className="jst-topbar">
          <span>
            Jakarta SmartTax <span className="jst-breadcrumb-separator">/</span>{" "}
            <strong>{titles[page]}</strong>
          </span>
          <div className="jst-topbar-actions">
            {onBackToChat && (
              <button
                type="button"
                className="jst-mobile-chat"
                onClick={onBackToChat}
                aria-label="Buka ruang chat"
              >
                <ArrowUpRightIcon size={16} />
                <span>Chat</span>
              </button>
            )}
            <button
              type="button"
              className="jst-theme-button"
              onClick={() => setSurfaceTheme((t) => (t === "light" ? "dark" : "light"))}
              aria-label={surfaceTheme === "light" ? "Aktifkan mode gelap" : "Aktifkan mode terang"}
            >
              {surfaceTheme === "light" ? <MoonIcon size={17} /> : <SunIcon size={17} />}
            </button>
          </div>
        </div>

        <main id="jst-main" className="jst-main" tabIndex={-1}>
          <header className="jst-page-header">
            <div>
              <h1 tabIndex={-1}>{titles[page]}</h1>
              <p>{descriptions[page]}</p>
            </div>
            {page === "evaluation" && legacyEvaluationEnabled && showLegacyArchive && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="jst-button"
                  onClick={() => setShowLegacyArchive(false)}
                >
                  <ArrowLeftIcon size={16} /> Kembali ke Evaluasi AI
                </button>
              </div>
            )}
          </header>

          <SourceProcessingNotice active={isIngesting} onBusyChange={setSourceProcessing} />

          {statusBanner && (
            <div
              className={`jst-notice ${statusBanner.type === "error" ? "is-error" : ""}`}
              role={statusBanner.type === "error" ? "alert" : "status"}
            >
              <span>
                {statusBanner.type === "error" ? (
                  <WarningIcon size={18} />
                ) : (
                  <CheckCircleIcon size={18} />
                )}
                {statusBanner.text}
              </span>
              <button
                type="button"
                onClick={() => setStatusBanner(null)}
                aria-label="Tutup pemberitahuan"
              >
                <XCircleIcon size={19} />
              </button>
            </div>
          )}

          {loading && !data && page !== "evaluation" && page !== "users" && page !== "logs" && (
            <div className="jst-loading" role="status">
              Memuat data dashboard…
            </div>
          )}

          {!loading && !data && page === "sources" && (
            <div className="jst-empty-state">
              <DatabaseIcon size={28} />
              <h2>Data dokumen belum tersedia</h2>
              <p>Periksa koneksi backend lalu muat ulang data.</p>
              <button type="button" className="jst-button" onClick={() => void fetchTelemetry(false)}>
                Coba lagi
              </button>
            </div>
          )}

          {page === "overview" && (
            <OperationsPanel
              view="overview"
              sourceCount={vs?.total_documents}
              onNavigate={handleOverviewNavigate}
              knowledge={
                <section className="jst-section">
                  <div className="jst-section-heading">
                    <h2>Sumber jawaban</h2>
                    <button
                      type="button"
                      className="jst-button"
                      onClick={() => setPage("sources")}
                    >
                      Kelola dokumen
                    </button>
                  </div>
                  <div className="jst-operation-metrics">
                    <div className="jst-operation-metric">
                      <span>Sumber aktif</span>
                      <strong>{vs?.total_documents ?? "—"}</strong>
                    </div>
                    <div className="jst-operation-metric">
                      <span>Bagian teks siap dicari</span>
                      <strong>{vs?.total_chunks ?? "—"}</strong>
                    </div>
                    <div className="jst-operation-metric">
                      <span>Arsip benchmark terakhir</span>
                      <strong style={{ fontSize: 14 }}>{formatDate(snap?.timestamp)}</strong>
                    </div>
                  </div>
                </section>
              }
            />
          )}

          {page === "evaluation" && !legacyEvaluationEnabled && (
            <FeedbackInbox userKey={memoryUser?.id || ""} />
          )}

          {page === "evaluation" && legacyEvaluationEnabled && !showLegacyArchive && (
            <ResponseQualityLab
              userKey={memoryUser?.id || "local-user"}
              userRole={memoryUser?.role}
              workspaceKey="default"
              onOpenLegacyArchive={() => setShowLegacyArchive(true)}
            />
          )}

          {page === "evaluation" && legacyEvaluationEnabled && showLegacyArchive && (
            <>
              <div className="q-notice-info" role="note">
                <strong>Arsip Hanya Baca:</strong> Data di bawah ini berasal dari benchmark dataset
                tetap lama (skor heuristik). Hasil ini tidak sebanding langsung antar-mode maupun
                dengan pengujian chat aktual pada <strong>Evaluasi AI (Quality Lab)</strong>.
              </div>

              {archiveError && (
                <div className="q-status-err" role="alert">
                  {archiveError}{" "}
                  <button
                    type="button"
                    className="q-btn"
                    onClick={() => void fetchTelemetry(true)}
                  >
                    Muat ulang arsip
                  </button>
                </div>
              )}

              <section className="jst-section">
                <div className="jst-section-heading">
                  <div>
                    <span className="jst-eyebrow">ARSIP RIWAYAT BENCHMARK LAMA</span>
                    <h2>Catatan skor heuristik dari waktu ke waktu</h2>
                  </div>
                  <span className="jst-count">{timeline.length} catatan</span>
                </div>

                {timelineByMode.length > 1 && (
                  <p className="jst-note">
                    Grafik dipisahkan per mode evaluasi karena skor heuristik antar-mode tidak
                    sebanding langsung. Titik tanpa skor numerik tidak digambar pada grafik.
                  </p>
                )}

                {timelineByMode.map((group) => (
                  <div key={group.modeKey} style={{ marginBottom: 14 }}>
                    <div className="q-muted" style={{ marginBottom: 4 }}>
                      <strong>Grafik Skor Heuristik — {group.modeTitle}</strong> ({group.points.length} titik valid)
                    </div>
                    <ScoreHistory points={group.points} modeLabel={group.modeTitle} />
                  </div>
                ))}

                <div className="jst-table-scroll">
                  <table className="jst-table jst-history-table">
                    <caption className="jst-sr-only">
                      Arsip riwayat evaluasi benchmark lama (hanya baca)
                    </caption>
                    <thead>
                      <tr>
                        <th>Waktu / WIB</th>
                        <th>Mode</th>
                        <th>Profil / Model</th>
                        <th>Aktivitas</th>
                        <th>Skor Heuristik</th>
                        <th>Perubahan</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...timeline].reverse().map((point, idx) => (
                        <tr key={point.snapshot_id || `${point.timestamp}-${idx}`}>
                          <td>{formatDate(point.timestamp)}</td>
                          <td>{formatModeLabel(point.mode)}</td>
                          <td>
                            {point.profile || point.model
                              ? `${point.profile || "—"} · ${point.model || "—"}`
                              : "—"}
                          </td>
                          <td>{point.trigger_event || "—"}</td>
                          <td>
                            <strong>
                              {typeof point.smarttax_iq_percentage === "number" &&
                              Number.isFinite(point.smarttax_iq_percentage)
                                ? `${point.smarttax_iq_percentage.toFixed(2)}%`
                                : "—"}
                            </strong>
                          </td>
                          <td>
                            {typeof point.delta_change === "number" &&
                            Number.isFinite(point.delta_change) ? (
                              <DeltaPill delta={point.delta_change} />
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {!timeline.length && (
                  <p className="jst-note">Belum ada arsip riwayat evaluasi benchmark lama.</p>
                )}
              </section>

              <section className="jst-section">
                <div className="jst-evaluation-intro">
                  <div>
                    <span className="jst-eyebrow">DETAIL SNAPSHOT TERAKHIR (HANYA BACA)</span>
                    <h2>
                      {snap && statusCounts.total > 0
                        ? `${statusCounts.total} soal pada arsip snapshot terakhir.`
                        : "Detail snapshot lama belum tersedia."}
                    </h2>
                    <p className="jst-note">
                      {snap
                        ? `Tercatat pada ${formatDate(snap.timestamp)}. Skor bersifat heuristik dan tidak otomatis membuktikan kebenaran hukum.`
                        : "Tidak ada rincian soal tersimpan pada arsip benchmark lama."}
                    </p>
                  </div>
                  {snap && statusCounts.total > 0 && (
                    <div className="jst-result-counts">
                      <span>
                        <i className="is-pass" />
                        {statusCounts.pass} memenuhi ambang
                      </span>
                      <span>
                        <i className="is-partial" />
                        {statusCounts.partial} mendekati ambang
                      </span>
                      <span>
                        <i className="is-fail" />
                        {statusCounts.fail} di bawah ambang
                      </span>
                    </div>
                  )}
                </div>

                {snap && statusCounts.total > 0 && (
                  <>
                    <div className="jst-filters">
                      <label className="jst-sr-only" htmlFor="filter-domain">
                        Filter kategori pajak
                      </label>
                      <select
                        id="filter-domain"
                        value={domainFilter}
                        onChange={(e) => setDomainFilter(e.target.value)}
                      >
                        <option value="ALL">Semua pajak</option>
                        {TAX_DOMAINS.map((domain) => (
                          <option key={domain}>{domain}</option>
                        ))}
                      </select>
                      <label className="jst-sr-only" htmlFor="filter-status">
                        Filter hasil
                      </label>
                      <select
                        id="filter-status"
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value)}
                      >
                        <option value="ALL">Semua hasil</option>
                        <option value="PASS">Memenuhi ambang (≥75)</option>
                        <option value="PARTIAL">Mendekati ambang (60–74)</option>
                        <option value="FAIL">Belum lulus (&lt;60)</option>
                      </select>
                      <label className="jst-sr-only" htmlFor="filter-source">
                        Filter sumber
                      </label>
                      <select
                        id="filter-source"
                        value={sourceFilter}
                        onChange={(e) => setSourceFilter(e.target.value)}
                      >
                        <option value="ALL">Semua sumber</option>
                        {(Object.keys(SOURCE_TYPE_LABELS) as RagSourceType[]).map((key) => (
                          <option key={key} value={key}>
                            {SOURCE_TYPE_LABELS[key]}
                          </option>
                        ))}
                      </select>
                      <label className="jst-sr-only" htmlFor="filter-search">
                        Cari soal atau kata kunci
                      </label>
                      <input
                        id="filter-search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Cari soal atau kata kunci…"
                      />
                    </div>

                    <div className="jst-evidence-list">
                      {filteredItems.map((item) => (
                        <article
                          key={item.id}
                          className={`jst-evidence-item ${expandedRows[item.id] ? "is-open" : ""}`}
                        >
                          <button
                            type="button"
                            className="jst-evidence-toggle"
                            onClick={() => toggleRowExpand(item.id)}
                            aria-expanded={!!expandedRows[item.id]}
                            aria-controls={`evidence-${item.id}`}
                          >
                            <span className="jst-question-id">
                              {item.id}
                              <small>{item.domain}</small>
                            </span>
                            <span className="jst-question-text">{item.pertanyaan}</span>
                            <span className="jst-evidence-score">
                              {typeof item.current_score === "number"
                                ? item.current_score.toFixed(1)
                                : "—"}
                              <small>/100</small>
                            </span>
                            <span className={`jst-status-label is-${(item.status || "fail").toLowerCase()}`}>
                              {item.status === "PASS"
                                ? "Lulus"
                                : item.status === "PARTIAL"
                                  ? "Cukup"
                                  : "Belum lulus"}
                            </span>
                            {expandedRows[item.id] ? (
                              <CaretDownIcon size={17} />
                            ) : (
                              <CaretRightIcon size={17} />
                            )}
                          </button>
                          {expandedRows[item.id] && (
                            <div id={`evidence-${item.id}`} className="jst-evidence-detail">
                              <p className="jst-reference">
                                <strong>Acuan dataset</strong> {item.referensi_regulasi || "—"}
                              </p>
                              <div className="jst-answer-comparison">
                                <div>
                                  <span className="jst-eyebrow">
                                    SEBELUM ·{" "}
                                    {typeof item.previous_score === "number"
                                      ? item.previous_score.toFixed(1)
                                      : "—"}
                                  </span>
                                  <p>{item.previous_answer || "—"}</p>
                                </div>
                                <div>
                                  <span className="jst-eyebrow">
                                    ARSIP TERAKHIR ·{" "}
                                    {typeof item.current_score === "number"
                                      ? item.current_score.toFixed(1)
                                      : "—"}
                                  </span>
                                  <p>{item.current_answer || "—"}</p>
                                </div>
                              </div>
                              <div className="jst-reference-answer">
                                <span className="jst-eyebrow">JAWABAN ACUAN DATASET</span>
                                <p>{item.kunci_jawaban || "—"}</p>
                              </div>
                              <details className="jst-citations">
                                <summary>{(item.retrieved_sources || []).length} sumber rujukan</summary>
                                {(item.retrieved_sources || []).map((source, i) => (
                                  <div key={`${source.chunk_id}-${i}`}>
                                    <SourceIcon sourceType={source.source_type} size={18} />
                                    <div>
                                      <strong>{source.doc_name}</strong>
                                      <small>
                                        {source.domain} · Cosine{" "}
                                        {source.similarity == null
                                          ? "belum diukur"
                                          : `${source.similarity.toFixed(1)}%`}
                                        {source.fusion_rrf_score != null &&
                                          ` · RRF ${source.fusion_rrf_score.toFixed(4)}`}
                                        {source.rerank_logit != null &&
                                          ` · Logit ${source.rerank_logit.toFixed(2)}`}
                                      </small>
                                      <p>{source.excerpt}</p>
                                    </div>
                                  </div>
                                ))}
                              </details>
                            </div>
                          )}
                        </article>
                      ))}
                      {!filteredItems.length && (
                        <div className="jst-empty-state">
                          <h3>Tidak ada soal arsip yang cocok</h3>
                          <p>Ubah filter atau kata kunci pencarian.</p>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </section>
            </>
          )}

          {page === "users" && <UserManagement />}

          {page === "system" && (
            <>
              <div className="jst-subtabs" role="tablist" aria-label="Submenu Sistem">
                <button
                  type="button"
                  role="tab"
                  aria-selected={systemTab === "health"}
                  className={`q-subtab ${systemTab === "health" ? "active" : ""}`}
                  onClick={() => setSystemTab("health")}
                >
                  Kesehatan Sistem
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={systemTab === "config"}
                  className={`q-subtab ${systemTab === "config" ? "active" : ""}`}
                  onClick={() => setSystemTab("config")}
                >
                  Konfigurasi
                </button>
              </div>

              {systemTab === "health" ? (
                <OperationsPanel view="health" />
              ) : (
                <section className="jst-section" role="tabpanel" aria-label="Konfigurasi Sistem (Hanya Baca)">
                  <span className="jst-eyebrow">KONFIGURASI RUNTIME (HANYA BACA)</span>
                  <h2 className="jst-aside-title">Model, Koneksi llama.cpp &amp; Penyimpanan</h2>
                  <dl className="jst-system-ledger">
                    {[
                      ["Mesin inferensi", hw?.llm_engine || "llama.cpp"],
                      ["Model aktif", hw?.primary_llm],
                      [
                        "Status llama.cpp (pembacaan langsung)",
                        llmOnline === null
                          ? "Tidak tersedia"
                          : llmOnline
                            ? "Terhubung"
                            : "Tidak terhubung",
                      ],
                      [
                        "Embedding aktif",
                        hw?.embedding_model
                          ? hw.embedding_dim
                            ? `${hw.embedding_model} (${hw.embedding_dim} dim)`
                            : hw.embedding_model
                          : undefined,
                      ],
                      ["Kapasitas konteks (konfigurasi)", hw?.num_ctx?.toLocaleString("id-ID")],
                      ["Perangkat inferensi (konfigurasi)", hw?.gpu],
                      [
                        "VRAM (konfigurasi)",
                        hw?.vram_gb != null ? `${hw.vram_gb} GB` : "Tidak tersedia",
                      ],
                      ["KV cache (konfigurasi)", hw?.kv_cache_type],
                      [
                        "Flash attention (konfigurasi)",
                        hw ? (hw.flash_attention ? "Aktif" : "Nonaktif") : undefined,
                      ],
                      ["Koleksi pencarian", vs?.collection],
                      ["Penyimpanan vektor", vs?.persist_dir],
                      ["Metrik jarak", vs?.distance_metric],
                    ].map(([label, value]) => (
                      <div key={label}>
                        <dt>{label}</dt>
                        <dd>{value || "—"}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="jst-note">
                    Nilai berlabel <em>konfigurasi</em> berasal dari pengaturan backend (hanya baca),
                    sedangkan <em>Status llama.cpp</em> dan metrik perangkat pada tab Kesehatan
                    Sistem merupakan pembacaan langsung server.
                  </p>
                </section>
              )}
            </>
          )}

          {page === "logs" && <OperationsPanel view="logs" />}

          {page === "sources" && (
            <>
              {data && vs?.total_chunks === 0 && (
                <section className="jst-empty-data" aria-labelledby="empty-data-title">
                  <DatabaseIcon size={24} />
                  <div>
                    <h2 id="empty-data-title">Belum ada sumber yang siap digunakan</h2>
                  </div>
                </section>
              )}
              <SourceReviewPanel
                onReviewed={() => {
                  void fetchTelemetry(false);
                }}
              />
              <details className="jst-section jst-add-source">
                <summary>Tambah sumber data</summary>
                <div className="jst-source-single">
                  <section className="jst-section jst-source-editor">
                    <div className="jst-source-tabs" role="tablist" aria-label="Jenis sumber">
                      {STUDIO_TABS.map(({ key, label }) => (
                        <button
                          key={key}
                          type="button"
                          role="tab"
                          aria-selected={activeStudioTab === key}
                          aria-controls="jst-source-panel"
                          id={`jst-tab-${key}`}
                          tabIndex={activeStudioTab === key ? 0 : -1}
                          onKeyDown={(e) => {
                            if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) {
                              e.preventDefault();
                              const keys = STUDIO_TABS.map((tab) => tab.key);
                              const next =
                                e.key === "Home"
                                  ? 0
                                  : e.key === "End"
                                    ? keys.length - 1
                                    : (keys.indexOf(key) +
                                        (e.key === "ArrowRight" ? 1 : keys.length - 1)) %
                                      keys.length;
                              chooseSourceTab(keys[next]);
                              document.getElementById(`jst-tab-${keys[next]}`)?.focus();
                            }
                          }}
                          onClick={() => chooseSourceTab(key)}
                        >
                          <SourceIcon sourceType={key} size={17} />
                          {label}
                        </button>
                      ))}
                    </div>
                    <div id="jst-source-panel" role="tabpanel" aria-labelledby={`jst-tab-${activeStudioTab}`}>
                      {activeStudioTab === "km_zip" ? (
                        <KmUploadPanel
                          onIndexed={() => {
                            void fetchTelemetry(false);
                          }}
                        />
                      ) : activeStudioTab === "markdown" ? (
                        <MarkdownImport
                          blocked={sourceProcessing}
                          onImported={() => {
                            void fetchTelemetry(false);
                          }}
                        />
                      ) : (
                        <form
                          onSubmit={
                            activeStudioTab === "pdf_regulasi" ? handlePdfSubmit : handleExcelSubmit
                          }
                          className="jst-form"
                          key={activeStudioTab}
                        >
                          <div className="jst-form-row">
                            <label htmlFor="source-domain">
                              Kategori pajak
                              <select
                                id="source-domain"
                                value={activeStudioTab === "pdf_regulasi" ? pdfDomain : excelDomain}
                                onChange={(e) =>
                                  activeStudioTab === "pdf_regulasi"
                                    ? setPdfDomain(e.target.value as TaxDomainCode)
                                    : setExcelDomain(e.target.value as TaxDomainCode)
                                }
                              >
                                {TAX_DOMAINS.map((domain) => (
                                  <option key={domain}>{domain}</option>
                                ))}
                              </select>
                            </label>
                            <label htmlFor="source-contributor">
                              Kontributor / unit kerja
                              <input
                                required
                                id="source-contributor"
                                value={
                                  activeStudioTab === "pdf_regulasi"
                                    ? pdfContributor
                                    : excelContributor
                                }
                                onChange={(e) =>
                                  activeStudioTab === "pdf_regulasi"
                                    ? setPdfContributor(e.target.value)
                                    : setExcelContributor(e.target.value)
                                }
                              />
                            </label>
                          </div>
                          <label className="jst-upload-field" htmlFor="source-file">
                            <strong>
                              {activeStudioTab === "pdf_regulasi"
                                ? "Pilih dokumen PDF"
                                : "Pilih tabel data pajak"}
                            </strong>
                            <span>
                              {activeStudioTab === "pdf_regulasi"
                                ? "PDF · Maksimal 25 MB"
                                : "XLSX / CSV · Maksimal 25 MB"}
                            </span>
                            <input
                              required
                              id="source-file"
                              type="file"
                              accept={activeStudioTab === "pdf_regulasi" ? ".pdf" : ".xlsx,.csv"}
                              onChange={(e) =>
                                activeStudioTab === "pdf_regulasi"
                                  ? setPdfFile(e.target.files?.[0] ?? null)
                                  : setExcelFile(e.target.files?.[0] ?? null)
                              }
                            />
                          </label>
                          <p className="jst-note">
                            File asli disimpan. Sumber dipecah per struktur bab/pasal/sheet dengan
                            metadata hierarki setara paket KM dan langsung aktif setelah diindeks.
                          </p>
                          <div className="jst-form-actions">
                            <button
                              className="jst-button jst-button-primary"
                              disabled={
                                busy || !(activeStudioTab === "pdf_regulasi" ? pdfFile : excelFile)
                              }
                              type="submit"
                            >
                              <PlusIcon size={17} />
                              {isIngesting ? "Memproses sumber…" : "Unggah dan proses"}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  </section>
                </div>
              </details>
              <section className="jst-section">
                <div className="jst-section-heading">
                  <div>
                    <span className="jst-eyebrow">ARSIP MASUK</span>
                    <h2>Sumber terbaru</h2>
                  </div>
                  <span className="jst-count">{vs?.recent_sources.length ?? "—"}</span>
                </div>
                {vs?.recent_sources.length ? (
                  <div className="jst-source-list">
                    {vs.recent_sources.map((source, i) => (
                      <div key={`${source.doc_name}-${source.ingested_at}-${i}`}>
                        <span className="jst-file-icon">
                          <SourceIcon sourceType={source.source_type} size={23} />
                        </span>
                        <span>
                          <strong>{source.doc_name}</strong>
                          <small>
                            {source.domain} · {source.contributor}
                          </small>
                        </span>
                        <time>{formatDate(source.ingested_at)}</time>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="jst-note">Belum ada sumber yang tercatat.</p>
                )}
              </section>
            </>
          )}

          <footer className="jst-footer">
            <span>
              JST <i>/</i> Jakarta SmartTax
            </span>
            <span>Dokumen, evaluasi AI, pengguna, dan kesehatan sistem</span>
          </footer>
        </main>
      </div>
    </div>
  );
}

function ScoreHistory({
  points,
  modeLabel,
}: {
  points: { id: string; value: number; label: string }[];
  modeLabel?: string;
}) {
  if (!points.length) {
    return <div className="jst-empty-state">Belum ada evaluasi untuk ditampilkan.</div>;
  }
  const width = 1000;
  const height = 230;
  const coords = points.map((point, index) => ({
    ...point,
    x: 48 + (index * 904) / Math.max(1, points.length - 1),
    y: 190 - Math.max(0, Math.min(100, point.value)) * 1.6,
  }));
  return (
    <div className="jst-history-graph">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Riwayat ${points.length} evaluasi arsip${modeLabel ? ` (${modeLabel})` : ""}, skor terakhir ${points[points.length - 1].value.toFixed(1)} dari 100.`}
      >
        {[0, 25, 50, 75, 100].map((value) => (
          <g key={value}>
            <line
              x1="48"
              x2="952"
              y1={190 - value * 1.6}
              y2={190 - value * 1.6}
              className={value === 75 ? "jst-chart-threshold" : "jst-chart-grid"}
            />
            <text x="14" y={195 - value * 1.6}>
              {value}
            </text>
          </g>
        ))}
        <polyline
          points={coords.map((point) => `${point.x},${point.y}`).join(" ")}
          className="jst-chart-line"
        />
        {coords.map((point) => (
          <g key={point.id}>
            <title>{`${point.label}: ${point.value.toFixed(1)}`}</title>
            <circle cx={point.x} cy={point.y} r="5" />
            <text x={point.x} y={point.y - 13} textAnchor="middle">
              {point.value.toFixed(1)}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
