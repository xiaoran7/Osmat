import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Infinity as InfinityIcon } from 'lucide-react';
import { MESSAGES } from '../i18n/messages';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { HoverTooltip, useHoverTooltip } from './HoverTooltip';
import { IconArrowLeft, IconChevronRight } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export function composerEffortCopy(effort: string, isEn: boolean) {
  const { effortLabel: name, effortLevels } = MESSAGES[isEn ? 'en' : 'zh'];
  const [label, hint] = Object.hasOwn(effortLevels, effort)
    ? effortLevels[effort as keyof typeof effortLevels] : [effort, ''];
  return { name, label, hint, title: [`${name} · ${label}`, hint].filter(Boolean).join('\n') };
}

interface EffortProps<Level extends string> {
  value: Level | '';
  supported: readonly Level[] | undefined;
  isEn: boolean;
  modelLabel: string;
  onSelect: (effort: Level | '') => void;
}

export function ComposerModelControl<Level extends string>({
  open, onToggle, isMobile, composerCardRef, children, ...options
}: EffortProps<Level> & {
  open: boolean;
  onToggle: () => void;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  children: (back: () => void) => ReactNode;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [models, setModels] = useState(false);
  const [visible, setVisible] = useState(false);
  const { isEn, modelLabel, value, supported } = options;
  const text = MESSAGES[isEn ? 'en' : 'zh'];
  const { name, label } = composerEffortCopy(value, isEn);
  const title = `${text.selectModel} · ${name}`;
  const selection = supported?.length ? `${modelLabel} · ${label}` : modelLabel;
  const style = useComposerPopoverStyle({
    open: open || visible, anchorRef: isMobile ? composerCardRef : anchorRef, composerCardRef,
    isMobile, desiredDesktopWidth: 292, align: isMobile ? 'center' : 'start',
  });
  const showModels = models || !supported?.length;
  const back = () => setModels(false);
  const prevModelsRef = useRef(false);
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  useEffect(() => {
    const wasModels = prevModelsRef.current;
    prevModelsRef.current = models;
    if (open && wasModels && !models && !supported?.length) {
      onToggleRef.current();
    }
  }, [open, models, supported?.length]);

  useComposerPopoverFocus({
    open,
    ready: Boolean(style),
    containerRef: panel,
    triggerRef: anchorRef,
    focusKey: showModels ? 'models' : 'effort',
    onEscape: () => {
      if (models && supported?.length) back();
      else onToggleRef.current();
    },
  });

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.code !== 'KeyM' || event.repeat || event.isComposing) return;
      const trigger = anchorRef.current;
      if (!trigger?.getClientRects().length || trigger.closest('[inert], [aria-hidden="true"]') || document.querySelector('dialog:modal')) return;
      event.preventDefault();
      trigger.click();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    if (open && models) return registerOverlayBackHandler(back);
  }, [open, models]);

  useLayoutEffect(() => {
    if (open) {
      setVisible(true);
      return;
    }
    if (!visible) return;
    const hide = () => {
      setVisible(false);
      setModels(false);
    };
    if (!panel.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return hide();
    const exit = panel.current.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(5px) scale(.96)' }],
      { duration: 115, easing: 'ease-in', fill: 'both' });
    exit.onfinish = hide;
    return () => exit.cancel();
  }, [open, visible]);

  const previousHeight = useRef(0);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !open) {
      previousHeight.current = 0;
      return;
    }
    const height = element.offsetHeight;
    const from = previousHeight.current;
    previousHeight.current = height;
    if (!from || from === height || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const transition = element.animate([{ height: `${from}px` }, { height: `${height}px` }],
      { duration: 220, easing: 'cubic-bezier(.18,.84,.25,1)' });
    return () => transition.cancel();
  }, [open, showModels, Boolean(style)]);

  return (
    <div className="composer-tier-wrap is-model-wrap" data-composer-popover="model-trigger">
      <button ref={anchorRef} type="button" className="composer-tool-btn is-model" aria-expanded={open}
        aria-haspopup="dialog" aria-label={`${title} · ${selection}`}
        title="Ctrl+Shift+M" aria-keyshortcuts="Control+Shift+M" onClick={onToggle}>
        <span className="composer-model-label">{modelLabel}</span>
        {!!supported?.length && <span key={value} className="composer-effort-label" data-level={value}>{label}</span>}
      </button>
      {style && (open || visible) && createPortal(
        <div ref={panel} data-composer-popover={showModels ? 'model' : 'effort'} inert={!open}
          className="composer-model-popover ah-effort-bar is-portaled" role="dialog" aria-label={title} style={style}>
          {showModels ? (
            <div className="ah-model-list">
              {supported?.length ? (
                <button type="button" className="ah-model-back" onClick={back} autoFocus>
                  <IconArrowLeft size={14} />{text.selectModel}
                </button>
              ) : <div className="composer-tier-section-label">{text.selectModel}</div>}
              {children(supported?.length ? back : onToggle)}
            </div>
          ) : (
            <ComposerEffortOptions key={supported.join()} {...options} onOpenModel={() => setModels(true)} />
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

const stars = Array.from({ length: 38 }, (_, index) => {
  const phase = index * 2.4;
  const offset = Math.sin(index * 17.1);
  return (
    <circle key={index} cx={6 + (index * 97 % 241)} cy={13 + offset * 9} r={1.35 + .75 * Math.cos(phase)}
      style={{
        '--drift-x': `${Math.round(13 * Math.cos(phase))}px`,
        '--drift-y': `${Math.round(5 * Math.sin(phase))}px`,
        animationDuration: `${1800 + index * 433 % 1700}ms`,
        animationDelay: `${-index * 379 % 2700}ms`,
      } as CSSProperties} />
  );
});

function EffortBurst() {
  return (
    <svg className="ah-effort-burst" viewBox="-30 -30 60 60">
      {Array.from({ length: 13 }, (_, index) => {
        const angle = index * Math.PI * 2 / 13;
        const radius = 16 + index % 3;
        return <circle key={index} cx={radius * Math.cos(angle)} cy={radius * Math.sin(angle)} r={1.6 + index % 3 * .45} />;
      })}
    </svg>
  );
}

export function ComposerEffortOptions<Level extends string>({
  value, supported, isEn, modelLabel, onOpenModel, onSelect,
}: EffortProps<Level> & { onOpenModel: () => void }) {
  const text = MESSAGES[isEn ? 'en' : 'zh'];
  const persistent = supported?.find(level => level === 'persistent');
  const levels: (Level | '')[] = ['', ...(supported ?? []).filter(level => level !== persistent)];
  const last = levels.length - 1;
  const previous = useRef<Level | ''>('');
  const selected = value === persistent ? last : Math.max(0, levels.indexOf(value));
  const [drag, setDrag] = useState<number | null>(null);
  const position = Math.min(drag ?? selected, last);
  const continuous = drag === null && value === persistent;
  const current = continuous ? value : levels[Math.round(position)]!;
  const style = { '--effort-progress': `${continuous ? 100 : last ? position / last * 100 : 0}%` } as CSSProperties;
  const { name, label, hint } = composerEffortCopy(levels[Math.round(position)]!, isEn);
  const [persistentLabel, persistentHint] = text.effortLevels.persistent;
  const persistentTip = useHoverTooltip({ disabled: !persistent });
  const switchModel = `${text.switchModel} · ${modelLabel}`;
  const commit = (level: Level | '') => {
    setDrag(null);
    if (level === value) return;
    onSelect(level);
    triggerTactileFeedback('tick');
  };

  return (
    <div className="ah-effort-picker" style={style} data-level={current} data-persistent={Boolean(persistent)}>
      <button type="button" className="ah-effort-model" onClick={onOpenModel}
        aria-label={`${switchModel} · ${continuous ? persistentLabel : label}`}
        aria-description={continuous ? persistentHint : undefined}>
        <strong className="ah-effort-level" key={current}>{continuous ? persistentLabel : label}</strong>
        <span><span>{continuous ? persistentHint : modelLabel}</span>{!continuous && <IconChevronRight size={13} />}</span>
      </button>
      {last > 0 || persistent ? (
        <div className="ah-effort-strip" data-dragging={drag !== null}>
          <div className="ah-effort-track" aria-hidden="true">
            <div className="ah-effort-fill">
              {(current === 'ultra' || continuous) && <svg viewBox="0 0 260 26" preserveAspectRatio="none">{stars}</svg>}
            </div>
            {levels.map((level, index) => <span key={level} data-filled={index < position} />)}
            <div className="ah-effort-thumb">
              {(current === 'ultra' || continuous) && <EffortBurst key={current} />}
            </div>
          </div>
          {last > 0 && <input autoFocus={!continuous} type="range" min={0} max={last} step={drag === null ? 1 : 'any'} value={position}
            aria-label={name} aria-valuetext={label} aria-description={hint} title={hint}
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag(selected);
            }}
            onChange={event => {
              const next = event.currentTarget.valueAsNumber;
              if (drag === null) commit(levels[next]!);
              else setDrag(next);
            }}
            onPointerUp={event => commit(levels[Math.round(event.currentTarget.valueAsNumber)]!)}
            onPointerCancel={() => setDrag(null)}
          />}
          {persistent && (
            <>
              <button type="button" className="ah-effort-infinity" autoFocus={continuous || !last}
                aria-label={persistentLabel} aria-description={persistentHint} aria-pressed={continuous}
                {...persistentTip.triggerProps}
                onClick={() => {
                  persistentTip.closeImmediately();
                  if (!continuous) previous.current = levels[selected]!;
                  commit(continuous ? previous.current : persistent);
                }}>
                <InfinityIcon size={19} aria-hidden="true" />
              </button>
              <HoverTooltip open={persistentTip.open} tooltipProps={persistentTip.tooltipProps} className="ah-effort-infinity-tip">
                {persistentLabel}
              </HoverTooltip>
            </>
          )}
        </div>
      ) : <div className="ah-effort-fixed">{supported ? text.effortFixed : text.effortMissing}</div>}
    </div>
  );
}
