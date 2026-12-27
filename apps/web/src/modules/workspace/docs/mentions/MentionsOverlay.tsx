// The list under an `@` in the text, and the notice the server is sent for whoever was chosen.
import React, { useEffect, useId, useRef, useState } from 'react';
import type { MentionCandidateResponse } from '../../../../api/clients/docComments';
import { useAccess } from '../../../../api/AccessProvider';
import { useMentionCandidates, useNotifyMentions } from '../../../../api/queries/useMentionCandidates';
import type { DocPartProps } from '../editor/parts';
import { useMarked, useNamedOnText, useSuggestion } from '../suggest/listHooks';
import { useListPlace } from '../suggest/useListPlace';
import { worthShowing } from './mentionAt';
import { MentionList, peopleKey } from './MentionList';
import { insertMention, mentionSuggest } from './mentionSuggest';
import { createNotifier, type Notifier } from './notifier';

const Mentions: React.FC<DocPartProps> = ({ assetId, session, editor }) => {
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const suggestion = useSuggestion(editor, mentionSuggest);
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
    mentionSuggest.keys.set(editor, (event) =>
      peopleKey(event, { people, marked, setMarked, take, close: () => mentionSuggest.escape(editor) }),
    );
    return () => void mentionSuggest.keys.delete(editor);
  });
  useNamedOnText(editor, open, listId, marked, people);
  const at = useListPlace(box, editor, open, suggestion?.from, people.length);

  return (
    <>
      {open && (
        <MentionList
          ref={box}
          id={listId}
          style={at}
          className="absolute z-30 overflow-y-auto"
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
