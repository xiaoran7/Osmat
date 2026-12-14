/**
 * Osmat v2.5.5 — Claude Desktop-Style Context Usage Ring & Breakdown Popover (`ComposerContextRing.tsx`).
 * - Placed on the right side of the composer toolbar next to Send.
 * - Hover shows compact `XXXk / XXXk · XX%` tooltip.
 * - Click opens a portaled stacked-bar breakdown chart with real session, prompt, memory & attachment token metrics.
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import { getStreamingDeltaSnapshot, subscribeStreamingDelta } from '../state/ephemeralStores';
import type { OsmatProductStore } from '../types/product';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { IconClose } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

export interface ContextBreakdownSegment {
  id: 'system' | 'memory' | 'messages' | 'tools' | 'attached';
  labelZh: string;
  labelEn: string;
  tokens: number;
  color: string;
}

export interface ContextUsageSummary {
  usedTokens: number;
  maxTokens: number;
  pct: number;
  freeTokens: number;
  segments: ContextBreakdownSegment[];
  modelLabel: string;
}

function estimateTextTokens(text: string | undefined): number {
  if (!text) return 0;
  let cjk = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = len - cjk;
  return Math.ceil(cjk * 0.72 + nonCjk / 3.8);
}

export function formatTokensCompactK(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 10_000) return `${(safe / 1000).toFixed(1)}k`;
  if (safe < 1_000_000) return `${Math.round(safe / 1000)}k`;
  return `${(safe / 1_000_000).toFixed(2)}M`;
}

interface BaseSessionContextUsage {
  maxTokens: number;
  modelLabel: string;
  systemTokens: number;
  memoryTokens: number;
  messagesTokens: number;
  toolsTokens: number;
}

function computeBaseSessionContext(store: OsmatProductStore): BaseSessionContextUsage {
  const activeModel =
    store.models.find((m) => m.id === store.selectedModelId) ??
    store.models[0];
  const maxTokens = Math.max(8_192, activeModel?.contextWindow || 200_000);
  const modelLabel = activeModel?.displayName || activeModel?.id || store.selectedModelId || 'Osmat';

  const memoryChars = (store.memory?.memoryChars ?? 0) + (store.memory?.userChars ?? 0);
  const autoLoadSkillsTokens = (store.skills ?? [])
    .filter((s) => s.enabled && s.autoLoad)
    .reduce((sum, s) => sum + estimateTextTokens(s.content), 0);
  const memoryTokens = Math.ceil(memoryChars / 3.0) + autoLoadSkillsTokens;

  const compiledTotal = store.compiledPrompt?.totalTokens ?? 0;
  const enabledSkillCount = (store.skills ?? []).filter((s) => s.enabled).length;
  const systemTokens = compiledTotal > 0
    ? Math.max(400, compiledTotal - Math.min(memoryTokens, Math.round(compiledTotal * 0.4)))
    : Math.max(1_200, 1_400 + enabledSkillCount * 140);

  const entries = store.activeSession?.entries ?? [];
  let startIndex = 0;
  let compactedBaseTokens = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.kind === 'compaction') {
      compactedBaseTokens =
        entry.compaction?.tokensAfter ??
        (typeof entry.tokenEstimate === 'number' && entry.tokenEstimate > 0
          ? entry.tokenEstimate
          : estimateTextTokens(entry.content));
      startIndex = i + 1;
      break;
    }
  }

  let messagesTokens = compactedBaseTokens;
  let toolsTokens = 0;
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const est =
      typeof entry.tokenEstimate === 'number' && entry.tokenEstimate > 0
        ? entry.tokenEstimate
        : estimateTextTokens(entry.content) +
          estimateTextTokens(entry.thinking) +
          (entry.toolInput ? estimateTextTokens(JSON.stringify(entry.toolInput)) : 0);
    if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      toolsTokens += est;
    } else if (entry.kind === 'user' || entry.kind === 'assistant') {
      messagesTokens += est;
    }
  }

  return {
    maxTokens,
    modelLabel,
    systemTokens,
    memoryTokens,
    messagesTokens,
    toolsTokens,
  };
}

function finalizeContextUsageBreakdown(
  base: BaseSessionContextUsage,
  streamingTokens: number,
  attachedTokens: number,
): ContextUsageSummary {
  const segments: ContextBreakdownSegment[] = [
    { id: 'system', labelZh: '系统与工具定义', labelEn: 'System & Tools', tokens: base.systemTokens, color: '#c96a2b' },
    { id: 'memory', labelZh: '记忆与自动技能', labelEn: 'Memory & Skills', tokens: base.memoryTokens, color: '#0ea5e9' },
    { id: 'messages', labelZh: '对话历史消息', labelEn: 'Conversation', tokens: base.messagesTokens + streamingTokens, color: '#6366f1' },
    { id: 'tools', labelZh: '工具调用与输出', labelEn: 'Tool Outputs', tokens: base.toolsTokens, color: '#d97706' },
    { id: 'attached', labelZh: '已附文件与当前输入', labelEn: 'Attached & Draft', tokens: attachedTokens, color: '#ec4899' },
  ];

  const usedTokens = segments.reduce((sum, s) => sum + s.tokens, 0);
  const pct = Math.min(100, (usedTokens / base.maxTokens) * 100);
  const freeTokens = Math.max(0, base.maxTokens - usedTokens);

  return {
    usedTokens,
    maxTokens: base.maxTokens,
    pct,
    freeTokens,
    segments,
    modelLabel: base.modelLabel,
  };
}

export function computeContextUsageBreakdown(
  store: OsmatProductStore,
  composerDraft: string,
  liveStreaming?: { assistantText: string; thinkingText: string } | null,
): ContextUsageSummary {
  const base = computeBaseSessionContext(store);
  let streamingTokens = 0;
  const activeSid = store.activeSession?.sessionId;
  if (liveStreaming) {
    streamingTokens = estimateTextTokens(liveStreaming.assistantText) + estimateTextTokens(liveStreaming.thinkingText);
  } else if (activeSid && store.streamingRun && store.streamingRun.sessionId === activeSid) {
    const run = store.streamingRun;
    if (run.assistantText || run.thinkingText) {
      streamingTokens = estimateTextTokens(run.assistantText) + estimateTextTokens(run.thinkingText);
    } else {
      const snap = getStreamingDeltaSnapshot();
      if (snap && snap.sessionId === activeSid) {
        streamingTokens = estimateTextTokens(snap.assistantText) + estimateTextTokens(snap.thinkingText);
      }
    }
  }

  const quotesTokens = (store.quotes ?? []).reduce(
    (sum, q) => sum + estimateTextTokens(q.label) + estimateTextTokens(q.text),
    0,
  );
  const attachedTokens = quotesTokens + estimateTextTokens(composerDraft);
  return finalizeContextUsageBreakdown(base, streamingTokens, attachedTokens);
}

function useThrottledStreamingTokens(sessionId: string | undefined, isRunning: boolean): number {
  const [tokens, setTokens] = useState<number>(0);

  useEffect(() => {
    if (!sessionId || !isRunning) {
      setTokens(0);
      return;
    }
    let timer: number | null = null;
    const readNow = () => {
      const snap = getStreamingDeltaSnapshot();
      if (!snap || snap.sessionId !== sessionId) {
        setTokens(0);
        return;
      }
      const next = estimateTextTokens(snap.assistantText) + estimateTextTokens(snap.thinkingText);
      setTokens((prev) => (prev === next ? prev : next));
    };
    readNow();
    const unsub = subscribeStreamingDelta(() => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        readNow();
      }, 320);
    });
    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [isRunning, sessionId]);

  return tokens;
}

export interface ContextPopoverRectInput {
  vpW: number;
  vpH: number;
  windowInnerH: number;
  isMobile: boolean;
  triggerRect: { left: number; right: number; top: number; width: number } | null;
  cardRect: { left: number; right: number; top: number; width: number } | null;
  cssZoom?: number;
}

export function computeContextPopoverStyle(input: ContextPopoverRectInput): CSSProperties {
  const z = input.cssZoom && Number.isFinite(input.cssZoom) && input.cssZoom > 0.1 ? input.cssZoom : 1;
  const vpW = Math.round(input.vpW / z);
  const vpH = Math.round(input.vpH / z);
  const innerH = input.windowInnerH / z;
  const trigTop = input.triggerRect ? input.triggerRect.top / z : input.cardRect ? input.cardRect.top / z : vpH - 72;
  // Anchor directly above the ring button so the breakdown card overlaps the composer cleanly instead of floating far away
  const bottomPx = Math.max(12, Math.round(innerH - trigTop + 8));
  const maxHeight = Math.max(200, Math.min(420, Math.floor(trigTop - 20)));

  if (input.isMobile || vpW <= 640) {
    return {
      position: 'fixed',
      left: '12px',
      right: '12px',
      bottom: `${bottomPx}px`,
      top: 'auto',
      width: 'auto',
      maxWidth: 'none',
      maxHeight: `${maxHeight}px`,
    };
  }

  const desiredW = Math.min(352, vpW - 24);
  const rightEdge = input.triggerRect
    ? input.triggerRect.right / z
    : input.cardRect
      ? input.cardRect.right / z
      : vpW - 16;
  const rawRightPx = Math.round(vpW - rightEdge);
  const maxRightPx = Math.max(12, vpW - desiredW - 12);
  const rightPx = Math.max(12, Math.min(maxRightPx, rawRightPx));
  return {
    position: 'fixed',
    left: 'auto',
    right: `${rightPx}px`,
    bottom: `${bottomPx}px`,
    top: 'auto',
    width: `${desiredW}px`,
    maxHeight: `${maxHeight}px`,
  };
}

export function ComposerContextRing({
  store,
  composerDraft,
  open,
  onToggle,
  onClose,
  isMobile,
  composerCardRef,
}: {
  store: OsmatProductStore;
  composerDraft: string;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);

  const isStreamingActive = Boolean(
    store.streamingRun && store.activeSession && store.streamingRun.sessionId === store.activeSession.sessionId,
  );
  const baseUsage = useMemo(
    () => computeBaseSessionContext(store),
    [store.models, store.selectedModelId, store.compiledPrompt, store.memory, store.skills, store.activeSession],
  );
  const quotesTokens = useMemo(
    () => (store.quotes ?? []).reduce((sum, q) => sum + estimateTextTokens(q.label) + estimateTextTokens(q.text), 0),
    [store.quotes],
  );
  const liveStreamingTokens = useThrottledStreamingTokens(store.activeSession?.sessionId, isStreamingActive);
  const summary = useMemo(
    () => finalizeContextUsageBreakdown(baseUsage, liveStreamingTokens, quotesTokens + estimateTextTokens(composerDraft)),
    [baseUsage, liveStreamingTokens, quotesTokens, composerDraft],
  );

  const compactLabel = `${formatTokensCompactK(summary.usedTokens)} / ${formatTokensCompactK(summary.maxTokens)}`;
  const pctDisplay = summary.pct < 10 ? summary.pct.toFixed(1) : String(Math.round(summary.pct));
  const ringTone = summary.pct >= 85 ? 'var(--remote-red)' : summary.pct >= 65 ? 'var(--remote-amber)' : 'var(--cds-clay)';

  // SVG circular gauge geometry (r = 7.5, circumference ~= 47.124)
  const radius = 7.5;
  const circumference = 2 * Math.PI * radius;
  const visualPct = Math.max(summary.usedTokens > 0 ? 4 : 0, Math.min(100, summary.pct));
  const dashOffset = circumference * (1 - visualPct / 100);

  const activeModel = useMemo(
    () => store.models.find((m) => m.id === store.selectedModelId) ?? store.models[0],
    [store.models, store.selectedModelId],
  );

  const measure = useCallback(() => {
    if (!open || typeof window === 'undefined') return;
    const rawCard = composerCardRef.current?.getBoundingClientRect() ?? null;
    const rawTrig = triggerRef.current?.getBoundingClientRect() ?? null;
    setBoxStyle(
      computeContextPopoverStyle({
        vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
        vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
        windowInnerH: window.innerHeight,
        isMobile,
        triggerRect: rawTrig ? { left: rawTrig.left, right: rawTrig.right, top: rawTrig.top, width: rawTrig.width } : null,
        cardRect: rawCard ? { left: rawCard.left, right: rawCard.right, top: rawCard.top, width: rawCard.width } : null,
        cssZoom: getActiveCssZoom(),
      }),
    );
  }, [composerCardRef, isMobile, open]);

  useLayoutEffect(() => {
    measure();
  }, [measure, store.quotes.length]);

  useEffect(() => {
    if (!open) return;
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && panelRef.current?.contains(evt.target)) {
        return;
      }
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', onReflow);
    window.visualViewport?.addEventListener('scroll', onReflow);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      window.visualViewport?.removeEventListener('resize', onReflow);
      window.visualViewport?.removeEventListener('scroll', onReflow);
    };
  }, [measure, open]);

  const barDenom = Math.max(summary.maxTokens, summary.usedTokens, 1);

  return (
    <div
      className="ctx-ring-wrap"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`ctx-ring-btn${open ? ' active' : ''}`}
        aria-expanded={open}
        aria-label={isEn ? `Context usage ${compactLabel} (${pctDisplay}%)` : `上下文用量 ${compactLabel}（${pctDisplay}%）`}
        onFocus={(e) => {
          try {
            if (e.currentTarget.matches(':focus-visible')) setHovered(true);
          } catch { /* ignore */ }
        }}
        onBlur={() => setHovered(false)}
        onClick={() => {
          setHovered(false);
          onToggle();
        }}
      >
        <svg className="ctx-ring-svg" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
          <circle
            className="ctx-ring-track"
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            strokeWidth="2.3"
          />
          <circle
            className="ctx-ring-fill"
            cx="11"
            cy="11"
            r={radius}
            fill="none"
            stroke={ringTone}
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 11 11)"
          />
        </svg>
        {store.quotes.length > 0 ? <span className="ctx-ring-dot" aria-hidden="true" /> : null}
      </button>

      {hovered && !open ? (
        <div className="ctx-ring-hover-tip" role="tooltip">
          <span className="tabular">{compactLabel}</span>
          <span className="ctx-ring-hover-pct tabular">{pctDisplay}%</span>
        </div>
      ) : null}

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={panelRef}
              data-composer-popover="context"
              className="composer-model-popover is-portaled ctx-ring-popover"
              role="dialog"
              aria-label={isEn ? 'Context window breakdown' : '上下文占用明细'}
              style={boxStyle ?? { position: 'fixed', right: 16, bottom: 88, width: 348, visibility: 'hidden' }}
            >
              <div className="ctx-ring-pop-head">
                <div className="ctx-ring-pop-title">
                  <strong>{isEn ? 'Context Window' : '上下文占用'}</strong>
                  <span className="ctx-ring-pop-model">
                    <ModelVendorIcon
                      modelId={activeModel?.id || store.selectedModelId}
                      provider={activeModel?.provider}
                      displayName={summary.modelLabel}
                      size={13}
                    />
                    <span className="ctx-ring-pop-model-text">{summary.modelLabel}</span>
                  </span>
                </div>
                <div className="ctx-ring-pop-total tabular">
                  <strong>{compactLabel}</strong>
                  <span>{pctDisplay}%</span>
                </div>
              </div>

              {/* Stacked Horizontal Proportion Chart */}
              <div className="ctx-ring-bar" role="img" aria-label={`${compactLabel} (${pctDisplay}%)`}>
                {summary.segments.map((seg) => {
                  const segPct = (seg.tokens / barDenom) * 100;
                  if (seg.tokens <= 0) return null;
                  return (
                    <span
                      key={seg.id}
                      className="ctx-ring-bar-seg"
                      style={{
                        width: `${Math.max(1.2, segPct)}%`,
                        background: seg.color,
                      }}
                      title={`${isEn ? seg.labelEn : seg.labelZh}: ${formatTokensCompactK(seg.tokens)}`}
                    />
                  );
                })}
              </div>

              {/* Detailed Breakdown Legend */}
              <div className="ctx-ring-legend">
                {summary.segments.map((seg) => {
                  const sharePct = (seg.tokens / summary.maxTokens) * 100;
                  return (
                    <div key={seg.id} className="ctx-ring-legend-row">
                      <span className="ctx-ring-legend-left">
                        <span className="ctx-ring-swatch" style={{ background: seg.color }} aria-hidden="true" />
                        <span>{isEn ? seg.labelEn : seg.labelZh}</span>
                      </span>
                      <span className="ctx-ring-legend-val tabular">
                        <span>{formatTokensCompactK(seg.tokens)}</span>
                        <small>{sharePct < 0.1 && seg.tokens > 0 ? '<0.1%' : `${sharePct.toFixed(1)}%`}</small>
                      </span>
                    </div>
                  );
                })}
                <div className="ctx-ring-legend-row is-free">
                  <span className="ctx-ring-legend-left">
                    <span className="ctx-ring-swatch is-free" aria-hidden="true" />
                    <span>{isEn ? 'Available Free Space' : '剩余可用空间'}</span>
                  </span>
                  <span className="ctx-ring-legend-val tabular">
                    <span>{formatTokensCompactK(summary.freeTokens)}</span>
                    <small>{Math.max(0, 100 - summary.pct).toFixed(1)}%</small>
                  </span>
                </div>
              </div>

              {store.quotes.length > 0 ? (
                <>
                  <div className="remote-attach-menu-divider" />
                  <div className="composer-ctx-head">
                    <span className="composer-tier-section-label" style={{ padding: 0 }}>
                      {isEn ? `Attached (${store.quotes.length})` : `已附文件与引用（${store.quotes.length}）`}
                    </span>
                    <button
                      type="button"
                      className="remote-card-mini-copy"
                      onClick={() => store.clearQuotes()}
                    >
                      {isEn ? 'Clear all' : '清空已附'}
                    </button>
                  </div>
                  <div className="composer-ctx-quotes">
                    {store.quotes.map((q) => (
                      <div key={q.id} className="composer-ctx-quote-row">
                        <span className="composer-ctx-quote-label">{q.label}</span>
                        <button
                          type="button"
                          className="remote-search-clear"
                          aria-label={`Remove ${q.label}`}
                          onClick={() => store.removeQuote(q.id)}
                        >
                          <IconClose size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}

              <div className="ctx-ring-pop-foot">
                <span>
                  {summary.pct >= 75
                    ? isEn
                      ? 'Approaching context limit; Osmat auto-compacts cleanly.'
                      : '接近上下文上限，系统将在阈值处自动无损压缩。'
                    : isEn
                      ? 'Auto-compaction protects long sessions automatically.'
                      : '长对话到达阈值时会自动触发上下文压缩保护。'}
                </span>
                <button type="button" className="remote-card-mini-copy" onClick={onClose}>
                  {isEn ? 'Done' : '收起'}
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
