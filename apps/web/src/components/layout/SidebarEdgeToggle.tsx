import React from 'react';
import { Tooltip } from '../ui/tooltip';
import { useModuleMenu } from './useModuleMenu';

/**
 * The module menu's right edge as a click target: a click hides or shows the menu, like the rail
 * mark. It stays at the panel's left edge while the menu is hidden, so the menu can come back.
 * Pointer only: keyboard and screen-reader users have the mark, so this copy is hidden from them.
 */
export const SidebarEdgeToggle: React.FC = () => {
  const menu = useModuleMenu();
  if (!menu.hasMenu) return null;
  return (
    <div className="relative w-0 shrink-0 max-md:hidden">
      <Tooltip content={menu.label} side="right" sideOffset={6}>
        <button
          type="button"
          onClick={menu.toggle}
          tabIndex={-1}
          aria-hidden="true"
          className={`group absolute inset-y-0 z-10 w-2 cursor-pointer outline-none ${menu.open ? '-left-1' : 'left-0'}`}
        >
          <span
            aria-hidden="true"
            className={`absolute top-4 bottom-4 w-[3px] rounded-full bg-transparent transition-colors duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] group-hover:bg-brand motion-reduce:transition-none ${
              menu.open ? 'left-[2.5px]' : 'left-0.5'
            }`}
          />
        </button>
      </Tooltip>
    </div>
  );
};
