import { Button } from '../../../../components/ui/button';
import type { Controller } from './controller';

/** What happened to the person's work, and what they typed that was not written. */
export function Notices({ controller }: { controller: Controller }) {
  if (controller.notices.length === 0) return null;
  return (
    <section aria-label="Notices" aria-live="polite" className="flex flex-col gap-1 border-b border-border bg-muted px-2 py-1">
      {controller.notices.map((notice) => (
        <div key={notice.id} className="flex flex-wrap items-center gap-2 text-sm">
          <p>{notice.text}</p>
          {notice.copy !== null && (
            <>
              <code className="max-w-full truncate rounded bg-card px-1">{notice.copy}</code>
              <Button variant="outline" size="sm" onClick={() => void navigator.clipboard?.writeText(notice.copy as string)}>
                Copy text
              </Button>
            </>
          )}
          {controller.offersUndo(notice) && (
            <Button variant="outline" size="sm" disabled={controller.editing.edit !== null} onClick={() => controller.undoPart(notice.id)}>
              Undo
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={() => controller.dismiss(notice.id)}>
            Dismiss
          </Button>
        </div>
      ))}
    </section>
  );
}
