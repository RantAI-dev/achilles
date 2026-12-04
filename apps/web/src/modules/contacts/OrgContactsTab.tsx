import React from 'react';
import { Users } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import type { UserProfile } from '../../types/achilles';
import { ContactMemberRow } from './ContactMemberRow';

interface OrgContactsTabProps {
  isGuest: boolean;
  /** The people this list shows: every internal member, or only a guest's shared collaborators. */
  members: UserProfile[];
  search: string;
}

/** The flat contact list, used by guests and by callers without the departments capability. */
export const OrgContactsTab: React.FC<OrgContactsTabProps> = ({ isGuest, members, search }) => {
  const { getUserById } = useAchilles();

  return (
    <>
      {isGuest && (
        <div className="rounded-lg border border-border bg-card p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-md bg-amber-500/10 border border-amber-500/25 flex items-center justify-center">
              <Users className="h-5 w-5 text-amber-600 dark:text-amber-400" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-foreground">Shared Project Collaborators</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Only workspace members who share a channel, project, or Space with you are visible here.
              </p>
            </div>
          </div>
          <span className="rounded-md bg-amber-500/10 border border-amber-500/25 px-2.5 py-1 text-xs font-medium text-amber-700 dark:text-amber-300">
            External Guest Scope
          </span>
        </div>
      )}

      <div className="rounded-lg border border-border bg-card overflow-hidden">
        <div className="divide-y divide-border">
          {members.map((member) => {
            const mgr = !isGuest && member.managerId ? getUserById(member.managerId) : null;
            return (
              <ContactMemberRow
                key={member.id}
                userId={member.id}
                name={member.name}
                email={member.email}
                title={member.role}
                departmentName={!isGuest ? member.departmentName : undefined}
                status={member.status}
                scheduleText={[member.workingHours, member.timezone].filter(Boolean).join(' · ')}
                managerName={mgr?.name}
                isGuest={isGuest}
              />
            );
          })}

          {members.length === 0 && (
            <div className="py-10 text-center text-sm text-muted-foreground">
              No contacts match &ldquo;{search}&rdquo;.
            </div>
          )}
        </div>
      </div>
    </>
  );
};
