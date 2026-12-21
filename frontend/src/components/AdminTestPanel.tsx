"use client";

import React, { useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { readChatNdjsonStream } from "@/lib/chatStreamReader";
import type { RagSearchResponse } from "@/types/audit";
import type { EvaluationTrace, QualityStorageMode } from "@/types/responseQuality";
import type { QualityServerClient } from "@/lib/qualityServer";
import EvaluationDialog from "./EvaluationDialog";

export interface AdminTestPanelProps {
  userKey: string;
  workspaceKey?: string;
  storageMode?: QualityStorageMode;
  onStorageModeChange?: (mode: QualityStorageMode) => void;
  serverClient?: QualityServerClient;
  onCaseSaved: () => void;
}

interface RetrievalResultSnapshot {
  question: string;
  theme: string;
  response: RagSearchResponse;
}

interface LiveLlmResultSnapshot {
  question: string;
  theme: string;
  answer: string;
  references: Array<Record<string, unknown>>;
  trace: EvaluationTrace | null;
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

/**
 * Admin-only free-form diagnosis & testing panel inside Evaluasi AI (Quality Lab).
 * One question + domain form with two explicit isolated actions:
 * - Uji Retrieval: POST /api/rag/search only (no LLM call, no chat save).
 * - Uji Live LLM: POST /api/chat/stream in isolated eval_test_* room with opt-in trace capture
 *   and explicit "Simpan ke Quality Lab" into Perangkat ini or Tim Admin.
 */
export default function AdminTestPanel({
  userKey,
  workspaceKey = "default",
  storageMode = "device",
  onStorageModeChange,
  serverClient,
  onCaseSaved,
}: AdminTestPanelProps) {
  const [question, setQuestion] = useState("");
  const [theme, setTheme] = useState<string>("PBB-P2");
  const [activeMode, setActiveMode] = useState<null | "retrieval" | "live_llm">(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retrievalResult, setRetrievalResult] = useState<RetrievalResultSnapshot | null>(null);
  const [liveResult, setLiveResult] = useState<LiveLlmResultSnapshot | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const dialogOpenRef = useRef(false);
  dialogOpenRef.current = dialogOpen;

  // Always isolate results and abort any in-flight test when account changes
  useEffect(() => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setStatusMsg(null);
    setErrorMsg(null);
    setRetrievalResult(null);
    setLiveResult(null);
    setDialogOpen(false);
  }, [userKey]);

  // Reset results on storageMode switch ONLY when not actively choosing save destination inside EvaluationDialog
  useEffect(() => {
    if (dialogOpenRef.current) return;
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setStatusMsg(null);
    setErrorMsg(null);
    setRetrievalResult(null);
    setLiveResult(null);
  }, [storageMode]);

  useEffect(() => {
    return () => {
      reqSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const handleCancel = () => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveMode(null);
    setStatusMsg("Pengujian dibatalkan oleh Admin.");
  };

  const handleRunRetrieval = async () => {
    const trimmed = question.trim();
    if (!trimmed) {
      setErrorMsg("Isi pertanyaan terlebih dahulu sebelum menjalankan Uji Retrieval.");
      return;
    }
    if (activeMode !== null) return;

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
        abortRef.current = null;
        setActiveMode(null);
      }
    }
  };

  const handleRunLiveLlm = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed) {
      setErrorMsg("Isi pertanyaan terlebih dahulu sebelum menjalankan Uji Live LLM.");
      return;
    }
    if (activeMode !== null) return;

    const seq = ++reqSeqRef.current;
    const isolatedRoom = `eval_test_${Date.now()}`;
    const ac = new AbortController();
    abortRef.current = ac;
    const submittedTheme = theme;

    setActiveMode("live_llm");
    setErrorMsg(null);
    setLiveResult(null);
    setDialogOpen(false);
    setStatusMsg(`Menjalankan Uji Live LLM terisolasi di ruang ${isolatedRoom} dengan perekaman trace…`);

    try {
      const response = await apiFetch("/api/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          room_id: isolatedRoom,
          tema_pajak: submittedTheme,
          mode_kapabilitas: "konsultasi",
          history: [],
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
        setErrorMsg(`Permintaan Uji Live LLM gagal (HTTP ${response.status}).`);
        setStatusMsg(null);
        return;
      }

      const streamRes = await readChatNdjsonStream(response.body.getReader(), {
        signal: ac.signal,
      });

      if (reqSeqRef.current !== seq || ac.signal.aborted) return;

      const finalAnswer =
        typeof streamRes.done_event?.answer === "string"
          ? streamRes.done_event.answer
          : streamRes.accumulated_tokens;
      const refs = Array.isArray(streamRes.done_event?.references)
        ? streamRes.done_event.references
        : [];
      const capturedTrace = (streamRes.done_event?.evaluation_trace ?? null) as EvaluationTrace | null;

      setLiveResult({
        question: trimmed,
        theme: submittedTheme,
        answer: finalAnswer,
        references: refs,
        trace: capturedTrace,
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
      });

      if (streamRes.terminal_status !== "done") {
        setStatusMsg(
          `Uji Live LLM berhenti (${streamRes.terminal_status})${streamRes.terminal_error ? `: ${streamRes.terminal_error}` : ""}.`,
        );
      } else if (!capturedTrace) {
        setStatusMsg("Selesai tanpa jejak retrieval (trace tidak tersedia). Anda tetap dapat mencatat kasus.");
      } else if (capturedTrace.truncated || capturedTrace.incomplete_mapping) {
        setStatusMsg("Selesai dengan penanda jejak parsial/terpotong. Siap dicatat ke Response Quality Lab.");
      } else {
        setStatusMsg(
          `Selesai dengan jejak lengkap (${capturedTrace.retrieved_hits.length} hit, ${capturedTrace.final_citations.length} sitasi).`,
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
        abortRef.current = null;
        setActiveMode(null);
      }
    }
  };

  const running = activeMode !== null;

  return (
    <div className="q-section-card">
      <h3>Pengujian Pertanyaan Bebas — Uji Retrieval &amp; Uji Live LLM (Khusus Admin)</h3>
      <p className="q-muted">
        <strong>Uji Retrieval</strong> memeriksa pencarian dokumen saja (<code>POST /api/rag/search</code>) tanpa
        memanggil LLM atau menyimpan sebagai jawaban AI. <strong>Uji Live LLM</strong> menjalankan jalur chat aktual (
        <code>POST /api/chat/stream</code>) pada ruang terisolasi (<code>eval_test_*</code>) dengan perekaman trace
        opt-in tanpa memengaruhi riwayat pribadi. Tekan <strong>Enter</strong> untuk menjalankan Uji Live LLM.
      </p>

      <form className="jst-float-form" onSubmit={handleRunLiveLlm} noValidate>
        <div className="q-toolbar-row">
          <select
            value={theme}
            onChange={(e) => setTheme(e.target.value)}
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
                title="Uji jawaban langsung melalui jalur chat aktual /api/chat/stream"
              >
                Uji Live LLM
              </button>
            </>
          )}
        </div>
      </form>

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

      {liveResult && liveResult.answer && (
        <div className="q-answer-box" style={{ marginTop: 12 }} role="region" aria-label="Hasil Uji Live LLM">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>
              Jawaban Aktual ({liveResult.meta.model || "model aktif"}) — {liveResult.theme}
            </strong>
            <button type="button" className="q-btn primary" onClick={() => setDialogOpen(true)}>
              Simpan ke Quality Lab
            </button>
          </div>
          <p className="q-muted" style={{ marginTop: 4 }}>
            Pertanyaan dikirim: &ldquo;{liveResult.question}&rdquo;
          </p>
          <p style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{liveResult.answer}</p>
        </div>
      )}

      {dialogOpen && liveResult && liveResult.answer && (
        <EvaluationDialog
          open={true}
          onClose={() => setDialogOpen(false)}
          userKey={userKey}
          workspaceKey={workspaceKey}
          storageMode={storageMode}
          onStorageModeChange={onStorageModeChange}
          serverClient={serverClient}
          roomId={liveResult.meta.room_id || null}
          theme={liveResult.theme}
          assistantMessage={{
            id: liveResult.meta.turn_id || `admin_test_${Date.now()}`,
            role: "assistant",
            content: liveResult.answer,
            references: liveResult.references,
            model_used: liveResult.meta.model,
            request_id: liveResult.meta.request_id,
            turn_id: liveResult.meta.turn_id,
            timings: liveResult.meta.timings,
          }}
          pairedUserMessage={{
            id: `admin_q_${Date.now()}`,
            role: "user",
            content: liveResult.question,
          }}
          candidateUserMessages={[
            { id: `admin_q_${Date.now()}`, role: "user", content: liveResult.question },
          ]}
          priorMessages={[]}
          capturedTrace={liveResult.trace}
          onSaved={() => {
            setDialogOpen(false);
            onCaseSaved();
          }}
        />
      )}
    </div>
  );
}
