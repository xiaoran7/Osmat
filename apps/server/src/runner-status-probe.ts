/**
 * Strict local runner `/api/status` HTTP probe & payload validator (`runner-status-probe.ts`).
 * - Accepts HTTP 200 only when `Content-Type` is `application/json` and the JSON payload carries
 *   known `osmat-runner` / `agenthub-runner` status markers.
 * - Accepts HTTP 401/403 only when `Content-Type` is `application/json` and the body matches
 *   the runner auth contract (`{"error":"unauthorized"}` or `{"error":"csrf_required"}`).
 * - Flags any other HTTP response on the configured port as `portOccupiedByOther: true`.
 * Author: Tanner
 */

export interface LocalStatusProbe {
  reachable: boolean;
  portOccupiedByOther: boolean;
  remoteConnected: boolean | null;
  remoteTransport: string | null;
  remoteEndpoint: string | null;
  hostGeneration: string | null;
}

const EMPTY_PROBE: LocalStatusProbe = {
  reachable: false,
  portOccupiedByOther: false,
  remoteConnected: null,
  remoteTransport: null,
  remoteEndpoint: null,
  hostGeneration: null,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isJsonContentType(headers: Headers | undefined): boolean {
  const ct = headers?.get('content-type')?.toLowerCase() ?? '';
  return ct.includes('application/json');
}

function isRunnerStatusPayload(raw: Record<string, unknown>, body: Record<string, unknown>): boolean {
  return (
    raw.type === 'status' ||
    body.type === 'status' ||
    typeof body.host_generation === 'string' ||
    typeof body.remote_connected === 'boolean' ||
    typeof body.remote_enabled === 'boolean' ||
    Array.isArray(body.workspaces) ||
    typeof body.ok === 'boolean' ||
    typeof raw.ok === 'boolean'
  );
}

function isRunnerAuthErrorPayload(raw: Record<string, unknown>): boolean {
  return raw.error === 'unauthorized' || raw.error === 'csrf_required';
}

async function readJsonObject(res: Response): Promise<Record<string, unknown> | null> {
  if (!isJsonContentType(res.headers) || typeof res.text !== 'function') {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const parsed = JSON.parse(await res.text()) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function probeLocalRunnerStatus(
  port: number,
  tokens: readonly string[],
  fetchImpl: typeof fetch,
  timeoutMs = 4_000,
): Promise<LocalStatusProbe> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const attempts: Array<string | null> = tokens.length > 0 ? [...tokens] : [null];
    let res: Response | null = null;
    for (let i = 0; i < attempts.length; i += 1) {
      const tok = attempts[i];
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (tok) headers.Authorization = `Bearer ${tok}`;
      res = await fetchImpl(`http://127.0.0.1:${port}/api/status`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: ac.signal,
      });
      if (res.status === 200 || (res.status !== 401 && res.status !== 403)) break;
      if (i < attempts.length - 1) await res.body?.cancel().catch(() => undefined);
    }
    if (!res) return { ...EMPTY_PROBE };

    if (res.status === 200) {
      const raw = await readJsonObject(res);
      if (!raw) return { ...EMPTY_PROBE, portOccupiedByOther: true };
      const body = isPlainObject(raw.result) ? raw.result : raw;
      if (!isRunnerStatusPayload(raw, body)) {
        return { ...EMPTY_PROBE, portOccupiedByOther: true };
      }
      return {
        reachable: true,
        portOccupiedByOther: false,
        remoteConnected: typeof body.remote_connected === 'boolean' ? body.remote_connected : null,
        remoteTransport:
          typeof body.remote_transport === 'string' && body.remote_transport.trim()
            ? body.remote_transport.trim()
            : null,
        remoteEndpoint:
          typeof body.remote_endpoint === 'string' && body.remote_endpoint.trim()
            ? body.remote_endpoint.trim()
            : null,
        hostGeneration:
          typeof body.host_generation === 'string' && body.host_generation.trim()
            ? body.host_generation.trim()
            : null,
      };
    }

    if (res.status === 401 || res.status === 403) {
      const raw = await readJsonObject(res);
      if (raw && isRunnerAuthErrorPayload(raw)) {
        return { ...EMPTY_PROBE, reachable: true };
      }
      return { ...EMPTY_PROBE, portOccupiedByOther: true };
    }

    await res.body?.cancel().catch(() => undefined);
    return { ...EMPTY_PROBE, portOccupiedByOther: true };
  } catch {
    return { ...EMPTY_PROBE };
  } finally {
    clearTimeout(timer);
  }
}
