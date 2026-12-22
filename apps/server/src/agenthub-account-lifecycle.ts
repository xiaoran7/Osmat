/**
 * Desktop AgentHub account-lifecycle helper (`agenthub-account-lifecycle.ts`).
 * - Verifies local `osmat-runner` binding against both gateway URL and account identity.
 * - Invalidates `LocalOsmatRunnerDirectClient` snapshot/workspace caches on login and logout.
 * - Triggers `forceRebind` when switching accounts on the same gateway origin or upgrading
 *   legacy bindings that lack persisted account identity metadata.
 * Author: Tanner
 */
import type { AgentHubProxyResponse } from './agenthub-client.js';
import type { AgentHubRouteContext } from './routes-agenthub-v3.js';

export interface ConfirmedRunnerBinding {
  bound: boolean;
  deviceId: string | null;
  boundGateway: string | null;
  boundAccountId: string | null;
  routes: string[];
}

function readNormalizedString(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim().toLowerCase();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return null;
}

function extractGatewayUrl(binding: Record<string, unknown> | null): string | null {
  if (!binding) return null;
  for (const key of ['gateway', 'server', 'gateway_url', 'gatewayUrl']) {
    const val = binding[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function resolveConfirmedRunnerBinding(params: {
  gatewayUrl: string;
  expectedAccountId?: string;
  identity: Record<string, unknown> | null;
  binding: Record<string, unknown> | null;
  gatewaySync: Record<string, unknown> | null;
}): ConfirmedRunnerBinding {
  const target = params.gatewayUrl.trim().replace(/\/+$/, '').toLowerCase();
  if (!target) {
    return { bound: false, deviceId: null, boundGateway: null, boundAccountId: null, routes: [] };
  }
  const deviceId =
    typeof params.identity?.device_id === 'string' && params.identity.device_id.trim()
      ? params.identity.device_id.trim()
      : null;
  const boundGateway = extractGatewayUrl(params.binding);
  const urlMatched = Boolean(
    deviceId &&
      boundGateway &&
      boundGateway.replace(/\/+$/, '').toLowerCase() === target &&
      (!params.binding?.device_id || params.binding.device_id === deviceId),
  );

  const bindingAccount = readNormalizedString(params.binding, [
    'account_id',
    'accountId',
    'user_id',
    'userId',
    'owner_id',
    'email',
  ]);
  const syncGateway = extractGatewayUrl(params.gatewaySync)?.replace(/\/+$/, '').toLowerCase() ?? '';
  const syncAccount =
    syncGateway === target ? readNormalizedString(params.gatewaySync, ['accountId', 'account_id', 'email']) : null;
  const boundAccountId = bindingAccount ?? syncAccount;

  const expected = params.expectedAccountId?.trim().toLowerCase() ?? '';
  const accountMatched = !expected || Boolean(boundAccountId && boundAccountId === expected);
  const matched = urlMatched && accountMatched;

  const routes =
    matched && params.binding?.registered === true && params.binding.device_id === deviceId
      ? [
          ...(Array.isArray(params.binding?.preferred_gateways) ? params.binding.preferred_gateways : []),
          ...(Array.isArray(params.binding?.fallback_gateways) ? params.binding.fallback_gateways : []),
        ].filter((value): value is string => typeof value === 'string')
      : [];

  return { bound: matched, deviceId, boundGateway, boundAccountId, routes };
}

export async function handleAgentHubLoginLifecycle(
  ctx: Pick<AgentHubRouteContext, 'agentHubClient' | 'runnerSidecar' | 'localRunnerDirect' | 'crossDeviceBridge' | 'productStore'>,
  outcome: AgentHubProxyResponse,
): Promise<void> {
  if (outcome.status < 200 || outcome.status >= 300) return;
  ctx.localRunnerDirect?.invalidateAccountCaches();

  const settings = ctx.productStore.getSettings();
  const boundBaseUrl = settings.agentHubBaseUrl;
  const activeAccountId = (settings.agentHubAccountId ?? '').trim().toLowerCase();
  if (!boundBaseUrl) return;

  // Best-effort single-sign-on auto-bind of local osmat-runner when installed on desktop
  try {
    const confirmed = ctx.runnerSidecar.hasConfirmedBindingFor(boundBaseUrl, activeAccountId || undefined);
    if (confirmed.bound) {
      outcome.body.runnerBinding = {
        attempted: false,
        bound: true,
        alreadyBound: true,
        deviceId: confirmed.deviceId,
      };
      ctx.runnerSidecar.syncGatewayHint(boundBaseUrl, activeAccountId || undefined);
      if (confirmed.deviceId) {
        await ctx.crossDeviceBridge?.announceLocalRemoteControl(confirmed.deviceId).catch(() => { /* best effort */ });
      }
      return;
    }

    const st = await ctx.runnerSidecar.getStatus(true);
    if (st.running || st.binaryFound) {
      const codeRes = await ctx.agentHubClient.createDeviceBindingCode(300);
      if (codeRes.ok && codeRes.bindingCode) {
        const targetGateway = codeRes.baseUrl || boundBaseUrl;
        const bindRes = await ctx.runnerSidecar.autoBindToGateway(targetGateway, codeRes.bindingCode, {
          forceRebind: true,
        });
        outcome.body.runnerBinding = {
          attempted: true,
          bound: bindRes.ok,
          alreadyBound: Boolean(bindRes.alreadyBound),
          deviceId: bindRes.deviceId ?? null,
          ...(bindRes.error ? { reason: bindRes.error } : {}),
        };
        if (bindRes.ok) {
          ctx.runnerSidecar.syncGatewayHint(targetGateway, activeAccountId || undefined);
          ctx.localRunnerDirect?.invalidateAccountCaches();
          if (bindRes.deviceId) {
            await ctx.crossDeviceBridge?.announceLocalRemoteControl(bindRes.deviceId).catch(() => { /* best effort */ });
          }
        }
      }
    }
  } catch {
    /* best-effort single-sign-on runner sync never fails login */
  }
}

export function handleAgentHubLogoutLifecycle(
  ctx: Pick<AgentHubRouteContext, 'agentHubClient' | 'runnerSidecar' | 'localRunnerDirect'>,
): void {
  ctx.agentHubClient.logout();
  ctx.localRunnerDirect?.invalidateAccountCaches();
  ctx.runnerSidecar.clearAccountBindingHint();
}
