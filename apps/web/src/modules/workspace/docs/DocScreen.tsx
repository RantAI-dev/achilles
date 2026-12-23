// The screen of one shared document. A lazy chunk: the editor and yjs load with it.
import React, { useSyncExternalStore } from 'react';
import { LiveSessionNotices } from '../../../components/live-status/LiveSessionNotices';
import { LiveStatusLine } from '../../../components/live-status/LiveStatusLine';
import { loginPathFor } from '../../../auth/paths';
import { cn } from '../../../lib/cn';
import { useIsPhone } from '../../../lib/phone';
import type { DocSession } from '../../../lib/docSync/types';
import { useAchilles } from '../../../store/AchillesContext';
import { blocksToText } from './blocksToText';
import { DocRecovery } from './DocRecovery';
import { DocEarlierText } from './EarlierText';
import { useDocSession } from './docSessions';
import { DocToolbar } from './DocToolbar';
import type { DocPartContext } from './editor/parts';
import { EditorNotices } from './EditorNotices';
import { EditorLoadFailed } from './LiveDocScreen';
import { PartSlot, useRail } from './PartSlots';
import { ScreenMenu } from './ScreenMenu';
import { TEXT_STYLES } from './textStyles';
import { useDocEditor } from './useDocEditor';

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

const OpenDocument: React.FC<{ session: DocSession; me: DocPartContext['me'] }> = ({ session, me }) => {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const context: DocPartContext = { assetId: session.assetId, me, session };
  const { host, editor, notices, dismiss } = useDocEditor(context);
  const partProps = editor ? { ...context, editor, snapshot } : null;
  const rail = useRail(partProps);
  const phone = useIsPhone();
  const toolbar = partProps && snapshot.role === 'editor' && (
    <DocToolbar editor={partProps.editor} editable={snapshot.editable && partProps.editor.isEditable} atFoot={phone}>
      <PartSlot slot="Toolbar" props={partProps} />
    </DocToolbar>
  );
  // The button that was pressed goes away with its notice.
  const thenToText = (act: () => void) => () => {
    act();
    editor?.view.dom.focus({ preventScroll: true });
  };
  return (
    <Frame
      bar={
        <>
          <LiveStatusLine snapshot={snapshot} noun="document" className="min-w-0 flex-1" />
          {partProps && <PartSlot slot="Header" props={partProps} />}
          {rail.button}
        </>
      }
    >
      {!phone && toolbar}
      <LiveSessionNotices
        snapshot={snapshot}
        noun="document"
        signInHref={loginPathFor(window.location)}
        unsentText={() => blocksToText(session.unsentCopy()?.blocks ?? [])}
        onDismiss={thenToText(() => session.dismissNotice())}
        onContinue={thenToText(() => session.continueEditing())}
        onRetry={thenToText(() => session.retry())}
      />
      <EditorNotices notices={notices} onDismiss={(notice) => thenToText(() => dismiss(notice))()} />
      <DocRecovery session={session} snapshot={snapshot} />
      <DocEarlierText userId={me.id} assetId={session.assetId} focusWhenGone={() => editor?.view.dom ?? null} />
      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1 overflow-y-auto">
          {/* The editor draws into it; React gives it no children. */}
          <div
            ref={host}
            className={cn('mx-auto w-full max-w-3xl px-4 py-6 md:px-10', TEXT_STYLES)}
            hidden={snapshot.doc === null}
          />
          {partProps && <PartSlot slot="Overlay" props={partProps} />}
        </div>
        {rail.panel}
      </div>
      {phone && toolbar}
    </Frame>
  );
};

const DocScreen: React.FC<DocScreenProps> = ({ assetId, title }) => {
  const { currentUser } = useAchilles();
  const { session, failed, retry } = useDocSession(currentUser.id, assetId, title);
  if (session) {
    const me = { id: currentUser.id, name: currentUser.name };
    return <OpenDocument key={session.assetId} session={session} me={me} />;
  }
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
