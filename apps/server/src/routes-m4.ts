/**
 * Osmat M4 Routes — Honest Not-Implemented Boundaries (`routes-m4.ts`).
 * Per AGENTS.md zero-mock discipline, offline scenario simulation and in-memory PassThrough
 * relay stubs have been retired; these endpoints return explicit `501 NOT_IMPLEMENTED`
 * pointing to `TODO.md` until backed by real device traces and external AgentHub Gateway.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export interface OsmatM4RouteOptions {
  workspaceRoot: string;
}

export async function handleOsmatM4Route(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  _store: OsmatHubStore,
  _options: OsmatM4RouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;

  if (req.method === 'POST' && pathname === '/v1/mobile/closed-loop') {
    sendJson(res, 501, {
      ok: false,
      error: 'NOT_IMPLEMENTED',
      code: 'MOBILE_CLOSED_LOOP_NOT_IMPLEMENTED',
      message: 'Real-device trace recording & skill induction closed-loop is not implemented yet. See TODO.md #5.',
      todoRef: 'TODO.md#5',
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/mobile/verify-migration') {
    sendJson(res, 501, {
      ok: false,
      error: 'NOT_IMPLEMENTED',
      code: 'MIGRATION_VERIFY_NOT_IMPLEMENTED',
      message: 'Real-device signed migration handoff verification is not implemented on server yet. See TODO.md #5.',
      todoRef: 'TODO.md#5',
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/agenthub/relay-handoff') {
    sendJson(res, 501, {
      ok: false,
      error: 'NOT_IMPLEMENTED',
      code: 'USE_REAL_AGENTHUB_GATEWAY',
      message: 'In-memory PassThrough relay stub has been retired. Connect directly to a real AgentHub Gateway via /v1/agenthub/* or /v3/remote/*.',
      todoRef: 'TODO.md#2',
    });
    return true;
  }

  return false;
}
