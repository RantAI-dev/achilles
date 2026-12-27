/* What a person had typed into a text that went away, to copy from. */
import { useRef, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';

const SAID = { copied: 'Copied', refused: 'Could not copy. Select the text and copy it.' };

export function LostText({ words, onClose }: { words: string; onClose: () => void }) {
  const [said, setSaid] = useState<keyof typeof SAID | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(words);
      setSaid('copied');
    } catch {
      setSaid('refused');
      // Its focus selects all of it.
      field.current?.focus();
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Your text" description="What you were typing in can no longer be written to. Copy your text to keep it.">
        <div className="flex flex-col gap-3 p-5">
          <textarea
            ref={field}
            readOnly
            aria-label="The text you typed"
            value={words}
            rows={6}
            className="w-full rounded-md border border-border bg-background p-2 text-sm"
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="flex items-center justify-end gap-2">
            <p role="status" className="min-w-0 flex-1 text-sm text-muted-foreground">
              {said && SAID[said]}
            </p>
            <Button variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
            <Button size="sm" onClick={() => void copy()}>
              Copy
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
