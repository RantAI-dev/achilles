import React from 'react';
import { inputClass, smallButtonClass } from '../../registryWork/formStyles';
import { typeLabel } from './labels';
import {
  customFieldsWithPrompt,
  newCustomFieldRow,
  promptSpecsForType,
  validateCustomFields,
  type CustomFieldRow,
  type CustomFieldsDraft,
  type PromptSpec,
} from './customFields';

export interface WorkCustomFieldsProps {
  typeKey: string;
  draft: CustomFieldsDraft;
  baseFieldValues?: Record<string, unknown>;
  disabled?: boolean;
  showLegend?: boolean;
  onChange: (next: CustomFieldsDraft) => void;
}

const errorClass =
  'cal-tone-red rounded-md bg-[var(--ce-bg)] px-2 py-1.5 text-[11px] text-[var(--ce-text)]';

export const WorkCustomFields: React.FC<WorkCustomFieldsProps> = ({
  typeKey,
  draft,
  baseFieldValues,
  disabled = false,
  showLegend = false,
  onChange,
}) => {
  const validation = validateCustomFields(baseFieldValues ?? {}, draft, typeKey);
  const specs = promptSpecsForType(typeKey);
  const updateRow = (id: string, patch: Partial<CustomFieldRow>): void => {
    onChange({
      ...draft,
      rows: draft.rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    });
  };
  const addRow = (): void => {
    onChange({ ...draft, rows: [...draft.rows, newCustomFieldRow()] });
  };
  const removeRow = (id: string): void => {
    onChange({ ...draft, rows: draft.rows.filter((row) => row.id !== id) });
  };
  const fieldClass = `${inputClass} h-8 max-md:h-11`;

  const promptControl = (spec: PromptSpec) => {
    const error = validation.errorsById[`prompt:${spec.key}`];
    const errorId = `custom-prompt-${typeKey}-${spec.key}-error`;
    const value = draft.prompts[spec.key] ?? '';
    const shared = {
      'aria-label': spec.label,
      'aria-invalid': error ? true : undefined,
      'aria-describedby': error ? errorId : undefined,
      disabled,
      className: fieldClass,
    };
    return (
      <label key={spec.key} className="block space-y-1 text-xs font-medium text-muted-foreground">
        <span>{spec.label}</span>
        {spec.kind === 'select' ? (
          <select
            {...shared}
            value={value}
            onChange={(event) =>
              onChange(customFieldsWithPrompt(draft, spec.key, event.target.value))
            }
          >
            <option value="">Not set</option>
            {spec.options?.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
            {value !== '' && !spec.options?.includes(value) && (
              <option value={value}>{value}</option>
            )}
          </select>
        ) : (
          <input
            {...shared}
            type={spec.kind === 'number' ? 'number' : 'text'}
            min={spec.positiveInteger ? 1 : undefined}
            step={spec.positiveInteger ? 1 : undefined}
            placeholder={spec.kind === 'number' ? '0' : 'Not set'}
            value={value}
            onChange={(event) =>
              onChange(customFieldsWithPrompt(draft, spec.key, event.target.value))
            }
          />
        )}
        {error && (
          <span id={errorId} role="alert" className={`block ${errorClass}`}>
            {error}
          </span>
        )}
      </label>
    );
  };

  const estimateError = validation.errorsById.estimate;

  return (
    <fieldset
      aria-label={showLegend ? undefined : 'Custom fields'}
      className="min-w-0 space-y-3"
    >
      {showLegend && (
        <legend className="mb-2 text-xs font-medium text-muted-foreground">Custom fields</legend>
      )}
      {specs.length > 0 && (
        <div role="group" aria-label={`${typeLabel(typeKey)} fields`} className="space-y-1.5">
          <p className="text-[11px] font-medium text-fg-3">{typeLabel(typeKey)} fields</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">{specs.map(promptControl)}</div>
        </div>
      )}
      <div className="space-y-1.5">
        <p className="text-[11px] font-medium text-fg-3">Fields</p>
        {draft.rows.length === 0 && (
          <p className="text-[11px] text-fg-3">No custom fields yet.</p>
        )}
        {draft.rows.map((row) => {
          const existing = row.original;
          const nameForLabel = row.name.trim() || existing?.name || '';
          const error = validation.errorsById[row.id];
          const errorId = `custom-field-${row.id}-error`;
          const valueLabel = existing ? nameForLabel || 'Field value' : 'Field value';
          const nameLabel = existing ? `${existing.name} field name` : 'Field name';
          const typeLabelText = existing ? `${existing.name} field type` : 'Field type';
          return (
            <div key={row.id} className="space-y-1">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_92px_minmax(0,1fr)_auto] sm:items-center">
                <input
                  value={row.name}
                  disabled={disabled}
                  onChange={(event) => updateRow(row.id, { name: event.target.value })}
                  placeholder="Field name"
                  aria-label={nameLabel}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  className={fieldClass}
                />
                <select
                  value={row.kind}
                  disabled={disabled}
                  onChange={(event) =>
                    updateRow(row.id, { kind: event.target.value as CustomFieldRow['kind'] })
                  }
                  aria-label={typeLabelText}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  className={fieldClass}
                >
                  <option value="text">Text</option>
                  <option value="number">Number</option>
                  <option value="date">Date</option>
                </select>
                <input
                  type={row.kind === 'date' ? 'date' : row.kind === 'number' ? 'number' : 'text'}
                  step={row.kind === 'number' ? 'any' : undefined}
                  value={row.value}
                  disabled={disabled}
                  onChange={(event) => updateRow(row.id, { value: event.target.value })}
                  placeholder={row.kind === 'text' ? 'Value' : undefined}
                  aria-label={valueLabel}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  className={fieldClass}
                />
                {!disabled && (
                  <button
                    type="button"
                    onClick={() => removeRow(row.id)}
                    aria-label={`Remove ${nameForLabel || 'field'}`}
                    className="inline-flex h-8 items-center justify-center rounded-md px-2 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11 cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </div>
              {error && (
                <p id={errorId} role="alert" className={errorClass}>
                  {error}
                </p>
              )}
            </div>
          );
        })}
        {!disabled && (
          <button type="button" onClick={addRow} className={smallButtonClass}>
            Add field
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="block space-y-1 text-xs font-medium text-muted-foreground">
          <span>Estimate</span>
          <input
            type="number"
            min={0}
            step="any"
            value={draft.estimate}
            disabled={disabled}
            onChange={(event) => onChange({ ...draft, estimate: event.target.value })}
            placeholder="Not set"
            aria-label="Estimate"
            aria-invalid={estimateError ? true : undefined}
            aria-describedby={estimateError ? 'custom-estimate-error' : undefined}
            className={fieldClass}
          />
          <span className="block text-[11px] font-normal text-fg-3">Story points, including 0.</span>
          {estimateError && (
            <span id="custom-estimate-error" role="alert" className={`block ${errorClass}`}>
              {estimateError}
            </span>
          )}
        </label>
      </div>
    </fieldset>
  );
};
