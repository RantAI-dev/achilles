import { create } from 'zustand';
import {
  DEFAULT_PRIMARY_TIMEZONE,
  DEFAULT_SECONDARY_TIMEZONE,
  type SecondaryTimezoneId,
  type TimezoneId,
} from '../lib/schedule';
import type { CalendarLayer, CalendarViewMode } from '../types/achilles';
import { registerStoreReset } from './resetRegistry';
import type { StateUpdater } from './uiStore';

/** What a caller outside the Calendar can preset in the "New event" form. */
export interface CreateEventPrefill {
  date?: string;
  startHour?: number;
  roomId?: string;
  title?: string;
  attendeeIds?: string[];
  durationHours?: number;
  layer?: CalendarLayer;
}

/** The slot a click on the grid is drafting, in the viewer's wall clock; its popover saves it. */
export interface QuickDraft {
  /** A new click is a new draft, even on the same slot: the form starts empty again. */
  id: number;
  date: string;
  startHour: number;
  endHour: number;
  /** Shown on the draft block while it is typed. */
  title: string;
  layer: CalendarLayer;
}

/** An event to open from outside the Calendar: a notification target (`parentId` is the series master). */
export interface CalendarFocusEvent {
  id: string;
  parentId: string | null;
}

/**
 * The Calendar's view state, out of AchillesContext (W3-2w). Calendar data lives in the query hooks
 * of apps/web/src/api/queries/useCalendar.ts; this store holds only what the views show and where.
 * `primaryTimezone`, `secondaryTimezone` and `showNonWorkingDays` are the persisted preferences.
 */
export interface CalendarUiState {
  layers: Record<CalendarLayer, boolean>;
  /** The day the user picked; '' while none was picked, so the Calendar shows the zone's today. */
  selectedDate: string;
  viewMode: CalendarViewMode;
  showNonWorkingDays: boolean;
  primaryTimezone: TimezoneId;
  secondaryTimezone: SecondaryTimezoneId;
  createEventModalOpen: boolean;
  createEventPrefill: CreateEventPrefill | null;
  /** Set by a calendar notification; the Calendar jumps to the event, opens it, then clears this. */
  focusEvent: CalendarFocusEvent | null;
  /** The date and view when the focus was asked for; a later change means the user moved on. */
  focusFrom: { selectedDate: string; viewMode: CalendarViewMode } | null;
  /** Set by the profile card's "View Calendar"; the Calendar overlays this person's free/busy. */
  viewedUserId: string | null;
  toggleLayer: (layer: CalendarLayer) => void;
  setSelectedDate: (value: StateUpdater<string>) => void;
  setViewMode: (value: StateUpdater<CalendarViewMode>) => void;
  setShowNonWorkingDays: (value: StateUpdater<boolean>) => void;
  setPrimaryTimezone: (value: TimezoneId) => void;
  setSecondaryTimezone: (value: SecondaryTimezoneId) => void;
  openCreateEventModal: (prefill?: CreateEventPrefill) => void;
  setCreateEventModalOpen: (open: boolean) => void;
  quickDraft: QuickDraft | null;
  setQuickDraft: (draft: QuickDraft | null) => void;
  focusCalendarEvent: (id: string, parentId: string | null) => void;
  clearFocusEvent: () => void;
  viewUserCalendar: (userId: string) => void;
  clearViewedUser: () => void;
}

function resolveUpdate<T>(next: StateUpdater<T>, prev: T): T {
  return typeof next === 'function' ? (next as (prev: T) => T)(prev) : next;
}

function viewDefaults() {
  return {
    layers: { personal: true, team: true, rooms: true } as Record<CalendarLayer, boolean>,
    // '' = no day picked: the Calendar derives the shown day from the zone's today, so it opens
    // there and rolls at the zone midnight, while a day the user picked stays picked.
    selectedDate: '',
    viewMode: 'week' as CalendarViewMode,
    createEventModalOpen: false,
    createEventPrefill: null,
    quickDraft: null as QuickDraft | null,
    focusEvent: null as CalendarFocusEvent | null,
    focusFrom: null as CalendarUiState['focusFrom'],
    viewedUserId: null as string | null,
  };
}

export const useCalendarUiStore = create<CalendarUiState>()((set) => ({
  ...viewDefaults(),
  showNonWorkingDays: false,
  primaryTimezone: DEFAULT_PRIMARY_TIMEZONE,
  secondaryTimezone: DEFAULT_SECONDARY_TIMEZONE,
  toggleLayer: (layer) => set((s) => ({ layers: { ...s.layers, [layer]: !s.layers[layer] } })),
  setSelectedDate: (value) => set((s) => ({ selectedDate: resolveUpdate(value, s.selectedDate) })),
  setViewMode: (value) => set((s) => ({ viewMode: resolveUpdate(value, s.viewMode) })),
  setShowNonWorkingDays: (value) => set((s) => ({ showNonWorkingDays: resolveUpdate(value, s.showNonWorkingDays) })),
  setPrimaryTimezone: (primaryTimezone) => set({ primaryTimezone }),
  setSecondaryTimezone: (secondaryTimezone) => set({ secondaryTimezone }),
  openCreateEventModal: (prefill) => set({ createEventModalOpen: true, createEventPrefill: prefill ?? null }),
  setCreateEventModalOpen: (open) =>
    set((s) => ({ createEventModalOpen: open, createEventPrefill: open ? s.createEventPrefill : null })),
  setQuickDraft: (quickDraft) => set({ quickDraft }),
  focusCalendarEvent: (id, parentId) =>
    set((s) => ({ focusEvent: { id, parentId }, focusFrom: { selectedDate: s.selectedDate, viewMode: s.viewMode } })),
  clearFocusEvent: () => set({ focusEvent: null, focusFrom: null }),
  viewUserCalendar: (userId) => set({ viewedUserId: userId }),
  clearViewedUser: () => set({ viewedUserId: null }),
}));

/** Loads the persisted preferences once at start (the provider reads them from storage). */
export function initCalendarUiStore(prefs: {
  primaryTimezone?: TimezoneId;
  secondaryTimezone?: SecondaryTimezoneId;
  showNonWorkingDays?: boolean;
}): void {
  useCalendarUiStore.setState({
    primaryTimezone: prefs.primaryTimezone ?? DEFAULT_PRIMARY_TIMEZONE,
    secondaryTimezone: prefs.secondaryTimezone ?? DEFAULT_SECONDARY_TIMEZONE,
    showNonWorkingDays: prefs.showNonWorkingDays ?? false,
  });
}

// A persona switch or demo reset returns to today's week; the preferences stay.
registerStoreReset(() => {
  useCalendarUiStore.setState(viewDefaults());
});
