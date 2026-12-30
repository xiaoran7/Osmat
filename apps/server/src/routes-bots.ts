/**
 * Standing assistant routes and what a run of their conversation is given (`routes-bots.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeclarativeMemoryStorePort } from '@osmat/protocol';
import { BotError, BotService } from './bot-service.js';
import { invalidatePreviewPromptCache } from './prompt-preview.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { ScheduleService } from './schedule-service.js';

export function createBotService(options: OsmatProductRouteOptions, schedules: ScheduleService, dataDir: string | null): BotService {
  const { productStore } = options;
  return new BotService({
    userMemory: { getState: () => productStore.getMemoryState(), mutate: (params) => productStore.mutateMemory(params) },
    createSession: (name, { workspacePath, ...settings }) => {
      const workspace = resolveStrictRegisteredWorkspace(workspacePath ?? options.workspace.rootDir, options);
      if (!workspace) throw new BotError('这个工作区没有登记。');
      return productStore.createSession({ title: name, workspacePath: workspace, ...settings }).sessionId;
    },
    session: (sessionId) => {
      const settings = productStore.getSessionRunSettings(sessionId);
      return settings ? { settings, running: Boolean(productStore.getActiveRun(sessionId)) } : null;
    },
    schedules: (sessionId) => schedules.list().filter((task) => task.sessionId === sessionId).map(({ id, name, enabled }) => ({ id, name, enabled })),
    retargetSchedules: (from, to) => schedules.retarget(from, to),
    refreshPrompt: (sessionId) => {
      productStore.promptCache.invalidate(sessionId);
      invalidatePreviewPromptCache(productStore.promptCache);
    },
    purgeDreamSession: (sessionId) => {
      productStore.dreams.purgeSession(sessionId);
    },
  }, dataDir);
}

/** Start instruction and memory for a run of `sessionId`; the shared ones unless the conversation belongs to an assistant. */
export function botRunContext(
  options: OsmatProductRouteOptions, sessionId: string, startInstruction: string,
): { startInstruction: string; memoryStore: DeclarativeMemoryStorePort; isBot: boolean } {
  const own = options.bots?.forSession(sessionId);
  if (!own) return { startInstruction, memoryStore: options.productStore.memoryStore, isBot: false };
  const profile = `[Assistant profile] In this conversation you are "${own.bot.name}", a standing assistant the user set up. Your MEMORY.md is yours alone and lasts across conversations; keep what you will need later there. USER.md is shared with the user's other conversations.\n\n${own.bot.persona}`;
  return { startInstruction: [profile, startInstruction].filter(Boolean).join('\n\n'), memoryStore: own.memory, isBot: true };
}

export async function handleBotRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, service: BotService,
): Promise<boolean> {
  const match = /^\/v1\/bots(?:\/([\w-]+)(?:\/(session|forget))?)?$/.exec(pathname);
  if (!match) return false;
  const [, id, action] = match;
  try {
    if (!id && method === 'GET') sendJson(res, 200, { ok: true, bots: service.list() });
    else if (!id && method === 'POST') sendJson(res, 201, { ok: true, bot: service.create(await readJsonBody(req)) });
    else if (id && !action && method === 'PATCH') sendJson(res, 200, { ok: true, bot: service.update(id, await readJsonBody(req)) });
    else if (id && !action && method === 'DELETE') { service.remove(id); sendJson(res, 200, { ok: true }); }
    else if (id && action === 'session' && method === 'POST') sendJson(res, 200, { ok: true, bot: service.restart(id, await readJsonBody(req)) });
    else if (id && action === 'forget' && method === 'POST') sendJson(res, 200, { ok: true, bot: service.forget(id, (await readJsonBody(req)).entry) });
    else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    if (!(err instanceof BotError)) throw err;
    sendJson(res, 400, { ok: false, error: 'invalid_bot_request', message: err.message });
  }
  return true;
}
