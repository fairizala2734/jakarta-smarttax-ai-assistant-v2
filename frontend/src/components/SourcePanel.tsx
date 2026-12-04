"use client";

import { useEffect, useRef, useState } from "react";
import PanelResizeHandle, {usePanelSize} from "./PanelResizeHandle";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
export type { AnswerReference } from "@/types/sources";
import type { AnswerReference } from "@/types/sources";

function safeHttpUrl(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function cleanExcerpt(text?: string | null): string {
  if (!text) return "";
  return text
    .replace(/^\[SUMBER[^\n]*\]\s*\n+/i, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function buildPagePdfUrl(pdfUrl: string, page: number | null, pdfMode?: "preview" | "download" | null): string {
  if (pdfMode === "download" || page == null || page < 1) return pdfUrl;
  return `${pdfUrl.split("#")[0]}#page=${page}`;
}

function formatLocationLabel(reference: AnswerReference): string {
  const base =
    reference.page != null
      ? `Halaman ${reference.page}`
      : reference.sheet
        ? `${reference.sheet}${reference.row != null ? ` · Baris ${reference.row}` : ""}`
        : "Lokasi sumber belum tersedia";
  const legal = reference.legal_path?.trim();
  if (legal && reference.page != null) return `${base} · ${legal}`;
  if (legal) return legal;
  return base;
}

export default function SourcePanel({message, selectedNumber, onClose}: {
  message?: {content: string; originalQuestion?: string; references?: AnswerReference[]};
  selectedNumber?: number; onClose: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [width,setWidth]=usePanelSize("jst-source-width",340,260,640);
  const [sheetHeight,setSheetHeight]=useState<number|null>(null);
  const [openNumber, setOpenNumber] = useState<number | null>(selectedNumber ?? null);
  const [copiedNumber, setCopiedNumber] = useState<number | null>(null);

  const groups = new Map<string, AnswerReference[]>();
  for (const reference of message?.references || []) {
    const existing = groups.get(reference.document_name) || [];
    groups.set(reference.document_name, [...existing, reference]);
  }
  for (const [name, list] of groups) {
    groups.set(name, [...list].sort((a, b) => a.number - b.number));
  }

  useEffect(() => {
    setOpenNumber(selectedNumber ?? null);
  }, [selectedNumber]);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const query = window.matchMedia("(max-width: 1100px)");
    const update = () => setMobile(query.matches);
    update(); query.addEventListener("change", update);
    closeButton.current?.focus();
    return () => { query.removeEventListener("change", update); if (previouslyFocused?.isConnected) previouslyFocused.focus(); };
  }, []);
  useEffect(() => {
    if (selectedNumber == null) return;
    const target = panel.current?.querySelector<HTMLElement>(`[data-source-number="${selectedNumber}"]`);
    if (target) target.scrollIntoView({block:"nearest",behavior:"smooth"});
  }, [selectedNumber]);
  useEffect(() => {
    if (!mobile) return;
    const root = panel.current?.closest(".app-layout");
    const background = root ? [...root.children].filter(element => !element.classList.contains("jst-source-panel") && !element.classList.contains("jst-source-backdrop")) : [];
    const prior = background.map(element => ({element:element as HTMLElement,inert:(element as HTMLElement).inert}));
    prior.forEach(({element}) => {element.inert=true;});
    closeButton.current?.focus();
    return () => prior.forEach(({element,inert}) => {element.inert=inert;});
  }, [mobile]);

  const handleCopyExcerpt = (num: number, text: string) => {
    if (!text || typeof navigator === "undefined" || !navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopiedNumber(num);
      window.setTimeout(() => setCopiedNumber(curr => (curr === num ? null : curr)), 1800);
    }).catch(() => {});
  };

  return <>
    <button className="jst-source-backdrop" aria-label="Tutup sumber" tabIndex={-1} onClick={onClose}/>
    <aside ref={panel} className={`jst-source-panel ${expanded ? "expanded" : ""}`} style={{width:mobile?undefined:width,height:mobile&&sheetHeight?sheetHeight:undefined}} role={mobile ? "dialog" : "complementary"} aria-modal={mobile ? true : undefined} aria-labelledby="jst-source-heading"
      onKeyDown={event => {
        if (event.key === "Escape") {event.stopPropagation();onClose();}
        if (event.key !== "Tab" || !mobile) return;
        const items = [...(panel.current?.querySelectorAll<HTMLElement>('button, summary, [href], [tabindex="0"]') || [])].filter(element => element.getClientRects().length);
        const first=items[0],last=items.at(-1);
        if(event.shiftKey && document.activeElement===first){event.preventDefault();last?.focus();}
        else if(!event.shiftKey && document.activeElement===last){event.preventDefault();first?.focus();}
      }}>
      {mobile ? <PanelResizeHandle label="Atur tinggi panel sumber" value={sheetHeight || window.innerHeight*.75} min={240} max={window.innerHeight*.96} edge="top" axis="y" onChange={setSheetHeight}/> : <PanelResizeHandle label="Atur lebar panel sumber" value={width} min={260} max={640} edge="left" onChange={setWidth}/>}
      <header><div><span className="jst-source-eyebrow">REFERENSI JAWABAN</span><h2 id="jst-source-heading">Sumber <span>{groups.size}</span></h2></div><button ref={closeButton} className="icon-btn" onClick={onClose} aria-label="Tutup sumber" title="Tutup sumber"><XIcon size={19}/></button></header>
      <p className="jst-source-question">{message?.originalQuestion || message?.content.slice(0,160)}</p>
      <button className="jst-sheet-expand" onClick={() => {setSheetHeight(null);setExpanded(value=>!value);}}>{expanded ? "Perkecil panel" : "Perluas panel"}</button>
      <div className="jst-source-scroll">{[...groups].map(([name,references]) => {
        const docSourceUrl = references.map(r => safeHttpUrl(r.source_url)).find(Boolean) || null;
        const docPdfRef = references.find(r => safeHttpUrl(r.pdf_url));
        const docPdfUrl = docPdfRef ? safeHttpUrl(docPdfRef.pdf_url) : null;
        const docPdfMode = docPdfRef?.pdf_mode || "preview";
        const portalLabel = references.find(r => r.portal_label)?.portal_label || null;

        return <section key={name} className="jst-source-document">
          <h3><FileTextIcon size={18}/><span>{name}</span></h3>
          {(portalLabel || docSourceUrl || docPdfUrl) && (
            <div className="jst-source-doc-links">
              {portalLabel && <span className="jst-source-portal-badge">{portalLabel}</span>}
              {docSourceUrl && (
                <a className="jst-source-ext-link" href={docSourceUrl} target="_blank" rel="noopener noreferrer">
                  Halaman Resmi ↗
                </a>
              )}
              {docPdfUrl && (
                <a className="jst-source-ext-link" href={docPdfUrl} target="_blank" rel="noopener noreferrer">
                  {docPdfMode === "download" ? "Unduh PDF ↗" : "Preview PDF ↗"}
                </a>
              )}
            </div>
          )}
          {references.map(reference => {
            const isOpen = openNumber === reference.number;
            const isSelected = selectedNumber === reference.number || isOpen;
            const excerpt = cleanExcerpt(reference.text);
            const refPdfUrl = safeHttpUrl(reference.pdf_url) || docPdfUrl;
            const refPdfMode = reference.pdf_mode || docPdfMode;
            const pagePdfUrl = refPdfUrl ? buildPagePdfUrl(refPdfUrl, reference.page, refPdfMode) : null;

            return <div
              key={`${reference.number}-${reference.chunk_id}`}
              className={`jst-source-location ${isSelected ? "selected" : ""} ${isOpen ? "open" : ""}`}
              data-source-number={reference.number}
            >
              <button
                type="button"
                className="jst-source-location-toggle"
                aria-expanded={isOpen}
                onClick={() => setOpenNumber(prev => (prev === reference.number ? null : reference.number))}
              >
                <span className="chat-reference-number">[{reference.number}]</span>
                <span className="jst-source-location-label">{formatLocationLabel(reference)}</span>
                <span className="jst-source-chevron" aria-hidden="true">▸</span>
              </button>
              {isOpen && (
                <div className="jst-source-excerpt-box">
                  <p className="jst-source-excerpt-text">
                    {excerpt || "Cuplikan teks tidak tersedia untuk sitasi ini."}
                  </p>
                  <div className="jst-source-excerpt-actions">
                    {excerpt && (
                      <button
                        type="button"
                        className="jst-source-action-btn"
                        onClick={() => handleCopyExcerpt(reference.number, excerpt)}
                      >
                        {copiedNumber === reference.number ? "Tersalin" : "Salin kutipan"}
                      </button>
                    )}
                    {pagePdfUrl && (
                      <a
                        className="jst-source-action-link"
                        href={pagePdfUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {refPdfMode === "download"
                          ? "Unduh PDF ↗"
                          : reference.page != null
                            ? `Buka Hal. ${reference.page} ↗`
                            : "Preview PDF ↗"}
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>;
          })}
        </section>;
      })}{!groups.size && <p>Sumber untuk jawaban ini belum tersedia.</p>}</div>
    </aside>
  </>;
}
