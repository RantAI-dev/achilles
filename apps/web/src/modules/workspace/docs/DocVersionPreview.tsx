import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/button';
import type { PmNode } from '../../../lib/docCodec';
import { docStateToPm } from '../../../lib/docStateToPm';
import { blocks } from './PmContent';

const BLOCKS_PER_STEP = 300;

const PROTOTYPE_NOTE =
  'This is the saved document. The prototype editor keeps its own text, so restoring changes the saved document, not what you see in the prototype.';

interface DocVersionPreviewProps {
  assetId: string;
  /** The version's content as one Yjs v1 update. */
  state: Uint8Array;
  /** The prototype editor is on screen, and it does not show the saved document. */
  prototypeNote: boolean;
}

/**
 * One version of a Doc, read-only. It reads the bytes it is given and opens no socket. A lazy chunk:
 * Yjs and the codec load with the first preview.
 */
const DocVersionPreview: React.FC<DocVersionPreviewProps> = ({ assetId, state, prototypeNote }) => {
  // `doc` is null for a state that does not decode.
  const [read, setRead] = useState<{ state: Uint8Array; doc: PmNode | null } | null>(null);
  const [count, setCount] = useState(BLOCKS_PER_STEP);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    docStateToPm(state).then(
      (doc) => live && setRead({ state, doc }),
      () => live && setRead({ state, doc: null }),
    );
    return () => {
      live = false;
    };
  }, [state]);

  const current = read?.state === state ? read : null;
  const all = current?.doc?.content ?? [];

  // The last step takes the button away, so focus goes to the first block it showed.
  useEffect(() => {
    if (count === BLOCKS_PER_STEP || all.length > count) return;
    const first = body.current?.children[count - BLOCKS_PER_STEP];
    if (first instanceof HTMLElement) {
      first.tabIndex = -1;
      first.focus({ preventScroll: true });
    }
  }, [count]);

  return (
    <div className="space-y-3 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
      {prototypeNote && (
        <p role="note" className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {PROTOTYPE_NOTE}
        </p>
      )}
      {!current ? (
        <p role="status" className="text-muted-foreground">
          Loading version…
        </p>
      ) : !current.doc ? (
        <p role="alert">{"This version can't be shown here. You can still restore it."}</p>
      ) : (
        <>
          <div ref={body} className="space-y-3">
            {blocks(all.slice(0, count), assetId)}
          </div>
          {all.length > count && (
            <Button variant="outline" size="sm" onClick={() => setCount((shown) => shown + BLOCKS_PER_STEP)}>
              Show more
            </Button>
          )}
        </>
      )}
    </div>
  );
};

export default DocVersionPreview;
