"use client";

import React, { useMemo, useState } from "react";
import {
  EvaluationCase,
  EvaluationRun,
  EvaluatorAssessment,
  EvaluatorId,
  QualityStorageMode,
} from "../types/responseQuality";
import {
  buildEvaluatorPacketPreview,
  buildHistoricalImportRecords,
  EVALUATOR_PACKET_WARNING,
  FULL_BACKUP_WARNING,
  parseEvaluatorImport,
} from "../lib/qualityExchange";
import { QualityRepository, RestorePreviewResult } from "../lib/qualityRepository";
import type { QualityServerClient } from "../lib/qualityServer";

export interface EvaluationExchangeProps {
  repository: QualityRepository;
  storageMode?: QualityStorageMode;
  serverClient?: QualityServerClient;
  selectedCase: EvaluationCase | null;
  selectedRun: EvaluationRun | null;
  existingAssessments: EvaluatorAssessment[];
  onDataChanged: () => void;
}

export default function EvaluationExchange({
  repository,
  storageMode = "device",
  serverClient,
  selectedCase,
  selectedRun,
  existingAssessments,
  onDataChanged,
}: EvaluationExchangeProps) {
  const [subTab, setSubTab] = useState<"export" | "import" | "historical" | "backup">("export");
  const [exportFormat, setExportFormat] = useState<"markdown" | "json">("markdown");
  const [includedInternalKeys, setIncludedInternalKeys] = useState<string[]>([]);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const [importText, setImportText] = useState<string>("");
  const [importEvalId, setImportEvalId] = useState<EvaluatorId>("codex");
  const [importMsg, setImportMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const [histTitle, setHistTitle] = useState<string>("");
  const [histQuestion, setHistQuestion] = useState<string>("");
  const [histAnswer, setHistAnswer] = useState<string>("");
  const [histSource, setHistSource] = useState<string>("Catatan Historis");
  const [histNotes, setHistNotes] = useState<string>("");
  const [histScoreText, setHistScoreText] = useState<string>("");

  const [restoreRaw, setRestoreRaw] = useState<string>("");
  const [restorePreview, setRestorePreview] = useState<RestorePreviewResult | null>(null);
  const [replaceStepOpen, setReplaceStepOpen] = useState<boolean>(false);
  const [replaceConfirmChecked, setReplaceConfirmChecked] = useState<boolean>(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);

  const exportPreview = useMemo(() => {
    if (!selectedCase || !selectedRun) return null;
    return buildEvaluatorPacketPreview(selectedCase, selectedRun, {
      includeInternalSourceKeys: includedInternalKeys,
    });
  }, [selectedCase, selectedRun, includedInternalKeys]);

  const toggleInternalSource = (key: string) => {
    setIncludedInternalKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleCopyPacket = async () => {
    if (!exportPreview) return;
    const payload = exportFormat === "markdown" ? exportPreview.markdown : exportPreview.json;
    try {
      await navigator.clipboard.writeText(payload);
      setCopyStatus("Paket evaluator tersalin ke clipboard.");
      setTimeout(() => setCopyStatus(null), 2500);
    } catch {
      setCopyStatus("Gagal menyalin otomatis. Gunakan tombol Unduh.");
    }
  };

  const handleDownloadPacket = () => {
    if (!exportPreview || !selectedRun) return;
    const payload = exportFormat === "markdown" ? exportPreview.markdown : exportPreview.json;
    const ext = exportFormat === "markdown" ? "md" : "json";
    const mime = exportFormat === "markdown" ? "text/markdown;charset=utf-8" : "application/json;charset=utf-8";
    const blob = new Blob([payload], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `jst-evaluator-packet-${selectedRun.id}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSubmit = async () => {
    setImportMsg(null);
    if (!selectedCase || !selectedRun) {
      setImportMsg({ kind: "err", text: "Pilih kasus dan putaran terlebih dahulu." });
      return;
    }
    const parsed = parseEvaluatorImport(importText, {
      expectedCaseId: selectedCase.id,
      expectedRunId: selectedRun.id,
      existingAssessments,
      fallbackEvaluatorId: importEvalId,
      importSource: importText.trim().startsWith("{") ? "json_import" : "paste_import",
    });
    if (!parsed.ok || !parsed.assessment) {
      setImportMsg({ kind: "err", text: parsed.errors.join(" ") });
      return;
    }
    try {
      if (storageMode === "team_admin") {
        if (!serverClient) {
          throw new Error("Klien server Tim Admin belum siap.");
        }
        await serverClient.addAssessment(selectedCase.id, selectedRun.id, parsed.assessment);
      } else {
        await repository.addAssessment(parsed.assessment);
      }
      setImportText("");
      setImportMsg({
        kind: "ok",
        text: `Penilaian dari ${parsed.assessment.evaluator_label} (v${parsed.assessment.version}) berhasil diimpor${storageMode === "team_admin" ? " ke ruang Tim Admin" : ""}.${
          parsed.warnings.length ? ` Catatan: ${parsed.warnings.join(" ")}` : ""
        }`,
      });
      onDataChanged();
    } catch (err) {
      setImportMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Gagal menyimpan penilaian impor.",
      });
    }
  };

  const handleHistoricalImport = async () => {
    setImportMsg(null);
    if (!histQuestion.trim()) {
      setImportMsg({ kind: "err", text: "Pertanyaan historis wajib diisi." });
      return;
    }
    const built = buildHistoricalImportRecords({
      title: histTitle || histQuestion.slice(0, 64),
      question: histQuestion,
      partialAnswer: histAnswer,
      sourceLabel: histSource,
      historicalNotes: histNotes,
      observedScoreText: histScoreText,
    });
    try {
      await repository.importHistoricalCaseAtomic({
        caseItem: built.caseItem,
        run: built.run,
        assessment: built.assessment,
      });
      setHistTitle("");
      setHistQuestion("");
      setHistAnswer("");
      setHistNotes("");
      setHistScoreText("");
      setImportMsg({
        kind: "ok",
        text: `Kasus historis tersimpan secara atomik sebagai UNVERIFIED (bagian hilang: ${built.missing_fields.join(", ")}).`,
      });
      onDataChanged();
    } catch (err) {
      setImportMsg({
        kind: "err",
        text: err instanceof Error ? err.message : "Gagal mengimpor kasus historis.",
      });
    }
  };

  const triggerJsonDownload = (payload: unknown, filename: string) => {
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadBackup = async () => {
    const bundle = await repository.exportBackup();
    triggerJsonDownload(bundle, `jst-quality-backup-${new Date().toISOString().slice(0, 10)}.json`);
    setBackupMsg("Cadangan lokal penuh berhasil diunduh.");
  };

  const handlePreviewRestore = async () => {
    setBackupMsg(null);
    setReplaceStepOpen(false);
    setReplaceConfirmChecked(false);
    const prev = await repository.previewRestore(restoreRaw);
    setRestorePreview(prev);
  };

  const handleApplyRestore = async (mode: "merge_safe" | "replace_confirmed") => {
    setBackupMsg(null);
    if (mode === "replace_confirmed" && !replaceConfirmChecked) {
      setBackupMsg("Centang konfirmasi kedua terlebih dahulu sebelum mengganti seluruh ruang.");
      return;
    }
    try {
      const res = await repository.applyRestore(restoreRaw, {
        mode,
        confirmed: mode === "replace_confirmed",
        secondConfirmation: mode === "replace_confirmed" && replaceConfirmChecked,
      });
      if (res.applied && res.auto_backup) {
        triggerJsonDownload(
          res.auto_backup,
          `jst-quality-auto-backup-before-replace-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
        );
      }
      setBackupMsg(
        res.applied
          ? `Pemulihan selesai (${res.mode}): ${res.added_count} item ditambahkan, ${res.skipped_identical_count} identik.${
              res.auto_backup ? " Cadangan otomatis sebelum penggantian telah diunduh." : ""
            }`
          : "Pemulihan dibatalkan.",
      );
      setRestorePreview(null);
      setRestoreRaw("");
      setReplaceStepOpen(false);
      setReplaceConfirmChecked(false);
      onDataChanged();
    } catch (err) {
      setBackupMsg(err instanceof Error ? err.message : "Pemulihan gagal.");
    }
  };

  return (
    <div className="q-exchange-panel">
      <div className="q-subtab-row">
        <button type="button" className={`q-subtab ${subTab === "export" ? "active" : ""}`} onClick={() => setSubTab("export")}>
          Ekspor Paket Evaluator
        </button>
        <button type="button" className={`q-subtab ${subTab === "import" ? "active" : ""}`} onClick={() => setSubTab("import")}>
          Impor Penilaian AI
        </button>
        <button type="button" className={`q-subtab ${subTab === "historical" ? "active" : ""}`} onClick={() => setSubTab("historical")}>
          Impor Kasus Historis
        </button>
        <button type="button" className={`q-subtab ${subTab === "backup" ? "active" : ""}`} onClick={() => setSubTab("backup")}>
          Cadangan & Pemulihan Lokal
        </button>
      </div>

      {subTab === "export" && (
        <div className="q-section-card">
          <p className="q-notice-info">{EVALUATOR_PACKET_WARNING}</p>
          {!exportPreview ? (
            <p className="q-muted">Pilih kasus dan putaran terlebih dahulu untuk menyiapkan paket evaluator.</p>
          ) : (
            <>
              <div className="q-toolbar-row">
                <label>
                  Format:{" "}
                  <select value={exportFormat} onChange={(e) => setExportFormat(e.target.value as "markdown" | "json")}>
                    <option value="markdown">Markdown Mandiri (.md)</option>
                    <option value="json">JSON Terstruktur (.json)</option>
                  </select>
                </label>
                <button type="button" className="q-btn primary" onClick={handleCopyPacket}>
                  Salin Paket
                </button>
                <button type="button" className="q-btn" onClick={handleDownloadPacket}>
                  Unduh Berkas
                </button>
                {copyStatus && <span className="q-status-ok">{copyStatus}</span>}
              </div>

              <div className="q-redaction-summary">
                <strong>Ringkasan Penyaringan:</strong> NOP ({exportPreview.redaction_report.nop_count}) · NIK (
                {exportPreview.redaction_report.nik_count}) · Kredensial ({exportPreview.redaction_report.credential_count}) · URL Privat (
                {exportPreview.redaction_report.private_url_count}) · Path Lokal ({exportPreview.redaction_report.local_path_count}) · Cuplikan Internal Disembunyikan (
                {exportPreview.redaction_report.internal_snippets_withheld})
              </div>

              {exportPreview.internal_sources.length > 0 && (
                <div className="q-internal-optin">
                  <strong>Sumber Internal (cuplikan disembunyikan default; centang hanya jika berhak dibagikan):</strong>
                  {exportPreview.internal_sources.map((src) => (
                    <label key={src.key} className="q-check-item">
                      <input
                        type="checkbox"
                        checked={src.included}
                        onChange={() => toggleInternalSource(src.key)}
                      />
                      <span>{src.title}</span>
                    </label>
                  ))}
                </div>
              )}

              <textarea
                className="q-code-preview"
                readOnly
                rows={12}
                value={exportFormat === "markdown" ? exportPreview.markdown : exportPreview.json}
                aria-label="Pratinjau paket evaluator tersanitasi"
              />
            </>
          )}
        </div>
      )}

      {subTab === "import" && (
        <div className="q-section-card">
          <div className="q-toolbar-row">
            <label>
              Evaluator (fallback jika teks bebas):{" "}
              <select value={importEvalId} onChange={(e) => setImportEvalId(e.target.value as EvaluatorId)}>
                <option value="codex">Codex (Independen)</option>
                <option value="chatgpt_web">ChatGPT Web (Independen)</option>
                <option value="antigravity">Antigravity (Mandiri)</option>
                <option value="other_ai">Evaluator AI Lain</option>
              </select>
            </label>
          </div>
          <textarea
            className="q-code-preview"
            rows={10}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder="Tempel hasil penilaian JSON, Markdown dengan blok ```json, atau catatan bebas (maks 1 MiB)…"
          />
          <div className="q-toolbar-row">
            <button type="button" className="q-btn primary" onClick={handleImportSubmit}>
              Validasi & Impor Penilaian
            </button>
          </div>
          {importMsg && (
            <div className={importMsg.kind === "ok" ? "q-status-ok" : "q-status-err"} role="alert">
              {importMsg.text}
            </div>
          )}
        </div>
      )}

      {subTab === "historical" && (
        <div className="q-section-card">
          {storageMode === "team_admin" ? (
            <p className="q-notice-warn">
              Impor kasus historis hanya tersedia pada mode <strong>Perangkat ini</strong> sampai Batch 13F.
              Pindahkan mode penyimpanan ke <strong>Perangkat ini</strong> bila ingin mencatat arsip historis lokal.
            </p>
          ) : (
            <>
              <p className="q-notice-warn">
                Impor historis disimpan terpisah sebagai <strong>UNVERIFIED</strong> dan tidak dijadikan baseline otomatis.
              </p>
              <div className="q-form-grid">
                <input type="text" value={histTitle} onChange={(e) => setHistTitle(e.target.value)} placeholder="Judul kasus historis" />
                <input type="text" value={histSource} onChange={(e) => setHistSource(e.target.value)} placeholder="Asal laporan (mis. catatan audit lama)" />
              </div>
              <textarea rows={2} value={histQuestion} onChange={(e) => setHistQuestion(e.target.value)} placeholder="Pertanyaan historis (wajib)" />
              <textarea rows={2} value={histAnswer} onChange={(e) => setHistAnswer(e.target.value)} placeholder="Potongan jawaban (boleh kosong jika tidak lengkap)" />
              <input type="text" value={histScoreText} onChange={(e) => setHistScoreText(e.target.value)} placeholder="Catatan skor historis opsional (mis. 6/10 — tetap ditandai UNVERIFIED)" />
              <textarea rows={2} value={histNotes} onChange={(e) => setHistNotes(e.target.value)} placeholder="Catatan / temuan historis" />
              <button type="button" className="q-btn primary" onClick={handleHistoricalImport}>
                Simpan Kasus Historis
              </button>
              {importMsg && (
                <div className={importMsg.kind === "ok" ? "q-status-ok" : "q-status-err"} role="alert">
                  {importMsg.text}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {subTab === "backup" && (
        <div className="q-section-card">
          {storageMode === "team_admin" ? (
            <p className="q-notice-warn">
              Cadangan dan pemulihan berkas lokal (IndexedDB) hanya tersedia pada mode <strong>Perangkat ini</strong> sampai Batch 13F.
              Data mode <strong>Tim Admin</strong> dikelola melalui cadangan PostgreSQL instance JST.
            </p>
          ) : (
            <>
              <p className="q-notice-warn">{FULL_BACKUP_WARNING}</p>
          <div className="q-toolbar-row">
            <button type="button" className="q-btn primary" onClick={handleDownloadBackup}>
              Unduh Cadangan Penuh (.json)
            </button>
          </div>
          <textarea
            className="q-code-preview"
            rows={8}
            value={restoreRaw}
            onChange={(e) => setRestoreRaw(e.target.value)}
            placeholder="Tempel isi berkas cadangan jst_quality_backup (.json) untuk pratinjau pemulihan…"
          />
          <div className="q-toolbar-row">
            <button type="button" className="q-btn" onClick={handlePreviewRestore} disabled={!restoreRaw.trim()}>
              Pratinjau Pemulihan
            </button>
            {restorePreview?.valid && (
              <>
                <button type="button" className="q-btn primary" onClick={() => handleApplyRestore("merge_safe")}>
                  Gabungkan Aman (Tanpa Timpa Konflik)
                </button>
                <button
                  type="button"
                  className="q-btn danger"
                  disabled={!restorePreview.replace_valid}
                  onClick={() => {
                    setReplaceStepOpen((prev) => !prev);
                    setReplaceConfirmChecked(false);
                  }}
                >
                  Ganti Seluruh Ruang…
                </button>
              </>
            )}
          </div>
          {restorePreview?.valid && replaceStepOpen && restorePreview.replace_valid && (
            <div className="q-notice-warn" role="alert">
              <div>
                <strong>Konfirmasi Kedua Wajib:</strong> Mode ini akan mengganti seluruh isi ruang saat ini dengan isi cadangan.
                Cadangan otomatis data lama akan dibuat dan diunduh sebelum penggantian dijalankan.
              </div>
              <label className="q-check-item" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={replaceConfirmChecked}
                  onChange={(e) => setReplaceConfirmChecked(e.target.checked)}
                />
                <span>Saya paham dan ingin membuat cadangan otomatis lalu mengganti seluruh ruang.</span>
              </label>
              <div className="q-toolbar-row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="q-btn danger"
                  disabled={!replaceConfirmChecked}
                  onClick={() => handleApplyRestore("replace_confirmed")}
                >
                  Konfirmasi Ganti &amp; Unduh Cadangan Otomatis
                </button>
                <button
                  type="button"
                  className="q-btn"
                  onClick={() => {
                    setReplaceStepOpen(false);
                    setReplaceConfirmChecked(false);
                  }}
                >
                  Batal
                </button>
              </div>
            </div>
          )}
          {restorePreview && (
            <div className="q-redaction-summary">
              <div>Status validasi: <strong>{restorePreview.valid ? "VALID" : "TIDAK VALID"}</strong></div>
              {restorePreview.errors.length > 0 && <div className="q-status-err">{restorePreview.errors.join(" ")}</div>}
              {restorePreview.replace_errors.length > 0 && (
                <div className="q-status-err">
                  Mode Ganti dinonaktifkan (cadangan tidak mandiri): {restorePreview.replace_errors.join(" ")}
                </div>
              )}
              {restorePreview.warnings.length > 0 && (
                <div className="q-muted">{restorePreview.warnings.join(" ")}</div>
              )}
              <div>
                Kasus baru: {restorePreview.counts.cases.new_items} · Putaran baru: {restorePreview.counts.runs.new_items} ·
                Penilaian baru: {restorePreview.counts.assessments.new_items} · Konflik: {restorePreview.conflicts.length}
              </div>
            </div>
          )}
          {backupMsg && <div className="q-status-ok">{backupMsg}</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
