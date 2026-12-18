import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Pencil } from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useCalendarEvents, useOrgCalendarSettings } from '../../api/queries/useCalendar';
import { Calendar } from '../../components/ui/calendar';
import { Checkbox } from '../../components/ui/checkbox';
import { Switch } from '../../components/ui/switch';
import { Tooltip } from '../../components/ui/tooltip';
import { useShellModules } from '../../components/layout/useShellModules';
import { toneClass, type CalendarTone } from '../../lib/calendarTone';
import { isOrgAdmin, isTeamMember } from '../../lib/permissions';
import {
  addDays,
  formatHour,
  formatMonthYear,
  formatDayHeader,
  formatWorkingDaysLabel,
  getTimezoneIana,
  getWeekDates,
  parseIsoDate,
  toIsoDate,
} from '../../lib/schedule';
import { instantToWallClock, startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import type { CalendarLayer, CompanyHoliday } from '../../types/achilles';
import { useCalendarTodayIso } from './useCalendarTodayIso';

const HEADING = 'px-2 pt-4 pb-1 text-xs font-medium text-muted-foreground flex items-center gap-1 min-h-8';
const ROW = 'h-8 flex items-center gap-2.5 rounded-md px-2 text-sm text-foreground hover:bg-sidebar-accent transition-colors duration-150 cursor-pointer';

/** The Calendar's sidebar: the mini month, the calendars to show, and the company schedule. */
/** "Fri 18": the heading above the list already names the month. */
const formatHolidayDay = (iso: string) => {
  const { weekdayShort, dayNumber } = formatDayHeader(iso);
  return `${weekdayShort} ${dayNumber}`;
};

export const CalendarSidebarSection: React.FC<{ live: boolean }> = ({ live }) => {
  const { currentUser, teams, setAdminTab, setActiveModule } = useAchilles();
  const { canAccess } = useAccess();
  const shellModules = useShellModules();
  const {
    layers,
    toggleLayer,
    selectedDate: pickedDate,
    setSelectedDate,
    viewMode,
    showNonWorkingDays,
    setShowNonWorkingDays,
    primaryTimezone,
  } = useCalendarUiStore();
  const ianaTz = getTimezoneIana(primaryTimezone);
  const todayIso = useCalendarTodayIso(ianaTz);
  const selectedDate = pickedDate || todayIso;

  // The mini month browses on its own and re-syncs when the selected month or the view changes.
  const [miniMonthDate, setMiniMonthDate] = useState<Date>(() => parseIsoDate(selectedDate));
  const selectedYearMonth = selectedDate.slice(0, 7);
  const prevViewMode = useRef(viewMode);
  useEffect(() => {
    if (prevViewMode.current !== viewMode) {
      prevViewMode.current = viewMode;
      setMiniMonthDate(parseIsoDate(selectedDate));
      return;
    }
    setMiniMonthDate((prev) =>
      toIsoDate(prev).slice(0, 7) === selectedYearMonth ? prev : parseIsoDate(selectedDate)
    );
  }, [selectedYearMonth, selectedDate, viewMode]);

  const calSettings = useOrgCalendarSettings();
  const miniMonthIso = toIsoDate(miniMonthDate).slice(0, 7);
  const miniMonthWindow = useMemo(() => {
    const firstDay = `${miniMonthIso}-01`;
    const lastDay = toIsoDate(new Date(miniMonthDate.getFullYear(), miniMonthDate.getMonth() + 1, 0));
    const fromAt = toWireInstant(startOfDayInstant(addDays(firstDay, -1), ianaTz) ?? new Date());
    const toAt = toWireInstant(startOfDayInstant(addDays(lastDay, 2), ianaTz) ?? new Date());
    return { fromAt, toAt };
  }, [miniMonthIso, miniMonthDate, ianaTz]);
  const { data: calEvents = [] } = useCalendarEvents(miniMonthWindow, { enabled: live });

  const activeWeekDates = useMemo(
    () => getWeekDates(selectedDate, calSettings.weekStartsOn),
    [selectedDate, calSettings.weekStartsOn]
  );
  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    calSettings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [calSettings.holidays]);
  const monthHolidays = useMemo(
    () =>
      calSettings.holidays
        .filter((h) => h.date.startsWith(miniMonthIso))
        .sort((a, b) => a.date.localeCompare(b.date)),
    [calSettings.holidays, miniMonthIso]
  );
  const eventDates = useMemo(() => {
    const dates = new Set<string>();
    calEvents.forEach((ev) => {
      if (!layers[ev.layer as CalendarLayer]) return;
      const dateStr = ev.isAllDay ? ev.startOn : instantToWallClock(ev.startAt, ianaTz).slice(0, 10);
      if (dateStr) dates.add(dateStr);
    });
    return dates;
  }, [calEvents, layers, ianaTz]);

  const isGuest = currentUser.orgRole === 'guest';
  const firstName = currentUser.name.split(' ')[0];
  const primaryTeam = teams.find((t) => isTeamMember(currentUser.id, t));
  const layerItems: { id: CalendarLayer; label: string; tone: CalendarTone }[] = [
    { id: 'personal', label: `Personal (${firstName})`, tone: 'green' },
    {
      id: 'team',
      label: isGuest ? 'Shared syncs' : primaryTeam ? primaryTeam.name : 'Team syncs',
      tone: 'blue',
    },
  ];
  if (!isGuest) layerItems.push({ id: 'rooms', label: 'Meeting rooms', tone: 'orange' });

  const canManage =
    isOrgAdmin(currentUser) &&
    shellModules.includes('admin') &&
    canAccess('admin.teams') &&
    canAccess('calendar.settings');

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* The breadcrumb shows the module name; this heading names the menu for screen readers. */}
      <h2 className="sr-only">Calendar</h2>
      <div className="flex-1 min-h-0 px-2 pt-2 pb-3 overflow-y-auto scroll-fade-y">
        <div className="px-0.5">
          <Calendar
            mode="single"
            compact
            selected={parseIsoDate(selectedDate)}
            today={parseIsoDate(todayIso)}
            month={miniMonthDate}
            onMonthChange={setMiniMonthDate}
            weekStartsOn={calSettings.weekStartsOn}
            holidayByDate={holidayByDate}
            eventDates={eventDates}
            workingDays={calSettings.workingDays}
            dimNonWorkingDays={!showNonWorkingDays}
            activeWeekDates={viewMode === 'week' ? activeWeekDates : undefined}
            onSelect={(next) => {
              if (next) setSelectedDate(toIsoDate(next));
            }}
          />
        </div>

        <p className={HEADING}>Calendars</p>
        {layerItems.map((layer) => (
          <label key={layer.id} className={ROW}>
            <Checkbox
              checked={layers[layer.id]}
              onCheckedChange={() => toggleLayer(layer.id)}
              className={`${toneClass(layer.tone)} border-[1.5px] border-[var(--ce-mark)] data-[checked]:border-[var(--ce-mark)] data-[checked]:bg-[var(--ce-mark)] text-[var(--ce-on-mark)]`}
            />
            <span className="truncate">{layer.label}</span>
          </label>
        ))}
        <label className={`${ROW} justify-between`}>
          <span className="truncate">Show non-working days</span>
          <Switch checked={showNonWorkingDays} onCheckedChange={setShowNonWorkingDays} />
        </label>

        <div className={HEADING}>
          <span className="flex-1 truncate">Company schedule</span>
          {canManage && (
            <Tooltip content="Edit hours and holidays in Admin">
              <button
                type="button"
                aria-label="Edit hours and holidays in Admin"
                onClick={() => {
                  setAdminTab('teams');
                  setActiveModule('admin');
                }}
                className="h-6 w-6 -my-1 grid place-items-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground transition-colors duration-150"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
        <div className="h-8 flex items-center gap-2.5 px-2 text-sm text-foreground min-w-0">
          <Clock className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="truncate tabular-nums">
            {formatWorkingDaysLabel(calSettings.workingDays)} · {formatHour(calSettings.workStartHour)}–
            {formatHour(calSettings.workEndHour)}
          </span>
        </div>

        <p className={HEADING}>Holidays in {formatMonthYear(toIsoDate(miniMonthDate))}</p>
        {monthHolidays.length === 0 ? (
          <p className="px-2 h-8 flex items-center text-sm text-muted-foreground">None this month</p>
        ) : (
          <ul>
            {monthHolidays.map((h) => (
              <li key={h.id} className="h-8 flex items-center gap-2.5 px-2 text-sm min-w-0">
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 mx-[5px] rounded-full shrink-0 bg-[var(--ce-bar)] ${toneClass(
                    h.kind === 'public' ? 'red' : 'yellow'
                  )}`}
                />
                <span className="flex-1 truncate text-foreground" title={h.name}>
                  {h.name}
                </span>
                <span className="shrink-0 tabular-nums text-xs text-muted-foreground">{formatHolidayDay(h.date)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};
