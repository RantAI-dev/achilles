import React from 'react';
import { cn } from '../../lib/cn';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { SheetDialog, SheetDialogContent } from '../ui/sheet-dialog';

const WIDE_QUERY = '(min-width: 1024px)';

interface VersionHistoryFrameProps {
  /** Whose history it is, under the panel's title. */
  subject: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where focus goes on close, when the control that opened the panel is not what had focus. */
  finalFocus?: React.RefObject<HTMLElement | null>;
  /** `wide`: preview and list side by side; otherwise one of them at a time. */
  children: (wide: boolean) => React.ReactNode;
}

/** The dialog, or the sheet on a phone, that a version history opens in. */
export const VersionHistoryFrame: React.FC<VersionHistoryFrameProps> = ({
  subject,
  open,
  onOpenChange,
  finalFocus,
  children,
}) => {
  const wide = useMediaQuery(WIDE_QUERY);
  return (
    <SheetDialog open={open} onOpenChange={onOpenChange}>
      <SheetDialogContent
        title="Version history"
        description={subject}
        closeLabel="Done"
        finalFocus={finalFocus && (() => (finalFocus.current?.isConnected ? finalFocus.current : true))}
        className={cn(
          'flex h-[min(46rem,calc(100dvh-3rem))] flex-col overflow-hidden',
          wide ? 'max-w-5xl' : 'max-w-2xl',
        )}
      >
        {children(wide)}
      </SheetDialogContent>
    </SheetDialog>
  );
};
