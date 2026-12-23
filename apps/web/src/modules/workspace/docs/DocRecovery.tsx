import React from 'react';
import { LiveRecoveryDialog } from '../../../components/live-status/LiveRecoveryDialog';
import type { DocSession, DocSnapshot } from '../../../lib/docSync/types';
import { blocksToText } from './blocksToText';
import { blocks } from './PmContent';

export const DocRecovery: React.FC<{ session: DocSession; snapshot: DocSnapshot }> = ({ session, snapshot }) => (
  <LiveRecoveryDialog
    snapshot={snapshot}
    noun="document"
    getText={() => blocksToText(snapshot.recovery?.blocks ?? [])}
    onDone={() => session.dismissRecovery()}
  >
    {blocks(snapshot.recovery?.blocks ?? [], session.assetId)}
  </LiveRecoveryDialog>
);
