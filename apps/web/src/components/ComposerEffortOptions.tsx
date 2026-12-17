import { useState, type CSSProperties, type RefObject } from 'react';
import { Infinity as InfinityIcon, Minus, Sparkles } from 'lucide-react';
import { MESSAGES } from '../i18n/messages';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { IconChevronRight } from './Icons';

const intensities = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function EffortGlyph({ level, size = 19 }: { level: string; size?: number }) {
  const Icon = level === 'persistent' ? InfinityIcon : level === 'none' ? Minus : !level ? Sparkles : null;
  if (Icon) return <Icon size={size} strokeWidth={1.9} aria-hidden="true" />;
  const strength = intensities.indexOf(level);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
      {[5, 10, 15, 20].map((position, index) => (
        <path key={position} d={`M${position} 19V${15 - index * 4}`} opacity={strength < 0 || index * 2 <= strength + 1 ? 1 : 0.28} />
      ))}
    </svg>
  );
}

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
    <button ref={buttonRef} type="button" className="composer-tool-btn is-effort is-icon-only" aria-expanded={open} aria-haspopup="dialog"
      aria-label={name} aria-description={label} title={title} onClick={onClick}>
      <EffortGlyph key={value} level={value} />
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

  const commit = (next: number) => {
    setDrag(null);
    const level = levels[Math.round(next)];
    if (level === undefined || level === value) return;
    onSelect(level);
    triggerTactileFeedback('tick');
  };

  return (
    <div className="ah-effort-picker" role="dialog" aria-label={name} style={style} data-neutral={!current || current === 'none'}>
      <div className="ah-effort-title">{name}</div>
      <button type="button" className="ah-effort-model" onClick={onOpenModel} title={switchModel} aria-label={switchModel}>
        <span>{modelLabel}</span>
        <IconChevronRight size={13} />
      </button>
      {last > 0 ? (
        <>
          <div className="ah-effort-preview">
            <div className="ah-effort-level" key={current}><EffortGlyph level={current} size={22} />{label}</div>
            <svg className="ah-effort-wave" viewBox="0 0 106 40" fill="none" aria-hidden="true">
              {Array.from({ length: 21 }, (_, index) => {
                const distance = index / 20 - (0.15 + 0.7 * position / last);
                const height = 2 + 14 * Math.exp(-distance * distance * 26);
                return <path key={index} d={`M${3 + index * 5} 19v2`} stroke="currentColor" strokeWidth="3" strokeLinecap="round"
                  style={{ '--wave-height': height, '--wave-delay': `${-index * 73}ms` } as CSSProperties} />;
              })}
            </svg>
          </div>
          <div className="ah-effort-hint" key={`hint-${current}`}>{hint}</div>
          <div className="ah-effort-strip" data-dragging={drag !== null}>
            <div className="ah-effort-track" aria-hidden="true">
              <div className="ah-effort-fill" />
              {levels.map((level, index) => <span key={level} data-filled={index < position} />)}
              <div className="ah-effort-thumb" />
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
          <div className="ah-effort-ends" aria-hidden="true">
            <span>{composerEffortCopy('', isEn).label}</span><span>{composerEffortCopy(levels[last]!, isEn).label}</span>
          </div>
        </>
      ) : (
        <div className="ah-effort-fixed">{supported ? text.effortFixed : text.effortMissing}</div>
      )}
    </div>
  );
}
