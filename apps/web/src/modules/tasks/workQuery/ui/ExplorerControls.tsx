import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  ListFilter,
  CalendarClock,
  CircleDot,
  Clock,
  Code,
  Layers,
  RotateCcw,
  User,
  X,
} from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import type { ChipEntry } from './queryModel';
import {
  QUICK_TOGGLES,
  activeChips,
  fieldTitle,
  clearAll,
  removeRuleAtPath,
  toggleQuick,
  type QuickKey,
} from './queryModel';
import type { ExplorerControlsProps } from '../contract';
import { AdvancedQueryDialog } from './AdvancedQueryDialog';
import { GroupingDialog } from './GroupingDialog';

type BuilderMode = 'basic' | 'query';
type DialogState = { kind: 'builder'; mode: BuilderMode } | { kind: 'group' } | null;

const QUICK_ICONS: Record<QuickKey, React.ReactNode> = {
  mine: <User className="h-3.5 w-3.5" aria-hidden="true" />,
  open: <CircleDot className="h-3.5 w-3.5" aria-hidden="true" />,
  blocked: <Ban className="h-3.5 w-3.5" aria-hidden="true" />,
  overdue: <Clock className="h-3.5 w-3.5" aria-hidden="true" />,
  week: <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />,
};

const quickButtonClass =
  'inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-11';

export const ExplorerControls: React.FC<ExplorerControlsProps> = ({
  value,
  onChange,
  context,
  rows,
  onExplore,
  loading,
}) => {
  const [dialog, setDialog] = useState<DialogState>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { chips, quick } = useMemo(() => activeChips(value, context), [value, context]);

  useEffect(() => {
    if (dialog !== null) return;
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  }, [dialog]);

  const openDialog = (next: NonNullable<DialogState>, trigger?: HTMLElement | null) => {
    openerRef.current =
      trigger ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setDialog(next);
  };

  const openBuilder = (mode: BuilderMode, trigger?: HTMLElement | null) => {
    openDialog({ kind: 'builder', mode }, trigger);
    onExplore?.();
  };

  const removeChip = (chip: ChipEntry) => {
    if (chip.quick) {
      onChange(toggleQuick(value, chip.quick, context, false));
      return;
    }
    if (chip.path) {
      onChange({ ...value, where: removeRuleAtPath(value.where, chip.path) });
    }
  };

  const hasAnything =
    chips.length > 0 || value.order.length > 0 || value.groups.length > 0;

  return (
    <div className="flex w-full min-w-0 flex-col gap-1.5" data-work-query-toolbar>
      <div className="flex flex-wrap items-center gap-1.5 max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>*]:shrink-0" role="group" aria-label="Work query">
        <div className="flex flex-wrap items-center gap-1 max-md:order-last max-md:flex-nowrap" role="group" aria-label="Quick filters">
          {QUICK_TOGGLES.map((definition) => {
            const active = !!quick[definition.key];
            return (
              <button
                key={definition.key}
                type="button"
                aria-pressed={active}
                onClick={() => onChange(toggleQuick(value, definition.key, context))}
                className={cn(
                  quickButtonClass,
                  active
                    ? 'border-primary/45 bg-primary/10 text-primary'
                    : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                {QUICK_ICONS[definition.key]}
                {definition.label}
              </button>
            );
          })}
        </div>

        <span className="mx-0.5 hidden h-5 w-px bg-border sm:inline-block" aria-hidden="true" />

        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Add filter"
          title="Build filter rules and sort results"
          onClick={(event) => openBuilder('basic', event.currentTarget)}
          className="max-md:h-11"
        >
          <ListFilter className="h-3.5 w-3.5" aria-hidden="true" />
          Rules
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={(event) => openBuilder('query', event.currentTarget)}
          className="max-md:h-11"
        >
          <Code className="h-3.5 w-3.5" aria-hidden="true" />
          Advanced search
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label="Group"
          aria-haspopup="dialog"
          onClick={(event) => openDialog({ kind: 'group' }, event.currentTarget)}
          className="max-md:h-11"
        >
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          Group
          {value.groups.length > 0 && (
            <span
              aria-hidden="true"
              className="rounded-full bg-primary/12 px-1.5 text-[11px] tabular-nums text-primary"
            >
              {value.groups.map(g => fieldTitle(g.field, context)).join(' › ')}
            </span>
          )}
        </Button>
        {hasAnything && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            title="Clear all filters, sorting and grouping"
            onClick={() => onChange(clearAll())}
            className="max-md:h-11"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            Clear all
          </Button>
        )}
        {loading && !dialog && (
          <span role="status" className="inline-flex items-center gap-1.5 text-[11px] text-fg-3">
            <span
              className="h-3 w-3 animate-spin rounded-full border-2 border-border border-t-primary"
              aria-hidden="true"
            />
            Loading choices…
          </span>
        )}
      </div>

      {chips.length > 0 && (
        <div
          role="group"
          aria-label="Active filters"
          className="flex flex-wrap items-center gap-1.5 text-xs text-fg-3 max-md:flex-nowrap max-md:overflow-x-auto max-md:[&>*]:shrink-0"
        >
          {chips.map((chip) => (
            <React.Fragment key={chip.key}>
            {chip.prefix && <span className="text-[11px] font-medium whitespace-nowrap">{chip.prefix}</span>}
            <span
              className="inline-flex h-6 max-w-full items-center gap-1 rounded-full border border-border bg-muted/40 pl-2 pr-1 text-[11px] text-fg-2 max-md:h-9"
            >
              <button
                type="button"
                aria-label={`Edit filter ${chip.label}`}
                onClick={(event) => openBuilder('basic', event.currentTarget)}
                title="Edit filter"
                className="max-w-[220px] truncate rounded-sm text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer"
              >
                {chip.label}
              </button>
              <button
                type="button"
                aria-label={`Remove filter ${chip.label}`}
                onClick={() => removeChip(chip)}
                className="grid h-5 w-5 shrink-0 place-items-center rounded-full hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 cursor-pointer max-md:h-8 max-md:w-8"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
            {chip.suffix && <span className="text-[11px] font-medium">{chip.suffix}</span>}
            </React.Fragment>
          ))}
        </div>
      )}

      {dialog?.kind === 'builder' && (
        <AdvancedQueryDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          initialMode={dialog.mode}
          value={value}
          context={context}
          rows={rows}
          loading={loading}
          onApply={onChange}
        />
      )}
      {dialog?.kind === 'group' && (
        <GroupingDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          groups={value.groups}
          context={context}
          onChange={(groups) => onChange({ ...value, groups })}
        />
      )}
    </div>
  );
};
