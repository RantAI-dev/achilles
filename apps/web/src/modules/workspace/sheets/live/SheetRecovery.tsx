import React from 'react';
import { LiveRecoveryDialog, type RecoveryWords } from '../../../../components/live-status/LiveRecoveryDialog';
import type { DocSession, DocSnapshot } from '../../../../lib/docSync/types';
import { linesText } from './sheetSessions';

const WORDS: RecoveryWords = {
  title: 'Unsaved changes',
  lost: 'Some changes may be missing.',
  empty: 'No cell content to copy.',
  copy: 'Copy cells',
};

export const SheetRecovery: React.FC<{ session: DocSession; snapshot: DocSnapshot }> = ({ session, snapshot }) => {
  const blocks = snapshot.recovery?.blocks ?? [];
  return (
    <LiveRecoveryDialog
      snapshot={snapshot}
      noun="sheet"
      words={WORDS}
      getText={() => linesText(blocks)}
      onDone={() => session.dismissRecovery()}
    >
      <ul className="space-y-1 font-mono">
        {blocks.map((block, index) => (
          <li key={index} className="whitespace-pre-wrap">
            {linesText([block])}
          </li>
        ))}
      </ul>
    </LiveRecoveryDialog>
  );
};
