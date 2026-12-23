// The list of people under an `@`. The focus stays where the person types.
import React, { useEffect, useState } from 'react';
import type { MentionCandidateResponse } from '../../../../api/clients/docComments';
import { cn } from '../../../../lib/cn';

/** Which row is marked; a new query starts from the first. */
export function useMarked(query: string | null, count: number) {
  const [marked, setMarked] = useState(0);
  useEffect(() => setMarked(0), [query]);
  return { marked: Math.min(marked, Math.max(0, count - 1)), setMarked };
}

interface ListKeys {
  people: readonly MentionCandidateResponse[];
  marked: number;
  setMarked: (next: number) => void;
  take: (person: MentionCandidateResponse) => void;
  close: () => void;
}

/** True when the list used the key. */
export function listKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>, keys: ListKeys) {
  const { people, marked, setMarked, take, close } = keys;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key === 'Escape') {
    close();
    return true;
  }
  if (people.length === 0 || event.shiftKey) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    setMarked((marked + (event.key === 'ArrowDown' ? 1 : people.length - 1)) % people.length);
    return true;
  }
  if (event.key !== 'Enter' && event.key !== 'Tab') return false;
  take(people[marked]);
  return true;
}

export const optionId = (listId: string, index: number) => `${listId}-${index}`;

interface MentionListProps {
  id: string;
  people: readonly MentionCandidateResponse[];
  loading: boolean;
  marked: number;
  onMark: (index: number) => void;
  onTake: (person: MentionCandidateResponse) => void;
  className?: string;
  style?: React.CSSProperties;
  ref?: React.Ref<HTMLDivElement>;
}

export const MentionList: React.FC<MentionListProps> = (props) => {
  const { id, people, loading, marked, onMark, onTake, className, style, ref } = props;
  useEffect(() => {
    document.getElementById(optionId(id, marked))?.scrollIntoView?.({ block: 'nearest' });
  }, [id, marked]);
  return (
    <div
      ref={ref}
      style={style}
      className={cn('w-64 max-w-full rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg', className)}
    >
      <div id={id} role="listbox" aria-label="People to mention" className="max-h-56 overflow-y-auto">
        {people.map((person, index) => (
          <div
            key={person.id}
            id={optionId(id, index)}
            role="option"
            aria-selected={index === marked}
            // A press must not take the focus from where the person types.
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => onMark(index)}
            onClick={() => onTake(person)}
            className={cn(
              'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm',
              index === marked && 'bg-accent text-accent-foreground',
            )}
          >
            <span className="truncate">{person.displayName}</span>
            {person.isGuest && <span className="shrink-0 text-xs text-muted-foreground">Guest</span>}
          </div>
        ))}
      </div>
      {people.length === 0 && (
        <p className="px-2 py-1.5 text-xs text-muted-foreground">{loading ? 'Searching…' : 'No people found'}</p>
      )}
    </div>
  );
};
