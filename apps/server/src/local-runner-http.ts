/**
 * Local-Direct Loopback HTTP Transport & CSRF Helpers (`local-runner-http.ts`).
 * - Extracted from `local-runner-readback.ts` to keep every file strictly `<= 800` lines.
 * - Provides `combineAbortSignals`, `clientAbortedHttpResult`, CSRF token parsing/fetching,
 *   and `requestLocalApiWithTokens` for loopback `osmat-runner` requests.
 * Author: Tanner
 */
import type { LocalDirectHttpResult } from './local-runner-protocol.js';

export interface LocalApiResponse {
  ok: boolean;
  status: number;
  json: unknown | null;
}

export type LocalApiRequester = (
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<LocalApiResponse>;

export function combineAbortSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export class AbortScope {
  private controller = new AbortController();

  public combine(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
  }

  public abortAndReset(): void {
    const prev = this.controller;
    this.controller = new AbortController();
    prev.abort();
  }
}

export function clientAbortedHttpResult(preSendAbort = false): LocalDirectHttpResult {
  return {
    handled: true,
    status: 499,
    body: {
      ok: false,
      local_direct: true,
      code: 'CLIENT_ABORTED',
      error: 'CLIENT_ABORTED',
      ...(preSendAbort ? { pre_send_abort: true } : {}),
      message: 'Client disconnected.',
    },
  };
}

export function parseCsrfTokenFromHtml(html: string): string | null {
  let token = '';
  const layoutMatch = /<script[^>]*id=["']app-layout-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (layoutMatch?.[1]) {
    try {
      const parsed = JSON.parse(layoutMatch[1]) as { csrfToken?: unknown };
      if (typeof parsed?.csrfToken === 'string' && parsed.csrfToken.trim()) {
        token = parsed.csrfToken.trim();
      }
    } catch {
      /* fall through to regex */
    }
  }
  if (!token) {
    const match =
      /["']?csrfToken["']?\s*[:=]\s*["']([^"']+)["']|name=["']csrf-token["']\s+content=["']([^"']+)["']/i.exec(html);
    token = (match?.[1] ?? match?.[2] ?? '').trim();
  }
  return token || null;
}

export async function fetchLocalCsrfToken(params: {
  fetchImpl: typeof fetch;
  port: number;
  localWebToken: string | null;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { fetchImpl, port, localWebToken, signal } = params;
  if (signal?.aborted) return null;
  try {
    const headers: Record<string, string> = { Accept: 'text/html' };
    if (localWebToken) headers.Authorization = `Bearer ${localWebToken}`;
    const resp = await fetchImpl(`http://127.0.0.1:${port}/`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: combineAbortSignals(2_500, signal),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined);
      return null;
    }
    const hdrToken = resp.headers.get('x-agenthub-csrf')?.trim();
    if (hdrToken && /^[a-fA-F0-9_-]{16,128}$/.test(hdrToken)) {
      return hdrToken;
    }
    const html = await resp.text();
    return parseCsrfTokenFromHtml(html);
  } catch {
    return null;
  }
}

export async function requestLocalApiWithTokens(params: {
  fetchImpl: typeof fetch;
  candidateTokens: string[];
  fetchCsrf: (port: number, localWebToken: string | null, force: boolean, signal?: AbortSignal) => Promise<string | null>;
  port: number;
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<LocalApiResponse> {
  const { fetchImpl, candidateTokens, fetchCsrf, port, method, path, body, timeoutMs, signal } = params;
  const preSendAbort = (): LocalApiResponse => ({ ok: false, status: 499, json: clientAbortedHttpResult(true).body });
  if (signal?.aborted) return preSendAbort();
  const attempts = candidateTokens.length > 0 ? candidateTokens : [null];
  for (let i = 0; i < attempts.length; i += 1) {
    if (signal?.aborted) return preSendAbort();
    const tok = attempts[i] ?? null;
    let sentHttp = false;
    const runAttempt = async (forceCsrf: boolean): Promise<Response | null> => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (tok) headers.Authorization = `Bearer ${tok}`;
      if (method === 'POST') {
        headers['Content-Type'] = 'application/json';
        headers.Origin = `http://127.0.0.1:${port}`;
        const csrf = await fetchCsrf(port, tok, forceCsrf, signal);
        if (csrf) headers['X-AgentHub-Csrf'] = csrf;
      }
      if (signal?.aborted) return null;
      sentHttp = true;
      try {
        return await fetchImpl(`http://127.0.0.1:${port}${path}`, {
          method,
          headers,
          ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
          redirect: 'manual',
          signal: combineAbortSignals(timeoutMs, signal),
        });
      } catch {
        return null;
      }
    };

    let resp = await runAttempt(false);
    if (resp && method === 'POST' && resp.status === 403 && !signal?.aborted) {
      await resp.body?.cancel().catch(() => undefined);
      sentHttp = false;
      resp = await runAttempt(true);
    }
    if (!resp) {
      if (signal?.aborted) return sentHttp ? { ok: false, status: 499, json: null } : preSendAbort();
      return { ok: false, status: 0, json: null };
    }
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => undefined);
      return { ok: false, status: resp.status, json: null };
    }
    if ((resp.status === 401 || resp.status === 403) && i < attempts.length - 1) {
      await resp.body?.cancel().catch(() => undefined);
      continue;
    }
    const text = await resp.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      parsed = null;
    }
    return { ok: resp.ok, status: resp.status, json: parsed };
  }
  return { ok: false, status: 0, json: null };
}
