import { useState, type CSSProperties, type RefObject } from 'react';
import { Brain, Gauge, Infinity as InfinityIcon, Minus, Sparkles, Zap } from 'lucide-react';
import { MESSAGES } from '../i18n/messages';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { IconChevronDown, IconChevronRight } from './Icons';

const effortIcons = new Map(Object.entries({ '': Sparkles, none: Minus, minimal: Zap, low: Zap, medium: Gauge, persistent: InfinityIcon }));

export function composerEffortCopy(effort: string, isEn: boolean) {
  const { effortLabel: name, effortLevels } = MESSAGES[isEn ? 'en' : 'zh'];
  const [label, hint] = Object.hasOwn(effortLevels, effort)
    ? effortLevels[effort as keyof typeof effortLevels] : [effort, ''];
  return { name, label, hint, title: [`${name} · ${label}`, hint].filter(Boolean).join('\n') };
}

export function ComposerEffortButton({ value, isEn, open, onClick, buttonRef }: {
  value: string;
  isEn: boolean;
  open: boolean;
  onClick: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { name, label, title } = composerEffortCopy(value, isEn);
  return (
    <button ref={buttonRef} type="button" className="composer-tool-btn is-effort" aria-expanded={open}
      aria-label={name} aria-description={label} title={title} onClick={onClick}>
      <Gauge size={16} strokeWidth={1.85} aria-hidden="true" />
      <span className="composer-tool-label">{label}</span>
      <IconChevronDown size={12} className="composer-tool-caret" />
    </button>
  );
}

export function ComposerEffortOptions<Level extends string>({
  value, supported, isEn, modelLabel, onOpenModel, onSelect,
}: {
  value: Level | '';
  supported: readonly Level[] | undefined;
  isEn: boolean;
  modelLabel: string;
  onOpenModel: () => void;
  onSelect: (effort: Level | '') => void;
}) {
  const text = MESSAGES[isEn ? 'en' : 'zh'];
  const levels: (Level | '')[] = ['', ...(supported ?? [])];
  const last = levels.length - 1;
  const selected = Math.max(0, levels.indexOf(value));
  const [drag, setDrag] = useState<number | null>(null);
  const position = Math.min(drag ?? selected, last);
  const current = levels[Math.round(position)]!;
  const orbit = levels.findIndex(level => level === 'persistent');
  const style = {
    '--effort-progress': `${last ? position / last * 100 : 0}%`,
    '--effort-orbit': Math.max(0, 1 - Math.abs(position - orbit)),
  } as CSSProperties;
  const { name, label, hint } = composerEffortCopy(current, isEn);
  const switchModel = `${text.switchModel} · ${modelLabel}`;
  const ThumbIcon = effortIcons.get(current) ?? Brain;

  const commit = (next: number) => {
    setDrag(null);
    const level = levels[Math.round(next)];
    if (level === undefined || level === value) return;
    onSelect(level);
    triggerTactileFeedback('tick');
  };

  return (
    <div className="ah-effort-picker" style={style} data-neutral={!current || current === 'none'}>
      <div className="ah-effort-level">{label}</div>
      <button type="button" className="ah-effort-model" onClick={onOpenModel} title={switchModel} aria-label={switchModel}>
        <span>{modelLabel}</span>
        <IconChevronRight size={13} />
      </button>
      {last > 0 ? (
        <div className="ah-effort-strip" data-dragging={drag !== null}>
          <div className="ah-effort-track" aria-hidden="true">
            <div className="ah-effort-fill" />
            {levels.map((level, index) => <span key={level} data-filled={index < position} />)}
            <div className="ah-effort-thumb"><ThumbIcon size={15} strokeWidth={2} /></div>
          </div>
          <input
            autoFocus type="range" min={0} max={last} step={drag === null ? 1 : 'any'} value={position}
            aria-label={name} aria-valuetext={label} aria-description={hint} title={hint}
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag(selected);
            }}
            onChange={event => {
              const next = event.currentTarget.valueAsNumber;
              if (drag === null) commit(next);
              else setDrag(next);
            }}
            onPointerUp={event => commit(event.currentTarget.valueAsNumber)}
            onPointerCancel={() => setDrag(null)}
          />
        </div>
      ) : (
        <div className="ah-effort-fixed">{supported ? text.effortFixed : text.effortMissing}</div>
      )}
    </div>
  );
}
