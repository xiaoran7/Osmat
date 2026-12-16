import type { RunningSendMode } from '../state/uiPreferences';

export function runningSendIntent(mode: RunningSendMode | undefined, control = false): RunningSendMode {
  return (mode === 'queue') !== control ? 'queue' : 'steer';
}
