import React, { useMemo } from 'react';
import { Search } from 'lucide-react';
import type { UserProfile } from '../../types/achilles';
import { TeamMemberRow } from './TeamMemberRow';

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
            return (
              <TeamMemberRow
                key={u.id}
                user={u}
                isLead={isLead}
                selected={selected}
                disabled={isLead || pending}
                showPresence={canPresence}
                onToggle={onToggle}
              />
            );
          })
        )}
      </div>
    </div>
  );
};
