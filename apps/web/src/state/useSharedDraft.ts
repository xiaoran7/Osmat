import { useEffect, useRef, useState } from 'react';
import { requestRemoteV3Json, type RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { remoteQueuePath } from './useRemotePromptQueue';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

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
  const latest = useRef(text);
  const sync = useRef<Sync | null>(null);
  const save = useRef<() => void>(() => {});
  const remember = (revision: number, dirty: boolean) => {
    sync.current = { revision, dirty };
    writeLocalJson(storage, sync.current);
  };
  useEffect(() => {
    if (!enabled) {
      latest.current = text;
      setConflict(null);
      return;
    }
    let active = true;
    let busy = false;
    let blocked = false;
    let timer = 0;
    sync.current = readLocalJson<Sync | null>(storage, null);
    const request = (body: object) => requestRemoteV3Json<Draft>(path, body, undefined, undefined, AbortSignal.timeout(12_000));
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reconcile(), 650);
    };
    const reconcile = async () => {
      if (busy || !active || blocked || document.hidden) return;
      busy = true;
      const initial = latest.current;
      try {
        const remote = await request({ action: 'draft' });
        if (!active || initial !== latest.current) return;
        const action = draftAction(initial, remote, sync.current);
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
    refresh();
    const interval = window.setInterval(refresh, 20000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      save.current = () => {};
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, path]);
  const change = (value: string) => {
    latest.current = value;
    if (!enabled) {
      const last = readLocalJson<Sync | null>(storage, null);
      if (last) remember(last.revision, true);
      return;
    }
    remember(sync.current?.revision ?? 0, true);
    if (!conflict) save.current();
  };
  useEffect(() => {
    if (latest.current !== text) change(text);
  }, [text]);
  return {
    conflict,
    clear: () => change(''),
    keepLocal: () => {
      if (!conflict) return;
      remember(conflict.revision, true);
      save.current();
    },
    useRemote: () => {
      if (!conflict) return;
      latest.current = conflict.text;
      setText(conflict.text);
      remember(conflict.revision, false);
      save.current();
    },
  };
}
