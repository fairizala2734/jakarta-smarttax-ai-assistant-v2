"use client";
import { useCallback, useEffect, useRef, useState } from 'react';
import { readPending, savePending, clearPending, archivePending } from '@/lib/historyRecovery';
import { historyTransport } from '@/lib/chatHistoryState';
import { mergeHistory, sameHistoryValue, type StoredHistory } from '@/lib/historyMerge';
import { useAuth } from '@/components/AuthProvider';
import { apiFetch, setHistoryFlusher } from '@/lib/api';

type SessionShape = { lastFailed?: boolean; messagesLoaded?: boolean; messageCount?: number; preview?: string; id: string; messages: { isStreaming?: boolean; statusText?: string }[] };

export function useServerHistory<T extends SessionShape>(initial: T[]) {
  const { user } = useAuth();
  const [sessions, setSessions] = useState<T[]>(initial);
  const [activeSessionId, setActiveSessionId] = useState(initial[0].id);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [syncStatus, setSyncStatus] = useState('');
  const revision = useRef(0);
  const acknowledged = useRef('');
  const latest = useRef('');
  const queue = useRef<Promise<void>>(Promise.resolve());
  const disposed = useRef(false);
  const retryBlocked = useRef(false);
  const hydratedFor = useRef('');
  const account = useRef(user.id);account.current=user.id;
  const active = useRef(activeSessionId);active.current=activeSessionId;

  const rebase = useCallback((remote:StoredHistory & {revision:number},basePayload:string,localPayload:string,restore=false) => {
    const baseline=JSON.parse(basePayload||'{"sessions":[],"activeSessionId":null}') as StoredHistory;
    const local=JSON.parse(localPayload) as StoredHistory;
    const merged=mergeHistory(baseline,local,remote);
    revision.current=remote.revision;
    acknowledged.current=JSON.stringify({sessions:remote.sessions,activeSessionId:remote.activeSessionId});
    latest.current=JSON.stringify(merged);
    savePending(localStorage,user.id,revision.current,latest.current,acknowledged.current);
    setSessions(previous=>{
      const prior=new Map(previous.map(room=>[room.id,room]));
      const atMerge=new Map(local.sessions.map(room=>[room.id,room]));
      const result=merged.sessions.filter(room=>restore||!atMerge.has(room.id)||prior.has(room.id)).map(room=>{
        const current=prior.get(room.id);
        // A stream or a newer UI edit must survive a slow reconciliation request.
        if(current && (current.messages.some(m=>m.isStreaming) || !sameHistoryValue(
          historyTransport([current],current.id).sessions[0],atMerge.get(room.id)))) return current;
        return {...current,...room,messages:room.messages??current?.messages??[],
          messagesLoaded:room.messages!==undefined?true:current?.messagesLoaded??false} as unknown as T;
      });
      const ids=new Set(result.map(room=>room.id));
      return [...result,...previous.filter(room=>!ids.has(room.id)&&!atMerge.has(room.id))];
    });
    if(active.current===local.activeSessionId && merged.activeSessionId)setActiveSessionId(merged.activeSessionId);
    retryBlocked.current=false;
  },[user.id]);

  const flush = useCallback(() => {
    const owner=user.id;
    const operation = queue.current.catch(() => {}).then(async () => {
      if (disposed.current || account.current!==owner || hydratedFor.current!==owner || !latest.current || latest.current === acknowledged.current) return;
      setSyncStatus('Menyimpan riwayat…');
      try {
        for(let attempt=0;attempt<3;attempt++) {
          const payload=latest.current;
          savePending(localStorage,owner,revision.current,payload,acknowledged.current);
          const response=await apiFetch('/api/history', {
            method:'PATCH',headers:{'Content-Type':'application/json','X-JST-Account-ID':owner},
            body:JSON.stringify({...JSON.parse(payload),revision:revision.current}),
          });
          if(disposed.current || account.current!==owner)return;
          if(response.status===409) {
            // Re-read this account; never force a stale revision over another writer.
            const fresh=await apiFetch('/api/history',{headers:{'X-JST-Account-ID':owner}});
            if(!fresh.ok)throw new Error('Konflik riwayat belum dapat diselaraskan. Cadangan lokal tetap disimpan.');
            const remote=await fresh.json();
            if(disposed.current || account.current!==owner)return;
            rebase(remote,acknowledged.current,latest.current);
            continue;
          }
          if(!response.ok) {
            retryBlocked.current=[401,403,413,422].includes(response.status);
            if(response.status===413 || response.status===422)throw new Error('Riwayat belum tersimpan: ukuran atau format ditolak server. Cadangan lokal tetap diperbarui.');
            throw new Error('Riwayat belum tersimpan. Cadangan lokal tetap diperbarui; coba Simpan lagi.');
          }
          const result=await response.json();
          if(disposed.current || account.current!==owner)return;
          revision.current=result.revision;acknowledged.current=payload;retryBlocked.current=false;
          clearPending(localStorage,owner,payload);
          if(latest.current!==payload)savePending(localStorage,owner,revision.current,latest.current,payload);
          setSyncStatus('Riwayat tersimpan di akun');
          return;
        }
        throw new Error('Riwayat sedang berubah di tab lain. Cadangan lokal aman; sistem akan mencoba lagi.');
      } catch(error) {
        if(!disposed.current && account.current===owner)setSyncStatus(error instanceof Error?error.message:'Riwayat belum tersimpan.');
        throw error;
      }
    });
    queue.current=operation;
    return operation;
  },[user.id,rebase]);

  useEffect(() => {
    const controller = new AbortController();
    let loadRetry: ReturnType<typeof setTimeout> | undefined;
    disposed.current = false;
    hydratedFor.current='';
    latest.current='';acknowledged.current='';revision.current=0;
    setHydrated(false);
    setSessions(initial);setActiveSessionId(initial[0].id);
    async function load() {
      try {
        const response = await apiFetch('/api/history/index', { signal: controller.signal, headers: { 'X-JST-Account-ID': user.id } });
        if (!response.ok) throw new Error('History unavailable');
        const history = await response.json();
        if (controller.signal.aborted) return;
        revision.current = history.revision;
        retryBlocked.current=false;
        acknowledged.current=JSON.stringify(historyTransport(history.sessions as T[],history.activeSessionId||''));
        const pending=readPending(localStorage,user.id);
        if (pending && pending.revision===history.revision) {
          const recovered=JSON.parse(pending.payload);
          // A matching revision means no other writer changed the server snapshot.
          const serverRooms=new Map(history.sessions.map((room:T)=>[room.id,room]));
          const restored=recovered.sessions.map((room:T)=>room.messages ? room : {...serverRooms.get(room.id) as T,...room,messages:[],messagesLoaded:false});
          setSessions(restored);setActiveSessionId(recovered.activeSessionId || restored[0]?.id || initial[0].id);
          latest.current=JSON.stringify(historyTransport(restored as T[],recovered.activeSessionId||''));
          setSyncStatus('Memulihkan percakapan yang belum tersimpan…');
          hydratedFor.current=user.id;setHydrated(true);setLoadError(false);return;
        }
        if(pending) {
          if(pending.basePayload) {
            const fresh=await apiFetch('/api/history',{signal:controller.signal,headers:{'X-JST-Account-ID':user.id}});
            if(!fresh.ok)throw new Error('History unavailable');
            const remote=await fresh.json();if(controller.signal.aborted)return;
            rebase(remote,pending.basePayload,pending.payload,true);
            hydratedFor.current=user.id;setHydrated(true);setLoadError(false);return;
          }
          // Old backups have no merge base: retain separately, start from server,
          // and allow all NEW conversations to save. Never restore these blindly.
          archivePending(localStorage,user.id);
          setSyncStatus('Cadangan lama dipisahkan. Penyimpanan percakapan baru aktif.');
        }
        if (history.sessions.length) {
          acknowledged.current = JSON.stringify(historyTransport(history.sessions as T[], history.activeSessionId || history.sessions[0].id));
          // Start with an unsaved draft; the URL decides which room to open.
          const draft = {...initial[0], id: `draft-${crypto.randomUUID()}`};
          setSessions([draft, ...history.sessions]);
          setActiveSessionId(draft.id);
        }
        hydratedFor.current=user.id;setHydrated(true);
        setLoadError(false);
      } catch {
        if (!controller.signal.aborted) {setLoadError(true);loadRetry=setTimeout(()=>void load(),15000);}
      }
    }
    void load();
    setHistoryFlusher(flush);
    return () => { disposed.current = true; controller.abort(); clearTimeout(loadRetry); setHistoryFlusher(null); };
  }, [flush, user.id, rebase]);

  const latestSessionsRef = useRef(sessions);
  const latestActiveRef = useRef(activeSessionId);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  latestSessionsRef.current = sessions;
  latestActiveRef.current = activeSessionId;

  // Compute transport snapshot inside useEffect (never in render) so keystrokes never trigger full-history JSON.stringify.
  // Because historyTransport excludes unfinished assistant messages, streaming deltas do not restart the 500ms flush timer.
  useEffect(() => {
    if (!hydrated || hydratedFor.current!==user.id) return;
    const pendingSnapshot = JSON.stringify(historyTransport(sessions, activeSessionId));
    if (pendingSnapshot === latest.current) return;
    latest.current = pendingSnapshot;
    if (latest.current !== acknowledged.current) {
      const backedUp=savePending(localStorage,user.id,revision.current,latest.current,acknowledged.current);
      if(!backedUp)setSyncStatus('Belum tersimpan; cadangan perangkat gagal. Jangan tutup halaman.');
      else if(!retryBlocked.current)setSyncStatus('Belum tersimpan di server; cadangan ada di perangkat ini.');
    }
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      if(!retryBlocked.current) void flush().catch(() => {});
    }, 500);
  }, [sessions, activeSessionId, hydrated, flush, user.id]);

  useEffect(() => () => { if (debounceTimer.current) clearTimeout(debounceTimer.current); }, []);

  useEffect(() => {
    const retry=()=>{if(hydrated && !retryBlocked.current && latest.current!==acknowledged.current) void flush().catch(()=>{});};
    const timer=setInterval(retry,15000);
    window.addEventListener('online',retry);window.addEventListener('focus',retry);
    const leaving=(event:BeforeUnloadEvent)=>{
      if(hydrated && hydratedFor.current===user.id){
        latest.current = JSON.stringify(historyTransport(latestSessionsRef.current, latestActiveRef.current));
      }
      if(latest.current && latest.current!==acknowledged.current){savePending(localStorage,user.id,revision.current,latest.current,acknowledged.current);event.preventDefault();event.returnValue='';}
    };
    window.addEventListener('beforeunload',leaving);
    return ()=>{clearInterval(timer);window.removeEventListener('online',retry);window.removeEventListener('focus',retry);window.removeEventListener('beforeunload',leaving);};
  },[hydrated,flush,user.id]);

  const [roomLoadError, setRoomLoadError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const needsMessages = sessions.find(room => room.id === activeSessionId)?.messagesLoaded === false;
  useEffect(() => {
    if (!hydrated || !needsMessages) {setRoomLoadError('');return;}
    const controller = new AbortController();
    setRoomLoadError('');
    void (async () => {
      try {
        // Wait for pending writes without persisting an unfinished stream.
        await queue.current.catch(() => {});
        const response = await apiFetch(`/api/history/rooms/${encodeURIComponent(activeSessionId)}`, {signal:controller.signal,headers:{'X-JST-Account-ID':user.id}});
        if (!response.ok) throw new Error('Percakapan belum dapat dimuat. Coba lagi.');
        const data = await response.json();
        if (controller.signal.aborted) return;
        // Our queued metadata saves can advance the revision while this read is in flight.
        // They preserve unloaded messages; a newer server revision still signals another writer.
        if (data.revision > revision.current) throw new Error('Riwayat berubah di tab lain. Muat ulang halaman.');
        setSessions(previous => previous.map(room => room.id === activeSessionId && room.messagesLoaded === false
          ? {...room, messages:data.session.messages, messagesLoaded:true} : room));
      } catch (error) {
        if (!controller.signal.aborted) setRoomLoadError(error instanceof Error ? error.message : 'Percakapan belum dapat dimuat.');
      }
    })();
    return () => controller.abort();
  }, [activeSessionId, hydrated, needsMessages, loadAttempt, flush, user.id]);

  const adoptHistory = useCallback((history: {revision:number;sessions:T[];activeSessionId:string}) => {
    const value=JSON.stringify(historyTransport(history.sessions,history.activeSessionId));
    revision.current=history.revision;acknowledged.current=value;latest.current=value;retryBlocked.current=false;
    clearPending(localStorage,user.id,value);
    setSessions(history.sessions);setActiveSessionId(history.activeSessionId);
    setSyncStatus('Riwayat tersimpan di akun');
  },[user.id]);

  return { adoptHistory, sessions, setSessions, activeSessionId, setActiveSessionId, hydrated, loadError, syncStatus, flush, roomLoadError, retryRoomLoad: () => setLoadAttempt(value => value + 1) };
}
