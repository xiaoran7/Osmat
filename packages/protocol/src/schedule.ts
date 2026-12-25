/**
 * Scheduled task contracts shared by the hub and the web client (`schedule.ts`).
 * Author: Tanner
 */

export type ScheduleKind = 'at' | 'every' | 'cron';

/** `isolated` opens a new conversation per run; `session` continues `sessionId`. */
export type ScheduleTarget = 'isolated' | 'session';

export type ScheduleRunStatus = 'running' | 'ok' | 'failed' | 'skipped' | 'interrupted';

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  kind: ScheduleKind;
  /** ISO instant for `at`, duration such as `30m` for `every`, five fields for `cron`. */
  schedule: string;
  /** IANA zone used by `cron`. */
  timezone: string;
  target: ScheduleTarget;
  sessionId?: string;
  workspacePath?: string;
  modelId?: string;
  timeoutMinutes: number;
  enabled: boolean;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleRunRecord {
  id: string;
  taskId: string;
  trigger: 'schedule' | 'manual';
  status: ScheduleRunStatus;
  startedAt: string;
  finishedAt?: string;
  runId?: string;
  sessionId?: string;
  summary?: string;
  error?: string;
}
