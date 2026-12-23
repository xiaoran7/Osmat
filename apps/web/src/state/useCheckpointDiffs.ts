import { useEffect, useState } from 'react';
import type { FileCheckpointRecord } from '@osmat/protocol';
import { fetchCheckpointDiffs, resolveHubApiUrl } from './productApiClient';

/** Keep large patches local to the open view. A late response must never replace rollback state. */
export function useCheckpointDiffs(rows: FileCheckpointRecord[], sessionId: string, visible: boolean) {
  const [result, setResult] = useState<{ key: string; diffs: Map<string, string> | null }>();
  const [attempt, setAttempt] = useState(0);
  const deferred = visible ? rows.filter(cp => cp.diffDeferred) : [];
  const key = deferred.length ? JSON.stringify([resolveHubApiUrl('/v1/checkpoints'), sessionId, attempt,
    deferred.map(cp => cp.checkpointId)]) : '';
  useEffect(() => {
    setResult(undefined);
    if (!key) return;
    const request = new AbortController();
    void fetchCheckpointDiffs(sessionId, request.signal).then(diffs => {
      if (!request.signal.aborted) setResult({ key, diffs });
    });
    return () => request.abort();
  }, [key, sessionId]);
  const diffs = key === result?.key ? result.diffs : undefined;
  return {
    loading: !!key && diffs === undefined,
    retry: () => setAttempt(n => n + 1),
    patch: (cp: FileCheckpointRecord) => cp.diffPatch || diffs?.get(cp.checkpointId) || '',
  };
}
