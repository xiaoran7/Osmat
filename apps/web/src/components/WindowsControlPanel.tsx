import { useEffect, useRef, useState } from 'react';
import '../i18n/registerDevicesTerminalMessages';
import { useI18n, type OsmatMessageBundle } from '../i18n/messages';
import { probeDesktopControl } from '../utils/desktopDriverClient';
import { invokeTauriCommand, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { IconRefresh } from './Icons';

type CliState = 'absent' | 'ready' | 'disabled' | 'external' | 'outdated' | 'incomplete';
type ControlBusyAction = 'probe' | 'enable' | 'repair' | 'remove' | null;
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
  const [busyAction, setBusyAction] = useState<ControlBusyAction>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const busy = busyAction !== null;
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  async function manage(action: 'status' | 'enable' | 'repair' | 'remove', signal?: AbortSignal) {
    try {
      setError('');
      const nextCli = await invokeTauriCommand<CliState>('osmat_codex_control', { action });
      if (!mountedRef.current || signal?.aborted) return;
      setCli(nextCli);
      if (action !== 'status') {
        setReport(undefined);
        setChanged(true);
      }
    } catch (err) {
      if (!mountedRef.current || signal?.aborted) return;
      setError(String(err));
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    if (native) void manage('status', ctrl.signal);
    return () => {
      mountedRef.current = false;
      ctrl.abort();
    };
  }, [native]);

  async function run(action: Exclude<ControlBusyAction, null>) {
    if (action !== 'remove') setConfirmRemove(false);
    setBusyAction(action);
    setChanged(false);
    const signal = abortRef.current?.signal;
    try {
      if (action === 'probe') {
        const [result] = await Promise.all([
          probeDesktopControl(target, locale, signal),
          native && manage('status', signal),
        ]);
        if (!mountedRef.current || signal?.aborted || result.aborted) return;
        setReport(result);
      } else {
        await manage(action, signal);
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
        if (action === 'remove') setConfirmRemove(false);
      }
    }
  }

  const style = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 } as const;
  return (
    <div style={{ display: 'grid', gap: 6, fontSize: 12.5, minWidth: 0, overflowWrap: 'anywhere' }}>
      <div style={style}>
        <span>{m.winCtrlTitle}</span>
        <button
          className="btn btn-compact btn-subtle"
          type="button"
          disabled={busy}
          aria-busy={busyAction === 'probe' || undefined}
          onClick={() => void run('probe')}
        >
          <IconRefresh size={13} className={busyAction === 'probe' ? 'is-spinning' : undefined} />
          {busyAction === 'probe' ? m.winCtrlBusy : report ? m.winCtrlReprobe : m.winCtrlProbe}
        </button>
      </div>
      {native && cli && (
        <div style={style}>
          <span>Codex CLI · {cliStateLabel(cli, m)}</span>
          {cli !== 'external' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {cli === 'absent' || cli === 'disabled' ? (
                <button
                  className="btn btn-compact btn-subtle"
                  type="button"
                  disabled={busy}
                  aria-busy={busyAction === 'enable' || undefined}
                  onClick={() => void run('enable')}
                >
                  {m.winCtrlEnableCli}
                </button>
              ) : (
                <button
                  className="btn btn-compact btn-subtle"
                  type="button"
                  disabled={busy}
                  aria-busy={busyAction === 'repair' || undefined}
                  onClick={() => void run('repair')}
                >
                  {m.winCtrlRepairCli}
                </button>
              )}
              {cli !== 'absent' && (
                confirmRemove ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      className="btn btn-compact btn-danger"
                      type="button"
                      disabled={busy}
                      aria-busy={busyAction === 'remove' || undefined}
                      onClick={() => void run('remove')}
                    >
                      {busyAction === 'remove' ? m.winCtrlBusy : m.winCtrlConfirmRemoveCli}
                    </button>
                    <button
                      className="btn btn-compact btn-subtle"
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmRemove(false)}
                    >
                      {m.winCtrlCancelRemoveCli}
                    </button>
                  </span>
                ) : (
                  <button
                    className="btn btn-compact btn-danger"
                    type="button"
                    disabled={busy}
                    aria-busy={busyAction === 'remove' || undefined}
                    onClick={() => setConfirmRemove(true)}
                  >
                    {m.winCtrlRemoveCli}
                  </button>
                )
              )}
            </div>
          )}
        </div>
      )}
      {error && <span role="alert" style={{ color: 'var(--danger-ink)' }}>{error}</span>}
      {report && !busy && report.error && (
        <span role="alert" style={{ color: 'var(--danger-ink)' }}>{report.error}</span>
      )}
      <div aria-live="polite" style={{ display: 'grid', gap: 6 }}>
        {changed && <span>{m.winCtrlRestartCliHint}</span>}
        {report && !busy && (
          <>
            <span>{m.winCtrlCodexSession}{report.session?.shared ? m.winCtrlSharedSuffix : ''} · {sessionLabel(report.session, m, isEn)}</span>
            {!report.error && (
              <>
                <span>{m.winCtrlLocalDesktop} · {componentLabel(report.desktop, m)}</span>
                <span>{m.winCtrlLocalBrowser} · {componentLabel(report.browser, m)}</span>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
