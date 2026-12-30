/**
 * Osmat — Typed Model Generation Parameter Controls (`GenerationParamsFields.tsx`).
 * Reusable for Model Provider Profile defaults (Settings) and per-session overrides (Composer).
 * Disabled toggles omit the field from payloads so providers use their native defaults.
 * Author: Tanner
 */
import { useEffect, useId, useState } from 'react';
import {
  GENERATION_TEMPERATURE_MAX,
  GENERATION_TEMPERATURE_MIN,
  GENERATION_TOP_P_MAX,
  GENERATION_TOP_P_MIN,
  normalizeGenerationParams,
  type ModelGenerationParams,
} from '@osmat/protocol';
import type { SamplingLockReason } from '@osmat/plugins/wire-generation-params';
import { useI18n } from '../i18n/messages';
import { DetailHelpToggletip } from './DetailHelpTip';

export interface GenerationParamsFieldsProps {
  value?: ModelGenerationParams;
  fallbackParams?: ModelGenerationParams;
  modelMaxOutputTokens?: number;
  samplingLockedReason?: SamplingLockReason;
  onChange: (next: ModelGenerationParams | undefined) => void;
  variant?: 'settings' | 'composer';
  disabled?: boolean;
  idPrefix?: string;
}

const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_TOP_P = 0.95;
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

function roundToStep(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function GenerationParamsFields({
  value,
  fallbackParams,
  modelMaxOutputTokens,
  samplingLockedReason,
  onChange,
  variant = 'settings',
  disabled = false,
  idPrefix,
}: GenerationParamsFieldsProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const reactId = useId();
  const prefix = idPrefix ?? `gen-params-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const tempEnabled = value?.temperature !== undefined;
  const topPEnabled = value?.topP !== undefined;
  const maxTokensEnabled = value?.maxOutputTokens !== undefined;
  const hasAnyOverride = tempEnabled || topPEnabled || maxTokensEnabled;
  const samplingLocked = Boolean(samplingLockedReason);
  const samplingDisabled = disabled || samplingLocked;

  const [maxTokensDraft, setMaxTokensDraft] = useState<string>(
    value?.maxOutputTokens !== undefined ? String(value.maxOutputTokens) : '',
  );

  useEffect(() => {
    setMaxTokensDraft(value?.maxOutputTokens !== undefined ? String(value.maxOutputTokens) : '');
  }, [value?.maxOutputTokens]);

  const emit = (patch: Partial<ModelGenerationParams>) => {
    const merged: ModelGenerationParams = {
      ...(value ?? {}),
      ...patch,
    };
    onChange(normalizeGenerationParams(merged));
  };

  const toggleTemperature = () => {
    if (samplingDisabled) return;
    if (tempEnabled) {
      emit({ temperature: undefined });
    } else {
      emit({ temperature: fallbackParams?.temperature ?? DEFAULT_TEMPERATURE });
    }
  };

  const toggleTopP = () => {
    if (samplingDisabled) return;
    if (topPEnabled) {
      emit({ topP: undefined });
    } else {
      emit({ topP: fallbackParams?.topP ?? DEFAULT_TOP_P });
    }
  };

  const toggleMaxTokens = () => {
    if (disabled) return;
    if (maxTokensEnabled) {
      emit({ maxOutputTokens: undefined });
    } else {
      const cap = modelMaxOutputTokens && modelMaxOutputTokens > 0 ? modelMaxOutputTokens : undefined;
      const initial = fallbackParams?.maxOutputTokens
        ?? (cap ? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, cap) : DEFAULT_MAX_OUTPUT_TOKENS);
      emit({ maxOutputTokens: Math.max(1, Math.trunc(initial)) });
    }
  };

  const handleMaxTokensInput = (raw: string) => {
    setMaxTokensDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 1) return;
    const clamped = modelMaxOutputTokens && modelMaxOutputTokens > 0
      ? Math.min(Math.trunc(parsed), modelMaxOutputTokens)
      : Math.trunc(parsed);
    emit({ maxOutputTokens: clamped });
  };

  const handleMaxTokensBlur = () => {
    if (!maxTokensEnabled) return;
    const parsed = Number(maxTokensDraft.trim());
    if (!Number.isFinite(parsed) || parsed < 1) {
      setMaxTokensDraft(value?.maxOutputTokens !== undefined ? String(value.maxOutputTokens) : '');
      return;
    }
    const clamped = modelMaxOutputTokens && modelMaxOutputTokens > 0
      ? Math.min(Math.trunc(parsed), modelMaxOutputTokens)
      : Math.trunc(parsed);
    setMaxTokensDraft(String(clamped));
    if (clamped !== value?.maxOutputTokens) emit({ maxOutputTokens: clamped });
  };

  const lockNote = samplingLockedReason === 'anthropic_thinking'
    ? (isEn
      ? 'Extended thinking is active; Temperature and Top-P are omitted automatically.'
      : '当前已启用扩展思考，Temperature 与 Top-P 会自动忽略。')
    : samplingLockedReason === 'openai_reasoning'
      ? (isEn
        ? 'Reasoning model ignores sampling; Temperature and Top-P are omitted automatically.'
        : '当前推理模型不支持采样参数，Temperature 与 Top-P 会自动忽略。')
      : null;

  const inheritedLabel = (val: string) => (isEn ? `Profile ${val}` : `配置默认 ${val}`);
  const defaultLabel = isEn ? 'Default' : '模型默认';

  return (
    <div className={`gen-params-card ${variant === 'composer' ? 'is-composer' : 'is-settings'}`}>
      <div className="gen-params-head">
        <span className="gen-params-title">
          {variant === 'composer'
            ? (isEn ? 'Generation Parameters' : '生成参数覆盖')
            : (isEn ? 'Default Generation Parameters' : '默认生成参数')}
        </span>
        {variant === 'composer' && hasAnyOverride ? (
          <button
            type="button"
            className="gen-params-reset"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            {isEn ? 'Reset' : '重置'}
          </button>
        ) : null}
      </div>

      {lockNote ? (
        <div className="gen-params-lock-note" role="note">
          {lockNote}
        </div>
      ) : null}

      <div className={`gen-params-row ${samplingLocked ? 'is-locked' : ''}`}>
        <div className="gen-params-row-head">
          <div className="gen-params-label-group">
            <label htmlFor={`${prefix}-temp`} className="gen-params-label">
              {variant === 'composer'
                ? (isEn ? 'Temperature' : '温度')
                : (isEn ? 'Temperature' : '温度 (Temperature)')}
            </label>
            <DetailHelpToggletip
              title={isEn ? 'Temperature' : '温度 (Temperature)'}
              detail={
                isEn
                  ? 'Controls output randomness (0.0 to 2.0). Lower values are more focused and deterministic; higher values increase variety. Turn off to let the provider use its default.'
                  : '控制输出随机性（0.0–2.0）。数值越低回答越稳定聚焦，数值越高表达越发散。关闭后将不发送该字段，沿用服务商默认值。'
              }
              isEn={isEn}
            />
          </div>
          <div className="gen-params-row-right">
            <span className="gen-params-value">
              {tempEnabled
                ? (value?.temperature ?? DEFAULT_TEMPERATURE).toFixed(1)
                : fallbackParams?.temperature !== undefined
                  ? inheritedLabel(fallbackParams.temperature.toFixed(1))
                  : defaultLabel}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={tempEnabled}
              aria-label={isEn ? 'Enable Temperature override' : '启用温度覆盖'}
              className={`ht-switch${tempEnabled ? ' is-checked' : ''}`}
              disabled={samplingDisabled}
              onClick={toggleTemperature}
            >
              <span className="ht-switch-thumb" />
            </button>
          </div>
        </div>
        {tempEnabled ? (
          <div className="gen-params-slider-wrap">
            <input
              id={`${prefix}-temp`}
              type="range"
              className="gen-params-range"
              min={GENERATION_TEMPERATURE_MIN}
              max={GENERATION_TEMPERATURE_MAX}
              step={0.1}
              disabled={samplingDisabled}
              value={value?.temperature ?? DEFAULT_TEMPERATURE}
              onChange={(e) => emit({ temperature: roundToStep(Number(e.target.value), 1) })}
            />
          </div>
        ) : null}
      </div>

      <div className={`gen-params-row ${samplingLocked ? 'is-locked' : ''}`}>
        <div className="gen-params-row-head">
          <div className="gen-params-label-group">
            <label htmlFor={`${prefix}-top-p`} className="gen-params-label">
              {variant === 'composer'
                ? 'Top-P'
                : (isEn ? 'Top-P' : '核采样 (Top-P)')}
            </label>
            <DetailHelpToggletip
              title={isEn ? 'Top-P' : '核采样 (Top-P)'}
              detail={
                isEn
                  ? 'Nucleus sampling probability cutoff (0.0 to 1.0). Only tokens within the cumulative probability mass are considered. Usually adjust either Temperature or Top-P.'
                  : '核采样概率阈值（0.0–1.0），仅从累计概率达到该阈值的候选词中采样。通常只需调整温度或 Top-P 其中一项。'
              }
              isEn={isEn}
            />
          </div>
          <div className="gen-params-row-right">
            <span className="gen-params-value">
              {topPEnabled
                ? (value?.topP ?? DEFAULT_TOP_P).toFixed(2)
                : fallbackParams?.topP !== undefined
                  ? inheritedLabel(fallbackParams.topP.toFixed(2))
                  : defaultLabel}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={topPEnabled}
              aria-label={isEn ? 'Enable Top-P override' : '启用 Top-P 覆盖'}
              className={`ht-switch${topPEnabled ? ' is-checked' : ''}`}
              disabled={samplingDisabled}
              onClick={toggleTopP}
            >
              <span className="ht-switch-thumb" />
            </button>
          </div>
        </div>
        {topPEnabled ? (
          <div className="gen-params-slider-wrap">
            <input
              id={`${prefix}-top-p`}
              type="range"
              className="gen-params-range"
              min={GENERATION_TOP_P_MIN}
              max={GENERATION_TOP_P_MAX}
              step={0.05}
              disabled={samplingDisabled}
              value={value?.topP ?? DEFAULT_TOP_P}
              onChange={(e) => emit({ topP: roundToStep(Number(e.target.value), 2) })}
            />
          </div>
        ) : null}
      </div>

      <div className="gen-params-row">
        <div className="gen-params-row-head">
          <div className="gen-params-label-group">
            <label htmlFor={`${prefix}-max-tokens`} className="gen-params-label">
              {variant === 'composer'
                ? (isEn ? 'Max Tokens' : '最大输出')
                : (isEn ? 'Max Output Tokens' : '最大输出 Token')}
            </label>
            <DetailHelpToggletip
              title={isEn ? 'Max Output Tokens' : '最大输出 Token'}
              detail={
                isEn
                  ? 'Upper bound on tokens generated per reply. Automatically clamped to the selected model maximum and active thinking budget when needed.'
                  : '限制单次回复最多生成的 Token 数量。实际请求会自动遵循所选模型上限与思考预算约束；关闭后沿用模型默认上限。'
              }
              isEn={isEn}
            />
          </div>
          <div className="gen-params-row-right">
            {!maxTokensEnabled ? (
              <span className="gen-params-value">
                {fallbackParams?.maxOutputTokens !== undefined
                  ? inheritedLabel(String(fallbackParams.maxOutputTokens))
                  : defaultLabel}
              </span>
            ) : null}
            <button
              type="button"
              role="switch"
              aria-checked={maxTokensEnabled}
              aria-label={isEn ? 'Enable Max Output Tokens override' : '启用最大输出 Token 覆盖'}
              className={`ht-switch${maxTokensEnabled ? ' is-checked' : ''}`}
              disabled={disabled}
              onClick={toggleMaxTokens}
            >
              <span className="ht-switch-thumb" />
            </button>
          </div>
        </div>
        {maxTokensEnabled ? (
          <div className="gen-params-number-wrap">
            <input
              id={`${prefix}-max-tokens`}
              type="number"
              inputMode="numeric"
              className="gen-params-number-input"
              min={1}
              max={modelMaxOutputTokens && modelMaxOutputTokens > 0 ? modelMaxOutputTokens : undefined}
              step={1}
              disabled={disabled}
              value={maxTokensDraft}
              onChange={(e) => handleMaxTokensInput(e.target.value)}
              onBlur={handleMaxTokensBlur}
            />
            {modelMaxOutputTokens && modelMaxOutputTokens > 0 ? (
              <span className="gen-params-cap-hint">
                {isEn ? `Max ${modelMaxOutputTokens}` : `上限 ${modelMaxOutputTokens}`}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
