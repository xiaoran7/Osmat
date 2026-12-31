/**
 * Scheduled task routes and the `schedule_manage` agent tool (`routes-schedules.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { executeHeadlessRun, unattendedPolicy } from './headless-run.js';
import { formatCollabIsolationError, type CollabToolRestriction } from './routes-collab.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import { ScheduleError } from './schedule-core.js';
import { ScheduleService } from './schedule-service.js';
import type { OsmatHubStore } from './store.js';

export function createScheduleService(store: OsmatHubStore, options: OsmatProductRouteOptions, dataDir: string | null): ScheduleService {
  const { productStore } = options;
  return new ScheduleService({
    sessionExists: (sessionId) => productStore.getSessionEntryCount(sessionId) !== undefined,
    isSessionBusy: (sessionId) => Boolean(productStore.getActiveRun(sessionId)),
    resolveWorkspace: (path) => resolveStrictRegisteredWorkspace(path, options),
    prepareSession: (task) => task.target === 'session'
      ? task.sessionId!
      : productStore.createSession({ title: task.name, workspacePath: task.workspacePath, modelId: task.modelId }).sessionId,
    run: (task, runId, sessionId) => executeHeadlessRun(store, options, {
      runId, sessionId, prompt: task.prompt,
      permissionPolicy: unattendedPolicy(productStore.getSessionRunSettings(sessionId)?.harnessMode),
      ...(task.modelId ? { modelId: task.modelId } : {}),
      ...(task.workspacePath ? { workspacePath: task.workspacePath } : {}),
    }),
    abort: (runId) => { productStore.abortRun(runId); },
  }, dataDir);
}

/** What the agent may set. A conversation, workspace or model it passes anyway is ignored: those come from the conversation it runs in. */
const TOOL_FIELDS = ['name', 'prompt', 'kind', 'schedule', 'timezone', 'target', 'timeoutMinutes', 'enabled'];

export async function handleScheduleRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, service: ScheduleService,
): Promise<boolean> {
  const match = /^\/v1\/schedules(?:\/([^/]+)(?:\/(run|runs))?)?$/.exec(pathname);
  if (!match) return false;
  const id = match[1] ? decodeURIComponent(match[1]) : undefined;
  const sub = match[2];
  try {
    if (!id && method === 'GET') sendJson(res, 200, { ok: true, tasks: service.list() });
    else if (!id && method === 'POST') sendJson(res, 201, { ok: true, task: service.create(await readJsonBody(req)) });
    else if (id && !sub && method === 'PATCH') sendJson(res, 200, { ok: true, task: service.update(id, await readJsonBody(req)) });
    else if (id && !sub && method === 'DELETE') { service.remove(id); sendJson(res, 200, { ok: true }); }
    else if (id && sub === 'runs' && method === 'GET') sendJson(res, 200, { ok: true, runs: service.history(id) });
    else if (id && sub === 'run' && method === 'POST') sendJson(res, 202, { ok: true, run: service.runNow(id) });
    else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    if (!(err instanceof ScheduleError)) throw err;
    sendJson(res, 400, { ok: false, error: 'invalid_schedule', message: err.message });
  }
  return true;
}

export function buildScheduleToolsRuntime(
  service: ScheduleService | undefined,
  sessionId: string,
  defaults: { workspacePath?: string; modelId?: string; target?: 'session'; collabRestriction?: CollabToolRestriction } = {},
): ExtraToolRuntime | null {
  if (!service) return null;
  return {
    runtimeId: 'schedule',
    tools: [{
      name: 'schedule_manage',
      description: 'Create and manage tasks that run later without the user present: one time (at), at an interval (every) or on a cron schedule. The hub must be running when a task is due.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'run', 'history'] },
          id: { type: 'string', description: 'Task id. Required except for list and create.' },
          name: { type: 'string' },
          prompt: { type: 'string', description: 'Self-contained instructions; an isolated run does not see this conversation.' },
          kind: { type: 'string', enum: ['at', 'every', 'cron'] },
          schedule: { type: 'string', description: 'at: ISO time with offset, or a delay such as 20m. every: 30m, 2h, 1d. cron: "minute hour day month weekday".' },
          timezone: { type: 'string', description: 'IANA zone for cron. Defaults to the hub zone.' },
          target: { type: 'string', enum: ['isolated', 'session'], description: 'isolated opens a new conversation per run. session continues this conversation. Default ' + (defaults.target ?? 'isolated') + '.' },
          timeoutMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
          enabled: { type: 'boolean' },
        },
        required: ['action'],
      },
    }],
    execute: async (call) => {
      if (call.name !== 'schedule_manage') return null;
      const { action, id: rawId } = call.input;
      const fields: Record<string, unknown> = Object.fromEntries(Object.entries(call.input).filter(([key]) => TOOL_FIELDS.includes(key)));
      const id = typeof rawId === 'string' ? rawId : '';
      try {
        if (action !== 'list' && action !== 'history' && defaults.collabRestriction) {
          throw new ScheduleError(formatCollabIsolationError('schedule_manage', String(action), defaults.collabRestriction));
        }
        if (action !== 'list' && action !== 'history' && service.isScheduledSession(sessionId)) {
          throw new ScheduleError('定时任务运行期间不能新建或修改定时任务。');
        }
        if (action === 'create') fields.target ??= defaults.target;
        if (typeof fields.target === 'string') fields.target = fields.target.trim();
        if (fields.target === 'session') fields.sessionId = sessionId;
        const current = action === 'update' && fields.target ? service.list().find((task) => task.id === id) : undefined;
        if (action === 'create' || (current && (current.target !== fields.target || current.sessionId !== fields.sessionId))) {
          // An empty override clears the old binding so a session run follows its conversation.
          fields.workspacePath = fields.target === 'session' ? '' : defaults.workspacePath ?? '';
          fields.modelId = fields.target === 'session' ? '' : defaults.modelId ?? '';
        }
        const result = action === 'list' ? { tasks: service.list() }
          : action === 'create' ? { task: service.create(fields) }
            : action === 'update' ? { task: service.update(id, fields) }
              : action === 'delete' ? (service.remove(id), { deleted: id })
                : action === 'run' ? { run: service.runNow(id) }
                  : action === 'history' ? { runs: service.history(id) }
                    : null;
        if (!result) throw new ScheduleError(`不支持的操作 "${String(action)}"。`);
        return { ok: true, content: JSON.stringify({ ok: true, ...result }) };
      } catch (err) {
        if (!(err instanceof ScheduleError)) throw err;
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: err.message }) };
      }
    },
  };
}
