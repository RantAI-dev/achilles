import React from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  Calendar as CalendarIcon,
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import { Button } from '../../components/ui/button';
import { SegmentedControl, type SegmentedControlOption } from '../../components/ui/SegmentedControl';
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

export const CalendarHeader: React.FC<CalendarHeaderProps> = ({
  headerTitle,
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
}) => (
  <>
  <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0 overflow-x-auto max-md:h-auto max-md:flex-wrap max-md:gap-2 max-md:px-3 max-md:py-2">
    {/* Below md the toolbar takes two rows: the date and its buttons, then the view switch and the
        actions. One row was wider than a phone, so the date or New Event sat off screen. Each row
        still scrolls rather than sliding the page sideways inside main's overflow-hidden box. */}
    <div className="flex items-center gap-3 min-w-0 max-md:w-full">
      <div className="flex items-center gap-1 shrink-0">
        <Button
          variant="outline"
          size="sm"
          onClick={onPrev}
          aria-label="Previous period"
          className="px-2"
        >
          <ChevronLeft className="h-4 w-4" />
        </Button>
        <Button variant="outline" size="sm" onClick={onToday}>
          Today
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={onNext}
          aria-label="Next period"
          className="px-2"
        >
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex items-center gap-2 min-w-0">
        <CalendarIcon className="h-4 w-4 text-primary shrink-0 hidden sm:block" />
        <h1 className="text-base sm:text-lg font-semibold tracking-[-0.02em] text-foreground truncate tabular-nums">
          {headerTitle}
        </h1>
      </div>

    </div>

    <div className="flex items-center gap-2 shrink-0 max-md:w-full max-md:justify-between max-md:overflow-x-auto max-sm:gap-1.5">
      {/* Tighter segments below sm leave room for both actions beside the switch at 390 px. */}
      <SegmentedControl<CalendarViewMode>
        value={effectiveViewMode}
        onValueChange={onViewModeChange}
        options={viewModeOptions}
        size="md"
        ariaLabel="Calendar view mode"
        className="max-sm:[&>button]:px-2"
      />

      <Button
        variant={smartScheduledLabel ? 'outline' : 'copilot'}
        size="md"
        disabled={Boolean(smartScheduledLabel)}
        onClick={onSmartSchedule}
        className={`max-sm:px-2.5 ${
          smartScheduledLabel
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 opacity-100'
            : ''
        }`}
      >
        {smartScheduledLabel ? (
          <Check className="h-4 w-4 shrink-0" />
        ) : (
          <Sparkles className="h-4 w-4 shrink-0" />
        )}
        <span className="hidden lg:inline">
          {smartScheduledLabel ? `Smart Slot (${smartScheduledLabel})` : 'Copilot Smart Schedule'}
        </span>
        <span className="lg:hidden max-sm:sr-only">{smartScheduledLabel ? 'Booked' : 'Smart'}</span>
      </Button>

      <Button variant="default" size="md" onClick={onNewEvent} className="shrink-0 max-sm:px-2.5">
        <Plus className="h-4 w-4" />
        <span className="max-sm:sr-only">New Event</span>
      </Button>
    </div>
  </header>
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
    <div className="px-1.5 pb-1.5 pt-2 border-r border-border flex items-end justify-end">
      <Popover.Root>
        <Popover.Trigger
          type="button"
          title={
            hasSecondaryTz && activeSecondaryTz
              ? `Time zones: ${primaryTimezone} & ${activeSecondaryTz} — click to configure`
              : `Time zone: ${primaryTimezone} — click to configure`
          }
          aria-label="Configure calendar time zone"
          className={`w-full rounded px-1 py-0.5 flex items-center text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-[background-color,color] duration-150 cursor-pointer tabular-nums ${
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
