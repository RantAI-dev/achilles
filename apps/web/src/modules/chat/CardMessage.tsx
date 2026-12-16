import React from 'react';
import type { CardAction, CardView } from '../../api/clients/chatCards';
import { Check } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useRoomArchived } from './ArchivedRoom';

interface CardMessageProps {
  card: CardView;
  selfUserId: string;
  /** Called with the action's index in `card.actions`, since several actions may share one id. */
  onCardAction?: (index: number, actionId: string, value: unknown) => void;
  /** Indexes of the actions whose request is in flight. */
  busyActionIndexes?: ReadonlySet<number>;
}

function isActionDisabled(action: CardAction, selfUserId: string): boolean {
  if (action.isDisabled) return true;
  if (action.allowedUserIds !== null && !action.allowedUserIds.includes(selfUserId)) return true;
  return false;
}

function isActionSelected(action: CardAction, selfUserId: string): boolean {
  return action.selectedUserIds.includes(selfUserId);
}

/**
 * Counts for a card whose fields tally its own choices, such as a poll: each option is an action and
 * a field with the same label holds its number. Those render as one row with a bar. Null otherwise.
 */
function choiceTally(card: CardView): { counts: ReadonlyMap<string, number>; total: number } | null {
  const ids = card.actions.map((a) => a.id);
  const choices = card.actions.filter((a) => ids.indexOf(a.id) !== ids.lastIndexOf(a.id));
  if (choices.length === 0) return null;
  const counts = new Map<string, number>();
  for (const choice of choices) {
    const field = card.fields.find((f) => f.label === choice.label);
    if (!field || !/^\d+$/.test(field.value)) return null;
    counts.set(choice.label, Number(field.value));
  }
  return { counts, total: [...counts.values()].reduce((sum, n) => sum + n, 0) };
}

/** Generic renderer for a server-driven `CardView` (docs/chat.md PR3b). */
export const CardMessage: React.FC<CardMessageProps> = ({
  card,
  selfUserId,
  onCardAction,
  busyActionIndexes,
}) => {
  const archived = useRoomArchived();
  const tally = choiceTally(card);
  const fields = tally ? card.fields.filter((f) => !tally.counts.has(f.label)) : card.fields;
  return (
    <div data-testid="card-message" className="flex min-w-0 flex-col gap-2">
      <p className="text-[14.5px] leading-[1.55] text-foreground">{card.title}</p>
      {card.status && (
        <span className="inline-flex w-fit rounded-md bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          {card.status}
        </span>
      )}
      {card.text && (
        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">{card.text}</p>
      )}
      {fields.length > 0 && (
        <dl className="flex flex-col gap-1.5">
          {fields.map((field, i) => (
            <div key={`${field.label}-${i}`} className="flex items-baseline justify-between gap-3 text-sm">
              <dt className="min-w-0 truncate text-muted-foreground">{field.label}</dt>
              <dd className="shrink-0 font-medium tabular-nums text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {card.actions.length > 0 && (
        <div className={`flex max-w-full flex-wrap gap-1.5 ${tally ? 'w-[340px]' : 'mt-1'}`} data-testid="card-actions">
          {card.actions.map((action, i) => {
            // An archived room refuses card actions (W2-10), so its buttons are inert.
            const disabled = archived || isActionDisabled(action, selfUserId);
            const selected = isActionSelected(action, selfUserId);
            // A choice is a toggle when several actions share its id (the poll's `vote`) or the view
            // already marks a selection on it; a single action such as "Close poll" is not.
            const togglesSelection =
              action.selectedUserIds.length > 0 || card.actions.filter((other) => other.id === action.id).length > 1;
            const busy = busyActionIndexes?.has(i) ?? false;
            const count = togglesSelection ? tally?.counts.get(action.label) : undefined;
            if (tally && count !== undefined) {
              return (
                <button
                  key={`${action.id}-${i}`}
                  type="button"
                  disabled={disabled || busy}
                  aria-pressed={selected}
                  aria-label={`${action.label}, ${count} ${count === 1 ? 'vote' : 'votes'}${selected ? ', your vote' : ''}`}
                  data-selected={selected ? 'true' : 'false'}
                  data-action-id={action.id}
                  onClick={() => onCardAction?.(i, action.id, action.value ?? undefined)}
                  className="relative flex w-full cursor-pointer items-center justify-between gap-3 overflow-hidden rounded-[9px] bg-background px-3 py-[7px] text-left text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-default"
                >
                  <span
                    aria-hidden="true"
                    className="cal-tone-blue absolute inset-y-0 left-0 bg-[color-mix(in_oklab,var(--ce-bar)_30%,transparent)] transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none"
                    style={{ width: `${tally.total > 0 ? (count / tally.total) * 100 : 0}%` }}
                  />
                  <span className={`relative flex min-w-0 items-center gap-1.5 break-words ${selected ? 'font-semibold' : ''}`}>
                    {action.label}
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                  </span>
                  <span className="relative shrink-0 tabular-nums">{count}</span>
                </button>
              );
            }
            const variant =
              action.style === 'danger' ? 'outline' : selected || action.style === 'primary' ? 'default' : 'outline';
            return (
              <Button
                key={`${action.id}-${i}`}
                type="button"
                variant={variant}
                size="sm"
                disabled={disabled || busy}
                aria-pressed={togglesSelection ? selected : undefined}
                data-selected={selected ? 'true' : 'false'}
                data-action-id={action.id}
                className={
                  action.style === 'danger'
                    ? '-ml-1 border-transparent bg-transparent shadow-none text-rose-700 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-300 dark:hover:text-rose-300'
                    : undefined
                }
                onClick={() => onCardAction?.(i, action.id, action.value ?? undefined)}
              >
                {busy ? 'Working…' : action.label}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
};

/** Key of one card action in the busy set: a message id and the action's index in its view. */
export function cardActionKey(messageId: string, index: number): string {
  return `${messageId}#${index}`;
}

/** The busy action indexes of one message, read from the list-wide busy set. */
export function busyIndexesFor(busyKeys: ReadonlySet<string>, messageId: string): ReadonlySet<number> {
  const prefix = `${messageId}#`;
  const indexes = new Set<number>();
  for (const key of busyKeys) {
    if (key.startsWith(prefix)) indexes.add(Number(key.slice(prefix.length)));
  }
  return indexes;
}
