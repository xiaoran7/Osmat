/**
 * Task board routes and the `board` agent tool (`routes-board.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BoardError, BoardService } from './board-service.js';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { executeHeadlessRun, unattendedPolicy } from './headless-run.js';
import { formatCollabIsolationError, type CollabToolRestriction } from './routes-collab.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export function createBoardService(store: OsmatHubStore, options: OsmatProductRouteOptions, dataDir: string | null): BoardService {
  const { productStore } = options;
  return new BoardService({
    createSession: (card) => productStore.createSession({ title: card.title, workspacePath: card.workspacePath, modelId: card.modelId }).sessionId,
    sessionExists: (sessionId) => productStore.getSessionEntryCount(sessionId) !== undefined,
    sessionStarted: (sessionId) => (productStore.getSessionEntryCount(sessionId) ?? 0) > 0,
    sessionState: (sessionId) => {
      const run = productStore.getActiveRun(sessionId);
      return !run ? 'idle' : run.status === 'awaiting_approval' ? 'awaiting_approval' : 'running';
    },
    resolveWorkspace: (path) => resolveStrictRegisteredWorkspace(path ?? options.workspace.rootDir, options),
    run: (card, runId, prompt) => executeHeadlessRun(store, options, {
      runId, sessionId: card.sessionId!, prompt, workspacePath: card.workspacePath, modelId: card.modelId,
      permissionPolicy: unattendedPolicy(productStore.getSessionRunSettings(card.sessionId!)?.harnessMode),
    }),
    abort: (sessionId) => { productStore.abortRun(sessionId); },
  }, dataDir);
}

export async function handleBoardRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, service: BoardService,
): Promise<boolean> {
  const match = /^\/v1\/board(?:\/cards(?:\/([\w-]+)(?:\/(move|run))?)?)?$/.exec(pathname);
  if (!match) return false;
  const [, id, action] = match;
  const onBoard = pathname === '/v1/board';
  try {
    if (onBoard && method === 'GET') { /* answered below */ }
    else if (onBoard && method === 'PATCH') service.setParallel((await readJsonBody(req)).parallel);
    else if (!onBoard && !id && method === 'POST') service.add([await readJsonBody(req)]);
    else if (id && !action && method === 'PATCH') service.update(id, await readJsonBody(req));
    else if (id && !action && method === 'DELETE') service.remove(id);
    else if (id && action === 'move' && method === 'POST') service.move(id, (await readJsonBody(req)).column);
    else if (id && action === 'run' && method === 'POST') {
      const { text } = await readJsonBody(req);
      service.run(id, typeof text === 'string' ? text : undefined);
    } else {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    sendJson(res, 200, { ok: true, board: service.get() });
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    sendJson(res, 400, { ok: false, error: 'invalid_board_request', message: err.message });
  }
  return true;
}

export function buildBoardToolsRuntime(
  service: BoardService | undefined,
  defaults: { workspacePath?: string; modelId?: string; collabRestriction?: CollabToolRestriction } = {},
): ExtraToolRuntime | null {
  if (!service) return null;
  return {
    runtimeId: 'board',
    tools: [{
      name: 'board',
      description: 'Use the user\'s task board. Columns: todo, doing, review, done. Each card runs in its own background conversation and moves to review when it stops; only the user can accept it as done. list: all cards. add: put cards in todo. update: change a card that is not running. run: start a card, or send its conversation a follow-up with text.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'update', 'run'] },
          cards: {
            type: 'array', description: 'add: the new cards.',
            items: {
              type: 'object', required: ['title'],
              properties: { title: { type: 'string' }, body: { type: 'string', description: 'Self-contained instructions and how to check the result; the run does not see this conversation.' } },
            },
          },
          id: { type: 'string', description: 'update, run: card id.' },
          title: { type: 'string', description: 'update: new title.' },
          body: { type: 'string', description: 'update: new instructions.' },
          text: { type: 'string', description: 'run: follow-up for a card that already has a conversation.' },
        },
        required: ['action'],
      },
    }],
    execute: async (call) => {
      if (call.name !== 'board') return null;
      const { action, id: rawId, cards, title, body, text } = call.input;
      const id = typeof rawId === 'string' ? rawId : '';
      try {
        if (action !== 'list' && defaults.collabRestriction) {
          throw new BoardError(formatCollabIsolationError('board', String(action), defaults.collabRestriction));
        }
        let result: Record<string, unknown>;
        if (action === 'list') result = { ...service.get() };
        else if (action === 'add') {
          if (!Array.isArray(cards)) throw new BoardError('add 需要 cards 列表。');
          result = { cards: service.add(cards.map((card) => ({ workspacePath: defaults.workspacePath, modelId: defaults.modelId, title: card?.title, body: card?.body }))) };
        } else if (action === 'update') result = { card: service.update(id, { title, body }) };
        else if (action === 'run') result = { card: service.run(id, typeof text === 'string' ? text : undefined) };
        else throw new BoardError(`不支持的操作 "${String(action)}"。`);
        return { ok: true, content: JSON.stringify({ ok: true, ...result }) };
      } catch (err) {
        if (!(err instanceof BoardError)) throw err;
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: err.message }) };
      }
    },
  };
}
