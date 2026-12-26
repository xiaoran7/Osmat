/**
 * Session-scoped compiled system prompt synchronization hook (`useCompiledPromptSync.ts`).
 * - Clears stale `compiledPrompt` and bumps sequence guard on session switch or gateway reset.
 * - Hydrates the active session's compiled prompt via debounced read-only preview once bootstrapped,
 *   even when the Prompts sidebar and Settings modal are closed.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type {
  CompiledSystemPrompt,
  DeclarativeMemoryState,
  ExecutionPlane,
  HarnessMode,
  ModelDescriptor,
  ModelStrengthProfile,
  PersistentChatSession,
  ProductHostCapabilities,
  SkillDocument,
} from '@osmat/protocol';
import { compileProductPrompt } from './productApiClient';
import { tagCompiledPromptPreview } from './productRunStreamProcessor';

export interface UseCompiledPromptSyncParams {
  bootstrapped: boolean;
  activeSessionId: string;
  activeLeafId?: string | null;
  isActiveSessionRunning?: boolean;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  selectedModelId: string;
  strengthProfile: ModelStrengthProfile;
  selectedWorkspacePath: string;
  harnessMode: HarnessMode;
  executionPlane: ExecutionPlane;
  startInstruction: string;
  memory: DeclarativeMemoryState;
  skills: SkillDocument[];
  hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[];
  refreshCompiledPromptRef?: MutableRefObject<(invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>>;
  debounceMs?: number;
}

export interface UseCompiledPromptSyncResult {
  compiledPrompt: CompiledSystemPrompt | null;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  promptCompileSeqRef: MutableRefObject<number>;
  refreshCompiledPrompt: (invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>;
  resetCompiledPrompt: () => void;
}

export function useCompiledPromptSync(params: UseCompiledPromptSyncParams): UseCompiledPromptSyncResult {
  const {
    bootstrapped,
    activeSessionId,
    activeLeafId,
    isActiveSessionRunning = false,
    sessionsRef,
    selectedModelId,
    strengthProfile,
    selectedWorkspacePath,
    harnessMode,
    executionPlane,
    startInstruction,
    memory,
    skills,
    hostCapabilities,
    models,
    refreshCompiledPromptRef,
    debounceMs = 180,
  } = params;

  const [compiledPrompt, setCompiledPrompt] = useState<CompiledSystemPrompt | null>(null);
  const promptCompileSeqRef = useRef<number>(0);
  const prevSessionIdRef = useRef<string>(activeSessionId);
  const isActiveSessionRunningRef = useRef<boolean>(isActiveSessionRunning);
  isActiveSessionRunningRef.current = isActiveSessionRunning;

  const resetCompiledPrompt = useCallback(() => {
    promptCompileSeqRef.current += 1;
    setCompiledPrompt(null);
  }, []);

  const refreshCompiledPrompt = useCallback(
    async (invalidate = false, overrideLeafId?: string | null) => {
      const seq = ++promptCompileSeqRef.current;
      const targetLeafId =
        overrideLeafId !== undefined
          ? overrideLeafId
          : sessionsRef.current.find((s) => s.sessionId === activeSessionId)?.activeLeafId;
      const compiled = await compileProductPrompt({
        sessionId: activeSessionId || undefined,
        ...(targetLeafId !== undefined ? { activeLeafId: targetLeafId } : {}),
        modelId: selectedModelId,
        strengthProfile,
        workspacePath: selectedWorkspacePath || undefined,
        harnessMode,
        executionPlane,
        startInstruction,
        memory,
        skills,
        hostCapabilities,
        models,
        invalidate,
      });
      if (seq === promptCompileSeqRef.current && !isActiveSessionRunningRef.current) {
        setCompiledPrompt(
          tagCompiledPromptPreview(compiled, {
            sessionId: activeSessionId,
            modelId: selectedModelId,
            strengthProfile,
            harnessMode,
            executionPlane,
            workspacePath: selectedWorkspacePath || undefined,
          }),
        );
      }
    },
    [
      activeSessionId,
      selectedModelId,
      strengthProfile,
      selectedWorkspacePath,
      harnessMode,
      executionPlane,
      startInstruction,
      memory,
      skills,
      hostCapabilities,
      models,
      sessionsRef,
    ],
  );

  if (refreshCompiledPromptRef) {
    refreshCompiledPromptRef.current = refreshCompiledPrompt;
  }

  useEffect(() => {
    if (prevSessionIdRef.current !== activeSessionId) {
      prevSessionIdRef.current = activeSessionId;
      resetCompiledPrompt();
    }
  }, [activeSessionId, resetCompiledPrompt]);

  useEffect(() => {
    if (!bootstrapped || isActiveSessionRunningRef.current) return;
    const timer = setTimeout(() => {
      if (isActiveSessionRunningRef.current) return;
      void refreshCompiledPrompt(false);
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [bootstrapped, activeSessionId, activeLeafId, refreshCompiledPrompt, debounceMs]);

  return {
    compiledPrompt,
    setCompiledPrompt,
    promptCompileSeqRef,
    refreshCompiledPrompt,
    resetCompiledPrompt,
  };
}
