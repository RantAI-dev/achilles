// The screen of one shared sheet. A lazy chunk: the sheet editor and yjs load with it.
import React, { useState, useSyncExternalStore } from 'react';
import { LiveStatusLine } from '../../../../components/live-status/LiveStatusLine';
import type { DocSession } from '../../../../lib/docSync/types';
import { useAchilles } from '../../../../store/AchillesContext';
import { useDocSession } from '../../docs/docSessions';
import { EditorLoadFailed } from '../../docs/LiveDocScreen';
import { SheetEditor } from '../screen/SheetEditor';
import type { SheetEditorProps } from '../screen/types';
import type { SheetScreenProps } from './LiveSheetScreen';
import { SheetScreenMenu } from './SheetScreenMenu';
import { sheetOpenOptions } from './sheetSessions';
import { createSheetText } from './sheetText';

const Frame: React.FC<{ bar?: React.ReactNode; children: React.ReactNode }> = ({ bar, children }) => (
  <div className="flex min-h-0 flex-1 flex-col" data-sheet-screen="">
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-2">{bar}</div>
      <SheetScreenMenu />
    </div>
    {children}
  </div>
);

const OpenSheet: React.FC<{ session: DocSession; me: SheetEditorProps['me'] }> = ({ session, me }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [text] = useState(createSheetText);
  return (
    <Frame bar={<LiveStatusLine snapshot={snapshot} noun="sheet" className="min-w-0 flex-1 truncate" />}>
      <div className="min-h-0 flex-1">
        <SheetEditor session={session} me={me} text={text} />
      </div>
    </Frame>
  );
};

const SheetScreen: React.FC<SheetScreenProps> = ({ assetId, title }) => {
  const { currentUser } = useAchilles();
  const { session, failed, retry } = useDocSession(currentUser.id, assetId, title, sheetOpenOptions());
  if (session) {
    const me = { id: currentUser.id, displayName: currentUser.name };
    return <OpenSheet key={session.assetId} session={session} me={me} />;
  }
  return (
    <Frame>
      {failed ? (
        <EditorLoadFailed onRetry={retry} />
      ) : (
        <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
          Loading sheet…
        </p>
      )}
    </Frame>
  );
};

export default SheetScreen;
