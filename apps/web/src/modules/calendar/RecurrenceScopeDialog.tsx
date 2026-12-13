import React, { useId } from 'react';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import { occurrenceLabel, type ScopeDates } from './recurrencePreview';
import type { SeriesScope } from './recurrenceScope';

/** Dates listed under a scope before the rest are counted in the total. */
const LISTED_DATES = 3;

interface RecurrenceScopeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "edit" saves a change, "cancel" removes occurrences. */
  action: 'edit' | 'cancel';
  /** Replaces the heading built from `action`, for an answer or a proposal. */
  title?: string;
  /** False hides "This event", for an edit that changes the repeat rule. */
  allowThis: boolean;
  /** False hides "This and following", for an answer that only covers one event or the whole series. */
  allowFollowing?: boolean;
  /** Shown above the choices, for a save whose scope is fixed by the field that changed. */
  note?: string | null;
  onChoose: (scope: SeriesScope) => void;
  busy?: boolean;
  /** While set, "All events" is off: the series start has not loaded, or failed to. */
  allDisabledReason?: string | null;
  /** While set, "This and following events" is off for the same reason a series could not be loaded. */
  followingDisabledReason?: string | null;
  /** The dates each scope saves, or its refusal, in the calendar's zone; absent for callers that list no dates. */
  scopeDates?: { timeZone: string; byScope: Partial<Record<SeriesScope, ScopeDates>> } | null;
}

const OPTIONS: { scope: SeriesScope; label: string; hint: string }[] = [
  { scope: 'this', label: 'This event', hint: 'Only this occurrence.' },
  { scope: 'following', label: 'This and following events', hint: 'This occurrence and every later one.' },
  { scope: 'all', label: 'All events', hint: 'Every occurrence in the series.' },
];

export const RecurrenceScopeDialog: React.FC<RecurrenceScopeDialogProps> = ({
  open,
  onOpenChange,
  action,
  title,
  allowThis,
  allowFollowing = true,
  note = null,
  onChoose,
  busy = false,
  allDisabledReason = null,
  followingDisabledReason = null,
  scopeDates = null,
}) => {
  const idBase = useId();
  const verb = action === 'edit' ? 'Edit' : 'Cancel';
  const options = OPTIONS.filter(
    (o) => (allowThis || o.scope !== 'this') && (allowFollowing || o.scope !== 'following')
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={title ?? `${verb} recurring event`}
        description="Which occurrences should this change apply to?"
        className="max-w-sm p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <div className="p-5 space-y-2 overflow-y-auto flex-1 min-h-0" role="group" aria-label="Scope">
          {note && <p className="text-xs text-muted-foreground">{note}</p>}
          {options.map((o) => {
            const reason = o.scope === 'all' ? allDisabledReason : o.scope === 'following' ? followingDisabledReason : null;
            const zone = scopeDates?.timeZone;
            const list = scopeDates?.byScope[o.scope];
            const listId = `${idBase}-${o.scope}`;
            // The list sits outside the button, so it is a description and not part of the button's name.
            const showList = list !== undefined && (list.refusal !== null || list.dates !== null);
            return (
            <div key={o.scope} className="space-y-1">
              <button
                type="button"
                disabled={busy || reason !== null}
                aria-describedby={showList ? listId : undefined}
                onClick={() => onChoose(o.scope)}
                className="w-full rounded-md border border-border px-3 py-2 text-left hover:bg-accent focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
              >
                <span className="block text-sm font-medium text-foreground">{o.label}</span>
                <span className="block text-xs text-muted-foreground">{reason ?? o.hint}</span>
              </button>
              {showList && list && zone && (
                <div id={listId} className="px-3 text-xs text-muted-foreground">
                  {list.refusal !== null && <p className="text-rose-700 dark:text-rose-300">{list.refusal}</p>}
                  {list.refusal === null && list.dates !== null && (
                    <>
                      <ul className="tabular-nums">
                        {list.dates.next.slice(0, LISTED_DATES).map((occurrence, idx) => (
                          <li key={idx}>{occurrenceLabel(occurrence, zone)}</li>
                        ))}
                      </ul>
                      {o.scope !== 'this' && (
                        <p>{list.dates.total === null ? 'repeats without an end' : `${list.dates.total} in total`}</p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            );
          })}
        </div>
        <div className="px-5 py-3 bg-muted/35 border-t border-border flex justify-end shrink-0">
          <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Back
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
