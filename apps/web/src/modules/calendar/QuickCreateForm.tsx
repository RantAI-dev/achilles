import React, { useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { Building2, Check, ChevronDown, Clock, Maximize2, X } from 'lucide-react';
import type { RoomResponse } from '../../api/clients/calendar';
import type { TeamResponse } from '../../api/clients/teams';
import { useCreateEvent, useFreeBusy } from '../../api/queries/useCalendar';
import { Button } from '../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import { Select } from '../../components/ui/select';
import { Tooltip } from '../../components/ui/tooltip';
import { COLOR_BAR, toneClass } from '../../lib/calendarTone';
import { addDays, formatHour, formatShortDate, getStartTimeOptions } from '../../lib/schedule';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';
import { startOfDayInstant, toWireInstant, wallClockToInstant } from '../../lib/zonedTime';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore, type QuickDraft } from '../../store/calendarUiStore';
import { useActingCaller } from '../../store/useActingCaller';
import type { CalendarLayer } from '../../types/achilles';
import { calendarLayerItems } from './calendarLayers';
import { LAYER_COLOR_MAP, buildStartLocal, formatInstantRange, type CalendarRoomBooking } from './calendarMappers';
import { DEFAULT_REMINDER, reminderPatch } from './EventFormReminder';
import { PopoverRow } from './EventPopoverParts';
import { QuickCreateGuests } from './QuickCreateGuests';
import { freeRooms, guestClashes, nextFreeStart } from './quickCreateSlots';
import { buildEventRequestPayload, handleEventMutationError } from './useEventFormChecks';
import { useRsvpEnabled } from './useRsvpEnabled';

const HOUR_MS = 3_600_000;

export interface QuickCreateFormProps {
  draft: QuickDraft;
  timeZone: string;
  rooms: readonly RoomResponse[];
  roomBookings: readonly CalendarRoomBooking[];
  callerTeams: readonly TeamResponse[];
  onSaved: (date: string) => void;
}

/** The small form beside a drafted slot: a title, the time, guests and a free room, then Save. */
export const QuickCreateForm: React.FC<QuickCreateFormProps> = ({ draft, timeZone, rooms, roomBookings, callerTeams, onSaved }) => {
  const { currentUser, teams, users, showToast } = useAchilles();
  const { id: callerId, isGuest } = useActingCaller();
  const rsvpOn = useRsvpEnabled();
  const setQuickDraft = useCalendarUiStore((s) => s.setQuickDraft);
  const createEvent = useCreateEvent();
  const { title, layer } = draft;
  const patch = (next: Partial<QuickDraft>) => setQuickDraft({ ...draft, ...next });
  const [guestIds, setGuestIds] = useState<string[]>([]);
  const [roomId, setRoomId] = useState('');
  const [pickRoom, setPickRoom] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const createKey = useFormIdempotencyKey(true, `${draft.id}:${draft.date}:${draft.startHour}:${draft.endHour}`);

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
  const room = rooms.find((r) => r.id === roomId);

  const layerItems = calendarLayerItems(currentUser, teams).filter(
    (l) => l.id === 'personal' || (l.id === 'team' && !isGuest && callerTeams.length > 0),
  );
  const people = useMemo(() => users.filter((u) => u.id !== callerId), [users, callerId]);
  const setTimes = (startHour: number, endHour: number) => patch({ startHour, endHour });
  const endOptions = useMemo(() => {
    const out = [];
    for (let h = draft.startHour + 0.5; h <= 24; h += 0.5) out.push({ value: String(h), label: formatHour(h % 24) });
    return out;
  }, [draft.startHour]);

  const moreOptions = () => {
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
    if (!trimmed || submitting.current) return;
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
    try {
      await createEvent.mutateAsync({ body, idempotencyKey: createKey.getKey() });
      createKey.reset();
      setQuickDraft(null);
      onSaved(draft.date);
      showToast(`Created “${trimmed}”`, undefined, 'success');
    } catch (err) {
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
    if (e.key !== 'Enter') return;
    e.preventDefault();
    void save();
  };

  const layerItem = layerItems.find((l) => l.id === layer) ?? layerItems[0];
  const clashName = clashes[0] ? (users.find((u) => u.id === clashes[0].userId)?.name.split(' ')[0] ?? 'A guest') : '';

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
        className="mt-1 w-full bg-transparent py-1 text-lg font-semibold leading-snug outline-none placeholder:text-muted-foreground/70"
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

      {!isGuest && <QuickCreateGuests people={people} ids={guestIds} onChange={setGuestIds} onSubmit={() => void save()} />}
      {clashes.length > 0 ? (
        <p data-guest-status className={`ml-7 flex items-center gap-2 text-xs ${toneClass('yellow')} text-[var(--ce-text)]`}>
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ce-bar)]" />
          <span className="min-w-0 flex-1 truncate">
            {clashName}
            {clashes.length > 1 ? ` and ${clashes.length - 1} more are` : ' is'} busy{' '}
            {formatInstantRange(clashes[0].startAt, clashes[0].endAt, timeZone)}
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
      ) : freeBusy.data && guestIds.length > 0 ? (
        <p data-guest-status className={`ml-7 flex items-center gap-1.5 text-xs ${toneClass('green')} text-[var(--ce-text)]`}>
          <Check className="h-3.5 w-3.5" />
          Everyone is free
        </p>
      ) : null}

      {!isGuest && rooms.length > 0 && (
        <PopoverRow icon={<Building2 />}>
          {room ? (
            <span className="inline-flex h-6 items-center gap-1 rounded-full bg-muted pl-2.5 pr-1 text-xs">
              {room.name}
              <button
                type="button"
                onClick={() => setRoomId('')}
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-border hover:text-foreground cursor-pointer"
              >
                <X className="h-3 w-3" />
                <span className="sr-only">Remove room</span>
              </button>
            </span>
          ) : pickRoom ? (
            <div role="group" aria-label="Free rooms" className="-ml-1.5 rounded-[10px] p-1 ring-1 ring-border">
              {open.length === 0 && <p className="px-1.5 py-1 text-xs text-muted-foreground">No room is free then</p>}
              {open.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setRoomId(r.id)}
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px] transition-colors duration-150 hover:bg-muted cursor-pointer"
                >
                  <span className="min-w-0 flex-1 truncate">{r.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{`${r.floor} · ${r.capacity} seats`}</span>
                </button>
              ))}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setPickRoom(true)}
              className="-mx-1.5 rounded-md px-1.5 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground cursor-pointer"
            >
              Add room
            </button>
          )}
        </PopoverRow>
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
