import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { useCallback, useMemo, useState } from 'react';
import { buildRemoteArchiveKeys, type RemoteArchivableRef } from './archivedSessionsStore';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import { useRemotePreferenceScope } from './remoteSessionPreferences';

export function useRemoteSessionPins(pushToast: (message: string) => void, isEn: boolean) {
  const scope = useRemotePreferenceScope();
  const key = `osmat:session-pins:${computeDeterministicPrefixHash(scope)}`;
  const [revision, setRevision] = useState(0);
  const entries = useMemo(() => readLocalJson<string[][]>(key, []).filter(Array.isArray), [key, revision]);
  const pins = useMemo(() => new Set(entries.flat()), [entries]);
  const isPinned = useCallback((item: RemoteArchivableRef) =>
    pins.size > 0 && buildRemoteArchiveKeys(item).some(id => pins.has(id)), [pins]);
  const togglePin = useCallback((item: RemoteArchivableRef) => {
    const ids = buildRemoteArchiveKeys(item);
    const next = isPinned(item)
      ? entries.filter(entry => !entry.some(id => ids.includes(id)))
      : [...entries, ids];
    if (!writeLocalJson(key, next).ok) {
      pushToast(isEn ? 'Could not save pins on this device' : '无法在本机保存置顶会话');
      return;
    }
    setRevision(value => value + 1);
  }, [entries, isEn, isPinned, key, pushToast]);
  return { isPinned, togglePin };
}
