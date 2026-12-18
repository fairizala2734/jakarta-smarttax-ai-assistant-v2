"use client";

import React, { useEffect, useRef, useState } from "react";
import { ThumbsUpIcon } from "@phosphor-icons/react/dist/csr/ThumbsUp";
import { ThumbsDownIcon } from "@phosphor-icons/react/dist/csr/ThumbsDown";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import {
  type LocalFeedbackReaction,
  NEGATIVE_FEEDBACK_REASONS,
  removeLocalFeedbackReaction,
  saveLocalFeedbackReaction,
} from "@/lib/account";

export interface FeedbackPopoverProps {
  userId: string;
  messageId: string;
  initialReaction?: LocalFeedbackReaction | null;
  onReactionChange?: (next: LocalFeedbackReaction | null) => void;
}

/**
 * Simple thumbs-up / thumbs-down reaction control for completed chat answers (13D-2).
 * Transitional local-only storage per account on this device — NEVER copies chat content
 * and NEVER claims data was sent to a central repository.
 */
export default function FeedbackPopover({
  userId,
  messageId,
  initialReaction = null,
  onReactionChange,
}: FeedbackPopoverProps) {
  const [reaction, setReaction] = useState<LocalFeedbackReaction | null>(initialReaction);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [reason, setReason] = useState<string>(initialReaction?.reason || "");
  const [comment, setComment] = useState<string>(initialReaction?.comment || "");
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setReaction(initialReaction ?? null);
    setReason(initialReaction?.reason || "");
    setComment(initialReaction?.comment || "");
  }, [initialReaction]);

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

  const handleThumbUp = () => {
    setPopoverOpen(false);
    if (reaction?.vote === "up") {
      removeLocalFeedbackReaction(userId, messageId);
      setReaction(null);
      onReactionChange?.(null);
      setStatusNotice(null);
      return;
    }
    const res = saveLocalFeedbackReaction(userId, { message_id: messageId, vote: "up" });
    if (res.ok) {
      setReaction(res.record);
      onReactionChange?.(res.record);
      setStatusNotice("Tersimpan di perangkat ini");
    } else {
      setStatusNotice(res.error);
    }
  };

  const handleThumbDownClick = () => {
    if (popoverOpen) {
      setPopoverOpen(false);
      return;
    }
    setPopoverOpen(true);
  };

  const handleSaveNegative = (e: React.FormEvent) => {
    e.preventDefault();
    const res = saveLocalFeedbackReaction(userId, {
      message_id: messageId,
      vote: "down",
      reason: reason || undefined,
      comment: comment.trim() || undefined,
    });
    if (res.ok) {
      setReaction(res.record);
      onReactionChange?.(res.record);
      setPopoverOpen(false);
      setStatusNotice("Tersimpan di perangkat ini");
    } else {
      setStatusNotice(res.error);
    }
  };

  const handleClearNegative = () => {
    removeLocalFeedbackReaction(userId, messageId);
    setReaction(null);
    setReason("");
    setComment("");
    setPopoverOpen(false);
    onReactionChange?.(null);
    setStatusNotice(null);
  };

  return (
    <div className="jst-fb-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${reaction?.vote === "up" ? "is-active" : ""}`}
        aria-label="Jawaban membantu"
        aria-pressed={reaction?.vote === "up"}
        title="Jawaban membantu"
        onClick={handleThumbUp}
      >
        <ThumbsUpIcon size={15} weight={reaction?.vote === "up" ? "fill" : "regular"} />
      </button>

      <button
        type="button"
        className={`msg-action-btn jst-fb-btn ${reaction?.vote === "down" ? "is-active" : ""}`}
        aria-label="Jawaban perlu diperbaiki"
        aria-pressed={reaction?.vote === "down"}
        aria-expanded={popoverOpen}
        title="Jawaban perlu diperbaiki"
        onClick={handleThumbDownClick}
      >
        <ThumbsDownIcon size={15} weight={reaction?.vote === "down" ? "fill" : "regular"} />
      </button>

      {statusNotice && (
        <span className="jst-fb-status" role="status">
          {statusNotice}
        </span>
      )}

      {popoverOpen && (
        <div className="jst-fb-popover" role="dialog" aria-label="Masukan singkat jawaban">
          <div className="jst-fb-popover-head">
            <strong>Apa yang perlu diperbaiki?</strong>
            <button
              type="button"
              className="jst-fb-close"
              aria-label="Tutup masukan"
              onClick={() => setPopoverOpen(false)}
            >
              <XIcon size={15} />
            </button>
          </div>

          <form className="jst-fb-form" onSubmit={handleSaveNegative}>
            <div className="jst-fb-reasons">
              {NEGATIVE_FEEDBACK_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`jst-fb-chip ${reason === r ? "is-selected" : ""}`}
                  onClick={() => setReason((prev) => (prev === r ? "" : r))}
                >
                  {r}
                </button>
              ))}
            </div>

            <textarea
              rows={2}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Catatan tambahan (opsional, tanpa skor)…"
              aria-label="Catatan masukan opsional"
            />

            <div className="jst-fb-actions">
              {reaction?.vote === "down" && (
                <button type="button" className="jst-float-btn" onClick={handleClearNegative}>
                  Batalkan Reaksi
                </button>
              )}
              <button type="submit" className="jst-float-btn primary">
                Simpan Masukan
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
