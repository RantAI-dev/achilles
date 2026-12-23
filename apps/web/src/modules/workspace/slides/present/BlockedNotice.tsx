/* Said when the browser blocks the presenter's window. */
import { Button } from '../../../../components/ui/button';

export function BlockedNotice({ onShowNotes, onDismiss }: { onShowNotes: () => void; onDismiss: () => void }) {
  return (
    <div
      data-controls
      role="status"
      className="absolute inset-x-3 top-3 mx-auto flex w-fit flex-wrap items-center justify-center gap-2 rounded-lg border border-border bg-popover p-2 text-sm text-popover-foreground shadow-md"
    >
      <span className="px-1">The browser blocked the presenter's window.</span>
      <Button size="sm" onClick={onShowNotes}>
        Show notes here
      </Button>
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}
