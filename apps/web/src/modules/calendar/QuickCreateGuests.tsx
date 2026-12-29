import React, { useState } from 'react';
import { Users, X } from 'lucide-react';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { PopoverRow } from './EventPopoverParts';

const MAX_SUGGESTIONS = 5;

/** Guests as chips, then a field that finds people by name; Enter adds the highlighted one. */
export const QuickCreateGuests: React.FC<{
  people: readonly UserProfile[];
  ids: readonly string[];
  onChange: (ids: string[]) => void;
  onSubmit: () => void;
}> = ({ people, ids, onChange, onSubmit }) => {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = React.useId();
  const input = React.useRef<HTMLInputElement>(null);
  const chosen = ids.map((id) => people.find((p) => p.id === id)).filter((p): p is UserProfile => p !== undefined);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? people.filter((p) => !ids.includes(p.id) && p.name.toLowerCase().includes(needle)).slice(0, MAX_SUGGESTIONS)
    : [];

  const add = (person: UserProfile) => {
    onChange([...ids, person.id]);
    setQuery('');
    setActive(0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && matches.length > 0) {
      e.preventDefault();
      setActive((i) => (i + 1) % matches.length);
    } else if (e.key === 'ArrowUp' && matches.length > 0) {
      e.preventDefault();
      setActive((i) => (i - 1 + matches.length) % matches.length);
    } else if (e.key === 'Escape' && matches.length > 0) {
      // Closes only the suggestions, as Escape does in the time and calendar menus, not the popover.
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (matches[active]) add(matches[active]);
      else if (!needle) onSubmit();
    } else if (e.key === 'Backspace' && !query && ids.length > 0) {
      onChange(ids.slice(0, -1));
    }
  };

  return (
    <PopoverRow icon={<Users />}>
      <div className="flex flex-wrap items-center gap-1">
        {chosen.map((p) => (
          <span key={p.id} className="inline-flex h-6 items-center gap-1 rounded-full bg-muted pl-0.5 pr-1 text-xs">
            <UserAvatar user={p} size="xs" />
            {p.name.split(' ')[0]}
            <button
              type="button"
              onClick={() => {
                onChange(ids.filter((id) => id !== p.id));
                // The pressed chip goes away; the field keeps the keyboard where the guests are.
                input.current?.focus();
              }}
              className="-my-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-border hover:text-foreground cursor-pointer"
            >
              <X className="h-3 w-3" />
              <span className="sr-only">{`Remove ${p.name}`}</span>
            </button>
          </span>
        ))}
        <input
          ref={input}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          placeholder={ids.length > 0 ? 'Add more' : 'Add guests'}
          aria-label="Add guests"
          role="combobox"
          aria-expanded={matches.length > 0}
          aria-controls={matches.length > 0 ? listId : undefined}
          aria-activedescendant={matches[active] ? `${listId}-${matches[active].id}` : undefined}
          className="h-6 min-w-[88px] flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground"
        />
      </div>
      {matches.length > 0 && (
        <div id={listId} role="listbox" aria-label="People" className="-ml-1.5 mt-1 rounded-[10px] p-1 ring-1 ring-border">
          {matches.map((p, i) => (
            <div
              key={p.id}
              id={`${listId}-${p.id}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => add(p)}
              onMouseEnter={() => setActive(i)}
              className={`flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-[13px] ${i === active ? 'bg-muted' : ''}`}
            >
              <UserAvatar user={p} size="xs" />
              {p.name}
            </div>
          ))}
        </div>
      )}
    </PopoverRow>
  );
};
