import { useId, useMemo, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Command } from 'cmdk';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';
import { TIME_ZONES } from './memberProfile';
import { FIELD_ERROR_CLASS, LABEL_CLASS } from './adminFormStyles';
import { buildTimeZoneRow, rowLabel, sortTimeZoneRows, type TimeZoneRow, unknownZoneLabel } from './timeZoneOptions';
import { rankTimeZoneRows } from './timeZoneSearch';

interface TimeZoneFieldProps {
  value: string | null;
  onChange: (next: string | null) => void;
  error?: string;
  disabled?: boolean;
  /** Default true; pass false when the field cannot be cleared to null. */
  allowNone?: boolean;
  label?: string;
}

const NONE_VALUE = '__no_time_zone__';

function detectedZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}

/**
 * Searchable time zone picker: a Base UI popover holds a cmdk list. Rows read "(UTC+07:00) Jakarta",
 * sorted by offset, with the IANA id as muted text. The search ranks rows with rankTimeZoneRows (cmdk's
 * own fuzzy filter is off), so the first row is the best match and Enter picks it. The detected zone
 * is pinned first while the search is empty.
 */
export function TimeZoneField({
  value,
  onChange,
  error,
  disabled = false,
  allowNone = true,
  label = 'Time zone',
}: TimeZoneFieldProps) {
  const id = useId();
  const triggerId = `${id}-trigger`;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');

  // Offsets come from Intl and cost a formatter per zone, so build the rows only while the list is open.
  const rows = useMemo<TimeZoneRow[]>(() => {
    if (!open) return [];
    const now = new Date();
    return sortTimeZoneRows(TIME_ZONES.map((zone) => buildTimeZoneRow(zone, now)));
  }, [open]);

  // A stored id outside the committed list has no offset we can trust, so it is shown as stored.
  const selectedKnown = value !== null && TIME_ZONES.includes(value);
  const selected = selectedKnown ? buildTimeZoneRow(value, new Date()) : null;
  const selectedLabel = value === null ? null : selected ? rowLabel(selected) : unknownZoneLabel(value);
  const detected = detectedZone();
  const detectedRow = open && detected ? rows.find((row) => row.zone === detected) : undefined;
  const query = search.trim();
  const results = useMemo(() => (query === '' ? null : rankTimeZoneRows(rows, query)), [rows, query]);

  const choose = (zone: string | null) => {
    onChange(zone);
    setOpen(false);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={triggerId} className={LABEL_CLASS}>
          {label}
        </label>
        {!disabled && allowNone && value !== null && (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
          >
            No time zone
          </button>
        )}
      </div>

      <Popover.Root
        open={disabled ? false : open}
        onOpenChange={(next) => {
          if (disabled) return;
          setOpen(next);
          if (!next) setSearch('');
        }}
      >
        <Popover.Trigger
          id={triggerId}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          className={cn(
            'w-full h-9 inline-flex items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-sm text-foreground text-left cursor-pointer transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:border-destructive disabled:cursor-not-allowed disabled:opacity-60',
          )}
        >
          <span className={cn('truncate flex-1 min-w-0', selectedLabel === null && 'text-muted-foreground')}>
            {selectedLabel ?? 'No time zone'}
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Popover.Trigger>

        <Popover.Portal>
          {/* Open below the trigger, flip above when there is no room below, never move to the side of the
              trigger, and never grow taller than the space left on the side it chose (W2-15: a short window
              cut the list off). */}
          <Popover.Positioner
            side="bottom"
            align="start"
            sideOffset={6}
            collisionAvoidance={{ side: 'flip', align: 'shift', fallbackAxisSide: 'none' }}
            className="z-50"
          >
            <Popover.Popup
              className={cn(
                'flex max-h-[var(--available-height)] w-[var(--anchor-width)] flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg outline-none',
                'origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
                'data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]',
              )}
            >
              <Command label="Time zones" loop shouldFilter={false} className="flex min-h-0 flex-1 flex-col">
                <Command.Input
                  autoFocus
                  value={search}
                  onValueChange={setSearch}
                  placeholder="Search city, zone, WIB or +7"
                  aria-label="Search time zones"
                  className="w-full h-9 border-b border-border bg-transparent px-3 text-sm text-foreground placeholder:text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                />
                <Command.List className="min-h-0 flex-1 max-h-[320px] overflow-y-auto p-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground">
                  {results === null ? (
                    <>
                      {allowNone && (
                        <Command.Item
                          value={NONE_VALUE}
                          keywords={['no time zone', 'none']}
                          onSelect={() => choose(null)}
                          className={rowClass}
                        >
                          <span className="flex-1 min-w-0 truncate text-muted-foreground">No time zone</span>
                          {value === null && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
                        </Command.Item>
                      )}
                      {detectedRow && (
                        <Command.Group heading="Detected" className="px-0">
                          <TimeZoneItem row={detectedRow} value={value} itemValue={`detected:${detectedRow.zone}`} onChoose={choose} prefix="Detected: " />
                        </Command.Group>
                      )}
                      <Command.Group heading="All time zones">
                        {rows.filter((row) => row.zone !== detectedRow?.zone).map((row) => (
                          <TimeZoneItem key={row.zone} row={row} value={value} itemValue={row.zone} onChoose={choose} />
                        ))}
                      </Command.Group>
                    </>
                  ) : results.length === 0 ? (
                    <p className="px-2.5 py-2 text-sm text-muted-foreground">No time zone matches.</p>
                  ) : (
                    results.map((row) => <TimeZoneItem key={row.zone} row={row} value={value} itemValue={row.zone} onChoose={choose} />)
                  )}
                </Command.List>
              </Command>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>

      {error && <p role="alert" className={FIELD_ERROR_CLASS}>{error}</p>}
    </div>
  );
}

const rowClass =
  'flex items-center gap-3 rounded-md px-2.5 py-1.5 text-sm text-foreground cursor-pointer outline-none select-none data-[selected=true]:bg-accent';

function TimeZoneItem({
  row,
  value,
  itemValue,
  onChoose,
  prefix = '',
}: {
  row: TimeZoneRow;
  value: string | null;
  itemValue: string;
  onChoose: (zone: string) => void;
  prefix?: string;
}) {
  return (
    <Command.Item
      value={itemValue}
      onSelect={() => onChoose(row.zone)}
      className={rowClass}
    >
      <span className="flex-1 min-w-0 truncate">
        {prefix}
        {rowLabel(row)}
        <span className="ml-2 text-xs text-muted-foreground">{row.zone}</span>
      </span>
      {value === row.zone && <Check className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />}
    </Command.Item>
  );
}
