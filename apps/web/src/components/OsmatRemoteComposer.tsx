import {
  Suspense, lazy, memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { expandSlashCommandPrompt } from '@osmat/harness';
import { MAX_IMAGE_FILE_BYTES, MAX_IMAGE_TOTAL_BYTES, supportedReasoningEffort, type ModelStrengthProfile } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { AUTO_APPROVE_CATEGORIES, countEnabledAutoApprove, localComposerPermission } from '../lib/composerPermissions';
import {
  clearAcceptedLocalDraft,
  formatQuotedPrompt,
  shouldClearSubmittedDraft,
  submitRemoteWorkspaceLaunch,
} from '../lib/composerSubmitPreflight';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  buildCleanRunnerWorkspaces,
  formatRemoteAgentDisplayName,
  normalizeReadableWorkspacePath,
  resolveRemoteAgentModelOptions,
} from '../lib/agenthubWorkspaceFormat';
import { useRemoteComposerPreferences, useRemoteLaunchTarget } from '../state/useRemoteComposerPreferences';
import { useComposerText } from '../state/ephemeralStores';
import { getNativeApprovalsList, nativeApprovalKey, selectSessionNativeApproval } from '../state/nativeApprovalStore';
import { triggerOsmatHaptic, type RunningSendMode } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { useDraftPersistence, writeSessionDraft } from '../utils/experienceContinuity';
import { useInterventionFocusHandoff } from '../utils/interventionFocus';
import { useComboboxAria } from '../utils/useAccessibleOverlay';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useTextareaAutoResize } from '../utils/useTextareaAutoResize';
import {
  ComposerApprovalBanner, ComposerDelegateFolderModal,
  ComposerFoldedPill, ComposerImageTray, ComposerQueuedBar, ComposerQuotesTray,
  resetComposerDraftScopeForTest, syncComposerDraftScope, useOsmatComposerAttachmentIntake,
} from './ComposerAuxiliaryBars';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { ComposerContextRing } from './ComposerContextRing';
import { runningSendIntent } from '../lib/sendIntent';
import { ComposerModelControl } from './ComposerEffortOptions';
import { ComposerModelList } from './ComposerModelPopover';
import { ComposerRemoteLaunchPermissionControl, RemoteModelControl } from './ComposerRemoteControls';
import { ComposerRemoteAgentPopover, type RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import { ComposerInput, ComposerPermissionButton, ComposerToolbar, useComposerVoice } from './ComposerToolbar';
import { ComposerAddMenuPopover, ComposerPermissionPopover } from './ComposerToolsPopovers';
import { ComposerSlashAndFileMenu, useComposerAutocompleteController } from './ComposerSlashAndFileMenu';
import { ComposerWorkspaceMenu } from './ComposerWorkspaceMenu';
const AgentHubRemoteFolderModal = lazy(() =>
  import('./AgentHubRemoteFolderModal').then((m) => ({ default: m.AgentHubRemoteFolderModal })),
);
import { IconBranch, IconChevronDown, IconFolder, IconMonitor, IconPlus } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export { resetComposerDraftScopeForTest, syncComposerDraftScope };

function buildTargetScopeKey(
  draftScopeKey: string,
  runnerId: string,
  workspacePath: string,
  remoteAgentId: string,
  localAgentId: string,
): string {
  return JSON.stringify([draftScopeKey, runnerId, workspacePath, remoteAgentId, localAgentId || 'osmat']);
}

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
  stageVisible = true, folded = false, runningSend, onExpandFolded, initialRemoteLaunchTarget = null,
}: OsmatRemoteComposerProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const composerText = useComposerText();
  const [openMenu, setOpenMenu] = useState<'add' | 'workspace' | 'git' | 'model' | 'remote-agent' | 'remote-model' | 'remote-permission' | 'context' | 'permission' | null>(null);
  const preserveWorkspaceScopeRef = useRef<string | null>(null);
  const [delegateRunner, setDelegateRunner] = useState<RemoteRunnerInfo | null>(null);
  const [launchingRemote, setLaunchingRemote] = useState<boolean>(false);
  const launchingRemoteRef = useRef<boolean>(false);
  const [browseLaunchReq, setBrowseLaunchReq] = useState<{ runner: RemoteRunnerInfo; agentType: string } | null>(null);
  const isWelcomeComposer = store.activeSession === null;
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const desktop = !isPlatformGateway && !isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const canReconcileRemoteTarget = Boolean(
    agentHub &&
      !agentHub.fromCache &&
      !agentHub.loading &&
      !agentHub.error &&
      !agentHub.snapshotPartial &&
      agentHub.browserOnline &&
      (agentHub.lastSyncedAt != null || agentHub.runners.length > 0),
  );
  const [remoteLaunchTarget, setRemoteLaunchTarget] = useRemoteLaunchTarget(
    initialRemoteLaunchTarget, agentHub?.runners, isWelcomeComposer && stageVisible && Boolean(agentHub?.configured), desktop, isPlatformGateway, canReconcileRemoteTarget,
  );
  const activeRemoteLaunch = isWelcomeComposer ? remoteLaunchTarget : null;
  const activeRemoteRunner = useMemo(
    () => (activeRemoteLaunch && agentHub ? agentHub.runners.find((r) => r.id === activeRemoteLaunch.runnerId) ?? null : null),
    [activeRemoteLaunch, agentHub],
  );
  const activeRemoteAgentId = activeRemoteLaunch?.agentType ?? '';
  const draftScopeKey = `local:${store.activeSession?.sessionId || 'welcome'}`;
  const targetScopeKey = buildTargetScopeKey(
    draftScopeKey,
    activeRemoteLaunch?.runnerId ?? '',
    activeRemoteLaunch?.workspacePath ?? '',
    activeRemoteAgentId,
    store.selectedAgentId,
  );
  useEffect(() => {
    if (!stageVisible || !desktop || agentHub?.fromCache || !activeRemoteRunner?.localDirect || activeRemoteAgentId !== 'osmat' || !activeRemoteLaunch) return;
    const folder = buildCleanRunnerWorkspaces(activeRemoteRunner).find(item =>
      item.wireWorkspaceId === activeRemoteLaunch.workspacePath || item.displayPath === activeRemoteLaunch.workspacePath);
    setRemoteLaunchTarget(null);
    store.setSelectedAgentId('osmat');
    if (folder) {
      if (folder.displayPath !== normalizeReadableWorkspacePath(store.selectedWorkspacePath)) void store.selectWorkspacePath(folder.displayPath);
    } else {
      const nextScopeKey = buildTargetScopeKey(draftScopeKey, '', '', '', 'osmat');
      preserveWorkspaceScopeRef.current = nextScopeKey !== targetScopeKey ? nextScopeKey : null;
      setOpenMenu('workspace');
    }
  }, [activeRemoteAgentId, activeRemoteLaunch, activeRemoteRunner, agentHub?.fromCache, desktop, draftScopeKey, stageVisible, store, setRemoteLaunchTarget, targetScopeKey]);
  const activeRemoteAgentLabel = useMemo(
    () =>
      activeRemoteLaunch
        ? activeRemoteLaunch.agentLabel || formatRemoteAgentDisplayName(activeRemoteAgentId, activeRemoteRunner)
        : '',
    [activeRemoteAgentId, activeRemoteLaunch, activeRemoteRunner],
  );
  const hasCustomAdvanced = store.selectedAgentId !== 'osmat' || store.strengthProfile !== 'auto';
  const [advOpen, setAdvOpen] = useState<boolean>(hasCustomAdvanced);

  const draftScopeKeyRef = useRef<string>(draftScopeKey);
  draftScopeKeyRef.current = draftScopeKey;
  const composerTextRef = useRef<string>(composerText);
  composerTextRef.current = composerText;

  // Synchronize per-session & Welcome drafts across unmounted/mounted composer instances without overwrite bleed
  const { setComposerText } = store;
  useLayoutEffect(() => {
    syncComposerDraftScope(draftScopeKey, composerTextRef.current, (next) => {
      composerTextRef.current = next;
      setComposerText(next);
    });
  }, [draftScopeKey, composerText, setComposerText]);
  useDraftPersistence(draftScopeKey, composerText, composerTextRef);

  useEffect(() => {
    if (hasCustomAdvanced) setAdvOpen(true);
  }, [hasCustomAdvanced]);

  const formRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const addWrapRef = useRef<HTMLDivElement | null>(null);
  const wsWrapRef = useRef<HTMLDivElement | null>(null);
  const agentWrapRef = useRef<HTMLDivElement | null>(null);
  const gitWrapRef = useRef<HTMLDivElement | null>(null);
  const permWrapRef = useRef<HTMLDivElement | null>(null);

  const strengthItems: ReadonlyArray<{ value: ModelStrengthProfile; label: string; desc: string }> = useMemo(
    () => [
      { value: 'auto', label: t.tierAuto, desc: t.tierAutoDesc },
      { value: 'strong-pi', label: t.tierPi, desc: t.tierPiDesc },
      { value: 'weak-omo', label: t.tierOmo, desc: t.tierOmoDesc },
    ],
    [t],
  );

  const currentModel = useMemo(
    () => store.models.find((m) => m.id === store.selectedModelId) ?? (!store.selectedModelId ? store.models[0] : undefined),
    [store.models, store.selectedModelId],
  );
  const localEffort = supportedReasoningEffort(store.effortLevel, currentModel?.supportedEfforts);
  const remoteCatalog = useMemo(() => activeRemoteLaunch ? resolveRemoteAgentModelOptions(activeRemoteRunner, activeRemoteAgentId, {
    isEn, fallbackOsmatModels: store.models,
  }) : [], [activeRemoteLaunch, activeRemoteRunner, activeRemoteAgentId, isEn, store.models]);
  const {
    selectedModel: remoteModelId, modelOptions: remoteModelOptions, supportedEfforts: remoteEfforts,
    effectiveEffort: effectiveRemoteEffort, permissionMode: remotePermissionMode,
    setSelectedModel: setRemoteModelId, setEffort: setRemoteEffort, setPermissionMode: setRemotePermissionMode,
  } = useRemoteComposerPreferences({
    runnerId: activeRemoteLaunch?.runnerId ?? '', agent: activeRemoteAgentId, workspacePath: activeRemoteLaunch?.workspacePath ?? '',
  }, remoteCatalog, stageVisible);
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

  const workspaceLabel = activeRemoteLaunch
    ? activeRemoteRunner?.localDirect ? activeRemoteLaunch.label : `${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.label}`
    : currentWsLabel || t.localWorkspace;
  const localTag = !activeRemoteLaunch && isWelcomeComposer && currentWsLabel ? t.localLabel : '';
  const agentLabel = activeRemoteAgentLabel || (currentAgent?.id === 'osmat' ? 'Osmat' : currentAgent?.label || store.selectedAgentId);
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

  const isCurrentSessionRunning = Boolean(
    store.activeSession && store.streamingRun?.sessionId === store.activeSession.sessionId,
  );
  const attachedImages = store.attachedImages ?? [];
  const intakeScopeKey = activeRemoteLaunch
    ? `${draftScopeKey}|remote:${activeRemoteLaunch.runnerId}|${activeRemoteLaunch.workspacePath}|${activeRemoteLaunch.agentType}`
    : `${draftScopeKey}|local`;
  const intakeScopeKeyRef = useRef<string>(intakeScopeKey);
  intakeScopeKeyRef.current = intakeScopeKey;
  const canSendIdle = Boolean(composerText.trim() || store.quotes.length || attachedImages.length);
  const imeGuard = useImeCompositionGuard({ scopeKey: stageVisible ? draftScopeKey : null });
  const voice = useComposerVoice(
    stageVisible && !launchingRemote
      ? JSON.stringify([draftScopeKey, activeRemoteLaunch?.runnerId, activeRemoteLaunch?.workspacePath ?? currentWsPath,
        activeRemoteLaunch ? activeRemoteAgentId : store.selectedAgentId])
      : null,
    textareaRef, locale, store.setComposerText, store.pushToast, imeGuard,
  );
  const collapsed = folded && isMobile && !canSendIdle && !isCurrentSessionRunning && !voice.active;
  useEffect(() => {
    if (!stageVisible || collapsed) {
      imeGuard.reset();
      setOpenMenu(null);
    }
  }, [stageVisible, collapsed, imeGuard]);

  const activeAutocompleteAgentId = activeRemoteLaunch ? activeRemoteAgentId : (store.selectedAgentId || 'osmat');
  const prevTargetScopeKeyRef = useRef<string>(targetScopeKey);
  useEffect(() => {
    if (prevTargetScopeKeyRef.current === targetScopeKey) return;
    prevTargetScopeKeyRef.current = targetScopeKey;
    const preservedScope = preserveWorkspaceScopeRef.current;
    preserveWorkspaceScopeRef.current = null;
    if (preservedScope === targetScopeKey) return;
    setOpenMenu(null);
  }, [targetScopeKey]);

  useEffect(() => {
    if (!openMenu) {
      preserveWorkspaceScopeRef.current = null;
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (
        addWrapRef.current?.contains(target) ||
        wsWrapRef.current?.contains(target) ||
        gitWrapRef.current?.contains(target) ||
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

  useTextareaAutoResize(textareaRef, composerText, stageVisible && !collapsed);

  const visibleApproval = selectSessionNativeApproval(
    getNativeApprovalsList(store),
    store.activeSession?.sessionId,
    store.pendingApproval,
  );
  useInterventionFocusHandoff({
    activeKeys: visibleApproval ? [visibleApproval.id] : [],
    getContainer: () => (typeof document !== 'undefined' ? document.getElementById('osmat-approval-banner')?.parentElement ?? null : null),
    getFallbackTarget: () => textareaRef.current ?? (typeof document !== 'undefined' ? document.querySelector<HTMLElement>('.remote-composer-folded') : null),
  });

  const remoteNativeCommands = activeRemoteLaunch
    && agentHub?.activeSession?.runnerId === activeRemoteLaunch.runnerId
    && agentHub.activeSession.agent === activeRemoteAgentId
    ? agentHub.activeNativeCommands
    : undefined;
  const {
    acMatch, acIndex, setAcIndex, setCursorIndex, dismissAutocomplete, syncCursorFromTextarea, applyAutocompleteItem,
  } = useComposerAutocompleteController({
    composerText, composerTextRef, textareaRef, draftScopeKey, currentWsPath,
    disabled: collapsed || voice.active, agentId: activeAutocompleteAgentId,
    codexGoal: activeRemoteAgentId === 'codex' && activeRemoteRunner?.codexGoal,
    nativeCommands: remoteNativeCommands,
    disableFileMention: Boolean(activeRemoteLaunch), isCurrentSessionRunning, store, isEn,
    writeDraft: writeSessionDraft,
  });
  const {
    dragHover, setDragHover, handleFileInputChange, handleDragOver, handleDrop, handleTextareaPaste,
  } = useOsmatComposerAttachmentIntake({
    store, isEn, attachedImages, draftScopeKey, draftScopeKeyRef, intakeScopeKey, intakeScopeKeyRef,
    composerTextRef, textareaRef,
    onPasteCursorChange: (nextCursor) => { setAcIndex(0); setCursorIndex(nextCursor); },
    activeRemoteLaunch, activeRemoteRunner, activeRemoteAgentId, remoteModelId,
    effectiveRemoteEffort, remotePermissionMode,
  });
  const acCombobox = useComboboxAria({
    open: Boolean(acMatch && acMatch.items.length > 0),
    activeIndex: acIndex,
    itemCount: acMatch?.items.length ?? 0,
  });

  if (collapsed) {
    return (
      <>
        <ComposerApprovalBanner approval={visibleApproval} onResolve={(ok, allow) => void store.resolvePendingApproval(ok, allow, visibleApproval ? nativeApprovalKey(visibleApproval) : undefined)} />
        <div className="composer-folded-row">
          <ComposerFoldedPill
            onExpand={() => {
              onExpandFolded?.();
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }}
          />
        </div>
      </>
    );
  }

  const checkLocalImages = () => {
    if (attachedImages.every(image => image.sizeBytes <= MAX_IMAGE_FILE_BYTES) &&
      attachedImages.reduce((sum, image) => sum + image.sizeBytes, 0) <= MAX_IMAGE_TOTAL_BYTES) return true;
    store.pushToast(isEn ? 'Use up to 5 MiB per image and 20 MiB in total.' : '本机图片每张不超过 5 MiB，合计不超过 20 MiB');
    return false;
  };

  const dispatchMidRunPrompt = (rawText: string, alternate = false) => {
    imeGuard.reset();
    const trimmed = rawText.trim();
    const text = trimmed ? expandSlashCommandPrompt(trimmed, store.commands ?? []).text : '';
    if (!canSendIdle || !checkLocalImages()) return;
    const activeSid = store.activeSession?.sessionId;
    const fullText = formatQuotedPrompt(text, store.quotes);
    const queuedImgs = attachedImages.length > 0
      ? attachedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }))
      : undefined;
    const submittedDraft = composerTextRef.current;
    const submittedScopeKey = draftScopeKey;
    const submittedSessionId = activeSid ?? '';
    const submittedQuoteIds = store.quotes.map((q) => q.id);
    const submittedImageIds = attachedImages.map((img) => img.id);
    const clearSubmitted = () => {
      const clearLiveText = draftScopeKeyRef.current === submittedScopeKey
        && shouldClearSubmittedDraft(composerTextRef.current, submittedDraft);
      clearAcceptedLocalDraft(submittedScopeKey, submittedDraft, draftScopeKeyRef.current, composerTextRef);
      if (clearLiveText) store.setComposerText('');
      if (submittedQuoteIds.length > 0) store.clearQuotes(submittedSessionId, submittedQuoteIds);
      if (submittedImageIds.length > 0) store.clearImageAttachments?.(submittedSessionId, submittedImageIds);
    };
    if (runningSendIntent(runningSend, alternate) === 'queue') {
      store.enqueuePrompt(fullText, activeSid, queuedImgs);
      clearSubmitted();
      store.pushToast(locale === 'en' ? 'Queued for next turn' : '已排入下一轮自动发送');
    } else {
      void store.steerActiveRun(fullText, queuedImgs, { targetSessionId: activeSid, onAccepted: clearSubmitted });
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    imeGuard.reset();
    if (voice.active) return;
    if (isCurrentSessionRunning) {
      if (canSendIdle) dispatchMidRunPrompt(composerText);
      return;
    }
    if (!canSendIdle) return;
    if (activeRemoteLaunch) {
      submitRemoteWorkspaceLaunch({
        activeRemoteLaunch, activeRemoteAgentId, agentHub, desktop, isPlatformGateway, isEn, store, composerText,
        composerTextRef, draftScopeKey, draftScopeKeyRef, attachedImages, remoteModelId, effectiveRemoteEffort,
        remotePermissionMode, launchingRemoteRef, setLaunchingRemote, setOpenMenu, onOpenRemoteSession,
      });
      return;
    }
    if (isPlatformGateway) {
      store.pushToast(isEn ? 'Select an online workstation and folder first.' : '请先选择一个在线工作站与工作目录');
      setOpenMenu('workspace');
      return;
    }
    if (!checkLocalImages()) return;
    const submittedDraft = composerTextRef.current;
    const submittedScopeKey = draftScopeKey;
    void store.sendPrompt(undefined, undefined, {
      onAccepted: () => {
        triggerOsmatHaptic('confirm');
        clearAcceptedLocalDraft(submittedScopeKey, submittedDraft, draftScopeKeyRef.current, composerTextRef);
      },
    });
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (imeGuard.isComposingKeyEvent(event)) return;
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
    const modKey = event.ctrlKey || event.metaKey;
    if ((isMobile && !modKey) || voice.active) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (!isCurrentSessionRunning && canSendIdle) formRef.current?.requestSubmit();
      else if (isCurrentSessionRunning && canSendIdle) dispatchMidRunPrompt(composerText, modKey);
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

  const queueDefault = runningSendIntent(runningSend) === 'queue';

  const localPermissionControl = (
    <div ref={permWrapRef} className="composer-tier-wrap">
      <ComposerPermissionButton
        mode={localComposerPermission(store.harnessMode).id}
        autoApproveCount={countEnabledAutoApprove(store.settings?.autoApprove)} autoApproveTotal={AUTO_APPROVE_CATEGORIES.length}
        isEn={isEn} open={openMenu === 'permission'} onClick={() => setOpenMenu(prev => prev === 'permission' ? null : 'permission')}
      />
      {openMenu === 'permission' ? (
        <ComposerPermissionPopover store={store} isMobile={isMobile} anchorRef={permWrapRef} composerCardRef={formRef} onClose={() => setOpenMenu(null)} />
      ) : null}
    </div>
  );

  return (
    <>
      <ComposerApprovalBanner approval={visibleApproval} onResolve={(ok, allow) => void store.resolvePendingApproval(ok, allow, visibleApproval ? nativeApprovalKey(visibleApproval) : undefined)} />
      <ComposerQuotesTray quotes={store.quotes} onRemove={store.removeQuote} />
      <ComposerQueuedBar
        queuedPrompt={store.queuedPrompt}
        queuedPrompts={store.queuedPrompts}
        onPromoteToSteer={store.streamingRun && (!isCurrentSessionRunning || store.connectionMode === 'browser-local')
          ? undefined : store.promoteQueuedPromptToSteer}
        onRemoveItem={(id) => store.removeQueuedPrompt?.(id)}
        onCancel={() => store.enqueuePrompt('', store.activeSession?.sessionId)}
      />

      <div className={`remote-composer-shell${dragHover ? ' is-drag-hover' : ''}`}>
        <div className="composer-workspace-bar">
          <div ref={wsWrapRef} className="remote-attach-menu-wrap">
            <button
              type="button"
              className={`composer-workspace-pill${openMenu === 'workspace' ? ' active' : ''}`}
              aria-expanded={openMenu === 'workspace'}
              aria-label={[t.pickWorkspace, workspaceLabel, localTag].filter(Boolean).join(' · ')}
              title={activeRemoteLaunch ? `${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.displayPath || activeRemoteLaunch.label}` : (currentWsPath || t.pickWorkspace)}
              onClick={() => {
                if (isMobile) textareaRef.current?.blur();
                setOpenMenu((prev) => (prev === 'workspace' ? null : 'workspace'));
              }}
            >
              {activeRemoteLaunch ? (
                <IconMonitor size={15} />
              ) : (
                <IconFolder size={15} />
              )}
              <span className="composer-tool-label">{workspaceLabel}</span>
              {localTag && <span className="composer-ws-origin-tag">{localTag}</span>}
              <IconChevronDown size={12} />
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

          {isWelcomeComposer ? (
            <div ref={agentWrapRef} className="remote-attach-menu-wrap" data-composer-popover="remote-agent-trigger">
              <button type="button" className="composer-workspace-pill is-remote-agent-trigger"
                aria-expanded={openMenu === 'remote-agent'}
                aria-label={`${t.selectRemoteAgent} · ${agentLabel}`}
                onClick={() => {
                  if (isMobile) textareaRef.current?.blur();
                  if (openMenu !== 'remote-agent' && agentHub?.configured) void agentHub.refreshSnapshot({ silent: true, forceHello: true });
                  setOpenMenu(prev => prev === 'remote-agent' ? null : 'remote-agent');
                }}>
                <AgentHubBrandIcon agent={activeRemoteAgentId || store.selectedAgentId} size={16} />
                <span className="composer-tool-label">{agentLabel}</span>
                <IconChevronDown size={12} />
              </button>
              {openMenu === 'remote-agent' && (
                <ComposerRemoteAgentPopover
                  runners={agentHub?.runners ?? []} localAgents={store.agents} desktop={desktop} verifiedLocalRunnerId={agentHub?.verifiedLocalRunnerId}
                  hideLocalAgents={isPlatformGateway}
                  currentRunnerId={activeRemoteLaunch?.runnerId} currentAgentId={activeRemoteAgentId || store.selectedAgentId}
                  isEn={isEn} isMobile={isMobile} anchorRef={agentWrapRef} onClose={() => setOpenMenu(null)}
                  onOpenWorkstationSettings={() => {
                    setOpenMenu(null);
                    if (onOpenGatewaySettings) onOpenGatewaySettings();
                    else store.setSettingsOpen(true);
                  }}
                  onSelectLocal={id => {
                    setRemoteLaunchTarget(null);
                    handleAgentSelect(id);
                    setOpenMenu(null);
                  }}
                  onSelectRemote={(runner, choice) => {
                    const sameDevice = activeRemoteLaunch?.runnerId === runner.id;
                    const folders = buildCleanRunnerWorkspaces(runner);
                    const folder = folders.find(item => runner.localDirect && item.displayPath === normalizeReadableWorkspacePath(currentWsPath))
                      ?? (folders.length === 1 ? folders[0] : undefined);
                    const target = sameDevice ? activeRemoteLaunch : {
                      runnerId: runner.id, runnerName: runner.deviceName || runner.id, workspacePath: folder?.wireWorkspaceId ?? '',
                      displayPath: folder?.displayPath, label: folder?.name ?? t.pickWorkspace,
                    };
                    setRemoteLaunchTarget({ ...target, agentType: choice.id, agentLabel: choice.shortLabel });
                    if (!target.workspacePath) {
                      const nextScopeKey = buildTargetScopeKey(
                        draftScopeKey,
                        target.runnerId,
                        target.workspacePath,
                        choice.id,
                        store.selectedAgentId,
                      );
                      preserveWorkspaceScopeRef.current = nextScopeKey !== targetScopeKey ? nextScopeKey : null;
                    } else {
                      preserveWorkspaceScopeRef.current = null;
                    }
                    setOpenMenu(target.workspacePath ? null : 'workspace');
                  }}
                />
              )}
            </div>
          ) : null}
          {!activeRemoteLaunch && activeGitBranch ? (
            <div ref={gitWrapRef} className="remote-attach-menu-wrap">
              <button
                type="button"
                className={`composer-workspace-pill composer-git-pill${openMenu === 'git' ? ' active' : ''}${activeGitDirty > 0 ? ' is-dirty' : ''}`}
                aria-expanded={openMenu === 'git'}
                aria-label={`${t.gitBranch} ${activeGitBranch}`}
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
                <IconBranch size={14} />
                <span className="composer-tool-label mono">{activeGitBranch}</span>
                {activeGitDirty > 0 ? (
                  <span className="composer-git-badge tabular" aria-label={`${t.gitChanges} ${activeGitDirty}`}>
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
          <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileInputChange} />
          <input ref={photoInputRef} type="file" accept="image/*" multiple hidden onChange={handleFileInputChange} />
          <label htmlFor="osmat-remote-prompt" className="visually-hidden">{t.composerPlaceholder}</label>

          <ComposerSlashAndFileMenu
            match={acMatch} activeIndex={acIndex} onHoverIndex={setAcIndex} onSelect={applyAutocompleteItem} isEn={isEn}
            agentId={activeAutocompleteAgentId}
            agentLabel={activeRemoteLaunch ? activeRemoteAgentLabel : undefined}
            listboxId={acCombobox.listboxId}
            getOptionId={acCombobox.getOptionId}
          />
          <ComposerInput
            attachments={attachedImages.length > 0 && <ComposerImageTray images={attachedImages} onRemove={id => store.removeImageAttachment?.(id)} />}
            context={!activeRemoteLaunch && <ComposerContextRing
              store={store} composerDraft={composerText} open={openMenu === 'context'}
              onToggle={() => setOpenMenu(prev => prev === 'context' ? null : 'context')}
              isMobile={isMobile} composerCardRef={formRef}
            />}
          >
            <textarea
              ref={textareaRef}
              id="osmat-remote-prompt"
              rows={1}
              {...acCombobox.comboboxProps}
              placeholder={isCurrentSessionRunning ? queueDefault ? t.remoteQueuePlaceholder : t.remoteSteerPlaceholder : t.composerPlaceholder}
              value={composerText}
              onChange={(e) => { setAcIndex(0); store.setComposerText(e.target.value); syncCursorFromTextarea(e.target); }}
              onSelect={(e) => syncCursorFromTextarea(e.currentTarget)}
              onClick={(e) => syncCursorFromTextarea(e.currentTarget)}
              onKeyUp={(e) => syncCursorFromTextarea(e.currentTarget)}
              onCompositionStart={imeGuard.onCompositionStart}
              onCompositionEnd={(e) => { imeGuard.onCompositionEnd(e); syncCursorFromTextarea(e.currentTarget); }}
              onBlur={imeGuard.onBlur}
              onPaste={handleTextareaPaste}
              onKeyDown={handleTextareaKeyDown}
            />
          </ComposerInput>

          <ComposerToolbar voice={voice} canSend={canSendIdle && !launchingRemote}
            sendLabel={isCurrentSessionRunning ? (queueDefault ? t.sendQueue : t.sendSteer) : t.sendBtn}
            onStop={isCurrentSessionRunning ? () => void store.abortRun() : undefined} stopLabel={t.stopBtn}>
            <div ref={addWrapRef} className="remote-attach-menu-wrap">
              <button
                type="button"
                className={`composer-tool-btn is-icon-only is-add-plus${openMenu === 'add' ? ' active' : ''}`}
                aria-expanded={openMenu === 'add'}
                aria-label={t.addContext}
                title={t.addContextHint}
                onClick={() => setOpenMenu((prev) => (prev === 'add' ? null : 'add'))}
              >
                <IconPlus size={20} />
              </button>
              {openMenu === 'add' ? (
                <ComposerAddMenuPopover
                  store={store} dovetPlugin={dovetPlugin} currentWsLabel={activeRemoteLaunch ? workspaceLabel : currentWsLabel}
                  onOpenDovetStage={onOpenDovetStage} onTriggerFileUpload={() => fileInputRef.current?.click()}
                  onTriggerPhotoUpload={() => photoInputRef.current?.click()}
                  onStop={isCurrentSessionRunning && canSendIdle ? () => void store.abortRun() : undefined}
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
                  <RemoteModelControl
                    agentLabel={activeRemoteAgentLabel} selectedModelId={remoteModelId} effort={effectiveRemoteEffort}
                    modelOptions={remoteModelOptions} supportedEfforts={remoteEfforts}
                    open={openMenu === 'remote-model'} isEn={isEn} isMobile={isMobile} composerCardRef={formRef}
                    onToggle={() => setOpenMenu(prev => prev === 'remote-model' ? null : 'remote-model')}
                    onSelectModel={setRemoteModelId} onSelectEffort={setRemoteEffort}
                  />
                  <ComposerRemoteLaunchPermissionControl
                    permissionMode={remotePermissionMode} openMenu={openMenu} isEn={isEn} isMobile={isMobile}
                    composerCardRef={formRef} onToggleMenu={(m) => setOpenMenu((prev) => (prev === m ? null : m))}
                    onSelectPermission={setRemotePermissionMode} onCloseMenu={() => setOpenMenu(null)}
                  />
                </>
              ) : (
                <>
                  <ComposerModelControl value={localEffort} supported={currentModel?.supportedEfforts} onSelect={store.setEffortLevel}
                    modelLabel={triggerLabel} isEn={isEn} isMobile={isMobile} composerCardRef={formRef}
                    open={openMenu === 'model'} onToggle={() => setOpenMenu(prev => prev === 'model' ? null : 'model')}>
                    {back => (
                      <ComposerModelList
                        store={store} magpiePlugin={magpiePlugin} onBack={back} advOpen={advOpen} onAdvOpenChange={setAdvOpen}
                        strengthItems={strengthItems} onSelectAgent={handleAgentSelect} onClose={() => setOpenMenu(null)}
                      />
                    )}
                  </ComposerModelControl>

                  {localPermissionControl}
                </>
              )}
            </div>
          </ComposerToolbar>
        </form>
      </div>

      <ComposerDelegateFolderModal
        agentHub={agentHub} delegateRunner={delegateRunner} store={store} composerText={composerText}
        onClearDraft={() => {
          imeGuard.reset();
          composerTextRef.current = '';
          writeSessionDraft(draftScopeKey, '');
          store.setComposerText('');
        }}
        onClose={() => setDelegateRunner(null)}
      />

      {browseLaunchReq && (
        <Suspense fallback={null}>
          <AgentHubRemoteFolderModal
            open
            runnerId={browseLaunchReq.runner.id}
            runnerLabel={browseLaunchReq.runner.deviceName || browseLaunchReq.runner.id}
            onClose={() => setBrowseLaunchReq(null)}
            onToast={store.pushToast}
            onSelected={({ workspacePath, displayPath, label }) => {
              const { runner, agentType } = browseLaunchReq;
              setRemoteLaunchTarget({
                runnerId: runner.id,
                runnerName: runner.deviceName || runner.id,
                workspacePath, displayPath, label, agentType,
                agentLabel: formatRemoteAgentDisplayName(agentType, runner),
              });
              setBrowseLaunchReq(null);
            }}
          />
        </Suspense>
      )}
    </>
  );
});
