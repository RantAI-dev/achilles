import React, { useMemo } from 'react';
import { Check, Search } from 'lucide-react';
import type { UserProfile } from '../../types/achilles';
import { UserAvatar } from '../ui/UserAvatar';

interface TeamMemberPickerProps {
  candidates: UserProfile[];
  leadId: string;
  selectedIds: string[];
  search: string;
  onSearchChange: (value: string) => void;
  onToggle: (userId: string) => void;
  pending: boolean;
  canPresence: boolean;
}

/** The searchable member checklist of ManageTeamDialog: directory candidates plus invited team members. */
export const TeamMemberPicker: React.FC<TeamMemberPickerProps> = ({
  candidates,
  leadId,
  selectedIds,
  search,
  onSearchChange,
  onToggle,
  pending,
  canPresence,
}) => {
  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [candidates, search]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-foreground">Team Members</span>
        <span className="text-xs font-mono text-muted-foreground tabular-nums">
          {pending ? 'Loading members...' : `${selectedIds.length} / ${candidates.length} selected`}
        </span>
      </div>

      <div className="relative">
        <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="Filter organization members..."
          className="w-full h-8 rounded-md border border-input bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
        />
      </div>

      <div className="max-h-44 overflow-y-auto rounded-md border border-border divide-y divide-border">
        {filteredUsers.length === 0 ? (
          <p className="py-5 text-center text-xs text-muted-foreground">
            No members match &ldquo;{search}&rdquo;.
          </p>
        ) : (
          filteredUsers.map((u) => {
            const isLead = u.id === leadId;
            const selected = isLead || selectedIds.includes(u.id);
            const subtitle = [u.role, u.departmentName].filter(Boolean).join(' · ') || u.email;
            return (
              <button
                key={u.id}
                type="button"
                onClick={() => onToggle(u.id)}
                disabled={isLead || pending}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                  isLead
                    ? 'bg-primary/[0.06] cursor-default'
                    : selected
                      ? 'bg-primary/[0.05] hover:bg-primary/[0.09] active:scale-[0.99] cursor-pointer'
                      : 'hover:bg-muted/50 active:scale-[0.99] cursor-pointer'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <UserAvatar user={u} size="sm" showPresence={canPresence} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground truncate">{u.name}</span>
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
                    selected ? 'bg-primary border-primary text-primary-foreground' : 'border-input bg-background'
                  } ${isLead ? 'opacity-80' : ''}`}
                >
                  {selected && <Check className="h-3 w-3" />}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
