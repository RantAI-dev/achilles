import React, { useEffect, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { cn } from '../../../../lib/cn';
import { inputClass } from '../../registryWork/formStyles';
import { fieldKind } from '../contract';
import type { Bucket, Field, Grouping, QueryContext } from '../contract';
import { fieldOptions, normalizeGroups } from './queryModel';

const BUCKETS: { value: Bucket; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'relative', label: 'Relative' },
];

export interface GroupingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: Grouping[];
  context: QueryContext;
  onChange: (groups: Grouping[]) => void;
}

export const GroupingDialog: React.FC<GroupingDialogProps> = ({
  open,
  onOpenChange,
  groups,
  context,
  onChange,
}) => {
  const [draft, setDraft] = useState<Grouping[]>(() => groups.map((group) => ({ ...group })));

  // Reset only on open so a parent rerender cannot overwrite an in-progress grouping draft.
  useEffect(() => {
    if (open) setDraft(groups.map((group) => ({ ...group })));
  }, [open]);

  const fields = fieldOptions(context);
  const first = draft[0];
  const second = draft[1];
  const firstKind = first ? fieldKind(first.field, context) : null;
  const secondKind = second ? fieldKind(second.field, context) : null;
  const firstOptions = fields.filter((option) => option.field !== second?.field);
  const secondOptions = fields.filter((option) => option.field !== first?.field);

  const pickField = (index: 0 | 1, field: Field | '') => {
    if (!field) {
      setDraft((previous) => previous.filter((_, at) => at !== index));
      return;
    }
    setDraft((previous) => {
      if (index === 1 && previous[0]?.field === field) return previous;
      if (index === 0 && previous[1]?.field === field) return previous.slice(1);
      const current = previous[index];
      const kind = fieldKind(field, context);
      const bucket: Bucket =
        kind === 'date'
          ? current && current.field === field && current.bucket !== 'value'
            ? current.bucket
            : 'day'
          : 'value';
      // Priority reads from most urgent down unless someone flips it.
      const natural = (key: Field) => (key === 'priority' ? 'desc' : 'asc');
      const flipped = current && current.direction !== natural(current.field);
      const direction = flipped ? current.direction : natural(field);
      const entry: Grouping = { field, direction, bucket };
      if (index === 0) return [entry, ...(previous[1] ? [previous[1]] : [])];
      if (!previous[0]) return [entry];
      return [previous[0], entry];
    });
  };

  const setDirection = (index: 0 | 1, direction: 'asc' | 'desc') => {
    setDraft((previous) =>
      previous.map((entry, at) => (at === index ? { ...entry, direction } : entry)),
    );
  };

  const setBucket = (index: 0 | 1, bucket: Bucket) => {
    setDraft((previous) =>
      previous.map((entry, at) => (at === index ? { ...entry, bucket } : entry)),
    );
  };

  const apply = () => {
    onChange(normalizeGroups(draft));
    onOpenChange(false);
  };

  const slot = (
    index: 0 | 1,
    field: Field | '',
    direction: 'asc' | 'desc',
    bucket: Bucket,
    kind: 'choice' | 'date' | 'number' | 'text' | null,
    options: typeof fields,
    label: string,
    directionLabel: string,
    bucketLabel: string,
  ) => (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_130px]">
      <label className="block space-y-1 text-xs font-medium text-muted-foreground">
        <span>{label}</span>
        <select
          value={field}
          onChange={(event) => pickField(index, event.target.value as Field | '')}
          className={cn(inputClass, 'text-xs')}
        >
          <option value="">None</option>
          {options.map((option) => (
            <option key={option.field} value={option.field}>
              {option.label}
            </option>
          ))}
          {field !== '' && !options.some((option) => option.field === field) && (
            <option value={field}>{field}</option>
          )}
        </select>
      </label>
      <label className="block space-y-1 text-xs font-medium text-muted-foreground">
        <span>{directionLabel}</span>
        <select
          value={direction}
          disabled={!field}
          onChange={(event) => setDirection(index, event.target.value === 'desc' ? 'desc' : 'asc')}
          className={cn(inputClass, 'text-xs')}
        >
          <option value="asc">Ascending</option>
          <option value="desc">Descending</option>
        </select>
      </label>
      {kind === 'date' && (
        <label className="block space-y-1 text-xs font-medium text-muted-foreground sm:col-span-2">
          <span>{bucketLabel}</span>
          <select
            value={BUCKETS.some((option) => option.value === bucket) ? bucket : 'day'}
            onChange={(event) => setBucket(index, event.target.value as Bucket)}
            className={cn(inputClass, 'text-xs')}
          >
            {BUCKETS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {field && (
        <div className="sm:col-span-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => pickField(index, '')}
            className="max-md:h-11"
          >
            Clear {index === 0 ? 'group' : 'subgroup'}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Group"
        description="Group results by up to two distinct fields, in either direction."
        className="max-w-xl overflow-hidden p-0"
      >
        <div className="max-h-[70vh] space-y-4 overflow-y-auto p-5">
          <section className="space-y-3">
            {slot(
              0,
              first?.field ?? '',
              first?.direction ?? 'asc',
              first?.bucket ?? 'value',
              firstKind,
              firstOptions,
              'Group by',
              'Direction',
              'Date bucket',
            )}
          </section>
          <section className="space-y-3">
            {slot(
              1,
              second?.field ?? '',
              second?.direction ?? 'asc',
              second?.bucket ?? 'value',
              secondKind,
              secondOptions,
              'Subgroup by',
              'Subgroup direction',
              'Subgroup date bucket',
            )}
          </section>
          <p className="text-xs text-fg-3">
            Grouping is independent of filters and sorting. Missing values appear as their own
            group.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-5 py-3 max-sm:gap-1 max-sm:px-2 max-sm:[&>button]:px-2 max-sm:[&>button]:text-xs">
          <Button
            type="button"
            variant="ghost"
            disabled={draft.length === 0}
            onClick={() => setDraft([])}
            className="max-md:h-11"
          >
            Clear grouping
          </Button>
          <span className="flex-1" />
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="max-md:h-11"
          >
            Cancel
          </Button>
          <Button type="button" onClick={apply} className="max-md:h-11">
            Apply grouping
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
