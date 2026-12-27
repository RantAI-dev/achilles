import React, { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAccess } from '../../../api/AccessProvider';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { importErrorText } from './importErrors';
import { acceptedEndings, checkImportFile, fileLimitsText } from './importFile';
import type { OfficeImportKind } from './importKinds';
import { LeftOutList } from './LeftOutList';
import { isFinished, type ImportRunState } from './officeImportRun';
import { useOfficeImportRun } from './useOfficeImportRun';

export interface OfficeImportDialogProps {
  /** The kind to import; `null` keeps the dialog closed. */
  kind: OfficeImportKind | null;
  /** Where the new file goes; `null` is My Drive. */
  spaceId: string | null;
  onClose: () => void;
  onOpenAsset: (assetId: string) => void;
}

/** A button that waits stays focusable: a `disabled` one would drop the keyboard to the page. */
const WAITING = 'aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:active:scale-100';

const busyRow = (text: string) => (
  <p className="flex items-center gap-2 text-sm text-foreground">
    <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
    <span className="min-w-0 break-words">{text}</span>
  </p>
);

const note = (text: string) => <p className="text-xs text-muted-foreground">{text}</p>;

const alert = (text: string) => (
  <p role="alert" className="text-sm text-destructive">
    {text}
  </p>
);

function ImportStatus({ kind, state }: { kind: OfficeImportKind; state: ImportRunState }) {
  if (state.phase === 'choose') {
    return (
      <>
        {note(fileLimitsText(kind))}
        {state.refusal !== null && alert(state.refusal)}
      </>
    );
  }
  if (state.phase === 'error') return alert(state.message);
  if (state.phase === 'uploading') {
    return (
      <>
        {busyRow(`Uploading ${state.fileName}…`)}
        {note('Closing this window stops the upload.')}
      </>
    );
  }
  const job = state.phase === 'job' ? state.job : null;
  if (!job || !isFinished(job)) {
    return (
      <>
        {busyRow(`${state.cancelling ? 'Cancelling the import of' : 'Importing'} ${state.fileName}…`)}
        {!state.cancelling &&
          note('You can close this window. The import keeps running, and the new file shows in Drive when it is done.')}
        {state.phase === 'job' && state.trouble === 'read' && note('Lost contact with the server. Still trying…')}
        {state.phase === 'job' && state.trouble === 'cancel' && alert('The import could not be cancelled. Try again.')}
      </>
    );
  }
  if (job.status === 'failed') return alert(importErrorText(job.error?.code ?? ''));
  if (job.status === 'cancelled') {
    return <p className="text-sm text-foreground">The import was cancelled. Nothing was added to Drive.</p>;
  }
  return (
    <>
      <p className="break-words text-sm text-foreground">
        “{job.title}” is in Drive.{' '}
        {job.dropped.length === 0 ? 'Nothing was left out.' : 'Some content was left out or changed:'}
      </p>
      <LeftOutList dropped={job.dropped} words={kind.leftOut} />
    </>
  );
}

/** Picks a file, imports it as a new Drive file and says what did not come over. */
export const OfficeImportDialog: React.FC<OfficeImportDialogProps> = ({ kind, spaceId, onClose, onOpenAsset }) => {
  const { uploadLimits } = useAccess();
  const { run, state } = useOfficeImportRun(kind !== null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // The closing animation still needs the kind.
  const [shown, setShown] = useState(kind);
  if (kind !== null && kind !== shown) setShown(kind);

  const job = state.phase === 'job' ? state.job : null;
  const finished = job !== null && isFinished(job);
  const inProgress = state.phase === 'starting' || (state.phase === 'job' && !finished);
  const assetId = job?.status === 'succeeded' ? job.resultAssetId : null;
  const view = `${state.phase}/${job?.status ?? ''}`;
  const canRetry = state.phase === 'error' && state.canRetry;

  // A button that left the screen takes the focus with it: put it on the next step's button.
  useEffect(() => {
    const dialog = bodyRef.current?.closest('[role="dialog"]');
    if (!dialog) return;
    const focused = document.activeElement;
    if (focused === dialog || !dialog.contains(focused)) primaryRef.current?.focus();
  }, [view]);

  const close = () => {
    if (run.close()) {
      toast.info('The import is still running', { description: 'The new file shows in Drive when it is done.' });
    }
    onClose();
  };

  const pick = (file: File) => {
    if (!shown) return;
    const check = checkImportFile(shown, file, uploadLimits);
    if (check.refusal !== null) run.refuse(check.refusal);
    else void run.start(file, check.format, spaceId);
  };

  if (!shown) return null;
  return (
    <Dialog
      open={kind !== null}
      // A stray click outside must not throw away an upload.
      disablePointerDismissal={state.phase === 'uploading'}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent title={shown.title} description="Adds a new file to Drive." initialFocus={primaryRef}>
        <div ref={bodyRef}>
          <input
            ref={inputRef}
            type="file"
            hidden
            accept={acceptedEndings(shown)}
            aria-label="File to import"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) pick(file);
            }}
          />
          <div className="space-y-3 p-5" aria-live="polite">
            <ImportStatus kind={shown} state={state} />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            {state.phase === 'choose' && (
              <>
                <Button variant="ghost" size="sm" onClick={close}>
                  Cancel
                </Button>
                <Button ref={primaryRef} size="sm" onClick={() => inputRef.current?.click()}>
                  Choose file
                </Button>
              </>
            )}
            {state.phase === 'uploading' && (
              <Button ref={primaryRef} variant="outline" size="sm" onClick={() => void run.cancel()}>
                Cancel upload
              </Button>
            )}
            {inProgress && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className={WAITING}
                  aria-disabled={'cancelling' in state && state.cancelling}
                  onClick={() => void run.cancel()}
                >
                  Cancel import
                </Button>
                <Button ref={primaryRef} variant="outline" size="sm" onClick={close}>
                  Close
                </Button>
              </>
            )}
            {(state.phase === 'error' || finished) && (
              <>
                <Button ref={assetId || canRetry ? undefined : primaryRef} variant="ghost" size="sm" onClick={close}>
                  {assetId ? 'Done' : 'Close'}
                </Button>
                {assetId === null && (
                  <Button variant="outline" size="sm" onClick={() => run.reset()}>
                    Choose another file
                  </Button>
                )}
                {canRetry && (
                  <Button
                    ref={primaryRef}
                    size="sm"
                    className={WAITING}
                    aria-disabled={state.phase === 'error' && state.waiting}
                    onClick={() => void run.retry()}
                  >
                    Try again
                  </Button>
                )}
                {assetId !== null && (
                  <Button
                    ref={primaryRef}
                    size="sm"
                    onClick={() => {
                      close();
                      onOpenAsset(assetId);
                    }}
                  >
                    Open
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
