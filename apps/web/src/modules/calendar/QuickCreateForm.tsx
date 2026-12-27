import React, { useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Check, ChevronDown, Clock, Maximize2, X } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import type { TeamResponse } from '../../api/clients/teams';
import { formatMutationError } from '../../api/errors';
import { useCreateEvent, useFreeBusy } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Select } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { COLOR_BAR, toneClass } from '../../lib/calendarTone';
import { addDays, formatHour, formatShortDate, getStartTimeOptions, getWeekday } from '../../lib/schedule';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';
import { instantToWallClock, startOfDayInstant, toWireInstant, wallClockToInstant } from '../../lib/zonedTime';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore, type QuickDraft } from '../../store/calendarUiStore';
import { useActingCaller } from '../../store/useActingCaller';
import type { CalendarLayer, CompanyHoliday, OrganizationCalendarSettings } from '../../types/achilles';
import { calendarLayerItems } from './calendarLayers';
import { LAYER_COLOR_MAP, buildStartLocal, type CalendarRoomBooking } from './calendarMappers';
import { spanAfterDay } from './BusyPopoverBody';
import { DEFAULT_REMINDER, reminderPatch } from './EventFormReminder';
import { PopoverRow } from './EventPopoverParts';
import { QuickCreateGuests } from './QuickCreateGuests';
import { QuickCreateRoom, type RoomsState } from './QuickCreateRoom';
import { freeRooms, guestClashes, nextFreeStart } from './quickCreateSlots';
import { buildEventRequestPayload, handleEventMutationError, outcomeUnclear } from './useEventFormChecks';
import { useOwnHours } from './useOwnHours';
import { useRsvpEnabled } from './useRsvpEnabled';

const HOUR_MS = 3_600_000;

export interface QuickCreateFormProps {
  draft: QuickDraft;
  timeZone: string;
  rooms: readonly RoomResponse[];
  roomBookings: readonly CalendarRoomBooking[];
  roomsState: RoomsState;
  callerTeams: readonly TeamResponse[];
  calSettings: OrganizationCalendarSettings;
  holidayByDate: ReadonlyMap<string, CompanyHoliday>;
  onSaved: (date: string) => void;
  /** More options is taking over: the closing popover must not pull focus back from the dialog. */
  onHandOff: () => void;
}

/** The small form beside a drafted slot: a title, the time, guests and a free room, then Save. */
export const QuickCreateForm: React.FC<QuickCreateFormProps> = (props) => {
  const { draft, timeZone, rooms, roomBookings, roomsState, callerTeams, calSettings, holidayByDate, onSaved, onHandOff } = props;
  const { currentUser, teams, users, showToast } = useAchilles();
  const { id: callerId, isGuest } = useActingCaller();
  const rsvpOn = useRsvpEnabled();
  const setQuickDraft = useCalendarUiStore((s) => s.setQuickDraft);
  const createEvent = useCreateEvent();
  const { title, layer } = draft;
  const patch = (next: Partial<QuickDraft>) => setQuickDraft({ ...draft, ...next });
  const [guestIds, setGuestIds] = useState<string[]>([]);
  const [pickedRoomId, setRoomIdState] = useState('');
  // A room archived while the draft is open drops out of the list, so it must not stay chosen.
  const roomId = rooms.some((r) => r.id === pickedRoomId) ? pickedRoomId : '';
  const [error, setError] = useState<string | null>(null);
  // After a network error or a 5xx the event may exist, and its own booking then shows the room as
  // taken. As in the full form, the retry with the same key stays possible while room and time hold.
  const [ambiguousSlot, setAmbiguousSlot] = useState<string | null>(null);
  const submitting = useRef(false);
  // One key per draft, as the full form keeps one per opening: a retry after a lost reply, even at a
  // new time, is the same request, and the server answers it instead of creating a second event.
  const createKey = useFormIdempotencyKey(true, String(draft.id));
  const { hours: ownHours } = useOwnHours(calSettings);

  const startLocal = buildStartLocal(draft.date, draft.startHour);
  const fromMs = wallClockToInstant(startLocal, timeZone)?.getTime() ?? 0;
  const durationMs = (draft.endHour - draft.startHour) * HOUR_MS;
  const dayWindow = useMemo(() => {
    const from = startOfDayInstant(draft.date, timeZone);
    const to = startOfDayInstant(addDays(draft.date, 1), timeZone);
    return { fromAt: from ? toWireInstant(from) : '', toAt: to ? toWireInstant(to) : '' };
  }, [draft.date, timeZone]);
  const freeBusy = useFreeBusy(guestIds, dayWindow, { enabled: !isGuest && guestIds.length > 0 });
  const clashes = freeBusy.data ? guestClashes(freeBusy.data, fromMs, fromMs + durationMs) : [];
  const nextFree =
    freeBusy.data && clashes.length > 0 ? nextFreeStart(freeBusy.data, fromMs, durationMs, Date.parse(dayWindow.toAt)) : null;
  const open = freeRooms(rooms, roomBookings, fromMs, fromMs + durationMs);
  const slotKey = JSON.stringify([roomId, draft.date, draft.startHour, draft.endHour]);
  const roomBooked = Boolean(roomId) && roomsState === 'ready' && !open.some((r) => r.id === roomId) && ambiguousSlot !== slotKey;
  const hidden = freeBusy.data?.filter((e) => e.visibility === 'hidden') ?? [];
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
  const people = useMemo(() => users.filter((u) => u.id !== callerId), [users, callerId]);
  const setTimes = (startHour: number, endHour: number) => {
    setError(null);
    patch({ startHour, endHour });
  };
  const setRoomId = (id: string) => {
    setError(null);
    setRoomIdState(id);
  };
  // Half-hour steps after the start, plus the current end when a drag left it between steps.
  const endOptions = useMemo(() => {
    const hours = new Set<number>([draft.endHour]);
    for (let h = draft.startHour + 0.5; h <= 24; h += 0.5) hours.add(h);
    return [...hours].sort((a, b) => a - b).map((h) => ({ value: String(h), label: formatHour(h % 24) }));
  }, [draft.startHour, draft.endHour]);

  const moreOptions = () => {
    onHandOff();
    setQuickDraft(null);
    useCalendarUiStore.getState().openCreateEventModal({
      date: draft.date,
      startHour: draft.startHour,
      durationHours: draft.endHour - draft.startHour,
      title: title.trim() || undefined,
      attendeeIds: guestIds,
      roomId: roomId || undefined,
      layer,
    });
  };

  const save = async () => {
    const trimmed = title.trim();
    if (!trimmed || roomBooked || submitting.current) return;
    submitting.current = true;
    setError(null);
    const body = buildEventRequestPayload({
      title: trimmed,
      location: '',
      layer,
      attendeeIds: isGuest ? [] : guestIds,
      teamId: layer === 'team' ? (callerTeams[0]?.id ?? null) : null,
      roomId: !isGuest && roomId ? roomId : null,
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
      setAmbiguousSlot(outcomeUnclear(err) ? slotKey : null);
      await handleEventMutationError(err, {
        resolvedRoomId: roomId || null,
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
  const firstName = (id: string) => users.find((u) => u.id === id)?.name.split(' ')[0] ?? 'A guest';
  const clashStartDate = clashes[0] ? instantToWallClock(clashes[0].startAt, timeZone).slice(0, 10) : '';
  // A block that began on an earlier day names that day too, or its start reads as the draft's day.
  const clashSpan = clashes[0]
    ? `${clashStartDate !== draft.date ? `${formatShortDate(clashStartDate)} ` : ''}${spanAfterDay(clashes[0].startAt, clashes[0].endAt, clashStartDate, timeZone)}`
    : '';
  const clashText = clashes[0]
    ? `${firstName(clashes[0].userId)}${clashes.length > 1 ? ` and ${clashes.length - 1} more are` : ' is'} busy ${clashSpan}`
    : '';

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

      {!isGuest && <QuickCreateGuests people={people} ids={guestIds} onChange={setGuestIds} onSubmit={() => void save()} />}
      {clashes.length > 0 ? (
        <p data-guest-status className={`ml-7 flex items-center gap-2 text-xs ${toneClass('yellow')} text-[var(--ce-text)]`}>
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ce-bar)]" />
          <span className="min-w-0 flex-1 truncate" title={clashText}>
            {clashText}
          </span>
          {nextFree !== null && (
            <button
              type="button"
              onClick={() => {
                const start = draft.startHour + (nextFree - fromMs) / HOUR_MS;
                setTimes(start, start + durationMs / HOUR_MS);
              }}
              className={`shrink-0 font-medium ${toneClass('blue')} text-[var(--ce-text)] hover:underline cursor-pointer`}
            >
              Move to {formatHour(draft.startHour + (nextFree - fromMs) / HOUR_MS)}
            </button>
          )}
        </p>
      ) : hidden.length > 0 ? (
        // A hidden calendar says nothing, so it is not "free": say so, as the full form does.
        <p data-guest-status className="ml-7 text-xs text-muted-foreground">
          {hidden.length > 1 ? `${hidden.length} guests' availability is hidden` : `${firstName(hidden[0].userId)}'s availability is hidden`}
        </p>
      ) : freeBusy.data && guestIds.length > 0 ? (
        <p data-guest-status className={`ml-7 flex items-center gap-1.5 text-xs ${toneClass('green')} text-[var(--ce-text)]`}>
          <Check className="h-3.5 w-3.5" />
          Everyone is free
        </p>
      ) : null}

      {!isGuest && rooms.length > 0 && (
        <QuickCreateRoom rooms={rooms} free={open} state={roomsState} roomId={roomId} booked={roomBooked} onChange={setRoomId} />
      )}

      {error && <p role="alert" className={`mt-1 text-xs ${toneClass('red')} text-[var(--ce-text)]`}>{error}</p>}

      <div className="-mx-2 -mb-2 mt-3 flex items-center gap-1.5">
        <Button type="button" variant="ghost" size="sm" className="rounded-full px-3 text-muted-foreground" onClick={moreOptions}>
          <Maximize2 className="h-3.5 w-3.5" />
          More options
        </Button>
        <span className="flex-1" />
        <Button type="submit" size="sm" className="rounded-full px-4" disabled={!title.trim() || roomBooked || createEvent.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
};
