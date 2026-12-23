// The screen of one shared document. A lazy chunk: the editor and yjs load with it.
import React, { useSyncExternalStore } from 'react';
import { LiveSessionNotices } from '../../../components/live-status/LiveSessionNotices';
import { LiveStatusLine } from '../../../components/live-status/LiveStatusLine';
import { loginPathFor } from '../../../auth/paths';
import type { DocSession } from '../../../lib/docSync/types';
import { useAchilles } from '../../../store/AchillesContext';
import { blocksToText } from './blocksToText';
import { DocRecovery } from './DocRecovery';
import { useDocSession } from './docSessions';
import { EditorLoadFailed } from './LiveDocScreen';
import { ScreenMenu } from './ScreenMenu';

export interface DocScreenProps {
  assetId: string;
  title: string;
}

const Frame: React.FC<{ bar?: React.ReactNode; children: React.ReactNode }> = ({ bar, children }) => (
  <div className="flex min-h-0 flex-1 flex-col" data-doc-screen="">
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-2">{bar}</div>
      <ScreenMenu />
    </div>
    {children}
  </div>
);

const OpenDocument: React.FC<{ session: DocSession }> = ({ session }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return (
    <Frame bar={<LiveStatusLine snapshot={snapshot} noun="document" />}>
      <LiveSessionNotices
        snapshot={snapshot}
        noun="document"
        signInHref={loginPathFor(window.location)}
        unsentText={() => blocksToText(session.unsentCopy()?.blocks ?? [])}
        onDismiss={() => session.dismissNotice()}
        onContinue={() => session.continueEditing()}
        onRetry={() => session.retry()}
      />
      <DocRecovery session={session} snapshot={snapshot} />
    </Frame>
  );
};

const DocScreen: React.FC<DocScreenProps> = ({ assetId, title }) => {
  const { currentUser } = useAchilles();
  const { session, failed, retry } = useDocSession(currentUser.id, assetId, title);
  if (session) return <OpenDocument session={session} />;
  return (
    <Frame>
      {failed ? (
        <EditorLoadFailed onRetry={retry} />
      ) : (
        <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
          Loading document…
        </p>
      )}
    </Frame>
  );
};

export default DocScreen;
