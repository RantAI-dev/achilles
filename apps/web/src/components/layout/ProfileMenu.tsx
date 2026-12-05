import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, LogOut, RotateCcw } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useSession } from '../../auth/SessionContext';
import { getPersonaRoleBadge, isAnyTeamLead } from '../../lib/permissions';
import { orgRoleLabel } from '../../lib/orgRoleLabel';
import { useAchilles } from '../../store/AchillesContext';
import type { PresenceStatus, Team, UserProfile } from '../../types/achilles';
import { Tooltip } from '../ui/tooltip';
import { STATUS_LABELS, UserAvatar } from '../ui/UserAvatar';

/** Derives the RBAC preview tag and subtitle from the user record itself. */
const getPersonaPresetMeta = (
  user: UserProfile,
  teams: Team[]
): { tag: string; detail: string } => {
  const tag =
    user.orgRole === 'owner' || user.orgRole === 'admin'
      ? orgRoleLabel(user.orgRole)
      : user.orgRole === 'guest'
        ? orgRoleLabel(user.orgRole)
        : isAnyTeamLead(user.id, teams)
          ? 'Team Lead'
          : 'Member';
  const detail = [user.role, user.departmentName].filter(Boolean).join(' · ') || user.email;
  return { tag, detail };
};

export const ProfileMenu: React.FC = () => {
  const {
    currentUser,
    switchCurrentUser,
    users,
    teams,
    resetDemoData,
    setCurrentUserStatus,
  } = useAchilles();
  const { canSwitchPersona, canResetDemo, canSignOut, canAccess } = useAccess();
  const { signOut } = useSession();
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);

  const canPresence = canAccess('presence');
  const personaBadge = getPersonaRoleBadge(currentUser, teams);
  const subtitle =
    [currentUser.role, currentUser.departmentName].filter(Boolean).join(' · ') ||
    currentUser.email;

  const badgeToneClass =
    personaBadge.kind === 'admin'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400 border-emerald-500/25'
      : personaBadge.kind === 'lead'
        ? 'bg-amber-500/12 text-amber-700 dark:text-amber-400 border-amber-500/25'
        : personaBadge.kind === 'guest'
          ? 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30'
          : 'bg-muted text-muted-foreground border-border';

  const tooltipContent = canPresence
    ? `${currentUser.name} · ${personaBadge.label} (${STATUS_LABELS[currentUser.status]})`
    : `${currentUser.name} · ${personaBadge.label}`;

  return (
    <Popover.Root open={statusMenuOpen} onOpenChange={setStatusMenuOpen}>
      <Tooltip content={tooltipContent} side="right">
        <Popover.Trigger
          aria-label="Profile status and RBAC persona switcher"
          className="p-0.5 rounded-full hover:ring-2 hover:ring-primary/30 transition-[transform,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <UserAvatar user={currentUser} size="sm" showPresence={canPresence} />
        </Popover.Trigger>
      </Tooltip>

      <Popover.Portal>
        <Popover.Positioner side="right" align="start" sideOffset={10} className="z-50">
          <Popover.Popup className="w-72 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-2 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            <div className="px-2 py-1.5 border-b border-border mb-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground truncate">{currentUser.name}</p>
                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeToneClass}`}
                >
                  {personaBadge.label}
                </span>
              </div>
              <p className="text-xs text-muted-foreground truncate mt-0.5">{subtitle}</p>
            </div>

            {canPresence && (
              <>
                <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Set Presence
                </p>
                <div className="grid grid-cols-2 gap-1 mb-2">
                  {(['available', 'in_meeting', 'busy', 'ooo'] as PresenceStatus[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => {
                        setCurrentUserStatus(st);
                        setStatusMenuOpen(false);
                      }}
                      className={`flex items-center justify-between rounded-md px-2 py-1.5 text-xs transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                        currentUser.status === st
                          ? 'bg-primary/10 text-primary font-medium'
                          : 'text-foreground hover:bg-accent'
                      }`}
                    >
                      <span className="truncate">{STATUS_LABELS[st]}</span>
                      {currentUser.status === st && (
                        <span className="h-1.5 w-1.5 rounded-full bg-primary shrink-0" />
                      )}
                    </button>
                  ))}
                </div>
              </>
            )}

            {canSwitchPersona && (
              <>
                {canPresence && <div className="my-1.5 border-t border-border" />}

                <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Preview as Role (RBAC Test)
                </p>
                <div className="space-y-0.5">
                  {users.map((persona) => {
                    const active = currentUser.id === persona.id;
                    const meta = getPersonaPresetMeta(persona, teams);
                    return (
                      <button
                        key={persona.id}
                        type="button"
                        onClick={() => {
                          switchCurrentUser(persona.id);
                          setStatusMenuOpen(false);
                        }}
                        className={`w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-[transform,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                          active ? 'bg-primary/10' : 'hover:bg-accent'
                        }`}
                      >
                        <UserAvatar user={persona} size="xs" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`text-xs font-medium truncate ${
                                active ? 'text-primary' : 'text-foreground'
                              }`}
                            >
                              {persona.name}
                            </span>
                            <span className="text-[10px] font-medium text-muted-foreground shrink-0">
                              · {meta.tag}
                            </span>
                          </div>
                          <p className="text-[10px] text-muted-foreground truncate">{meta.detail}</p>
                        </div>
                        {active && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {canResetDemo && (
              <>
                {(canPresence || canSwitchPersona) && (
                  <div className="my-1.5 border-t border-border" />
                )}

                <button
                  type="button"
                  onClick={() => {
                    resetDemoData();
                    setStatusMenuOpen(false);
                  }}
                  className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                  <span>Reset Demo Data</span>
                </button>
              </>
            )}

            {canSignOut && (
              <>
                {(canPresence || canSwitchPersona || canResetDemo) && (
                  <div className="my-1.5 border-t border-border" />
                )}

                <button
                  type="button"
                  onClick={() => {
                    setStatusMenuOpen(false);
                    void signOut();
                  }}
                  className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
                >
                  <LogOut className="h-3.5 w-3.5 shrink-0" />
                  <span>Sign out</span>
                </button>
              </>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
