/** A menu at a button or at a point, for context menus, which have no trigger of their own. */
import { Menu } from '@base-ui/react/menu';
import type { ReactNode } from 'react';
import { usePortalContainer } from '../../../../components/ui/portalContainer';

export type MenuAt = Element | { x: number; y: number };

interface PointMenuProps {
  label: string;
  at: MenuAt;
  onClose(): void;
  /** Gives the focus back, or leaves it to whatever the chosen entry opened. */
  returnFocus(): HTMLElement | false;
  children: ReactNode;
}

const anchor = (at: MenuAt) =>
  at instanceof Element ? at : { getBoundingClientRect: () => new DOMRect(at.x, at.y, 0, 0) };

export function PointMenu({ label, at, onClose, returnFocus, children }: PointMenuProps) {
  const container = usePortalContainer();
  return (
    <Menu.Root open onOpenChange={(open) => !open && onClose()} modal={false}>
      <Menu.Portal container={container ?? undefined}>
        <Menu.Positioner anchor={anchor(at)} side="bottom" align="start" collisionPadding={8} className="z-[60]">
          <Menu.Popup
            aria-label={label}
            finalFocus={returnFocus}
            className="max-h-[var(--available-height)] min-w-44 overflow-y-auto rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg outline-none"
          >
            {children}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
