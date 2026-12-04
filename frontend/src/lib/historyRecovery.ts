/** Pending writes only; account-scoped and removed after server acknowledgement. */
export const recoveryKey = (account: string) => `jst-history-pending-v1-${account}`;
export type PendingHistory = {revision:number; payload:string; savedAt:number; basePayload?:string};
export function readPending(storage: Pick<Storage,'getItem'|'removeItem'>, account:string): PendingHistory | null {
  try {
    const value=JSON.parse(storage.getItem(recoveryKey(account)) || 'null');
    if (!value || !Number.isSafeInteger(value.revision) || value.revision<0 || typeof value.payload!=='string' ||
        typeof value.savedAt!=='number' || Date.now()-value.savedAt>7*86400000) return null;
    const body=JSON.parse(value.payload);
    if (!Array.isArray(body.sessions)) return null;
    if(value.basePayload!==undefined) {
      try {if(typeof value.basePayload!=='string'||!Array.isArray(JSON.parse(value.basePayload).sessions))delete value.basePayload;}
      catch {delete value.basePayload;}
    }
    return value;
  } catch {return null;}
}
export function savePending(storage:Pick<Storage,'setItem'>, account:string, revision:number, payload:string, basePayload?:string):boolean {
  try {storage.setItem(recoveryKey(account),JSON.stringify({revision,payload,savedAt:Date.now(),basePayload}));return true;}
  catch {return false;}
}
export function clearPending(storage:Pick<Storage,'getItem'|'removeItem'>,account:string,payload:string):void {
  try {if(readPending(storage,account)?.payload===payload)storage.removeItem(recoveryKey(account));}catch {}
}

/** Quarantine legacy stale backups; never let one disable saving new conversations. */
export function archivePending(storage:Pick<Storage,'getItem'|'setItem'|'removeItem'>,account:string):boolean {
  try {
    const raw=storage.getItem(recoveryKey(account));
    if (raw) storage.setItem(`jst-history-conflict-v1-${account}`,raw);
    storage.removeItem(recoveryKey(account));
    return true;
  } catch {return false;}
}
