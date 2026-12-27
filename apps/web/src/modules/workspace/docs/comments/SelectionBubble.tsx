// The button beside a selection that starts a comment on it.
import { MessageSquarePlus } from 'lucide-react';
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import type { DocPartProps } from '../editor/parts';
import { anchorSelection } from './anchors';
import { commentsStore } from './commentsStore';
import { placeUnder } from './placeUnder';
import { useSelectionChanges } from './usePlaces';

export const SelectionBubble: React.FC<DocPartProps> = ({ session, editor, snapshot }) => {
  const version = useSelectionChanges(editor);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<React.CSSProperties>({});
  const { from, to, empty } = editor.state.selection;
  const generation = snapshot.generation;
  const draft = useMemo(
    () => (empty || generation === null ? null : anchorSelection(editor.state, generation)),
    // `version` says that the selection or the text changed.
    [editor, empty, from, to, generation, version],
  );
  useLayoutEffect(() => {
    if (!empty) setAt(placeUnder(box.current, editor, to));
  }, [editor, empty, to, version]);
  if (empty) return null;
  return (
    <div ref={box} style={at} className="absolute z-10">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label="Comment on the selection"
        title="Comment (Ctrl+Alt+M)"
        disabled={!draft}
        className="h-8 gap-1.5 bg-popover shadow-md"
        // The press must not take the selection away.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => draft && commentsStore(session).getState().compose(draft)}
      >
        <MessageSquarePlus aria-hidden="true" className="h-3.5 w-3.5" />
        Comment
      </Button>
    </div>
  );
};
