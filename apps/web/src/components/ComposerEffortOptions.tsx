import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, Infinity as InfinityIcon } from 'lucide-react';
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import { MESSAGES } from '../i18n/messages';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import {
  formatAriaKeyshortcuts,
  getShortcutKeybindingsSnapshot,
  matchesShortcutCombo,
  resolveShortcutEntry,
  subscribeShortcutKeybindings,
  type ShortcutKeybindingsMap,
} from '../utils/shortcutKeybindings';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
import { HoverTooltip, useHoverTooltip } from './HoverTooltip';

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
  open, onToggle, isMobile, composerCardRef, keybindings, children, ...options
}: EffortProps<Level> & {
  open: boolean;
  onToggle: () => void;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLElement | null>;
  keybindings?: ShortcutKeybindingsMap;
  children: (onPicked: (adjustable: boolean) => void) => ReactNode;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const effortRef = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [models, setModels] = useState(true);
  const [storedKeybindings, setStoredKeybindings] = useState<ShortcutKeybindingsMap>(getShortcutKeybindingsSnapshot);
  useEffect(() => subscribeShortcutKeybindings(() => setStoredKeybindings(getShortcutKeybindingsSnapshot())), []);
  const modelShortcut = resolveShortcutEntry('composer-model-effort', keybindings ?? storedKeybindings);
  const modelShortcutCombo = modelShortcut?.enabled ? modelShortcut.bindings[0] : undefined;
  const modelShortcutTitle = modelShortcutCombo ? formatShortcutLabel(modelShortcutCombo) : undefined;
  const modelShortcutAria = modelShortcutCombo ? formatAriaKeyshortcuts(modelShortcutCombo) : undefined;
  const { isEn, modelLabel, value, supported } = options;
  const text = MESSAGES[isEn ? 'en' : 'zh'];
  const { name, label } = composerEffortCopy(value, isEn);
  const title = `${text.selectModel} · ${name}`;
  const adjustable = Boolean(supported?.length);
  const showModels = models || !adjustable;
  const style = useComposerPopoverStyle({
    open, anchorRef: isMobile ? composerCardRef : anchorRef, composerCardRef,
    isMobile, desiredDesktopWidth: 292, align: isMobile ? 'center' : 'start',
  });
  const toggle = (showList: boolean) => {
    if (!open || showModels === showList) onToggle();
    setModels(showList);
  };
  const onPicked = (canAdjust: boolean) => {
    if (canAdjust) return setModels(false);
    anchorRef.current?.focus({ preventScroll: true });
    onToggle();
  };

  useComposerPopoverFocus({
    open,
    ready: Boolean(style),
    containerRef: panel,
    triggerRef: showModels ? anchorRef : effortRef,
    focusKey: showModels ? 'models' : 'effort',
    onEscape: onToggle,
  });

  useEffect(() => {
    if (!modelShortcut?.enabled || !modelShortcut.bindings.length) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (!modelShortcut.bindings.some((combo) => matchesShortcutCombo(event, combo))) return;
      const trigger = anchorRef.current;
      if (!trigger?.getClientRects().length || trigger.closest('[inert], [aria-hidden="true"]') || document.querySelector('dialog:modal')) return;
      event.preventDefault();
      trigger.click();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [modelShortcut]);

  return (
    <div className="composer-tier-wrap is-model-wrap" data-composer-popover="model-trigger" role="group" aria-label={title}>
      <button ref={anchorRef} type="button" className="composer-tool-btn is-model" aria-expanded={open && showModels}
        aria-haspopup="dialog" aria-label={`${text.selectModel} · ${modelLabel}`}
        title={modelShortcutTitle} aria-keyshortcuts={modelShortcutAria} onClick={() => toggle(true)}>
        <span className="composer-model-label">{modelLabel}</span>
      </button>
      {adjustable && (
        <button ref={effortRef} type="button" className="composer-tool-btn is-effort" aria-expanded={open && !showModels}
          aria-haspopup="dialog" aria-label={`${name} · ${label}`} onClick={() => toggle(false)}>
          <span className="composer-effort-label" data-level={value}>{label}</span>
        </button>
      )}
      {style && open && createPortal(
        <div ref={panel} data-composer-popover={showModels ? 'model' : 'effort'}
          className="composer-model-popover ah-effort-bar is-portaled" role="dialog" aria-label={title} style={style}>
          {showModels && (
            <div className="ah-model-list">
              {children(onPicked)}
            </div>
          )}
          {adjustable && (
            <ComposerEffortOptions key={`${modelLabel}:${supported?.join()}`} {...options}
              modelListOpen={showModels} onOpenModel={() => setModels(!showModels)} />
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
  value, supported, isEn, modelLabel, onOpenModel, onSelect, modelListOpen = false,
}: EffortProps<Level> & { onOpenModel: () => void; modelListOpen?: boolean }) {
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
  const Chevron = modelListOpen ? ChevronDown : ChevronUp;
  const commit = (level: Level | '') => {
    setDrag(null);
    if (level === value) return;
    onSelect(level);
    triggerTactileFeedback('tick');
  };

  return (
    <div className="ah-effort-picker" style={style} data-level={current} data-persistent={Boolean(persistent)}>
      <button type="button" className="ah-effort-model" onClick={onOpenModel} aria-expanded={modelListOpen}
        aria-label={`${switchModel} · ${continuous ? persistentLabel : label}`}
        aria-description={continuous ? persistentHint : undefined}>
        <strong className="ah-effort-level" key={current}>{continuous ? `${persistentLabel} · ${persistentHint}` : label}</strong>
        <span><span>{modelLabel}</span><Chevron size={14} aria-hidden="true" /></span>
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
          {last > 0 && <input type="range" min={0} max={last} step={drag === null ? 1 : 'any'} value={position}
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
              <button type="button" className="ah-effort-infinity"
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
