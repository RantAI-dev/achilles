// Where the panel is: beside the slide on a wide screen, a sheet below that.
import { SheetDialog, SheetDialogContent } from '../../../../components/ui/sheet-dialog';
import { CommentsPanel, type PanelProps } from './CommentsPanel';

interface Props extends PanelProps {
  wide: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes when the sheet closes. */
  back: () => HTMLElement | null;
}

export function CommentsSide({ wide, open, onOpenChange, back, ...panel }: Props) {
  if (wide) {
    return (
      <aside aria-label="Side panel" className="w-80 shrink-0 overflow-y-auto border-l border-border">
        <CommentsPanel {...panel} />
      </aside>
    );
  }
  return (
    <SheetDialog open={open} onOpenChange={onOpenChange}>
      <SheetDialogContent title="Side panel" description="The comments of this deck." closeLabel="Close" finalFocus={back}>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <CommentsPanel {...panel} />
        </div>
      </SheetDialogContent>
    </SheetDialog>
  );
}
