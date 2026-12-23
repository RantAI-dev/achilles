import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Plus, Sparkles, X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import type { SegmentedControlOption } from '../../components/ui/SegmentedControl';
import { PageHeader } from '../../components/layout/PageHeader';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Tooltip } from '../../components/ui/tooltip';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import {
  PRIMARY_TIMEZONE_OPTIONS,
  getSecondaryTimezoneChoices,
  getTimezoneGmtLabel,
  getTimezoneShortLabel,
  type SecondaryTimezoneId,
  type TimezoneId,
} from '../../lib/schedule';
import type { CalendarViewMode } from '../../types/achilles';

interface CalendarHeaderProps {
  headerTitle: string;
  /** ISO week number, shown after the title in Week view only. */
  weekNumber?: number;
  todayIso: string;
  effectiveViewMode: CalendarViewMode;
  viewModeOptions: SegmentedControlOption<CalendarViewMode>[];
  smartScheduledLabel?: string;
  onPrev: () => void;
  onToday: () => void;
  onNext: () => void;
  onViewModeChange: (mode: CalendarViewMode) => void;
  onSmartSchedule: () => void;
  onNewEvent: () => void;
  /** The person whose calendar the profile card opened; null when the Calendar shows only the caller's. */
  viewedUser: { name: string | null } | null;
  onClearViewedUser: () => void;
  /** Set when a notification's event no longer exists or is not visible. */
  focusUnavailable: boolean;
  onDismissFocusUnavailable: () => void;
}

const VIEW_KEYS: Record<CalendarViewMode, string> = { day: 'D', week: 'W', month: 'M', rooms: 'R' };

/** Any open dialog, popover, menu or list box; Base UI marks none of them `aria-modal`. */
const OPEN_LAYER = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * D, W, M and R switch the view, T jumps to today: never while typing, with a modifier held, or
 * while a dialog, popover, menu or list is open, so a letter typed there stays there.
 */
export function useViewShortcuts(
  options: SegmentedControlOption<CalendarViewMode>[],
  onView: (m: CalendarViewMode) => void,
  onToday: () => void
) {
  const latest = React.useRef({ options, onView, onToday });
  latest.current = { options, onView, onToday };
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (t?.closest?.(OPEN_LAYER) || document.querySelector(OPEN_LAYER)) return;
      const { options: opts, onView: view, onToday: today } = latest.current;
      const key = e.key.toUpperCase();
      if (key === 'T') {
        today();
        return;
      }
      const hit = opts.find((o) => VIEW_KEYS[o.value] === key);
      if (hit) view(hit.value);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** Moves focus to the checked view when the menu opens, so arrows start from where you are. */
const FocusChecked: React.FC = () => {
  const ref = React.useRef<HTMLSpanElement>(null);
  React.useEffect(() => {
    const id = requestAnimationFrame(() => {
      ref.current?.closest('[role="menu"]')?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return <span ref={ref} hidden />;
};

const ICON_BTN =
  'grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40';

export const CalendarHeader: React.FC<CalendarHeaderProps> = ({
  headerTitle,
  weekNumber,
  effectiveViewMode,
  viewModeOptions,
  smartScheduledLabel,
  onPrev,
  onToday,
  onNext,
  onViewModeChange,
  onSmartSchedule,
  onNewEvent,
  viewedUser,
  onClearViewedUser,
  focusUnavailable,
  onDismissFocusUnavailable,
}) => {
  useViewShortcuts(viewModeOptions, onViewModeChange, onToday);
  const current = viewModeOptions.find((o) => o.value === effectiveViewMode);
  return (
  <>
  <PageHeader
    title={
      <>
        <span className="tabular-nums">{headerTitle}</span>
        {weekNumber !== undefined && (
          <span className="ml-2.5 text-[13px] font-normal tracking-normal text-fg-3 tabular-nums @max-[46rem]/cal:hidden">Week {weekNumber}</span>
        )}
      </>
    }
    // The header is its own container: below 30rem the title takes its own row and the controls
    // wrap under it, so the title is never squeezed out by the buttons.
    className="@container/cal h-auto min-h-14 flex-wrap gap-y-0 border-b border-border max-md:gap-x-1 max-md:px-3 max-md:[&_h1]:text-base @max-[30rem]/cal:[&>div:first-child]:basis-full @max-[30rem]/cal:[&>div:first-child]:pt-2.5 @max-[30rem]/cal:[&>div:last-child]:pb-2 @max-[30rem]/cal:[&>div:last-child]:pt-1.5 @max-[30rem]/cal:[&>div:last-child]:w-full @max-[30rem]/cal:[&>div:nth-child(2)]:hidden"
  >
    <Tooltip content="Today · T" side="bottom">
      <Button variant="ghost" size="sm" onClick={onToday} className="text-[13px] text-foreground">
        Today
      </Button>
    </Tooltip>
    <Tooltip content="Previous" side="bottom">
      <button type="button" onClick={onPrev} aria-label="Previous period" className={ICON_BTN}>
        <ChevronLeft className="h-4 w-4" />
      </button>
    </Tooltip>
    <Tooltip content="Next" side="bottom">
      <button type="button" onClick={onNext} aria-label="Next period" className={ICON_BTN}>
        <ChevronRight className="h-4 w-4" />
      </button>
    </Tooltip>

    <MenuRoot>
      <MenuTrigger
        aria-label={`View: ${current?.label ?? ''}`}
        className="ml-1 inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-hover data-[popup-open]:bg-hover cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {current?.label}
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      </MenuTrigger>
      <MenuContent side="bottom" align="end" sideOffset={6} className="min-w-40" aria-label="Calendar view">
        <FocusChecked />
        <MenuRadioGroup value={effectiveViewMode} onValueChange={(v) => onViewModeChange(v as CalendarViewMode)}>
          {viewModeOptions.map((o) => (
            <MenuRadioItem key={o.value} value={o.value} closeOnClick>
              <span className="flex-1">{o.label}</span>
              <kbd aria-hidden="true" className="font-sans text-xs text-fg-3">
                {VIEW_KEYS[o.value]}
              </kbd>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>

    <Tooltip content={smartScheduledLabel ? `Booked ${smartScheduledLabel}` : 'Find a free slot this week'} side="bottom">
    <Button
      variant="ghost"
      size="sm"
      disabled={Boolean(smartScheduledLabel)}
      onClick={onSmartSchedule}
      aria-label={smartScheduledLabel ? `Booked ${smartScheduledLabel}` : 'Smart schedule'}
      className="ml-1 text-[13px] text-foreground disabled:opacity-100 disabled:text-muted-foreground @max-[54rem]/cal:w-8 @max-[54rem]/cal:px-0 @max-[30rem]/cal:ml-auto"
    >
      {smartScheduledLabel ? (
        <Check className="h-4 w-4 shrink-0 text-[var(--ce-bar)] cal-tone-green" />
      ) : (
        <Sparkles className="h-4 w-4 shrink-0 text-ai" />
      )}
      <span aria-hidden="true" className="@max-[54rem]/cal:hidden">
        {smartScheduledLabel ? `Booked ${smartScheduledLabel}` : 'Smart schedule'}
      </span>
    </Button>
    </Tooltip>

    <Button variant="default" size="sm" onClick={onNewEvent} className="text-[13px]">
      <Plus className="h-4 w-4" />
      <span className="@max-[40rem]/cal:sr-only">New event</span>
    </Button>
  </PageHeader>
  {viewedUser && (
    <div className="px-6 py-1.5 border-b border-border bg-card flex items-center">
      <div className="flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 py-0.5 pl-3 pr-1 text-xs font-medium text-foreground min-w-0 max-w-full">
        <span className="truncate">
          {viewedUser.name ? `Showing ${viewedUser.name}'s calendar` : "Showing this person's calendar"}
        </span>
        <button
          type="button"
          onClick={onClearViewedUser}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground shrink-0"
        >
          <X className="h-3 w-3" />
          Clear
        </button>
      </div>
    </div>
  )}
  {focusUnavailable && (
    <div role="status" className="px-6 py-2 border-b border-border bg-muted/40 flex items-center justify-between gap-3 text-sm text-muted-foreground">
      <span>This event is no longer available</span>
      <Button variant="ghost" size="sm" onClick={onDismissFocusUnavailable}>
        Dismiss
      </Button>
    </div>
  )}
  </>
  );
};

interface TimezoneHeaderCellProps {
  primaryTimezone: TimezoneId;
  secondaryTimezone: SecondaryTimezoneId;
  onPrimaryTimezoneChange: (tz: TimezoneId) => void;
  onSecondaryTimezoneChange: (tz: SecondaryTimezoneId) => void;
}

export const TimezoneHeaderCell: React.FC<TimezoneHeaderCellProps> = ({
  primaryTimezone,
  secondaryTimezone,
  onPrimaryTimezoneChange,
  onSecondaryTimezoneChange,
}) => {
  const activeSecondaryTz =
    secondaryTimezone !== 'none' && secondaryTimezone !== primaryTimezone
      ? secondaryTimezone
      : null;
  const hasSecondaryTz = activeSecondaryTz !== null;
  const primaryTzShort = getTimezoneShortLabel(primaryTimezone);
  const primaryTzGmt = getTimezoneGmtLabel(primaryTimezone);
  const secondaryTzShort = activeSecondaryTz ? getTimezoneShortLabel(activeSecondaryTz) : null;
  const secondaryTzGmt = activeSecondaryTz ? getTimezoneGmtLabel(activeSecondaryTz) : null;
  const sameGmtOffset = Boolean(activeSecondaryTz && secondaryTzGmt === primaryTzGmt);
  const primaryAxisLabel = sameGmtOffset ? primaryTzShort : primaryTzGmt;
  const secondaryAxisLabel = activeSecondaryTz
    ? sameGmtOffset
      ? secondaryTzShort
      : secondaryTzGmt
    : null;

  const secondaryTimezoneChoices = getSecondaryTimezoneChoices(primaryTimezone);

  const handleToggleSecondary = (enabled: boolean) => {
    if (!enabled) {
      onSecondaryTimezoneChange('none');
      return;
    }
    const defaultSecondary: TimezoneId =
      primaryTimezone === 'UTC (GMT+0)' ? 'WIB (GMT+7)' : 'UTC (GMT+0)';
    onSecondaryTimezoneChange(defaultSecondary);
  };

  return (
    <div className="sticky left-0 z-10 bg-card px-1 border-r border-border flex items-center justify-end">
      <Popover.Root>
        <Popover.Trigger
          type="button"
          title={
            hasSecondaryTz && activeSecondaryTz
              ? `Time zones: ${primaryTimezone} & ${activeSecondaryTz} — click to configure`
              : `Time zone: ${primaryTimezone} — click to configure`
          }
          aria-label="Configure calendar time zone"
          className={`w-full rounded px-1 py-0.5 flex items-center text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent transition-[background-color,color] duration-150 cursor-pointer tabular-nums ${
            hasSecondaryTz ? 'justify-between gap-1' : 'justify-end'
          }`}
        >
          {hasSecondaryTz && secondaryAxisLabel && (
            <span className="opacity-75 truncate">{secondaryAxisLabel}</span>
          )}
          <span className="truncate">{primaryAxisLabel}</span>
        </Popover.Trigger>

        <Popover.Portal>
          <Popover.Positioner side="bottom" align="start" sideOffset={6} className="z-50">
            <Popover.Popup className="w-64 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-3.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96] space-y-3">
              <div>
                <p className="text-xs font-semibold text-foreground">Time Zone</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Default is WIB (GMT+7). Secondary axis is optional.
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Primary time zone
                </span>
                <Select
                  value={primaryTimezone}
                  onValueChange={onPrimaryTimezoneChange}
                  options={PRIMARY_TIMEZONE_OPTIONS}
                  size="sm"
                  className="w-full"
                  aria-label="Primary time zone"
                />
              </div>

              <div className="pt-2.5 border-t border-border space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">Secondary time zone</span>
                  <Switch
                    checked={hasSecondaryTz}
                    onCheckedChange={handleToggleSecondary}
                    aria-label="Display secondary time zone"
                  />
                </div>
                {hasSecondaryTz && activeSecondaryTz && (
                  <Select
                    value={activeSecondaryTz}
                    onValueChange={onSecondaryTimezoneChange}
                    options={secondaryTimezoneChoices}
                    size="sm"
                    className="w-full"
                    aria-label="Secondary time zone"
                  />
                )}
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
};
