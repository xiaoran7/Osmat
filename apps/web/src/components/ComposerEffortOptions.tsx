import { REASONING_EFFORTS, type ReasoningEffort } from '@osmat/protocol';
import type { ProductEffortLevel } from '../types/product';

const effortCopy: Record<ProductEffortLevel, [zh: string, en: string, descZh: string, descEn: string]> = {
  '': ['自动', 'Auto', '由当前会话和模型决定推理强度', 'Let the current session and model determine reasoning effort'],
  none: ['直出', 'None', '关闭额外推理', 'Disable additional reasoning'],
  low: ['极速', 'Fast', '适合简单问答和轻量改动', 'For quick questions and small edits'],
  medium: ['均衡', 'Balanced', '兼顾响应速度和推理深度', 'Balance response time and reasoning depth'],
  high: ['深度', 'Deep', '适合复杂推理、架构和排错', 'For complex reasoning, architecture and debugging'],
  xhigh: ['极致', 'Max', '使用模型支持的最高档位', 'Use the highest reasoning level'],
};

export function composerEffortLabel(effort: ProductEffortLevel, isEn: boolean): string {
  return effortCopy[effort][isEn ? 1 : 0];
}

export function effectiveComposerEffort(value: ProductEffortLevel | undefined, supported?: ReadonlyArray<ReasoningEffort>): ProductEffortLevel {
  return value && supported?.includes(value) !== false ? value : '';
}

export function ComposerEffortOptions({
  value, supported, isEn, onSelect,
}: {
  value: ProductEffortLevel;
  supported?: ReadonlyArray<ReasoningEffort>;
  isEn: boolean;
  onSelect: (effort: ProductEffortLevel) => void;
}) {
  return (
    <>
      <div className="ah-effort-bar-head">
        <span className="ah-effort-bar-title">{isEn ? 'Thinking effort' : '思考强度'}</span>
        <button
          type="button"
          className={`ah-effort-seg${value === '' ? ' active' : ''}`}
          aria-pressed={value === ''}
          onClick={() => onSelect('')}
        >
          {composerEffortLabel('', isEn)}
        </button>
      </div>
      <div className="ah-effort-strip" role="radiogroup" aria-label={isEn ? 'Thinking effort' : '思考强度'}>
        {REASONING_EFFORTS.map((effort) => (
          <button
            key={effort}
            type="button"
            role="radio"
            aria-checked={value === effort}
            disabled={supported?.includes(effort) === false}
            className={`ah-effort-seg${value === effort ? ' active' : ''}`}
            onClick={() => onSelect(effort)}
          >
            {composerEffortLabel(effort, isEn)}
          </button>
        ))}
      </div>
      <div className="ah-effort-desc">{effortCopy[value][isEn ? 3 : 2]}</div>
    </>
  );
}
