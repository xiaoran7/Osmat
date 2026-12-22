import {
  memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { MAX_IMAGE_FILE_BYTES, MAX_IMAGE_TOTAL_BYTES, supportedReasoningEffort, type ModelStrengthProfile } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { localComposerPermission } from '../lib/composerPermissions';
import { createSerializedAttachmentQueue, handleComposerPasteEvent } from '../lib/composerAttachmentIntake';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  buildCleanRunnerWorkspaces,
  formatRemoteAgentDisplayName,
  normalizeReadableWorkspacePath,
  resolveRunnerRemoteAgents,
  resolveRemoteAgentModelOptions,
} from '../lib/agenthubWorkspaceFormat';
import { useRemoteComposerPreferences, useRemoteLaunchTarget } from '../state/useRemoteComposerPreferences';
import { useComposerText } from '../state/ephemeralStores';
import { triggerOsmatHaptic, type RunningSendMode } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { useDraftPersistence, writeSessionDraft } from '../utils/experienceContinuity';
import {
  attachFilesToComposerQuotes, ComposerApprovalBanner, ComposerDelegateFolderModal,
  ComposerFoldedPill, ComposerImageTray, ComposerQueuedBar, ComposerQuotesTray,
  prepareRemoteFirstMessage,
  resetComposerDraftScopeForTest, syncComposerDraftScope,
} from './ComposerAuxiliaryBars';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { ComposerContextRing } from './ComposerContextRing';
import { runningSendIntent } from '../lib/sendIntent';
import { ComposerModelControl } from './ComposerEffortOptions';
import { ComposerModelList } from './ComposerModelPopover';
import {
  ComposerRemoteLaunchPermissionControl,
  RemoteModelControl,
} from './ComposerRemoteControls';
import { ComposerRemoteAgentPopover, type RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import { ComposerInput, ComposerPermissionButton, ComposerToolbar, useComposerVoice } from './ComposerToolbar';
import { ComposerAddMenuPopover, ComposerPermissionPopover } from './ComposerToolsPopovers';
import {
  ComposerSlashAndFileMenu, useComposerAutocompleteController,
} from './ComposerSlashAndFileMenu';
import { ComposerWorkspaceMenu } from './ComposerWorkspaceMenu';
import { AgentHubRemoteFolderModal } from './AgentHubRemoteFolderModal';
import { IconBranch, IconChevronDown, IconFolder, IconMonitor, IconPlus } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export { resetComposerDraftScopeForTest, syncComposerDraftScope };

const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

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
  const [dragHover, setDragHover] = useState<boolean>(false);
  const [delegateRunner, setDelegateRunner] = useState<RemoteRunnerInfo | null>(null);
  const [launchingRemote, setLaunchingRemote] = useState<boolean>(false);
  const launchingRemoteRef = useRef<boolean>(false);
  const [browseLaunchReq, setBrowseLaunchReq] = useState<{ runner: RemoteRunnerInfo; agentType: string } | null>(null);
  const isWelcomeComposer = store.activeSession === null;
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const desktop = !isPlatformGateway && !isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [remoteLaunchTarget, setRemoteLaunchTarget] = useRemoteLaunchTarget(
    initialRemoteLaunchTarget, agentHub?.runners, isWelcomeComposer && stageVisible && Boolean(agentHub?.configured), desktop, isPlatformGateway,
  );
  const activeRemoteLaunch = isWelcomeComposer ? remoteLaunchTarget : null;
  const activeRemoteRunner = useMemo(
    () => (activeRemoteLaunch && agentHub ? agentHub.runners.find((r) => r.id === activeRemoteLaunch.runnerId) ?? null : null),
    [activeRemoteLaunch, agentHub],
  );
  const activeRemoteAgentId = activeRemoteLaunch?.agentType ?? '';
  useEffect(() => {
    if (!stageVisible || !desktop || agentHub?.fromCache || !activeRemoteRunner?.localDirect || activeRemoteAgentId !== 'osmat' || !activeRemoteLaunch) return;
    const folder = buildCleanRunnerWorkspaces(activeRemoteRunner).find(item =>
      item.wireWorkspaceId === activeRemoteLaunch.workspacePath || item.displayPath === activeRemoteLaunch.workspacePath);
    setRemoteLaunchTarget(null);
    store.setSelectedAgentId('osmat');
    if (folder) {
      if (folder.displayPath !== normalizeReadableWorkspacePath(store.selectedWorkspacePath)) void store.selectWorkspacePath(folder.displayPath);
    } else {
      setOpenMenu('workspace');
    }
  }, [activeRemoteAgentId, activeRemoteLaunch, activeRemoteRunner, agentHub?.fromCache, desktop, stageVisible, store, setRemoteLaunchTarget]);
  const activeRemoteAgentLabel = useMemo(
    () =>
      activeRemoteLaunch
        ? activeRemoteLaunch.agentLabel || formatRemoteAgentDisplayName(activeRemoteAgentId, activeRemoteRunner)
        : '',
    [activeRemoteAgentId, activeRemoteLaunch, activeRemoteRunner],
  );
  const hasCustomAdvanced = store.selectedAgentId !== 'osmat' || store.strengthProfile !== 'auto';
  const [advOpen, setAdvOpen] = useState<boolean>(hasCustomAdvanced);

  const draftScopeKey = `local:${store.activeSession?.sessionId || 'welcome'}`;
  const composerTextRef = useRef<string>(composerText);
  composerTextRef.current = composerText;

  // Synchronize per-session & Welcome drafts across unmounted/mounted composer instances without overwrite bleed
  const { setComposerText } = store;
  useLayoutEffect(() => {
    syncComposerDraftScope(draftScopeKey, composerTextRef.current, (next) => {
      composerTextRef.current = next;
      setComposerText(next);
    });
  }, [draftScopeKey, setComposerText]);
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
  const intakeRef = useRef({ attachedImages, quotes: store.quotes, queue: createSerializedAttachmentQueue() });
  intakeRef.current.attachedImages = attachedImages;
  intakeRef.current.quotes = store.quotes;
  const canSendIdle = Boolean(composerText.trim() || store.quotes.length || attachedImages.length);
  const collapsed = folded && isMobile && !canSendIdle && !isCurrentSessionRunning;
  useEffect(() => {
    if (!stageVisible || collapsed) setOpenMenu(null);
  }, [stageVisible, collapsed]);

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

  const enqueueComposerFiles = (files: FileList | File[]) => attachFilesToComposerQuotes(files, store, isEn, Boolean(activeRemoteLaunch), {
    queue: intakeRef.current.queue,
    getLiveState: () => ({
      attachedImages: intakeRef.current.attachedImages,
      quotes: intakeRef.current.quotes,
      composerText: composerTextRef.current,
      remoteEnvelope: activeRemoteLaunch ? {
        mode: 'connect',
        hostGeneration: activeRemoteRunner?.hostGeneration ?? null,
        commandExtra: {
          workspace_path: activeRemoteLaunch.workspacePath,
          ...(activeRemoteAgentId && activeRemoteAgentId !== 'auto' ? { agent_type: activeRemoteAgentId } : {}),
          ...(remoteModelId ? { model: remoteModelId } : {}),
          ...(effectiveRemoteEffort ? { effort: effectiveRemoteEffort } : {}),
          permission_mode: remotePermissionMode,
        },
      } : undefined,
    }),
    onCommitImages: (imgs) => { intakeRef.current.attachedImages = [...intakeRef.current.attachedImages, ...imgs]; },
    onCommitQuote: (q) => { intakeRef.current.quotes = [...intakeRef.current.quotes, { id: '', ...q }]; },
  });

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) void enqueueComposerFiles(files);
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
      void enqueueComposerFiles(e.dataTransfer.files);
    }
  };

  const handleTextareaPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    handleComposerPasteEvent(e, {
      currentText: composerTextRef.current,
      textarea: textareaRef.current,
      onTextChange: (nextText) => {
        composerTextRef.current = nextText;
        writeSessionDraft(draftScopeKey, nextText);
        store.setComposerText(nextText);
      },
      onFiles: (files) => {
        void enqueueComposerFiles(files);
      },
    });
  };

  useEffect(() => {
    if (SUPPORTS_FIELD_SIZING) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const rawH = el.scrollHeight;
    el.style.height = `${Math.min(168, Math.max(30, rawH))}px`;
    el.style.overflowY = rawH > 168 ? 'auto' : 'hidden';
  }, [composerText]);

  const visibleApproval =
    store.pendingApproval &&
    (!store.pendingApproval.sessionId || store.pendingApproval.sessionId === store.activeSession?.sessionId)
      ? store.pendingApproval
      : null;

  const voice = useComposerVoice(
    stageVisible && !collapsed && !launchingRemote
      ? JSON.stringify([draftScopeKey, activeRemoteLaunch?.runnerId, activeRemoteLaunch?.workspacePath ?? currentWsPath,
        activeRemoteLaunch ? activeRemoteAgentId : store.selectedAgentId])
      : null,
    textareaRef, locale, store.setComposerText, store.pushToast,
  );
  const {
    acMatch, acIndex, setAcIndex, dismissAutocomplete, syncCursorFromTextarea, applyAutocompleteItem,
  } = useComposerAutocompleteController({
    composerText, composerTextRef, textareaRef, draftScopeKey, currentWsPath,
    disabled: collapsed || voice.active, agentId: activeRemoteLaunch ? activeRemoteAgentId : 'osmat',
    codexGoal: activeRemoteAgentId === 'codex' && activeRemoteRunner?.codexGoal,
    disableFileMention: Boolean(activeRemoteLaunch), isCurrentSessionRunning, store, isEn,
    writeDraft: writeSessionDraft,
  });

  if (collapsed) {
    return (
      <>
        <ComposerApprovalBanner approval={visibleApproval} onResolve={(ok, allow) => void store.resolvePendingApproval(ok, allow)} />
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
    const text = rawText.trim();
    if (!canSendIdle || !checkLocalImages()) return;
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
    if (queuedImgs) store.clearImageAttachments?.();
    if (runningSendIntent(runningSend, alternate) === 'queue') {
      store.enqueuePrompt(fullText, activeSid, queuedImgs);
      store.pushToast(locale === 'en' ? 'Queued for next turn' : '已排入下一轮自动发送');
    } else {
      void store.steerActiveRun(fullText, queuedImgs);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (voice.active) return;
    if (isCurrentSessionRunning) {
      if (canSendIdle) dispatchMidRunPrompt(composerText);
      return;
    }
    if (!canSendIdle) return;
    if (activeRemoteLaunch) {
      if (launchingRemoteRef.current) return;
      const runner = agentHub?.runners.find((r) => r.id === activeRemoteLaunch.runnerId);
      if (!agentHub?.configured || !runner?.online) {
        store.pushToast(isEn ? 'Target workstation is offline; pick another or switch to local.' : '目标工作站当前离线，请切换其他工作站或切回本机创建');
        return;
      }
      if (!resolveRunnerRemoteAgents(runner, { excludeOsmat: desktop && runner.localDirect }).some(choice => choice.id === activeRemoteAgentId)) {
        store.pushToast(isEn ? 'This agent is unavailable. Choose another agent.' : '当前 Agent 暂不可用，请重新选择。');
        setOpenMenu('remote-agent');
        return;
      }
      if (!activeRemoteLaunch.workspacePath) {
        setOpenMenu('workspace');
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
            (onOpenRemoteSession ?? agentHub.selectRemoteSession)(runnerId, hubId);
          },
          ...prepareRemoteFirstMessage(composerText, store.quotes, attachedImages, Boolean(runner.codexGoal && activeRemoteAgentId === 'codex'), isEn),
          ...(remoteModelId ? { model: remoteModelId } : {}),
          ...(effectiveRemoteEffort ? { effort: effectiveRemoteEffort } : {}),
          permissionMode: remotePermissionMode,
        }))
        .catch((error: Error) => store.pushToast(error.message))
        .finally(() => {
          launchingRemoteRef.current = false;
          setLaunchingRemote(false);
        });
      return;
    }
    if (isPlatformGateway) {
      store.pushToast(isEn ? 'Select an online workstation and folder first.' : '请先选择一个在线工作站与工作目录');
      setOpenMenu('workspace');
      return;
    }
    if (!checkLocalImages()) return;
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
    if ((isMobile && !event.ctrlKey) || voice.active) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (!isCurrentSessionRunning && canSendIdle) formRef.current?.requestSubmit();
      else if (isCurrentSessionRunning && canSendIdle) dispatchMidRunPrompt(composerText, event.ctrlKey);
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
      <ComposerPermissionButton mode={localComposerPermission(store.harnessMode).id}
        isEn={isEn} open={openMenu === 'permission'} onClick={() => setOpenMenu(prev => prev === 'permission' ? null : 'permission')} />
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
              aria-label={t.pickWorkspace}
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
              <span className="composer-tool-label">
                {activeRemoteLaunch
                  ? activeRemoteRunner?.localDirect ? activeRemoteLaunch.label : `${activeRemoteLaunch.runnerName} · ${activeRemoteLaunch.label}`
                  : (currentWsLabel || t.localWorkspace)}
              </span>
              {!activeRemoteLaunch && isWelcomeComposer && currentWsLabel ? (
                <span className="composer-ws-origin-tag">{t.localLabel}</span>
              ) : null}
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
                aria-expanded={openMenu === 'remote-agent'} title={activeRemoteAgentLabel || currentAgent?.label}
                aria-label={t.selectRemoteAgent}
                onClick={() => {
                  if (isMobile) textareaRef.current?.blur();
                  if (openMenu !== 'remote-agent' && agentHub?.configured) void agentHub.refreshSnapshot({ silent: true, forceHello: true });
                  setOpenMenu(prev => prev === 'remote-agent' ? null : 'remote-agent');
                }}>
                <AgentHubBrandIcon agent={activeRemoteAgentId || store.selectedAgentId} size={16} />
                <span className="composer-tool-label">{activeRemoteAgentLabel || (currentAgent?.id === 'osmat' ? 'Osmat' : currentAgent?.label || store.selectedAgentId)}</span>
                <IconChevronDown size={12} />
              </button>
              {openMenu === 'remote-agent' && (
                <ComposerRemoteAgentPopover
                  runners={agentHub?.runners ?? []} localAgents={store.agents} desktop={desktop}
                  hideLocalAgents={isPlatformGateway}
                  currentRunnerId={activeRemoteLaunch?.runnerId} currentAgentId={activeRemoteAgentId || store.selectedAgentId}
                  isEn={isEn} isMobile={isMobile} anchorRef={agentWrapRef}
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
          <input ref={fileInputRef} type="file" multiple className="visually-hidden" onChange={handleFileInputChange} />
          <input ref={photoInputRef} type="file" accept="image/*" multiple hidden onChange={handleFileInputChange} />
          <label htmlFor="osmat-remote-prompt" className="visually-hidden">{t.composerPlaceholder}</label>

          <ComposerSlashAndFileMenu
            match={acMatch} activeIndex={acIndex} onHoverIndex={setAcIndex} onSelect={applyAutocompleteItem} isEn={isEn}
            agentId={activeRemoteLaunch ? activeRemoteAgentId : 'osmat'}
            agentLabel={activeRemoteLaunch ? activeRemoteAgentLabel : undefined}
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
              placeholder={isCurrentSessionRunning ? queueDefault ? t.remoteQueuePlaceholder : t.remoteSteerPlaceholder : t.composerPlaceholder}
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
                  store={store} dovetPlugin={dovetPlugin} currentWsLabel={currentWsLabel}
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
          const resolvedAgent = browseLaunchReq.agentType;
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
