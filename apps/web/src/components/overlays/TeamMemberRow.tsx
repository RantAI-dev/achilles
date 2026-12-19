import React from 'react';
import { Check } from 'lucide-react';
import type { UserProfile } from '../../types/achilles';
import { UserAvatar } from '../ui/UserAvatar';

interface TeamMemberRowProps {
  user: UserProfile;
  isLead: boolean;
  selected: boolean;
  disabled: boolean;
  showPresence: boolean;
  onToggle: (userId: string) => void;
}

/** One toggleable member row in the Manage Team checklist. */
export const TeamMemberRow: React.FC<TeamMemberRowProps> = ({
  user,
  isLead,
  selected,
  disabled,
  showPresence,
  onToggle,
}) => {
  const subtitle = [user.role, user.departmentName].filter(Boolean).join(' · ') || user.email;
  return (
    <button
      type="button"
      onClick={() => onToggle(user.id)}
      disabled={disabled}
      className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
        isLead
          ? 'bg-primary/[0.06] cursor-default'
          : selected
            ? 'bg-primary/[0.05] hover:bg-primary/[0.09] active:scale-[0.99] cursor-pointer'
            : 'hover:bg-muted/50 active:scale-[0.99] cursor-pointer'
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <UserAvatar user={user} size="sm" showPresence={showPresence} />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium text-foreground truncate">{user.name}</span>
            {isLead && (
              <span className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary shrink-0">
                Lead
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground truncate">{subtitle}</p>
        </div>
      </div>

      <span
        aria-hidden="true"
        className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
          selected
            ? 'bg-primary border-primary text-primary-foreground'
            : 'border-input bg-background'
        } ${isLead ? 'opacity-80' : ''}`}
      >
        {selected && <Check className="h-3 w-3" />}
      </span>
    </button>
  );
};
