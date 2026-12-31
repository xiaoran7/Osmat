/**
 * Persistent scheduled tasks for the local hub (`schedule-service.ts`).
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { ScheduledTask, ScheduleKind, ScheduleRunRecord } from '@osmat/protocol';
import type { HeadlessRunResult } from './headless-run.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import { nextRun, normalizeSchedule, ScheduleError } from './schedule-core.js';

const MAX_TASKS = 100;
const MAX_RUNS_PER_TASK = 20;
const MAX_CONCURRENT_RUNS = 3;
const MAX_PROMPT_CHARS = 20_000;
/** Bounded so clock changes and machine sleep are noticed within a minute. */
const MAX_TIMER_MS = 60_000;

export interface ScheduleHost {
  prepareSession(task: ScheduledTask): string;
  isSessionBusy(sessionId: string): boolean;
  sessionExists(sessionId: string): boolean;
  resolveWorkspace(path: string): string | null;
  run(task: ScheduledTask, runId: string, sessionId: string): Promise<HeadlessRunResult>;
  abort(runId: string): void;
}

export class ScheduleService {
  private tasks: ScheduledTask[] = [];
  private runs: ScheduleRunRecord[] = [];
  private readonly active = new Map<string, ScheduleRunRecord>();
  private readonly filePath: string | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly host: ScheduleHost, dataDir: string | null, private readonly now: () => number = Date.now) {
    this.filePath = dataDir ? join(dataDir, 'schedules.json') : null;
    if (this.filePath && existsSync(this.filePath)) this.load(this.filePath);
  }

  start(): void {
    this.tick();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.active.size === 0) return;
    for (const run of this.active.values()) Object.assign(run, this.interrupted(run));
    this.saveInBackground();
  }

  list(): ScheduledTask[] {
    return this.tasks.map((task) => ({ ...task }));
  }

  history(taskId: string): ScheduleRunRecord[] {
    return this.runs.filter((run) => run.taskId === taskId).reverse();
  }

  isScheduledSession(sessionId: string): boolean {
    return [...this.active.values()].some((run) => run.sessionId === sessionId);
  }

  create(input: Record<string, unknown>): ScheduledTask {
    if (this.tasks.length >= MAX_TASKS) throw new ScheduleError(`最多保存 ${MAX_TASKS} 个定时任务。`);
    const stamp = new Date(this.now()).toISOString();
    const task = this.validate({
      id: `sch_${randomUUID().slice(0, 8)}`, name: '', prompt: '', kind: 'cron', schedule: '',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, target: 'isolated',
      timeoutMinutes: 30, enabled: true, nextRunAt: null, createdAt: stamp, updatedAt: stamp,
    }, input);
    this.commit([...this.tasks, task]);
    return { ...task };
  }

  update(id: string, input: Record<string, unknown>): ScheduledTask {
    const task = this.require(id);
    // Pausing alone must still work if the target session or workspace is gone.
    const updated = input.enabled === false && Object.keys(input).length === 1
      ? { ...task, enabled: false, nextRunAt: null }
      : this.validate(task, input);
    updated.updatedAt = new Date(this.now()).toISOString();
    this.commit(this.tasks.map((item) => item === task ? updated : item));
    return { ...updated };
  }

  remove(id: string): void {
    const task = this.require(id);
    const running = this.active.get(id);
    this.commit(this.tasks.filter((item) => item !== task), this.runs.filter((run) => run.taskId !== id));
    if (running?.runId) this.host.abort(running.runId);
  }

  /** Points tasks that continue `from` at another conversation, or switches them off when there is none. */
  retarget(from: string, to: string | null): void {
    if (!this.tasks.some((task) => task.sessionId === from)) return;
    const patch = to ? { sessionId: to } : { enabled: false, nextRunAt: null };
    this.commit(this.tasks.map((task) => task.sessionId === from ? { ...task, ...patch } : task));
  }

  runNow(id: string): ScheduleRunRecord {
    const task = this.require(id);
    if (this.active.has(id)) throw new ScheduleError('这个任务正在运行。');
    if (this.active.size >= MAX_CONCURRENT_RUNS) throw new ScheduleError(`已有 ${MAX_CONCURRENT_RUNS} 个定时任务在运行，请稍后再试。`);
    if (this.isTargetBusy(task)) throw new ScheduleError('目标会话正在运行，请等它结束。');
    return { ...this.launch(task, 'manual') };
  }

  tick(): void {
    if (this.disposed) return;
    const now = this.now();
    for (const task of this.tasks) {
      if (!task.enabled || !task.nextRunAt || Date.parse(task.nextRunAt) > now) continue;
      const busy = this.active.has(task.id);
      // A due task waits for a free slot or its conversation instead of being dropped.
      if (!busy && (this.active.size >= MAX_CONCURRENT_RUNS || this.isTargetBusy(task))) continue;
      const next = nextRun(task.kind, task.schedule, task.timezone, now);
      const updated = { ...task, enabled: next !== null, nextRunAt: next === null ? null : new Date(next).toISOString() };
      try {
        if (busy) {
          const stamp = new Date(now).toISOString();
          this.record(updated, { id: randomUUID(), taskId: task.id, trigger: 'schedule', status: 'skipped', startedAt: stamp, finishedAt: stamp, error: '上一次运行还没结束。' });
        } else {
          this.launch(updated, 'schedule');
        }
      } catch (err) {
        console.error('[osmat-hub] schedules.json could not be saved', err);
        break;
      }
    }
    this.arm();
  }

  private launch(task: ScheduledTask, trigger: ScheduleRunRecord['trigger']): ScheduleRunRecord {
    const run: ScheduleRunRecord = {
      id: randomUUID(), taskId: task.id, trigger, status: 'running', startedAt: new Date(this.now()).toISOString(),
      runId: `sched_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    };
    this.record(task, run);
    this.active.set(task.id, run);
    void this.execute({ ...task }, run);
    return run;
  }

  private async execute(task: ScheduledTask, run: ScheduleRunRecord): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let result: HeadlessRunResult;
    try {
      if (task.target === 'session' && !this.host.sessionExists(task.sessionId!)) throw new ScheduleError('目标会话已被删除。');
      run.sessionId = this.host.prepareSession(task);
      this.save();
      timeout = setTimeout(() => { timedOut = true; this.host.abort(run.runId!); }, task.timeoutMinutes * 60_000);
      timeout.unref?.();
      result = await this.host.run(task, run.runId!, run.sessionId);
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timeout);
    }
    if (this.disposed) return;
    this.active.delete(task.id);
    run.status = result.ok && !timedOut ? 'ok' : 'failed';
    run.finishedAt = new Date(this.now()).toISOString();
    if (result.reply) run.summary = result.reply.replace(/\s+/g, ' ').slice(0, 300);
    const error = timedOut ? `运行超过 ${task.timeoutMinutes} 分钟，已停止。` : result.error;
    if (error) run.error = error;
    this.saveInBackground();
    this.arm();
  }

  private validate(base: ScheduledTask, input: Record<string, unknown>): ScheduledTask {
    const text = (key: string, fallback = ''): string => {
      const value = input[key];
      if (value === undefined) return fallback;
      if (typeof value !== 'string') throw new ScheduleError(`${key} 须为文本。`);
      return value.trim();
    };
    const task: ScheduledTask = { ...base };
    task.prompt = text('prompt', base.prompt);
    if (!task.prompt || task.prompt.length > MAX_PROMPT_CHARS) throw new ScheduleError(`任务内容须为 1 到 ${MAX_PROMPT_CHARS} 字。`);
    task.name = (text('name', base.name) || task.prompt.replace(/\s+/g, ' ')).slice(0, 80);
    const kind = text('kind', base.kind);
    if (kind !== 'at' && kind !== 'every' && kind !== 'cron') throw new ScheduleError('kind 须为 at、every 或 cron。');
    task.timezone = text('timezone', base.timezone) || base.timezone;
    const target = text('target', base.target);
    if (target !== 'isolated' && target !== 'session') throw new ScheduleError('target 须为 isolated 或 session。');
    task.target = target;
    task.sessionId = target === 'session' ? text('sessionId', base.sessionId) : undefined;
    if (target === 'session' && (!task.sessionId || !this.host.sessionExists(task.sessionId))) throw new ScheduleError('找不到目标会话。');
    task.modelId = text('modelId', base.modelId) || undefined;
    const workspace = text('workspacePath', base.workspacePath);
    const resolved = workspace ? this.host.resolveWorkspace(workspace) : undefined;
    if (resolved === null) throw new ScheduleError('这个工作区没有登记。');
    task.workspacePath = resolved;
    if (input.timeoutMinutes !== undefined) {
      const minutes = input.timeoutMinutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new ScheduleError('timeoutMinutes 须为 1 到 1440 的整数。');
      task.timeoutMinutes = minutes;
    }
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new ScheduleError('enabled 须为布尔值。');
      task.enabled = input.enabled;
    }
    this.applyTiming(task, base, kind, text('schedule', base.schedule));
    return task;
  }

  private applyTiming(task: ScheduledTask, base: ScheduledTask, kind: ScheduleKind, schedule: string): void {
    const timingChanged = !base.schedule || kind !== base.kind || schedule !== base.schedule || task.timezone !== base.timezone;
    task.kind = kind;
    const now = this.now();
    if (timingChanged || (task.enabled && !base.enabled)) {
      task.schedule = normalizeSchedule(kind, schedule, task.timezone, now);
      const next = nextRun(kind, task.schedule, task.timezone, now);
      task.nextRunAt = task.enabled && next !== null ? new Date(next).toISOString() : null;
    } else if (!task.enabled) {
      task.nextRunAt = null;
    }
  }

  private isTargetBusy(task: ScheduledTask): boolean {
    return task.target === 'session' && (this.isScheduledSession(task.sessionId!) || this.host.isSessionBusy(task.sessionId!));
  }

  private require(id: string): ScheduledTask {
    const task = this.tasks.find((item) => item.id === id);
    if (!task) throw new ScheduleError('找不到这个定时任务。');
    return task;
  }

  private interrupted(run: ScheduleRunRecord): ScheduleRunRecord {
    return { ...run, status: 'interrupted', finishedAt: new Date(this.now()).toISOString(), error: '服务在运行期间停止，结果未确认。' };
  }

  private record(task: ScheduledTask, run: ScheduleRunRecord): void {
    const runs = [...this.runs, run];
    const own = runs.filter((item) => item.taskId === run.taskId);
    if (own.length > MAX_RUNS_PER_TASK) runs.splice(runs.indexOf(own.find((item) => item.status !== 'running')!), 1);
    this.commit(this.tasks.map((item) => item.id === task.id ? task : item), runs);
  }

  private commit(tasks: ScheduledTask[], runs = this.runs): void {
    this.save(tasks, runs);
    this.tasks = tasks;
    this.runs = runs;
    this.arm();
  }

  private arm(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    const due = this.tasks.flatMap((task) => (task.enabled && task.nextRunAt ? [Date.parse(task.nextRunAt)] : []));
    if (due.length === 0) return;
    // Overdue here means the task is waiting for a slot; poll for it once a second.
    this.timer = setTimeout(() => this.tick(), Math.min(MAX_TIMER_MS, Math.max(1_000, Math.min(...due) - this.now())));
    this.timer.unref?.();
  }

  private load(filePath: string): void {
    try {
      const saved = JSON.parse(readFileSync(filePath, 'utf8')) as { tasks: ScheduledTask[]; runs: ScheduleRunRecord[] };
      if (!Array.isArray(saved.tasks) || !Array.isArray(saved.runs)) throw new Error('unexpected shape');
      this.tasks = saved.tasks;
      this.runs = saved.runs.map((run) => (run.status === 'running' ? this.interrupted(run) : run));
    } catch (err) {
      const backup = `${filePath}.corrupt-${this.now()}`;
      renameSync(filePath, backup);
      console.error(`[osmat-hub] schedules.json is unreadable and was moved to ${backup}`, err);
    }
  }

  /** Timers, run callbacks and shutdown have no caller to report to; a full disk must not take the hub down or cut its cleanup short. */
  private saveInBackground(): void {
    try {
      this.save();
    } catch (err) {
      console.error('[osmat-hub] schedules.json could not be saved', err);
    }
  }

  private save(tasks = this.tasks, runs = this.runs): void {
    if (this.filePath) writeAtomicUtf8Sync(this.filePath, `${JSON.stringify({ tasks, runs }, null, 2)}\n`);
  }
}
