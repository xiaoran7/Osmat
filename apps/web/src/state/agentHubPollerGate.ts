/**
 * Shared read-only auth-pause and 429 cooldown gate for Web AgentHub background pollers
 * (`useRemoteSessionTitles`, `useRemotePromptQueue`).
 * Author: Tanner
 */
import type { RateLimitCooldownTracker } from '../lib/rateLimitCooldown';
import type { AuthPauseGuard } from '../lib/remoteStreamGuard';

export interface AgentHubPollerGate {
  isPaused: () => boolean;
  isCoolingDown: () => boolean;
  shouldSkipPoll: () => boolean;
  onAuthError: () => void;
  onRateLimited: (retryAfterMs?: number) => void;
}

export function createAgentHubPollerGate(params: {
  endpointKey: string;
  authGuard: AuthPauseGuard;
  rateLimit: RateLimitCooldownTracker;
  onAuthError: () => void;
  onRateLimited: (retryAfterMs?: number) => void;
}): AgentHubPollerGate {
  const { endpointKey, authGuard, rateLimit, onAuthError, onRateLimited } = params;
  const isPaused = () => authGuard.isPaused();
  const isCoolingDown = () => rateLimit.isCoolingDown(endpointKey);
  return {
    isPaused,
    isCoolingDown,
    shouldSkipPoll: () => isPaused() || isCoolingDown(),
    onAuthError,
    onRateLimited,
  };
}
