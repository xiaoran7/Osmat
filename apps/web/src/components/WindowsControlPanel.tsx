import { useEffect, useState } from 'react';
import { probeDesktopControl } from '../utils/desktopDriverClient';
import { invokeTauriCommand, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { IconRefresh } from './Icons';

const cliLabels = {
  absent: '未注册',
  ready: '已注册',
  disabled: '已禁用',
  external: '已有自定义同名服务',
  outdated: '组件待更新',
  incomplete: '组件缺失',
};

type CliState = keyof typeof cliLabels;
type Report = Awaited<ReturnType<typeof probeDesktopControl>>;

function sessionLabel(session: Report['session']) {
  switch (session?.state) {
    case 'ready': return '已加载全部 4 项工具';
    case 'partial': return '仅加载 ' + session.tools?.join('、');
    case 'missing': return '未加载控制工具，请检查注册后新建会话';
    case 'disabled': return '已禁用控制服务';
    case 'select': return '请选中要检测的 Codex 会话';
    case 'remote': return '当前会话在其他工作站';
    case 'offline': return '本机执行器离线';
    case 'idle': return '暂无已连接的 Codex 会话';
    default: return '无法读取工具列表，请检查执行器版本和连接';
  }
}

function componentLabel(item: Report['browser']) {
  return item?.ok ? '可用' : item?.error?.replace(/^[A-Z_]+: /, '') ?? '检测失败';
}

export function WindowsControlPanel({ target }: {
  target?: { runnerId: string; hubSessionId: string } | null;
}) {
  const native = isTauriDesktopHost();
  const [cli, setCli] = useState<CliState>();
  const [error, setError] = useState('');
  const [changed, setChanged] = useState(false);
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);

  async function manage(action: 'status' | 'enable' | 'repair' | 'remove') {
    try {
      setError('');
      setCli(await invokeTauriCommand<CliState>('osmat_codex_control', { action }));
      if (action !== 'status') {
        setReport(undefined);
        setChanged(true);
      }
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    if (native) void manage('status');
  }, [native]);

  async function run(action: 'probe' | 'enable' | 'repair' | 'remove') {
    setBusy(true);
    setChanged(false);
    try {
      if (action === 'probe') {
        const [result] = await Promise.all([probeDesktopControl(target), native && manage('status')]);
        setReport(result);
      } else {
        await manage(action);
      }
    } finally {
      setBusy(false);
    }
  }

  const style = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 } as const;
  return (
    <div style={{ display: 'grid', gap: 6, fontSize: 12.5, minWidth: 0, overflowWrap: 'anywhere' }} aria-live="polite">
      <div style={style}>
        <span>桌面和隔离浏览器</span>
        <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('probe')}>
          <IconRefresh size={13} className={busy ? 'is-spinning' : undefined} />
          {busy ? '处理中…' : report ? '重新检测' : '检测连接'}
        </button>
      </div>
      {native && cli && (
        <div style={style}>
          <span>Codex CLI · {cliLabels[cli]}</span>
          {cli !== 'external' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {cli === 'absent' || cli === 'disabled' ? (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('enable')}>为 CLI 启用</button>
              ) : (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('repair')}>修复 CLI</button>
              )}
              {cli !== 'absent' && (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('remove')}>移除 CLI 注册</button>
              )}
            </div>
          )}
        </div>
      )}
      {error && <span role="alert">{error}</span>}
      {changed && <span>请新开 CLI 进程使用更新后的配置。</span>}
      {report && !busy && (
        <>
          <span>Codex 会话{report.session?.shared ? '（共享）' : ''} · {sessionLabel(report.session)}</span>
          {report.error ? <span>{report.error}</span> : (
            <>
              <span>本机桌面 · {componentLabel(report.desktop)}</span>
              <span>本机隔离浏览器 · {componentLabel(report.browser)}</span>
            </>
          )}
        </>
      )}
    </div>
  );
}
