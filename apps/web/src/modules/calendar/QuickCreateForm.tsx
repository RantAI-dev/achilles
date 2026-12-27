import React, { useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { ChevronDown, Clock, Maximize2, X } from 'lucide-react';
import type { TeamResponse } from '../../api/clients/teams';
import { formatMutationError } from '../../api/errors';
import { useCreateEvent } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Select } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { COLOR_BAR, toneClass } from '../../lib/calendarTone';
import { formatHour, formatShortDate, getStartTimeOptions, getWeekday } from '../../lib/schedule';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore, type QuickDraft } from '../../store/calendarUiStore';
import { useActingCaller } from '../../store/useActingCaller';
import type { CalendarLayer, CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import { calendarLayerItems } from './calendarLayers';
import { LAYER_COLOR_MAP, buildStartLocal } from './calendarMappers';
import { DEFAULT_REMINDER, reminderPatch } from './EventFormReminder';
import { PopoverRow } from './EventPopoverParts';
import { buildEventRequestPayload, handleEventMutationError } from './useEventFormChecks';
import { useOwnHours } from './useOwnHours';
import { useRsvpEnabled } from './useRsvpEnabled';

export interface QuickCreateFormProps {
  draft: QuickDraft;
  timeZone: string;
  callerTeams: readonly TeamResponse[];
  calSettings: OrganizationCalendarSettings;
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  onSaved: (date: string) => void;
  /** More options is taking over: the closing popover must not pull focus back from the dialog. */
  onHandOff: () => void;
}

/** The small form beside a drafted slot: a title, the calendar and the time, then Save. */
export const QuickCreateForm: React.FC<QuickCreateFormProps> = (props) => {
  const { draft, timeZone, callerTeams, calSettings, holidayByDate, onSaved, onHandOff } = props;
  const { currentUser, teams, showToast } = useAchilles();
  const { isGuest } = useActingCaller();
  const rsvpOn = useRsvpEnabled();
  const setQuickDraft = useCalendarUiStore((s) => s.setQuickDraft);
  const createEvent = useCreateEvent();
  const { title, layer } = draft;
  const patch = (next: Partial<QuickDraft>) => setQuickDraft({ ...draft, ...next });
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  // One key per draft, as the full form keeps one per opening: a retry after a lost reply, even at a
  // new time, is the same request, and the server answers it instead of creating a second event.
  const createKey = useFormIdempotencyKey(true, String(draft.id));
  const { hours: ownHours } = useOwnHours(calSettings);

  const startLocal = buildStartLocal(draft.date, draft.startHour);
  const holiday = holidayByDate.get(draft.date);
  const notice = holiday
    ? { tone: holiday.kind === 'public' ? 'red' : 'yellow', text: `${holiday.kind === 'public' ? 'Public holiday' : 'Company off day'}: ${holiday.name}` }
    : !calSettings.workingDays.includes(getWeekday(draft.date))
      ? { tone: 'yellow', text: 'Outside company working days' }
      : draft.startHour < ownHours.start || draft.endHour > ownHours.end
        ? { tone: 'yellow', text: 'Outside your working hours' }
        : null;

  // The team named is the one the event is saved to, callerTeams[0].
  const layerItems = calendarLayerItems(currentUser, teams)
    .filter((l) => l.id === 'personal' || (l.id === 'team' && !isGuest && callerTeams.length > 0))
    .map((l) => (l.id === 'team' ? { ...l, label: callerTeams[0].name } : l));
  const setTimes = (startHour: number, endHour: number) => {
    setError(null);
    patch({ startHour, endHour });
  };
  const endOptions = useMemo(() => {
    const out = [];
    for (let h = draft.startHour + 0.5; h <= 24; h += 0.5) out.push({ value: String(h), label: formatHour(h % 24) });
    return out;
  }, [draft.startHour]);

  const moreOptions = () => {
    onHandOff();
    setQuickDraft(null);
    useCalendarUiStore.getState().openCreateEventModal({
      date: draft.date,
      startHour: draft.startHour,
      durationHours: draft.endHour - draft.startHour,
      title: title.trim() || undefined,
      layer,
    });
  };

  const save = async () => {
    const trimmed = title.trim();
    if (!trimmed || submitting.current) return;
    submitting.current = true;
    setError(null);
    const body = buildEventRequestPayload({
      title: trimmed,
      location: '',
      layer,
      attendeeIds: [],
      teamId: layer === 'team' ? (callerTeams[0]?.id ?? null) : null,
      roomId: null,
      ...(rsvpOn ? { reminderMinutes: reminderPatch(DEFAULT_REMINDER, null) } : {}),
      isAllDay: false,
      eventDate: draft.date,
      endDate: draft.date,
      startLocal,
      ianaTimeZone: timeZone,
      durationMinutes: Math.round((draft.endHour - draft.startHour) * 60),
    });
    // The draft may be closed while this runs, and a new one opened: only touch it if it is still ours.
    const stillOpen = () => useCalendarUiStore.getState().quickDraft?.id === draft.id;
    try {
      await createEvent.mutateAsync({ body, idempotencyKey: createKey.getKey() });
      createKey.reset();
      if (stillOpen()) {
        setQuickDraft(null);
        onSaved(draft.date);
      }
      showToast(`Created “${trimmed}”`, undefined, 'success');
    } catch (err) {
      if (!stillOpen()) {
        showToast(`Could not create “${trimmed}”`, formatMutationError(err), 'info');
        return;
      }
      await handleEventMutationError(err, {
        resolvedRoomId: null,
        isAllDay: false,
        refreshRoomAvailability: async () => {},
        setFieldErrors: (errors) => setError(Object.values(errors)[0] ?? null),
        setFormError: setError,
      });
    } finally {
      submitting.current = false;
    }
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void save();
  };

  const layerItem = layerItems.find((l) => l.id === layer) ?? layerItems[0];

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="-mr-2 -mt-2 flex items-center gap-1">
        <Tooltip content="Close">
          <Popover.Close
            aria-label="Discard new event"
            className="order-last h-7 w-7 shrink-0 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.94]"
          >
            <X className="h-4 w-4" />
          </Popover.Close>
        </Tooltip>
        <span className="flex-1">
          <MenuRoot>
            <MenuTrigger
              disabled={layerItems.length < 2}
              className="-ml-2 inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground data-[disabled]:hover:bg-transparent cursor-pointer"
            >
              <span aria-hidden className={`h-2.5 w-2.5 rounded-[3px] ${COLOR_BAR[LAYER_COLOR_MAP[layer]]}`} />
              {layerItem.label}
              {layerItems.length > 1 && <ChevronDown className="h-3 w-3" />}
            </MenuTrigger>
            <MenuContent side="bottom" align="start" aria-label="Calendar">
              <MenuRadioGroup value={layer} onValueChange={(v) => patch({ layer: v as CalendarLayer })}>
                {layerItems.map((l) => (
                  <MenuRadioItem key={l.id} value={l.id} closeOnClick>
                    {l.label}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </MenuRoot>
        </span>
      </div>

      <input
        value={title}
        onChange={(e) => patch({ title: e.target.value })}
        onKeyDown={onEnter}
        placeholder="Add title"
        aria-label="Title"
        data-quick-title
        className="mt-1 w-full bg-transparent py-1 text-lg font-semibold leading-snug outline-none placeholder:text-muted-foreground"
      />

      <PopoverRow icon={<Clock />}>
        <div className="-my-1 flex items-center gap-0.5 tabular-nums">
          <span className="mr-1">{formatShortDate(draft.date)}</span>
          <Select
            variant="property"
            value={String(draft.startHour)}
            options={getStartTimeOptions(draft.startHour)}
            onValueChange={(v) => setTimes(Number(v), Math.min(24, Number(v) + (draft.endHour - draft.startHour)))}
            aria-label="Start time"
            className="mx-0"
          />
          <span className="text-muted-foreground">–</span>
          <Select
            variant="property"
            value={String(draft.endHour)}
            options={endOptions}
            onValueChange={(v) => setTimes(draft.startHour, Number(v))}
            aria-label="End time"
            className="mx-0"
          />
        </div>
      </PopoverRow>

      {notice && (
        <p data-time-notice className={`ml-7 text-xs ${toneClass(notice.tone === 'red' ? 'red' : 'yellow')} text-[var(--ce-text)]`}>
          {notice.text}
        </p>
      )}



      {error && <p role="alert" className={`mt-1 text-xs ${toneClass('red')} text-[var(--ce-text)]`}>{error}</p>}

      <div className="-mx-2 -mb-2 mt-3 flex items-center gap-1.5">
        <Button type="button" variant="ghost" size="sm" className="rounded-full px-3 text-muted-foreground" onClick={moreOptions}>
          <Maximize2 className="h-3.5 w-3.5" />
          More options
        </Button>
        <span className="flex-1" />
        <Button type="submit" size="sm" className="rounded-full px-4" disabled={!title.trim() || createEvent.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
};
