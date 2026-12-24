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
import { setSheetEditorOn } from '../../docs/liveEditor';
import { EditorLoadFailed } from '../../docs/LiveDocScreen';
import { keepLostText, personEpoch } from '../../live/lostText';
import { ScreenFrame } from '../../live/ScreenFrame';
import { WhoIsHere } from '../../live/WhoIsHere';
import { useCsvDownload } from '../export/useCsvDownload';
import { createSheetClipboard } from '../paste/sheetClipboard';
import { SheetEditor } from '../screen/SheetEditor';
import type { SheetEditorProps, SheetLeave } from '../screen/types';
import type { SheetScreenProps } from './LiveSheetScreen';
import { SheetRecovery } from './SheetRecovery';
import { linesText, nameSheetsAs, sheetOpenOptions } from './sheetSessions';
import { createSheetText } from './sheetText';

const useOld = () => setSheetEditorOn(false);

const OpenSheet: React.FC<{ session: DocSession; me: SheetEditorProps['me'] }> = ({ session, me }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [text] = useState(createSheetText);
  const [clipboard] = useState(createSheetClipboard);
  useEffect(() => nameSheetsAs(session.assetId, () => text.shownNames?.()), [session, text]);
  const grid = useRef<HTMLDivElement>(null);
  const leave = useRef<SheetLeave>(null);
  const [epoch] = useState(personEpoch);
  const exportable = useAccess().route('sheets.export') === 'api';
  const csv = useCsvDownload(session, leave);
  const toGrid = () => grid.current?.querySelector<HTMLElement>('[data-grid-scroller] textarea')?.focus({ preventScroll: true });
  // The button that was pressed goes away with its notice.
  const thenToGrid = (act: () => void) => () => {
    act();
    toGrid();
  };
  return (
    <ScreenFrame
      kind="sheet"
      menu={{
        useOld,
        mayLeave: () => leave.current?.write() ?? true,
        onStayed: toGrid,
        entry:
          exportable && snapshot.doc
            ? { label: csv.busy ? 'Preparing the CSV file…' : 'Download this sheet as CSV', disabled: csv.busy, pick: csv.start }
            : undefined,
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
          leave={leave}
          onLost={(lost) => keepLostText(lost, epoch)}
        />
      </div>
    </ScreenFrame>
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
    <ScreenFrame kind="sheet" menu={{ useOld }}>
      {failed ? (
        <EditorLoadFailed onRetry={retry} />
      ) : (
        <p role="status" className="flex-1 p-8 text-center text-sm text-muted-foreground">
          Loading sheet…
        </p>
      )}
    </ScreenFrame>
  );
};

export default SheetScreen;
