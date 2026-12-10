import React, { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { BookOpen, Check, ChevronRight, LogOut, Monitor, Moon, RotateCcw, Sun, UserRoundCog } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useSession } from '../../auth/SessionContext';
import { getPersonaRoleBadge, isAnyTeamLead } from '../../lib/permissions';
import { orgRoleLabel } from '../../lib/orgRoleLabel';
import { useAchilles } from '../../store/AchillesContext';
import { setThemePreference, useThemePreference } from '../../store/themePreference';
import type { PresenceStatus, Team, UserProfile } from '../../types/achilles';
import { usePortalContainer } from '../ui/portalContainer';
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

const ITEM =
  'w-full h-8 flex items-center gap-2.5 rounded-md px-2 text-left text-[13.5px] text-foreground transition-colors duration-100 hover:bg-hover cursor-pointer outline-none focus-visible:bg-hover';
const SEPARATOR = 'my-1 -mx-1 h-px bg-border';
const GROUP_LABEL = 'px-2 pt-1.5 pb-1 text-xs font-medium text-fg-3';

/** The one profile entry: the avatar at the bottom of the rail. Theme, presence, persona preview, docs and sign out live here. */
/** `drawer` is the phone's side drawer: a row with the name, and the menu drops below it. */
export const ProfileMenu: React.FC<{ variant?: 'rail' | 'drawer' }> = ({ variant = 'rail' }) => {
  const drawer = variant === 'drawer';
  const container = usePortalContainer();
  const {
    currentUser,
    switchCurrentUser,
    users,
    teams,
    resetDemoData,
    setCurrentUserStatus,
    darkMode,
    appMode,
    setAppMode,
  } = useAchilles();
  const { canSwitchPersona, canResetDemo, canSignOut, canAccess } = useAccess();
  const { signOut } = useSession();
  const themePref = useThemePreference(darkMode);
  const [open, setOpen] = useState(false);
  const [personasOpen, setPersonasOpen] = useState(false);

  const canPresence = canAccess('presence');
  const canDocs = canAccess('docs');
  const personaBadge = getPersonaRoleBadge(currentUser, teams);
  const subtitle =
    [currentUser.role, currentUser.departmentName].filter(Boolean).join(' · ') ||
    currentUser.email;

  const tooltipContent = canPresence
    ? `${currentUser.name} · ${STATUS_LABELS[currentUser.status]}`
    : currentUser.name;

  const close = () => {
    setOpen(false);
    setPersonasOpen(false);
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setPersonasOpen(false);
      }}
    >
      {drawer ? (
        <Popover.Trigger
          aria-label="Profile, theme and persona switcher"
          className="min-w-0 flex-1 h-14 flex items-center gap-2.5 rounded-xl px-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.98] active:bg-canvas-hover data-[popup-open]:bg-canvas-hover cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <UserAvatar user={currentUser} size="md" showPresence={canPresence} className="[&>span]:ring-sidebar" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold text-foreground">{currentUser.name}</span>
            <span className="block truncate text-[13px] text-fg-3">{subtitle}</span>
          </span>
          <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-fg-3" />
        </Popover.Trigger>
      ) : (
        <Tooltip content={tooltipContent} side="right" sideOffset={4} disabled={open}>
          <Popover.Trigger
            aria-label="Profile, theme and persona switcher"
            className="mt-1.5 h-10 w-10 shrink-0 grid place-items-center rounded-full transition-[box-shadow,transform] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] hover:shadow-[0_0_0_3px_var(--rail-on)] data-[popup-open]:shadow-[0_0_0_3px_var(--rail-on)] active:scale-[0.96] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UserAvatar
              user={currentUser}
              size="sm"
              showPresence={canPresence}
              className="[&>div:first-child]:h-8 [&>div:first-child]:w-8 [&>div:first-child]:text-xs [&>span]:ring-canvas"
            />
          </Popover.Trigger>
        </Tooltip>
      )}

      <Popover.Portal container={container ?? undefined}>
        <Popover.Positioner side={drawer ? 'bottom' : 'top'} align="start" sideOffset={8} alignOffset={4} collisionPadding={8} className="z-50">
          <Popover.Popup className="w-[288px] max-h-[calc(100vh-72px)] overflow-y-auto rounded-[10px] bg-popover text-popover-foreground p-1 outline-none shadow-[0_0_0_1px_var(--border),0_16px_40px_-12px_rgb(16_24_40/0.28),0_2px_6px_-2px_rgb(16_24_40/0.08)] origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.97]">
            <div className="flex items-center gap-2.5 p-2">
              <UserAvatar user={currentUser} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                  <p className="text-sm font-semibold text-foreground truncate">{currentUser.name}</p>
                  <span className="shrink-0 h-5 inline-flex items-center rounded-full bg-muted px-2 text-[11px] font-medium text-fg-2">
                    {personaBadge.label}
                  </span>
                </div>
                <p className="text-[12.5px] text-fg-3 truncate">{subtitle}</p>
              </div>
            </div>

            <div className={SEPARATOR} />

            <div className="h-10 flex items-center justify-between pl-2 pr-1 text-[13.5px]">
              <span>Theme</span>
              <div role="group" aria-label="Theme" className="inline-flex h-8 gap-0.5 rounded-lg bg-muted p-0.5">
                {(
                  [
                    { pref: 'light', label: 'Light', Icon: Sun },
                    { pref: 'dark', label: 'Dark', Icon: Moon },
                    { pref: 'system', label: 'Match system', Icon: Monitor },
                  ] as const
                ).map(({ pref, label, Icon }) => {
                  const on = themePref === pref;
                  return (
                    <Tooltip key={pref} content={label} side="bottom">
                    <button
                      type="button"
                      aria-label={label}
                      aria-pressed={on}
                      onClick={() => setThemePreference(pref)}
                      className={`h-7 w-8 grid place-items-center rounded-md transition-[background-color,color,box-shadow] duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        on
                          ? 'bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_1px_var(--border)]'
                          : 'text-fg-2 hover:text-foreground'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>

            {canPresence && (
              <>
                <p className={GROUP_LABEL}>Presence</p>
                <div className="grid grid-cols-2 gap-0.5 pb-1">
                  {(['available', 'in_meeting', 'busy', 'ooo'] as PresenceStatus[]).map((st) => {
                    const on = currentUser.status === st;
                    return (
                      <button
                        key={st}
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          setCurrentUserStatus(st);
                          close();
                        }}
                        className={`h-8 flex items-center justify-between gap-2 rounded-md px-2 text-[13px] transition-colors duration-100 cursor-pointer outline-none focus-visible:bg-hover ${
                          on ? 'bg-brand-soft text-brand-text font-medium' : 'text-foreground hover:bg-hover'
                        }`}
                      >
                        <span className="truncate">{STATUS_LABELS[st]}</span>
                        {on && <Check className="h-3.5 w-3.5 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {(canSwitchPersona || canDocs) && <div className={SEPARATOR} />}

            {canSwitchPersona && (
              <>
                <button
                  type="button"
                  aria-expanded={personasOpen}
                  onClick={() => setPersonasOpen((v) => !v)}
                  className={ITEM}
                >
                  <UserRoundCog className="h-4 w-4 text-fg-2 shrink-0" />
                  <span className="flex-1 truncate">Switch persona</span>
                  <span className="text-xs text-fg-3 shrink-0">{getPersonaPresetMeta(currentUser, teams).tag}</span>
                  <ChevronRight
                    className={`h-3.5 w-3.5 text-fg-3 shrink-0 transition-transform duration-150 ${personasOpen ? 'rotate-90' : ''}`}
                  />
                </button>
                {personasOpen && (
                  <div className="pb-1 pl-2">
                    {users.map((persona) => {
                      const active = currentUser.id === persona.id;
                      const meta = getPersonaPresetMeta(persona, teams);
                      return (
                        <button
                          key={persona.id}
                          type="button"
                          onClick={() => {
                            switchCurrentUser(persona.id);
                            close();
                          }}
                          className={`w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-100 cursor-pointer outline-none focus-visible:bg-hover ${
                            active ? 'bg-brand-soft' : 'hover:bg-hover'
                          }`}
                        >
                          <UserAvatar user={persona} size="xs" />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={`text-[13px] font-medium truncate ${
                                  active ? 'text-brand-text' : 'text-foreground'
                                }`}
                              >
                                {persona.name}
                              </span>
                              <span className="text-[11px] text-fg-3 shrink-0">· {meta.tag}</span>
                            </div>
                            <p className="text-[11px] text-fg-3 truncate">{meta.detail}</p>
                          </div>
                          {active && <Check className="h-3.5 w-3.5 text-brand-text shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {canDocs && (
              <button
                type="button"
                aria-pressed={appMode === 'docs'}
                onClick={() => {
                  setAppMode('docs');
                  close();
                }}
                className={ITEM}
              >
                <BookOpen className="h-4 w-4 text-fg-2 shrink-0" />
                <span className="flex-1 truncate">Requirements &amp; Architecture</span>
                {appMode === 'docs' && <Check className="h-3.5 w-3.5 text-brand-text shrink-0" />}
              </button>
            )}

            {(canResetDemo || canSignOut) && <div className={SEPARATOR} />}

            {canResetDemo && (
              <button
                type="button"
                onClick={() => {
                  resetDemoData();
                  close();
                }}
                className={ITEM}
              >
                <RotateCcw className="h-4 w-4 text-fg-2 shrink-0" />
                <span>Reset Demo Data</span>
              </button>
            )}

            {canSignOut && (
              <button
                type="button"
                onClick={() => {
                  close();
                  void signOut();
                }}
                className={ITEM}
              >
                <LogOut className="h-4 w-4 text-fg-2 shrink-0" />
                <span>Sign out</span>
              </button>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};
