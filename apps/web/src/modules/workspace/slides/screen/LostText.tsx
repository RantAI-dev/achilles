/* What a person had typed into a text that went away, to copy from. */
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';

export function LostText({ words, onClose }: { words: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Your text" description="What you were typing in can no longer be written to. Copy your text to keep it.">
        <div className="flex flex-col gap-3 p-5">
          <textarea
            readOnly
            aria-label="The text you typed"
            value={words}
            rows={6}
            className="w-full rounded-md border border-border bg-background p-2 text-sm"
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
            <Button size="sm" onClick={() => void navigator.clipboard?.writeText(words)}>
              Copy
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
