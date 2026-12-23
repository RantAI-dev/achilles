// The places on the screen that the parts of the editor fill.
import { PanelRight } from 'lucide-react';
import React, { useState } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { Button } from '../../../components/ui/button';
import { SheetDialog, SheetDialogContent } from '../../../components/ui/sheet-dialog';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import { DOC_PARTS } from './docParts';
import type { DocPartProps } from './editor/parts';

export const PartSlot: React.FC<{ slot: 'Toolbar' | 'Header' | 'Overlay'; props: DocPartProps }> = ({ slot, props }) =>
  DOC_PARTS.map((part) => {
    const Slot = part[slot];
    return Slot ? <Slot key={part.name} {...props} /> : null;
  });

/** Beside the text on a wide screen; below that a sheet, with the button that opens it. */
export function useRail(props: DocPartProps | null): { button: React.ReactNode; panel: React.ReactNode } {
  const wide = useMediaQuery('(min-width: 1024px)');
  const [open, setOpen] = useState(false);
  const { canAccess } = useAccess();
  const rails = DOC_PARTS.filter(
    (part) => part.Rail && props && (part.hasRail?.(props.snapshot, canAccess) ?? true),
  );
  if (!props || rails.length === 0) return { button: null, panel: null };
  const content = rails.map(({ name, Rail }) => Rail && <Rail key={name} {...props} />);
  if (wide) {
    return {
      button: null,
      panel: (
        <aside aria-label="Side panel" className="w-80 shrink-0 overflow-y-auto border-l border-border">
          {content}
        </aside>
      ),
    };
  }
  return {
    button: (
      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Side panel" onClick={() => setOpen(true)}>
        <PanelRight aria-hidden="true" className="h-4 w-4" />
      </Button>
    ),
    panel: (
      <SheetDialog open={open} onOpenChange={setOpen}>
        <SheetDialogContent title="Side panel" description="What belongs to this document." closeLabel="Close">
          <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>
        </SheetDialogContent>
      </SheetDialog>
    ),
  };
}
