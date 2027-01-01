import React, { useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../components/ui/popover';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import { cn } from '../../../lib/cn';
import type { UserProfile } from '../../../types/achilles';

export interface InspectorWatchersProps {
  watcherIds: readonly string[];
  users: readonly UserProfile[];
  readOnly: boolean;
  onChange: (watcherIds: string[]) => void;
}

/** Watchers as a row of faces; the + opens the people list, where each name turns watching on or off. */
export const InspectorWatchers: React.FC<InspectorWatchersProps> = ({ watcherIds, users, readOnly, onChange }) => {
  const [open, setOpen] = useState(false);
  const watching = users.filter((user) => watcherIds.includes(user.id));
  const toggle = (id: string) => {
    const next = watcherIds.includes(id) ? watcherIds.filter((watcher) => watcher !== id) : [...new Set([...watcherIds, id])];
    onChange(next);
  };

  return (
    <div className="flex min-w-0 items-center gap-1 px-1.5">
      {watching.length > 0 && (
        <ul className="flex items-center -space-x-1" aria-label="Watchers">
          {watching.map((user) => (
            <li key={user.id} title={user.name} className="rounded-full ring-2 ring-background">
              <UserAvatar user={user} size="xs" />
            </li>
          ))}
        </ul>
      )}
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          disabled={readOnly}
          aria-label={watching.length ? 'Change watchers' : 'Add watchers'}
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            'inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1 text-[13px] text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-60 max-md:h-10',
            watching.length > 0 ? 'ml-1' : '-ml-1',
          )}
        >
          <Plus className="h-3.5 w-3.5" />
          {watching.length === 0 && <span>Add</span>}
        </PopoverTrigger>
        <PopoverContent side="bottom" align="start" sideOffset={4} className="w-64 p-1">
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
