/**
 * Agent teams: member conversations that work through one shared board (`team-service.ts`).
 * The board, `@name` wake-ups and stall reminders follow Alma's swarm (MIT); independent implementation.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentTeam, TeamMember, TeamPost, TeamPostKind } from '@osmat/protocol';
import type { HeadlessRunResult } from './headless-run.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

const MAX_OPEN_TEAMS = 10;
const MAX_ENDED_TEAMS = 20;
const MAX_WORKERS = 8;
const MAX_CONCURRENT_RUNS = 4;
const MAX_POSTS = 500;
const MAX_POST_CHARS = 8_000;
const RUN_BUDGET = 60;
const TICK_MS = 2_000;
const STALL_AFTER_MS = 3 * 60_000;
const STALL_REPEAT_MS = 10 * 60_000;
const MAX_STALLS = 3;

const COORDINATOR = 'coordinator';
const RESERVED_NAMES = new Set([COORDINATOR, 'user', 'system', 'all']);
const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/;

export class TeamError extends Error {}

export interface TeamHost {
  createSession(team: AgentTeam, name: string, modelId?: string): string;
  sessionExists(sessionId: string): boolean;
  replies(sessionId: string, limit: number): string[];
  sessionState(sessionId: string): 'idle' | 'running' | 'awaiting_approval';
  /** The registered directory for `path`, or the default one without a path; null when it is not registered. */
  resolveWorkspace(path?: string): string | null;
  run(sessionId: string, runId: string, prompt: string, workspacePath: string): Promise<HeadlessRunResult>;
  /** Stops whatever the conversation is running, including a run the user started there. */
  abort(sessionId: string): void;
}

interface LiveTeam {
  lastActiveMs: number;
  lastStallMs: number;
  stalls: number;
}

export class TeamService {
  private teams: AgentTeam[] = [];
  private readonly active = new Map<string, { runId: string; teamId: string }>();
  private readonly live = new Map<string, LiveTeam>();
  private readonly budgetGeneration = new Map<string, number>();
  private readonly filePath: string | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly host: TeamHost, dataDir: string | null, private readonly now: () => number = Date.now) {
    this.filePath = dataDir ? join(dataDir, 'teams.json') : null;
    if (this.filePath && existsSync(this.filePath)) this.load(this.filePath);
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
  }

  list(): AgentTeam[] {
    return this.teams.map((team) => this.view(team)).reverse();
  }

  get(id: string): AgentTeam {
    return this.view(this.require(id));
  }

  /** The open team this conversation belongs to, with its member record. */
  membership(sessionId: string): { team: AgentTeam; member: TeamMember } | null {
    for (const team of this.teams) {
      if (team.status === 'ended') continue;
      const member = team.members.find((item) => item.sessionId === sessionId);
      if (member) return { team, member };
    }
    return null;
  }

  create(sessionId: string, input: { title: string; workspacePath?: string; leadOnly?: boolean }): AgentTeam {
    if (this.membership(sessionId)) throw new TeamError('这个会话已经在一个团队里。');
    if (this.teams.filter((team) => team.status !== 'ended').length >= MAX_OPEN_TEAMS) throw new TeamError(`最多同时保留 ${MAX_OPEN_TEAMS} 个团队，请先结束不用的团队。`);
    const title = input.title.trim().slice(0, 80);
    if (!title) throw new TeamError('团队需要一个目标标题。');
    const workspacePath = this.host.resolveWorkspace(input.workspacePath);
    if (!workspacePath) throw new TeamError('这个会话的工作区没有登记，无法建立团队。');
    const stamp = this.stamp();
    const team: AgentTeam = {
      id: `team_${randomUUID().slice(0, 8)}`, title, workspacePath, status: 'active', leadOnly: input.leadOnly === true,
      members: [{ name: COORDINATOR, role: 'coordinator', sessionId, task: title, state: 'idle', seenSeq: 0 }],
      posts: [], runsLeft: RUN_BUDGET, createdAt: stamp, updatedAt: stamp,
    };
    this.teams.push(team);
    this.save();
    return this.view(team);
  }

  spawn(teamId: string, input: { name: string; task: string; modelId?: string }): TeamMember {
    const team = this.requireActive(teamId);
    const name = input.name.trim().toLowerCase();
    if (!NAME_PATTERN.test(name) || RESERVED_NAMES.has(name)) throw new TeamError('成员名须为 1 到 24 位小写字母、数字、- 或 _，以字母开头，且不能是保留名。');
    if (team.members.some((member) => member.name === name)) throw new TeamError(`成员 "${name}" 已存在，用 @${name} 留言继续派活。`);
    if (team.members.length > MAX_WORKERS) throw new TeamError(`每个团队最多 ${MAX_WORKERS} 个成员。`);
    const task = this.text(input.task);
    const modelId = input.modelId?.trim() || undefined;
    const member: TeamMember = {
      name, role: 'worker', sessionId: this.host.createSession(team, name, modelId), task, modelId, state: 'idle', seenSeq: this.lastSeq(team),
    };
    team.members.push(member);
    this.append(team, COORDINATOR, task, [name], 'message');
    this.commit();
    return { ...member };
  }

  post(teamId: string, from: string, raw: string): TeamPost {
    const team = this.requireOpen(teamId);
    const text = this.text(raw);
    const mentions = this.mentions(team, text).filter((name) => name !== from);
    const done = from !== 'user' && /^\s*\[done\]/i.test(text);
    // Reports and unaddressed notes would otherwise reach nobody.
    const to = (done || mentions.length === 0) && from !== COORDINATOR ? [...new Set([...mentions, COORDINATOR])] : mentions;
    const post = this.append(team, from, text, to, done ? 'done' : 'message');
    const author = team.members.find((member) => member.name === from);
    if (author && done && author.state !== 'stopped') author.state = 'done';
    if (from === 'user') this.live.delete(team.id);
    this.commit();
    return { ...post, to: [...post.to] };
  }

  /** Posts after `after`; the caller's cursor moves so it is not woken for what it has read. */
  read(teamId: string, name: string, after: number): TeamPost[] {
    const team = this.require(teamId);
    const member = team.members.find((item) => item.name === name);
    if (member) member.seenSeq = this.lastSeq(team);
    this.save();
    return team.posts.filter((post) => post.seq > after).map((post) => ({ ...post, to: [...post.to] }));
  }

  stopMember(teamId: string, rawName: string): void {
    const team = this.requireOpen(teamId);
    const member = this.memberNamed(team, rawName);
    member.state = 'stopped';
    this.host.abort(member.sessionId);
    this.append(team, 'system', `${member.name} 已停止。`, [], 'message');
    this.commit();
  }

  /** Takes effect from the coordinator's next run. */
  setLeadOnly(teamId: string, leadOnly: boolean): void {
    this.requireOpen(teamId).leadOnly = leadOnly;
    this.save();
  }

  /** The member's latest replies, oldest first; the conversation itself stays where it is. */
  replies(teamId: string, rawName: string, limit: number): string[] {
    const member = this.memberNamed(this.require(teamId), rawName);
    return this.host.replies(member.sessionId, limit);
  }

  private memberNamed(team: AgentTeam, rawName: string): TeamMember {
    const member = team.members.find((item) => item.name === rawName.trim().replace(/^@/, '').toLowerCase());
    if (!member || member.role === 'coordinator') throw new TeamError('找不到这个成员。');
    return member;
  }

  resume(teamId: string): AgentTeam {
    const team = this.requireOpen(teamId);
    team.status = 'active';
    team.runsLeft = RUN_BUDGET;
    this.budgetGeneration.set(team.id, (this.budgetGeneration.get(team.id) ?? 0) + 1);
    this.live.delete(team.id);
    this.commit();
    return this.view(team);
  }

  end(teamId: string): void {
    this.close(this.requireOpen(teamId));
    this.commit();
  }

  private close(team: AgentTeam): void {
    team.status = 'ended';
    for (const member of team.members) {
      if (member.state === 'running') member.state = 'idle';
      if (member.role === 'worker') this.host.abort(member.sessionId);
    }
    this.live.delete(team.id);
    this.budgetGeneration.delete(team.id);
    // Keep closing order without mutating the array a tick may still be iterating.
    this.teams = [...this.teams.filter((item) => item !== team), team];
    const ended = this.teams.filter((item) => item.status === 'ended');
    for (const old of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_TEAMS))) this.teams.splice(this.teams.indexOf(old), 1);
  }

  tick(): void {
    if (this.disposed) return;
    for (const team of this.teams) {
      if (team.status !== 'active') continue;
      for (const member of team.members) this.wake(team, member);
      if (team.status === 'active') this.checkStall(team);
    }
  }

  private wake(team: AgentTeam, member: TeamMember): void {
    if (team.status !== 'active' || member.state === 'stopped') return;
    const unread = team.posts.filter((post) => post.seq > member.seenSeq && post.from !== member.name);
    if (!unread.some((post) => post.to.includes(member.name))) return;
    if (this.active.size >= MAX_CONCURRENT_RUNS || this.active.has(member.sessionId) || this.host.sessionState(member.sessionId) !== 'idle') return;
    if (!this.host.sessionExists(member.sessionId)) {
      member.state = 'stopped';
      this.append(team, 'system', `${member.name} 的会话已被删除，${member.role === 'worker' ? '成员已停止' : '团队已结束'}。`, member.role === 'worker' ? [COORDINATOR] : [], 'error');
      if (member.role === 'coordinator') this.close(team);
      this.saveInBackground();
      return;
    }
    if (team.runsLeft <= 0) {
      team.status = 'paused';
      this.append(team, 'system', `已自动运行 ${RUN_BUDGET} 次，团队已暂停，等待用户继续。`, [], 'message');
      this.saveInBackground();
      return;
    }
    team.runsLeft -= 1;
    const generation = this.budgetGeneration.get(team.id) ?? 0;
    const firstRun = member.role === 'worker' && !member.briefed;
    const previous = { state: member.state, seenSeq: member.seenSeq, briefed: member.briefed };
    member.briefed = true;
    member.seenSeq = this.lastSeq(team);
    member.state = 'running';
    if (!this.saveInBackground()) {
      team.runsLeft += 1;
      Object.assign(member, previous);
      return;
    }
    const run = { runId: `team_${randomUUID().replace(/-/g, '').slice(0, 12)}`, teamId: team.id };
    this.active.set(member.sessionId, run);
    void this.execute(team, member, run.runId, this.wakePrompt(team, member, unread, firstRun), () => {
      member.seenSeq = previous.seenSeq;
      if (firstRun) member.briefed = false;
      if ((this.budgetGeneration.get(team.id) ?? 0) === generation) {
        team.runsLeft = Math.min(RUN_BUDGET, team.runsLeft + 1);
      }
    });
  }

  private async execute(team: AgentTeam, member: TeamMember, runId: string, prompt: string, redeliver: () => void): Promise<void> {
    const before = this.lastSeq(team);
    let result: HeadlessRunResult;
    try {
      result = await this.host.run(member.sessionId, runId, prompt, team.workspacePath);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (this.disposed) return;
    this.active.delete(member.sessionId);
    this.touch(team);
    // A stop or an ended team already settled this member; its aborted run is not news.
    if (this.stateOf(member) !== 'stopped' && team.status !== 'ended') {
      if (result.superseded) {
        const state = this.stateOf(member);
        const posted = team.posts.some((post) => post.seq > before && post.from === member.name);
        if (state === 'running') member.state = 'idle';
        // Redeliver only when the superseded run made no board progress and has not completed.
        if (state === 'running' && !posted) redeliver();
      } else if (!result.ok) {
        member.state = 'failed';
        this.append(team, 'system', `${member.name} 运行失败：${result.error ?? '未知错误'}`, member.role === 'worker' ? [COORDINATOR] : [], 'error');
      } else if (this.stateOf(member) === 'running') {
        member.state = 'idle';
        // `to` also holds the coordinator for unaddressed notes, so an explicit mention of it is read from the text.
        const reported = team.posts.some((post) => post.seq > before && post.from === member.name
          && (post.kind === 'done' || post.to.some((name) => name !== COORDINATOR) || this.mentions(team, post.text).includes(COORDINATOR)));
        if (member.role === 'worker' && !reported) this.append(team, 'system', `${member.name}: ${(result.reply ?? '运行结束，没有留下回复。').slice(0, MAX_POST_CHARS)}`, [COORDINATOR], 'result');
      }
    }
    this.saveInBackground();
    this.tick();
  }

  private stateOf(member: TeamMember): TeamMember['state'] {
    return member.state;
  }

  private checkStall(team: AgentTeam): void {
    const now = this.now();
    const live = this.live.get(team.id) ?? this.touch(team);
    const workers = team.members.filter((member) => member.role === 'worker');
    const open = workers.filter((member) => member.state !== 'done' && member.state !== 'stopped');
    if (team.members.some((member) => this.host.sessionState(member.sessionId) !== 'idle')) {
      live.lastActiveMs = now;
      return;
    }
    if (open.length === 0 || live.stalls >= MAX_STALLS || now - live.lastActiveMs < STALL_AFTER_MS || now - live.lastStallMs < STALL_REPEAT_MS) return;
    live.stalls += 1;
    live.lastStallMs = now;
    this.append(team, 'system', `超过 ${STALL_AFTER_MS / 60_000} 分钟没有成员在运行，还没报完成的有：${open.map((member) => member.name).join('、')}。请继续派活、停止成员，或结束团队并向用户汇报。`, [COORDINATOR], 'stall');
    this.saveInBackground();
  }

  private wakePrompt(team: AgentTeam, member: TeamMember, unread: TeamPost[], firstRun: boolean): string {
    const lines = unread.map((post) => `#${post.seq} ${post.from}: ${post.text}`).join('\n\n');
    const roster = team.members.filter((item) => item.name !== member.name && item.state !== 'stopped').map((item) => `@${item.name}`).join(' ');
    const intro = firstRun
      ? `[Team "${team.title}"] You are "${member.name}", a member of an agent team that shares this workspace. Other members: ${roster}. Use the \`team\` tool to post to the board (@name wakes that member) and to read it. Edit only files your task covers. When your task is finished, post a message starting with [done] that says what changed and how you checked it. If you are blocked, post what you need to @coordinator.`
      : `[Team "${team.title}"] New board messages for "${member.name}". Other members: ${roster}.`;
    return `${intro}\n\n${lines}`;
  }

  private mentions(team: AgentTeam, text: string): string[] {
    const names = new Set([...text.matchAll(/(?:^|[^\w@.])@([a-z][a-z0-9_-]*)/gi)].map((match) => match[1]!.toLowerCase()));
    return team.members.filter((member) => member.state !== 'stopped' && (names.has(member.name) || names.has('all'))).map((member) => member.name);
  }

  private append(team: AgentTeam, from: string, text: string, to: string[], kind: TeamPostKind): TeamPost {
    const post: TeamPost = { seq: this.lastSeq(team) + 1, from, text, to, kind, time: this.stamp() };
    team.posts.push(post);
    if (team.posts.length > MAX_POSTS) team.posts.splice(0, team.posts.length - MAX_POSTS);
    team.updatedAt = post.time;
    return post;
  }

  private touch(team: AgentTeam): LiveTeam {
    const live = this.live.get(team.id) ?? { lastActiveMs: 0, lastStallMs: 0, stalls: 0 };
    live.lastActiveMs = this.now();
    this.live.set(team.id, live);
    return live;
  }

  private view(team: AgentTeam): AgentTeam {
    return {
      ...team,
      posts: team.posts.map((post) => ({ ...post, to: [...post.to] })),
      members: team.members.map((member) => {
        const state = member.state === 'stopped' || team.status === 'ended' ? 'idle' : this.host.sessionState(member.sessionId);
        return { ...member, state: state === 'idle' ? member.state : state };
      }),
    };
  }

  private lastSeq(team: AgentTeam): number {
    return team.posts.at(-1)?.seq ?? 0;
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  private text(raw: string): string {
    const text = raw.trim();
    if (!text || text.length > MAX_POST_CHARS) throw new TeamError(`内容须为 1 到 ${MAX_POST_CHARS} 字。`);
    return text;
  }

  private require(id: string): AgentTeam {
    const team = this.teams.find((item) => item.id === id);
    if (!team) throw new TeamError('找不到这个团队。');
    return team;
  }

  private requireOpen(id: string): AgentTeam {
    const team = this.require(id);
    if (team.status === 'ended') throw new TeamError('这个团队已经结束。');
    return team;
  }

  private requireActive(id: string): AgentTeam {
    const team = this.requireOpen(id);
    if (team.status === 'paused') throw new TeamError('团队已暂停，等待用户继续。');
    return team;
  }

  private commit(): void {
    this.save();
    this.tick();
  }

  private load(filePath: string): void {
    try {
      const saved = JSON.parse(readFileSync(filePath, 'utf8')) as { teams: AgentTeam[] };
      if (!Array.isArray(saved.teams)) throw new Error('unexpected shape');
      this.teams = saved.teams;
      for (const team of this.teams) {
        for (const member of team.members) {
          if (member.state !== 'running') continue;
          member.state = 'failed';
          if (team.status !== 'ended') this.append(team, 'system', `${member.name} 的运行因服务停止而中断，结果未确认。`, member.role === 'worker' ? [COORDINATOR] : [], 'error');
        }
      }
    } catch (err) {
      const backup = `${filePath}.corrupt-${this.now()}`;
      renameSync(filePath, backup);
      console.error(`[osmat-hub] teams.json is unreadable and was moved to ${backup}`, err);
    }
  }

  /** Timer and run callbacks have no caller to report to; a full disk must not take the hub down. */
  private saveInBackground(): boolean {
    try {
      this.save();
      return true;
    } catch (err) {
      console.error('[osmat-hub] teams.json could not be saved', err);
      return false;
    }
  }

  private save(): void {
    if (this.filePath) writeAtomicUtf8Sync(this.filePath, `${JSON.stringify({ teams: this.teams }, null, 2)}\n`);
  }
}
