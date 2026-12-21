"use client";

import React, { useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { readChatNdjsonStream } from "@/lib/chatStreamReader";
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

/**
 * Admin-only isolated chat testing & trace capture panel inside Dashboard Admin (13D-1).
 * Preserves 100% of Batch 12 trace capture, cancellation, incomplete-trace notices,
 * and EvaluationDialog recording WITHOUT exposing technical controls on the regular chat page.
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
  const [theme, setTheme] = useState("PBB-P2");
  const [running, setRunning] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [references, setReferences] = useState<Array<Record<string, unknown>>>([]);
  const [trace, setTrace] = useState<EvaluationTrace | null>(null);
  const [meta, setMeta] = useState<{
    model?: string;
    request_id?: string;
    turn_id?: string;
    room_id?: string;
    timings?: { first_token_ms?: number | null; total_ms?: number | null };
  }>({});
  const [dialogOpen, setDialogOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim() || running) return;
    const isolatedRoom = `eval_test_${Date.now()}`;
    const ac = new AbortController();
    abortRef.current = ac;

    setRunning(true);
    setAnswer("");
    setReferences([]);
    setTrace(null);
    setStatusMsg(`Menjalankan uji terisolasi di ruang ${isolatedRoom} dengan perekaman trace…`);

    try {
      const response = await apiFetch("/api/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: question.trim(),
          room_id: isolatedRoom,
          tema_pajak: theme,
          mode_kapabilitas: "konsultasi",
          history: [],
          evaluation_capture: true,
        }),
        signal: ac.signal,
      });

      if (!response.ok || !response.body) {
        setStatusMsg(`Permintaan gagal (HTTP ${response.status}).`);
        return;
      }

      const streamRes = await readChatNdjsonStream(response.body.getReader(), {
        signal: ac.signal,
      });

      const finalAnswer =
        typeof streamRes.done_event?.answer === "string"
          ? streamRes.done_event.answer
          : streamRes.accumulated_tokens;
      setAnswer(finalAnswer);
      setReferences(Array.isArray(streamRes.done_event?.references) ? streamRes.done_event.references : []);
      const capturedTrace = (streamRes.done_event?.evaluation_trace ?? null) as EvaluationTrace | null;
      setTrace(capturedTrace);
      setMeta({
        model: streamRes.done_event?.model_used,
        request_id: streamRes.done_event?.request_id,
        turn_id: streamRes.done_event?.turn_id,
        room_id: isolatedRoom,
        timings: {
          first_token_ms: streamRes.done_event?.timings?.first_token_ms ?? streamRes.ttft_ms,
          total_ms: streamRes.done_event?.timings?.total_ms ?? streamRes.total_ms,
        },
      });

      if (streamRes.terminal_status !== "done") {
        setStatusMsg(
          `Uji berhenti (${streamRes.terminal_status})${streamRes.terminal_error ? `: ${streamRes.terminal_error}` : ""}.`,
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
      if ((err as Error)?.name === "AbortError") {
        setStatusMsg("Uji dibatalkan oleh Admin.");
      } else {
        setStatusMsg(`Gagal menjalankan uji: ${err instanceof Error ? err.message : "Kesalahan jaringan"}`);
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  return (
    <div className="q-section-card">
      <h3>Uji Jalur Chat Aktual &amp; Rekam Trace (Khusus Admin)</h3>
      <p className="q-muted">
        Menjalankan pertanyaan melalui <code>/api/chat/stream</code> pada ruang terisolasi (
        <code>eval_test_*</code>) dengan perekaman trace opt-in tanpa memengaruhi riwayat pribadi.
      </p>

      <form className="jst-float-form" onSubmit={handleRunTest}>
        <div className="q-toolbar-row">
          <select value={theme} onChange={(e) => setTheme(e.target.value)} aria-label="Tema pajak uji">
            <option value="PBB-P2">PBB-P2</option>
            <option value="PBJT">PBJT</option>
            <option value="BPHTB">BPHTB</option>
            <option value="REKLAME">REKLAME</option>
            <option value="PAT">PAT</option>
          </select>
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Tulis pertanyaan sintetis atau pertanyaan uji Admin…"
            style={{ flex: 1 }}
            required
          />
          {running ? (
            <button type="button" className="q-btn danger" onClick={() => abortRef.current?.abort()}>
              Batalkan Uji
            </button>
          ) : (
            <button type="submit" className="q-btn primary" disabled={!question.trim()}>
              Jalankan Uji &amp; Rekam Trace
            </button>
          )}
        </div>
      </form>

      {statusMsg && <div className="q-notice-info" style={{ marginTop: 10 }}>{statusMsg}</div>}

      {answer && (
        <div className="q-answer-box" style={{ marginTop: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong>Jawaban Aktual ({meta.model || "model aktif"})</strong>
            <button type="button" className="q-btn primary" onClick={() => setDialogOpen(true)}>
              Simpan ke Quality Lab
            </button>
          </div>
          <p style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{answer}</p>
        </div>
      )}

      {dialogOpen && answer && (
        <EvaluationDialog
          open={true}
          onClose={() => setDialogOpen(false)}
          userKey={userKey}
          workspaceKey={workspaceKey}
          storageMode={storageMode}
          onStorageModeChange={onStorageModeChange}
          serverClient={serverClient}
          roomId={meta.room_id || null}
          theme={theme}
          assistantMessage={{
            id: meta.turn_id || `admin_test_${Date.now()}`,
            role: "assistant",
            content: answer,
            references,
            model_used: meta.model,
            request_id: meta.request_id,
            turn_id: meta.turn_id,
            timings: meta.timings,
          }}
          pairedUserMessage={{
            id: `admin_q_${Date.now()}`,
            role: "user",
            content: question.trim(),
          }}
          candidateUserMessages={[
            { id: `admin_q_${Date.now()}`, role: "user", content: question.trim() },
          ]}
          priorMessages={[]}
          capturedTrace={trace}
          onSaved={() => {
            setDialogOpen(false);
            onCaseSaved();
          }}
        />
      )}
    </div>
  );
}
