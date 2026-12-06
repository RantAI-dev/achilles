import React from 'react';
import { ArrowDown } from 'lucide-react';
import { Button } from '../../components/ui/button';

/** Floats over the timeline's bottom edge; shown when a message arrives while the view is away (W2-21). The scroller reserves room for it, so it never covers a message row (W2-24). */
export const JumpToLatestButton: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="pointer-events-auto rounded-full bg-popover shadow-md"
      onClick={onClick}
    >
      <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
      <span>Jump to latest</span>
    </Button>
  </div>
);
