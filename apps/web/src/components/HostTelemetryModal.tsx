/**
 * Osmat v2.7.6 — Spacious Host & Workstation Telemetry Modal (`HostTelemetryModal.tsx`).
 * Moves the dense hardware telemetry card out of the narrow right sidebar into a spacious native
 * `<dialog closedby="any">` view with Safari click-outside fallback and Android back-stack support.
 * Author: Tanner
 */
import { useEffect, useId, useRef } from 'react';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { IconClose, IconMonitor, IconSliders } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface HostTelemetryModalProps {
  open: boolean;
  onClose: () => void;
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onOpenSettingsHost?: () => void;
}

export function HostTelemetryModal({
  open,
  onClose,
  store,
  agentHub,
  remoteDesktop,
  onOpenAgentHubRunner,
  onOpenSettingsHost,
}: HostTelemetryModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => onClose());
  }, [onClose, open]);

  // Fallback for browsers without `<dialog closedby="any">` support (Safari).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    let pointerDownOutside = false;
    const isOutside = (clientX: number, clientY: number) => {
      const rect = dialog.getBoundingClientRect();
      return (
        clientY < rect.top ||
        clientY > rect.top + rect.height ||
        clientX < rect.left ||
        clientX > rect.left + rect.width
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      pointerDownOutside = event.target === dialog && isOutside(event.clientX, event.clientY);
    };
    const onBackdropClick = (event: MouseEvent) => {
      const shouldClose =
        pointerDownOutside && event.target === dialog && isOutside(event.clientX, event.clientY);
      pointerDownOutside = false;
      if (shouldClose) dialog.close();
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('click', onBackdropClick);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('click', onBackdropClick);
    };
  }, [open]);

  if (!open) {
    return (
      <dialog
        ref={dialogRef}
        className="host-telemetry-dialog"
        aria-labelledby={titleId}
        {...({ closedby: 'any' } as Record<string, unknown>)}
      />
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="host-telemetry-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <div className="host-telemetry-dialog-inner">
        <header className="host-telemetry-dialog-head">
          <div className="host-telemetry-dialog-title-wrap">
            <span className="ctx-nav-tile" aria-hidden="true">
              <IconMonitor size={16} />
            </span>
            <div className="host-telemetry-dialog-titles">
              <h2 id={titleId}>{isEn ? 'PC & Workstation Status' : '本机电脑与工作站状态'}</h2>
              <p>
                {isEn
                  ? 'Live CPU, memory, storage, Windows UIA & osmat-runner controls'
                  : '实时查看 CPU、内存、磁盘负载，管理窗口巡检、远程操控与 osmat-runner'}
              </p>
            </div>
          </div>
          <div className="host-telemetry-dialog-head-actions">
            {onOpenSettingsHost ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                onClick={() => {
                  onClose();
                  onOpenSettingsHost();
                }}
              >
                <IconSliders size={13} />
                <span>{isEn ? 'Open in Settings' : '在设置中管理'}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="ht-sheet-close"
              aria-label={isEn ? 'Close' : '关闭'}
              onClick={onClose}
            >
              <IconClose size={15} />
            </button>
          </div>
        </header>

        <div className="host-telemetry-dialog-body">
          <ContextHostTelemetryCard
            store={store}
            agentHub={agentHub}
            remoteDesktop={remoteDesktop}
            variant="spacious"
            onBeforeNavigate={onClose}
            onOpenAgentHubRunner={
              onOpenAgentHubRunner
                ? () => {
                    onClose();
                    onOpenAgentHubRunner();
                  }
                : undefined
            }
          />
        </div>
      </div>
    </dialog>
  );
}
