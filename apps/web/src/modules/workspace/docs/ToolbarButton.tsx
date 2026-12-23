import type { LucideIcon } from 'lucide-react';
import React from 'react';
import { Button } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import { cn } from '../../../lib/cn';

export const TOOLBAR_BUTTON =
  'h-8 shrink-0 aria-pressed:bg-accent aria-pressed:text-accent-foreground aria-disabled:cursor-default aria-disabled:opacity-40';

type ToolbarButtonProps = Omit<React.ComponentProps<typeof Button>, 'children'> & {
  label: string;
  icon: LucideIcon;
};

/** An icon button. `aria-disabled` rather than `disabled`, so the focus on it is not thrown away. */
export const ToolbarButton = React.forwardRef<HTMLButtonElement, ToolbarButtonProps>(
  ({ label, icon: Icon, className, ...props }, ref) => (
    <Button ref={ref} variant="ghost" size="icon" aria-label={label} className={cn(TOOLBAR_BUTTON, 'w-8', className)} {...props}>
      <Icon aria-hidden="true" className="h-4 w-4" />
    </Button>
  ),
);
ToolbarButton.displayName = 'ToolbarButton';

export const ToolbarTip: React.FC<{ label: string; shortcut?: string; children: React.ReactElement }> = ({
  label,
  shortcut,
  children,
}) => (
  <Tooltip content={label} shortcut={shortcut}>
    {children}
  </Tooltip>
);
