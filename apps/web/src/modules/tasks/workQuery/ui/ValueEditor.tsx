import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Checkbox } from '../../../../components/ui/checkbox';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import { fieldKind } from '../contract';
import type { Choice, Field, Operator, QueryContext, QueryRow } from '../contract';
import { choiceLabel, choiceOptions, fieldTitle, operatorIsMulti } from './queryModel';

const DATE_PRESETS: { value: string; label: string; token: string }[] = [
  { value: 'today()', label: 'Today', token: 'today()' },
  { value: 'endOfWeek()', label: 'End of week', token: 'endOfWeek()' },
  { value: '-7d', label: 'Last 7 days', token: '-7d' },
  { value: '+7d', label: 'Next 7 days', token: '+7d' },
];

export interface ValueEditorProps {
  field: Field;
  operator: Operator;
  values: string[];
  context: QueryContext;
  rows: QueryRow[];
  loading?: boolean;
  onChange: (values: string[]) => void;
}

const ChoiceMultiSelect: React.FC<{
  field: Field;
  values: string[];
  options: Choice[];
  context: QueryContext;
  loading?: boolean;
  onChange: (values: string[]) => void;
}> = ({ field, values, options, context, loading, onChange }) => {
  const [search, setSearch] = useState('');
  const selected = new Set(values);
  const merged = useMemo(() => {
    const result = [...options];
    const seen = new Set(result.map((option) => option.value));
    for (const value of values) {
      if (!seen.has(value)) {
        seen.add(value);
        result.push({ value, label: value });
      }
    }
    return result;
  }, [options, values]);
  const query = search.trim().toLowerCase();
  const visible = query
    ? merged.filter(
        (option) =>
          option.label.toLowerCase().includes(query) || option.value.toLowerCase().includes(query),
      )
    : merged;
  const toggle = (value: string, checked: boolean) => {
    if (checked) onChange([...values.filter((item) => item !== value), value]);
    else onChange(values.filter((item) => item !== value));
  };
  return (
    <div className="min-w-0 space-y-1.5" role="group" aria-label={`${fieldTitle(field, context)} values`}>
      <label className="relative block">
        <Search
          className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3"
          aria-hidden="true"
        />
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search values"
          aria-label="Search values"
          className={cn(inputClass, 'h-8 pl-7 text-xs max-md:h-10')}
        />
      </label>
      {loading && (
        <p role="status" className="text-[11px] text-fg-3">
          Loading choices…
        </p>
      )}
      <div className="max-h-32 overflow-y-auto rounded-md border border-border bg-background p-1">
        {visible.length === 0 ? (
          <p className="px-1.5 py-1.5 text-[11px] text-fg-3">No matching values</p>
        ) : (
          visible.map((option) => (
            <div
              key={option.value}
              className="flex min-h-8 items-center gap-2 rounded px-1.5 text-xs text-foreground hover:bg-hover max-md:min-h-11"
            >
              <Checkbox
                checked={selected.has(option.value)}
                onCheckedChange={(checked) => toggle(option.value, checked)}
                aria-label={option.label}
              />
              <button
                type="button"
                onClick={() => toggle(option.value, !selected.has(option.value))}
                className="min-w-0 flex-1 truncate py-1 text-left text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
              >
                {option.label}
              </button>
            </div>
          ))
        )}
      </div>
      {values.length > 0 && (
        <p className="truncate text-[11px] text-fg-3">
          {values.length} selected
        </p>
      )}
    </div>
  );
};

export const ValueEditor: React.FC<ValueEditorProps> = ({
  field,
  operator,
  values,
  context,
  rows,
  loading,
  onChange,
}) => {
  const kind = fieldKind(field, context);
  const options = useMemo(() => choiceOptions(field, context, rows), [field, context, rows]);
  // Queries may use names or IDs. Never turn an ambiguous name into a single ID.
  const choices = useMemo(() => values.map(value => {
    if (options.some(c => c.value === value)) return value;
    const needle = value.toLowerCase();
    const matches = options.filter(c => c.value.toLowerCase() === needle || c.label.toLowerCase() === needle);
    return matches.length === 1 ? matches[0].value : value;
  }), [options, values]);
  const first = (kind === 'choice' ? choices : values)[0] ?? '';

  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY') {
    return <p className="pt-2 text-[11px] text-fg-3">No value needed</p>;
  }

  if (kind === 'choice') {
    if (operatorIsMulti(operator)) {
      return (
        <ChoiceMultiSelect
          field={field}
          values={choices}
          options={options}
          context={context}
          loading={loading}
          onChange={onChange}
        />
      );
    }
    const current = first;
    const hasCurrent = options.some((option) => option.value === current);
    return (
      <select
        aria-label="Value"
        value={current}
        onChange={(event) => onChange(event.target.value ? [event.target.value] : [])}
        className={cn(inputClass, 'text-xs')}
      >
        <option value="">Select a value</option>
        {!hasCurrent && current !== '' && (
          <option value={current}>{choiceLabel(field, current, context)}</option>
        )}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }

  if (kind === 'date') {
    return (
      <div className="min-w-0 space-y-1.5">
        <input
          type="text"
          aria-label="Value"
          value={first}
          onChange={(event) => onChange(event.target.value.trim() === '' ? [] : [event.target.value])}
          placeholder="YYYY-MM-DD or today()"
          className={cn(inputClass, 'text-xs')}
        />
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Date presets">
          {DATE_PRESETS.map((preset) => {
            const active = first === preset.value;
            return (
              <button
                key={preset.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChange([preset.value])}
                className={cn(
                  'inline-flex h-7 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-11',
                  active
                    ? 'border-primary/45 bg-primary/10 text-primary'
                    : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {preset.label}
                <code className="text-[10px] font-normal opacity-75" aria-hidden="true">
                  {preset.token}
                </code>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (kind === 'number') {
    return (
      <input
        type="number"
        aria-label="Value"
        value={first}
        onChange={(event) => onChange(event.target.value === '' ? [] : [event.target.value])}
        className={cn(inputClass, 'text-xs')}
      />
    );
  }

  return (
    <input
      type="text"
      aria-label="Value"
      value={first}
      onChange={(event) => onChange(event.target.value.trim() === '' ? [] : [event.target.value])}
      placeholder={kind === 'text' ? 'Text value' : 'Value'}
      className={cn(inputClass, 'text-xs')}
    />
  );
};
