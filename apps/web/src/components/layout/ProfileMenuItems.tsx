import React, { useEffect, useState } from 'react';
import { BookOpen, Check, ChevronRight, LogOut, Monitor, Moon, RotateCcw, Sun, UserRoundCog } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useSession } from '../../auth/SessionContext';
import { cn } from '../../lib/cn';
import { isAnyTeamLead } from '../../lib/permissions';
import { orgRoleLabel } from '../../lib/orgRoleLabel';
import { useAchilles } from '../../store/AchillesContext';
import { setThemePreference, useThemePreference } from '../../store/themePreference';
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

/** Sizes for the desktop popover and for the phone drawer, where every row is a 44 px tap target. */
const SIZES = {
  menu: {
    item: 'w-full h-8 flex items-center gap-2.5 rounded-md px-2 text-left text-[13.5px] text-foreground transition-colors duration-100 hover:bg-hover cursor-pointer outline-none focus-visible:bg-hover',
    separator: 'my-1 -mx-1 h-px bg-border',
    groupLabel: 'px-2 pt-1.5 pb-1 text-xs font-medium text-fg-3',
    themeRow: 'h-10 flex items-center justify-between pl-2 pr-1 text-[13.5px]',
    segment: 'inline-flex h-8 gap-0.5 rounded-lg bg-muted p-0.5',
    segmentButton: 'h-7 w-8 rounded-md',
    icon: 'h-3.5 w-3.5',
    itemIcon: 'h-4 w-4',
    presence: 'h-8 text-[13px] rounded-md px-2',
    persona: 'px-2 py-1.5 rounded-md',
  },
  drawer: {
    item: 'w-full h-11 flex items-center gap-3 rounded-xl px-3 text-left text-[15px] text-foreground transition-colors duration-100 active:bg-canvas-hover cursor-pointer outline-none focus-visible:bg-canvas-hover',
    separator: 'my-2 mx-1 h-px bg-border',
    groupLabel: 'px-3 pt-2 pb-1 text-[13px] font-medium text-fg-3',
    themeRow: 'h-12 flex items-center justify-between pl-3 pr-1 text-[15px]',
    segment: 'inline-flex h-10 gap-0.5 rounded-xl bg-muted p-0.5',
    segmentButton: 'h-9 w-11 rounded-[10px]',
    icon: 'h-[18px] w-[18px]',
    itemIcon: 'h-[18px] w-[18px]',
    presence: 'h-11 text-[15px] rounded-xl px-3',
    persona: 'px-3 py-2.5 rounded-xl',
  },
} as const;

/**
 * The profile settings: theme, presence, persona preview, docs, demo reset and sign out. The rail's
 * popover and the phone's side drawer show the same list; `onDone` runs after a choice that ends it.
 */
export const ProfileMenuItems: React.FC<{
  size?: keyof typeof SIZES;
  onDone?: () => void;
  /** Rows that only one surface has, placed after Theme and Presence (the phone's Bottom bar). */
  afterPresence?: React.ReactNode;
}> = ({ size = 'menu', onDone = () => {}, afterPresence }) => {
  const s = SIZES[size];
  const { currentUser, switchCurrentUser, users, teams, resetDemoData, setCurrentUserStatus, darkMode, appMode, setAppMode } =
    useAchilles();
  const { canSwitchPersona, canResetDemo, canSignOut, canAccess } = useAccess();
  const { signOut } = useSession();
  const themePref = useThemePreference(darkMode);
  const [personasOpen, setPersonasOpen] = useState(false);
  // In the drawer this row sits among the menu's own, one stray tap from erasing the workspace.
  const askReset = size === 'drawer';
  const [resetArmed, setResetArmed] = useState(false);
  useEffect(() => {
    if (!resetArmed) return;
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed]);
  const canPresence = canAccess('presence');
  const canDocs = canAccess('docs');

  return (
    <>
      <div className={s.themeRow}>
        <span>Theme</span>
        <div role="group" aria-label="Theme" className={s.segment}>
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
                data-keep-sheet
                onClick={() => setThemePreference(pref)}
                className={`${s.segmentButton} grid place-items-center transition-[background-color,color,box-shadow] duration-150 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  on
                    ? 'bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_1px_var(--border)]'
                    : 'text-fg-2 hover:text-foreground'
                }`}
              >
                <Icon className={s.icon} />
              </button>
              </Tooltip>
            );
          })}
        </div>
      </div>

      {canPresence && (
        <>
          <p className={s.groupLabel}>Presence</p>
          <div className="grid grid-cols-2 gap-0.5 pb-1">
            {(['available', 'in_meeting', 'busy', 'ooo'] as PresenceStatus[]).map((st) => {
              const on = currentUser.status === st;
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={on}
                  data-keep-sheet
                  onClick={() => {
                    setCurrentUserStatus(st);
                    onDone();
                  }}
                  className={`${s.presence} flex items-center justify-between gap-2 transition-colors duration-100 cursor-pointer outline-none focus-visible:bg-hover ${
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

      {afterPresence}

      {(canSwitchPersona || canDocs) && <div className={s.separator} />}

      {canSwitchPersona && (
        <>
          <button
            type="button"
            aria-expanded={personasOpen}
            onClick={() => setPersonasOpen((v) => !v)}
            className={s.item}
          >
            <UserRoundCog className={`${s.itemIcon} text-fg-2 shrink-0`} />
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
                      onDone();
                    }}
                    className={`w-full ${s.persona} flex items-center gap-2 text-left transition-colors duration-100 cursor-pointer outline-none focus-visible:bg-hover ${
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
            onDone();
          }}
          className={s.item}
        >
          <BookOpen className={`${s.itemIcon} text-fg-2 shrink-0`} />
          <span className="flex-1 truncate">Requirements &amp; Architecture</span>
          {appMode === 'docs' && <Check className="h-3.5 w-3.5 text-brand-text shrink-0" />}
        </button>
      )}

      {(canResetDemo || canSignOut) && <div className={s.separator} />}

      {canResetDemo && (
        <button
          type="button"
          data-keep-sheet={askReset && !resetArmed ? true : undefined}
          onClick={() => {
            if (askReset && !resetArmed) {
              setResetArmed(true);
              return;
            }
            resetDemoData();
            onDone();
          }}
          onBlur={() => setResetArmed(false)}
          className={cn(s.item, resetArmed && 'text-badge')}
        >
          <RotateCcw className={`${s.itemIcon} shrink-0 ${resetArmed ? '' : 'text-fg-2'}`} />
          <span aria-live="polite">{resetArmed ? 'Tap again to erase your changes' : 'Reset Demo Data'}</span>
        </button>
      )}

      {canSignOut && (
        <button
          type="button"
          onClick={() => {
            onDone();
            void signOut();
          }}
          className={s.item}
        >
          <LogOut className={`${s.itemIcon} text-fg-2 shrink-0`} />
          <span>Sign out</span>
        </button>
      )}
    </>
  );
};
