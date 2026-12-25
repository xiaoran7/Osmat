/**
 * Osmat v2.5.0 — Idempotent Chunk Preloader, Intent Warmer & Idle Pre-Render Scheduler (`viewPreloader.ts`).
 * Inspired by AgentHub background preloading and `modern-web-guidance` (`faster-spa-view-transitions`).
 * - Memoizes every lazy `import()` so first-click Settings, Command Palette, Context Sidebar & Magpie open in <16ms.
 * - Staggers idle prefetches via `requestIdleCallback` (with `setTimeout` fallback) so initial FCP/LCP stays fast.
 * Author: Tanner
 */
import type { RightSidebarTabId } from '../types/product';
import { isPlatformGatewayBuild } from '../lib/platformGateway';

type LoaderMap = {
  settings: Promise<typeof import('../components/OsmatSettingsPage')> | null;
  commandPalette: Promise<typeof import('../components/CommandPaletteAndCheckpoints')> | null;
  keyboardShortcuts: Promise<typeof import('../components/KeyboardShortcutsModal')> | null;
  magpieTelemetry: Promise<typeof import('../components/MagpieTelemetrySheet')> | null;
  magpieStage: Promise<typeof import('../components/MagpieStage')> | null;
  agentHubMain: Promise<typeof import('../components/AgentHubMainStage')> | null;
  dovetStage: Promise<typeof import('../components/DovetStage')> | null;
  contextSidebar: Promise<typeof import('../components/OsmatContextSidebar')> | null;
  collab: Promise<typeof import('../components/ContextCollabPanel')> | null;
  team: Promise<typeof import('../components/ContextTeamPanel')> | null;
  board: Promise<typeof import('../components/ContextBoardPanel')> | null;
  filesReview: Promise<typeof import('../components/ContextFilesAndReview')> | null;
  prompts: Promise<typeof import('../components/PromptSkillsMemoryPage')> | null;
  devices: Promise<typeof import('../components/DevicesAndNodesPage')> | null;
};

const cache: LoaderMap = {
  settings: null,
  commandPalette: null,
  keyboardShortcuts: null,
  magpieTelemetry: null,
  magpieStage: null,
  agentHubMain: null,
  dovetStage: null,
  contextSidebar: null,
  collab: null,
  team: null,
  board: null,
  filesReview: null,
  prompts: null,
  devices: null,
};

let settingsReady = false;
const settingsReadyListeners = new Set<() => void>();

export function isSettingsChunkReady(): boolean {
  return settingsReady;
}

export function preloadSettingsPage(): Promise<typeof import('../components/OsmatSettingsPage')> {
  if (!cache.settings) {
    cache.settings = import('../components/OsmatSettingsPage').then((mod) => {
      settingsReady = true;
      for (const fn of settingsReadyListeners) {
        try { fn(); } catch { /* ignore */ }
      }
      settingsReadyListeners.clear();
      return mod;
    }).catch((err) => {
      cache.settings = null;
      throw err;
    });
  }
  return cache.settings;
}

export function onSettingsChunkReady(cb: () => void): () => void {
  if (settingsReady) {
    cb();
    return () => {};
  }
  settingsReadyListeners.add(cb);
  return () => { settingsReadyListeners.delete(cb); };
}

export function preloadCommandPalette(): Promise<typeof import('../components/CommandPaletteAndCheckpoints')> {
  if (!cache.commandPalette) {
    cache.commandPalette = import('../components/CommandPaletteAndCheckpoints').catch((err) => {
      cache.commandPalette = null;
      throw err;
    });
  }
  return cache.commandPalette;
}

export function preloadKeyboardShortcuts(): Promise<typeof import('../components/KeyboardShortcutsModal')> {
  if (!cache.keyboardShortcuts) {
    cache.keyboardShortcuts = import('../components/KeyboardShortcutsModal').catch((err) => {
      cache.keyboardShortcuts = null;
      throw err;
    });
  }
  return cache.keyboardShortcuts;
}

export function preloadMagpieTelemetry(): Promise<typeof import('../components/MagpieTelemetrySheet')> {
  if (!cache.magpieTelemetry) {
    cache.magpieTelemetry = import('../components/MagpieTelemetrySheet').catch((err) => {
      cache.magpieTelemetry = null;
      throw err;
    });
  }
  return cache.magpieTelemetry;
}

export function preloadMagpieStage(): Promise<typeof import('../components/MagpieStage')> {
  if (!cache.magpieStage) {
    cache.magpieStage = import('../components/MagpieStage').catch((err) => {
      cache.magpieStage = null;
      throw err;
    });
  }
  return cache.magpieStage;
}

export function preloadAgentHubMain(): Promise<typeof import('../components/AgentHubMainStage')> {
  if (!cache.agentHubMain) {
    cache.agentHubMain = import('../components/AgentHubMainStage').catch((err) => {
      cache.agentHubMain = null;
      throw err;
    });
  }
  return cache.agentHubMain;
}

export function preloadContextSidebar(): Promise<typeof import('../components/OsmatContextSidebar')> {
  if (!cache.contextSidebar) {
    cache.contextSidebar = import('../components/OsmatContextSidebar').catch((err) => {
      cache.contextSidebar = null;
      throw err;
    });
  }
  return cache.contextSidebar;
}

export function preloadContextPanel(tab: RightSidebarTabId): Promise<unknown> | null {
  if (tab === 'collab') {
    if (!cache.collab) {
      cache.collab = import('../components/ContextCollabPanel').catch((err) => {
        cache.collab = null;
        throw err;
      });
    }
    return cache.collab;
  }
  if (tab === 'team') {
    if (!cache.team) {
      cache.team = import('../components/ContextTeamPanel').catch((err) => {
        cache.team = null;
        throw err;
      });
    }
    return cache.team;
  }
  if (tab === 'board') {
    if (!cache.board) {
      cache.board = import('../components/ContextBoardPanel').catch((err) => {
        cache.board = null;
        throw err;
      });
    }
    return cache.board;
  }
  if (tab === 'files' || tab === 'review') {
    if (!cache.filesReview) {
      cache.filesReview = import('../components/ContextFilesAndReview').catch((err) => {
        cache.filesReview = null;
        throw err;
      });
    }
    return cache.filesReview;
  }
  if (tab === 'prompts') {
    if (!cache.prompts) {
      cache.prompts = import('../components/PromptSkillsMemoryPage').catch((err) => {
        cache.prompts = null;
        throw err;
      });
    }
    return cache.prompts;
  }
  if (tab === 'devices') {
    if (!cache.devices) {
      cache.devices = import('../components/DevicesAndNodesPage').catch((err) => {
        cache.devices = null;
        throw err;
      });
    }
    return cache.devices;
  }
  return null;
}

export function preloadAllContextPanels(includeMobilePanels = false): void {
  void preloadContextSidebar();
  void preloadContextPanel('files');
  void preloadContextPanel('prompts');
  if (includeMobilePanels) {
    void preloadContextPanel('devices');
  }
}

function scheduleIdle(cb: () => void, timeoutMs: number): () => void {
  if (typeof window === 'undefined') return () => {};
  const ric = (window as unknown as {
    requestIdleCallback?: (fn: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  }).requestIdleCallback;
  const cancelRic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

  if (typeof ric === 'function') {
    const id = ric(cb, { timeout: timeoutMs });
    return () => {
      if (typeof cancelRic === 'function') cancelRic(id);
    };
  }
  const timer = window.setTimeout(cb, Math.min(timeoutMs, 650));
  return () => window.clearTimeout(timer);
}

/**
 * Staggers background chunk preloading after first paint without competing with initial bootstrap.
 * Respects `navigator.connection.saveData` by skipping speculative secondary preloads on metered data-saver links.
 */
export function scheduleIdlePreloads(opts?: {
  magpieEnabled?: boolean;
  includeMobilePanels?: boolean;
  onSettingsWarmed?: () => void;
  deferUntilInteraction?: boolean;
}): () => void {
  if (typeof window === 'undefined') return () => {};
  const conn = (navigator as unknown as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  const saveData = Boolean(conn?.saveData);
  const slowNet = conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g' || conn?.effectiveType === '3g';
  const allowSpeculative = !saveData && !slowNet;
  const deferUntilInteraction = opts?.deferUntilInteraction ?? isPlatformGatewayBuild();
  const cancels: Array<() => void> = [];
  let disposed = false;
  let scheduled = false;

  const startTimers = () => {
    if (disposed || scheduled) return;
    scheduled = true;
    // Priority 1: Preload & pre-render Settings right after first paint (skipped on saveData / slow links; loads on hover/click).
    const t1 = window.setTimeout(() => {
      if (disposed) return;
      cancels.push(
        scheduleIdle(() => {
          if (disposed) return;
          void preloadSettingsPage()
            .then(() => {
              if (!disposed) opts?.onSettingsWarmed?.();
            })
            .catch(() => { /* ignore transient network failure; retry on click */ });
        }, 900),
      );
    }, 260);
    cancels.push(() => window.clearTimeout(t1));

    // Priority 2: Command Palette + high-frequency Context Sidebar panels
    const t2 = window.setTimeout(() => {
      if (disposed) return;
      cancels.push(
        scheduleIdle(() => {
          if (disposed) return;
          void preloadCommandPalette().catch(() => {});
          void preloadContextSidebar().catch(() => {});
          void preloadContextPanel('files')?.catch(() => {});
        }, 1800),
      );
    }, 1100);
    cancels.push(() => window.clearTimeout(t2));

    // Priority 3: Secondary Context panels + Magpie Telemetry when enabled
    const t3 = window.setTimeout(() => {
      if (disposed) return;
      cancels.push(
        scheduleIdle(() => {
          if (disposed) return;
          void preloadContextPanel('prompts')?.catch(() => {});
          if (opts?.includeMobilePanels) {
            void preloadContextPanel('devices')?.catch(() => {});
          }
          void preloadAgentHubMain().catch(() => {});
          if (opts?.magpieEnabled) {
            void preloadMagpieStage().catch(() => {});
          }
        }, 2800),
      );
    }, 2200);
    cancels.push(() => window.clearTimeout(t3));
  };

  if (allowSpeculative) {
    if (deferUntilInteraction && typeof window.addEventListener === 'function') {
      const interactionEvents: ReadonlyArray<'pointerdown' | 'keydown' | 'touchstart'> = [
        'pointerdown',
        'keydown',
        'touchstart',
      ];
      const detachListeners = () => {
        if (typeof window.removeEventListener !== 'function') return;
        for (const ev of interactionEvents) {
          window.removeEventListener(ev, onFirstInteraction);
        }
      };
      const onFirstInteraction = () => {
        detachListeners();
        startTimers();
      };
      for (const ev of interactionEvents) {
        window.addEventListener(ev, onFirstInteraction, { once: true, passive: true });
      }
      cancels.push(detachListeners);
    } else {
      startTimers();
    }
  }

  return () => {
    disposed = true;
    for (const cancel of cancels) cancel();
  };
}

export function intentPreloadHandlers(loader: () => unknown) {
  let triggered = false;
  const fire = () => {
    if (triggered) return;
    triggered = true;
    try {
      const res = loader();
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => { triggered = false; });
      }
    } catch {
      triggered = false;
    }
  };
  return {
    onPointerEnter: fire,
    onFocus: fire,
    onTouchStart: fire,
  } as const;
}

export function resetViewPreloaderForTest(): void {
  cache.settings = null;
  cache.commandPalette = null;
  cache.keyboardShortcuts = null;
  cache.magpieTelemetry = null;
  cache.magpieStage = null;
  cache.agentHubMain = null;
  cache.contextSidebar = null;
  cache.collab = null;
  cache.team = null;
  cache.filesReview = null;
  cache.prompts = null;
  cache.devices = null;
  cache.dovetStage = null;
  settingsReady = false;
  settingsReadyListeners.clear();
}

export function preloadDovetStage(): Promise<typeof import('../components/DovetStage')> {
  if (!cache.dovetStage) {
    cache.dovetStage = import('../components/DovetStage').catch((err) => {
      cache.dovetStage = null;
      throw err;
    });
  }
  return cache.dovetStage;
}
