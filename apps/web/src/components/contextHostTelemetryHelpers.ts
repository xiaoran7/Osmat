/**
 * Pure formatting and target-resolution helpers for `ContextHostTelemetryCard` (`contextHostTelemetryHelpers.ts`).
 * Author: Tanner
 */
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { buildDeviceDisambiguatorMap } from '../lib/agenthubRunnerLabels';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import type { ActiveDeviceDetailTarget } from '../state/useRemoteDesktopStore';

export function toNullablePct(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, Math.round(value)))
    : null;
}

export function meterTone(pct: number | null): 'ok' | 'warn' | 'danger' | 'unknown' {
  if (pct === null) return 'unknown';
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'ok';
}

export function formatCompactPower(snap: DeviceSystemSnapshot | null, isEn: boolean): string | null {
  if (!snap?.power) return null;
  const { source, batteryPct, charging } = snap.power;
  const hasBatteryPct = typeof batteryPct === 'number' && Number.isFinite(batteryPct);
  if (source === 'ac') {
    if (hasBatteryPct && batteryPct < 100 && charging) {
      return isEn ? `Charging ${batteryPct}%` : `充电 ${batteryPct}%`;
    }
    return isEn ? 'AC Power' : '已接电源';
  }
  if (source === 'battery') {
    return hasBatteryPct ? `${batteryPct}%` : (isEn ? 'Battery' : '电池');
  }
  return null;
}

export function resolveHostTelemetryOnline(
  target: Pick<ActiveDeviceDetailTarget, 'online' | 'isLocalHost'> | null | undefined,
  snapshot: DeviceSystemSnapshot | null,
  freshness: { stale: boolean; hasError?: boolean },
): boolean {
  return Boolean(
    target?.online ||
      (target?.isLocalHost && snapshot !== null && !freshness.stale && !freshness.hasError),
  );
}

export function formatCompactActivity(snap: DeviceSystemSnapshot | null, online: boolean, isEn: boolean): string {
  if (!online) return isEn ? 'Offline' : '离线';
  if (!snap) return isEn ? 'Online' : '在线';
  if (snap.activityState === 'active') return isEn ? 'Active' : '使用中';
  if (snap.activityState === 'idle') {
    if (typeof snap.idleSeconds === 'number' && Number.isFinite(snap.idleSeconds) && snap.idleSeconds >= 0) {
      const mins = Math.max(1, Math.floor(snap.idleSeconds / 60));
      return isEn ? `Idle ${mins}m` : `空闲 ${mins}m`;
    }
    return isEn ? 'Idle' : '空闲';
  }
  return isEn ? 'Online' : '在线';
}

export function shortCpuLabel(model: string, cores: number | null, isEn: boolean): string {
  const clean = model
    .replace(/\(R\)|\(TM\)|CPU|Processor|with Radeon Graphics|@.*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const hasCores = typeof cores === 'number' && Number.isFinite(cores) && cores >= 1;
  const coreText = hasCores ? (isEn ? `${Math.round(cores)}T` : `${Math.round(cores)} 线程`) : '';
  if (!clean) return coreText;
  const shortModel = clean.length > 26 ? `${clean.slice(0, 26).trim()}…` : clean;
  return coreText ? `${shortModel} · ${coreText}` : shortModel;
}

export type LocalRunnerReadiness = 'ready' | 'bound_unknown' | 'local_only' | 'standby';

export function resolveLocalRunnerReadiness(
  runner: { running?: boolean; boundGateway?: string | null; remoteConnected?: boolean | null } | null | undefined,
): LocalRunnerReadiness {
  if (!runner?.running) return 'standby';
  if (!runner.boundGateway?.trim() || runner.remoteConnected === false) return 'local_only';
  if (runner.remoteConnected === true) return 'ready';
  return 'bound_unknown';
}

export function resolveLocalRunnerReadinessDisplay(
  readiness: LocalRunnerReadiness | null,
  isEn: boolean,
): { dotClass: '' | 'online' | 'warn'; label: string } {
  if (readiness === 'ready') {
    return {
      dotClass: 'online',
      label: isEn ? 'osmat-runner live · ready for phone' : 'osmat-runner 运行中 · 供手机直连',
    };
  }
  if (readiness === 'bound_unknown') {
    return {
      dotClass: 'warn',
      label: isEn ? 'osmat-runner bound · remote status unknown' : 'osmat-runner 已绑定 · 远端状态未知',
    };
  }
  if (readiness === 'local_only') {
    return {
      dotClass: 'warn',
      label: isEn ? 'osmat-runner local · gateway offline' : 'osmat-runner 本地运行 · 未连网关',
    };
  }
  if (readiness === 'standby') {
    return {
      dotClass: '',
      label: isEn ? 'osmat-runner standby' : 'osmat-runner 待启动 · 点击管理',
    };
  }
  return {
    dotClass: '',
    label: isEn ? 'Manage osmat-runner' : '本机执行器 (osmat-runner)',
  };
}

export function buildHostTelemetryTargets(params: {
  canQueryLocalHost: boolean;
  isEn: boolean;
  localHostname?: string;
  localRunnerId?: string;
  runners: ReadonlyArray<{ id: string; deviceName?: string; online: boolean; localDirect?: boolean }>;
  sessions: ReadonlyArray<{ runnerId: string; online: boolean; executionState: string }>;
}): ActiveDeviceDetailTarget[] {
  const { canQueryLocalHost, isEn, localHostname, localRunnerId, runners, sessions } = params;
  const list: ActiveDeviceDetailTarget[] = [];
  const cleanLocalRunnerId = (localRunnerId ?? '').trim();
  const matchedLocalRunner = canQueryLocalHost
    ? runners.find((r) => r.localDirect === true) ??
      (cleanLocalRunnerId ? runners.find((r) => r.id === cleanLocalRunnerId) : null) ??
      null
    : null;

  if (canQueryLocalHost) {
    const runningLocal = matchedLocalRunner
      ? sessions.filter(
          (session) => session.runnerId === matchedLocalRunner.id && isRemoteSessionRunning(session),
        ).length
      : 0;
    if (matchedLocalRunner) {
      list.push({
        deviceKey: matchedLocalRunner.id,
        deviceName: matchedLocalRunner.deviceName || localHostname?.trim() || (isEn ? 'This PC' : '本机电脑'),
        runnerId: matchedLocalRunner.id,
        isLocalHost: true,
        online: matchedLocalRunner.online,
        runningTaskCount: runningLocal,
      });
    } else {
      list.push({
        deviceKey: 'local-host',
        deviceName: localHostname?.trim() || (isEn ? 'This PC' : '本机电脑'),
        isLocalHost: true,
        online: true,
        runningTaskCount: runningLocal,
      });
    }
  }

  for (const r of runners) {
    if (matchedLocalRunner && r.id === matchedLocalRunner.id) continue;
    const runningCount = sessions.filter(
      (session) => session.runnerId === r.id && isRemoteSessionRunning(session),
    ).length;
    list.push({
      deviceKey: r.id,
      deviceName: r.deviceName || r.id,
      runnerId: r.id,
      online: r.online,
      runningTaskCount: runningCount,
    });
  }

  const disambiguators = buildDeviceDisambiguatorMap(
    list.map((item) => ({ id: item.runnerId ?? item.deviceKey, name: item.deviceName, isLocalHost: item.isLocalHost })),
    isEn,
  );
  for (const item of list) {
    const disambiguator = disambiguators.get(item.runnerId ?? item.deviceKey);
    if (disambiguator) item.disambiguator = disambiguator;
  }
  return list;
}

export function resolveEffectiveHostTelemetryTarget(params: {
  targets: ReadonlyArray<ActiveDeviceDetailTarget>;
  selectedKey: string;
  activeRunnerId: string | null;
  canQueryLocalHost: boolean;
}): ActiveDeviceDetailTarget | null {
  const { targets, selectedKey, activeRunnerId, canQueryLocalHost } = params;
  if (targets.length === 0) return null;
  if (selectedKey) {
    const found =
      selectedKey === 'local-host'
        ? targets.find((item) => item.isLocalHost)
        : targets.find((item) => item.deviceKey === selectedKey || item.runnerId === selectedKey);
    if (found) return found;
  }
  if (activeRunnerId) {
    const active = targets.find((item) => item.runnerId === activeRunnerId);
    if (active) return active;
  }
  if (canQueryLocalHost) {
    const local = targets.find((item) => item.isLocalHost);
    if (local) return local;
  }
  return targets.find((item) => item.online) ?? targets[0] ?? null;
}
