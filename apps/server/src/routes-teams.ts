/**
 * Agent team routes and the `team` agent tool (`routes-teams.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { executeHeadlessRun, unattendedPolicy } from './headless-run.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';
import { TeamError, TeamService } from './team-service.js';

export function createTeamService(store: OsmatHubStore, options: OsmatProductRouteOptions, dataDir: string | null): TeamService {
  const { productStore } = options;
  return new TeamService({
    createSession: (team, name, modelId) => {
      const lead = productStore.getSession(team.members[0]!.sessionId);
      return productStore.createSession({
        title: `${team.title} · ${name}`, workspacePath: team.workspacePath,
        modelId: modelId ?? lead?.modelId, harnessMode: lead?.harnessMode, strengthProfile: lead?.strengthProfile,
      }).sessionId;
    },
    sessionExists: (sessionId) => Boolean(productStore.getSession(sessionId)),
    sessionState: (sessionId) => {
      const run = productStore.getActiveRun(sessionId);
      return !run ? 'idle' : run.status === 'awaiting_approval' ? 'awaiting_approval' : 'running';
    },
    resolveWorkspace: (path) => resolveStrictRegisteredWorkspace(path?.trim() || options.workspace.rootDir, options),
    run: (sessionId, runId, prompt, workspacePath) => executeHeadlessRun(store, options, {
      runId, sessionId, prompt, workspacePath, permissionPolicy: unattendedPolicy(productStore.getSession(sessionId)?.harnessMode),
    }),
    abort: (sessionId) => { productStore.abortRun(sessionId); },
  }, dataDir);
}

export async function handleTeamRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, service: TeamService,
): Promise<boolean> {
  const match = /^\/v1\/teams(?:\/([\w-]+)(?:\/(posts|resume|end|members\/([\w-]+)\/stop))?)?$/.exec(pathname);
  if (!match) return false;
  const [, id, action, name] = match;
  try {
    if (!id && method === 'GET') sendJson(res, 200, { ok: true, teams: service.list() });
    else if (id && !action && method === 'GET') sendJson(res, 200, { ok: true, team: service.get(id) });
    else if (id && action && method === 'POST') {
      if (action === 'posts') {
        const { text } = await readJsonBody(req);
        service.post(id, 'user', typeof text === 'string' ? text : '');
      } else if (action === 'resume') service.resume(id);
      else if (action === 'end') service.end(id);
      else service.stopMember(id, name!);
      sendJson(res, 200, { ok: true, team: service.get(id) });
    } else sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    if (!(err instanceof TeamError)) throw err;
    sendJson(res, 400, { ok: false, error: 'invalid_team_request', message: err.message });
  }
  return true;
}

export function buildTeamToolsRuntime(
  service: TeamService | undefined, sessionId: string, defaults: { workspacePath?: string } = {},
): ExtraToolRuntime | null {
  if (!service) return null;
  const joined = service.membership(sessionId);
  return {
    runtimeId: 'team',
    tools: [{
      name: 'team',
      description: 'Work with other agents that keep their own conversations and share one message board. start: form a team with this conversation as coordinator. spawn: add a member and give it a task; it runs in the background and its report wakes you. post: write to the board; @name wakes a member, @all wakes everyone, a message starting with [done] reports finished work. read: board messages and member states. stop: stop one member. end: close the team. Do not poll with read; end your turn and you are woken by reports. For a single self-contained lookup use delegate_subagent instead.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'spawn', 'post', 'read', 'stop', 'end'] },
          title: { type: 'string', description: 'start: the shared goal in one line.' },
          name: { type: 'string', description: 'spawn, stop: member name such as tests or api.' },
          task: { type: 'string', description: 'spawn: self-contained task with the files it may edit and how to check it. The member does not see this conversation.' },
          modelId: { type: 'string', description: 'spawn: model for this member. Defaults to the coordinator model.' },
          text: { type: 'string', description: 'post: message text.' },
          after: { type: 'integer', minimum: 0, description: 'read: only messages after this number.' },
        },
        required: ['action'],
      },
    }],
    execute: async (call) => {
      if (call.name !== 'team') return null;
      const input = call.input;
      const text = (key: string): string => (typeof input[key] === 'string' ? input[key] as string : '');
      const current = service.membership(sessionId) ?? joined;
      const member = () => {
        if (!current) throw new TeamError('这个会话还没有团队，先用 start 建立。');
        return current;
      };
      const coordinator = () => {
        const own = member();
        if (own.member.role !== 'coordinator') throw new TeamError('只有 coordinator 能增减成员或结束团队。');
        return own.team.id;
      };
      try {
        let result: Record<string, unknown>;
        switch (input.action) {
          case 'start': result = { teamId: service.create(sessionId, { title: text('title'), workspacePath: defaults.workspacePath }).id }; break;
          case 'spawn': result = { member: service.spawn(coordinator(), { name: text('name'), task: text('task'), modelId: text('modelId') }) }; break;
          case 'post': {
            const own = member();
            const post = service.post(own.team.id, own.member.name, text('text'));
            result = { seq: post.seq, woke: post.to };
            break;
          }
          case 'read': {
            const own = member();
            const after = typeof input.after === 'number' ? input.after : own.member.seenSeq;
            const posts = service.read(own.team.id, own.member.name, after);
            const { status, runsLeft, members } = service.get(own.team.id);
            result = { status, runsLeft, members: members.map(({ name, role, state }) => ({ name, role, state })), posts };
            break;
          }
          case 'stop': service.stopMember(coordinator(), text('name')); result = {}; break;
          case 'end': service.end(coordinator()); result = {}; break;
          default: throw new TeamError(`不支持的操作 "${String(input.action)}"。`);
        }
        return { ok: true, content: JSON.stringify({ ok: true, ...result }) };
      } catch (err) {
        if (!(err instanceof TeamError)) throw err;
        return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: err.message }) };
      }
    },
  };
}
