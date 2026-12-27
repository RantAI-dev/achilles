// A shared textarea in which `@` offers mention candidates while keeping focus on the field.
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { optionId, useMarked } from './listNav';
import { mentionAt, worthShowing, type MentionPerson, type Typed } from './mentionAt';
import { MentionList, peopleKey } from './MentionList';

/** Roughly 8 lines of text before the box scrolls instead of growing further. */
const MAX_COMMENT_HEIGHT_PX = 192;

function fitTextareaHeight(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = '';
  if (el.value === '') {
    el.style.overflowY = 'hidden';
    return;
  }
  const height = el.scrollHeight;
  if (height > 0) {
    el.style.height = `${Math.min(height, MAX_COMMENT_HEIGHT_PX)}px`;
  }
  el.style.overflowY = height > MAX_COMMENT_HEIGHT_PX ? 'auto' : 'hidden';
}

export interface SharedMentionTextareaProps
  extends Omit<React.ComponentPropsWithoutRef<'textarea'>, 'onChange' | 'value'> {
  value: string;
  people: readonly MentionPerson[];
  loading: boolean;
  onQueryChange: (query: string | null) => void;
  /** `picked` comes with the text a chosen name made. */
  onText: (text: string, picked?: { id: string; displayName: string }) => void;
  listClassName?: string;
}

export const SharedMentionTextarea: React.FC<SharedMentionTextareaProps> = ({
  value,
  people,
  loading,
  onQueryChange,
  onText,
  listClassName,
  onKeyDown,
  onBlur,
  ...rest
}) => {
  const listId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  /** The `@` closed by Escape stays closed until it is taken out. */
  const closed = useRef<number | null>(null);
  const caret = useRef<number | null>(null);
  const lastEmitted = useRef(value);
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;
  const typedRef = useRef<Typed | null>(null);
  const [typed, setTyped] = useState<Typed | null>(null);
  const { marked, setMarked } = useMarked(typed?.query ?? null, people.length);
  const open = typed !== null && worthShowing(typed.query, people.length, loading);

  const updateTyped = (next: Typed | null) => {
    typedRef.current = next;
    setTyped(next);
    onQueryChange(next?.query ?? null);
  };

  // Clear any active `@` query when the caller replaces or empties `value` (e.g. after sending).
  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    closed.current = null;
    if (typedRef.current !== null) {
      typedRef.current = null;
      setTyped(null);
      onQueryChangeRef.current(null);
    }
  }, [value]);

  const look = (element: HTMLTextAreaElement) => {
    if (composing.current) return;
    const end = element.selectionStart;
    const next = end === element.selectionEnd ? mentionAt(element.value.slice(0, end)) : null;
    if (next === null || next.start !== closed.current) closed.current = null;
    updateTyped(next && next.start !== closed.current ? next : null);
  };

  const take = (person: MentionPerson) => {
    if (!typed) return;
    const name = `@${person.displayName} `;
    const after = value.slice(typed.start + 1 + typed.query.length);
    const nextValue = value.slice(0, typed.start) + name + after;
    caret.current = typed.start + name.length;
    closed.current = typed.start;
    lastEmitted.current = nextValue;
    updateTyped(null);
    onText(nextValue, {
      id: person.id,
      displayName: person.displayName,
    });
  };

  useLayoutEffect(() => {
    fitTextareaHeight(field.current);
    if (caret.current === null) return;
    field.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value]);

  useEffect(() => {
    const el = field.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitTextareaHeight(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <textarea
        {...rest}
        ref={field}
        value={value}
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && people.length > 0 ? optionId(listId, marked) : undefined}
        onChange={(event) => {
          lastEmitted.current = event.target.value;
          onText(event.target.value);
          look(event.target);
        }}
        // The caret moved away from the name.
        onSelect={(event) => typed && look(event.currentTarget)}
        onBlur={(event) => {
          updateTyped(null);
          onBlur?.(event);
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          look(event.currentTarget);
        }}
        onKeyDown={(event) => {
          const busy = composing.current || event.nativeEvent.isComposing || event.keyCode === 229;
          const close = () => {
            closed.current = typed!.start;
            updateTyped(null);
          };
          if (open && !busy && peopleKey(event, { people, marked, setMarked, take, close })) {
            // Escape closes the list only, not the form or the sheet around it.
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          onKeyDown?.(event);
        }}
      />
      {open && (
        <MentionList
          id={listId}
          people={people}
          loading={loading}
          marked={marked}
          onMark={setMarked}
          onTake={take}
          className={listClassName}
        />
      )}
    </>
  );
};
