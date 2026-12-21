"use client";

import React, { useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { buildChatRequestHistory, CHAT_HISTORY_REFERENCE_WINDOW } from "@/lib/chatRequestHistory";
import { readChatNdjsonStream, resolveFinalStreamAnswer } from "@/lib/chatStreamReader";
import { sanitizeContextReferences } from "@/lib/qualityContext";
import type { RagSearchResponse } from "@/types/audit";
import type {
  ContextMessageSnapshot,
  EvaluationTrace,
  QualityStorageMode,
} from "@/types/responseQuality";
import type { QualityServerClient } from "@/lib/qualityServer";
import EvaluationDialog from "./EvaluationDialog";

export interface AdminTestPanelProps {
  userKey: string;
  workspaceKey?: string;
  storageMode?: QualityStorageMode;
  onStorageModeChange?: (mode: QualityStorageMode) => void;
  serverClient?: QualityServerClient;
  onCaseSaved: () => void;
  /** Optional stream idle timeout override (defaults to readChatNdjsonStream standard timeout). */
  idleTimeoutMs?: number;
}

interface RetrievalResultSnapshot {
  question: string;
  theme: string;
  response: RagSearchResponse;
}

interface LiveLlmTurnSnapshot {
  turnIndex: number;
  question: string;
  theme: string;
  mode: string;
  answer: string;
  references: Array<Record<string, unknown>>;
  trace: EvaluationTrace | null;
  /** Exact frozen pre-target context snapshot sent before this turn (never includes target Q/A). */
  priorContext: ContextMessageSnapshot[];
  createdAt: string;
  meta: {
    model?: string;
    request_id?: string;
    turn_id?: string;
    room_id?: string;
    timings?: { first_token_ms?: number | null; total_ms?: number | null };
  };
}

const TEST_DOMAINS = ["PBB-P2", "JPB", "PBJT", "BPHTB", "REKLAME", "PAT"] as const;
const RETRIEVAL_TOP_K = 6;
const DEFAULT_TEST_MODE = "konsultasi";

function buildFrozenPriorContext(turns: readonly LiveLlmTurnSnapshot[]): ContextMessageSnapshot[] {
  const flat: Array<{
    role: "user" | "assistant";
    content: string;
    timestamp: string;
    rawRefs?: Array<Record<string, unknown>>;
  }> = [];

  for (const t of turns) {
    flat.push({ role: "user", content: t.question, timestamp: t.createdAt });
    flat.push({
      role: "assistant",
      content: t.answer,
      timestamp: t.createdAt,
      rawRefs: t.references,
    });
  }

  const refWindowStart = Math.max(0, flat.length - CHAT_HISTORY_REFERENCE_WINDOW);
  return flat.map((msg, idx) => {
    if (msg.role === "user") {
      return {
        role: "user",
        content: msg.content,
        timestamp: msg.timestamp,
      };
    }
    const inRefWindow = idx >= refWindowStart;
    if (!inRefWindow) {
      return {
        role: "assistant",
        content: msg.content,
        timestamp: msg.timestamp,
        had_effective_references: false,
        reference_status: "none_in_original",
      };
    }
    if (Array.isArray(msg.rawRefs) && msg.rawRefs.length > 0) {
      // Keep redacted/bounded internal excerpts in-memory only; EvaluationDialog strips
      // internal snippets by default unless Admin explicitly grants consent before save.
      const sanitized = sanitizeContextReferences(msg.rawRefs, {
        allowInternalSnippets: true,
      });
      return {
        role: "assistant",
        content: msg.content,
        timestamp: msg.timestamp,
        references: sanitized.references,
        had_effective_references: true,
        reference_status: sanitized.reference_status,
        ...(sanitized.altered ? { evidence_altered: true } : {}),
      };
    }
    return {
      role: "assistant",
      content: msg.content,
      timestamp: msg.timestamp,
      had_effective_references: false,
      reference_status: "none_in_original",
    };
  });
}

/**
 * Admin-only free-form diagnosis & testing panel inside Evaluasi AI (Quality Lab).
 * One question + domain form with explicit isolated actions:
 * - Uji Retrieval: POST /api/rag/search only (independent; never feeds Live LLM session).
 * - Uji Live LLM (default single-turn / Uji baru): POST /api/chat/stream in fresh `eval_test_*` room with `history: []`.
 * - Lanjutkan percakapan: reuses the active `eval_test_*` session and sends shared `buildChatRequestHistory` of prior successful turns.
 * - Simpan ke Quality Lab: opens EvaluationDialog with the exact pre-turn snapshot for explicit confirmation.
 */
export default function AdminTestPanel({
  userKey,
  workspaceKey = "default",
  storageMode = "device",
  onStorageModeChange,
  serverClient,
  onCaseSaved,
  idleTimeoutMs,
}: AdminTestPanelProps) {
  const [question, setQuestion] = useState("");
  const [theme, setTheme] = useState<string>("PBB-P2");
  const [activeMode, setActiveMode] = useState<null | "retrieval" | "live_llm">(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retrievalResult, setRetrievalResult] = useState<RetrievalResultSnapshot | null>(null);

  // Isolated in-memory Live LLM test session state
  const [sessionRoomId, setSessionRoomId] = useState<string | null>(null);
  const [sessionTurns, setSessionTurns] = useState<LiveLlmTurnSnapshot[]>([]);
  const [activeTurnIdx, setActiveTurnIdx] = useState<number>(-1);
  const [_lastLiveOutcome, setLastLiveOutcome] = useState<LiveLlmTurnSnapshot | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef<null | "retrieval" | "live_llm">(null);
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = dialogOpen;

  const activeLiveResult: LiveLlmTurnSnapshot | null =
    activeTurnIdx >= 0 && activeTurnIdx < sessionTurns.length
      ? sessionTurns[activeTurnIdx]
      : sessionTurns.length > 0
        ? sessionTurns[sessionTurns.length - 1]
        : null;

  const resetAllTestState = (clearInput: boolean) => {
    reqSeqRef.current += 1;
    inFlightRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setStatusMsg(null);
    setErrorMsg(null);
    setRetrievalResult(null);
    setSessionRoomId(null);
    setSessionTurns([]);
    setActiveTurnIdx(-1);
    setLastLiveOutcome(null);
    setDialogOpen(false);
    if (clearInput) {
      setQuestion("");
    }
  };

  // Always isolate results, clear session & abort any in-flight test when account/workspace changes
  useEffect(() => {
    resetAllTestState(true);
  }, [userKey, workspaceKey]);

  // Reset results on storageMode switch ONLY when not actively choosing save destination inside EvaluationDialog
  useEffect(() => {
    if (dialogOpenRef.current) return;
    resetAllTestState(false);
  }, [storageMode]);

  useEffect(() => {
    return () => {
      reqSeqRef.current += 1;
      inFlightRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const handleCancel = () => {
    reqSeqRef.current += 1;
    inFlightRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setStatusMsg("Pengujian dibatalkan oleh Admin.");
  };

  const handleStartNewTestSession = () => {
    reqSeqRef.current += 1;
    inFlightRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setErrorMsg(null);
    setSessionRoomId(null);
    setSessionTurns([]);
    setActiveTurnIdx(-1);
    setLastLiveOutcome(null);
    setDialogOpen(false);
    setStatusMsg("Sesi uji baru siap dimulai (riwayat kosong, ruang eval_test_* baru).");
  };

  const handleThemeChange = (nextTheme: string) => {
    if (nextTheme === theme) return;
    setTheme(nextTheme);
    if (sessionTurns.length > 0 || sessionRoomId || inFlightRef.current !== null) {
      reqSeqRef.current += 1;
      inFlightRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      setActiveMode(null);
      setSessionRoomId(null);
      setSessionTurns([]);
      setActiveTurnIdx(-1);
      setLastLiveOutcome(null);
      setDialogOpen(false);
      setErrorMsg(null);
      setStatusMsg(
        `Tema diubah ke ${nextTheme}; sesi uji baru dimulai agar konteks lintas tema tidak tercampur.`,
      );
    }
  };

  const handleRunRetrieval = async () => {
    const trimmed = question.trim();
    if (!trimmed) {
      setErrorMsg("Isi pertanyaan terlebih dahulu sebelum menjalankan Uji Retrieval.");
      return;
    }
    if (inFlightRef.current !== null || activeMode !== null) return;

    inFlightRef.current = "retrieval";
    const seq = ++reqSeqRef.current;
    const ac = new AbortController();
    abortRef.current = ac;
    const submittedTheme = theme;

    setActiveMode("retrieval");
    setErrorMsg(null);
    setRetrievalResult(null);
    setStatusMsg(`Menjalankan Uji Retrieval pada domain ${submittedTheme} (/api/rag/search)…`);

    try {
      const response = await apiFetch("/api/rag/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: trimmed,
          domain: submittedTheme,
          top_k: RETRIEVAL_TOP_K,
        }),
        signal: ac.signal,
      });

      if (reqSeqRef.current !== seq || ac.signal.aborted) return;

      if (response.status === 401 || response.status === 403) {
        setErrorMsg("Sesi berakhir atau akses Admin tidak sah. Silakan masuk kembali.");
        setStatusMsg(null);
        return;
      }

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        if (reqSeqRef.current !== seq || ac.signal.aborted) return;
        const msg =
          typeof errBody?.message === "string"
            ? errBody.message
            : `Uji Retrieval gagal (HTTP ${response.status}).`;
        setErrorMsg(msg);
        setStatusMsg(null);
        return;
      }

      const payload = (await response.json()) as RagSearchResponse;
      if (reqSeqRef.current !== seq || ac.signal.aborted) return;

      const hits = Array.isArray(payload?.hits) ? payload.hits : [];
      setRetrievalResult({
        question: trimmed,
        theme: submittedTheme,
        response: {
          hits,
          missing_requested_doc: payload?.missing_requested_doc ?? null,
          timings_ms: payload?.timings_ms,
          candidates_considered: payload?.candidates_considered,
        },
      });
      setStatusMsg(
        hits.length === 0
          ? "Uji Retrieval selesai: tidak ditemukan potongan dokumen yang cocok."
          : `Uji Retrieval selesai: ${hits.length} hasil ditemukan${
              typeof payload?.timings_ms?.total === "number"
                ? ` (${Math.round(payload.timings_ms.total)} ms)`
                : ""
            }.`,
      );
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      if ((err as Error)?.name === "AbortError") {
        setStatusMsg("Uji Retrieval dibatalkan oleh Admin.");
      } else {
        setErrorMsg(
          `Gagal menjalankan Uji Retrieval: ${err instanceof Error ? err.message : "Kesalahan jaringan"}`,
        );
        setStatusMsg(null);
      }
    } finally {
      if (reqSeqRef.current === seq) {
        inFlightRef.current = null;
        abortRef.current = null;
        setActiveMode(null);
      }
    }
  };

  const executeLiveLlmTurn = async (runMode: "new" | "continue") => {
    const trimmed = question.trim();
    if (!trimmed) {
      setErrorMsg("Isi pertanyaan terlebih dahulu sebelum menjalankan Uji Live LLM.");
      return;
    }
    if (inFlightRef.current !== null || activeMode !== null) return;

    inFlightRef.current = "live_llm";
    const seq = ++reqSeqRef.current;
    const isContinue = runMode === "continue" && sessionTurns.length > 0 && Boolean(sessionRoomId);
    const baseTurns = isContinue ? [...sessionTurns] : [];
    const isolatedRoom = isContinue && sessionRoomId
      ? sessionRoomId
      : `eval_test_${Date.now()}_${seq}`;
    const ac = new AbortController();
    abortRef.current = ac;

    // Freeze all request inputs BEFORE fetch so subsequent edits cannot cross-attribute results
    const submittedTheme = theme;
    const submittedMode = DEFAULT_TEST_MODE;
    const priorSourceMessages = baseTurns.flatMap((t) => [
      { role: "user" as const, content: t.question },
      { role: "assistant" as const, content: t.answer, references: t.references },
    ]);
    const historyPayload = buildChatRequestHistory(priorSourceMessages, {
      syntheticIds: true,
      syntheticIdPrefix: "eval_test_ctx",
    });
    const frozenPriorContext = buildFrozenPriorContext(baseTurns);

    setActiveMode("live_llm");
    setErrorMsg(null);
    setDialogOpen(false);
    if (!isContinue) {
      setSessionTurns([]);
      setSessionRoomId(null);
      setActiveTurnIdx(-1);
    }
    setStatusMsg(
      isContinue
        ? `Melanjutkan percakapan uji (giliran #${baseTurns.length + 1}) di ruang ${isolatedRoom} dengan ${historyPayload.length} pesan riwayat…`
        : `Menjalankan Uji Live LLM terisolasi di ruang ${isolatedRoom} dengan perekaman trace…`,
    );

    try {
      const response = await apiFetch("/api/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          room_id: isolatedRoom,
          tema_pajak: submittedTheme,
          mode_kapabilitas: submittedMode,
          history: historyPayload,
          evaluation_capture: true,
        }),
        signal: ac.signal,
      });

      if (reqSeqRef.current !== seq || ac.signal.aborted) return;

      if (response.status === 401 || response.status === 403) {
        setErrorMsg("Sesi berakhir atau akses Admin tidak sah. Silakan masuk kembali.");
        setStatusMsg(null);
        return;
      }

      if (!response.ok || !response.body) {
        setErrorMsg(
          `Permintaan Uji Live LLM gagal (HTTP ${response.status}). Giliran tidak ditambahkan ke konteks; Anda dapat mencoba ulang.`,
        );
        setStatusMsg(null);
        return;
      }

      const streamRes = await readChatNdjsonStream(response.body.getReader(), {
        signal: ac.signal,
        ...(typeof idleTimeoutMs === "number" ? { idleTimeoutMs } : {}),
      });

      if (reqSeqRef.current !== seq || ac.signal.aborted) return;

      const finalAnswer = resolveFinalStreamAnswer(
        streamRes.done_event,
        streamRes.accumulated_tokens,
      );
      const refs = Array.isArray(streamRes.done_event?.references)
        ? streamRes.done_event.references
        : [];
      const capturedTrace = (streamRes.done_event?.evaluation_trace ?? null) as EvaluationTrace | null;

      // Never append partial, empty, aborted, timeout, EOF, or errored outputs to session context
      if (streamRes.terminal_status !== "done") {
        setErrorMsg(
          `Uji Live LLM berhenti (${streamRes.terminal_status})${streamRes.terminal_error ? `: ${streamRes.terminal_error}` : ""}. Keluaran tidak lengkap tidak ditambahkan ke konteks percakapan; Anda dapat mencoba ulang.`,
        );
        setStatusMsg(null);
        return;
      }

      const newTurn: LiveLlmTurnSnapshot = {
        turnIndex: baseTurns.length + 1,
        question: trimmed,
        theme: submittedTheme,
        mode: submittedMode,
        answer: finalAnswer,
        references: refs,
        trace: capturedTrace,
        priorContext: frozenPriorContext,
        createdAt: new Date().toISOString(),
        meta: {
          model: streamRes.done_event?.model_used,
          request_id: streamRes.done_event?.request_id,
          turn_id: streamRes.done_event?.turn_id,
          room_id: isolatedRoom,
          timings: {
            first_token_ms: streamRes.done_event?.timings?.first_token_ms ?? streamRes.ttft_ms,
            total_ms: streamRes.done_event?.timings?.total_ms ?? streamRes.total_ms,
          },
        },
      };

      setLastLiveOutcome(newTurn);

      if (!finalAnswer.trim()) {
        setErrorMsg(
          "Uji Live LLM selesai dengan jawaban kosong. Keluaran kosong tidak ditambahkan ke konteks percakapan.",
        );
        setStatusMsg(null);
        return;
      }

      const nextTurns = [...baseTurns, newTurn];
      setSessionRoomId(isolatedRoom);
      setSessionTurns(nextTurns);
      setActiveTurnIdx(nextTurns.length - 1);

      if (!capturedTrace) {
        setStatusMsg(
          `Giliran #${newTurn.turnIndex} selesai tanpa jejak retrieval (trace tidak tersedia). Anda tetap dapat mencatat kasus.`,
        );
      } else if (capturedTrace.truncated || capturedTrace.incomplete_mapping) {
        setStatusMsg(
          `Giliran #${newTurn.turnIndex} selesai dengan penanda jejak parsial/terpotong. Siap dicatat ke Response Quality Lab.`,
        );
      } else {
        setStatusMsg(
          `Giliran #${newTurn.turnIndex} selesai dengan jejak lengkap (${capturedTrace.retrieved_hits.length} hit, ${capturedTrace.final_citations.length} sitasi).`,
        );
      }
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      if ((err as Error)?.name === "AbortError") {
        setStatusMsg("Uji Live LLM dibatalkan oleh Admin.");
      } else {
        setErrorMsg(
          `Gagal menjalankan Uji Live LLM: ${err instanceof Error ? err.message : "Kesalahan jaringan"}`,
        );
        setStatusMsg(null);
      }
    } finally {
      if (reqSeqRef.current === seq) {
        inFlightRef.current = null;
        abortRef.current = null;
        setActiveMode(null);
      }
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeLiveLlmTurn("new");
  };

  const running = activeMode !== null;

  return (
    <div className="q-section-card">
      <h3>Pengujian Pertanyaan Bebas — Uji Retrieval &amp; Uji Live LLM (Khusus Admin)</h3>
      <p className="q-muted">
        <strong>Uji Retrieval</strong> memeriksa pencarian dokumen saja (<code>POST /api/rag/search</code>) tanpa
        memanggil LLM atau memasok pesan ke sesi Live. <strong>Uji Live LLM</strong> menjalankan jalur chat aktual (
        <code>POST /api/chat/stream</code>) pada ruang terisolasi (<code>eval_test_*</code>) dengan perekaman trace
        opt-in tanpa memengaruhi riwayat pribadi. Gunakan <strong>Lanjutkan percakapan</strong> untuk menguji giliran
        lanjutan dalam sesi yang sama, atau <strong>Uji baru</strong> untuk memulai dari riwayat kosong.
      </p>

      <form className="jst-float-form" onSubmit={handleFormSubmit} noValidate>
        <div className="q-toolbar-row">
          <select
            value={theme}
            onChange={(e) => handleThemeChange(e.target.value)}
            aria-label="Tema pajak uji"
            disabled={running}
          >
            {TEST_DOMAINS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={question}
            onChange={(e) => {
              setQuestion(e.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
            placeholder="Tulis pertanyaan bebas atau pertanyaan uji Admin…"
            aria-label="Pertanyaan uji bebas"
            style={{ flex: 1 }}
            disabled={running}
          />
          {running ? (
            <button type="button" className="q-btn danger" onClick={handleCancel}>
              Batalkan Uji
            </button>
          ) : (
            <>
              <button
                type="button"
                className="q-btn"
                onClick={() => void handleRunRetrieval()}
                title="Uji pencarian dokumen saja melalui /api/rag/search"
              >
                Uji Retrieval
              </button>
              <button
                type="submit"
                className="q-btn primary"
                title="Jalankan uji tunggal baru (history kosong) melalui /api/chat/stream"
              >
                Uji Live LLM
              </button>
              {sessionTurns.length > 0 && (
                <>
                  <button
                    type="button"
                    className="q-btn primary"
                    onClick={() => void executeLiveLlmTurn("continue")}
                    title="Kirim pertanyaan lanjutan pada sesi eval_test_* aktif dengan riwayat giliran sukses sebelumnya"
                  >
                    Lanjutkan percakapan
                  </button>
                  <button
                    type="button"
                    className="q-btn"
                    onClick={handleStartNewTestSession}
                    title="Kosongkan riwayat uji dan mulai sesi eval_test_* baru"
                  >
                    Uji baru
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </form>

      {sessionTurns.length > 0 && (
        <div
          className="q-redaction-summary"
          style={{ marginTop: 10 }}
          role="region"
          aria-label="Status sesi uji percakapan"
        >
          <div>
            <strong>Sesi Uji Aktif:</strong> <code>{sessionRoomId}</code> · Tema:{" "}
            <strong>{theme}</strong> · Mode: <code>{DEFAULT_TEST_MODE}</code> ·{" "}
            <strong>{sessionTurns.length}</strong> giliran sukses ({sessionTurns.length * 2} pesan riwayat tersedia)
          </div>
          <div className="q-toolbar-row" style={{ marginTop: 6 }}>
            {sessionTurns.map((turn, idx) => (
              <button
                key={`${turn.meta.room_id || "turn"}-${turn.turnIndex}`}
                type="button"
                className={`q-btn ${activeLiveResult?.turnIndex === turn.turnIndex ? "primary" : ""}`}
                onClick={() => {
                  setActiveTurnIdx(idx);
                  setDialogOpen(false);
                }}
              >
                Giliran #{turn.turnIndex}: {turn.question.slice(0, 36)}
                {turn.question.length > 36 ? "…" : ""}
              </button>
            ))}
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="q-status-err" role="alert" style={{ marginTop: 10 }}>
          {errorMsg}
        </div>
      )}

      {statusMsg && (
        <div className="q-notice-info" role="status" style={{ marginTop: 10 }}>
          {statusMsg}
        </div>
      )}

      {retrievalResult && (
        <div className="q-answer-box" style={{ marginTop: 12 }} role="region" aria-label="Hasil Uji Retrieval">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>
              Hasil Uji Retrieval — {retrievalResult.theme} ({retrievalResult.response.hits.length} hit)
            </strong>
            <span className="q-muted">
              {typeof retrievalResult.response.timings_ms?.total === "number"
                ? `Total ${Math.round(retrievalResult.response.timings_ms.total)} ms`
                : "Durasi tidak tersedia"}
              {typeof retrievalResult.response.candidates_considered === "number"
                ? ` · ${retrievalResult.response.candidates_considered} kandidat`
                : ""}
            </span>
          </div>
          <p className="q-muted" style={{ marginTop: 4 }}>
            Pertanyaan dikirim: &ldquo;{retrievalResult.question}&rdquo; · Hanya pencarian dokumen (tidak disimpan sebagai jawaban AI).
          </p>

          {retrievalResult.response.missing_requested_doc && (
            <div className="q-notice-warn" role="alert" style={{ marginTop: 8 }}>
              <strong>Dokumen yang diminta tidak ditemukan:</strong>{" "}
              {retrievalResult.response.missing_requested_doc}. Hasil di bawah ini merupakan{" "}
              <strong>dokumen alternatif</strong> yang paling mendekati.
            </div>
          )}

          {retrievalResult.response.hits.length === 0 ? (
            <p className="q-muted" style={{ marginTop: 8 }}>
              Tidak ada potongan dokumen yang cocok untuk kueri ini.
            </p>
          ) : (
            <ol className="q-retrieval-hits">
              {retrievalResult.response.hits.map((hit, idx) => {
                const locParts = [
                  hit.legal_path || null,
                  hit.page_number != null ? `Hal. ${hit.page_number}` : null,
                ].filter(Boolean);
                const snippet = (hit.content || "").trim().slice(0, 280);
                return (
                  <li key={`${hit.chunk_id || hit.document_id || idx}-${idx}`} className="q-retrieval-hit-item">
                    <div className="q-retrieval-hit-head">
                      <strong>
                        #{idx + 1} {hit.title || "Dokumen tanpa judul"}
                      </strong>
                      {retrievalResult.response.missing_requested_doc && (
                        <span className="q-archive-badge">Alternatif</span>
                      )}
                      {typeof hit.scores?.final === "number" && (
                        <small className="q-muted">Skor: {hit.scores.final.toFixed(4)}</small>
                      )}
                    </div>
                    {locParts.length > 0 && <div className="q-muted">{locParts.join(" · ")}</div>}
                    <p style={{ marginTop: 4 }}>
                      {snippet}
                      {(hit.content || "").trim().length > 280 ? "…" : ""}
                    </p>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}

      {activeLiveResult && activeLiveResult.answer && (
        <div className="q-answer-box" style={{ marginTop: 12 }} role="region" aria-label="Hasil Uji Live LLM">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>
              Jawaban Aktual — Giliran #{activeLiveResult.turnIndex} ({activeLiveResult.meta.model || "model aktif"}) —{" "}
              {activeLiveResult.theme}
            </strong>
            <button type="button" className="q-btn primary" onClick={() => setDialogOpen(true)}>
              Simpan ke Quality Lab
            </button>
          </div>
          <p className="q-muted" style={{ marginTop: 4 }}>
            Pertanyaan dikirim: &ldquo;{activeLiveResult.question}&rdquo; · Konteks sebelumnya:{" "}
            <strong>{activeLiveResult.priorContext.length}</strong> pesan
          </p>
          <p style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{activeLiveResult.answer}</p>
        </div>
      )}

      {dialogOpen && activeLiveResult && activeLiveResult.answer && (
        <EvaluationDialog
          open={true}
          onClose={() => setDialogOpen(false)}
          userKey={userKey}
          workspaceKey={workspaceKey}
          storageMode={storageMode}
          onStorageModeChange={onStorageModeChange}
          serverClient={serverClient}
          roomId={activeLiveResult.meta.room_id || null}
          theme={activeLiveResult.theme}
          requestMode={activeLiveResult.mode}
          assistantMessage={{
            id: activeLiveResult.meta.turn_id || `admin_test_${activeLiveResult.turnIndex}`,
            role: "assistant",
            content: activeLiveResult.answer,
            references: activeLiveResult.references,
            model_used: activeLiveResult.meta.model,
            request_id: activeLiveResult.meta.request_id,
            turn_id: activeLiveResult.meta.turn_id,
            mode_kapabilitas: activeLiveResult.mode,
            timings: activeLiveResult.meta.timings,
          }}
          pairedUserMessage={{
            id: `admin_q_${activeLiveResult.turnIndex}`,
            role: "user",
            content: activeLiveResult.question,
          }}
          candidateUserMessages={[
            {
              id: `admin_q_${activeLiveResult.turnIndex}`,
              role: "user",
              content: activeLiveResult.question,
            },
          ]}
          priorMessages={activeLiveResult.priorContext}
          capturedTrace={activeLiveResult.trace}
          onSaved={() => {
            setDialogOpen(false);
            onCaseSaved();
          }}
        />
      )}
    </div>
  );
}
