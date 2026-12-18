"use client";

import { resolveChatTitle, getLocalChatCommand, roomContext, type ContextPolicy } from "@/lib/chatContext";
import {getCommandSuggestions, resolveCommandInput} from "@/lib/chatCommands";
import {suggestedTaxTargets, precedingQuestion} from "@/lib/taxNavigation";
import {inlinePresentationParts, mathToken, renderMathMarkup, prepareMathLines} from "@/lib/mathPresentation";
import {presentAssistantMessage} from "@/lib/assistantPresentation";
import ContinuationOverlay from "@/components/ContinuationOverlay";
import ResponseProgress from "@/components/ResponseProgress";
import WordBoundaryTitle from "@/components/WordBoundaryTitle";
import RoomActions from "@/components/RoomActions";
import PanelResizeHandle, {usePanelSize} from "@/components/PanelResizeHandle";
import { useAuth, AccountMenu } from "@/components/AuthProvider";
import { apiFetch, ApiRequestLimitError, getChatWaitMs } from "@/lib/api";
import { useServerHistory } from "@/lib/useServerHistory";

import { BookmarkSimpleIcon } from "@phosphor-icons/react/dist/csr/BookmarkSimple";
import { PushPinIcon } from "@phosphor-icons/react/dist/csr/PushPin";
import { hasStartedConversation, orderSidebarConversations, isSessionGenerating, canStartSessionGeneration } from "@/lib/chatHistoryState";
import { ShareNetworkIcon } from "@phosphor-icons/react/dist/csr/ShareNetwork";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import RenameChatDialog from "@/components/RenameChatDialog";
import SourcePanel, { type AnswerReference } from "@/components/SourcePanel";
import EvaluationDialog from "@/components/EvaluationDialog";
import type { EvaluationTrace } from "@/types/responseQuality";
import {
  armNextCapture,
  consumeArmedCapture,
  createCaptureArmState,
  disarmCapture,
  type CaptureArmState,
} from "@/lib/qualityCapture";
import {useVirtualizer, defaultRangeExtractor} from "@tanstack/react-virtual";
import {CHAT_RENDERING, shouldVirtualizeChat, selectVirtualMessages} from "@/lib/chatRendering";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowBendDownRightIcon } from "@phosphor-icons/react/dist/csr/ArrowBendDownRight";
import { ArrowDownIcon } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { BuildingsIcon } from "@phosphor-icons/react/dist/csr/Buildings";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CaretUpIcon } from "@phosphor-icons/react/dist/csr/CaretUp";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { CoffeeIcon } from "@phosphor-icons/react/dist/csr/Coffee";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { DropIcon } from "@phosphor-icons/react/dist/csr/Drop";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { MonitorIcon } from "@phosphor-icons/react/dist/csr/Monitor";
import { NotePencilIcon } from "@phosphor-icons/react/dist/csr/NotePencil";
import { PencilSimpleIcon } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { SidebarSimpleIcon } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { StopIcon } from "@phosphor-icons/react/dist/csr/Stop";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import {
  CAPABILITY_MODES,
  CapabilityModeCode,
  TAX_THEMES as SCALABLE_TAX_THEMES,
  TaxThemeCode,
  getStartersForThemeAndMode,
} from "@/config/smarttaxConfig";






interface TaxThemeConfig {
  code: TaxThemeCode;
  shortLabel: string;
  label: string;
  desc: string;
  iconColor: string;
  greeting: string;
  subtitle: string;
  placeholder: string;
  suggestions: { title: string; subtitle: string; prompt: string }[];
}

function ThemeIcon({
  code,
  color = "currentColor",
}: {
  code: TaxThemeCode;
  color?: string;
}) {
  switch (code) {
    case "PBB-P2":
      return (
        <BuildingsIcon size={15} weight="regular" aria-hidden="true" color={color} />
      );
    case "PBJT":
      return (
        <CoffeeIcon size={15} weight="regular" aria-hidden="true" color={color} />
      );
    case "BPHTB":
      return (
        <FileTextIcon size={15} weight="regular" aria-hidden="true" color={color} />
      );
    case "REKLAME":
      return (
        <MonitorIcon size={15} weight="regular" aria-hidden="true" color={color} />
      );
    case "PAT":
      return (
        <DropIcon size={15} weight="regular" aria-hidden="true" color={color} />
      );
  }
}

const DKI_TAX_THEMES: Record<TaxThemeCode, TaxThemeConfig> = {
  "PBB-P2": {
    code: "PBB-P2",
    shortLabel: "PBB-P2",
    label: "PBB-P2 (Bumi & Bangunan)",
    desc: "SPPT, NOP, NJOP, Insentif & Tunggakan DKI Jakarta",
    iconColor: "#4da3ff",
    greeting: "Bahas apa seputar PBB\u2011P2?",
    subtitle: "Tanyakan seputar aturan & ketentuan PBB\u2011P2.",
    placeholder: "Tanyakan apa saja seputar PBB-P2 DKI Jakarta...",



    suggestions: [],
  },
  REKLAME: {
    code: "REKLAME",
    shortLabel: "Pajak Reklame",
    label: "Pajak Reklame",
    desc: "SKPD Videotron LED, Billboard, NSR & Kawasan Kendali Ketat",
    iconColor: "#ff63b5",
    greeting: "Bahas apa seputar Pajak Reklame?",
    subtitle: "Tanyakan seputar aturan & ketentuan Pajak Reklame.",
    placeholder: "Tanyakan apa saja seputar Pajak Reklame DKI Jakarta...",



    suggestions: [],
  },
  BPHTB: {
    code: "BPHTB",
    shortLabel: "BPHTB",
    label: "BPHTB (Perolehan Hak Tanah/Bangunan)",
    desc: "SSPD Jual Beli (AJB), Waris/Hibah & NPOPTKP DKI Jakarta",
    iconColor: "#b18aff",
    greeting: "Bahas apa seputar BPHTB?",
    subtitle: "Tanyakan seputar aturan & ketentuan BPHTB.",
    placeholder: "Tanyakan apa saja seputar BPHTB DKI Jakarta...",



    suggestions: [],
  },
  PBJT: {
    code: "PBJT",
    shortLabel: "PBJT",
    label: "PBJT (Restoran, Hotel, Parkir, Hiburan)",
    desc: "Makanan & Minuman, Perhotelan, Parkir, Hiburan & Listrik",
    iconColor: "#ffb224",
    greeting: "Bahas apa seputar PBJT?",
    subtitle: "Tanyakan seputar aturan & ketentuan PBJT.",
    placeholder: "Tanyakan apa saja seputar PBJT DKI Jakarta...",



    suggestions: [],
  },
  PAT: {
    code: "PAT",
    shortLabel: "PAT",
    label: "Pajak Air Tanah (PAT)",
    desc: "Pajak Air Tanah dan dokumen terkait",
    iconColor: "#19d4f4",
    greeting: "Bahas apa seputar PAT?",
    subtitle: "Tanyakan seputar aturan & ketentuan Pajak Air Tanah (PAT).",
    placeholder: "Tanyakan apa saja seputar Pajak Air Tanah (PAT) DKI Jakarta...",



    suggestions: [],
  },
};

interface ChatMessage {
  failed?: boolean;
  references?: AnswerReference[];
  id: string;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  statusText?: string;
  isStreaming?: boolean;
  modelUsed?: string;
  durationMs?: number;
  evidencePoolIds?: string[];
  conversationScope?: {theme: TaxThemeCode; scope: string; constraints: string[]};
  requestId?: string;
  turnId?: string;
  timings?: Record<string, number | boolean | null>;
  routing?: Record<string, string | boolean | null>;
  llmCalls?: number;
  evidenceReused?: boolean;
  retrievalSkipped?: boolean;
  theme?: TaxThemeCode;
  suggestedTheme?: TaxThemeCode;
  suggestedThemes?: TaxThemeCode[];
  followUps?: string[];
  originalQuestion?: string;
}

interface ChatSession {
  contextLimitReached?: number;
  continuedFrom?: string;
  pinned?: boolean;
  saved?: boolean;
  lastFailed?: boolean;
  messagesLoaded?: boolean;
  messageCount?: number;
  preview?: string;
  unread?: boolean;
  titleEdited?: boolean;
  id: string;
  title: string;
  theme: TaxThemeCode;
  updatedAt: number;
  messages: ChatMessage[];
}

function renderInline(
  text: string,
  onCopyCode?: (codeText: string) => void
): React.ReactNode[] {
  const parts = inlinePresentationParts(text);
  return parts.map((part, i) => {
    const math = mathToken(part);
    if (math) {
      const markup = renderMathMarkup(math);
      if (markup) return <span key={i} className={math.display ? "chat-math chat-math-display" : "chat-math"} dangerouslySetInnerHTML={{__html: markup}} />;
      return <span key={i} className="chat-math-invalid" title="Rumus dari jawaban belum valid; teks asli tetap ditampilkan.">{part}</span>;
    }

    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={i} style={{ color: "var(--text-primary)", fontWeight: 600 }}>
          {renderInline(part.slice(2, -2), onCopyCode)}
        </strong>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return (
        <em key={i} style={{ color: "var(--text-secondary)", fontStyle: "italic" }}>
          {renderInline(part.slice(1, -1), onCopyCode)}
        </em>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      const cleanCode = part.slice(1, -1);
      return (
        <code
          key={i}
          role="button"
          tabIndex={0}
          className="copyable-code"
          title="Klik untuk menyalin nomor/kode ini"
          onClick={() => onCopyCode?.(cleanCode)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onCopyCode?.(cleanCode);
            }
          }}
        >
          {cleanCode}
        </code>
      );
    }
    if (/^\[\d+(?:\s*,\s*\d+)*\]$/.test(part)) {
      return <React.Fragment key={i}>{part.slice(1,-1).split(/\s*,\s*/).map((number,index) => <React.Fragment key={number}>{index > 0 ? ", " : ""}<button type="button" className="chat-inline-citation jst-citation-button" data-citation={number} aria-label={`Buka sumber ${number}`}>[{number}]</button></React.Fragment>)}</React.Fragment>;
    }
    return <React.Fragment key={i}>{part}</React.Fragment>;
  });
}

const FormattedMarkdown = React.memo(function FormattedMarkdown({
  content,
  isStreaming,
  onCopyCode,
}: {
  content: string;
  isStreaming?: boolean;
  onCopyCode?: (codeText: string) => void;
}) {
  if (!content && isStreaming) {
    return <span className="streaming-dot" />;
  }

  const lines = prepareMathLines(content).split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const minLength = fence[1].length;
      const code: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}{${minLength},}\\s*$`).test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      elements.push(<pre key={`code-${i}`}><code>{code.join("\n")}</code></pre>);
      continue;
    }


    if (
      line.trim().startsWith("|") &&
      i + 1 < lines.length &&
      lines[i + 1].trim().startsWith("|") &&
      lines[i + 1].includes("---")
    ) {
      const headers = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((h) => h.trim());
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const cells = lines[i]
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
        rows.push(cells);
        i++;
      }
      elements.push(
        <div key={`tbl-${i}`} className="gpt-table-wrap">
          <table className="gpt-table">
            <thead>
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx}>{renderInline(h, onCopyCode)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {r.map((c, cIdx) => (
                    <td key={cIdx}>{renderInline(c, onCopyCode)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (line.startsWith("### ")) {
      elements.push(<h3 key={i}>{renderInline(line.slice(4), onCopyCode)}</h3>);
      i++;
      continue;
    }
    if (line.startsWith("## ")) {
      elements.push(<h3 key={i}>{renderInline(line.slice(3), onCopyCode)}</h3>);
      i++;
      continue;
    }

    if (line.startsWith("> ")) {
      elements.push(
        <blockquote key={i}>{renderInline(line.slice(2), onCopyCode)}</blockquote>
      );
      i++;
      continue;
    }

    if (line.trim() === "---") {
      elements.push(
        <hr
          key={i}
          style={{
            border: "none",
            borderTop: "1px solid rgba(var(--chat-ink), 0.1)",
            margin: "14px 0",
          }}
        />
      );
      i++;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const listItems: React.ReactNode[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*]\s+/, "");
        const isSub = /^\s{2,}[-*]\s+/.test(lines[i]);
        listItems.push(
          <li
            key={i}
            style={{
              marginLeft: isSub ? "18px" : "0px",
              listStyleType: isSub ? "circle" : "disc",
            }}
          >
            {renderInline(itemText, onCopyCode)}
          </li>
        );
        i++;
      }
      elements.push(<ul key={`ul-${i}`}>{listItems}</ul>);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const startNum = parseInt(line.trim(), 10) || 1;
      const listItems: React.ReactNode[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, "");
        listItems.push(<li key={i}>{renderInline(itemText, onCopyCode)}</li>);
        i++;
      }
      elements.push(<ol key={`ol-${i}`} start={startNum}>{listItems}</ol>);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    elements.push(
      <p key={i}>
        {renderInline(line, onCopyCode)}
        {isStreaming && i === lines.length - 1 && (
          <span className="streaming-dot" />
        )}
      </p>
    );
    i++;
  }

  return <div className="chat-markdown">{elements}</div>;
});

export default function TaxAssistantView() {


  const [appearance, setAppearance] = useState<"dark" | "light">("dark");
  useEffect(() => {
    try {
      const saved = localStorage.getItem("jakarta_smarttax_chat_appearance");
      if (saved === "light" || saved === "dark") setAppearance(saved);
    } catch { /* Keep the default when browser storage is unavailable. */ }
  }, []);
  function toggleAppearance() {
    const next = appearance === "dark" ? "light" : "dark";
    setAppearance(next);
    try { localStorage.setItem("jakarta_smarttax_chat_appearance", next); } catch { /* The toggle still works without storage. */ }
  }

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [commandDismissed, setCommandDismissed] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [contextVisible, setContextVisible] = useState(false);
  const [contextPolicy, setContextPolicy] = useState<ContextPolicy | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>("");

  useEffect(() => {
    const controller = new AbortController();
    async function loadLocalModels() {
      try {
        const response = await apiFetch(`/api/health`, { signal: controller.signal });
        if (!response.ok) return;
        const health = await response.json();
        if (!controller.signal.aborted && health.context_policy) setContextPolicy(health.context_policy);
        const installed: string[] = health.ollama?.installed_local_models || [];
        if (controller.signal.aborted || !installed.length) return;
        const configured = health.ollama?.default_model;
        setSelectedModel(installed.includes(configured) ? configured : installed[0]);
      } catch {
        // Keep the default model if the backend is still starting.
      }
    }
    void loadLocalModels();
    return () => controller.abort();
  }, []);

  const [capabilityMode] =
    useState<CapabilityModeCode>("konsultasi");
  const [themeMenuOpen, setThemeMenuOpen] = useState<boolean>(false);
  const [cmdOpen, setCmdOpen] = useState<boolean>(false);
  const [cmdQuery, setCmdQuery] = useState<string>("");

  const [renamingChat, setRenamingChat] = useState<{ id: string; title: string } | null>(null);
  const { user: memoryUser } = useAuth();
  const [isContinuing,setIsContinuing]=useState(false);
  const [memoryPreparing,setMemoryPreparing]=useState(false);
  const memoryJobs=useRef(new Set<string>());
  const continuationLock=useRef(false);
  const { adoptHistory, sessions, setSessions, activeSessionId, setActiveSessionId, hydrated, loadError, syncStatus, flush, roomLoadError, retryRoomLoad } = useServerHistory<ChatSession>([
    { id: 'default-session', title: 'Percakapan Baru', theme: 'PBB-P2', updatedAt: Date.now(), messages: [] },
  ]);
  const [homeView,setHomeView]=useState(true);
  const sessionsRef=useRef(sessions);sessionsRef.current=sessions;
  const [historyView, setHistoryView] = useState(false);
  const [savedView,setSavedView]=useState(false);
  const [sidebarWidth,setSidebarWidth]=usePanelSize("jst-sidebar-width",260,220,420);
  const [historyLimit, setHistoryLimit] = useState(20);
  const [sourceSelection, setSourceSelection] = useState<{messageId: string; number?: number} | null>(null);
  useEffect(() => {
    if (!sourceSelection) return;
    const keepMobilePanelsSeparate = () => {if (window.innerWidth < 768) setSidebarOpen(false);};
    keepMobilePanelsSeparate(); window.addEventListener("resize", keepMobilePanelsSeparate);
    return () => window.removeEventListener("resize", keepMobilePanelsSeparate);
  }, [sourceSelection]);
  const activeViewRef = useRef({id: activeSessionId, history: historyView || homeView});
  activeViewRef.current = {id: activeSessionId, history: historyView || homeView};
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const streamQueueRef = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if(!hydrated)return;
    const sync=()=>{
      const path=window.location.pathname;
      setHistoryView(path==="/history"||path==="/saved");setSavedView(path==="/saved");setSourceSelection(null);
      if(path==="/"){openBlankScreen(true);return;}
      setHomeView(false);
      if(path==="/chat"){
        const roomId=new URLSearchParams(window.location.search).get("room");
        if(roomId&&sessionsRef.current.some(room=>room.id===roomId))setActiveSessionId(roomId);
        else {openBlankScreen(true);window.history.replaceState(null,"","/");}
      }
    };
    sync();window.addEventListener("popstate",sync);
    return()=>window.removeEventListener("popstate",sync);
  },[hydrated]);
  function openBlankScreen(home:boolean, themeOverride?:TaxThemeCode){
    const draft=sessionsRef.current.find(room=>!hasStartedConversation(room));
    const nextTheme=themeOverride||draft?.theme||"PBB-P2";
    if(draft && activeViewRef.current.id===draft.id && homeView===home && !historyView && !savedView && draft.theme===nextTheme){setSourceSelection(null);setEditingMsgId(null);return;}
    const room:ChatSession={id:draft?.id||`session-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,title:"Chat baru",theme:nextTheme,updatedAt:draft?.updatedAt||Date.now(),messages:[],messagesLoaded:true};
    setSessions(previous=>{
      if(previous[0]?.id===room.id && !hasStartedConversation(previous[0]) && previous[0].theme===room.theme && previous.slice(1).every(hasStartedConversation))return previous;
      const next=[room,...previous.filter(hasStartedConversation)];sessionsRef.current=next;return next;
    });
    setActiveSessionId(room.id);setHomeView(home);setInput("");setSourceSelection(null);setEditingMsgId(null);
  }
  function navigateHistory(open: boolean, saved=false) {
    window.history.pushState(null, "", open ? saved ? "/saved" : "/history" : "/chat");
    setHomeView(false);setSavedView(open && saved);setHistoryView(open); setHistoryLimit(20); setSourceSelection(null);
    closeSidebarOnMobile();
  }
  function openConversation(id: string) {
    setActiveSessionId(id); navigateHistory(false);window.history.replaceState(null,"",`/chat?room=${encodeURIComponent(id)}`); setInput("");
  }
  useEffect(() => {
    setSourceSelection(null);
    const markRead = () => {
      if (document.visibilityState !== "visible" || historyView || homeView) return;
      setSessions(previous => previous.some(room => room.id === activeSessionId && room.unread)
        ? previous.map(room => room.id === activeSessionId ? {...room, unread: false} : room) : previous);
    };
    markRead(); document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [activeSessionId, historyView, homeView, hydrated, setSessions]);
  const sortedSessions = sessions.filter(hasStartedConversation).sort((a,b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const recentSessions = orderSidebarConversations(sortedSessions).slice(0,20);
  const historyMatches = orderSidebarConversations(sortedSessions).filter(room => !savedView || room.saved);
  function toggleRoomFlag(id: string, flag: "pinned" | "saved") {
    setSessions(previous => previous.map(room => room.id === id && hasStartedConversation(room) ? {...room, [flag]: !room[flag]} : room));
  }
  function openSavedChats() {navigateHistory(true,true);}
  function sidebarRoom(room: ChatSession) {
    return <div key={room.id} className={`session-item ${!homeView && !historyView && room.id === activeSessionId ? "active" : ""} ${room.unread ? "has-unread" : ""}`}>
      <button className="jst-room-open" onClick={() => openConversation(room.id)} title={room.title}><WordBoundaryTitle text={room.title}/>
        {roomStatus(room)}</button>
      <RoomActions title={room.title} saved={room.saved} pinned={room.pinned}
        onSave={()=>toggleRoomFlag(room.id,"saved")} onPin={()=>toggleRoomFlag(room.id,"pinned")}
        onRename={()=>setRenamingChat({id:room.id,title:room.title})}
        onDelete={()=>deleteSession(room.id)}/>
    </div>;
  }
  function roomStatus(room: ChatSession) {
    if (room.messages.some(message => message.isStreaming)) return <span className="room-status processing" role="status" aria-label="Sedang memproses" title="Sedang memproses" />;
    if (room.messagesLoaded === false ? room.lastFailed : room.messages.at(-1)?.failed) return <span className="room-status failed" role="img" aria-label="Jawaban gagal" title="Jawaban gagal">!</span>;
    if (room.unread) return <span className="room-status unread" role="img" aria-label="Jawaban baru belum dilihat" title="Jawaban baru belum dilihat" />;
    return null;
  }
  const [input, setInput] = useState<string>("");
  const [chatWaitSeconds,setChatWaitSeconds]=useState(0);
  useEffect(()=>{
    const update=()=>setChatWaitSeconds(Math.ceil(getChatWaitMs()/1000));
    update();const timer=setInterval(update,1000);
    window.addEventListener('jst-api-cooldown',update);window.addEventListener('storage',update);
    return()=>{clearInterval(timer);window.removeEventListener('jst-api-cooldown',update);window.removeEventListener('storage',update);};
  },[]);
  // Per-session generation state is derived from activeSession below.
  const [copiedId, setCopiedId] = useState<string>("");
  const [captureArm, setCaptureArm] = useState<CaptureArmState>(() => createCaptureArmState());
  const captureArmRef = useRef<CaptureArmState>(captureArm);
  useEffect(() => {
    captureArmRef.current = captureArm;
  }, [captureArm]);
  const capturedTracesRef = useRef<Map<string, EvaluationTrace>>(new Map());
  const [evalTarget, setEvalTarget] = useState<{
    messageId: string;
    triggerEl: HTMLElement | null;
  } | null>(null);

  useEffect(() => {
    if (captureArm.armed && captureArm.room_id && captureArm.room_id !== activeSessionId) {
      setCaptureArm((prev) => disarmCapture(prev));
    }
  }, [activeSessionId, captureArm.armed, captureArm.room_id]);

  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<string>("");

  const [toast, setToast] = useState<{
    message: string;
    undoSession?: ChatSession;
  } | null>(null);

  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const userScrolledUpRef = useRef<boolean>(false);

  // AbortControllers are tracked per session ID in abortControllersRef.
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const chatBottomRef = useRef<HTMLDivElement | null>(null);
  const themeDropdownRef = useRef<HTMLDivElement | null>(null);
  const toastTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastNewChatAtRef = useRef<number>(0);

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) || sessions[0];
  const isGenerating = isSessionGenerating(activeSession);
  const isAnySessionGenerating = sessions.some(isSessionGenerating);
  const virtualChat=shouldVirtualizeChat(activeSession.messages.length) && activeSession.messagesLoaded!==false;
  const editingIndex=activeSession.messages.findIndex(message=>message.id===editingMsgId);
  const virtualMessagesRef=useRef(activeSession.messages);virtualMessagesRef.current=activeSession.messages;
  const virtualMessageKey=useCallback((index:number)=>`${activeSessionId}:${virtualMessagesRef.current[index].id}`,[activeSessionId]);
  const virtualRange=useCallback((range:Parameters<typeof defaultRangeExtractor>[0])=>{
    const indices=defaultRangeExtractor(range);
    return editingIndex>=0 ? [...new Set([...indices,editingIndex])].sort((a,b)=>a-b) : indices;
  },[editingIndex]);
  const messageVirtualizer=useVirtualizer<HTMLDivElement,HTMLDivElement>({
    count:activeSession.messages.length,
    getScrollElement:()=>scrollContainerRef.current,
    enabled:virtualChat && !historyView && !homeView,
    estimateSize:()=>CHAT_RENDERING.estimatedMessageHeight,
    overscan:CHAT_RENDERING.overscan,
    gap:CHAT_RENDERING.messageGap,
    paddingStart:18,paddingEnd:32,
    getItemKey:virtualMessageKey,
    anchorTo:"end",followOnAppend:true,scrollEndThreshold:120,
    rangeExtractor:virtualRange,
  });
  const renderedMessages=virtualChat
    ? selectVirtualMessages(activeSession.messages,messageVirtualizer.getVirtualItems()).map(row=>({...row,message:presentAssistantMessage(row.message)}))
    : activeSession.messages.map((message,index)=>({index,offset:0,message:presentAssistantMessage(message)}));
  useLayoutEffect(()=>{
    userScrolledUpRef.current=false;setShowScrollBottom(false);
    messageVirtualizer.measure();
    if(virtualChat)messageVirtualizer.scrollToEnd({behavior:"auto"});
    else chatBottomRef.current?.scrollIntoView({behavior:"auto"});
  },[activeSessionId,activeSession.messagesLoaded]);
  useEffect(() => {setContextVisible(false);},[activeSessionId]);
  const commandSuggestions=getCommandSuggestions(input);
  const commandPopupOpen=!commandDismissed && commandSuggestions.length>0 && !isGenerating;
  const activeCommandIndex=Math.min(commandIndex,Math.max(0,commandSuggestions.length-1));
  const isCommandInput=input.trimStart().startsWith("/");
  const isContextCommand=getLocalChatCommand(input)==="context";
  const contextState = contextPolicy ? roomContext(activeSession.messages, contextPolicy) : null;
  const pendingContext = contextPolicy ? roomContext(activeSession.messages, contextPolicy, input) : null;
  const contextExhausted = !!contextState?.exhausted || !!(contextPolicy && activeSession.contextLimitReached === contextPolicy.roomBudget);
  useEffect(() => {
    if (!hydrated || activeSession.messagesLoaded === false || activeSession.titleEdited ||
        !/^(Chat baru|Percakapan Baru)$/i.test(activeSession.title)) return;
    const questions=activeSession.messages.filter(m=>m.role==="user").map(m=>m.content);
    if(!questions.length)return;
    const title=resolveChatTitle(activeSession,questions);
    if(title!==activeSession.title)setSessions(previous=>previous.map(room=>room.id===activeSession.id && !room.titleEdited ? {...room,title} : room));
  },[hydrated,activeSession.id,activeSession.title,activeSession.titleEdited,activeSession.messagesLoaded,activeSession.messages,setSessions]);
  useEffect(()=>{
    if(!hydrated || homeView || historyView || isAnySessionGenerating || isContinuing || activeSession.messagesLoaded===false || !contextState || contextState.percent<75 || !activeSession.messages.some(m=>m.role==="user"))return;
    const key=`${activeSessionId}:${activeSession.messages.length}:${activeSession.messages.at(-1)?.id}`;
    if(memoryJobs.current.has(key))return;
    const timer=setTimeout(()=>{
      memoryJobs.current.add(key);setMemoryPreparing(true);
      void (async()=>{try{
        await flush();
        await apiFetch(`/api/history/rooms/${encodeURIComponent(activeSessionId)}/continuation`,{
          method:"POST",headers:{"Content-Type":"application/json","X-JST-Account-ID":memoryUser.id},body:JSON.stringify({continue_room:false})});
      }catch{/* Continuing retries explicitly; an optional checkpoint never blocks history. */}
      finally{setMemoryPreparing(false);}})();
    },1200);
    return ()=>clearTimeout(timer);
  },[hydrated,homeView,historyView,isAnySessionGenerating,isContinuing,activeSessionId,activeSession.messages,activeSession.messagesLoaded,contextState?.percent,flush,memoryUser.id]);

  const currentTheme: TaxThemeCode = activeSession.theme || "PBB-P2";
  const themeConfig = DKI_TAX_THEMES[currentTheme];
  const scalableTheme =
    SCALABLE_TAX_THEMES.find((t) => t.code === currentTheme) ||
    SCALABLE_TAX_THEMES[0];
  const activeStarters = getStartersForThemeAndMode(
    scalableTheme,
    capabilityMode
  );
  const activeModeInfo =
    CAPABILITY_MODES.find((m) => m.code === capabilityMode) ||
    CAPABILITY_MODES[0];

  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }, []);

  useLayoutEffect(() => {
    if (!userScrolledUpRef.current) {
      if(virtualChat)messageVirtualizer.scrollToEnd({behavior:"auto"});
      else chatBottomRef.current?.scrollIntoView({behavior:"auto"});
    }
  }, [activeSession.messages,virtualChat,messageVirtualizer]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setCmdQuery("");
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (e.key === "Escape") {
        if (cmdOpen) setCmdOpen(false);
        else if (themeMenuOpen) setThemeMenuOpen(false);
        else if (editingMsgId) setEditingMsgId(null);
        else if (sourceSelection) setSourceSelection(null);
        else if (isGenerating) stopGeneration();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cmdOpen, themeMenuOpen, editingMsgId, isGenerating, sourceSelection]);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        themeDropdownRef.current &&
        !themeDropdownRef.current.contains(e.target as Node)
      ) {
        setThemeMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  function closeSidebarOnMobile() {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setSidebarOpen(false);
    }
  }

  function showToastMessage(msg: string, undoSession?: ChatSession) {
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    setToast({ message: msg, undoSession });
    toastTimeoutRef.current = setTimeout(() => {
      setToast(null);
    }, 4000);
  }

  function handleScrollArea() {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    const isUp = distanceFromBottom > 120;
    userScrolledUpRef.current = isUp;
    setShowScrollBottom(isUp);
  }

  function scrollToBottomNow() {
    userScrolledUpRef.current = false;
    setShowScrollBottom(false);
    if(virtualChat)messageVirtualizer.scrollToEnd({behavior:"auto"});
    else chatBottomRef.current?.scrollIntoView({behavior:"smooth"});
  }

  function switchTheme(newTheme: TaxThemeCode) {
    setThemeMenuOpen(false);
    setSessions((prev) =>
      prev.map((s) =>
        s.id === activeSessionId ? { ...s, theme: newTheme, messages: s.messages.map((m) => (m.theme ? m : { ...m, theme: s.theme })) } : s
      )
    );
    setTimeout(() => textareaRef.current?.focus(), 40);
  }

  async function continueConversation(){
    if(continuationLock.current || isAnySessionGenerating || memoryPreparing)return;
    continuationLock.current=true;setIsContinuing(true);
    const parentId=activeSessionId;
    try{
      await flush();
      const response=await apiFetch(`/api/history/rooms/${encodeURIComponent(parentId)}/continuation`,{
        method:"POST",headers:{"Content-Type":"application/json","X-JST-Account-ID":memoryUser.id},
        body:JSON.stringify({continue_room:true})});
      const result=await response.json();
      if(!response.ok)throw new Error(typeof result.detail==="string"?result.detail:"Percakapan belum dapat dilanjutkan. Coba lagi.");
      adoptHistory(result.history);setHomeView(false);setHistoryView(false);setSavedView(false);setInput("");setSourceSelection(null);
      window.history.pushState(null,"",`/chat?room=${encodeURIComponent(result.room_id)}`);
      closeSidebarOnMobile();
    }catch(error){showToastMessage(error instanceof Error?error.message:"Ringkasan belum siap. Coba lagi.");}
    finally{continuationLock.current=false;setIsContinuing(false);}
  }

  function createNewChat(themeOverride?:TaxThemeCode){
    if(window.location.pathname!=="/" || window.location.search)window.history.pushState(null,"","/");
    setHistoryView(false);setSavedView(false);openBlankScreen(true,themeOverride);
    // Theme override is already applied inside openBlankScreen.
    closeSidebarOnMobile();setTimeout(()=>textareaRef.current?.focus(),50);
  }

  function deleteSession(id: string, e?: React.MouseEvent) {
    e?.stopPropagation();
    const current = sessionsRef.current;
    if (abortControllersRef.current.has(id) || isSessionGenerating(current.find((s) => s.id === id))) { showToastMessage("Hentikan jawaban sebelum menghapus percakapan ini."); return; }
    const target = current.find((s) => s.id === id);
    const filtered = current.filter((s) => s.id !== id);
    let nextSessions: ChatSession[];
    let nextActiveId = activeSessionId;
    if (filtered.length === 0) {
      const fallback: ChatSession = {
        id: `session-${Date.now()}`,
        title: "Percakapan Baru",
        theme: currentTheme,
        updatedAt: Date.now(),
        messages: [],
      };
      nextSessions = [fallback];
      nextActiveId = fallback.id;
    } else {
      nextSessions = filtered;
      if (activeSessionId === id) {
        nextActiveId = filtered[0].id;
      }
    }
    sessionsRef.current = nextSessions;
    setSessions(nextSessions);
    if (nextActiveId !== activeSessionId) {
      setActiveSessionId(nextActiveId);
    }
    if (target) {
      showToastMessage("Percakapan dihapus", target);
    }
  }

  function undoDeleteSession() {
    if (!toast?.undoSession) return;
    const restored = toast.undoSession;
    setSessions((prev) => [restored, ...prev]);
    setActiveSessionId(restored.id);
    setToast(null);
  }

  // Handled above in stopGeneration(targetSessionId)
    function stopGeneration(targetSessionId: string = activeSessionId) {
    const owner = targetSessionId;
    const controller = abortControllersRef.current.get(owner);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(owner);
    }
    {
    sessionsRef.current = sessionsRef.current.map((s) => s.id === owner ? { ...s, messages: s.messages.map((m) => m.isStreaming ? { ...m, content: m.content.trim() ? m.content + "\n\nRespons dihentikan oleh pengguna." : "Respons dihentikan oleh pengguna.", isStreaming: false, statusText: undefined } : m) } : s);
      // no-op
    }
    setSessions((prev) =>
      prev.map((s) =>
        s.id === owner
          ? {
              ...s,
              messages: s.messages.map((m) =>
                m.isStreaming
                  ? { ...m, content: m.content.trim() ? m.content + "\n\nRespons dihentikan oleh pengguna." : "Respons dihentikan oleh pengguna.", isStreaming: false, statusText: undefined }
                  : m
              ),
            }
          : s
      )
    );
  }

  async function sendPrompt(
    promptText?: string,
    themeOverride?: TaxThemeCode,
    roomOverride?: ChatSession
  ) {
    const originalQuery = (promptText ?? input).trim();
    const query=originalQuery.startsWith("/") ? resolveCommandInput(originalQuery)||originalQuery : originalQuery;
    if(originalQuery.startsWith("/") && getLocalChatCommand(query)!=="context"){
      showToastMessage("Perintah belum dikenali. Gunakan /context untuk melihat status konteks.");return;
    }
    if(getLocalChatCommand(query)==="context"){
      setContextVisible(true);setCommandDismissed(true);setCommandIndex(0);setInput("");
      if(textareaRef.current)textareaRef.current.style.height="auto";
      return;
    }
    const targetSessionId = roomOverride?.id || activeSessionId;
    const targetSession = roomOverride || sessionsRef.current.find((s) => s.id === targetSessionId) || activeSession;
    if (!query) return;
    const gate = canStartSessionGeneration(sessionsRef.current, targetSessionId, 2);
    if (!gate.allowed) {
      if (gate.reason === "queue_full") showToastMessage("Maksimal 2 percakapan dapat berjalan bersamaan. Tunggu salah satu selesai.");
      return;
    }
    if ((!roomOverride && contextExhausted) || (contextPolicy && roomContext(targetSession.messages, contextPolicy, query).exhausted)) {
      showToastMessage(contextExhausted ? "Konteks percakapan sudah penuh. Lanjutkan di chat baru." : "Pesan ini melebihi sisa konteks. Persingkat pesan atau buka chat baru.");return;
    }
    if (abortControllersRef.current.has(targetSessionId)) {
      showToastMessage("Tunggu jawaban sebelumnya selesai dulu ya.");
      return;
    }
    const wait=getChatWaitMs();if(wait>7000){showToastMessage(`Tunggu ${Math.ceil(wait/1000)} detik sebelum mengirim pesan lagi.`);return;}

    if(roomOverride || homeView || !hasStartedConversation(targetSession)){
      setHomeView(false);window.history.pushState(null,"",`/chat?room=${encodeURIComponent(targetSessionId)}`);
    }
    const effectiveTheme = themeOverride || currentTheme;
    userScrolledUpRef.current = false;
    setShowScrollBottom(false);

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      theme: effectiveTheme,
      role: "user",
      content: query,
    };
    const assistantMsgId = `assistant-${Date.now() + 1}`;
    const placeholderAssistant: ChatMessage = {
      id: assistantMsgId,
      role: "assistant",
      content: "",
      statusText: "Menelaah pertanyaan…",
      isStreaming: true,
      originalQuestion: query,
      theme: effectiveTheme,
    };

    const captureDecision = consumeArmedCapture(captureArmRef.current, {
      roomId: targetSessionId,
      turnKey: `${targetSessionId}:${assistantMsgId}`,
    });
    if (captureDecision.next_state !== captureArmRef.current) {
      captureArmRef.current = captureDecision.next_state;
      setCaptureArm(captureDecision.next_state);
    }
    const shouldCaptureTrace = captureDecision.should_capture;

    const latestSessionMessages =
      sessionsRef.current.find((s) => s.id === targetSessionId)?.messages ??
      targetSession.messages;
    const validHistoryMsgs = latestSessionMessages.filter(
      (m) => m.content.trim() && !m.isStreaming && !m.failed,
    );
    const historyForApi = validHistoryMsgs.map((m, idx) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      ...(m.role === "assistant" &&
      idx >= validHistoryMsgs.length - 4 &&
      Array.isArray(m.references) &&
      m.references.length > 0
        ? { references: m.references }
        : {}),
    }));

    setSessions((prev) =>
      prev.map((s) => {
        if (s.id !== targetSessionId) return s;
        return {
          ...s,
          theme: effectiveTheme,
          title: resolveChatTitle(s, [...s.messages.filter(m => m.role === "user").map(m => m.content), query]),
          updatedAt: Date.now(),
          messages: [...s.messages, userMsg, placeholderAssistant],
        };
      })
    );

    if (!promptText) {
      setInput("");
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    }

    // Per-session controller and single-flight queue.
    sessionsRef.current = sessionsRef.current.map((s) => s.id === targetSessionId ? { ...s, theme: effectiveTheme, title: resolveChatTitle(s, [...s.messages.filter(m => m.role === "user").map(m => m.content), query]), updatedAt: Date.now(), messages: [...s.messages, userMsg, placeholderAssistant] } : s);
    const previousTurn = streamQueueRef.current.catch(() => {});
    let completed = false;
    const controller = new AbortController();
    abortControllersRef.current.set(targetSessionId, controller);
    const runTurn = async () => {

    try {
      // Parallel execution across up to 2 sessions simultaneously
      if (controller.signal.aborted) return;
      const cooldownMs = getChatWaitMs();
      if (cooldownMs > 0) {
        setSessions((prev) => prev.map((s) => s.id === targetSessionId ? { ...s, messages: s.messages.map((m) => m.id === assistantMsgId && m.isStreaming ? { ...m, statusText: "Menelaah pertanyaan…" } : m) } : s));
        await new Promise<void>((resolve, reject) => {
          if (controller.signal.aborted) { reject(new DOMException("Dibatalkan", "AbortError")); return; }
          const onAbort = () => { clearTimeout(timer); reject(new DOMException("Dibatalkan", "AbortError")); };
          const timer = setTimeout(() => { controller.signal.removeEventListener("abort", onAbort); resolve(); }, cooldownMs);
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (controller.signal.aborted) return;
      setSessions((prev) => prev.map((s) => s.id === targetSessionId ? { ...s, messages: s.messages.map((m) => m.id === assistantMsgId && m.isStreaming ? { ...m, statusText: "Menghubungi model lokal…" } : m) } : s));
      const response = await apiFetch(`/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: query,
          room_id: targetSessionId,
          model: selectedModel,
          tema_pajak: effectiveTheme,
          mode_kapabilitas: capabilityMode,
          history: historyForApi,
          client_local_hour: new Date().getHours(),
          client_local_time: new Date().toLocaleTimeString("id-ID", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          }),
          client_timezone:
            Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jakarta",
          ...(shouldCaptureTrace ? { evaluation_capture: true } : {}),
        }),
        signal: controller.signal,
      });

      if (response.status === 409) {
        const body = await response.json().catch(() => ({}));
        if (body.detail?.code === "room_context_limit") {
          const policy = body.detail.context_policy as ContextPolicy;
          if (policy) setContextPolicy(policy);
          setSessions(previous => previous.map(room => room.id === targetSessionId ? {...room, contextLimitReached: policy?.roomBudget ?? contextPolicy?.roomBudget} : room));
          throw new Error(body.detail.message);
        }
      }
      if (!response.ok || !response.body) {
        throw new Error(response.status >= 500 ? "Layanan sedang sibuk. Coba lagi sebentar." : `Permintaan belum berhasil (HTTP ${response.status}).`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let pendingToken = "";
      let pendingThinking = "";
      let rafId: number | null = null;

      const flushPendingDeltas = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (!pendingToken && !pendingThinking) return;
        const tok = pendingToken;
        const thk = pendingThinking;
        pendingToken = "";
        pendingThinking = "";
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== targetSessionId) return s;
            return {
              ...s,
              messages: s.messages.map((m) => {
                if (m.id !== assistantMsgId) return m;
                return {
                  ...m,
                  ...(thk && !tok ? { statusText: "Model sedang memproses jawaban…" } : {}),
                  ...(tok ? { statusText: undefined } : {}),
                  ...(thk ? { thinking: (m.thinking || "") + thk } : {}),
                  ...(tok ? { content: m.content + tok } : {}),
                };
              }),
            };
          })
        );
      };

      const scheduleDeltaFlush = () => {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          flushPendingDeltas();
        });
      };

      const STREAM_IDLE_TIMEOUT_MS = 120_000;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          controller.abort();
        }, STREAM_IDLE_TIMEOUT_MS);
      };
      resetIdleTimer();

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          resetIdleTimer();
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const rawLine of lines) {
            if (!rawLine.trim()) continue;
            let evt: {
              type?: string;
              policy?: Parameters<typeof setContextPolicy>[0];
              text?: string;
              delta?: string;
              suggested_theme?: TaxThemeCode;
              suggested_themes?: string[];
              model_used?: string;
              references?: AnswerReference[];
              answer?: string;
              duration_ms?: number;
              evidence_pool_ids?: string[];
              conversation_scope?: ChatMessage["conversationScope"];
              request_id?: string;
              turn_id?: string;
              timings?: ChatMessage["timings"];
              routing?: { request_kind?: string | null; status?: string | null; evidence_action?: string | null; router_called?: boolean };
              llm_calls?: number;
              evidence_reused?: boolean;
              retrieval_skipped?: boolean;
              follow_ups?: string[];
              evaluation_trace?: EvaluationTrace;
            };
            try {
              evt = JSON.parse(rawLine) as typeof evt;
            } catch {
              continue;
            }

            if (evt.type === "heartbeat") continue; // Transport keep-alive; no UI update.
            if (evt.type === "context" && evt.policy) {setContextPolicy(evt.policy);continue;}
            if (evt.type === "error") {
              flushPendingDeltas();
              throw new Error(evt.text || "Model lokal tidak dapat dihubungi.");
            }
            if (evt.type === "thinking") {
              pendingThinking += evt.delta || "";
              scheduleDeltaFlush();
              continue;
            }
            if (evt.type === "token") {
              pendingToken += evt.delta || "";
              scheduleDeltaFlush();
              continue;
            }
            flushPendingDeltas();
            if (evt.type === "done") {
              completed = true;
              if (shouldCaptureTrace && evt.evaluation_trace) {
                capturedTracesRef.current.set(assistantMsgId, evt.evaluation_trace);
              }
            }
            setSessions((prev) =>
              prev.map((s) => {
                if (s.id !== targetSessionId) return s;
                return {
                  ...s,
                  ...(evt.type === "done" ? {updatedAt: Date.now(), unread: activeViewRef.current.id !== s.id || activeViewRef.current.history || document.visibilityState !== "visible"} : {}),
                  messages: s.messages.map((m) => {
                    if (m.id !== assistantMsgId) return m;
                    if (evt.type === "status") {
                      return { ...m, statusText: evt.text };
                    }
                    if (evt.type === "sources" && evt.suggested_theme) {
                      return {
                        ...m,
                        suggestedTheme: evt.suggested_theme as TaxThemeCode,
                      };
                    }
                    if (evt.type === "done") {
                      return {
                        ...m,
                        isStreaming: false,
                        statusText: undefined,
                        modelUsed: evt.model_used,
                        references: evt.references || [],
                        content: typeof evt.answer === "string" ? evt.answer : m.content,
                        durationMs: evt.duration_ms,
                        evidencePoolIds: evt.evidence_pool_ids,
                        conversationScope: evt.conversation_scope,
                        requestId: evt.request_id,
                        turnId: evt.turn_id,
                        timings: evt.timings,
                        routing: evt.routing ? {
                          request_kind: evt.routing.request_kind ?? null,
                          status: evt.routing.status ?? null,
                          evidence_action: evt.routing.evidence_action ?? null,
                          router_called: evt.routing.router_called ?? false,
                        } : undefined,
                        llmCalls: evt.llm_calls,
                        evidenceReused: evt.evidence_reused,
                        retrievalSkipped: evt.retrieval_skipped,
                        suggestedTheme: evt.suggested_theme || undefined,
                        suggestedThemes: suggestedTaxTargets(evt.suggested_themes || evt.suggested_theme, m.theme || effectiveTheme),
                        followUps: evt.follow_ups || [],
                      };
                    }
                    return m;
                  }),
                };
              })
            );
          }
        }
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
        flushPendingDeltas();
      }
      if (!completed) throw new Error("Jawaban terhenti sebelum selesai. Silakan coba lagi.");
    } catch (err: unknown) {
      const errName = err instanceof Error ? err.name : "";
      const errMsg = err instanceof Error ? err.message : "";
      if (errName !== "AbortError") {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === targetSessionId
              ? {
                  ...s,
                  messages: s.messages.map((m) =>
                    m.id === assistantMsgId
                      ? {
                          ...m,
                          failed: true,
                          isStreaming: false,
                          statusText: undefined,
                          content: m.content.trim()
                            ? `${m.content.trim()}\n\n*[Respons belum lengkap — koneksi terputus sebelum selesai. Silakan coba lagi.]*`
                            : (err instanceof ApiRequestLimitError ? err.message : err instanceof TypeError ? "Belum dapat terhubung ke server. Periksa koneksi lalu coba lagi." : errMsg || "Jawaban belum dapat diselesaikan. Coba lagi."),
                        }
                      : m
                  ),
                }
              : s
          )
        );
      }
    } finally {
      abortControllersRef.current.delete(targetSessionId);
      setSessions(previous => {
        const next = previous.map(room => room.id === targetSessionId
        ? {...room, messages: room.messages.map(message => message.id === assistantMsgId ? {
            ...message,
            failed: !completed ? true : message.failed,
            content: message.content.trim()
              ? (!completed && controller.signal.aborted && !message.content.includes("dihentikan sebelum selesai")
                  ? `${message.content.trim()}\n\n*[Respons dihentikan sebelum selesai.]*`
                  : message.content)
              : controller.signal.aborted
                ? "Respons dihentikan oleh pengguna."
                : "Jawaban belum tersedia. Silakan coba lagi.",
            isStreaming: false,
            statusText: undefined,
          } : message)} : room);
        sessionsRef.current = next;
        return next;
      });
    }
    };
    const turnPromise = runTurn();
    streamQueueRef.current = turnPromise.catch(() => {});
    await turnPromise;
    {
      // no-op
    }
  }

  function submitEditedMessage(msgIndex: number) {
    const trimmed = editingText.trim();
    if (!trimmed || isGenerating) return;
    setEditingMsgId(null);
    const current = sessionsRef.current.find((s) => s.id === activeSessionId);
    if (!current) return;
    const slicedRoom: ChatSession = { ...current, messages: current.messages.slice(0, msgIndex) };
    const next = sessionsRef.current.map((s) => (s.id === activeSessionId ? slicedRoom : s));
    sessionsRef.current = next;
    setSessions(next);
    void sendPrompt(trimmed, undefined, slicedRoom);
  }

  const taxChatLaunchAt = useRef(0);
  function openTaxChat(targetTheme: TaxThemeCode, question: string) {
    if (!question.trim() || Date.now() - taxChatLaunchAt.current < 1200) return;
    if (sessionsRef.current.filter(isSessionGenerating).length >= 2) {
      showToastMessage("Tunggu salah satu jawaban selesai sebelum membuka chat berikutnya.");
      return;
    }
    const wait = getChatWaitMs();
    if (wait > 7000) {
      showToastMessage(`Tunggu ${Math.ceil(wait / 1000)} detik sebelum mengirim pesan lagi.`);
      return;
    }
    taxChatLaunchAt.current = Date.now();
    const room: ChatSession = {
      id: `draft-${crypto.randomUUID()}`, title: "Chat baru", theme: targetTheme,
      updatedAt: Date.now(), messages: [], messagesLoaded: true,
    };
    const next = [room, ...sessionsRef.current.filter(hasStartedConversation)];
    sessionsRef.current = next;
    setSessions(next);
    setActiveSessionId(room.id);
    setHistoryView(false);setSavedView(false);setHomeView(false);
    setSourceSelection(null);setEditingMsgId(null);setInput("");
    setCommandDismissed(false);setCommandIndex(0);
    closeSidebarOnMobile();
    // Pass the room explicitly: React state still points to the previous room here.
    void sendPrompt(question, targetTheme, room);
  }

  function regenerateLastResponse() {
    if (isGenerating) return;
    const msgs = activeSession.messages;
    const lastUserIdx = [...msgs]
      .reverse()
      .findIndex((m) => m.role === "user");
    if (lastUserIdx === -1) return;
    const actualIdx = msgs.length - 1 - lastUserIdx;
    const lastUserQuestion = msgs[actualIdx].content;

    const current = sessionsRef.current.find((s) => s.id === activeSessionId);
    if (!current) return;
    const slicedRoom: ChatSession = { ...current, messages: current.messages.slice(0, actualIdx) };
    const next = sessionsRef.current.map((s) => (s.id === activeSessionId ? slicedRoom : s));
    sessionsRef.current = next;
    setSessions(next);
    void sendPrompt(lastUserQuestion, undefined, slicedRoom);
  }

  function copyMessage(m: ChatMessage) {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    navigator.clipboard.writeText(m.content).then(() => {
      setCopiedId(m.id);
      setTimeout(() => setCopiedId(""), 2000);
    }).catch(() => {});
  }

  function handleCopyInlineCode(codeText: string) {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    navigator.clipboard.writeText(codeText).then(() => {
      showToastMessage(`Disalin: ${codeText}`);
    }).catch(() => {});
  }

  useEffect(() => () => { abortControllersRef.current.forEach((c) => c.abort()); abortControllersRef.current.clear(); }, []);

  const isChatEmpty = activeSession.messagesLoaded !== false && activeSession.messages.length === 0;
  useEffect(() => {
    document.title = homeView ? "Jakarta SmartTax" : historyView ? (savedView ? "Disimpan" : "Semua percakapan") : isChatEmpty ? "Jakarta SmartTax" : activeSession.title || "Jakarta SmartTax";
  }, [homeView, historyView, savedView, isChatEmpty, activeSession.title]);

  if (!hydrated) return <main className="auth-screen"><section className={loadError ? "auth-card" : "jst-loading-shell"}>
    {loadError ? <h1>Riwayat belum dapat dimuat</h1> : <span className="jst-page-loader" role="status" aria-label="Memuat percakapan"/>}
    {loadError && <><p>Periksa koneksi lalu muat ulang. Riwayat di server tidak akan ditimpa.</p><button className="auth-google-button" onClick={() => window.location.reload()}>Muat ulang</button></>}
  </section></main>;


  return (
    <div className="app-layout" data-chat-theme={appearance}
      onDragOver={(event) => {
        if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (Array.from(event.dataTransfer.types).includes("Files")) {
          event.preventDefault();
          showToastMessage("Chat hanya menerima teks. Upload dokumen tersedia di dashboard developer.");
        }
      }}
      onPaste={(event) => {
        if (Array.from(event.clipboardData.items).some(item => item.kind === "file")) {
          event.preventDefault();
          showToastMessage("Lampiran tidak didukung di chat. Silakan tulis pertanyaan dalam teks.");
        }
      }}>
{syncStatus && syncStatus !== "Riwayat tersimpan di akun" && (
  <div className="history-sync-status" role="status">{syncStatus}<button type="button" onClick={() => { void flush().catch(() => {}); }}>Simpan</button></div>
)}
      {renamingChat && <RenameChatDialog key={renamingChat.id} title={renamingChat.title}
        onCancel={() => setRenamingChat(null)} onSave={name => {
          setSessions(previous => previous.map(session => session.id === renamingChat.id
            ? { ...session, title: name, titleEdited: true, updatedAt: Date.now() } : session));
          setRenamingChat(null);
        }} />}

      {/* Mobile Drawer Backdrop */}
      {sidebarOpen && (
        <div
          className="mobile-backdrop"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Navigation Sidebar */}
      <aside
        className={`sidebar-shell ${
          sidebarOpen ? "sidebar-open" : "sidebar-closed"
        }`}
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
        style={{"--jst-sidebar-width":`${sidebarWidth}px`} as React.CSSProperties}
      >
        <PanelResizeHandle label="Atur lebar sidebar" value={sidebarWidth} min={220} max={420} edge="right" onChange={setSidebarWidth}/>
        <div className="jst-sidebar-brand"><strong>Jakarta SmartTax</strong><button className="icon-btn" title="Tutup sidebar" aria-label="Tutup sidebar" onClick={() => setSidebarOpen(false)}><SidebarSimpleIcon size={19}/></button></div>
        <button className="jst-nav-button" onClick={() => createNewChat()}><NotePencilIcon size={18}/>Chat baru</button>
        <button className="jst-nav-button" onClick={() => {setCmdQuery("");setCmdOpen(true);}}><MagnifyingGlassIcon size={18}/>Cari percakapan</button>
        <button className="jst-nav-button" onClick={openSavedChats}><BookmarkSimpleIcon size={18} weight="regular"/>Disimpan</button>
        <nav className="jst-recent-list" aria-label="Percakapan terbaru">
          <div className="jst-sidebar-label">Terbaru</div>
          {recentSessions.map(sidebarRoom)}
          {!sortedSessions.length && <p className="jst-sidebar-empty">Percakapanmu akan muncul di sini setelah mengirim pesan.</p>}
        </nav>
        {sortedSessions.length > recentSessions.length && <button className="jst-nav-button view-all" onClick={() => {navigateHistory(true);}}>Lihat semua<ArrowRightIcon size={16}/></button>}
        <div
          style={{
            borderTop: "1px solid rgba(var(--chat-ink), 0.06)",
            paddingTop: "10px",
            marginTop: "8px",
            minWidth: "0",
          }}
        >
          <div className="jst-account-theme"><AccountMenu />          <button type="button" className="chat-appearance-toggle" onClick={toggleAppearance}
            aria-label={appearance === "dark" ? "Aktifkan mode terang" : "Aktifkan mode gelap"}
            title={appearance === "dark" ? "Aktifkan mode terang" : "Aktifkan mode gelap"}>
            {appearance === "dark" ? <SunIcon size={17} aria-hidden="true" /> : <MoonIcon size={17} aria-hidden="true" />}
          </button></div>
        </div>
      </aside>

      {/* Main Conversation Canvas */}
      <div className="main-canvas">
        <header className="top-header">
          <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
            {!sidebarOpen && (
              <>
                <button
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  className="icon-btn"
                  title="Buka Sidebar (⌘B)"
                  aria-label="Buka sidebar"
                >
                  <SidebarSimpleIcon size={19} weight="regular" aria-hidden="true" />{sessions.some(room => room.unread) && <span className="sidebar-unread-badge" aria-label="Ada jawaban baru"/>}
                </button>
                <button
                  type="button"
                  onClick={() => createNewChat()}
                  className="icon-btn"
                  title="Percakapan Baru"
                  aria-label="Percakapan baru"
                >
                  <NotePencilIcon size={19} weight="regular" aria-hidden="true" />
                </button>
              </>
            )}


          </div>

          <h1 className="jst-header-title" title={homeView ? "Jakarta SmartTax" : historyView ? savedView ? "Disimpan" : "Semua percakapan" : activeSession.title}><WordBoundaryTitle text={homeView ? "Jakarta SmartTax" : historyView ? savedView ? "Disimpan" : "Semua percakapan" : isChatEmpty ? "Chat baru" : activeSession.title}/></h1>
          <div className="jst-header-actions">
          <button className="jst-share-button" disabled aria-label="Bagikan" title="Fitur berbagi percakapan segera hadir"><ShareNetworkIcon size={15}/><span className="jst-share-label">Bagikan</span></button>
</div>
        </header>

        {historyView && <section className="jst-history-page" aria-label={savedView ? "Percakapan disimpan" : "Semua percakapan"}>
          <div className="jst-history-heading"><div><h2>{savedView ? "Disimpan" : "Semua percakapan"}</h2><p>{savedView ? "Percakapan yang kamu tandai untuk dibaca kembali." : "Temukan kembali pembahasan yang ingin dilanjutkan."}</p></div><button className="jst-nav-button" onClick={() => createNewChat()}><NotePencilIcon size={18}/>Chat baru</button></div>
          <p className="jst-history-count">{historyMatches.length} percakapan</p>
          {!historyMatches.length && <p className="jst-history-empty">{savedView ? "Belum ada percakapan yang disimpan." : "Belum ada percakapan. Mulai chat baru untuk berdiskusi."}</p>}
          {historyMatches.slice(0,historyLimit).map(room => <article className="jst-history-row" key={room.id}>
            <button className="jst-history-open" onClick={() => openConversation(room.id)}><span className="jst-history-row-title">{room.title}{roomStatus(room)}</span><span className="jst-history-preview">{room.messages.filter(message => message.role === "user").at(-1)?.content || room.preview || "Belum ada pesan"}</span><time>{new Date(room.updatedAt).toLocaleDateString("id-ID",{day:"numeric",month:"short",year:"numeric"})}</time></button>
            <div className="jst-history-row-actions"><button className={`icon-btn jst-flag-button ${room.saved ? "is-saved" : ""}`} title={room.saved ? "Hapus dari Disimpan" : "Simpan percakapan"} aria-label={`${room.saved ? "Batal simpan" : "Simpan"} ${room.title}`} aria-pressed={!!room.saved} onClick={() => toggleRoomFlag(room.id,"saved")}><BookmarkSimpleIcon size={17} weight={room.saved ? "fill" : "regular"}/></button>
            <button className={`icon-btn jst-flag-button ${room.pinned ? "is-pinned" : ""}`} title={room.pinned ? "Lepas sematan" : "Sematkan percakapan"} aria-label={`${room.pinned ? "Lepas sematan" : "Sematkan"} ${room.title}`} aria-pressed={!!room.pinned} onClick={() => toggleRoomFlag(room.id,"pinned")}><PushPinIcon size={17} weight={room.pinned ? "fill" : "regular"}/></button>
            <button className="icon-btn" title="Ganti nama" aria-label={`Ganti nama ${room.title}`} onClick={() => setRenamingChat({id:room.id,title:room.title})}><PencilSimpleIcon size={17}/></button>
            <button className="icon-btn" title="Hapus" aria-label={`Hapus ${room.title}`} onClick={event => deleteSession(room.id,event)}><XIcon size={17}/></button></div>
          </article>)}
          {historyMatches.length > historyLimit && <button className="jst-load-more" onClick={() => setHistoryLimit(limit => limit + 20)}>Tampilkan 20 berikutnya</button>}
        </section>}
        <div hidden={historyView} className={`jst-conversation-body ${isChatEmpty ? "is-empty" : ""}`}>
        <div
          ref={scrollContainerRef}
          onScroll={handleScrollArea}
          onWheel={()=>{if(virtualChat)messageVirtualizer.cancelScroll();}}
          onTouchStart={()=>{if(virtualChat)messageVirtualizer.cancelScroll();}}
          key={activeSessionId}
          style={{
            flex: 1,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {activeSession.messagesLoaded === false ? <div className="jst-history-empty" role="status" style={{padding:32,textAlign:"center"}}>{roomLoadError || <span className="jst-page-loader" role="status" aria-label="Memuat percakapan"/>}{roomLoadError && <button className="jst-load-more" onClick={retryRoomLoad}>Coba lagi</button>}</div> : isChatEmpty ? (
            <div className="empty-hero">
              <h2 className="hero-title">{themeConfig.greeting}</h2>
              <p className="hero-subtitle">{capabilityMode === "konsultasi" ? themeConfig.subtitle : activeModeInfo.description}</p>

              <div className="chip-row">
                {(Object.keys(DKI_TAX_THEMES) as TaxThemeCode[]).map((code) => {
                  const t = DKI_TAX_THEMES[code];
                  const isActive = currentTheme === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => switchTheme(code)}
                      className={`tax-category-chip ${isActive ? "active" : ""}`}
                    >
                      <ThemeIcon code={code} color={t.iconColor} />
                      <span>{t.shortLabel}</span>
                    </button>
                  );
                })}
              </div>

              {activeStarters.length > 0 && (
                <div className="suggestion-grid">
                  {activeStarters.map((card, i) => (
                    <button
                      key={`${currentTheme}-${capabilityMode}-${i}`}
                      onClick={() => sendPrompt(card.prompt)}
                      className="suggestion-card"
                      style={{ animationDelay: `${i * 45}ms` }}
                    >
                      <div
                        style={{
                          fontSize: "13.5px",
                          fontWeight: 500,
                          color: "var(--text-primary)",
                        }}
                      >
                        {card.title}
                      </div>
                      <div
                        style={{
                          fontSize: "12px",
                          color: "var(--text-muted)",
                          marginTop: "2px",
                        }}
                      >
                        {card.desc}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div
              style={{
                maxWidth: "740px",
                width: "100%",
                margin: "0 auto",
                padding: virtualChat ? 0 : "18px 16px 32px",
                display: virtualChat ? "block" : "flex",
                flexDirection: "column",
                gap: "24px",
                position:"relative",
                height:virtualChat ? messageVirtualizer.getTotalSize() : undefined,
                flexShrink:0,
              }}
              data-chat-rendering={virtualChat ? "virtual" : "full"}
              data-total-messages={activeSession.messages.length}
            >
              {renderedMessages.map(({message:m,index:idx,offset}) => (
                <div
                  key={m.id}
                  data-index={idx}
                  data-chat-message-id={m.id}
                  ref={virtualChat ? messageVirtualizer.measureElement : undefined}
                  className={
                    m.role === "user"
                      ? "msg-user-enter"
                      : "msg-assistant-enter"
                  }
                  style={{display:"flex",flexDirection:"column",...(virtualChat ? {position:"absolute",top:0,left:16,right:16,animation:"none",transform:`translateY(${offset}px)`} : {})}}
                >
                  {m.role === "user" ? (
                    editingMsgId === m.id ? (
                      <div
                        style={{
                          alignSelf: "flex-end",
                          width: "100%",
                          maxWidth: "88%",
                          background: "var(--bg-surface)",
                          border: "1px solid rgba(var(--chat-ink), 0.16)",
                          borderRadius: "18px",
                          padding: "12px 14px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "10px",
                        }}
                      >
                        <textarea
                          rows={2}
                          value={editingText}
                          onChange={(e) => setEditingText(e.target.value)}
                          style={{
                            width: "100%",
                            background: "transparent",
                            border: "none",
                            resize: "none",
                            color: "var(--text-primary)",
                            fontSize: "15px",
                            lineHeight: 1.5,
                          }}
                          autoFocus
                          spellCheck={false}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") { e.preventDefault(); setEditingMsgId(null); }
                            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitEditedMessage(idx); }
                          }}
                        />
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "flex-end",
                            gap: "8px",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => setEditingMsgId(null)}
                            className="action-bar-btn"
                            style={{ padding: "7px 15px", borderRadius: "999px", border: "1px solid rgba(var(--chat-ink), 0.14)", background: "rgba(var(--chat-ink), 0.06)", color: "var(--text-primary)", fontSize: "13px", fontWeight: 500 }}
                          >
                            Batal
                          </button>
                          <button
                            type="button"
                            onClick={() => submitEditedMessage(idx)}
                            style={{
                              background: "#1d63ed",
                              color: "#ffffff",

                              border: "none",
                              borderRadius: "999px",
                              padding: "6px 14px",
                              fontSize: "12.5px",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Kirim Ulang
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="user-msg-row">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMsgId(m.id);
                            setEditingText(m.content);
                          }}
                          className="user-edit-trigger"
                          title="Edit pertanyaan"
                          aria-label="Edit pertanyaan"
                        >
                          <PencilSimpleIcon size={14} weight="regular" aria-hidden="true" />
                        </button>
                        <div
                          style={{
                            maxWidth: "82%",
                            background: "#1d63ed",



                            color: "var(--text-primary)",
                            padding: "11px 16px",
                            borderRadius: "20px",
                            fontSize: "15px",
                            lineHeight: 1.55,
                            whiteSpace: "pre-wrap",
                          }}
                        >
                          {m.content}
                        </div>
                      </div>
                    )
                  ) : (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: "12px",
                        width: "100%",
                      }}
                    >
                      <div
                        style={{
                          width: "28px",
                          height: "28px",
                          minWidth: "28px",
                          borderRadius: "999px",
                          background: "var(--bg-raised)",
                          border: "1px solid rgba(var(--chat-ink), 0.12)",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          marginTop: "2px",
                        }}
                      >
                        <ThemeIcon
                          code={m.theme || currentTheme}
                          color={DKI_TAX_THEMES[m.theme || currentTheme].iconColor}
                        />
                      </div>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        {m.isStreaming && !m.content && <ResponseProgress messageId={m.id} text={m.statusText || "Menelaah pertanyaan…"}/>}

                        {m.thinking && (
                          <details
                            open={m.isStreaming}
                            style={{
                              marginBottom: "10px",
                              background: "rgba(var(--chat-ink), 0.03)",
                              border: "1px solid rgba(var(--chat-ink), 0.08)",
                              borderRadius: "10px",
                              padding: "8px 12px",
                              fontSize: "12.5px",
                              color: "var(--text-secondary)",
                            }}
                          >
                            <summary
                              className="thinking-summary"
                              style={{
                                cursor: "pointer",
                                userSelect: "none",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                              }}
                            >
                              <CaretRightIcon size={13} className="thinking-caret" aria-hidden="true" />
                              <span style={{ fontWeight: 600, color: "var(--text-secondary)" }}>
                                {m.isStreaming && !m.content
                                  ? "Sedang menelaah regulasi & dasar hukum..."
                                  : "Alur Penalaran"}
                              </span>
                            </summary>
                            <div
                              style={{
                                marginTop: "6px",
                                whiteSpace: "pre-wrap",
                                lineHeight: 1.55,
                                color: "var(--text-secondary)",
                              }}
                            >
                              {m.thinking}
                            </div>
                          </details>
                        )}

                        <div onClick={event => { const marker = (event.target as HTMLElement).closest("[data-citation]"); if (marker && m.references?.some(reference => reference.number === Number(marker.getAttribute("data-citation")))) {closeSidebarOnMobile();setSourceSelection({messageId:m.id,number:Number(marker.getAttribute("data-citation"))});}}}>
                        <FormattedMarkdown
                          content={m.content}
                          isStreaming={Boolean(m.isStreaming && m.content)}
                          onCopyCode={handleCopyInlineCode}
                        /></div>

                        {!m.isStreaming && !!m.references?.length && <button className="jst-sources-trigger" onClick={() => {closeSidebarOnMobile();setSourceSelection({messageId:m.id});}}><FileTextIcon size={15}/>Sumber · {new Set(m.references.map(reference => reference.document_name)).size} dokumen</button>}

                        {!m.isStreaming && !m.failed && idx === activeSession.messages.length - 1 && (() => {
                          const question = m.originalQuestion || precedingQuestion(activeSession.messages, idx);
                          return suggestedTaxTargets(m.suggestedThemes || m.suggestedTheme, m.theme || currentTheme).map(target => (
                            <button type="button" key={target} className="cross-theme-btn"
                              onClick={() => openTaxChat(target, question)}>
                              <ThemeIcon code={target} color={DKI_TAX_THEMES[target].iconColor} />
                              <span>Chat baru · {DKI_TAX_THEMES[target].shortLabel}</span>
                              <ArrowRightIcon size={14} aria-hidden="true" />
                            </button>
                          ));
                        })()}

                        {!m.isStreaming && m.content && (
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "4px",
                              marginTop: "8px",
                            }}
                          >
                            <button
                              onClick={() => copyMessage(m)}
                              className="action-bar-btn"
                              title="Salin jawaban"
                            >
                              {copiedId === m.id ? (
                                <><CheckIcon size={14} aria-hidden="true" /><span>Tersalin</span></>
                              ) : (
                                <>
                                  <CopyIcon size={14} weight="regular" aria-hidden="true" />
                                  <span>Salin</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={(e) =>
                                setEvalTarget({
                                  messageId: m.id,
                                  triggerEl: e.currentTarget,
                                })
                              }
                              className="action-bar-btn"
                              title="Tandai respons ini untuk evaluasi kualitas lokal"
                            >
                              <BookmarkSimpleIcon size={14} weight="regular" aria-hidden="true" />
                              <span>Tandai untuk Evaluasi</span>
                            </button>

                            {idx === activeSession.messages.length - 1 && (
                              <button
                                onClick={regenerateLastResponse}
                                disabled={isGenerating || chatWaitSeconds > 0}
                                className="action-bar-btn"
                                title="Ulangi jawaban"
                              >
                                <ArrowsClockwiseIcon size={14} weight="regular" aria-hidden="true" />
                                <span>Ulangi</span>
                              </button>
                            )}

                            {typeof m.durationMs === "number" && m.durationMs > 0 && (
                              <span
                                style={{
                                  fontSize: "11.5px",
                                  color: "var(--text-muted)",
                                  marginLeft: "6px",
                                }}
                              >
                                {(m.durationMs / 1000).toFixed(1)} dtk
                              </span>
                            )}
                          </div>
                        )}

                        {!m.isStreaming && !m.failed &&
                          idx === activeSession.messages.length - 1 &&
                          m.followUps &&
                          m.followUps.length > 0 && (
                            <div
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                alignItems: "flex-start",
                                gap: "6px",
                                marginTop: "14px",
                              }}
                            >
                              <span
                                style={{
                                  fontSize: "11.5px",
                                  color: "var(--text-muted)",
                                  fontWeight: 500,
                                }}
                              >
                                Lanjutkan pembahasan
                              </span>
                              <div
                                style={{
                                  display: "flex",
                                  flexWrap: "wrap",
                                  gap: "6px",
                                }}
                              >
                                {m.followUps.map((q, fIdx) => (
                                  <button
                                    key={fIdx}
                                    type="button"
                                    onClick={() => sendPrompt(q)}
                                    disabled={isGenerating || chatWaitSeconds > 0 || contextExhausted}
                                    title={contextExhausted ? "Lanjutkan di chat baru" : chatWaitSeconds > 0 ? `Tunggu ${chatWaitSeconds} detik` : q}
                                    className="followup-chip"
                                  >
                                    <ArrowBendDownRightIcon size={14} color="var(--text-muted)" aria-hidden="true" />
                                    <span>{q}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {!virtualChat && <div ref={chatBottomRef} />}
            </div>
          )}
        </div>

        {showScrollBottom && !isChatEmpty && (
          <button
            type="button"
            onClick={scrollToBottomNow}
            className="scroll-bottom-btn"
            title="Gulir ke bawah"
          >
            <ArrowDownIcon size={16} weight="regular" aria-hidden="true" />
          </button>
        )}

        {/* Bottom Composer */}
        <div className="composer-wrapper">
          {commandPopupOpen && <div className="jst-command-popup" role="listbox" id="jst-chat-command-list" aria-label="Pilihan perintah">
            {commandSuggestions.map((item,index)=><button key={item.command} type="button" role="option" id={`jst-chat-command-${index}`} aria-selected={index===activeCommandIndex} tabIndex={-1}
              className={`jst-command-option ${index===activeCommandIndex?"is-highlighted":""}`}
              onMouseDown={event=>event.preventDefault()} onMouseEnter={()=>setCommandIndex(index)} onClick={()=>{void sendPrompt(item.command);textareaRef.current?.focus();}}>
              <span className="jst-command-copy"><strong>{item.command}</strong><span>{item.description}</span></span><span className="jst-command-key" aria-hidden="true">↵</span>
            </button>)}
          </div>}
          {contextVisible && <div className={`jst-context-panel jst-context-meter ${contextExhausted?"is-full":(contextState?.percent||0)>=80?"is-low":""}`}>
            <div className="jst-context-command-result" role="status">
              <span className="jst-context-caption"><span>Perkiraan konteks terpakai</span>{contextState && contextPolicy && <span className="jst-context-count">{contextState.used.toLocaleString("id-ID")} / {contextPolicy.roomBudget.toLocaleString("id-ID")} · {contextExhausted?100:contextState.percent}%</span>}{!contextState && <span>Status belum tersedia.</span>}</span>
              <button type="button" onClick={()=>setContextVisible(false)} aria-label="Tutup status konteks">Tutup</button>
            </div>
            {contextState && contextPolicy && <div className="jst-context-track" role="progressbar" aria-label="Perkiraan konteks terpakai" aria-valuemin={0} aria-valuemax={Math.max(1,contextPolicy.roomBudget)} aria-valuenow={contextExhausted?Math.max(1,contextPolicy.roomBudget):Math.min(contextState.used,Math.max(1,contextPolicy.roomBudget))}>
              <span style={{width:`${contextExhausted?100:contextState.percent}%`}}/>
            </div>}
          </div>}
          {contextExhausted ? <div className="jst-context-notice" role="status"><span>Konteks percakapan sudah penuh. Lanjutkan di chat baru.</span><button type="button" disabled={isContinuing || memoryPreparing || isAnySessionGenerating} onClick={()=>void continueConversation()}>{isContinuing || memoryPreparing ? "Menyiapkan kelanjutan…" : "Lanjutkan di chat baru"}</button></div> : !isContextCommand && pendingContext?.exhausted && <p className="jst-context-notice" role="status">Pesan melebihi sisa konteks. Persingkat pesan atau buka chat baru.</p>}

          {chatWaitSeconds > 7 && !isGenerating && <p className="jst-chat-cooldown" role="status">Pesan berikutnya bisa dikirim dalam {chatWaitSeconds} detik.</p>}
          <div className="composer-shell">
            <textarea
              ref={textareaRef}
              rows={1}
              spellCheck={false}
              value={input}
              role="combobox"
              aria-label="Tulis pesan atau perintah"
              aria-autocomplete="list"
              aria-expanded={commandPopupOpen}
              aria-controls={commandPopupOpen?"jst-chat-command-list":undefined}
              aria-activedescendant={commandPopupOpen?`jst-chat-command-${activeCommandIndex}`:undefined}
              onChange={(e) => {
                setInput(e.target.value);setCommandDismissed(false);setCommandIndex(0);
                e.target.style.height = "auto";
                e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`;
              }}
              onKeyDown={(e) => {
                if(e.nativeEvent.isComposing)return;
                if(commandPopupOpen){
                  if(e.key==="Escape"){e.preventDefault();e.stopPropagation();setCommandDismissed(true);return;}
                  if(e.key==="ArrowDown" || e.key==="ArrowUp"){
                    e.preventDefault();setCommandIndex(previous=>(previous+(e.key==="ArrowDown"?1:-1)+commandSuggestions.length)%commandSuggestions.length);return;
                  }
                  if(e.key==="Tab"){
                    e.preventDefault();setInput(commandSuggestions[activeCommandIndex].command);setCommandDismissed(true);return;
                  }
                  if(e.key==="Enter" && !e.shiftKey){
                    e.preventDefault();void sendPrompt(commandSuggestions[activeCommandIndex].command);return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!isGenerating) {
                    sendPrompt();
                  }
                }
              }}
              disabled={isGenerating || activeSession.messagesLoaded === false}
              placeholder={
                isGenerating
                  ? "Jakarta SmartTax sedang menelaah & merumuskan jawaban..."
                  : themeConfig.placeholder
              }
              style={{
                width: "100%",
                background: "transparent",
                border: "none",
                outline: "none",
                resize: "none",
                color: "var(--text-primary)",
                fontSize: "15px",
                lineHeight: "1.5",
                padding: "2px 2px",
                maxHeight: "160px",
              }}
            />

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  flexWrap: "wrap",
                }}
              >
                <div ref={themeDropdownRef} style={{ position: "relative" }}>
                  <button
                    type="button"
                    onClick={() => setThemeMenuOpen((v) => !v)}
                    className={`composer-pill-btn ${themeMenuOpen ? "open" : ""}`}
                    title="Ganti Jenis Pajak DKI Jakarta"
                  >
                    <ThemeIcon
                      code={currentTheme}
                      color={themeConfig.iconColor}
                    />
                    <span>{themeConfig.shortLabel}</span>
                    <span
                      className="composer-pill-scope"
                      style={{ color: "rgba(var(--chat-ink), 0.2)" }}
                    >
                      |
                    </span>
                    <span
                      className="composer-pill-scope"
                      style={{ color: "var(--text-muted)", fontWeight: 400 }}
                    >
                      DKI Jakarta
                    </span>
                    <CaretUpIcon size={12} weight="regular" aria-hidden="true" color="var(--text-muted)" style={{
                        transform: themeMenuOpen
                          ? "rotate(180deg)"
                          : "rotate(0deg)",
                        transition: "transform 0.2s ease",
                      }} />
                  </button>

                  {themeMenuOpen && (
                    <div className="theme-up-dropdown">
                      <div
                        style={{
                          fontSize: "11px",
                          fontWeight: 600,
                          color: "var(--text-muted)",
                          padding: "6px 11px 4px",
                        }}
                      >
                        Jenis Pajak Daerah • DKI Jakarta
                      </div>
                      {(Object.keys(DKI_TAX_THEMES) as TaxThemeCode[]).map(
                        (code) => {
                          const item = DKI_TAX_THEMES[code];
                          const isSelected = currentTheme === code;
                          return (
                            <button
                              key={code}
                              type="button"
                              onClick={() => switchTheme(code)}
                              className={`model-option ${
                                isSelected ? "selected" : ""
                              }`}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "flex-start",
                                  gap: "10px",
                                }}
                              >
                                <div style={{ marginTop: "3px" }}>
                                  <ThemeIcon
                                    code={code}
                                    color={item.iconColor}
                                  />
                                </div>
                                <div>
                                  <div
                                    style={{
                                      fontSize: "13px",
                                      fontWeight: 500,
                                      color: "var(--text-primary)",
                                    }}
                                  >
                                    {item.label}
                                  </div>
                                  <div
                                    style={{
                                      fontSize: "11.5px",
                                      color: "var(--text-muted)",
                                    }}
                                  >
                                    {item.desc}
                                  </div>
                                </div>
                              </div>
                              {isSelected && (
                                <span
                                  style={{
                                    color: "var(--text-primary)",
                                    fontSize: "13px",
                                  }}
                                >
                                  <CheckIcon size={13} aria-hidden="true" />
                                </span>
                              )}
                            </button>
                          );
                        }
                      )}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => {
                    if (captureArm.armed && captureArm.room_id === activeSessionId) {
                      setCaptureArm((prev) => disarmCapture(prev));
                    } else {
                      setCaptureArm((prev) => armNextCapture(prev, { roomId: activeSessionId }));
                    }
                  }}
                  className={`composer-pill-btn ${
                    captureArm.armed && captureArm.room_id === activeSessionId
                      ? "jst-capture-armed"
                      : ""
                  }`}
                  title={
                    captureArm.armed && captureArm.room_id === activeSessionId
                      ? "Mode rekam aktif untuk 1 putaran berikutnya. Klik untuk membatalkan."
                      : "Aktifkan rekam jejak retrieval untuk 1 pertanyaan berikutnya (opt-in)"
                  }
                  aria-pressed={captureArm.armed && captureArm.room_id === activeSessionId}
                >
                  <span
                    className={`jst-capture-dot ${
                      captureArm.armed && captureArm.room_id === activeSessionId ? "active" : ""
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {captureArm.armed && captureArm.room_id === activeSessionId
                      ? "Rekam pengujian berikutnya (Aktif · Batal)"
                      : "Rekam pengujian berikutnya"}
                  </span>
                </button>

              </div>

              {isGenerating ? (
                <button
                  type="button"
                  onClick={() => stopGeneration(activeSessionId)}
                  className="send-btn ready"
                  title="Hentikan respons (Esc)"
                  aria-label="Hentikan respons"
                >
                  <StopIcon size={14} weight="fill" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim() || (!isCommandInput && (contextExhausted || !!pendingContext?.exhausted || chatWaitSeconds > 7 || activeSession.messagesLoaded === false))}
                  onClick={() => sendPrompt()}
                  className={`send-btn ${input.trim() ? "ready" : "disabled"}`}
                  title={isCommandInput ? "Jalankan perintah" : chatWaitSeconds > 0 ? `Tunggu ${chatWaitSeconds} detik` : "Kirim pesan (Enter)"}
                  aria-label={isCommandInput ? "Jalankan perintah" : "Kirim pesan"}
                >
                  <ArrowUpIcon size={18} weight="bold" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <div className="jst-chat-disclaimer">
            AI dapat membuat kesalahan. Periksa kembali informasi penting.
          </div>
        </div>
        </div>
      </div>

      {isContinuing && <ContinuationOverlay/>}
      {sourceSelection && !historyView && <SourcePanel key={`${activeSessionId}-${sourceSelection.messageId}`} message={activeSession.messages.find(message => message.id === sourceSelection.messageId)} selectedNumber={sourceSelection.number} onClose={() => setSourceSelection(null)}/>}
      {evalTarget && (() => {
        const msgIdx = activeSession.messages.findIndex((msg) => msg.id === evalTarget.messageId);
        const targetMsg = msgIdx >= 0 ? activeSession.messages[msgIdx] : null;
        if (!targetMsg) return null;
        const priorMsgs = activeSession.messages.slice(0, msgIdx);
        const candidateUsers = priorMsgs
          .filter((msg) => msg.role === "user" && msg.content.trim())
          .map((msg) => ({ id: msg.id, role: "user" as const, content: msg.content }));
        const pairedUser =
          msgIdx > 0 && activeSession.messages[msgIdx - 1]?.role === "user"
            ? {
                id: activeSession.messages[msgIdx - 1].id,
                role: "user" as const,
                content: activeSession.messages[msgIdx - 1].content,
              }
            : targetMsg.originalQuestion
              ? {
                  id: `orig_${targetMsg.id}`,
                  role: "user" as const,
                  content: targetMsg.originalQuestion,
                }
              : null;
        return (
          <EvaluationDialog
            open={true}
            onClose={() => setEvalTarget(null)}
            userKey={memoryUser?.id || "local-user"}
            workspaceKey="default"
            roomId={activeSessionId}
            theme={targetMsg.theme || currentTheme}
            assistantMessage={{
              id: targetMsg.id,
              role: "assistant",
              content: targetMsg.content,
              references: targetMsg.references as unknown as Array<Record<string, unknown>>,
              model_used: targetMsg.modelUsed,
              request_id: targetMsg.requestId,
              turn_id: targetMsg.turnId,
              timings: targetMsg.timings,
            }}
            pairedUserMessage={pairedUser}
            candidateUserMessages={candidateUsers}
            priorMessages={priorMsgs.map((pm) => ({
              message_id: pm.id,
              role: pm.role,
              content: pm.content,
            }))}
            capturedTrace={capturedTracesRef.current.get(targetMsg.id) ?? null}
            returnFocusTo={evalTarget.triggerEl}
            onSaved={({ caseItem, run }) => {
              setToast({ message: `Disimpan ke Lab Evaluasi: ${caseItem.title} (Putaran #${run.run_number})` });
            }}
          />
        );
      })()}

      {/* Quick Search & Theme Switcher Dialog (Cmd+K) */}
      {cmdOpen && (
        <div className="cmd-backdrop" onClick={() => setCmdOpen(false)}>
          <div className="cmd-dialog" role="dialog" aria-modal="true" aria-label="Pencarian percakapan" onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                padding: "14px 16px",
                borderBottom: "1px solid rgba(var(--chat-ink), 0.08)",
              }}
            >
              <MagnifyingGlassIcon size={17} weight="regular" aria-hidden="true" color="var(--text-muted)" />
              <input
                type="text"
                value={cmdQuery}
                onChange={(e) => setCmdQuery(e.target.value)}
                placeholder="Cari percakapan atau jenis pajak…"
                style={{
                  flex: 1,
                  background: "transparent",
                  border: "none",
                  color: "var(--text-primary)",
                  fontSize: "14.5px",
                }}
                autoFocus
              />
              <button
                type="button"
                onClick={() => setCmdOpen(false)}
                style={{
                  background: "rgba(var(--chat-ink), 0.07)",
                  border: "none",
                  borderRadius: "6px",
                  padding: "2px 7px",
                  fontSize: "11px",
                  color: "var(--text-secondary)",
                  cursor: "pointer",
                }}
              >
                Esc
              </button>
            </div>

            <div
              style={{
                maxHeight: "340px",
                overflowY: "auto",
                padding: "8px",
              }}
            >
              <div
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  padding: "4px 10px 6px",
                }}
              >
                Pindah Fokus Pajak DKI Jakarta
              </div>
              {(Object.keys(DKI_TAX_THEMES) as TaxThemeCode[])
                .filter((code) => {
                  const t = DKI_TAX_THEMES[code];
                  const q = cmdQuery.toLowerCase();
                  return (
                    !q ||
                    t.label.toLowerCase().includes(q) ||
                    t.desc.toLowerCase().includes(q)
                  );
                })
                .map((code) => {
                  const t = DKI_TAX_THEMES[code];
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => {
                        switchTheme(code);
                        setCmdOpen(false);
                      }}
                      className={`model-option ${
                        currentTheme === code ? "selected" : ""
                      }`}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "10px",
                        }}
                      >
                        <ThemeIcon code={code} color={t.iconColor} />
                        <div>
                          <div
                            style={{
                              fontSize: "13px",
                              fontWeight: 500,
                              color: "var(--text-primary)",
                            }}
                          >
                            {t.label}
                          </div>
                          <div style={{ fontSize: "11.5px", color: "var(--text-muted)" }}>
                            {t.desc}
                          </div>
                        </div>
                      </div>
                      {currentTheme === code && (
                        <span style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
                          Aktif
                        </span>
                      )}
                    </button>
                  );
                })}

              <div
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  padding: "10px 10px 6px",
                }}
              >
                Riwayat Percakapan
              </div>
              {sortedSessions
                .filter(
                  (s) =>
                    !cmdQuery ||
                    s.title.toLowerCase().includes(cmdQuery.toLowerCase())
                )
                .map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      openConversation(s.id);
                      setCmdOpen(false);
                    }}
                    className="model-option"
                  >
                    <span
                      style={{
                        fontSize: "13px",
                        color: "var(--text-primary)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {s.title}
                    </span>
                    <span style={{ fontSize: "11.5px", color: "var(--text-muted)" }}>
                      {s.theme}
                    </span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="ux-toast">
          <span>{toast.message}</span>
          {toast.undoSession && (
            <button
              type="button"
              onClick={undoDeleteSession}
              style={{
                background: "rgba(var(--chat-ink), 0.1)",
                border: "1px solid rgba(var(--chat-ink), 0.18)",
                borderRadius: "6px",
                padding: "3px 9px",
                fontSize: "12px",
                fontWeight: 500,
                color: "var(--text-primary)",
                cursor: "pointer",
              }}
            >
              Urungkan
            </button>
          )}
        </div>
      )}
    </div>
  );
}
