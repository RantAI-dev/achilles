import React from 'react';
import { Menu } from '@base-ui/react/menu';
import { Crown, MoreHorizontal, ShieldCheck, ShieldOff, UserMinus } from 'lucide-react';
import { buttonVariants } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import type { GroupMemberAction } from './groupPermissions';

const ITEM: Record<GroupMemberAction, { label: string; icon: React.ReactNode; tone?: 'danger' }> = {
  make_admin: { label: 'Make admin', icon: <ShieldCheck className="h-4 w-4" /> },
  remove_admin: { label: 'Remove admin', icon: <ShieldOff className="h-4 w-4" /> },
  transfer_ownership: { label: 'Transfer ownership', icon: <Crown className="h-4 w-4" /> },
  remove_from_group: { label: 'Remove from group', icon: <UserMinus className="h-4 w-4" />, tone: 'danger' },
};

interface MemberActionsMenuProps {
  memberName: string;
  actions: GroupMemberAction[];
  onAction: (action: GroupMemberAction) => void;
}

/** The "..." menu on a group member row. Renders only the actions the caller may take. */
export const MemberActionsMenu: React.FC<MemberActionsMenuProps> = ({ memberName, actions, onAction }) => {
  return (
    <Menu.Root>
      <Tooltip content="Member options">
        <Menu.Trigger
          aria-label={`Options for ${memberName}`}
          className={buttonVariants({ variant: 'ghost', size: 'iconSm' })}
        >
          <MoreHorizontal className="h-4 w-4" />
        </Menu.Trigger>
      </Tooltip>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50">
          <Menu.Popup className="w-52 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {actions.map((action) => {
              const item = ITEM[action];
              return (
                <Menu.Item
                  key={action}
                  onClick={() => onAction(action)}
                  className={`flex items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium cursor-pointer outline-none ${
                    item.tone === 'danger'
                      ? 'text-rose-600 dark:text-rose-400 data-[highlighted]:bg-rose-500/10'
                      : 'text-foreground data-[highlighted]:bg-accent'
                  }`}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
