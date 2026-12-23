// Work that did not reach the server, offered back. Only "Done" closes it: closing drops the copy.
import React from 'react';
import type { DocSnapshot } from '../../lib/docSync/types';
import { Button } from '../ui/button';
import { Dialog, DialogContent } from '../ui/dialog';
import { CopyButton } from './CopyButton';

interface Props {
  snapshot: DocSnapshot;
  noun: string;
  /** The blocks of the copy, drawn by the caller. */
  children: React.ReactNode;
  getText: () => string;
  onDone: () => void;
}

export const LiveRecoveryDialog: React.FC<Props> = ({ snapshot, noun, children, getText, onDone }) => {
  const copy = snapshot.recovery;
  return (
    <Dialog open={copy !== null} onOpenChange={() => {}}>
      <DialogContent
        title="Unsaved text"
        description={`These changes did not reach the ${noun}.`}
        showCloseButton={false}
      >
        {copy && copy.blocks.length > 0 && (
          <div
            tabIndex={0}
            role="region"
            aria-label="Unsaved text"
            className="max-h-[45dvh] space-y-3 overflow-y-auto px-5 py-4 text-sm leading-relaxed [overflow-wrap:anywhere]"
          >
            {children}
          </div>
        )}
        {copy?.deletionsLost && <p className="px-5 py-2 text-sm text-muted-foreground">Some deletions were not saved.</p>}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
          {copy && copy.blocks.length > 0 && <CopyButton label="Copy text" getText={getText} />}
          <Button type="button" size="sm" onClick={onDone}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
};
