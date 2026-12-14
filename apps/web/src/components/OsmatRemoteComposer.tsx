import {
  memo, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { ModelStrengthProfile } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  formatRemoteAgentDisplayName,
  resolveEffectiveRemoteAgent,
  resolveRemoteAgentModelOptions,
  resolveRemoteEffortChoices,
} from '../lib/agenthubWorkspaceFormat';
import { useComposerText } from '../state/ephemeralStores';
import { triggerOsmatHaptic, type RunningSendMode } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore, ProductEffortLevel } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { writeSessionDraft } from '../utils/experienceContinuity';
import {
  attachFilesToComposerQuotes, ComposerApprovalBanner, ComposerDelegateFolderModal,
  ComposerFoldedPill, ComposerImageTray, ComposerQueuedBar, ComposerQuotesTray,
  prepareRemoteFirstMessage,
  resetComposerDraftScopeForTest, syncComposerDraftScope,
} from './ComposerAuxiliaryBars';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { ComposerContextRing } from './ComposerContextRing';
import { composerPermission, type ComposerPermission } from '../lib/composerPermissions';
import { composerEffortLabel, effectiveComposerEffort } from './ComposerEffortOptions';
import { ComposerModelPopover } from './ComposerModelPopover';
import {
  ComposerRemoteLaunchPermissionControl,
  ComposerRemoteLaunchToolbarLeft,
} from './ComposerRemoteControls';
import { type RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import { ComposerAddMenuPopover, ComposerEffortPopover, ComposerPermissionPopover } from './ComposerToolsPopovers';
import {
  ComposerSlashAndFileMenu, useComposerAutocompleteController,
} from './ComposerSlashAndFileMenu';
import { ComposerWorkspaceMenu } from './ComposerWorkspaceMenu';
import { AgentHubRemoteFolderModal } from './AgentHubRemoteFolderModal';
import { IconArrowUp, IconBranch, IconFolder, IconMonitor, IconPlus, IconShieldKey, IconSpark, IconStop } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';
import { registerOverlayBackHandler } from './Primitives';

export { resetComposerDraftScopeForTest, syncComposerDraftScope };

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

const ComposerCaret = ({ size = 10, className }: { size?: number; className?: string }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, opacity: 0.65 }}>
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

export interface OsmatRemoteComposerProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  dovetPlugin?: DovetPluginStore;
  onOpenDovetStage?: () => void;
  onOpenGatewaySettings?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  isMobile: boolean;
  stageVisible?: boolean;
  folded?: boolean;
  runningSend?: RunningSendMode;
  onExpandFolded?: () => void;
  initialRemoteLaunchTarget?: RemoteLaunchTarget | null;
}

export const OsmatRemoteComposer = memo(function OsmatRemoteComposer({
  store, agentHub, magpiePlugin, dovetPlugin, onOpenDovetStage, onOpenGatewaySettings, onOpenRemoteSession, isMobile,
  stageVisible = true, folded = false, runningSend = 'steer', onExpandFolded, initialRemoteLaunchTarget = null,
}: OsmatRemoteComposerProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const composerText = useComposerText();
  const [openMenu, setOpenMenu] = useState<'add' | 'workspace' | 'git' | 'model' | 'remote-agent' | 'remote-model' | 'remote-effort' | 'remote-permission' | 'effort' | 'context' | 'permission' | null>(null);
  const [dragHover, setDragHover] = useState<boolean>(false);
  const [delegateRunner, setDelegateRunner] = useState<RemoteRunnerInfo | null>(null);
  const [remoteLaunchTarget, setRemoteLaunchTarget] = useState<RemoteLaunchTarget | null>(initialRemoteLaunchTarget);
  const [remoteModelId, setRemoteModelId] = useState<string>('');
  const [remoteEffort, setRemoteEffort] = useState<ProductEffortLevel>('');
  const [remotePermissionMode, setRemotePermissionMode] = useState<ComposerPermission>('auto');
  const [launchingRemote, setLaunchingRemote] = useState<boolean>(false);
  const launchingRemoteRef = useRef<boolean>(false);
  const [browseLaunchReq, setBrowseLaunchReq] = useState<{ runner: RemoteRunnerInfo; agentType: string } | null>(null);
  const isWelcomeComposer = store.activeSession === null;
  const activeRemoteLaunch = isWelcomeComposer ? remoteLaunchTarget : null;
  const activeRemoteRunner = useMemo(
    () => (activeRemoteLaunch && agentHub ? agentHub.runners.find((r) => r.id === activeRemoteLaunch.runnerId) ?? null : null),
    [activeRemoteLaunch, agentHub],
  );
  const excludeRemoteOsmat = !isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile) && Boolean(activeRemoteRunner?.localDirect);
  const activeRemoteAgentId = useMemo(
    () => (activeRemoteLaunch ? resolveEffectiveRemoteAgent(activeRemoteLaunch.agentType, activeRemoteRunner, { excludeOsmat: excludeRemoteOsmat }) : ''),
    [activeRemoteLaunch, activeRemoteRunner, excludeRemoteOsmat],
  );
  const activeRemoteAgentLabel = useMemo(
    () =>
      activeRemoteLaunch
        ? (activeRemoteLaunch.agentLabel || formatRemoteAgentDisplayName(activeRemoteAgentId, activeRemoteRunner))
        : '',
    [activeRemoteAgentId, activeRemoteLaunch, activeRemoteRunner],
  );
  const hasCustomAdvanced = store.selectedAgentId !== 'osmat' || store.strengthProfile !== 'auto';
  const [advOpen, setAdvOpen] = useState<boolean>(hasCustomAdvanced);

  useEffect(() => {
    setRemoteModelId('');
  }, [activeRemoteAgentId, activeRemoteLaunch?.runnerId]);

  const draftScopeKey = `local:${store.activeSession?.sessionId || 'welcome'}`;
  const composerTextRef = useRef<string>(composerText);
  composerTextRef.current = composerText;

  // Synchronize per-session & Welcome drafts across unmounted/mounted composer instances without overwrite bleed
  useEffect(() => {
    syncComposerDraftScope(draftScopeKey, composerTextRef.current, (next) => {
      composerTextRef.current = next;
      store.setComposerText(next);
    });
  }, [draftScopeKey, store]);

  useEffect(() => {
    const timer = window.setTimeout(() => writeSessionDraft(draftScopeKey, composerText), 240);
    return () => window.clearTimeout(timer);
  }, [draftScopeKey, composerText]);

  useEffect(() => {
    if (hasCustomAdvanced) setAdvOpen(true);
  }, [hasCustomAdvanced]);

  const formRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const addWrapRef = useRef<HTMLDivElement | null>(null);
  const wsWrapRef = useRef<HTMLDivElement | null>(null);
  const gitWrapRef = useRef<HTMLDivElement | null>(null);
  const modelWrapRef = useRef<HTMLDivElement | null>(null);
  const effortWrapRef = useRef<HTMLDivElement | null>(null);
  const ctxWrapRef = useRef<HTMLDivElement | null>(null);
  const permWrapRef = useRef<HTMLDivElement | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const lastCompEndRef = useRef<number | null>(null);

  const strengthItems: ReadonlyArray<{ value: ModelStrengthProfile; label: string; desc: string }> = useMemo(
    () => [
      { value: 'auto', label: t.tierAuto, desc: t.tierAutoDesc },
      { value: 'strong-pi', label: t.tierPi, desc: t.tierPiDesc },
      { value: 'weak-omo', label: t.tierOmo, desc: t.tierOmoDesc },
    ],
    [t],
  );

  const currentModel = useMemo(
    () => store.models.find((m) => m.id === store.selectedModelId) ?? store.models[0],
    [store.models, store.selectedModelId],
  );
  const localEffort = effectiveComposerEffort(store.effortLevel, currentModel?.supportedEfforts);
  const effortLabel = composerEffortLabel(localEffort, isEn);
  const remoteModelOptions = useMemo(() => activeRemoteLaunch ? resolveRemoteAgentModelOptions(activeRemoteRunner, activeRemoteAgentId, {
    isEn, currentModelId: remoteModelId, fallbackOsmatModels: store.models,
  }) : [], [activeRemoteLaunch, activeRemoteRunner, activeRemoteAgentId, isEn, remoteModelId, store.models]);
  const remoteEffortChoices = useMemo(() => resolveRemoteEffortChoices(
    activeRemoteAgentId,
    remoteModelOptions.find((model) => model.id === remoteModelId),
  ), [activeRemoteAgentId, remoteModelId, remoteModelOptions]);
  const effectiveRemoteEffort = effectiveComposerEffort(remoteEffort, remoteEffortChoices.supported);
  const currentAgent = useMemo(
    () => store.agents.find((a) => a.id === store.selectedAgentId),
    [store.agents, store.selectedAgentId],
  );
  const currentWsPath = useMemo(() => {
    if (store.activeSession) {
      if (store.activeSession.workspacePath) {
        const raw = store.activeSession.workspacePath.trim();
        return raw === '.' ? '' : raw;
      }
      if (store.activeSession.workspaceLabel === '') return '';
    }
    const raw = (store.selectedWorkspacePath || '').trim();
    return raw === '.' ? '' : raw;
  }, [store.activeSession, store.selectedWorkspacePath]);

  const currentWsLabel = useMemo(() => {
    if (!currentWsPath) {
      const saved = (store.activeSession?.workspaceLabel ?? '').trim();
      return saved === '.' ? '' : saved;
    }
    const leaf = currentWsPath.split(/[/\\]/).filter(Boolean).pop() ?? '';
    return leaf === '.' ? '' : leaf;
  }, [currentWsPath, store.activeSession?.workspaceLabel]);

  const activeWorkspaceEntry = useMemo(
    () =>
      store.workspaces.find(
        (w) => w.path === store.selectedWorkspacePath || (currentWsPath && w.path.toLowerCase() === currentWsPath.toLowerCase()),
      ) ?? null,
    [currentWsPath, store.selectedWorkspacePath, store.workspaces],
  );
  const activeGitBranch = activeWorkspaceEntry?.gitBranch || (currentWsPath && currentWsPath === store.hostCapabilities.workspaceRoot ? store.hostCapabilities.gitBranch : undefined);
  const activeGitDirty = activeWorkspaceEntry?.gitDirtyCount ?? (currentWsPath && currentWsPath === store.hostCapabilities.workspaceRoot ? store.hostCapabilities.gitDirtyCount : undefined) ?? 0;
  const activeGitAhead = activeWorkspaceEntry?.gitAhead ?? 0;
  const activeGitBehind = activeWorkspaceEntry?.gitBehind ?? 0;

  const triggerLabel = useMemo(() => {
    const modelLabel = currentModel?.displayName || store.selectedModelId || t.selectModel;
    if (store.selectedAgentId !== 'osmat' && currentAgent) return `${currentAgent.label} · ${modelLabel}`;
    return modelLabel;
  }, [currentAgent, currentModel?.displayName, store.selectedAgentId, store.selectedModelId, t.selectModel]);

  useEffect(() => {
    if ((!stageVisible || folded) && openMenu !== null) setOpenMenu(null);
  }, [stageVisible, folded, openMenu]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (
        addWrapRef.current?.contains(target) ||
        wsWrapRef.current?.contains(target) ||
        gitWrapRef.current?.contains(target) ||
        modelWrapRef.current?.contains(target) ||
        effortWrapRef.current?.contains(target) ||
        ctxWrapRef.current?.contains(target) ||
        permWrapRef.current?.contains(target) ||
        targetEl?.closest('[data-composer-popover]')
      ) {
        return;
      }
      setOpenMenu(null);
    };
    const unregisterBack = registerOverlayBackHandler(() => setOpenMenu(null));
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregisterBack();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [openMenu]);

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) void attachFilesToComposerQuotes(files, store, isEn);
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLFormElement>) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      if (!dragHover) setDragHover(true);
    }
  };

  const handleDrop = (e: DragEvent<HTMLFormElement>) => {
    setDragHover(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      void attachFilesToComposerQuotes(e.dataTransfer.files, store, isEn);
    }
  };

  const handleTextareaPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void attachFilesToComposerQuotes(pastedImages, store, isEn);
    }
  };

  const localPermission = composerPermission(store.harnessMode === 'pi-sovereign' ? 'bypassPermissions' : 'auto');

  useEffect(() => {
    if (SUPPORTS_FIELD_SIZING) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const rawH = el.scrollHeight;
    el.style.height = `${Math.min(168, Math.max(30, rawH))}px`;
    el.style.overflowY = rawH > 168 ? 'auto' : 'hidden';
  }, [composerText]);

  const isCurrentSessionRunning = Boolean(
    store.activeSession && store.streamingRun?.sessionId === store.activeSession.sessionId,
  );
  const visibleApproval =
    store.pendingApproval &&
    (!store.pendingApproval.sessionId || store.pendingApproval.sessionId === store.activeSession?.sessionId)
      ? store.pendingApproval
      : null;

  if (folded && isMobile && !composerText.trim() && !isCurrentSessionRunning) {
    return (
      <>
        <ComposerApprovalBanner approval={visibleApproval} onResolve={(ok, allow) => void store.resolvePendingApproval(ok, allow)} />
        <ComposerFoldedPill
          onExpand={() => {
            onExpandFolded?.();
            window.requestAnimationFrame(() => textareaRef.current?.focus());
          }}
        />
      </>
    );
  }

  const hasText = composerText.trim().length > 0;
  const attachedImages = store.attachedImages ?? [];
  const canSendIdle = hasText || store.quotes.length > 0 || attachedImages.length > 0;

  const {
    acMatch, acIndex, setAcIndex, dismissAutocomplete, syncCursorFromTextarea, applyAutocompleteItem,
  } = useComposerAutocompleteController({
    composerText, composerTextRef, textareaRef, draftScopeKey, currentWsPath,
    disabled: false, agentId: activeRemoteLaunch ? activeRemoteAgentId : 'osmat',
    codexGoal: activeRemoteAgentId === 'codex' && activeRemoteRunner?.codexGoal,
    disableFileMention: Boolean(activeRemoteLaunch), isCurrentSessionRunning, store, isEn,
    writeDraft: writeSessionDraft,
  });

  const dispatchMidRunPrompt = (rawText: string, forceQueue = false) => {
    const text = rawText.trim();
    if (!text && store.quotes.length === 0 && attachedImages.length === 0) return;
    const activeSid = store.activeSession?.sessionId;
    const quotePrefix = store.quotes.length > 0
      ? `${store.quotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`).join('\n\n')}\n\n`
      : '';
    const fullText = `${quotePrefix}${text}`.trim();
    const queuedImgs = attachedImages.length > 0
      ? attachedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }))
      : undefined;
    composerTextRef.current = '';
    writeSessionDraft(draftScopeKey, '');
    store.setComposerText('');
    if (store.quotes.length > 0) store.clearQuotes();
    if (forceQueue || runningSend === 'queue') {
      if (queuedImgs) store.clearImageAttachments?.();
      store.enqueuePrompt(fullText, activeSid, queuedImgs);
      store.pushToast(locale === 'en' ? 'Queued for next turn' : '已排入下一轮自动发送');
    } else if (runningSend === 'stop-and-send') {
      if (queuedImgs) store.clearImageAttachments?.();
      void store.abortRun().then(() => store.sendPrompt(fullText, activeSid, queuedImgs ? { images: queuedImgs } : undefined));
    } else if (queuedImgs && queuedImgs.length > 0) {
      store.clearImageAttachments?.();
      store.enqueuePrompt(fullText, activeSid, queuedImgs);
      store.pushToast(locale === 'en' ? 'Image attachment queued for next turn' : '含图片附件的消息已排入下一轮自动发送');
    } else {
      void store.steerActiveRun(fullText);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isCurrentSessionRunning) {
      if (canSendIdle) dispatchMidRunPrompt(composerText);
      return;
    }
    if (!canSendIdle) return;
    if (activeRemoteLaunch && agentHub) {
      if (launchingRemoteRef.current) return;
      const runner = agentHub.runners.find((r) => r.id === activeRemoteLaunch.runnerId);
      if (!runner || !runner.online) {
        store.pushToast(isEn ? 'Target workstation is offline; pick another or switch to local.' : '目标工作站当前离线，请切换其他工作站或切回本机创建');
        return;
      }
      launchingRemoteRef.current = true;
      setLaunchingRemote(true);
      void Promise.resolve().then(() =>
        agentHub.launchWorkspaceSession(runner, activeRemoteLaunch.workspacePath, activeRemoteLaunch.label, {
          agentType: activeRemoteAgentId,
          onOpen: (runnerId, hubId) => {
            composerTextRef.current = '';
            writeSessionDraft(draftScopeKey, '');
            store.setComposerText('');
            if (store.quotes.length > 0) store.clearQuotes();
            for (const image of attachedImages) store.removeImageAttachment?.(image.id);
            setRemoteLaunchTarget(null);
            (onOpenRemoteSession ?? agentHub.selectRemoteSession)(runnerId, hubId);
          },
          ...prepareRemoteFirstMessage(composerText, store.quotes, attachedImages, Boolean(runner.codexGoal && activeRemoteAgentId === 'codex'), isEn),
          ...(remoteModelId ? { model: remoteModelId } : {}),
          ...(effectiveRemoteEffort ? { effort: effectiveRemoteEffort === 'xhigh' ? remoteEffortChoices.highest : effectiveRemoteEffort } : {}),
          permissionMode: remotePermissionMode,
        }))
        .catch((error: Error) => store.pushToast(error.message))
        .finally(() => {
          launchingRemoteRef.current = false;
          setLaunchingRemote(false);
        });
      return;
    }
    composerTextRef.current = '';
    writeSessionDraft(draftScopeKey, '');
    triggerOsmatHaptic('confirm');
    void store.sendPrompt();
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const nativeEvt = event.nativeEvent as KeyboardEvent & { keyCode?: number };
    if (
      nativeEvt.isComposing ||
      isComposingRef.current ||
      nativeEvt.keyCode === 229 ||
      (lastCompEndRef.current !== null && Math.abs(event.timeStamp - lastCompEndRef.current) < 50)
    ) {
      return;
    }
    if (acMatch && acMatch.items.length > 0) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setAcIndex((i) => (i + 1) % acMatch.items.length); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); setAcIndex((i) => (i - 1 + acMatch.items.length) % acMatch.items.length); return; }
      if (event.key === 'Escape') { event.preventDefault(); dismissAutocomplete(); return; }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.altKey)) {
        event.preventDefault();
        const chosen = acMatch.items[acIndex] ?? acMatch.items[0];
        if (chosen) applyAutocompleteItem(chosen, event.key === 'Tab' ? 'Tab' : 'Enter');
        return;
      }
    }
    if (isMobile) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!isCurrentSessionRunning && canSendIdle) formRef.current?.requestSubmit();
      else if (isCurrentSessionRunning && canSendIdle) dispatchMidRunPrompt(composerText, event.altKey);
    }
  };

  const handleAgentSelect = (nextAgentId: string) => {
    const target = store.agents.find((a) => a.id === nextAgentId);
    if (target && !target.available) {
      store.pushToast(
        locale === 'en' ? `${target.label} is not installed; keeping Osmat default` : `${target.label} 尚未安装，已保持使用默认引擎`,
      );
      store.setSelectedAgentId('osmat');
      return;
    }
    store.setSelectedAgentId(nextAgentId);
  };

  const runningSendBtnLabel =
    runningSend === 'queue' ? t.queueBtn : runningSend === 'stop-and-send' ? t.sendStopAndSend : t.steerBtn;

  const localPermissionControl = (
    <div ref={permWrapRef} className="composer-tier-wrap">
      <button
        type="button"
        className={`composer-tool-btn is-permission${openMenu === 'permission' || store.harnessMode === 'pi-sovereign' ? ' active' : ''}`}
        aria-expanded={openMenu === 'permission'} aria-label={isEn ? 'Permissions' : '权限'} title={isEn ? 'Permissions' : '权限'}
        onClick={() => setOpenMenu((prev) => (prev === 'permission' ? null : 'permission'))}
      >
        <IconShieldKey size={13} className="optical-icon" />
        <span className="composer-tool-label">{isEn ? localPermission.shortEn : localPermission.zh}</span>
        {!isMobile ? <ComposerCaret size={10} className="composer-tool-caret" /> : null}
      </button>
      {openMenu === 'permission' ? (
        <ComposerPermissionPopover store={store} isMobile={isMobile} anchorRef={permWrapRef} composerCardRef={formRef} onClose={() => setOpenMenu(null)} />
      ) : null}
    </div>
  );

  return (
    <>
      <ComposerApprovalBanner approval={visibleApproval} onResolve={(ok, allow) => void store.resolvePendingApproval(ok, allow)} />
      <ComposerQuotesTray quotes={store.quotes} onRemove={store.removeQuote} />
      <ComposerQueuedBar
        queuedPrompt={store.queuedPrompt}
        queuedPrompts={store.queuedPrompts}
        isRunning={isCurrentSessionRunning}
        onPromoteToSteer={(id) => void store.promoteQueuedPromptToSteer?.(id)}
        onRemoveItem={(id) => store.removeQueuedPrompt?.(id)}
        onCancel={() => store.enqueuePrompt('', store.activeSession?.sessionId)}
      />

      <div className={`remote-composer-shell${dragHover ? ' is-drag-hover' : ''}`}>
        <div className="composer-workspace-bar">
          <div ref={wsWrapRef} className="remote-attach-menu-wrap">
            <button
              type="button"
              className={`composer-workspace-pill${openMenu === 'workspace' ? ' active' : ''}${activeRemoteLaunch ? ' is-remote-target' : ''}`}
              aria-expanded={openMenu === 'workspace'}
              aria-label={t.pickWorkspace}
              title={activeRemoteLaunch ? `${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.displayPath || activeRemoteLaunch.label}` : (currentWsPath || t.pickWorkspace)}
              onClick={() => {
                if (isMobile) textareaRef.current?.blur();
                setOpenMenu((prev) => (prev === 'workspace' ? null : 'workspace'));
              }}
            >
              {activeRemoteLaunch ? (
                <IconMonitor size={13} className="optical-icon" />
              ) : (
                <IconFolder size={13} className="optical-icon" />
              )}
              <span className="composer-tool-label">
                {activeRemoteLaunch
                  ? `${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.label}`
                  : (currentWsLabel || (isEn ? 'Local Workspace' : '本机工作区'))}
              </span>
              {activeRemoteLaunch ? (
                <span className="composer-ws-origin-tag is-remote">
                  <AgentHubBrandIcon agent={activeRemoteAgentId} size={11} />
                  <span>{activeRemoteAgentLabel}</span>
                </span>
              ) : isWelcomeComposer ? (
                <span className="composer-ws-origin-tag is-local">{isEn ? 'Local' : '本机'}</span>
              ) : null}
              <ComposerCaret size={11} />
            </button>

            {openMenu === 'workspace' ? (
              <ComposerWorkspaceMenu
                store={store} agentHub={agentHub} isMobile={isMobile} anchorRef={wsWrapRef} composerCardRef={formRef}
                currentWsPath={currentWsPath} dovetPlugin={dovetPlugin} onOpenDovetStage={onOpenDovetStage}
                currentWsLabel={currentWsLabel} activeWorkspace={activeWorkspaceEntry} initialMode="workspaces"
                allowRemoteCreate={isWelcomeComposer}
                remoteLaunchTarget={activeRemoteLaunch}
                onSelectRemoteLaunchTarget={setRemoteLaunchTarget}
                onBrowseRemoteLaunchFolder={(runner, agentType) => setBrowseLaunchReq({ runner, agentType })}
                onOpenGatewaySettings={onOpenGatewaySettings}
                onDelegateToRunner={(runner) => { setOpenMenu(null); setDelegateRunner(runner); }}
                onClose={() => setOpenMenu(null)}
              />
            ) : null}
          </div>

          {!activeRemoteLaunch && activeGitBranch ? (
            <div ref={gitWrapRef} className="remote-attach-menu-wrap">
              <button
                type="button"
                className={`composer-workspace-pill composer-git-pill${openMenu === 'git' ? ' active' : ''}${activeGitDirty > 0 ? ' is-dirty' : ''}`}
                aria-expanded={openMenu === 'git'}
                aria-label={isEn ? `Git branch ${activeGitBranch}` : `Git 分支 ${activeGitBranch}`}
                title={
                  activeWorkspaceEntry?.gitLastCommitSubject
                    ? `${activeGitBranch} · ${activeWorkspaceEntry.gitLastCommitHash ?? ''} ${activeWorkspaceEntry.gitLastCommitSubject}`
                    : activeGitBranch
                }
                onClick={() => {
                  if (isMobile) textareaRef.current?.blur();
                  setOpenMenu((prev) => (prev === 'git' ? null : 'git'));
                }}
              >
                <IconBranch size={12} className="optical-icon" />
                <span className="composer-tool-label mono">{activeGitBranch}</span>
                {activeGitDirty > 0 ? (
                  <span className="composer-git-badge tabular" aria-label={`${activeGitDirty} 处未提交改动`}>
                    · {activeGitDirty}
                  </span>
                ) : null}
                {activeGitAhead > 0 ? <span className="composer-git-sync tabular">↑{activeGitAhead}</span> : null}
                {activeGitBehind > 0 ? <span className="composer-git-sync tabular">↓{activeGitBehind}</span> : null}
              </button>

              {openMenu === 'git' ? (
                <ComposerWorkspaceMenu
                  store={store} agentHub={agentHub} isMobile={isMobile} anchorRef={gitWrapRef} composerCardRef={formRef}
                  currentWsPath={currentWsPath} dovetPlugin={dovetPlugin} onOpenDovetStage={onOpenDovetStage}
                  currentWsLabel={currentWsLabel} activeWorkspace={activeWorkspaceEntry} initialMode="git"
                  onDelegateToRunner={(runner) => { setOpenMenu(null); setDelegateRunner(runner); }}
                  onClose={() => setOpenMenu(null)}
                />
              ) : null}
            </div>
          ) : null}
        </div>

        <form
          ref={formRef}
          className={`remote-composer-card${dragHover ? ' is-drag-hover' : ''}`}
          onSubmit={handleSubmit}
          onDragOver={handleDragOver}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragHover(false); }}
          onDrop={handleDrop}
        >
          <input ref={fileInputRef} type="file" multiple className="visually-hidden" onChange={handleFileInputChange} />
          <input ref={photoInputRef} type="file" accept="image/*" multiple hidden onChange={handleFileInputChange} />
          <label htmlFor="osmat-remote-prompt" className="visually-hidden">{t.composerPlaceholder}</label>
          <ComposerImageTray images={attachedImages} onRemove={(id) => store.removeImageAttachment?.(id)} />

          <ComposerSlashAndFileMenu
            match={acMatch} activeIndex={acIndex} onHoverIndex={setAcIndex} onSelect={applyAutocompleteItem} isEn={isEn}
            agentId={activeRemoteLaunch ? activeRemoteAgentId : 'osmat'}
            agentLabel={activeRemoteLaunch ? activeRemoteAgentLabel : undefined}
          />
          <div className="remote-composer-input-wrapper">
            <textarea
              ref={textareaRef}
              id="osmat-remote-prompt"
              rows={1}
              placeholder={
                activeRemoteLaunch
                  ? (isEn
                      ? `Start ${activeRemoteAgentLabel} on ${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.label}… (/ for commands)`
                      : `在 ${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.label} 使用 ${activeRemoteAgentLabel} 发起会话…（输入 / 呼出命令）`)
                  : isCurrentSessionRunning
                    ? t.composerPlaceholderRunning
                    : t.composerPlaceholder
              }
              value={composerText}
              onChange={(e) => { setAcIndex(0); store.setComposerText(e.target.value); syncCursorFromTextarea(e.target); }}
              onSelect={(e) => syncCursorFromTextarea(e.currentTarget)}
              onClick={(e) => syncCursorFromTextarea(e.currentTarget)}
              onKeyUp={(e) => syncCursorFromTextarea(e.currentTarget)}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={(e) => { isComposingRef.current = false; lastCompEndRef.current = e.timeStamp; syncCursorFromTextarea(e.currentTarget); }}
              onPaste={handleTextareaPaste}
              onKeyDown={handleTextareaKeyDown}
            />
          </div>

          <div className="remote-composer-toolbar">
            <div ref={addWrapRef} className="remote-attach-menu-wrap">
              <button
                type="button"
                className={`composer-tool-btn is-icon-only is-add-plus${openMenu === 'add' ? ' active' : ''}`}
                aria-expanded={openMenu === 'add'}
                aria-label={isEn ? 'Add context & attachments' : '添加上下文与附件'}
                title={isEn ? 'Add files, folders or context (drag files supported)' : '添加附件、文件或上下文（支持拖拽文件到对话框）'}
                onClick={() => setOpenMenu((prev) => (prev === 'add' ? null : 'add'))}
              >
                <IconPlus size={15} />
              </button>
              {openMenu === 'add' ? (
                <ComposerAddMenuPopover
                  store={store} dovetPlugin={dovetPlugin} currentWsLabel={currentWsLabel}
                  onOpenDovetStage={onOpenDovetStage} onTriggerFileUpload={() => fileInputRef.current?.click()}
                  onTriggerPhotoUpload={() => photoInputRef.current?.click()}
                  onOpenWorkspacePicker={() => {
                    setOpenMenu('workspace');
                  }}
                  isMobile={isMobile} anchorRef={addWrapRef} composerCardRef={formRef}
                  onClose={() => setOpenMenu(null)}
                />
              ) : null}
            </div>

            <div className="remote-composer-left">
              {activeRemoteLaunch ? (
                <>
                  <ComposerRemoteLaunchToolbarLeft
                    runner={activeRemoteRunner} agentId={activeRemoteAgentId} agentLabel={activeRemoteAgentLabel}
                    excludeOsmat={excludeRemoteOsmat} selectedModelId={remoteModelId} effort={effectiveRemoteEffort}
                    modelOptions={remoteModelOptions} supportedEfforts={remoteEffortChoices.supported}
                    openMenu={openMenu} isEn={isEn} isMobile={isMobile} composerCardRef={formRef}
                    onToggleMenu={(m) => setOpenMenu((prev) => (prev === m ? null : m))}
                    onSelectAgent={(choice) => setRemoteLaunchTarget((prev) => (prev ? { ...prev, agentType: choice.id, agentLabel: choice.shortLabel } : prev))}
                    onSelectModel={setRemoteModelId} onSelectEffort={setRemoteEffort} onCloseMenu={() => setOpenMenu(null)}
                  />
                  {isMobile ? (
                    <ComposerRemoteLaunchPermissionControl
                      permissionMode={remotePermissionMode} openMenu={openMenu} isEn={isEn} isMobile={isMobile}
                      composerCardRef={formRef} onToggleMenu={(m) => setOpenMenu((prev) => (prev === m ? null : m))}
                      onSelectPermission={setRemotePermissionMode} onCloseMenu={() => setOpenMenu(null)}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <div ref={modelWrapRef} className="composer-tier-wrap" style={{ minWidth: 0 }}>
                    <button
                      type="button"
                      className={`composer-tool-btn is-model${openMenu === 'model' ? ' active' : ''}`}
                      aria-expanded={openMenu === 'model'} aria-label={t.selectModel}
                      onClick={() => setOpenMenu((prev) => (prev === 'model' ? null : 'model'))}
                    >
                      <ModelVendorIcon modelId={currentModel?.id || store.selectedModelId} provider={currentModel?.provider} displayName={currentModel?.displayName} size={15} />
                      <span className="composer-model-label">{triggerLabel}</span>
                      {hasCustomAdvanced ? <span className="composer-custom-dot" aria-hidden="true" /> : null}
                      <ComposerCaret size={11} className="composer-tool-caret" />
                    </button>
                    {openMenu === 'model' ? (
                      <ComposerModelPopover
                        store={store} magpiePlugin={magpiePlugin} isMobile={isMobile} anchorRef={modelWrapRef}
                        composerCardRef={formRef} advOpen={advOpen} onAdvOpenChange={setAdvOpen}
                        strengthItems={strengthItems} onSelectAgent={handleAgentSelect} onClose={() => setOpenMenu(null)}
                      />
                    ) : null}
                  </div>

                  <div ref={effortWrapRef} className="composer-tier-wrap">
                    <button
                      type="button"
                      className={`composer-tool-btn is-effort${openMenu === 'effort' ? ' active' : ''}`}
                      aria-expanded={openMenu === 'effort'} aria-label={isEn ? 'Thinking Effort' : '思考强度'} title={isEn ? 'Thinking Effort' : '思考强度'}
                      onClick={() => setOpenMenu((prev) => (prev === 'effort' ? null : 'effort'))}
                    >
                      <IconSpark size={13} className="optical-icon" />
                      <span className="composer-tool-label">{effortLabel}</span>
                      <ComposerCaret size={10} className="composer-tool-caret" />
                    </button>
                    {openMenu === 'effort' ? (
                      <ComposerEffortPopover value={localEffort} supported={currentModel?.supportedEfforts} onSelect={store.setEffortLevel}
                        isMobile={isMobile} anchorRef={effortWrapRef} composerCardRef={formRef} onClose={() => setOpenMenu(null)} />
                    ) : null}
                  </div>

                  {isMobile ? localPermissionControl : null}
                </>
              )}
            </div>

            <div className="remote-composer-actions">
              {activeRemoteLaunch ? (
                !isMobile ? (
                  <ComposerRemoteLaunchPermissionControl
                    permissionMode={remotePermissionMode} openMenu={openMenu} isEn={isEn} isMobile={isMobile}
                    composerCardRef={formRef} onToggleMenu={(m) => setOpenMenu((prev) => (prev === m ? null : m))}
                    onSelectPermission={setRemotePermissionMode} onCloseMenu={() => setOpenMenu(null)}
                  />
                ) : null
              ) : (
                <>
                  {!isMobile ? localPermissionControl : null}

                  <div ref={ctxWrapRef} className="composer-ctx-ring-slot">
                    <ComposerContextRing
                      store={store} composerDraft={composerText} open={openMenu === 'context'}
                      onToggle={() => setOpenMenu((prev) => (prev === 'context' ? null : 'context'))}
                      onClose={() => setOpenMenu(null)} isMobile={isMobile} composerCardRef={formRef}
                    />
                  </div>
                </>
              )}

              {isCurrentSessionRunning ? (
                <>
                  {canSendIdle ? (
                    <button type="button" className="composer-steer-btn" onClick={() => dispatchMidRunPrompt(composerText)}>
                      <span>{runningSendBtnLabel}</span>
                    </button>
                  ) : null}
                  <button type="button" className="remote-interrupt-btn" onClick={() => void store.abortRun()} aria-label={t.stopBtn}>
                    <IconStop size={13} />
                    <span>{t.stopBtn}</span>
                  </button>
                </>
              ) : (
                <button type="submit" className="remote-send-btn" disabled={!canSendIdle || launchingRemote} aria-label={t.sendBtn} title={t.sendBtn}>
                  <IconArrowUp size={15} />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>

      <ComposerDelegateFolderModal
        agentHub={agentHub}
        delegateRunner={delegateRunner}
        store={store}
        composerText={composerText}
        onClearDraft={() => {
          composerTextRef.current = '';
          writeSessionDraft(draftScopeKey, '');
          store.setComposerText('');
        }}
        onClose={() => setDelegateRunner(null)}
      />

      <AgentHubRemoteFolderModal
        open={browseLaunchReq !== null}
        runnerId={browseLaunchReq?.runner.id ?? ''}
        runnerLabel={browseLaunchReq?.runner.deviceName || browseLaunchReq?.runner.id || ''}
        onClose={() => setBrowseLaunchReq(null)}
        onToast={store.pushToast}
        onSelected={({ workspacePath, displayPath, label }) => {
          if (!browseLaunchReq) return;
          const resolvedAgent = resolveEffectiveRemoteAgent(browseLaunchReq.agentType, browseLaunchReq.runner);
          setRemoteLaunchTarget({
            runnerId: browseLaunchReq.runner.id,
            runnerName: browseLaunchReq.runner.deviceName || browseLaunchReq.runner.id,
            workspacePath,
            displayPath,
            label,
            agentType: resolvedAgent,
            agentLabel: formatRemoteAgentDisplayName(resolvedAgent, browseLaunchReq.runner),
          });
          setBrowseLaunchReq(null);
        }}
      />
    </>
  );
});
