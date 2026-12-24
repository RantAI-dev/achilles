// The screen of one shared sheet. A lazy chunk: the sheet editor and yjs load with it.
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import { loginPathFor } from '../../../../auth/paths';
import { LiveNotice } from '../../../../components/live-status/LiveNotice';
import { LiveSessionNotices } from '../../../../components/live-status/LiveSessionNotices';
import { LiveStatusLine } from '../../../../components/live-status/LiveStatusLine';
import type { DocSession } from '../../../../lib/docSync/types';
import { useAchilles } from '../../../../store/AchillesContext';
import { useDocSession } from '../../docs/docSessions';
import { EditorLoadFailed } from '../../docs/LiveDocScreen';
import { useCsvDownload } from '../export/useCsvDownload';
import { createSheetClipboard } from '../paste/sheetClipboard';
import { SheetEditor } from '../screen/SheetEditor';
import type { SheetEditorProps, SheetLeave } from '../screen/types';
import { keepLostText, personEpoch } from './lostText';
import type { SheetScreenProps } from './LiveSheetScreen';
import { SheetRecovery } from './SheetRecovery';
import { SheetScreenMenu } from './SheetScreenMenu';
import { linesText, nameSheetsAs, sheetOpenOptions } from './sheetSessions';
import { createSheetText } from './sheetText';
import { WhoIsHere } from './WhoIsHere';

type FrameProps = { bar?: React.ReactNode; menu?: React.ComponentProps<typeof SheetScreenMenu>; children: React.ReactNode };

const Frame: React.FC<FrameProps> = ({ bar, menu, children }) => (
  <div className="flex min-h-0 flex-1 flex-col" data-sheet-screen="" data-phone-footer="">
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1">
      <div className="flex min-w-0 flex-1 items-center gap-2">{bar}</div>
      <SheetScreenMenu {...menu} />
    </div>
    {children}
  </div>
);

const OpenSheet: React.FC<{ session: DocSession; me: SheetEditorProps['me'] }> = ({ session, me }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [text] = useState(createSheetText);
  const [clipboard] = useState(createSheetClipboard);
  useEffect(() => nameSheetsAs(session.assetId, () => text.shownNames?.()), [session, text]);
  const grid = useRef<HTMLDivElement>(null);
  const leave = useRef<SheetLeave>(null);
  const [epoch] = useState(personEpoch);
  const access = useAccess();
  const exportable = access.route('sheets.export') === 'api';
  // A sheet on the server's socket may hold a filter only when that server announces them: an older one
  // refuses the key and closes the connection. The demo's answer beside it does not count.
  const filters = access.route('workspace') === 'api' ? access.route('sheets.filter') === 'api' : access.canAccess('sheets.filter');
  const csv = useCsvDownload(session, leave);
  const toGrid = () => grid.current?.querySelector<HTMLElement>('[data-grid-scroller] textarea')?.focus({ preventScroll: true });
  // The button that was pressed goes away with its notice.
  const thenToGrid = (act: () => void) => () => {
    act();
    toGrid();
  };
  return (
    <Frame
      menu={{
        mayLeave: () => leave.current?.write() ?? true,
        onStayed: toGrid,
        download: exportable && snapshot.doc ? csv : undefined,
      }}
      bar={
        <>
          <LiveStatusLine snapshot={snapshot} noun="sheet" className="min-w-0 flex-1 truncate" />
          <WhoIsHere session={session} selfId={me.id} />
        </>
      }
    >
      <LiveSessionNotices
        snapshot={snapshot}
        noun="sheet"
        signInHref={loginPathFor(window.location)}
        unsentText={() => linesText(session.unsentCopy()?.blocks)}
        copyLabel="Copy unsaved"
        onDismiss={thenToGrid(() => session.dismissNotice())}
        onContinue={thenToGrid(() => session.continueEditing())}
        onRetry={thenToGrid(() => session.retry())}
      />
      <SheetRecovery session={session} snapshot={snapshot} />
      {csv.message && <LiveNotice text={csv.message} onDismiss={thenToGrid(csv.dismiss)} />}
      <div ref={grid} className="min-h-0 flex-1">
        <SheetEditor
          session={session}
          me={me}
          text={text}
          clipboard={clipboard}
          filters={filters}
          leave={leave}
          onLost={(lost) => keepLostText(lost, epoch)}
        />
      </div>
    </Frame>
  );
};

const SheetScreen: React.FC<SheetScreenProps> = ({ assetId, title }) => {
  const { currentUser } = useAchilles();
  const { session, failed, retry } = useDocSession(currentUser.id, assetId, title, sheetOpenOptions(assetId));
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
