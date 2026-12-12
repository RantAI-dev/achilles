import React from 'react';
import { Plus } from 'lucide-react';
import { Tooltip } from '../ui/tooltip';

/** The small "+" beside a sidebar section title. */
export const SidebarSectionAddButton: React.FC<{
  tooltip: string;
  ariaLabel?: string;
  onClick: () => void;
  /** It opens a form inside the sidebar, so the phone's drawer has to stay open around it. */
  opensInline?: boolean;
}> = ({ tooltip, ariaLabel, onClick, opensInline = false }) => (
  <Tooltip content={tooltip}>
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel ?? tooltip}
      data-keep-sheet={opensInline || undefined}
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-sidebar-accent transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer shrink-0"
    >
      <Plus className="h-3.5 w-3.5" />
    </button>
  </Tooltip>
);
