/**
 * Host-Owned Declarative Plugin Settings Renderer (`DeclarativePluginSettingsForm.tsx`).
 * Renders the 6 constrained field types (`boolean`, `text`, `url`, `secret`, `select`, `number`)
 * with native Osmat UI primitives and input validation. Zero raw HTML or third-party JS execution.
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  PluginSettingsFieldDescriptor,
  PluginSettingsValues,
} from '@osmat/protocol';
import { SettingsDivider, SettingsFieldRow, SettingsSwitchRow } from '../components/Primitives';

export function isValidPluginHttpUrl(raw: string, allowHttp = true): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    if (allowHttp && parsed.protocol === 'http:') return true;
    return false;
  } catch {
    return false;
  }
}

export function buildInitialDeclarativeValues(
  fields: ReadonlyArray<PluginSettingsFieldDescriptor>,
  initialValues?: PluginSettingsValues,
): PluginSettingsValues {
  const result: PluginSettingsValues = {};
  for (const field of fields) {
    const provided = initialValues?.[field.key];
    if (field.type === 'secret') {
      result[field.key] = '';
    } else if (provided !== undefined) {
      result[field.key] = provided;
    } else if (field.defaultValue !== undefined) {
      result[field.key] = field.defaultValue;
    } else if (field.type === 'boolean') {
      result[field.key] = false;
    } else if (field.type === 'select') {
      result[field.key] = field.options?.[0]?.value ?? '';
    } else if (field.type === 'number') {
      result[field.key] = field.min ?? 0;
    } else {
      result[field.key] = '';
    }
  }
  return result;
}

export function validateDeclarativePluginSettings(
  fields: ReadonlyArray<PluginSettingsFieldDescriptor>,
  values: PluginSettingsValues,
  isEn = false,
  savedSecrets?: ReadonlySet<string> | ReadonlyArray<string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const savedSecretSet = savedSecrets
    ? (savedSecrets instanceof Set ? savedSecrets : new Set(savedSecrets))
    : undefined;
  for (const field of fields) {
    const label = isEn ? (field.labelEn ?? field.label) : field.label;
    const raw = values[field.key];

    if (field.type === 'boolean') {
      if (typeof raw !== 'boolean') errors[field.key] = isEn ? 'Expected a switch value.' : '请选择开关状态。';
      continue;
    }

    if (field.type === 'number') {
      const empty = raw === undefined || raw === '';
      if (empty) {
        if (field.required) {
          errors[field.key] = isEn ? `${label} is required.` : `请填写「${label}」。`;
        }
        continue;
      }
      const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
      if (!Number.isFinite(num)) {
        errors[field.key] = isEn ? `${label} must be a valid number.` : `「${label}」必须是有效数字。`;
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors[field.key] = isEn
          ? `${label} must be at least ${field.min}.`
          : `「${label}」不能小于 ${field.min}。`;
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors[field.key] = isEn
          ? `${label} must be at most ${field.max}.`
          : `「${label}」不能大于 ${field.max}。`;
      }
      continue;
    }

    const str = typeof raw === 'string' ? raw.trim() : '';
    if (field.required && !str) {
      if (!(field.type === 'secret' && savedSecretSet?.has(field.key))) {
        errors[field.key] = isEn ? `${label} is required.` : `请填写「${label}」。`;
      }
      continue;
    }
    if (!str) continue;

    if ((field.minLength !== undefined && str.length < field.minLength) ||
        (field.maxLength !== undefined && str.length > field.maxLength)) {
      errors[field.key] = isEn ? `Invalid length for ${label}.` : `「${label}」长度不符合要求。`;
      continue;
    }

    if (field.type === 'url') {
      if (!isValidPluginHttpUrl(str, field.allowHttp !== false)) {
        errors[field.key] = isEn
          ? `${label} must be a valid ${field.allowHttp === false ? 'HTTPS' : 'HTTP(S)'} URL.`
          : `「${label}」必须是有效的 ${field.allowHttp === false ? 'HTTPS' : 'HTTP(S)'} 地址。`;
      }
      continue;
    }

    if (field.type === 'select') {
      const allowed = field.options?.some((opt) => opt.value === str);
      if (!allowed) {
        errors[field.key] = isEn ? `Invalid option for ${label}.` : `「${label}」选项无效。`;
      }
    }
  }
  return errors;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableSerialize(entry)}`).join(',')}}`;
}

function resolveInitialSavedSecretKeys(
  fields: ReadonlyArray<PluginSettingsFieldDescriptor>,
  initialValues?: PluginSettingsValues,
  savedSecrets?: ReadonlyArray<string>,
): string[] {
  const allowedSecretFields = new Set(
    fields.filter((field) => field.type === 'secret').map((field) => field.key),
  );
  const keys = new Set<string>();
  if (savedSecrets) {
    for (const key of savedSecrets) {
      if (allowedSecretFields.has(key)) keys.add(key);
    }
  }
  for (const key of allowedSecretFields) {
    const value = initialValues?.[key];
    if (typeof value === 'string' && value.trim() !== '') {
      keys.add(key);
    }
  }
  return Array.from(keys).sort((a, b) => a.localeCompare(b));
}

function buildDeclarativeBaselineKey(
  pluginId: string,
  fields: ReadonlyArray<PluginSettingsFieldDescriptor>,
  baselineValues: PluginSettingsValues,
  baselineSavedSecrets: readonly string[],
): string {
  return stableSerialize({ pluginId, fields, baselineValues, baselineSavedSecrets });
}

export interface DeclarativePluginSettingsFormProps {
  pluginId: string;
  fields: ReadonlyArray<PluginSettingsFieldDescriptor>;
  initialValues?: PluginSettingsValues;
  savedSecrets?: ReadonlyArray<string>;
  isEn: boolean;
  saving?: boolean;
  onSave?: (values: PluginSettingsValues, clearedSecrets: readonly string[]) => Promise<boolean> | boolean;
  onToast?: (message: string) => void;
}

export function DeclarativePluginSettingsForm({
  pluginId,
  fields,
  initialValues,
  savedSecrets,
  isEn,
  saving = false,
  onSave,
  onToast,
}: DeclarativePluginSettingsFormProps) {
  const baseId = useId().replace(/:/g, '');
  const baselineValues = buildInitialDeclarativeValues(fields, initialValues);
  const baselineSavedSecrets = resolveInitialSavedSecretKeys(fields, initialValues, savedSecrets);
  const baselineKey = buildDeclarativeBaselineKey(pluginId, fields, baselineValues, baselineSavedSecrets);
  const [values, setValues] = useState<PluginSettingsValues>(() => baselineValues);
  const [savedSecretKeys, setSavedSecretKeys] = useState<string[]>(() => baselineSavedSecrets);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [clearedSecrets, setClearedSecrets] = useState<string[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const pendingSave = useRef<symbol | null>(null);
  const prevPluginIdRef = useRef(pluginId);
  const prevBaselineKeyRef = useRef(baselineKey);

  useEffect(() => {
    const pluginChanged = prevPluginIdRef.current !== pluginId;
    const baselineChanged = prevBaselineKeyRef.current !== baselineKey;
    if (!pluginChanged && (!baselineChanged || isDirty)) return;
    if (pluginChanged) {
      pendingSave.current = null;
      setSubmitting(false);
    }
    prevPluginIdRef.current = pluginId;
    prevBaselineKeyRef.current = baselineKey;
    setValues(baselineValues);
    setSavedSecretKeys((prev) => (
      pluginChanged || savedSecrets !== undefined
        ? baselineSavedSecrets
        : Array.from(new Set([...prev, ...baselineSavedSecrets])).sort((a, b) => a.localeCompare(b))
    ));
    setErrors({});
    setRevealedSecrets({});
    setClearedSecrets([]);
    setIsDirty(false);
  }, [pluginId, baselineKey]);

  const updateField = (key: string, next: boolean | string | number | undefined) => {
    setValues((prev) => ({ ...prev, [key]: next }));
    setIsDirty(true);
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || pendingSave.current) return;
    const activeSavedSecrets = savedSecretKeys.filter((key) => !clearedSecrets.includes(key));
    const validationErrors = validateDeclarativePluginSettings(fields, values, isEn, activeSavedSecrets);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }
    if (!onSave) return;
    const request = Symbol();
    pendingSave.current = request;
    setSubmitting(true);
    try {
      const normalized: PluginSettingsValues = { ...values };
      const updatedSecrets: string[] = [];
      for (const field of fields) {
        if (field.type === 'secret') {
          const raw = normalized[field.key];
          if (typeof raw !== 'string' || raw.trim() === '') {
            delete normalized[field.key];
          } else {
            updatedSecrets.push(field.key);
          }
        }
        if (field.type === 'number' && typeof normalized[field.key] === 'string' && normalized[field.key] !== '') {
          normalized[field.key] = Number(normalized[field.key]);
        }
      }
      const ok = await onSave(normalized, clearedSecrets);
      if (ok && pendingSave.current === request) {
        const savedValues = buildInitialDeclarativeValues(fields, normalized);
        const nextSavedSecrets = Array.from(
          new Set([...activeSavedSecrets, ...updatedSecrets]),
        ).sort((a, b) => a.localeCompare(b));
        prevBaselineKeyRef.current = buildDeclarativeBaselineKey(pluginId, fields, savedValues, nextSavedSecrets);
        setValues(savedValues);
        setSavedSecretKeys(nextSavedSecrets);
        setErrors({});
        setRevealedSecrets({});
        setClearedSecrets([]);
        setIsDirty(false);
        onToast?.(isEn ? 'Plugin settings saved.' : '插件配置已保存。');
      }
    } finally {
      if (pendingSave.current === request) {
        pendingSave.current = null;
        setSubmitting(false);
      }
    }
  };

  const isBusy = saving || submitting;

  return (
    <form
      noValidate
      className="settings-inline-form"
      data-declarative-plugin-form={pluginId}
      onSubmit={(e) => {
        void handleSubmit(e);
      }}
    >
      {fields.map((field, index) => {
        const label = isEn ? (field.labelEn ?? field.label) : field.label;
        const description = isEn ? (field.descriptionEn ?? field.description) : field.description;
        const placeholder = isEn ? (field.placeholderEn ?? field.placeholder) : field.placeholder;
        const fieldId = `${baseId}-${field.key}`;
        const fieldError = errors[field.key];

        if (field.type === 'boolean') {
          return (
            <div key={field.key}>
              {index > 0 ? <SettingsDivider /> : null}
              <SettingsSwitchRow
                title={label}
                detail={description}
                checked={Boolean(values[field.key])}
                disabled={isBusy}
                onChange={(next) => updateField(field.key, next)}
              />
            </div>
          );
        }

        const strValue = values[field.key] === undefined ? '' : String(values[field.key]);
        const descriptionId = description ? `${fieldId}-desc` : undefined;
        const errorId = fieldError ? `${fieldId}-error` : undefined;
        const describedBy = [errorId, descriptionId].filter(Boolean).join(' ') || undefined;
        const isRevealed = Boolean(revealedSecrets[field.key]);
        const revealText = isRevealed ? (isEn ? 'Hide' : '隐藏') : (isEn ? 'Show' : '显示');
        const isCleared = clearedSecrets.includes(field.key);
        const clearText = isCleared
          ? (isEn ? 'Undo clear' : '撤销清除')
          : (isEn ? 'Clear saved secret' : '清除已存凭据');

        return (
          <div key={field.key} className="settings-form-field">
            {index > 0 ? <SettingsDivider /> : null}
            <SettingsFieldRow
              title={label}
              detail={description}
              descriptionId={descriptionId}
              error={fieldError}
              errorId={errorId}
            >
              {field.type === 'select' ? (
                <select
                  id={fieldId}
                  name={field.key}
                  className="remote-input"
                  value={strValue}
                  disabled={isBusy}
                  aria-label={label}
                  aria-invalid={fieldError ? 'true' : undefined}
                  aria-describedby={describedBy}
                  onChange={(e) => updateField(field.key, e.target.value)}
                >
                  {(field.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {isEn ? (opt.labelEn ?? opt.label) : opt.label}
                    </option>
                  ))}
                </select>
              ) : field.type === 'secret' ? (
                <div className="settings-field-row-head declarative-secret-row">
                  <input
                    id={fieldId}
                    name={field.key}
                    type={isRevealed ? 'text' : 'password'}
                    autoComplete="new-password"
                    className="remote-input"
                    value={strValue}
                    placeholder={placeholder}
                    disabled={isBusy || isCleared}
                    aria-label={label}
                    aria-invalid={fieldError ? 'true' : undefined}
                    aria-describedby={describedBy}
                    onChange={(e) => updateField(field.key, e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={isBusy}
                    aria-label={`${revealText} ${label}`}
                    onClick={() =>
                      setRevealedSecrets((prev) => ({ ...prev, [field.key]: !prev[field.key] }))
                    }
                  >
                    {revealText}
                  </button>
                  {!field.required && (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={isBusy}
                      aria-label={`${clearText} ${label}`}
                      onClick={() => {
                        updateField(field.key, '');
                        setClearedSecrets((keys) => keys.includes(field.key)
                          ? keys.filter((key) => key !== field.key)
                          : [...keys, field.key]);
                      }}
                    >
                      {clearText}
                    </button>
                  )}
                </div>
              ) : (
                <input
                  id={fieldId}
                  name={field.key}
                  type={field.type === 'number' ? 'number' : field.type === 'url' ? 'url' : 'text'}
                  className="remote-input"
                  value={strValue}
                  placeholder={placeholder}
                  min={field.type === 'number' ? field.min : undefined}
                  max={field.type === 'number' ? field.max : undefined}
                  step={field.type === 'number' ? field.step : undefined}
                  disabled={isBusy}
                  aria-label={label}
                  aria-invalid={fieldError ? 'true' : undefined}
                  aria-describedby={describedBy}
                  onChange={(e) => {
                    if (field.type === 'number') {
                      const raw = e.target.value;
                      updateField(field.key, raw === '' ? '' : Number(raw));
                    } else {
                      updateField(field.key, e.target.value);
                    }
                  }}
                />
              )}
            </SettingsFieldRow>
          </div>
        );
      })}
      {onSave ? (
        <div className="settings-inline-actions">
          <button type="submit" className="btn btn-compact btn-primary" disabled={isBusy}>
            {isBusy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Settings' : '保存配置')}
          </button>
        </div>
      ) : null}
    </form>
  );
}
