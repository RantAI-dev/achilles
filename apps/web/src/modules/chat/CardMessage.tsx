import React from 'react';
import type { CardAction, CardView } from '../../api/clients/chatCards';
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

/** Generic renderer for a server-driven `CardView` (docs/chat.md PR3b). */
export const CardMessage: React.FC<CardMessageProps> = ({
  card,
  selfUserId,
  onCardAction,
  busyActionIndexes,
}) => {
  const archived = useRoomArchived();
  return (
    <div data-testid="card-message" className="flex min-w-0 flex-col gap-2">
      <p className="text-sm font-semibold text-foreground">{card.title}</p>
      {card.status && (
        <span className="inline-flex w-fit rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          {card.status}
        </span>
      )}
      {card.text && (
        <p className="text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">{card.text}</p>
      )}
      {card.fields.length > 0 && (
        <dl className="flex flex-col gap-1.5">
          {card.fields.map((field, i) => (
            <div key={`${field.label}-${i}`} className="flex items-baseline justify-between gap-3 text-sm">
              <dt className="min-w-0 truncate text-muted-foreground">{field.label}</dt>
              <dd className="shrink-0 font-medium tabular-nums text-foreground">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {card.actions.length > 0 && (
        <div className="mt-1 flex max-w-full flex-wrap gap-1.5" data-testid="card-actions">
          {card.actions.map((action, i) => {
            // An archived room refuses card actions (W2-10), so its buttons are inert.
            const disabled = archived || isActionDisabled(action, selfUserId);
            const selected = isActionSelected(action, selfUserId);
            // A choice is a toggle when several actions share its id (the poll's `vote`) or the view
            // already marks a selection on it; a single action such as "Close poll" is not.
            const togglesSelection =
              action.selectedUserIds.length > 0 || card.actions.filter((other) => other.id === action.id).length > 1;
            const busy = busyActionIndexes?.has(i) ?? false;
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
                    ? 'border-rose-500/40 text-rose-700 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-300 dark:hover:text-rose-300'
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
