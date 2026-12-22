import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { remoteQueuePath } from './useRemotePromptQueue';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import { registerPreReleaseFlushHandler } from '../utils/experienceContinuity';

type Draft = { revision: number; text: string };
type Sync = { revision: number; dirty: boolean };

export function draftAction(local: string, remote: Draft, sync: Sync | null) {
  if (local === remote.text) return 'match';
  if (!sync) return !local ? 'pull' : !remote.revision ? 'push' : 'conflict';
  if (sync.revision === remote.revision) return sync.dirty ? 'push' : 'pull';
  return sync.dirty ? 'conflict' : 'pull';
}

export function useSharedDraft(session: RemoteSessionInfo, enabled: boolean, text: string, setText: (value: string) => void) {
  const path = remoteQueuePath(session);
  const storage = `osmat.draft-sync:${path}`;
  const [conflict, setConflict] = useState<Draft | null>(null);
  const conflictRef = useRef<Draft | null>(null);
  conflictRef.current = conflict;
  const latest = useRef(text);
  const sync = useRef<Sync | null>(null);
  const syncLoadedKey = useRef('');
  const save = useRef<() => void>(() => {});
  const refreshFromStorage = useCallback((): Sync | null => {
    const next = readLocalJson<Sync | null>(storage, null);
    syncLoadedKey.current = storage;
    sync.current = next;
    return next;
  }, [storage]);
  const remember = useCallback((revision: number, dirty: boolean) => {
    const prev = sync.current;
    if (prev && prev.revision === revision && prev.dirty === dirty) return;
    sync.current = { revision, dirty };
    writeLocalJson(storage, sync.current);
  }, [storage]);
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== storage) return;
      syncLoadedKey.current = '';
      sync.current = null;
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [storage]);
  useEffect(() => {
    if (enabled || syncLoadedKey.current !== storage) refreshFromStorage();
    if (!enabled) {
      latest.current = text;
      setConflict(null);
      return;
    }
    let active = true;
    let busy = false;
    let blocked = false;
    let pendingSave = false;
    let timer = 0;
    const request = (body: object) => requestRemoteV3Json<Draft>(path, body, undefined, undefined, AbortSignal.timeout(12_000));
    const schedule = () => {
      pendingSave = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        pendingSave = false;
        void reconcile();
      }, 650);
    };
    const reconcile = async (force = false) => {
      if (busy || !active || blocked || (!force && document.hidden)) return;
      busy = true;
      pendingSave = false;
      const initial = latest.current;
      try {
        const remote = await request({ action: 'draft' });
        if (!active || initial !== latest.current) return;
        const action = draftAction(initial, remote, refreshFromStorage());
        if (action === 'conflict') {
          blocked = true;
          setConflict(remote);
          return;
        }
        if (action === 'pull') {
          latest.current = remote.text;
          setText(remote.text);
        }
        if (action === 'push') {
          const saved = await request({ action: 'save_draft', text: initial, revision: remote.revision });
          if (active) remember(saved.revision, latest.current !== initial);
        } else remember(remote.revision, false);
      } catch {
        return;
      } finally {
        busy = false;
        if (active && initial !== latest.current) schedule();
      }
    };
    save.current = () => {
      blocked = false;
      setConflict(null);
      schedule();
    };
    const refresh = () => void reconcile();
    const unregisterPreRelease = registerPreReleaseFlushHandler(() => {
      const hadPending = pendingSave;
      if (hadPending) {
        window.clearTimeout(timer);
        pendingSave = false;
        const currentSync = syncLoadedKey.current === storage ? sync.current : refreshFromStorage();
        remember(currentSync?.revision ?? 0, true);
      }
      if (!conflictRef.current && (hadPending || sync.current?.dirty)) {
        return reconcile(true);
      }
    });
    refresh();
    const interval = window.setInterval(refresh, 20000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      save.current = () => {};
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      unregisterPreRelease();
    };
  }, [enabled, path, refreshFromStorage, remember, storage]);
  const change = useCallback((value: string) => {
    latest.current = value;
    const currentSync = syncLoadedKey.current === storage ? sync.current : refreshFromStorage();
    if (!enabled) {
      if (currentSync) remember(currentSync.revision, true);
      return;
    }
    remember(currentSync?.revision ?? 0, true);
    if (!conflictRef.current) save.current();
  }, [enabled, refreshFromStorage, remember, storage]);
  useEffect(() => {
    if (latest.current !== text) change(text);
  }, [change, text]);
  const clear = useCallback(() => change(''), [change]);
  const keepLocal = useCallback(() => {
    const cur = conflictRef.current;
    if (!cur) return;
    remember(cur.revision, true);
    save.current();
  }, [remember]);
  const useRemote = useCallback(() => {
    const cur = conflictRef.current;
    if (!cur) return;
    latest.current = cur.text;
    setText(cur.text);
    remember(cur.revision, false);
    save.current();
  }, [remember, setText]);
  return useMemo(() => ({ conflict, clear, keepLocal, useRemote }), [conflict, clear, keepLocal, useRemote]);
}
