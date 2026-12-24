// A text field in which `@` offers the people who can read the comment.
import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import type { CommentFamily, MentionCandidateResponse } from '../../../../api/clients/docComments';
import { useMentionCandidates } from '../../../../api/queries/useMentionCandidates';
import { mentionAt, worthShowing, type Typed } from './mentionAt';
import { optionId, useMarked } from '../suggest/listHooks';
import { MentionList, peopleKey } from './MentionList';

export interface MentionTextareaProps extends Omit<React.ComponentPropsWithoutRef<'textarea'>, 'onChange' | 'value'> {
  assetId: string;
  family?: CommentFamily;
  value: string;
  /** `picked` comes with the text a chosen name made. */
  onText: (text: string, picked?: { id: string; displayName: string }) => void;
}

export const MentionTextarea: React.FC<MentionTextareaProps> = ({ assetId, family, value, onText, onKeyDown, ...rest }) => {
  const listId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  /** The `@` closed by Escape stays closed until it is taken out. */
  const closed = useRef<number | null>(null);
  const caret = useRef<number | null>(null);
  const [typed, setTyped] = useState<Typed | null>(null);
  const { people, loading } = useMentionCandidates(assetId, 'comments', typed?.query ?? null, family);
  const { marked, setMarked } = useMarked(typed?.query ?? null, people.length);
  const open = typed !== null && worthShowing(typed.query, people.length, loading);

  const look = (element: HTMLTextAreaElement) => {
    if (composing.current) return;
    const end = element.selectionStart;
    const next = end === element.selectionEnd ? mentionAt(element.value.slice(0, end)) : null;
    if (next === null || next.start !== closed.current) closed.current = null;
    setTyped(next && next.start !== closed.current ? next : null);
  };
  const take = (person: MentionCandidateResponse) => {
    if (!typed) return;
    const name = `@${person.displayName} `;
    const after = value.slice(typed.start + 1 + typed.query.length);
    caret.current = typed.start + name.length;
    closed.current = typed.start;
    setTyped(null);
    onText(value.slice(0, typed.start) + name + after, { id: person.id, displayName: person.displayName });
  };
  useLayoutEffect(() => {
    if (caret.current === null) return;
    field.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [value]);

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
          onText(event.target.value);
          look(event.target);
        }}
        // The caret moved away from the name.
        onSelect={(event) => typed && look(event.currentTarget)}
        onBlur={() => setTyped(null)}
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
            setTyped(null);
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
        <MentionList id={listId} people={people} loading={loading} marked={marked} onMark={setMarked} onTake={take} />
      )}
    </>
  );
};
