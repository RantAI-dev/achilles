import React, { useMemo, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { formatHour, formatShortDate, formatWorkingDaysLabel } from '../../lib/schedule';
import type { CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import { Select, type SelectOption } from '../../components/ui/select';

const WORKING_DAY_OPTIONS: { day: number; label: string }[] = [
  { day: 0, label: 'Sun' },
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
];

const WORK_START_HOURS = [7, 8, 9, 10, 11];
const WORK_END_HOURS = [16, 17, 18, 19, 20, 21];

const WEEK_START_OPTIONS: SelectOption<string>[] = [
  { value: '1', label: 'Monday' },
  { value: '0', label: 'Sunday' },
];

const HOLIDAY_KIND_OPTIONS: SelectOption<string>[] = [
  { value: 'public', label: 'Public Holiday' },
  { value: 'company', label: 'Company Off' },
];

const FIELD_INPUT_CLASS =
  'w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 disabled:opacity-60';

function hourOptions(hours: number[], current: number): SelectOption<string>[] {
  // Keep a stored value selectable even when it falls outside the preset list.
  const unique = Array.from(new Set([...hours, current])).sort((a, b) => a - b);
  return unique.map((h) => ({ value: String(h), label: formatHour(h) }));
}

function formatHolidayDate(iso: string): string {
  return `${formatShortDate(iso)}, ${iso.slice(0, 4)}`;
}

export interface CalendarSettingsCardProps {
  organizationName: string;
  settings: OrganizationCalendarSettings;
  canEdit: boolean;
  onUpdate: (patch: Partial<OrganizationCalendarSettings>) => boolean;
}

export const CalendarSettingsCard: React.FC<CalendarSettingsCardProps> = ({
  organizationName,
  settings,
  canEdit,
  onUpdate,
}) => {
  const [holidayDate, setHolidayDate] = useState('');
  const [holidayName, setHolidayName] = useState('');
  const [holidayKind, setHolidayKind] = useState<string>('public');

  const sortedHolidays = useMemo(
    () => [...settings.holidays].sort((a, b) => a.date.localeCompare(b.date)),
    [settings.holidays]
  );

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    settings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [settings.holidays]);
  const duplicateDate =
    holidayDate !== '' && settings.holidays.some((h) => h.date === holidayDate);
  const canAddHoliday =
    canEdit && holidayDate !== '' && holidayName.trim() !== '' && !duplicateDate;

  const toggleWorkingDay = (day: number) => {
    const isActive = settings.workingDays.includes(day);
    if (isActive && settings.workingDays.length === 1) return;
    const next = isActive
      ? settings.workingDays.filter((d) => d !== day)
      : [...settings.workingDays, day].sort((a, b) => a - b);
    onUpdate({ workingDays: next });
  };

  const removeHoliday = (id: string) => {
    onUpdate({ holidays: settings.holidays.filter((h) => h.id !== id) });
  };

  const addHoliday = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canAddHoliday) return;
    const added = onUpdate({
      holidays: [
        ...settings.holidays,
        {
          id: `hol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          date: holidayDate,
          name: holidayName.trim(),
          kind: holidayKind === 'public' ? 'public' : 'company',
        },
      ],
    });
    if (added) {
      setHolidayDate('');
      setHolidayName('');
      setHolidayKind('public');
    }
  };

  return (
    <section
      aria-labelledby="calendar-settings-title"
      className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs"
    >
      <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 id="calendar-settings-title" className="text-sm font-semibold text-foreground">
            Calendar, Working Hours &amp; Holidays
          </h2>
          <p className="text-xs text-muted-foreground">
            Applies to every calendar, meeting picker and schedule view in {organizationName}
          </p>
        </div>
        {!canEdit && (
          <span className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground">
            Read only
          </span>
        )}
      </div>

      <div className="p-4 space-y-5">
        <div className="space-y-2">
          <span className="text-xs font-medium text-foreground block">Working days</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Working days">
            {WORKING_DAY_OPTIONS.map(({ day, label }) => {
              const active = settings.workingDays.includes(day);
              const locked = active && settings.workingDays.length === 1;
              return (
                <button
                  key={day}
                  type="button"
                  aria-pressed={active}
                  disabled={!canEdit || locked}
                  title={locked ? 'At least one working day is required' : undefined}
                  onClick={() => toggleWorkingDay(day)}
                  className={`h-8 min-w-[3.25rem] px-3 rounded-full border text-xs font-medium cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                    active
                      ? 'border-primary bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:text-foreground hover:border-primary/40'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {formatWorkingDaysLabel(settings.workingDays)}. At least one working day stays selected.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Work start</span>
            <Select
              value={String(settings.workStartHour)}
              onValueChange={(v) => onUpdate({ workStartHour: Number(v) })}
              options={hourOptions(WORK_START_HOURS, settings.workStartHour)}
              disabled={!canEdit}
              aria-label="Work start"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Work end</span>
            <Select
              value={String(settings.workEndHour)}
              onValueChange={(v) => onUpdate({ workEndHour: Number(v) })}
              options={hourOptions(WORK_END_HOURS, settings.workEndHour)}
              disabled={!canEdit}
              aria-label="Work end"
              className="w-full"
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-foreground block">Week starts on</span>
            <Select
              value={String(settings.weekStartsOn)}
              onValueChange={(v) => onUpdate({ weekStartsOn: v === '0' ? 0 : 1 })}
              options={WEEK_START_OPTIONS}
              disabled={!canEdit}
              aria-label="Week starts on"
              className="w-full"
            />
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">Company &amp; public holidays</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {sortedHolidays.length} configured
            </span>
          </div>

          <div className="rounded-md border border-border divide-y divide-border">
            {sortedHolidays.length === 0 ? (
              <p className="px-3 py-3 text-xs text-muted-foreground">
                No holidays yet. Add one below.
              </p>
            ) : (
              sortedHolidays.map((h) => (
                <div key={h.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="w-36 shrink-0 text-xs tabular-nums text-muted-foreground">
                    {formatHolidayDate(h.date)}
                  </span>
                  <span className="flex-1 min-w-0 truncate text-sm text-foreground">{h.name}</span>
                  <span
                    className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                      h.kind === 'public'
                        ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                        : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {h.kind === 'public' ? 'Public' : 'Company'}
                  </span>
                  <Button
                    variant="ghost"
                    size="iconSm"
                    aria-label={`Remove ${h.name}`}
                    disabled={!canEdit}
                    onClick={() => removeHoliday(h.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={addHoliday}
            className="grid grid-cols-1 md:grid-cols-[9.5rem_minmax(0,1fr)_10.5rem_auto] gap-2 items-end pt-1"
          >
            <div className="space-y-1">
              <span className="text-[11px] text-muted-foreground block">Date</span>
              <DatePicker
                value={holidayDate}
                onValueChange={setHolidayDate}
                size="sm"
                disabled={!canEdit}
                weekStartsOn={settings.weekStartsOn}
                workingDays={settings.workingDays}
                holidayByDate={holidayByDate}
                aria-label="Holiday date"
                className="w-full"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="holiday-name" className="text-[11px] text-muted-foreground block">
                Name
              </label>
              <input
                id="holiday-name"
                type="text"
                required
                value={holidayName}
                onChange={(e) => setHolidayName(e.target.value)}
                disabled={!canEdit}
                placeholder="Holiday name"
                className={FIELD_INPUT_CLASS}
              />
            </div>
            <div className="space-y-1">
              <span className="text-[11px] text-muted-foreground block">Type</span>
              <Select
                value={holidayKind}
                onValueChange={setHolidayKind}
                options={HOLIDAY_KIND_OPTIONS}
                disabled={!canEdit}
                aria-label="Holiday type"
                className="w-full"
              />
            </div>
            <Button type="submit" size="sm" disabled={!canAddHoliday}>
              <Plus className="h-3.5 w-3.5" />
              Add Holiday
            </Button>
          </form>
          {duplicateDate && (
            <p className="text-[11px] text-destructive">
              A holiday is already set for this date. Remove it first to replace it.
            </p>
          )}
        </div>
      </div>
    </section>
  );
};
