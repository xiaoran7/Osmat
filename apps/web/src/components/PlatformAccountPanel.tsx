/**
 * Osmat Cloud Platform Account, Workspace & Session Security Panel (`PlatformAccountPanel.tsx`).
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { clearPlatformTenantCaches } from '../lib/platformCacheReset';
import {
  PlatformAccountError,
  changePlatformPassword,
  fetchPlatformWebSessions,
  platformAccountErrorMessage,
  requestPlatformEmailVerification,
  revokeOtherPlatformWebSessions,
  revokePlatformWebSession,
  switchPlatformWorkspace,
  updatePlatformAvatar,
  usePlatformGateway,
  type PlatformAccountView,
  type PlatformWebSession,
  type PlatformWorkspaceSummary,
} from '../lib/platformGateway';
import type { OsmatProductStore } from '../types/product';
import { useSettingsReopenRefresh } from '../utils/useSettingsReopenRefresh';
import { IconLogOut } from './Icons';
import { SettingsDivider, SettingsInfoRow, SettingsSection } from './Primitives';

export function formatPlatformShortTime(iso: string, isEn: boolean): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Intl.DateTimeFormat(isEn ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ts));
}

export function PlatformInlineErrorBanner({
  message,
  isEn,
  retrying = false,
  onRetry,
}: {
  message: string;
  isEn: boolean;
  retrying?: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="platform-list-row">
      <div
        className="osmat-auth-alert is-error"
        role="alert"
        style={{
          flex: '1 1 auto',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <span>{message}</span>
        <button
          type="button"
          className="btn btn-compact btn-subtle"
          disabled={retrying}
          onClick={onRetry}
        >
          {retrying ? (isEn ? 'Retrying…' : '重试中…') : (isEn ? 'Retry' : '重试')}
        </button>
      </div>
    </div>
  );
}

export async function resizeAvatarToDataUrl(file: File): Promise<string> {
  const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  if (!allowed.has(file.type)) throw new PlatformAccountError(400, 'invalid_avatar');
  if (file.size > 4 * 1024 * 1024) throw new PlatformAccountError(400, 'avatar_too_large');
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new PlatformAccountError(400, 'invalid_avatar');
  }
  try {
    const size = Math.min(256, Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new PlatformAccountError(400, 'invalid_avatar');
    const minSide = Math.min(bitmap.width, bitmap.height);
    const sx = Math.floor((bitmap.width - minSide) / 2);
    const sy = Math.floor((bitmap.height - minSide) / 2);
    ctx.drawImage(bitmap, sx, sy, minSide, minSide, 0, 0, size, size);
    const webp = canvas.toDataURL('image/webp', 0.86);
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    bitmap.close();
  }
}

export function useBusyKeys() {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const isBusy = (key: string) => (counts[key] ?? 0) > 0;
  const hasBusyPrefix = (prefix: string) =>
    Object.entries(counts).some(([key, count]) => count > 0 && key.startsWith(prefix));
  const runWithBusyKey = useCallback(async <T,>(key: string, task: () => Promise<T>): Promise<T> => {
    setCounts((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
    try {
      return await task();
    } finally {
      setCounts((prev) => {
        const next = (prev[key] ?? 0) - 1;
        if (next > 0) return { ...prev, [key]: next };
        if (!(key in prev)) return prev;
        const { [key]: _removed, ...rest } = prev;
        return rest;
      });
    }
  }, []);
  return { isBusy, hasBusyPrefix, runWithBusyKey };
}

function applySwitchedWorkspace(
  prev: PlatformAccountView | null,
  ownerId: string,
  returnedWorkspaces: PlatformWorkspaceSummary[] | undefined,
): PlatformAccountView | null {
  if (!prev) return prev;
  const hasReturned = Array.isArray(returnedWorkspaces) && returnedWorkspaces.length > 0;
  const sourceWorkspaces = hasReturned
    ? returnedWorkspaces
    : (prev.workspaces ?? []).map((ws) => ({ ...ws, current: ws.workspace_owner_id === ownerId }));
  const nextWorkspace = sourceWorkspaces.find((ws) => ws.workspace_owner_id === ownerId)
    ?? sourceWorkspaces.find((ws) => ws.current)
    ?? (prev.workspace ? { ...prev.workspace, workspace_owner_id: ownerId, current: true } : undefined);
  const nextWorkspaces = nextWorkspace
    ? sourceWorkspaces.map((ws) => ({
        ...ws,
        current: ws.workspace_owner_id === nextWorkspace.workspace_owner_id,
      }))
    : sourceWorkspaces;
  return {
    ...prev,
    ...(nextWorkspace ? { workspace: { ...nextWorkspace, current: true } } : {}),
    ...(nextWorkspaces.length > 0 ? { workspaces: nextWorkspaces } : {}),
  };
}

export function PlatformAccountPanel({
  store,
  onWorkspaceSwitched,
  settingsOpen = true,
}: {
  store: OsmatProductStore;
  onWorkspaceSwitched?: () => void;
  settingsOpen?: boolean;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const baseId = useId().replace(/:/g, '');
  const { account, setAccount, refreshAccount, signOut } = usePlatformGateway();
  const [sessions, setSessions] = useState<PlatformWebSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState('');
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const { isBusy, hasBusyPrefix, runWithBusyKey } = useBusyKeys();
  const [workspaceError, setWorkspaceError] = useState<{ message: string; ownerId: string; refreshOnly: boolean } | null>(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [pwError, setPwError] = useState('');
  const [pwErrorField, setPwErrorField] = useState<'current' | 'new' | 'form' | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const curPwRef = useRef<HTMLInputElement | null>(null);
  const newPwRef = useRef<HTMLInputElement | null>(null);
  const workspaceSwitchingRef = useRef(false);
  const signingOutRef = useRef(false);
  const sessionsAbortRef = useRef<AbortController | null>(null);
  const sessionsReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const userId = account?.user.user_id;
  const workspaceBusy = hasBusyPrefix('ws:');
  const pwFormId = `${baseId}-pw-form`;
  const pwErrorId = `${baseId}-pw-error`;
  const curPwInvalid = Boolean(pwError) && (pwErrorField === 'current' || pwErrorField === 'form');
  const newPwInvalid = Boolean(pwError) && (pwErrorField === 'new' || pwErrorField === 'form');
  const clearPwError = () => {
    setPwError('');
    setPwErrorField(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionsReqIdRef.current += 1;
      sessionsAbortRef.current?.abort();
      sessionsAbortRef.current = null;
    };
  }, []);

  const loadSessions = useCallback(async () => {
    sessionsAbortRef.current?.abort();
    const ctrl = new AbortController();
    sessionsAbortRef.current = ctrl;
    const reqId = ++sessionsReqIdRef.current;
    setSessionsLoading(true);
    try {
      const nextSessions = await fetchPlatformWebSessions(ctrl.signal);
      if (!mountedRef.current || ctrl.signal.aborted || sessionsReqIdRef.current !== reqId) return;
      setSessions(nextSessions);
      setSessionsError('');
    } catch (err) {
      if (!mountedRef.current || ctrl.signal.aborted || sessionsReqIdRef.current !== reqId) return;
      if ((err as { name?: unknown } | null)?.name === 'AbortError') return;
      setSessionsError(platformAccountErrorMessage(err, isEnRef.current));
    } finally {
      if (sessionsAbortRef.current === ctrl) {
        sessionsAbortRef.current = null;
      }
      if (mountedRef.current && sessionsReqIdRef.current === reqId) {
        setSessionsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    sessionsReqIdRef.current += 1;
    sessionsAbortRef.current?.abort();
    sessionsAbortRef.current = null;
    setSessions(null);
    setSessionsError('');
    if (userId) {
      void loadSessions();
    } else {
      setSessionsLoading(false);
    }
    return () => {
      sessionsReqIdRef.current += 1;
      sessionsAbortRef.current?.abort();
      sessionsAbortRef.current = null;
    };
  }, [userId, loadSessions]);

  useSettingsReopenRefresh(settingsOpen, () => {
    if (userId) {
      void loadSessions();
    }
  });

  if (!account) return null;

  const initialChar = (account.user.display_name || account.user.email || 'O').trim().charAt(0).toUpperCase();
  const workspaces = account.workspaces ?? [];

  const handleAvatarFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const startUserId = account.user.user_id;
    await runWithBusyKey('avatar', async () => {
      try {
        const dataUrl = await resizeAvatarToDataUrl(file);
        const saved = await updatePlatformAvatar(dataUrl);
        setAccount((prev) => (
          prev && prev.user.user_id === startUserId
            ? { ...prev, user: { ...prev.user, ...(saved ? { avatar_data_url: saved } : {}) } }
            : prev
        ));
        store.pushToast(isEn ? 'Avatar updated' : '头像已更新');
      } catch (err) {
        store.pushToast(platformAccountErrorMessage(err, isEn));
      }
    });
  };

  const handleClearAvatar = async () => {
    const startUserId = account.user.user_id;
    await runWithBusyKey('avatar', async () => {
      try {
        await updatePlatformAvatar(null);
        setAccount((prev) => {
          if (!prev || prev.user.user_id !== startUserId) return prev;
          const { avatar_data_url: _removed, ...restUser } = prev.user;
          return { ...prev, user: restUser };
        });
        store.pushToast(isEn ? 'Avatar removed' : '头像已移除');
      } catch (err) {
        store.pushToast(platformAccountErrorMessage(err, isEn));
      }
    });
  };

  const handleResendVerify = async () => {
    await runWithBusyKey('verify', async () => {
      try {
        const res = await requestPlatformEmailVerification();
        store.pushToast(
          res.verified
            ? (isEn ? 'Email is already verified' : '邮箱已经验证')
            : res.accepted
              ? (isEn ? 'Verification email sent' : '验证邮件已发送')
              : (isEn ? 'No new email was required' : '暂无需重新发送'),
        );
        if (res.verified) {
          await refreshAccount().catch(() => null);
        }
      } catch (err) {
        store.pushToast(platformAccountErrorMessage(err, isEn));
      }
    });
  };

  const handleChangePassword = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    clearPwError();
    if (!currentPassword) {
      setPwError(isEn ? 'Enter your current password.' : '请输入当前密码');
      setPwErrorField('current');
      curPwRef.current?.focus();
      return;
    }
    if (newPassword.length < 10) {
      setPwError(isEn ? 'New password must be at least 10 characters.' : '新密码至少需要 10 个字符');
      setPwErrorField('new');
      newPwRef.current?.focus();
      return;
    }
    await runWithBusyKey('password', async () => {
      try {
        const revoked = await changePlatformPassword({ current_password: currentPassword, new_password: newPassword });
        setCurrentPassword('');
        setNewPassword('');
        setPwOpen(false);
        store.pushToast(
          revoked > 0
            ? (isEn ? `Password updated (${revoked} other sessions signed out)` : `密码已更新，已撤销 ${revoked} 个其他登录会话`)
            : (isEn ? 'Password updated' : '密码已更新'),
        );
        void loadSessions();
      } catch (err) {
        setPwError(platformAccountErrorMessage(err, isEn));
        setPwErrorField('form');
      }
    });
  };

  const handleSwitchWorkspace = async (ownerId: string, refreshOnly = false) => {
    if (workspaceBusy || workspaceSwitchingRef.current) return;
    workspaceSwitchingRef.current = true;
    setWorkspaceError(null);
    let switched = refreshOnly;
    const startUserId = account.user.user_id;
    await runWithBusyKey(`ws:${ownerId}`, async () => {
      try {
        if (!refreshOnly) {
          const nextWorkspaces = await switchPlatformWorkspace(ownerId);
          clearPlatformTenantCaches();
          setAccount((prev) => (
            prev && prev.user.user_id === startUserId
              ? applySwitchedWorkspace(prev, ownerId, nextWorkspaces)
              : prev
          ));
          onWorkspaceSwitched?.();
          switched = true;
        } else {
          clearPlatformTenantCaches();
        }
        const refreshed = await refreshAccount();
        if (!refreshed) return;
        store.pushToast(isEn ? 'Workspace switched' : '已切换工作区');
      } catch (err) {
        const message = platformAccountErrorMessage(err, isEn);
        setWorkspaceError({ message, ownerId, refreshOnly: switched });
        store.pushToast(message);
      } finally {
        workspaceSwitchingRef.current = false;
      }
    });
  };

  const handleSignOut = async () => {
    if (isBusy('signout') || signingOutRef.current) return;
    signingOutRef.current = true;
    try {
      await runWithBusyKey('signout', () => signOut());
    } finally {
      signingOutRef.current = false;
    }
  };

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Account Profile' : '账号信息'}>
        <div className="platform-profile-row">
          <span className="platform-avatar-circle" aria-hidden="true">
            {account.user.avatar_data_url ? <img src={account.user.avatar_data_url} alt="" /> : initialChar}
          </span>
          <div className="platform-profile-meta">
            <span className="platform-profile-name">{account.user.display_name || account.user.email}</span>
            <span className="platform-profile-email">{account.user.email}</span>
          </div>
          <div className="platform-inline-actions">
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              hidden
              onChange={(e) => void handleAvatarFile(e)}
            />
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={isBusy('avatar')}
              onClick={() => avatarInputRef.current?.click()}
            >
              {isEn ? 'Avatar' : '更换头像'}
            </button>
            {account.user.avatar_data_url ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={isBusy('avatar')}
                onClick={() => void handleClearAvatar()}
              >
                {isEn ? 'Remove' : '移除'}
              </button>
            ) : null}
          </div>
        </div>
        <SettingsDivider />
        <SettingsInfoRow
          title={isEn ? 'Email Status' : '邮箱验证'}
          value={account.user.email_verified_at ? (isEn ? 'Verified' : '已验证') : (isEn ? 'Unverified' : '未验证')}
        />
        {!account.user.email_verified_at ? (
          <>
            <SettingsDivider />
            <div className="platform-list-row">
              <span className="platform-list-sub">{isEn ? 'Verify your email to protect account recovery.' : '验证邮箱以启用安全找回。'}</span>
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={isBusy('verify')}
                onClick={() => void handleResendVerify()}
              >
                {isBusy('verify') ? (isEn ? 'Sending…' : '发送中…') : (isEn ? 'Send verification' : '发送验证邮件')}
              </button>
            </div>
          </>
        ) : null}
        {account.workspace ? (
          <>
            <SettingsDivider />
            <SettingsInfoRow
              title={isEn ? 'Current Workspace' : '当前工作区'}
              value={`${account.workspace.name} · ${account.workspace.role}`}
            />
          </>
        ) : null}
      </SettingsSection>

      {workspaces.length > 1 ? (
        <SettingsSection title={isEn ? 'Workspaces' : '切换工作区'}>
          {workspaceError ? (
            <>
              <PlatformInlineErrorBanner
                message={workspaceError.message}
                isEn={isEn}
                retrying={workspaceBusy}
                onRetry={() => void handleSwitchWorkspace(workspaceError.ownerId, workspaceError.refreshOnly)}
              />
              <SettingsDivider />
            </>
          ) : null}
          {workspaces.map((ws, idx) => (
            <div key={ws.workspace_owner_id}>
              {idx > 0 ? <SettingsDivider /> : null}
              <div className="platform-list-row">
                <div className="platform-list-copy">
                  <span className="platform-list-title">{ws.name}</span>
                  <span className="platform-list-sub">{ws.role}</span>
                </div>
                {ws.current ? (
                  <span className="pill pill-ok">{isEn ? 'Active' : '当前'}</span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={workspaceBusy}
                    onClick={() => void handleSwitchWorkspace(ws.workspace_owner_id)}
                  >
                    {isEn ? 'Switch' : '切换'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title={isEn ? 'Security & Password' : '安全与密码'}>
        <div className="platform-list-row">
          <div className="platform-list-copy">
            <span className="platform-list-title">{isEn ? 'Account Password' : '登录密码'}</span>
          </div>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            aria-expanded={pwOpen}
            aria-controls={pwOpen ? pwFormId : undefined}
            onClick={() => { setPwOpen((v) => !v); clearPwError(); }}
          >
            {pwOpen ? (isEn ? 'Cancel' : '收起') : (isEn ? 'Change password' : '修改密码')}
          </button>
        </div>
        {pwOpen ? (
          <form id={pwFormId} className="platform-binding-box" method="post" noValidate onSubmit={(e) => void handleChangePassword(e)}>
            <div className="osmat-auth-field">
              <label htmlFor={`${baseId}-cur-pw`}>{isEn ? 'Current password' : '当前密码'}</label>
              <input
                ref={curPwRef}
                id={`${baseId}-cur-pw`}
                name="current_password"
                type="password"
                className="osmat-auth-input"
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (pwError && (pwErrorField === 'current' || pwErrorField === 'form')) clearPwError();
                }}
                aria-invalid={curPwInvalid || undefined}
                aria-describedby={curPwInvalid ? pwErrorId : undefined}
              />
            </div>
            <div className="osmat-auth-field">
              <label htmlFor={`${baseId}-new-pw`}>{isEn ? 'New password (10+ characters)' : '新密码（至少 10 位）'}</label>
              <input
                ref={newPwRef}
                id={`${baseId}-new-pw`}
                name="new_password"
                type="password"
                className="osmat-auth-input"
                autoComplete="new-password"
                minLength={10}
                required
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (pwError && (pwErrorField === 'new' || pwErrorField === 'form')) clearPwError();
                }}
                aria-invalid={newPwInvalid || undefined}
                aria-describedby={newPwInvalid ? pwErrorId : undefined}
              />
            </div>
            {pwError ? <p id={pwErrorId} className="osmat-auth-alert is-error" role="alert">{pwError}</p> : null}
            <div className="platform-inline-actions">
              <button type="submit" className="btn btn-compact btn-primary" disabled={isBusy('password')}>
                {isBusy('password') ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Update password' : '更新密码')}
              </button>
            </div>
          </form>
        ) : null}
        <SettingsDivider />
        <div className="platform-list-row">
          <span className="platform-list-title">{isEn ? 'Web Login Sessions' : '活跃网页会话'}</span>
          <div className="platform-inline-actions">
            {sessions && sessions.filter((s) => !s.current).length > 0 ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={isBusy('revoke-other')}
                onClick={() => void runWithBusyKey('revoke-other', async () => {
                  try {
                    const count = await revokeOtherPlatformWebSessions();
                    store.pushToast(isEn ? `Signed out ${count} other sessions` : `已注销 ${count} 个其他会话`);
                    void loadSessions();
                  } catch (err) {
                    store.pushToast(platformAccountErrorMessage(err, isEn));
                  }
                })}
              >
                {isEn ? 'Revoke others' : '注销其他设备'}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={isBusy('signout')}
              onClick={() => void handleSignOut()}
            >
              <IconLogOut size={14} />
              <span>{isBusy('signout') ? (isEn ? 'Signing out…' : '退出中…') : (isEn ? 'Sign out' : '退出登录')}</span>
            </button>
          </div>
        </div>
        {sessionsError ? (
          <>
            <SettingsDivider />
            <PlatformInlineErrorBanner
              message={sessionsError}
              isEn={isEn}
              retrying={sessionsLoading}
              onRetry={() => void loadSessions()}
            />
          </>
        ) : null}
        {sessions && sessions.length > 0
          ? sessions.map((sess) => (
              <div key={sess.session_id}>
                <SettingsDivider />
                <div className="platform-list-row">
                  <div className="platform-list-copy">
                    <span className="platform-list-title">
                      {sess.current ? (isEn ? 'This browser' : '当前浏览器') : `${isEn ? 'Session' : '会话'} ${sess.session_id.slice(0, 8)}`}
                    </span>
                    <span className="platform-list-sub tabular">
                      {isEn ? 'Last active ' : '最近活跃 '}
                      {formatPlatformShortTime(sess.last_seen_at, isEn)}
                    </span>
                  </div>
                  {sess.current ? (
                    <span className="pill pill-ok">{isEn ? 'Current' : '当前'}</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={isBusy(sess.session_id)}
                      onClick={() => void runWithBusyKey(sess.session_id, async () => {
                        try {
                          await revokePlatformWebSession(sess.session_id);
                          sessionsReqIdRef.current += 1;
                          sessionsAbortRef.current?.abort();
                          sessionsAbortRef.current = null;
                          if (!mountedRef.current) return;
                          setSessionsLoading(false);
                          setSessions((prev) => prev?.filter((item) => item.session_id !== sess.session_id) ?? []);
                          store.pushToast(isEn ? 'Session revoked' : '会话已撤销');
                        } catch (err) {
                          if (!mountedRef.current) return;
                          store.pushToast(platformAccountErrorMessage(err, isEn));
                        }
                      })}
                    >
                      {isEn ? 'Revoke' : '撤销'}
                    </button>
                  )}
                </div>
              </div>
            ))
          : null}
      </SettingsSection>
    </div>
  );
}
