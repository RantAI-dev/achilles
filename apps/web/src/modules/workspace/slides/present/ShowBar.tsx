/* The small bar at the lower left of a running show. */
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '../../../../components/ui/button';
import { cn } from '../../../../lib/cn';

interface Props {
  shown: boolean;
  /** Of the slide, from 1; 0 on the page after the last one. */
  number: number;
  total: number;
  onBack: () => void;
  onNext: () => void;
  onEnd: () => void;
  /** More buttons, before the one that ends. */
  children?: ReactNode;
  onFocus: () => void;
}

export function ShowBar({ shown, number, total, onBack, onNext, onEnd, children, onFocus }: Props) {
  return (
    <div
      data-controls
      data-shown={shown}
      role="toolbar"
      aria-label="Presentation"
      onFocus={onFocus}
      // A press would leave the focus on the button, and Space would then repeat it instead of going on.
      onPointerDown={(event) => event.preventDefault()}
      className={cn(
        'absolute bottom-3 left-3 flex items-center gap-1 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md transition-opacity motion-reduce:transition-none',
        !shown && 'pointer-events-none opacity-0',
      )}
    >
      <Button variant="ghost" size="iconSm" aria-label="Previous slide" title="Previous slide" onClick={onBack}>
        <ChevronLeft className="size-4" />
      </Button>
      <span className="px-1 text-xs tabular-nums">{number ? `${number} / ${total}` : 'End'}</span>
      <Button variant="ghost" size="iconSm" aria-label="Next slide" title="Next slide" onClick={onNext}>
        <ChevronRight className="size-4" />
      </Button>
      {children}
      <Button variant="ghost" size="iconSm" aria-label="End presenting" title="End presenting" onClick={onEnd}>
        <X className="size-4" />
      </Button>
    </div>
  );
}
