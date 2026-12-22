"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ThumbsUpIcon } from "@phosphor-icons/react/dist/csr/ThumbsUp";
import { ThumbsDownIcon } from "@phosphor-icons/react/dist/csr/ThumbsDown";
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

const ICON_PRIVACY_HINT =
  "Klik langsung mengirim penilaian beserta satu pasangan pertanyaan dan jawaban yang disaring ke tim admin (rincian di Privasi & Data).";

/**
 * Minimal one-click 👍/👎 feedback control (Revisi Tahap 2):
 * - Action row shows only the 👍/👎 icons with subtle active styling, tooltips, and accessible descriptions.
 * - Clicking 👍 or 👎 saves immediately and opens the detail pop-up.
 * - Closing the pop-up (outside click, Escape, or keyboard focus leaving) auto-saves changed valid details once.
 * - Cancel discards the draft and withdraws the feedback (DELETE) after any in-flight save settles.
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
  const [detailError, setDetailError] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [srStatus, setSrStatus] = useState<string>("");

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef(createFeedbackMutationQueue());
  const savedRef = useRef<ChatFeedbackRecord | null>(initialFeedback);
  const activeVoteRef = useRef<FeedbackVote | null>(initialFeedback?.vote ?? null);
  const categoryRef = useRef<string>(initialFeedback?.category || "");
  const commentRef = useRef<string>(initialFeedback?.comment || "");
  const popoverOpenRef = useRef<boolean>(false);
  const draftDirtyRef = useRef<boolean>(false);
  const cancelingRef = useRef<boolean>(false);
  const pendingCancelRef = useRef<boolean>(false);
  const mountedRef = useRef(true);
  const identityKey = `${userId}::${roomId}::${messageId}`;
  const identityRef = useRef<string>(identityKey);
  const syncedIdentityRef = useRef(identityKey);

  activeVoteRef.current = activeVote;
  categoryRef.current = category;
  commentRef.current = comment;
  popoverOpenRef.current = popoverOpen;
  identityRef.current = identityKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The parent echoes onFeedbackChange through initialFeedback. Acknowledging our
  // own save must not dismiss the dialog, erase a draft or invalidate queued clicks.
  useEffect(() => {
    const sameMessage = syncedIdentityRef.current === identityKey;
    syncedIdentityRef.current = identityKey;
    if (
      sameMessage && initialFeedback &&
      savedRef.current?.id === initialFeedback.id &&
      savedRef.current.revision === initialFeedback.revision
    ) return;

    queueRef.current.bumpEpoch();
    savedRef.current = initialFeedback ?? null;
    activeVoteRef.current = initialFeedback?.vote ?? null;
    categoryRef.current = initialFeedback?.category || "";
    commentRef.current = initialFeedback?.comment || "";
    draftDirtyRef.current = false;
    cancelingRef.current = false;
    pendingCancelRef.current = false;
    popoverOpenRef.current = false;
    setSavedFeedback(initialFeedback ?? null);
    setActiveVote(initialFeedback?.vote ?? null);
    setCategory(initialFeedback?.category || "");
    setComment(initialFeedback?.comment || "");
    setPopoverOpen(false);
    setSavePhase(initialFeedback ? "saved" : "idle");
    setSaveError(null);
    setDetailError(null);
    setWithdrawing(false);
    setSrStatus("");
  }, [identityKey, initialFeedback?.id, initialFeedback?.revision]);

  const closeAndCommitDetail = useCallback(() => {
    if (!popoverOpenRef.current || pendingCancelRef.current) return;

    const trimmedComment = commentRef.current.trim();
    if (trimmedComment.length > FEEDBACK_MAX_COMMENT_CHARS) {
      setDetailError(`Komentar maksimal ${FEEDBACK_MAX_COMMENT_CHARS} karakter.`);
      return;
    }
    if (trimmedComment && detectSensitiveFeedbackText(trimmedComment)) {
      setDetailError(
        "Komentar mengandung informasi sensitif atau format tidak aman. Hapus data pribadi lalu coba lagi. Penilaian Anda tetap tersimpan.",
      );
      return;
    }

    const currentVote = activeVoteRef.current ?? savedRef.current?.vote ?? null;
    const desiredCategory = currentVote === "down" ? categoryRef.current || null : null;
    const desiredComment = trimmedComment || null;

    setDetailError(null);
    popoverOpenRef.current = false;
    setPopoverOpen(false);

    const existing = savedRef.current;
    if (
      existing &&
      desiredCategory === (existing.category ?? null) &&
      desiredComment === (existing.comment ?? null)
    ) {
      draftDirtyRef.current = false;
      return;
    }
    if (!existing && desiredCategory === null && desiredComment === null) {
      draftDirtyRef.current = false;
      return;
    }

    const capturedIdentity = identityRef.current;
    void queueRef.current.enqueue(async (runEpoch) => {
      if (
        runEpoch !== queueRef.current.getEpoch() ||
        identityRef.current !== capturedIdentity ||
        pendingCancelRef.current
      ) {
        return;
      }
      const current = savedRef.current;
      if (!current) return;

      const finalCategory = current.vote === "down" ? desiredCategory : null;
      if (
        finalCategory === (current.category ?? null) &&
        desiredComment === (current.comment ?? null)
      ) {
        draftDirtyRef.current = false;
        return;
      }

      try {
        const updated = await updateChatFeedback(current.id, {
          expectedRevision: current.revision,
          category: finalCategory,
          comment: desiredComment,
        });
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity
        ) {
          return;
        }
        savedRef.current = updated;
        if (pendingCancelRef.current) return;
        draftDirtyRef.current = false;
        if (mountedRef.current) {
          setSavedFeedback(updated);
          setCategory(updated.category || "");
          setComment(updated.comment || "");
          setDetailError(null);
          setSaveError(null);
          setSrStatus("Detail masukan tersimpan");
        }
        onFeedbackChange?.(updated);
      } catch (err) {
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity ||
          pendingCancelRef.current
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : "Gagal menyimpan detail masukan.";
        if (mountedRef.current) {
          setDetailError(msg);
          setSaveError(msg);
          setSavePhase("error");
        }
      }
    });
  }, [onFeedbackChange]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        cancelingRef.current = false;
        closeAndCommitDetail();
      }
    };
    const onMouseUp = () => {
      if (!pendingCancelRef.current) {
        cancelingRef.current = false;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        cancelingRef.current = false;
        closeAndCommitDetail();
      }
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keydown", onKey);
    };
  }, [popoverOpen, closeAndCommitDetail]);

  const runVoteSave = (vote: FeedbackVote) => {
    if (disabled || withdrawing || !roomId || !messageId || !answerContent.trim()) return;

    // Use the visible selection even when its save is still in flight.
    if (
      activeVoteRef.current === vote &&
      savePhase !== "error" &&
      !pendingCancelRef.current
    ) {
      cancelingRef.current = false;
      popoverOpenRef.current = true;
      setPopoverOpen(true);
      setDetailError(null);
      return;
    }

    const switchingVote = activeVoteRef.current !== null && activeVoteRef.current !== vote;
    pendingCancelRef.current = false;
    cancelingRef.current = false;
    activeVoteRef.current = vote;
    setActiveVote(vote);
    setSavePhase("saving");
    setSaveError(null);
    setDetailError(null);
    setSrStatus("Menyimpan penilaian");
    if (switchingVote) {
      draftDirtyRef.current = false;
      categoryRef.current = "";
      commentRef.current = "";
      setCategory("");
      setComment("");
    }
    popoverOpenRef.current = true;
    setPopoverOpen(true);

    const capturedIdentity = identityRef.current;
    void queueRef.current.enqueue(async (runEpoch) => {
      try {
        if (onEnsureHistorySynced) {
          await onEnsureHistorySynced();
        }
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity
        ) {
          return;
        }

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

        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity
        ) {
          return;
        }
        // Always record the server entity so a queued Cancel can DELETE it without fake cancellation
        savedRef.current = record;
        if (pendingCancelRef.current) return;

        if (mountedRef.current && activeVoteRef.current === vote) {
          setSavedFeedback(record);
          setActiveVote(record.vote);
          if (!draftDirtyRef.current) {
            categoryRef.current = record.category || "";
            commentRef.current = record.comment || "";
            setCategory(record.category || "");
            setComment(record.comment || "");
          }
          setSavePhase("saved");
          setSaveError(null);
          setSrStatus("Penilaian tersimpan");
        }
        onFeedbackChange?.(record);
      } catch (err) {
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity ||
          activeVoteRef.current !== vote ||
          pendingCancelRef.current
        ) {
          return;
        }
        const msg = err instanceof Error ? err.message : "Gagal menyimpan masukan.";
        if (mountedRef.current) {
          setSavePhase("error");
          setSaveError(msg);
          setActiveVote(savedRef.current ? savedRef.current.vote : null);
        }
      }
    });
  };

  const handleCancel = () => {
    if (disabled || withdrawing) return;

    cancelingRef.current = true;
    pendingCancelRef.current = true;
    draftDirtyRef.current = false;
    popoverOpenRef.current = false;
    categoryRef.current = "";
    commentRef.current = "";
    setPopoverOpen(false);
    setCategory("");
    setComment("");
    setDetailError(null);
    setSaveError(null);
    setWithdrawing(true);

    const capturedIdentity = identityRef.current;
    void queueRef.current.enqueue(async (runEpoch) => {
      if (
        runEpoch !== queueRef.current.getEpoch() ||
        identityRef.current !== capturedIdentity
      ) {
        return;
      }

      const current = savedRef.current;
      if (!current) {
        pendingCancelRef.current = false;
        cancelingRef.current = false;
        if (mountedRef.current) {
          setSavedFeedback(null);
          setActiveVote(null);
          setSavePhase("idle");
          setWithdrawing(false);
          setSrStatus("Masukan dibatalkan");
        }
        return;
      }

      try {
        await withdrawChatFeedback(current.id);
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity
        ) {
          return;
        }
        savedRef.current = null;
        pendingCancelRef.current = false;
        cancelingRef.current = false;
        if (mountedRef.current) {
          setSavedFeedback(null);
          setActiveVote(null);
          setCategory("");
          setComment("");
          setSavePhase("idle");
          setSaveError(null);
          setDetailError(null);
          setWithdrawing(false);
          setSrStatus("Masukan ditarik");
        }
        onFeedbackChange?.(null);
      } catch (err) {
        if (
          runEpoch !== queueRef.current.getEpoch() ||
          identityRef.current !== capturedIdentity
        ) {
          return;
        }
        pendingCancelRef.current = false;
        cancelingRef.current = false;
        const msg = err instanceof Error ? err.message : "Gagal menarik masukan.";
        if (mountedRef.current) {
          setSavedFeedback(current);
          setActiveVote(current.vote);
          setSavePhase("error");
          setSaveError(msg);
          setWithdrawing(false);
        }
      }
    });
  };

  const handlePopoverBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (cancelingRef.current || pendingCancelRef.current) return;
    const nextTarget = e.relatedTarget as Node | null;
    if (nextTarget && popoverRef.current?.contains(nextTarget)) return;
    if (nextTarget && wrapRef.current?.contains(nextTarget)) return;
    closeAndCommitDetail();
  };

  const displayVote = activeVote ?? savedFeedback?.vote ?? null;
  const popupTitle =
    displayVote === "down" ? "Apa yang bisa kami perbaiki?" : "Apa yang membantu?";
  const privacyDescId = `jst-fb-desc-${messageId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  return (
    <div className="jst-fb-wrap" ref={wrapRef}>
      <span id={privacyDescId} className="jst-fb-sr-only">
        {ICON_PRIVACY_HINT}
      </span>
      <span className="jst-fb-sr-only" role="status" aria-live="polite">
        {srStatus}
      </span>

      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${displayVote === "up" ? "is-active" : ""}`}
        aria-label="Jawaban membantu"
        aria-describedby={privacyDescId}
        aria-pressed={displayVote === "up"}
        aria-expanded={popoverOpen && displayVote === "up"}
        title={`Jawaban membantu — ${ICON_PRIVACY_HINT}`}
        disabled={disabled || withdrawing}
        onClick={() => runVoteSave("up")}
      >
        <ThumbsUpIcon size={15} weight={displayVote === "up" ? "fill" : "regular"} />
      </button>

      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${displayVote === "down" ? "is-active" : ""}`}
        aria-label="Jawaban perlu diperbaiki"
        aria-describedby={privacyDescId}
        aria-pressed={displayVote === "down"}
        aria-expanded={popoverOpen && displayVote === "down"}
        title={`Jawaban perlu diperbaiki — ${ICON_PRIVACY_HINT}`}
        disabled={disabled || withdrawing}
        onClick={() => runVoteSave("down")}
      >
        <ThumbsDownIcon size={15} weight={displayVote === "down" ? "fill" : "regular"} />
      </button>

      {savePhase === "error" && !popoverOpen && saveError && (
        <span className="jst-fb-status is-error" role="alert">
          {saveError}
        </span>
      )}

      {popoverOpen && (
        <div
          className="jst-fb-popover"
          ref={popoverRef}
          role="dialog"
          aria-label={popupTitle}
          onBlur={handlePopoverBlur}
        >
          <div className="jst-fb-popover-head">
            <strong>{popupTitle}</strong>
          </div>

          {savePhase === "error" && saveError && (
            <p className="jst-fb-error" role="alert">
              {saveError}
            </p>
          )}

          {savedFeedback?.text_excluded && (
            <p className="jst-fb-excluded-note" role="note">
              Penilaian tersimpan tanpa teks percakapan karena terdeteksi data sensitif atau teks
              melebihi batas panjang.
            </p>
          )}

          <div className="jst-fb-form">
            {displayVote === "down" && (
              <div className="jst-fb-reasons">
                {FEEDBACK_NEGATIVE_CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    className={`jst-fb-chip ${category === cat ? "is-selected" : ""}`}
                    aria-pressed={category === cat}
                    onClick={() => {
                      draftDirtyRef.current = true;
                      setCategory((prev) => {
                        const next = prev === cat ? "" : cat;
                        categoryRef.current = next;
                        return next;
                      });
                    }}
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
              onChange={(e) => {
                draftDirtyRef.current = true;
                commentRef.current = e.target.value;
                setComment(e.target.value);
                if (detailError) setDetailError(null);
              }}
              placeholder="Tulis catatan tambahan (tersimpan otomatis saat keluar)…"
              aria-label="Catatan masukan"
            />

            {detailError && (
              <p className="jst-fb-error" role="alert">
                {detailError}
              </p>
            )}

            <div className="jst-fb-actions">
              <button
                type="button"
                className="jst-fb-cancel"
                title="Batalkan dan tarik masukan ini"
                aria-label="Cancel — tarik masukan ini"
                disabled={withdrawing}
                onMouseDown={() => {
                  cancelingRef.current = true;
                }}
                onMouseLeave={() => {
                  if (!pendingCancelRef.current) cancelingRef.current = false;
                }}
                onClick={handleCancel}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
