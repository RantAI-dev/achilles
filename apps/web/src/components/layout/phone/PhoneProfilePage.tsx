import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, ChevronRight, PanelBottom, RotateCcw, UserRoundCog } from 'lucide-react';
import { useAccess } from '../../../api/AccessProvider';
import { useSession } from '../../../auth/SessionContext';
import { toneClass, type CalendarTone } from '../../../lib/calendarTone';
import { cn } from '../../../lib/cn';
import { useAchilles } from '../../../store/AchillesContext';
import { setThemePreference, useThemePreference, type ThemePreference } from '../../../store/themePreference';
import type { PresenceStatus } from '../../../types/achilles';
import { STATUS_DOT, STATUS_LABELS, UserAvatar } from '../../ui/UserAvatar';
import { getPersonaPresetMeta } from '../ProfileMenuItems';
import type { BarItem } from '../railPrefs';
import { PhoneBarSettings } from './PhoneBarSettings';
import { PhonePage } from './PhonePage';
import { UnreadCount } from './PhoneBarPill';
import { useHiddenUnread, useMyPhoneBar } from './useMyPhoneBar';

const CARD = 'overflow-hidden rounded-2xl bg-background shadow-[0_0_0_1px_var(--border)]';
const LABEL = 'mx-1 mt-6 mb-2 text-[13px] font-medium text-fg-3';
/** A hairline between rows that starts under the text, iOS style, so the icon tiles read as one column. */
const ROW =
  'relative flex min-h-[50px] w-full items-center gap-3 px-3.5 text-left text-[15px] text-foreground outline-none transition-colors duration-150 active:bg-canvas-hover focus-visible:bg-canvas-hover cursor-pointer [&+&]:before:absolute [&+&]:before:inset-x-0 [&+&]:before:left-[54px] [&+&]:before:top-0 [&+&]:before:border-t [&+&]:before:border-border';

const Tile: React.FC<{ tone: CalendarTone; Icon: React.ComponentType<{ className?: string }> }> = ({ tone, Icon }) => (
  <span className={cn(toneClass(tone), 'grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-[var(--ce-bg)] text-[var(--ce-text)]')}>
    <Icon className="h-4 w-4" />
  </span>
);

/** Each choice is drawn as a small phone screen in that theme, so the pick is seen, not read. */
const ThemePreview: React.FC<{ pref: ThemePreference }> = ({ pref }) => {
  const half = pref === 'system';
  const side = (dark: boolean) => (dark ? 'bg-[var(--pv-dark-ink)]' : 'bg-[var(--pv-light-ink)]');
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative block aspect-[0.78] w-full overflow-hidden rounded-[14px]',
        pref === 'light' && 'bg-[var(--pv-light)]',
        pref === 'dark' && 'bg-[var(--pv-dark)]',
        half && 'bg-[linear-gradient(90deg,var(--pv-light)_50%,var(--pv-dark)_50%)]'
      )}
    >
      <i className={cn('absolute top-[12%] left-[12%] h-[7%] w-[40%] rounded', side(pref === 'dark'))} />
      <i className={cn('absolute top-[26%] left-[12%] h-[18%] w-[76%] rounded-md', side(pref === 'dark'))} />
      <i className={cn('absolute top-[50%] left-[12%] h-[18%] w-[76%] rounded-md', side(pref === 'dark'))} />
      {half && <i className={cn('absolute top-[12%] right-[12%] h-[7%] w-[28%] rounded', side(true))} />}
      <u
        className={cn(
          'absolute inset-x-[14%] bottom-[8%] h-[11%] rounded-full',
          pref === 'light' && 'bg-[var(--pv-light)] shadow-[0_0_0_1px_var(--pv-light-line)]',
          pref === 'dark' && 'bg-[var(--pv-dark-bar)]',
          half && 'bg-[linear-gradient(90deg,var(--pv-light)_50%,var(--pv-dark-bar)_50%)] shadow-[0_0_0_1px_var(--pv-light-line)]'
        )}
      />
    </span>
  );
};

const THEMES: { pref: ThemePreference; label: string }[] = [
  { pref: 'light', label: 'Light' },
  { pref: 'dark', label: 'Dark' },
  { pref: 'system', label: 'System' },
];

/**
 * "You": the page behind your name at the top of the phone's side drawer. Status, theme and the
 * rest of the settings the rail's avatar menu holds on desktop, laid out for touch, so the drawer
 * itself stays the app's menu. Status and theme apply in place; a choice that leaves (docs,
 * persona, reset, sign out) closes the page and the drawer through `onDone`.
 */
export const PhoneProfilePage: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
  onOpenEntry: (id: BarItem) => void;
  openerRef: React.RefObject<HTMLElement | null>;
}> = ({ open, onOpenChange, onDone, onOpenEntry, openerRef }) => {
  const { currentUser, users, teams, switchCurrentUser, resetDemoData, setCurrentUserStatus, darkMode, appMode, setAppMode } =
    useAchilles();
  const { canSwitchPersona, canResetDemo, canSignOut, canAccess } = useAccess();
  const { signOut } = useSession();
  const themePref = useThemePreference(darkMode);
  const barApps = useMyPhoneBar().tabs.filter((id) => id !== 'search').length;
  const hiddenUnread = useHiddenUnread();
  const barRowRef = useRef<HTMLButtonElement>(null);
  const [barPageOpen, setBarPageOpen] = useState(false);
  const [personasOpen, setPersonasOpen] = useState(false);
  // Bottom bar lives over this page: whatever closes this one closes it too.
  useEffect(() => {
    if (!open) setBarPageOpen(false);
  }, [open]);
  // Reset has no undo, so the first tap only asks; the question goes away by itself.
  const [resetArmed, setResetArmed] = useState(false);
  useEffect(() => {
    if (!resetArmed) return;
    const timer = window.setTimeout(() => setResetArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [resetArmed]);
  const canPresence = canAccess('presence');
  const canDocs = canAccess('docs');
  const persona = getPersonaPresetMeta(currentUser, teams);

  return (
    <PhonePage
      open={open}
      onOpenChange={onOpenChange}
      back="Menu"
      title="You"
      titleHidden
      description="Your status, theme and settings"
      openerRef={openerRef}
    >
      <div className="flex flex-col items-center pt-1 pb-1 text-center">
        <UserAvatar
          user={currentUser}
          size="lg"
          showPresence={canPresence}
          className="[&>div]:h-[72px] [&>div]:w-[72px] [&>div]:text-2xl [&>span]:right-0.5 [&>span]:bottom-0.5 [&>span]:h-[18px] [&>span]:w-[18px] [&>span]:ring-[3px] [&>span]:ring-sidebar [&>span]:transition-colors [&>span]:duration-200"
        />
        <p className="mt-2.5 max-w-full truncate text-[20px] font-semibold tracking-tight text-foreground">{currentUser.name}</p>
        <p className="max-w-full truncate text-[13.5px] text-fg-3">{persona.detail}</p>
      </div>

      {canPresence && (
        <>
          <p className={LABEL}>Status</p>
          <div role="group" aria-label="Status" className={CARD}>
            {(['available', 'in_meeting', 'busy', 'ooo'] as PresenceStatus[]).map((st) => {
              const on = currentUser.status === st;
              return (
                <button key={st} type="button" aria-pressed={on} onClick={() => setCurrentUserStatus(st)} className={ROW}>
                  <span className="grid w-7 shrink-0 place-items-center">
                    <span className={cn('h-2.5 w-2.5 rounded-full', STATUS_DOT[st])} />
                  </span>
                  <span className={cn('flex-1', on && 'font-medium')}>{STATUS_LABELS[st]}</span>
                  <Check
                    aria-hidden="true"
                    className={cn(
                      'h-[18px] w-[18px] text-brand-text transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none',
                      on ? 'opacity-100' : 'scale-50 opacity-0'
                    )}
                  />
                </button>
              );
            })}
          </div>
        </>
      )}

      <p className={LABEL}>Appearance</p>
      <div role="group" aria-label="Theme" className="grid grid-cols-3 gap-2.5">
        {THEMES.map(({ pref, label }) => {
          const on = themePref === pref;
          return (
            <button
              key={pref}
              type="button"
              aria-pressed={on}
              onClick={() => setThemePreference(pref)}
              className={cn(
                'group flex flex-col items-center gap-2 rounded-[16px] text-[13.5px] outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring',
                on ? 'font-medium text-foreground' : 'text-fg-2'
              )}
            >
              <span
                className={cn(
                  'block w-full rounded-[14px] transition-[box-shadow,transform] duration-200 ease-out group-active:scale-[0.97] motion-reduce:transition-none',
                  on ? 'shadow-[0_0_0_2px_var(--primary)]' : 'shadow-[0_0_0_1px_var(--border)]'
                )}
              >
                <ThemePreview pref={pref} />
              </span>
              {label}
            </button>
          );
        })}
      </div>

      <p className={LABEL}>App</p>
      <div className={CARD}>
        <button ref={barRowRef} type="button" aria-haspopup="dialog" onClick={() => setBarPageOpen(true)} className={ROW}>
          <Tile tone="blue" Icon={PanelBottom} />
          <span className="flex-1">Bottom bar</span>
          <UnreadCount count={hiddenUnread} label="unread in hidden apps" />
          <span className="text-[14px] tabular-nums text-fg-3">{barApps === 1 ? '1 app' : `${barApps} apps`}</span>
          <ChevronRight aria-hidden="true" className="h-[18px] w-[18px] text-fg-3" />
        </button>
      </div>

      {(canSwitchPersona || canDocs || canResetDemo) && (
        <>
          <p className={LABEL}>Demo</p>
          <div className={CARD}>
            {canSwitchPersona && (
              <button type="button" aria-expanded={personasOpen} onClick={() => setPersonasOpen((v) => !v)} className={ROW}>
                <Tile tone="purple" Icon={UserRoundCog} />
                <span className="flex-1">Switch persona</span>
                <span className="text-[14px] text-fg-3">{persona.tag}</span>
                <ChevronRight
                  aria-hidden="true"
                  className={cn('h-[18px] w-[18px] text-fg-3 transition-transform duration-200 motion-reduce:transition-none', personasOpen && 'rotate-90')}
                />
              </button>
            )}
            {canSwitchPersona && personasOpen && (
              <div className="px-1.5 pb-1.5">
                {users.map((user) => {
                  const active = currentUser.id === user.id;
                  const meta = getPersonaPresetMeta(user, teams);
                  return (
                    <button
                      key={user.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        switchCurrentUser(user.id);
                        onDone();
                      }}
                      className={cn(
                        'flex w-full items-center gap-3 rounded-xl py-2 pr-2 pl-[46px] text-left outline-none transition-colors duration-150 cursor-pointer focus-visible:bg-canvas-hover',
                        active ? 'bg-brand-soft' : 'active:bg-canvas-hover'
                      )}
                    >
                      <UserAvatar user={user} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className={cn('block truncate text-[14.5px] font-medium', active ? 'text-brand-text' : 'text-foreground')}>
                          {user.name}
                          <span className="font-normal text-fg-3"> · {meta.tag}</span>
                        </span>
                        <span className="block truncate text-[12.5px] text-fg-3">{meta.detail}</span>
                      </span>
                      {active && <Check aria-hidden="true" className="h-4 w-4 shrink-0 text-brand-text" />}
                    </button>
                  );
                })}
              </div>
            )}
            {canDocs && (
              <button
                type="button"
                aria-pressed={appMode === 'docs'}
                onClick={() => {
                  setAppMode('docs');
                  onDone();
                }}
                className={ROW}
              >
                <Tile tone="gray" Icon={BookOpen} />
                <span className="flex-1">Requirements &amp; Architecture</span>
                <ChevronRight aria-hidden="true" className="h-[18px] w-[18px] text-fg-3" />
              </button>
            )}
            {canResetDemo && (
              <button
                type="button"
                onClick={() => {
                  if (!resetArmed) return setResetArmed(true);
                  resetDemoData();
                  onDone();
                }}
                onBlur={() => setResetArmed(false)}
                className={cn(ROW, 'cal-tone-red text-[var(--ce-text)]')}
              >
                <Tile tone="red" Icon={RotateCcw} />
                <span aria-live="polite" className={cn('flex-1', resetArmed && 'font-medium')}>
                  {resetArmed ? 'Tap again to erase your changes' : 'Reset demo data'}
                </span>
              </button>
            )}
          </div>
        </>
      )}

      {canSignOut && (
        <div className={cn(CARD, 'mt-6')}>
          <button
            type="button"
            onClick={() => {
              onDone();
              void signOut();
            }}
            className={cn(ROW, 'cal-tone-red justify-center font-medium text-[var(--ce-text)]')}
          >
            Sign out
          </button>
        </div>
      )}

      <PhoneBarSettings
        open={barPageOpen}
        onOpenChange={setBarPageOpen}
        onOpenEntry={(id) => {
          setBarPageOpen(false);
          onOpenEntry(id);
        }}
        openerRef={barRowRef}
      />
    </PhonePage>
  );
};
