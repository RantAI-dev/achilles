/* The slide editor over one document session. */
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react';
import type { DocSession } from '../../../../lib/docSync/types';
import { useIsPhone } from '../../../../lib/phone';
import { keepLostText, personEpoch } from '../../live/lostText';
import type { ImageUrl } from '../stage/pictures';
import { DeckScreen } from './DeckScreen';
import { LostText } from './LostText';
import type { Zoom } from './SlideCanvas';
import { EMPTY_STRIP, type Strip } from './strip';
import { unheld } from './unheld';
import { useDeck } from './useDeck';
import { usePresence } from './usePresence';

export interface SlideEditorProps {
  session: DocSession;
  me: { id: string; displayName: string };
  title: string;
  imageUrl: ImageUrl;
  /** The dialog of words that went away has closed, and its editor is gone: the focus needs a place. */
  onLostClosed?: () => void;
}

export function SlideEditor(props: SlideEditorProps) {
  return <OpenDeck key={props.session.assetId} {...props} />;
}

function OpenDeck(props: SlideEditorProps) {
  const { session } = props;
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const phone = useIsPhone();
  const deck = useDeck(session, snapshot.doc);
  const presence = usePresence(session);
  // What a restore or a reload keeps.
  const memory = useRef<Strip>(EMPTY_STRIP);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [gone, setGone] = useState<Parameters<ComponentProps<typeof DeckScreen>['onLostText']>[0] | null>(null);
  const [lost, setLost] = useState<string | null>(null);

  // Which words to offer is decided once, after the session has said what it keeps: a recovery that is
  // closed later must not bring them up again.
  useEffect(() => {
    if (!gone || !session.settled() || (snapshot.doc === gone.doc && snapshot.phase === 'loading')) return;
    // Not yet the model of the document that came.
    if (deck && deck.doc !== snapshot.doc) return;
    setGone(null);
    // What the text's own document holds is kept when it is saved, or will be since it can be written to.
    const saved = snapshot.doc !== gone.doc || snapshot.unsent === 0 || snapshot.editable;
    setLost(unheld(gone.words, session, deck?.model.body(gone.place) ?? null, saved));
  }, [gone, snapshot, deck, session]);

  // The screen goes with its dialog: words it has not handed over stay, in a message of the app.
  const [epoch] = useState(personEpoch);
  const held = useRef<string | null>(null);
  held.current = lost ?? gone?.words ?? null;
  useEffect(
    () => () => {
      if (held.current === null) return;
      keepLostText({ message: 'What you typed on a slide was not saved: the screen was closed.', text: held.current }, epoch);
    },
    [epoch],
  );

  return (
    <>
      {deck ? (
        <DeckScreen
          key={deck.generation}
          {...props}
          {...presence}
          deck={deck}
          // A phone only looks.
          editable={snapshot.editable && !phone}
          phone={phone}
          memory={memory}
          zoom={zoom}
          onZoom={setZoom}
          onLostText={setGone}
        />
      ) : (
        snapshot.phase !== 'stopped' && (
          <p role="status" className="p-4 text-sm text-muted-foreground">
            Loading slides…
          </p>
        )
      )}
      {lost !== null && (
        <LostText
          words={lost}
          onClose={() => {
            setLost(null);
            props.onLostClosed?.();
          }}
        />
      )}
    </>
  );
}
