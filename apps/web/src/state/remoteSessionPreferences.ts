import {
  parseSharedComposer, requestRemoteV3Json, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import type { RemoteComposerChoice, SharedComposer } from '../lib/composerPermissions';
import { composerKey } from './composerPreferences';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

type Patch = Partial<RemoteComposerChoice>;
type Session = Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId' | 'composer'>;
type Saved = Patch & { revision?: number };
const pendingKey = composerKey('pending');
const inFlight = new Set<string>();
const readPending = () => readLocalJson<Record<string, Patch>>(pendingKey, {}) ?? {};
const keyOf = (session: Session) => composerKey('session', session.runnerId, session.hubSessionId);

export function sessionChoice(session: Session): Saved {
  const key = keyOf(session);
  const local = readLocalJson<Saved>(key, {});
  const shared = session.composer;
  if (!shared || (local?.revision ?? 0) > shared.revision) return local;
  return { ...local, ...shared, ...readPending()[key] };
}

export function rememberRemoteSession(runnerId: string, hubSessionId: string, choice: RemoteComposerChoice, patch: Patch = choice) {
  const key = keyOf({ runnerId, hubSessionId });
  writeLocalJson(key, { ...choice, revision: readLocalJson<Saved>(key, {})?.revision });
  const pending = readPending();
  pending[key] = { ...pending[key], ...patch };
  writeLocalJson(pendingKey, pending);
}

export async function syncSessionChoice(session: Session, onFailure?: () => void) {
  const key = keyOf(session);
  if (session.composer === undefined || inFlight.has(key)) return;
  const patch = readPending()[key];
  if (!patch) return;
  inFlight.add(key);
  try {
    const path = `/sessions/${encodeURIComponent(session.runnerId)}/${encodeURIComponent(session.hubSessionId)}/composer`;
    const result = await requestRemoteV3Json<{ composer: SharedComposer }>(path, patch, undefined, undefined, AbortSignal.timeout(12_000));
    const shared = parseSharedComposer(result.composer);
    if (!shared) throw new Error('invalid_composer');
    const pending = readPending();
    const remaining = pending[key] ?? {};
    if (patch.model === remaining.model && patch.custom === remaining.custom) {
      delete remaining.model;
      delete remaining.custom;
    }
    for (const field of ['effort', 'permissionMode'] as const) {
      if (patch[field] === remaining[field]) delete remaining[field];
    }
    if (!Object.keys(remaining).length) delete pending[key];
    writeLocalJson(pendingKey, pending);
    writeLocalJson(key, { ...sessionChoice(session), ...shared, ...remaining });
  } catch {
    onFailure?.();
    return;
  } finally {
    inFlight.delete(key);
  }
  if (readPending()[key]) await syncSessionChoice(session, onFailure);
}

export function syncPendingChoices(sessions: readonly RemoteSessionInfo[]) {
  const pending = readPending();
  if (!Object.keys(pending).length) return;
  for (const session of sessions) {
    if (session.composer !== undefined && pending[keyOf(session)]) void syncSessionChoice(session);
  }
}
