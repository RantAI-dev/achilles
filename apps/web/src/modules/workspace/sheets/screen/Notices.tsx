import { useState, type MouseEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';
import type { Controller } from './controller';

export const COULD_NOT_COPY = 'Could not copy. Select the text and copy it yourself.';

/** Cut short until it cannot be copied, as then the person has to select all of it. */
function CopyText({ text }: { text: string }) {
  const [failed, setFailed] = useState(false);
  const copy = async () => {
    try {
      // There is no clipboard on a page without https.
      await navigator.clipboard.writeText(text);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };
  return (
    <>
      <code className={cn('max-w-full rounded bg-card px-1', failed ? 'whitespace-pre-wrap break-all' : 'truncate')}>{text}</code>
      <Button variant="outline" size="sm" onClick={() => void copy()}>
        Copy text
      </Button>
      {failed && <p>{COULD_NOT_COPY}</p>}
    </>
  );
}

/** What happened to the person's work, and what they typed that was not written. */
export function Notices({ controller }: { controller: Controller }) {
  if (controller.notices.length === 0) return null;
  // The pressed button goes away with its notice, and would leave the focus nowhere.
  const thenToGrid = (act: () => void) => (event: MouseEvent) => {
    const at = document.activeElement;
    const leaving = at === null || at === document.body || at === event.currentTarget;
    act();
    if (leaving) controller.grid?.focus();
  };
  return (
    <section aria-label="Notices" aria-live="polite" className="flex flex-col gap-1 border-b border-border bg-muted px-2 py-1">
      {controller.notices.map((notice) => (
        <div key={notice.id} className="flex flex-wrap items-center gap-2 text-sm">
          <p>{notice.text}</p>
          {notice.copy !== null && <CopyText text={notice.copy} />}
          {controller.offersUndo(notice) && (
            <Button variant="outline" size="sm" disabled={controller.editing.edit !== null} onClick={thenToGrid(() => controller.undoPart(notice.id))}>
              Undo
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={thenToGrid(() => controller.dismiss(notice.id))}>
            Dismiss
          </Button>
        </div>
      ))}
    </section>
  );
}
