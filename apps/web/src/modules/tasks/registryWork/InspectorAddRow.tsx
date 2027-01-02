import React, { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';

export type AddKey = 'criteria' | 'attachment' | 'parent' | 'child' | 'blocker' | 'product';

const LABELS: Record<AddKey, string> = {
  criteria: 'Criteria',
  attachment: 'Attachment',
  parent: 'Parent',
  child: 'Child work',
  blocker: 'Blocker',
  product: 'Product',
};

const ORDER: AddKey[] = ['criteria', 'attachment', 'parent', 'child', 'blocker', 'product'];

/** Keys that open the same section: Parent and Child work share "Parent & children". */
const SECTION: Partial<Record<AddKey, AddKey>> = { parent: 'child' };
const sectionOf = (key: AddKey): AddKey => SECTION[key] ?? key;

/**
 * Sections with nothing in them wait behind one row of "+ Add" buttons instead of each taking a block of
 * the panel. A pressed button shows its section and moves the focus into it; a section with content
 * always shows.
 */
export function useAddRow(itemId: string, filled: Record<Exclude<AddKey, 'parent'>, boolean>) {
  const [revealed, setRevealed] = useState<ReadonlySet<AddKey>>(() => new Set());
  const pending = useRef<AddKey | null>(null);
  useEffect(() => setRevealed(new Set()), [itemId]);

  useEffect(() => {
    const key = pending.current;
    if (!key) return;
    pending.current = null;
    const target = document.querySelector<HTMLElement>(`[data-add-target="${sectionOf(key)}"]`);
    target?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    // The control the button names takes the focus (Add child for "Child work"); else the section's first.
    const named = target?.querySelector<HTMLElement>(`[data-add-focus="${key}"]`);
    const control = named?.matches('button:not(:disabled)') ? named : named?.querySelector<HTMLElement>('button:not(:disabled)');
    (control ?? target?.querySelector<HTMLElement>('textarea:not(:disabled), button:not(:disabled), [tabindex="-1"]'))?.focus({
      preventScroll: true,
    });
  }, [revealed]);

  const shown = (key: AddKey) => filled[sectionOf(key) as Exclude<AddKey, 'parent'>] || revealed.has(sectionOf(key));
  const reveal = (key: AddKey) => {
    pending.current = key;
    setRevealed((current) => new Set([...current, sectionOf(key)]));
  };
  const hidden = ORDER.filter((key) => !shown(key));
  return { shown, reveal, hidden };
}

export const InspectorAddRow: React.FC<{ keys: readonly AddKey[]; onAdd: (key: AddKey) => void }> = ({ keys, onAdd }) =>
  keys.length === 0 ? null : (
    <div role="group" aria-label="Add to this work" className="mt-6 flex flex-wrap gap-x-1 gap-y-1 border-t border-border pt-3">
      {keys.map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => onAdd(key)}
          aria-label={`Add ${LABELS[key].toLowerCase()}`}
          className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md px-2 text-[13px] text-fg-2 transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 active:scale-[0.98] max-md:h-11"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {LABELS[key]}
        </button>
      ))}
    </div>
  );
