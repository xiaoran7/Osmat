import { useEffect, useState } from 'react';
import '../i18n/registerDevicesTerminalMessages';
import { useI18n, type OsmatMessageBundle } from '../i18n/messages';
import { probeDesktopControl } from '../utils/desktopDriverClient';
import { invokeTauriCommand, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { IconRefresh } from './Icons';

type CliState = 'absent' | 'ready' | 'disabled' | 'external' | 'outdated' | 'incomplete';
type Report = Awaited<ReturnType<typeof probeDesktopControl>>;

function cliStateLabel(cli: CliState, m: OsmatMessageBundle): string {
  switch (cli) {
    case 'absent': return m.winCtrlCliAbsent;
    case 'ready': return m.winCtrlCliReady;
    case 'disabled': return m.winCtrlCliDisabled;
    case 'external': return m.winCtrlCliExternal;
    case 'outdated': return m.winCtrlCliOutdated;
    case 'incomplete': return m.winCtrlCliIncomplete;
  }
}

function sessionLabel(session: Report['session'], m: OsmatMessageBundle, isEn: boolean) {
  switch (session?.state) {
    case 'ready': return m.winCtrlSessionReady;
    case 'partial': return m.winCtrlSessionPartial(session.tools?.join(isEn ? ', ' : '、') ?? '');
    case 'missing': return m.winCtrlSessionMissing;
    case 'disabled': return m.winCtrlSessionDisabled;
    case 'select': return m.winCtrlSessionSelect;
    case 'remote': return m.winCtrlSessionRemote;
    case 'offline': return m.winCtrlSessionOffline;
    case 'idle': return m.winCtrlSessionIdle;
    default: return m.winCtrlSessionFallback;
  }
}

function componentLabel(item: Report['browser'], m: OsmatMessageBundle) {
  return item?.ok ? m.winCtrlAvailable : item?.error?.replace(/^[A-Z_]+: /, '') ?? m.winCtrlProbeFailed;
}

export function WindowsControlPanel({ target }: {
  target?: { runnerId: string; hubSessionId: string } | null;
}) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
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
        const [result] = await Promise.all([probeDesktopControl(target, locale), native && manage('status')]);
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
        <span>{m.winCtrlTitle}</span>
        <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('probe')}>
          <IconRefresh size={13} className={busy ? 'is-spinning' : undefined} />
          {busy ? m.winCtrlBusy : report ? m.winCtrlReprobe : m.winCtrlProbe}
        </button>
      </div>
      {native && cli && (
        <div style={style}>
          <span>Codex CLI · {cliStateLabel(cli, m)}</span>
          {cli !== 'external' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {cli === 'absent' || cli === 'disabled' ? (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('enable')}>{m.winCtrlEnableCli}</button>
              ) : (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('repair')}>{m.winCtrlRepairCli}</button>
              )}
              {cli !== 'absent' && (
                <button className="btn btn-compact btn-subtle" type="button" disabled={busy} onClick={() => void run('remove')}>{m.winCtrlRemoveCli}</button>
              )}
            </div>
          )}
        </div>
      )}
      {error && <span role="alert">{error}</span>}
      {changed && <span>{m.winCtrlRestartCliHint}</span>}
      {report && !busy && (
        <>
          <span>{m.winCtrlCodexSession}{report.session?.shared ? m.winCtrlSharedSuffix : ''} · {sessionLabel(report.session, m, isEn)}</span>
          {report.error ? <span>{report.error}</span> : (
            <>
              <span>{m.winCtrlLocalDesktop} · {componentLabel(report.desktop, m)}</span>
              <span>{m.winCtrlLocalBrowser} · {componentLabel(report.browser, m)}</span>
            </>
          )}
        </>
      )}
    </div>
  );
}
