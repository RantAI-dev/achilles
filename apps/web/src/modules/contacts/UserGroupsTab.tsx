import React, { useMemo, useState } from 'react';
import { MessageSquare, UsersRound } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useUserGroupMembers, useUserGroups } from '../../api/queries/useUserGroups';
import { PersonAvatar } from '../../components/profile/PersonAvatar';
import { ProfileCardTrigger } from '../../components/profile/ProfileCardTrigger';
import { Button } from '../../components/ui/button';
import { useAchilles } from '../../store/AchillesContext';
import { chatNav } from '../chat/state/chatNav';

interface UserGroupsTabProps {
  search: string;
}

/** Cross-department user groups from the API. Selecting one lists its active members. */
export const UserGroupsTab: React.FC<UserGroupsTabProps> = ({ search }) => {
  const { data: groups = [] } = useUserGroups();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { data: members = [] } = useUserGroupMembers(selectedId);
  const { canAccess } = useAccess();
  const { setAppMode, setActiveModule } = useAchilles();

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    return groups.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.handle.toLowerCase().includes(q) ||
        g.description.toLowerCase().includes(q)
    );
  }, [groups, search]);

  const selected = groups.find((g) => g.id === selectedId) ?? null;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <UsersRound className="h-4 w-4 text-primary" />
          <h2 className="text-base font-semibold text-foreground">Cross-Department User Groups</h2>
        </div>
        <span className="text-xs font-mono text-muted-foreground tabular-nums">{groups.length} groups</span>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-border bg-card py-12 text-center text-sm text-muted-foreground">
          {groups.length === 0 ? 'No user groups yet.' : `No groups match "${search}".`}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {filtered.map((g) => (
            <button
              key={g.id}
              type="button"
              aria-pressed={g.id === selectedId}
              onClick={() => setSelectedId(g.id === selectedId ? null : g.id)}
              className={`rounded-lg border bg-card p-4 text-left flex flex-col gap-2 transition-[background-color,border-color] duration-150 ease-out cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                g.id === selectedId ? 'border-primary bg-primary/5' : 'border-border hover:bg-accent/40'
              }`}
            >
              <span className="font-mono text-xs font-semibold text-primary">@{g.handle}</span>
              <span className="text-sm font-semibold text-foreground">{g.name}</span>
              <span className="text-xs text-muted-foreground leading-relaxed">{g.description}</span>
              <span className="mt-auto pt-2 text-xs font-mono text-muted-foreground tabular-nums">
                {g.memberCount} {g.memberCount === 1 ? 'member' : 'members'}
              </span>
            </button>
          ))}
        </div>
      )}

      {selected && (
        <section className="rounded-lg border border-border bg-card overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-border">
            <h3 className="text-sm font-semibold text-foreground">{selected.name}</h3>
            {canAccess('chat') && members.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setAppMode('prototype');
                  setActiveModule('chat');
                  chatNav.openGroupDialog(members.map((m) => m.id));
                }}
              >
                <MessageSquare className="h-3.5 w-3.5" />
                Start Group Chat
              </Button>
            )}
          </div>
          <div className="divide-y divide-border">
            {members.map((m) => (
              <div key={m.id} className="px-4 py-3">
                <ProfileCardTrigger userId={m.id} className="flex items-center gap-3 min-w-0 text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <PersonAvatar userId={m.id} name={m.displayName} size="md" />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-foreground truncate">{m.displayName}</span>
                    <span className="block text-xs text-muted-foreground truncate">{m.jobTitle}</span>
                  </span>
                </ProfileCardTrigger>
              </div>
            ))}
            {members.length === 0 && (
              <div className="py-10 text-center text-sm text-muted-foreground">This group has no active members.</div>
            )}
          </div>
        </section>
      )}
    </div>
  );
};
