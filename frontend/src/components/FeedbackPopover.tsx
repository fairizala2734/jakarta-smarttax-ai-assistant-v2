"use client";

import React, { useEffect, useRef, useState } from "react";
import { ThumbsUpIcon } from "@phosphor-icons/react/dist/csr/ThumbsUp";
import { ThumbsDownIcon } from "@phosphor-icons/react/dist/csr/ThumbsDown";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import {
  type ChatFeedbackRecord,
  type FeedbackVote,
  FEEDBACK_MAX_COMMENT_CHARS,
  FEEDBACK_NEGATIVE_CATEGORIES,
  FEEDBACK_NOTICE_VERSION,
  createFeedbackMutationQueue,
  detectSensitiveFeedbackText,
  submitChatFeedback,
  updateChatFeedback,
  withdrawChatFeedback,
} from "@/lib/chatFeedback";

export interface FeedbackPopoverProps {
  userId: string;
  roomId: string;
  messageId: string;
  answerContent: string;
  disabled?: boolean;
  initialFeedback?: ChatFeedbackRecord | null;
  onEnsureHistorySynced?: () => Promise<void>;
  onFeedbackChange?: (next: ChatFeedbackRecord | null) => void;
}

/**
 * One-click thumbs-up / thumbs-down feedback control (Tahap 2).
 * - Clicking 👍 or 👎 immediately saves the reaction (with server-verified Q&A pair)
 *   and opens the detail pop-up without waiting for the server response.
 * - Closing the pop-up (X, Tutup, Escape, outside click) NEVER cancels saving,
 *   withdraws feedback, or submits an unsaved draft.
 * - Category and comment may be left empty; never shows the word "opsional".
 */
export default function FeedbackPopover({
  userId,
  roomId,
  messageId,
  answerContent,
  disabled = false,
  initialFeedback = null,
  onEnsureHistorySynced,
  onFeedbackChange,
}: FeedbackPopoverProps) {
  const [savedFeedback, setSavedFeedback] = useState<ChatFeedbackRecord | null>(initialFeedback);
  const [activeVote, setActiveVote] = useState<FeedbackVote | null>(initialFeedback?.vote ?? null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [category, setCategory] = useState<string>(initialFeedback?.category || "");
  const [comment, setComment] = useState<string>(initialFeedback?.comment || "");
  const [savePhase, setSavePhase] = useState<"idle" | "saving" | "saved" | "error">(
    initialFeedback ? "saved" : "idle",
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [detailPhase, setDetailPhase] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [detailError, setDetailError] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [lastAttemptedVote, setLastAttemptedVote] = useState<FeedbackVote | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef(createFeedbackMutationQueue());
  const savedRef = useRef<ChatFeedbackRecord | null>(initialFeedback);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync external initialFeedback (e.g. account switch or reload from /api/feedback/mine)
  useEffect(() => {
    queueRef.current.bumpEpoch();
    savedRef.current = initialFeedback ?? null;
    setSavedFeedback(initialFeedback ?? null);
    setActiveVote(initialFeedback?.vote ?? null);
    setCategory(initialFeedback?.category || "");
    setComment(initialFeedback?.comment || "");
    setSavePhase(initialFeedback ? "saved" : "idle");
    setSaveError(null);
    setDetailPhase("idle");
    setDetailError(null);
    setLastAttemptedVote(null);
  }, [userId, roomId, messageId, initialFeedback?.id, initialFeedback?.revision]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopoverOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }, [popoverOpen]);

  const runVoteSave = (vote: FeedbackVote) => {
    if (disabled || !roomId || !messageId || !answerContent.trim()) return;

    // Clicking the already-saved active icon simply reopens the pop-up without duplicate POST
    if (savedRef.current && savedRef.current.vote === vote && savePhase === "saved") {
      setPopoverOpen(true);
      return;
    }

    const switchingVote = Boolean(savedRef.current && savedRef.current.vote !== vote);
    setActiveVote(vote);
    setLastAttemptedVote(vote);
    setSavePhase("saving");
    setSaveError(null);
    setDetailPhase("idle");
    setDetailError(null);
    if (switchingVote) {
      setCategory("");
      setComment("");
    }
    // Open pop-up immediately without waiting for the server response
    setPopoverOpen(true);

    void queueRef.current.enqueue(async (runEpoch) => {
      try {
        if (onEnsureHistorySynced) {
          await onEnsureHistorySynced();
        }
        if (runEpoch !== queueRef.current.getEpoch()) return;

        let record: ChatFeedbackRecord;
        const current = savedRef.current;
        if (current) {
          record = await updateChatFeedback(current.id, {
            expectedRevision: current.revision,
            vote,
          });
        } else {
          record = await submitChatFeedback({
            roomId,
            messageId,
            vote,
            answerContent,
            noticeVersion: FEEDBACK_NOTICE_VERSION,
          });
        }

        if (runEpoch !== queueRef.current.getEpoch()) return;
        savedRef.current = record;
        if (mountedRef.current) {
          setSavedFeedback(record);
          setActiveVote(record.vote);
          setCategory(record.category || "");
          setComment(record.comment || "");
          setSavePhase("saved");
          setSaveError(null);
          setLastAttemptedVote(null);
        }
        onFeedbackChange?.(record);
      } catch (err) {
        if (runEpoch !== queueRef.current.getEpoch()) return;
        const msg = err instanceof Error ? err.message : "Gagal menyimpan masukan.";
        if (mountedRef.current) {
          setSavePhase("error");
          setSaveError(msg);
          if (!savedRef.current) {
            setActiveVote(null);
          } else {
            setActiveVote(savedRef.current.vote);
          }
        }
      }
    });
  };

  const handleSaveDetail = (e: React.FormEvent) => {
    e.preventDefault();
    if (disabled || withdrawing) return;

    const trimmedComment = comment.trim();
    if (trimmedComment.length > FEEDBACK_MAX_COMMENT_CHARS) {
      setDetailPhase("error");
      setDetailError(`Komentar maksimal ${FEEDBACK_MAX_COMMENT_CHARS} karakter.`);
      return;
    }
    if (trimmedComment && detectSensitiveFeedbackText(trimmedComment)) {
      setDetailPhase("error");
      setDetailError(
        "Komentar mengandung informasi sensitif atau format tidak aman. Hapus data pribadi lalu coba lagi. Penilaian Anda tetap tersimpan.",
      );
      return;
    }

    setDetailPhase("saving");
    setDetailError(null);

    void queueRef.current.enqueue(async (runEpoch) => {
      const current = savedRef.current;
      if (!current) {
        if (mountedRef.current) {
          setDetailPhase("error");
          setDetailError("Penilaian awal belum tersimpan. Klik Coba lagi terlebih dahulu.");
        }
        return;
      }
      try {
        const updated = await updateChatFeedback(current.id, {
          expectedRevision: current.revision,
          category: current.vote === "down" ? category || null : null,
          comment: trimmedComment || null,
        });
        if (runEpoch !== queueRef.current.getEpoch()) return;
        savedRef.current = updated;
        if (mountedRef.current) {
          setSavedFeedback(updated);
          setCategory(updated.category || "");
          setComment(updated.comment || "");
          setDetailPhase("saved");
          setDetailError(null);
        }
        onFeedbackChange?.(updated);
      } catch (err) {
        if (runEpoch !== queueRef.current.getEpoch()) return;
        const msg = err instanceof Error ? err.message : "Gagal menyimpan detail masukan.";
        if (mountedRef.current) {
          setDetailPhase("error");
          setDetailError(msg);
        }
      }
    });
  };

  const handleWithdraw = () => {
    if (disabled || withdrawing) return;
    const current = savedRef.current;
    if (!current) return;

    // Bump epoch immediately so any in-flight late response cannot revive withdrawn feedback
    const withdrawEpoch = queueRef.current.bumpEpoch();
    setWithdrawing(true);
    setSaveError(null);
    setDetailError(null);

    void queueRef.current.enqueue(async () => {
      try {
        await withdrawChatFeedback(current.id);
        if (withdrawEpoch !== queueRef.current.getEpoch()) return;
        savedRef.current = null;
        if (mountedRef.current) {
          setSavedFeedback(null);
          setActiveVote(null);
          setCategory("");
          setComment("");
          setSavePhase("idle");
          setDetailPhase("idle");
          setLastAttemptedVote(null);
          setPopoverOpen(false);
          setWithdrawing(false);
        }
        onFeedbackChange?.(null);
      } catch (err) {
        if (mountedRef.current) {
          setWithdrawing(false);
          setDetailError(err instanceof Error ? err.message : "Gagal menarik masukan.");
        }
      }
    });
  };

  const displayVote = activeVote ?? savedFeedback?.vote ?? null;
  const popupTitle =
    displayVote === "down" ? "Apa yang bisa kami perbaiki?" : "Apa yang membantu?";

  return (
    <div className="jst-fb-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${displayVote === "up" ? "is-active" : ""}`}
        aria-label="Jawaban membantu"
        aria-pressed={displayVote === "up"}
        title="Jawaban membantu"
        disabled={disabled || withdrawing}
        onClick={() => runVoteSave("up")}
      >
        <ThumbsUpIcon size={15} weight={displayVote === "up" ? "fill" : "regular"} />
      </button>

      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${displayVote === "down" ? "is-active" : ""}`}
        aria-label="Jawaban perlu diperbaiki"
        aria-pressed={displayVote === "down"}
        aria-expanded={popoverOpen}
        title="Jawaban perlu diperbaiki"
        disabled={disabled || withdrawing}
        onClick={() => runVoteSave("down")}
      >
        <ThumbsDownIcon size={15} weight={displayVote === "down" ? "fill" : "regular"} />
      </button>

      {savePhase === "saving" && (
        <span className="jst-fb-status" role="status">
          Menyimpan…
        </span>
      )}
      {savePhase === "saved" && (
        <span className="jst-fb-status" role="status">
          Tersimpan
        </span>
      )}
      {savePhase === "error" && (
        <span className="jst-fb-status is-error" role="alert">
          Gagal menyimpan{" "}
          {lastAttemptedVote && (
            <button
              type="button"
              className="jst-fb-inline-action"
              onClick={() => runVoteSave(lastAttemptedVote)}
            >
              Coba lagi
            </button>
          )}
        </span>
      )}

      {savedFeedback && !popoverOpen && (
        <button
          type="button"
          className="jst-fb-inline-action"
          disabled={withdrawing}
          onClick={handleWithdraw}
        >
          Tarik masukan
        </button>
      )}

      <span className="jst-fb-pre-notice">
        Klik 👍/👎 langsung mengirim penilaian beserta pertanyaan &amp; jawaban ini ke tim admin (
        <a href="/ketentuan-privasi" target="_blank" rel="noopener noreferrer">
          Privasi &amp; retensi
        </a>
        ).
      </span>

      {popoverOpen && (
        <div className="jst-fb-popover" role="dialog" aria-label={popupTitle}>
          <div className="jst-fb-popover-head">
            <strong>{popupTitle}</strong>
            <button
              type="button"
              className="jst-fb-close"
              aria-label="Tutup"
              onClick={() => setPopoverOpen(false)}
            >
              <XIcon size={15} />
            </button>
          </div>

          <div className="jst-fb-state-row" role="status">
            {savePhase === "saving" && <span>Menyimpan penilaian…</span>}
            {savePhase === "saved" && <span>Tersimpan</span>}
            {savePhase === "error" && (
              <span className="is-error">
                {saveError || "Gagal menyimpan penilaian."}{" "}
                {lastAttemptedVote && (
                  <button
                    type="button"
                    className="jst-fb-inline-action"
                    onClick={() => runVoteSave(lastAttemptedVote)}
                  >
                    Coba lagi
                  </button>
                )}
              </span>
            )}
          </div>

          {savedFeedback?.text_excluded && (
            <p className="jst-fb-excluded-note" role="note">
              Penilaian tersimpan tanpa teks percakapan karena terdeteksi data sensitif atau teks
              melebihi batas panjang.
            </p>
          )}

          <form className="jst-fb-form" onSubmit={handleSaveDetail}>
            {displayVote === "down" && (
              <div className="jst-fb-reasons">
                {FEEDBACK_NEGATIVE_CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    className={`jst-fb-chip ${category === cat ? "is-selected" : ""}`}
                    aria-pressed={category === cat}
                    onClick={() => setCategory((prev) => (prev === cat ? "" : cat))}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            )}

            <textarea
              rows={2}
              maxLength={FEEDBACK_MAX_COMMENT_CHARS}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Tulis catatan tambahan di sini…"
              aria-label="Catatan masukan"
            />

            {detailError && (
              <p className="jst-fb-error" role="alert">
                {detailError}
              </p>
            )}
            {detailPhase === "saved" && !detailError && (
              <p className="jst-fb-saved-detail" role="status">
                Detail tersimpan
              </p>
            )}

            <div className="jst-fb-actions">
              <button
                type="button"
                className="jst-float-btn"
                onClick={() => setPopoverOpen(false)}
              >
                Tutup
              </button>
              {savedFeedback && (
                <button
                  type="button"
                  className="jst-float-btn"
                  disabled={withdrawing}
                  onClick={handleWithdraw}
                >
                  {withdrawing ? "Menarik…" : "Tarik masukan"}
                </button>
              )}
              <button
                type="submit"
                className="jst-float-btn primary"
                disabled={detailPhase === "saving" || savePhase === "saving" || !savedFeedback}
              >
                {detailPhase === "saving" ? "Menyimpan…" : "Simpan detail"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
