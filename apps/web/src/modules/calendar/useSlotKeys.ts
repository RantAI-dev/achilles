import { useCallback, useState, type KeyboardEvent } from 'react';
import { escapedAttributeValue } from './useGridScroll';

export interface SlotKeyInfo {
  key: string;
  dateIso?: string;
  hour: number;
  roomId?: string;
}

export type SlotGridMode = 'day' | 'week' | 'rooms';

interface UseSlotKeysArgs {
  slots: readonly SlotKeyInfo[];
  initialKey: string | null;
  mode: SlotGridMode;
}

interface UseSlotKeysResult {
  tabIndexFor: (key: string) => number;
  onSlotFocus: (key: string) => void;
  onGridKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/**
 * One tab stop for a grid of empty slots (roving tabindex): the initial slot until one is
 * focused, then the focused slot. Arrows move within the grid (hours along a day or room
 * column, days or rooms across), Home/End go to the first and last hour of the current
 * row, and Enter keeps the native button activation that opens the form.
 */
export function useSlotKeys({ slots, initialKey, mode }: UseSlotKeysArgs): UseSlotKeysResult {
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const activeKey = focusedKey && slots.some((s) => s.key === focusedKey) ? focusedKey : initialKey;

  const tabIndexFor = useCallback((key: string) => (key === activeKey ? 0 : -1), [activeKey]);
  const onSlotFocus = useCallback((key: string) => setFocusedKey(key), []);

  const onGridKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const key = event.key;
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
      const currentKey = (document.activeElement as HTMLElement | null)?.dataset?.slotKey;
      if (!currentKey) return;
      const current = slots.find((s) => s.key === currentKey);
      if (!current) return;

      const row =
        mode === 'rooms'
          ? slots.filter((s) => s.roomId === current.roomId)
          : slots.filter((s) => s.dateIso === current.dateIso);
      const byHour = (hour: number) => row.find((s) => s.hour === hour);
      const distinct = (pick: (s: SlotKeyInfo) => string | undefined) => {
        const seen: string[] = [];
        for (const slot of slots) {
          const value = pick(slot);
          if (value !== undefined && !seen.includes(value)) seen.push(value);
        }
        return seen;
      };

      let next: SlotKeyInfo | undefined;
      if (key === 'Home') {
        next = row.find((s) => s.hour === Math.min(...row.map((s) => s.hour)));
      } else if (key === 'End') {
        next = row.find((s) => s.hour === Math.max(...row.map((s) => s.hour)));
      } else if (key === 'ArrowDown' || key === 'ArrowUp') {
        const delta = key === 'ArrowDown' ? 1 : -1;
        if (mode === 'rooms') {
          const rooms = distinct((s) => s.roomId);
          const roomIndex = rooms.indexOf(current.roomId ?? '');
          next = slots.find((s) => s.roomId === rooms[roomIndex + delta] && s.hour === current.hour);
        } else {
          next = byHour(current.hour + delta);
        }
      } else {
        const delta = key === 'ArrowRight' ? 1 : -1;
        if (mode === 'week') {
          const dates = distinct((s) => s.dateIso);
          const dateIndex = dates.indexOf(current.dateIso ?? '');
          next = slots.find((s) => s.dateIso === dates[dateIndex + delta] && s.hour === current.hour);
        } else {
          next = byHour(current.hour + delta);
        }
      }
      if (!next) return;
      event.preventDefault();
      const selectorValue = escapedAttributeValue(next.key);
      event.currentTarget.querySelector<HTMLElement>(`[data-slot-key="${selectorValue}"]`)?.focus();
    },
    [slots, mode]
  );

  return { tabIndexFor, onSlotFocus, onGridKeyDown };
}
