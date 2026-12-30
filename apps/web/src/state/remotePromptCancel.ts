/**
 * Osmat — Per-session Stop cancellation registry for remote prompt recovery (`remotePromptCancel.ts`).
 * Author: Tanner
 */
import { canReconcileOptimisticPrompt } from '../lib/remoteCommandReconcile';
import type { OptimisticRemotePrompt } from './agentHubFsm';

export interface PromptCancelRegistry {
  begin(sessionKey: string): AbortController;
  abort(sessionKey: string): boolean;
  finish(sessionKey: string, controller: AbortController): void;
  clear(): void;
}

export function createPromptCancelRegistry(): PromptCancelRegistry {
  const controllers = new Map<string, AbortController>();
  return {
    begin(sessionKey) {
      const controller = new AbortController();
      controllers.set(sessionKey, controller);
      return controller;
    },
    abort(sessionKey) {
      const controller = controllers.get(sessionKey);
      if (!controller) return false;
      controllers.delete(sessionKey);
      if (!controller.signal.aborted) controller.abort();
      return true;
    },
    finish(sessionKey, controller) {
      if (controllers.get(sessionKey) === controller) controllers.delete(sessionKey);
    },
    clear() {
      for (const controller of controllers.values()) {
        if (!controller.signal.aborted) controller.abort();
      }
      controllers.clear();
    },
  };
}

export function settleCancelledOptimisticPrompt(
  prompts: OptimisticRemotePrompt[],
  optId: string,
  clientCmdId?: string,
): OptimisticRemotePrompt[] {
  return prompts.filter(
    (item) => !(item.id === optId && canReconcileOptimisticPrompt(item, clientCmdId)),
  );
}
