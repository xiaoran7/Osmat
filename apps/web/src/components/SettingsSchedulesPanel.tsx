/**
 * Scheduled task management (`SettingsSchedulesPanel.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { ScheduledTask, ScheduleKind, ScheduleRunRecord } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { DetailTitle } from './DetailTitle';
import { registerOverlayBackHandler } from '../utils/overlayBackStack';
import {
  InlineErrorBanner,
  ModalDialog,
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsSection,
  SettingsSwitchRow,
} from './Primitives';

const DEFAULT_SCHEDULE: Record<ScheduleKind, string> = { cron: '0 9 * * *', every: '1h', at: '' };

function localMinute(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** Reject local times that Date normalizes across a daylight saving gap. */
export function toScheduleValue(kind: ScheduleKind, value: string): string | null {
  if (kind !== 'at') return value.trim();
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && localMinute(date) === value ? date.toISOString() : null;
}

function toFormValue(task: ScheduledTask): string {
  return task.kind === 'at' ? localMinute(new Date(task.schedule)) : task.schedule;
}

export function SettingsSchedulesPanel({ store, onBack, onOpenSession }: {
  store: OsmatProductStore;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const baseId = useId();
  const [tasks, setTasks] = useState<ScheduledTask[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [retryingLoad, setRetryingLoad] = useState(false);
  const [editing, setEditing] = useState<ScheduledTask | 'new' | null>(null);
  useEffect(() => editing ? registerOverlayBackHandler(() => setEditing(null)) : undefined, [editing]);
  const [deleting, setDeleting] = useState<ScheduledTask | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [runs, setRuns] = useState<ScheduleRunRecord[] | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState('');
  const listReqSeqRef = useRef(0);
  const runsReqSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<ScheduleKind>('cron');
  const [schedule, setSchedule] = useState(DEFAULT_SCHEDULE.cron);
  const [modelId, setModelId] = useState('');
  const [formError, setFormError] = useState('');

  const loadFailed = isEn ? 'Could not load scheduled tasks. Check the connection to the local service.' : '无法读取定时任务，请检查与本机服务的连接。';
  const runsLoadFailed = isEn ? 'Could not load run history.' : '无法读取运行记录。';

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const seq = ++listReqSeqRef.current;
    const res = await fetchProductJson(resolveHubApiUrl('/v1/schedules'), { signal });
    if (signal?.aborted || seq !== listReqSeqRef.current) return;
    if (!res.ok || !Array.isArray(res.data?.tasks)) return setLoadError(loadFailed);
    setLoadError('');
    setTasks(res.data.tasks as ScheduledTask[]);
  }, [loadFailed]);

  const retryLoad = async () => {
    if (retryingLoad) return;
    setRetryingLoad(true);
    try {
      await refresh();
    } finally {
      setRetryingLoad(false);
    }
  };

  const refreshRuns = useCallback(async (id: string, signal?: AbortSignal, options?: { showLoading?: boolean }) => {
    const seq = ++runsReqSeqRef.current;
    if (options?.showLoading) setRunsLoading(true);
    const res = await fetchProductJson(resolveHubApiUrl(`/v1/schedules/${encodeURIComponent(id)}/runs`), { signal });
    if (signal?.aborted || seq !== runsReqSeqRef.current) return;
    setRunsLoading(false);
    if (!res.ok || !Array.isArray(res.data?.runs)) {
      setRunsError(runsLoadFailed);
      return;
    }
    setRunsError('');
    setRuns(res.data.runs as ScheduleRunRecord[]);
  }, [runsLoadFailed]);

  useEffect(() => {
    const ctrl = new AbortController();
    const poll = () => {
      void refresh(ctrl.signal);
      if (historyId) void refreshRuns(historyId, ctrl.signal);
    };
    poll();
    const timer = window.setInterval(() => { if (!document.hidden) poll(); }, 5_000);
    return () => { window.clearInterval(timer); ctrl.abort(); };
  }, [refresh, refreshRuns, historyId]);

  const send = async (path: string, init: RequestInit): Promise<string | null> => {
    setBusy(true);
    const res = await fetchProductJson(resolveHubApiUrl(path), init, 10_000);
    setBusy(false);
    if (!res.ok) return typeof res.data?.message === 'string' ? res.data.message : (isEn ? 'The request failed.' : '操作失败，请重试。');
    await refresh();
    return null;
  };

  const act = async (path: string, init: RequestInit, done?: string) => {
    const error = await send(path, init);
    if (error ?? done) store.pushToast((error ?? done)!);
    return !error;
  };

  const confirmDelete = async () => {
    if (!deleting || busy) return;
    const target = deleting;
    try {
      const ok = await act(`/v1/schedules/${target.id}`, { method: 'DELETE' });
      if (ok && historyId === target.id) {
        setHistoryId(null);
        setRuns(null);
        setRunsError('');
        setRunsLoading(false);
      }
    } finally {
      setDeleting(null);
    }
  };

  const openForm = (task: ScheduledTask | 'new') => {
    setEditing(task);
    setFormError('');
    setName(task === 'new' ? '' : task.name);
    setPrompt(task === 'new' ? '' : task.prompt);
    setModelId(task === 'new' ? store.selectedModelId : task.modelId ?? '');
    setKind(task === 'new' ? 'cron' : task.kind);
    setSchedule(task === 'new' ? DEFAULT_SCHEDULE.cron : toFormValue(task));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    // The form drops seconds from one-time tasks, so an untouched time is not sent back.
    const timingUnchanged = editing !== 'new' && kind === editing.kind && schedule === toFormValue(editing);
    const timeValue = toScheduleValue(kind, schedule);
    if (timeValue === null) {
      setFormError(isEn ? 'This local time does not exist. Choose a different time.' : '该时间在当前时区不存在，请选择其他时间。');
      return;
    }
    const fields = { name, prompt, modelId, ...(timingUnchanged ? {} : { kind, schedule: timeValue }) };
    // A one-time task switches itself off after running; giving it a new time means running it again.
    const alreadyRan = editing !== 'new' && editing.kind === 'at' && Date.parse(editing.schedule) <= Date.now();
    const error = editing === 'new'
      ? await send('/v1/schedules', jsonPost('POST', {
        ...fields,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(store.activeSession?.workspacePath ? { workspacePath: store.activeSession.workspacePath } : {}),
      }))
      : await send(`/v1/schedules/${editing.id}`, jsonPost('PATCH', { ...fields, ...(alreadyRan && !timingUnchanged ? { enabled: true } : {}) }));
    if (error) setFormError(error);
    else setEditing(null);
  };

  const time = (iso: string) => new Date(iso).toLocaleString(isEn ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  const statusLabel: Record<ScheduleRunRecord['status'], string> = isEn
    ? { running: 'Running', ok: 'Finished', failed: 'Failed', skipped: 'Skipped', interrupted: 'Interrupted' }
    : { running: '运行中', ok: '已完成', failed: '失败', skipped: '已跳过', interrupted: '已中断' };
  const editorTitle = editing === 'new' ? (isEn ? 'New task' : '新建任务') : (isEn ? 'Edit task' : '编辑任务');

  return (
    <div className="settings-pane-stack">
      <DetailTitle title={editing ? editorTitle : isEn ? 'Scheduled Tasks' : '定时任务'} onBack={editing ? () => setEditing(null) : onBack} />

      {editing ? (
        <form className="settings-pane-stack" onSubmit={(event) => { void submit(event); }}>
          <SettingsSection>
            <SettingsFieldRow title={isEn ? 'Name' : '名称'}>
              <input className="field-input" aria-label={isEn ? 'Name' : '名称'} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
            </SettingsFieldRow>
            <SettingsDivider />
            <SettingsFieldRow title={isEn ? 'What to do' : '要做什么'}>
              <textarea className="field-textarea" aria-label={isEn ? 'What to do' : '要做什么'} rows={4} required value={prompt} onChange={(event) => setPrompt(event.target.value)} />
            </SettingsFieldRow>
            <SettingsDivider />
            <SettingsFieldRow title={isEn ? 'Model' : '模型'}>
              <select className="field-select" aria-label={isEn ? 'Model' : '模型'} value={modelId} onChange={(event) => setModelId(event.target.value)}>
                <option value="">{isEn ? 'Default model' : '默认模型'}</option>
                {modelId && !store.models.some((model) => model.id === modelId) ? <option value={modelId}>{modelId}</option> : null}
                {store.models.map((model) => <option key={model.id} value={model.id}>{model.displayName}</option>)}
              </select>
            </SettingsFieldRow>
            <SettingsDivider />
            <SettingsFieldRow title={isEn ? 'Repeat' : '执行方式'}>
              <SegmentedControl<ScheduleKind>
                ariaLabel={isEn ? 'Repeat' : '执行方式'}
                value={kind}
                onChange={(next) => { setKind(next); setSchedule(DEFAULT_SCHEDULE[next]); }}
                options={[
                  { value: 'cron', label: 'Cron' },
                  { value: 'every', label: isEn ? 'Interval' : '固定间隔' },
                  { value: 'at', label: isEn ? 'Once' : '一次' },
                ]}
              />
            </SettingsFieldRow>
            <SettingsDivider />
            <SettingsFieldRow
              title={isEn ? 'Time' : '时间'}
              detail={kind === 'cron'
                ? (isEn ? 'Minute, hour, day, month, weekday. 0 9 * * 1-5 means 9:00 on weekdays.' : '依次为分、时、日、月、周。0 9 * * 1-5 表示工作日 9:00。')
                : kind === 'every' ? (isEn ? 'For example 30m, 2h or 1d.' : '例如 30m、2h 或 1d。') : undefined}
            >
              <input
                className="field-input" aria-label={isEn ? 'Time' : '时间'} required aria-describedby={formError ? `${baseId}-error` : undefined}
                type={kind === 'at' ? 'datetime-local' : 'text'} value={schedule} onChange={(event) => setSchedule(event.target.value)}
              />
            </SettingsFieldRow>
          </SettingsSection>
          {formError ? <p id={`${baseId}-error`} className="settings-form-error" role="alert">{formError}</p> : null}
          <button type="submit" className="btn btn-primary btn-compact" disabled={busy || !prompt.trim() || !schedule}>{isEn ? 'Save' : '保存'}</button>
        </form>
      ) : (
        <>
          {loadError ? (
            <InlineErrorBanner
              message={loadError}
              isEn={isEn}
              retrying={retryingLoad}
              onRetry={() => { void retryLoad(); }}
            />
          ) : null}
          {tasks === null && !loadError ? (
            <div
              className="settings-pane-stack"
              role="status"
              aria-busy="true"
              aria-label={isEn ? 'Loading scheduled tasks' : '正在加载定时任务'}
            >
              <div className="osmat-skeleton-card" style={{ height: 132 }} />
              <div className="osmat-skeleton-card" style={{ height: 132 }} />
            </div>
          ) : null}
          {tasks?.map((task) => (
            <SettingsSection key={task.id} title={task.name}>
              <SettingsSwitchRow
                title={task.enabled && task.nextRunAt
                  ? `${isEn ? 'Next run' : '下次运行'}：${time(task.nextRunAt)}`
                  : (isEn ? 'Not scheduled' : '未启用')}
                detail={`${task.kind === 'at' ? time(task.schedule) : task.schedule}${task.kind === 'cron' ? ` (${task.timezone})` : ''}\n${task.prompt}`}
                checked={task.enabled}
                disabled={busy}
                onChange={(enabled) => { void act(`/v1/schedules/${task.id}`, jsonPost('PATCH', { enabled })); }}
              />
              <SettingsDivider />
              <div className="ht-row settings-schedule-actions">
                <button type="button" className="btn btn-compact btn-subtle" disabled={busy} onClick={() => {
                  void act(`/v1/schedules/${task.id}/run`, { method: 'POST' }, isEn ? 'Task started' : '任务已开始').then((ok) => {
                    if (!ok) return;
                    setRuns(null);
                    setRunsError('');
                    setRunsLoading(true);
                    if (historyId === task.id) void refreshRuns(task.id, undefined, { showLoading: true });
                    else setHistoryId(task.id);
                  });
                }}>{isEn ? 'Run now' : '立即运行'}</button>
                <button type="button" className="btn btn-compact btn-subtle" aria-expanded={historyId === task.id} onClick={() => {
                  if (historyId === task.id) {
                    setHistoryId(null);
                    setRuns(null);
                    setRunsError('');
                    setRunsLoading(false);
                  } else {
                    setRuns(null);
                    setRunsError('');
                    setRunsLoading(true);
                    setHistoryId(task.id);
                  }
                }}>{isEn ? 'History' : '运行记录'}</button>
                <button type="button" className="btn btn-compact btn-subtle" onClick={() => openForm(task)}>{isEn ? 'Edit' : '编辑'}</button>
                <button type="button" className="btn btn-compact btn-danger" disabled={busy} onClick={() => setDeleting(task)}>{isEn ? 'Delete' : '删除'}</button>
              </div>
              {historyId === task.id ? (
                <ul className="settings-schedule-runs">
                  {runsError ? (
                    <li>
                      <InlineErrorBanner
                        message={runsError}
                        isEn={isEn}
                        retrying={runsLoading}
                        onRetry={() => { void refreshRuns(task.id, undefined, { showLoading: true }); }}
                      />
                    </li>
                  ) : runs === null || runsLoading ? (
                    <li
                      role="status"
                      aria-busy="true"
                      aria-label={isEn ? 'Loading run history' : '正在加载运行记录'}
                    >
                      <div className="osmat-skeleton-card" style={{ height: 48 }} />
                    </li>
                  ) : runs.length === 0 ? (
                    <li>{isEn ? 'No runs yet' : '还没有运行记录'}</li>
                  ) : runs.map((run) => (
                    <li key={run.id}>
                      <span>{time(run.startedAt)} · {statusLabel[run.status]}</span>
                      {run.error || run.summary ? <p>{run.error ?? run.summary}</p> : null}
                      {run.sessionId ? <button type="button" className="btn btn-compact btn-subtle" onClick={() => onOpenSession(run.sessionId!)}>{isEn ? 'Open conversation' : '打开会话'}</button> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </SettingsSection>
          ))}
          {tasks?.length === 0 && !loadError ? <p className="settings-schedule-empty">{isEn ? 'No scheduled tasks yet. Tasks run only while Osmat is running on this computer.' : '还没有定时任务。只有这台电脑上的 Osmat 在运行时，任务才会执行。'}</p> : null}
          <button type="button" className="btn btn-primary btn-compact" onClick={() => openForm('new')}>{isEn ? 'New task' : '新建任务'}</button>
        </>
      )}

      {deleting ? (
        <ModalDialog
          open
          onClose={() => { if (!busy) setDeleting(null); }}
          titleId={`${baseId}-delete-title`}
          title={isEn ? `Delete "${deleting.name}"?` : `删除 "${deleting.name}"？`}
        >
          <p className="muted-text" style={{ margin: 0 }}>
            {isEn
              ? 'Deleting this scheduled task stops any run currently in progress.'
              : '删除此定时任务会停止正在进行的运行。'}
          </p>
          <div className="settings-inline-actions">
            <button type="button" className="btn btn-compact btn-subtle" disabled={busy} onClick={() => setDeleting(null)}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button type="button" className="btn btn-compact btn-danger" disabled={busy} onClick={() => { void confirmDelete(); }}>
              {busy ? (isEn ? 'Deleting…' : '删除中…') : (isEn ? 'Delete' : '删除')}
            </button>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}
