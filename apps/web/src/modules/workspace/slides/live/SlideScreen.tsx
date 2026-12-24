// The screen of one shared deck. A lazy chunk: the slide editor and yjs load with it.
import React, { useRef, useSyncExternalStore } from 'react';
import { loginPathFor } from '../../../../auth/paths';
import { LiveRecoveryDialog, type RecoveryWords } from '../../../../components/live-status/LiveRecoveryDialog';
import { LiveSessionNotices } from '../../../../components/live-status/LiveSessionNotices';
import { LiveStatusLine } from '../../../../components/live-status/LiveStatusLine';
import type { DocSession } from '../../../../lib/docSync/types';
import { useAchilles } from '../../../../store/AchillesContext';
import { blocksToText } from '../../docs/blocksToText';
import { useDocSession } from '../../docs/docSessions';
import { EditorLoadFailed } from '../../docs/LiveDocScreen';
import { setSlideEditorOn } from '../../docs/liveEditor';
import { ScreenFrame } from '../../live/ScreenFrame';
import { WhoIsHere } from '../../live/WhoIsHere';
import { SlideEditor, type SlideEditorProps } from '../screen/SlideEditor';
import type { SlideScreenProps } from './LiveSlideScreen';
import { slideOpenOptions } from './slideSessions';
import { useDeckPictures } from './useDeckPictures';

const WORDS: RecoveryWords = {
  title: 'Unsaved text',
  lost: 'Some changes may be missing.',
  empty: 'No text to copy.',
  copy: 'Copy text',
};

const useOld = () => setSlideEditorOn(false);

const OpenDeck: React.FC<{ session: DocSession; me: SlideEditorProps['me']; title: string }> = ({ session, me, title }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const imageUrl = useDeckPictures(session.assetId, snapshot.phase === 'live' || snapshot.phase === 'draining');
  const body = useRef<HTMLDivElement>(null);
  // The slide where it can be edited, else its thumbnail.
  const toSlide = () =>
    (body.current?.querySelector<HTMLElement>('[role="application"]') ?? body.current?.querySelector<HTMLElement>('[aria-current="true"]'))?.focus({ preventScroll: true });
  // The button that was pressed goes away with its notice.
  const thenToSlide = (act: () => void) => () => {
    act();
    toSlide();
  };
  // After a closing dialog has given the focus back to where it was.
  const laterToSlide = () => void setTimeout(toSlide);
  const unsaved = snapshot.recovery?.blocks ?? [];
  return (
    <ScreenFrame
      kind="slide"
      menu={{ useOld }}
      bar={
        <>
          <LiveStatusLine snapshot={snapshot} noun="deck" className="min-w-0 flex-1 truncate" />
          <WhoIsHere session={session} selfId={me.id} />
        </>
      }
    >
      <LiveSessionNotices
        snapshot={snapshot}
        noun="deck"
        signInHref={loginPathFor(window.location)}
        unsentText={() => blocksToText(session.unsentCopy()?.blocks ?? [])}
        copyLabel="Copy unsaved"
        onDismiss={thenToSlide(() => session.dismissNotice())}
        onContinue={thenToSlide(() => session.continueEditing())}
        onRetry={thenToSlide(() => session.retry())}
      />
      <LiveRecoveryDialog
        snapshot={snapshot}
        noun="deck"
        words={WORDS}
        getText={() => blocksToText(unsaved)}
        onDone={() => {
          session.dismissRecovery();
          laterToSlide();
        }}
      >
        {unsaved.map((block, index) => (
          <p key={index} className="whitespace-pre-wrap">
            {blocksToText([block])}
          </p>
        ))}
      </LiveRecoveryDialog>
      <div ref={body} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1">
          <SlideEditor session={session} me={me} title={title} imageUrl={imageUrl} onLostClosed={laterToSlide} />
        </div>
      </div>
    </ScreenFrame>
  );
};

const SlideScreen: React.FC<SlideScreenProps> = ({ assetId, title }) => {
  const { currentUser } = useAchilles();
  const { session, failed, retry } = useDocSession(currentUser.id, assetId, title, slideOpenOptions);
  if (session) {
    const me = { id: currentUser.id, displayName: currentUser.name };
    return <OpenDeck key={session.assetId} session={session} me={me} title={title} />;
  }
  return (
    <ScreenFrame kind="slide" menu={{ useOld }}>
      {failed ? (
        <EditorLoadFailed onRetry={retry} />
      ) : (
        <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
          Loading slides…
        </p>
      )}
    </ScreenFrame>
  );
};

export default SlideScreen;
