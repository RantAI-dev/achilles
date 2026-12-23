// The list under an `@` in the text, and the notice the server is sent for whoever was chosen.
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { MentionCandidateResponse } from '../../../../api/clients/docComments';
import { useAccess } from '../../../../api/AccessProvider';
import { useMentionCandidates, useNotifyMentions } from '../../../../api/queries/useMentionCandidates';
import type { DocPartProps } from '../editor/parts';
import { placeUnder } from '../comments/placeUnder';
import { worthShowing } from './mentionAt';
import { listKey, MentionList, optionId, useMarked } from './MentionList';
import { closeSuggestion, insertMention, listKeys, suggestKey, type Suggestion } from './mentionSuggest';
import { createNotifier, type Notifier } from './notifier';

/** What the plugin says is being typed, kept while it stays the same. */
function useSuggestion(editor: DocPartProps['editor']): Suggestion | null {
  const [value, setValue] = useState<Suggestion | null>(null);
  useEffect(() => {
    const read = () => {
      const next = (!editor.isDestroyed && suggestKey.getState(editor.state)?.open) || null;
      setValue((now) =>
        now && next && now.from === next.from && now.to === next.to && now.query === next.query ? now : next,
      );
    };
    editor.on('transaction', read);
    read();
    return () => void editor.off('transaction', read);
  }, [editor]);
  return value;
}

const Mentions: React.FC<DocPartProps> = ({ assetId, session, editor }) => {
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<React.CSSProperties>({});
  const [failed, setFailed] = useState(false);
  const suggestion = useSuggestion(editor);
  const { people, loading } = useMentionCandidates(assetId, 'document', suggestion?.query ?? null);
  const { marked, setMarked } = useMarked(suggestion?.query ?? null, people.length);
  const open = suggestion !== null && worthShowing(suggestion.query, people.length, loading);
  const send = useNotifyMentions(assetId);
  const notifier = useRef<Notifier | null>(null);

  useEffect(() => {
    const next = createNotifier(session, send, () => setFailed(true));
    notifier.current = next;
    return () => next.stop();
  }, [session, send]);

  const take = (person: MentionCandidateResponse) => {
    if (!suggestion) return;
    const element = insertMention(editor, suggestion, person);
    if (element) notifier.current?.add(element, person.id);
  };

  useEffect(() => {
    if (!open) return;
    listKeys.set(editor, (event) =>
      listKey(event, { people, marked, setMarked, take, close: () => closeSuggestion(editor) }),
    );
    return () => void listKeys.delete(editor);
  });
  // The focus stays in the text, so the text names the marked person.
  useLayoutEffect(() => {
    if (!open || editor.isDestroyed) return;
    const { dom } = editor.view;
    dom.setAttribute('aria-controls', listId);
    if (people.length > 0) dom.setAttribute('aria-activedescendant', optionId(listId, marked));
    return () => {
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    };
  }, [editor, open, listId, people, marked]);
  useLayoutEffect(() => {
    if (open) setAt(placeUnder(box.current, editor, suggestion.from));
  }, [editor, open, suggestion?.from, people.length]);

  return (
    <>
      {open && (
        <MentionList
          ref={box}
          id={listId}
          style={at}
          className="absolute z-30"
          people={people}
          loading={loading}
          marked={marked}
          onMark={setMarked}
          onTake={take}
        />
      )}
      {failed && (
        <p role="alert" className="absolute inset-x-3 top-2 z-20 rounded-md border border-border bg-popover px-3 py-2 text-xs shadow-md">
          Somebody you mentioned could not be notified.{' '}
          <button type="button" className="underline" onClick={() => setFailed(false)}>
            Dismiss
          </button>
        </p>
      )}
    </>
  );
};

/** Naming someone in the text is for editors. */
export const MentionsOverlay: React.FC<DocPartProps> = (props) => {
  const { canAccess } = useAccess();
  return canAccess('docs.comments') && props.snapshot.role === 'editor' ? <Mentions {...props} /> : null;
};
