import React from 'react';
import { ArrowDown } from 'lucide-react';
import { Button } from '../../components/ui/button';

/** Sits in its own row under the timeline; shown when a message arrives while the view is away (W2-21). */
export const JumpToLatestButton: React.FC<{ onClick: () => void }> = ({ onClick }) => (
  <Button
    type="button"
    variant="outline"
    size="sm"
    className="rounded-full bg-popover shadow-md"
    onClick={onClick}
  >
    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
    <span>Jump to latest</span>
  </Button>
);
