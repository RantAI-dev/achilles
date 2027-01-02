import React, { useRef, useState } from 'react';
import { Bell, BellRing, Check, Plus } from 'lucide-react';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../components/ui/popover';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { cn } from '../../../lib/cn';
import { useIsPhone } from '../../../lib/phone';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import type { UserProfile } from '../../../types/achilles';

export interface InspectorWatchersProps {
  watcherIds: readonly string[];
  users: readonly UserProfile[];
  readOnly: boolean;
  onChange: (watcherIds: string[]) => void;
}

/** The faces shown before the rest are counted as "+N", so the + always stays inside the panel. */
const FACES = 4;

/** Watchers as a row of faces; the + opens the people list, where each name turns watching on or off. */
export const InspectorWatchers: React.FC<InspectorWatchersProps> = ({ watcherIds, users, readOnly, onChange }) => {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  // On a phone, browser Back closes the list instead of leaving the item under it.
  usePhoneBack(useIsPhone() && open, () => setOpen(false));
  const watching = users.filter((user) => watcherIds.includes(user.id));
  const toggle = (id: string) => {
    const next = watcherIds.includes(id) ? watcherIds.filter((watcher) => watcher !== id) : [...new Set([...watcherIds, id])];
    onChange(next);
  };

  const shown = watching.length > FACES ? watching.slice(0, FACES - 1) : watching;
  const more = watching.slice(shown.length);

  return (
    <div ref={rowRef} className="flex min-w-0 items-center gap-1 px-1.5">
      {watching.length > 0 && (
        <ul className="flex shrink-0 items-center -space-x-1" aria-label="Watchers">
          {shown.map((user) => (
            <li key={user.id} title={user.name} className="rounded-full ring-2 ring-background">
              <UserAvatar user={user} size="xs" />
            </li>
          ))}
          {more.length > 0 && (
            <li
              title={more.map((user) => user.name).join(', ')}
              aria-label={`${more.length} more: ${more.map((user) => user.name).join(', ')}`}
              className="relative inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[11px] font-medium tabular-nums text-fg-2 ring-2 ring-background"
            >
              +{more.length}
            </li>
          )}
        </ul>
      )}
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          disabled={readOnly}
          aria-label={watching.length ? 'Change watchers' : 'Add watchers'}
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            'inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1 text-[13px] text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60 max-md:h-11',
            watching.length > 0 ? 'ml-1' : '-ml-1',
          )}
        >
          <Plus className="h-3.5 w-3.5" />
          {watching.length === 0 && <span>Add</span>}
        </PopoverTrigger>
        <PopoverContent side="bottom" align="start" sideOffset={4} anchor={rowRef} aria-label="Watchers" className="w-64 p-1">
          <div role="listbox" aria-label="Watchers" aria-multiselectable="true" className="max-h-64 overflow-y-auto">
            {users.map((user) => {
              const on = watcherIds.includes(user.id);
              return (
                <button
                  key={user.id}
                  type="button"
                  role="option"
                  aria-selected={on}
                  onClick={() => toggle(user.id)}
                  className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground hover:bg-hover focus-visible:bg-hover focus-visible:outline-none max-md:h-11"
                >
                  <span className="contents" aria-hidden="true">
                    <UserAvatar user={user} size="xs" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{user.name}</span>
                  {on && <Check className="h-3.5 w-3.5 shrink-0 text-fg-2" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </PopoverRoot>
    </div>
  );
};

/** Follow this work from the header: one toggle for yourself, the people list stays under People. */
export const WatchButton: React.FC<{ watching: boolean; disabled: boolean; onToggle: (on: boolean) => void }> = ({
  watching,
  disabled,
  onToggle,
}) => (
  <button
    type="button"
    aria-pressed={watching}
    aria-label={watching ? 'Stop watching' : 'Watch'}
    title={watching ? 'Stop watching' : 'Watch'}
    disabled={disabled}
    onClick={() => onToggle(!watching)}
    className={cn(
      'grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-md transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-50 max-md:h-11 max-md:w-11',
      watching ? 'bg-hover text-foreground' : 'text-muted-foreground',
    )}
  >
    {watching ? <BellRing className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
  </button>
);
