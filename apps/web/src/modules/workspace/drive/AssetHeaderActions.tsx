import React, { useRef } from 'react';
import { FolderInput, FolderKanban, History, MoreHorizontal, Trash2, Upload } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { Tooltip } from '../../../components/ui/tooltip';
import { useMediaQuery } from '../../../lib/useMediaQuery';

/** Tailwind's `max-lg`: from 768 px the sidebar leaves the header too little room for every button. */
const NARROW_QUERY = '(width < 64rem)';

const ICONS = { history: History, upload: Upload, link: FolderKanban, move: FolderInput, trash: Trash2 };

export interface HeaderAction {
  icon: keyof typeof ICONS;
  label: string;
  /** `from` is the control the person used, for a panel that gives focus back to it. */
  run: (from: HTMLElement) => void;
}

/**
 * The open file's icon actions: a button each, or one "More actions" menu where they would crowd the
 * title out. `children` (Star) stays a button, before the action that trashes the file.
 */
export const AssetHeaderActions: React.FC<{ actions: HeaderAction[]; children?: React.ReactNode }> = ({
  actions,
  children,
}) => {
  const narrow = useMediaQuery(NARROW_QUERY);
  const trigger = useRef<HTMLButtonElement>(null);

  if (narrow) {
    return (
      <>
        {actions.length > 0 && (
          <MenuRoot>
            <MenuTrigger
              render={
                <Button ref={trigger} variant="outline" size="icon" aria-label="More actions">
                  <MoreHorizontal className="h-4 w-4 text-muted-foreground" />
                </Button>
              }
            />
            <MenuContent side="bottom" align="end">
              {actions.map(({ icon, label, run }) => {
                const Icon = ICONS[icon];
                return (
                  <MenuItem key={icon} className="min-h-10" onClick={() => run(trigger.current!)}>
                    <Icon className="h-4 w-4 text-muted-foreground" />
                    {label}
                  </MenuItem>
                );
              })}
            </MenuContent>
          </MenuRoot>
        )}
        {children}
      </>
    );
  }

  const button = ({ icon, label, run }: HeaderAction) => {
    const Icon = ICONS[icon];
    return (
      <Tooltip key={icon} content={label}>
        <Button variant="outline" size="icon" onClick={(event) => run(event.currentTarget)} aria-label={label}>
          <Icon className="h-4 w-4 text-muted-foreground" />
        </Button>
      </Tooltip>
    );
  };
  return (
    <>
      {actions.filter((action) => action.icon !== 'trash').map(button)}
      {children}
      {actions.filter((action) => action.icon === 'trash').map(button)}
    </>
  );
};
