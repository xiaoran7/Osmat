/**
 * Installs and updates skills from a Git repository (`SkillInstallPanel.tsx`).
 * Author: Tanner
 */
import { useEffect, useId, useState } from 'react';
import type { SkillGitOrigin, SkillInstallPreview } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';

type Origin = SkillGitOrigin & { id: string };
type Latest = Record<string, { commit?: string; error?: string }>;

export function SkillInstallPanel({ onInstalled }: { onInstalled: () => void }) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const inputId = useId();
  const [repo, setRepo] = useState('');
  const [preview, setPreview] = useState<SkillInstallPreview | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [origins, setOrigins] = useState<Origin[]>([]);
  const [latest, setLatest] = useState<Latest>({});
  const [busy, setBusy] = useState<'' | 'preview' | 'install' | 'check'>('');
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);

  const request = async (kind: typeof busy, path: string, init: RequestInit = {}) => {
    setBusy(kind);
    setMessage(null);
    const res = await fetchProductJson(resolveHubApiUrl(`/v1/skill-sources${path}`), init, 120_000);
    setBusy('');
    if (res.ok && res.data) return res.data;
    setMessage({ failed: true, text: typeof res.data?.message === 'string' ? res.data.message : isEn ? 'The request failed. Check the connection to the local service.' : '操作失败，请检查与本机服务的连接。' });
    return null;
  };

  useEffect(() => {
    const ctrl = new AbortController();
    void fetchProductJson(resolveHubApiUrl('/v1/skill-sources'), { signal: ctrl.signal }).then((res) => {
      if (!ctrl.signal.aborted && Array.isArray(res.data?.origins)) setOrigins(res.data.origins as Origin[]);
    });
    return () => ctrl.abort();
  }, []);

  const look = async (target: string) => {
    setPreview(null);
    const data = await request('preview', '/preview', jsonPost('POST', { repo: target }));
    if (!data) return;
    const next = data.preview as SkillInstallPreview;
    setPreview(next);
    // Updating is the usual reason to look again; anything that would lose local edits is left to the user.
    setChosen(next.skills.filter((skill) => skill.installed && !skill.modified && !skill.problem).map((skill) => skill.path));
  };

  const install = async () => {
    if (!preview) return;
    const data = await request('install', '/install', jsonPost('POST', { repo: preview.repo, commit: preview.commit, paths: chosen, localDigests: Object.fromEntries(preview.skills.map((skill) => [skill.path, skill.localDigest])) }));
    if (!data) return;
    setOrigins(data.origins as Origin[]);
    setLatest((prev) => ({ ...prev, [preview.repo]: { commit: preview.commit } }));
    setMessage({ failed: false, text: isEn ? `Installed ${chosen.length} skill(s).` : `已安装 ${chosen.length} 个技能。` });
    setPreview(null);
    setRepo('');
    onInstalled();
  };

  const check = async () => {
    const data = await request('check', '?check=1');
    if (data) setLatest(data.latest as Latest);
  };

  const originStatus = (origin: Origin): string => {
    const newest = latest[origin.repo];
    if (!newest) return origin.commit.slice(0, 7);
    if (!newest.commit) return isEn ? 'Could not read the repository' : '无法读取仓库';
    return newest.commit === origin.commit ? (isEn ? 'Up to date' : '已是最新') : (isEn ? 'The repository has new commits' : '仓库有新提交');
  };

  return (
    <div className="stat-tile" style={{ gap: 12 }}>
      <form style={{ display: 'flex', flexDirection: 'column', gap: 8 }} onSubmit={(event) => { event.preventDefault(); void look(repo); }}>
        <label htmlFor={inputId} style={{ fontSize: '0.875rem', fontWeight: 600 }}>{isEn ? 'Install from a Git repository' : '从 Git 仓库安装'}</label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <div className="field-shell" style={{ flex: '1 1 14rem', minWidth: 0 }}>
            <input id={inputId} className="field-input" value={repo} placeholder={isEn ? 'owner/repo or https://…' : '作者/仓库，或 https:// 地址'} onChange={(event) => setRepo(event.target.value)} />
          </div>
          <button type="submit" className="btn btn-compact" disabled={Boolean(busy) || !repo.trim()}>{busy === 'preview' ? (isEn ? 'Reading…' : '正在读取…') : (isEn ? 'Find skills' : '查看技能')}</button>
        </div>
        <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
          {isEn ? 'Installed skills can direct the agent to run their scripts. Install only from authors you trust; the scan catches only known dangerous commands.' : '技能会指挥 Agent 做事，也可能带脚本。只安装你信任的作者；扫描只能发现已知的危险命令。'}
        </span>
      </form>

      {message ? <p role={message.failed ? 'alert' : 'status'} style={{ margin: 0, fontSize: '0.8125rem', color: message.failed ? 'var(--danger-ink)' : undefined }}>{message.text}</p> : null}

      {preview ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {preview.skills.length === 0 ? <span className="muted-text">{isEn ? 'This repository has no SKILL.md.' : '这个仓库里没有 SKILL.md。'}</span> : null}
          {preview.skills.map((skill) => (
            <label key={skill.path} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
              <input
                type="checkbox" disabled={Boolean(skill.problem) || Boolean(busy)} checked={chosen.includes(skill.path)}
                onChange={(event) => setChosen((prev) => (event.target.checked ? [...prev, skill.path] : prev.filter((path) => path !== skill.path)))}
              />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <span style={{ fontWeight: 500 }}>{skill.name}{skill.installed ? (isEn ? ' (installed)' : '（已安装）') : ''}</span>
                <span className="muted-text" title={skill.summary} style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{skill.summary}</span>
                <span className="muted-text">{skill.path || '/'} · {isEn ? `${skill.fileCount} file(s)` : `${skill.fileCount} 个文件`}</span>
                {skill.modified ? <span style={{ color: 'var(--danger-ink)' }}>{isEn ? 'You changed this skill. Updating discards your changes.' : '你改过这个技能，更新会丢掉你的改动。'}</span> : null}
                {skill.problem ? <span style={{ color: 'var(--danger-ink)' }}>{skill.problem}</span> : null}
                {skill.scanFindings.slice(0, 5).map((finding) => <span key={finding} style={{ color: 'var(--danger-ink)' }}>{finding}</span>)}
              </span>
            </label>
          ))}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn btn-compact btn-subtle" disabled={Boolean(busy)} onClick={() => setPreview(null)}>{isEn ? 'Cancel' : '取消'}</button>
            <button type="button" className="btn btn-compact btn-primary" disabled={Boolean(busy) || chosen.length === 0} onClick={() => void install()}>
              {busy === 'install' ? (isEn ? 'Installing…' : '正在安装…') : (isEn ? `Install ${chosen.length} selected` : `安装所选 ${chosen.length} 个`)}
            </button>
          </div>
        </div>
      ) : null}

      {origins.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: '0.8125rem' }}>{isEn ? 'Installed from Git' : '从 Git 安装的技能'}</strong>
            <button type="button" className="btn btn-compact btn-subtle" disabled={Boolean(busy)} onClick={() => void check()}>{busy === 'check' ? (isEn ? 'Checking…' : '正在检查…') : (isEn ? 'Check for updates' : '检查更新')}</button>
          </div>
          {origins.map((origin) => {
            const newest = latest[origin.repo]?.commit;
            return (
              <div key={origin.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: '0.8125rem' }}>
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{origin.id} <span className="muted-text">· {origin.repo.replace(/^https:\/\/(github\.com\/)?/, '')} · {originStatus(origin)}</span></span>
                {newest && newest !== origin.commit ? <button type="button" className="btn btn-compact" disabled={Boolean(busy)} onClick={() => void look(origin.repo)}>{isEn ? 'Review update' : '查看更新'}</button> : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
