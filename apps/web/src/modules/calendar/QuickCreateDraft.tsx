import React, { useEffect, useRef } from 'react';
import { Popover } from '@base-ui/react/popover';
import { COLOR_STYLES } from '../../lib/calendarTone';
import { formatHour } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { LAYER_COLOR_MAP } from './calendarMappers';
import type { HourScale } from './hourScale';
import { EVENT_POPOVER_SURFACE } from './eventPopoverSurface';
import { QuickCreateForm, type QuickCreateFormProps } from './QuickCreateForm';
import { useDraggingDraft } from './useRangeDrag';

/** What the Calendar hands every day column so a draft there can save. */
export type QuickCreateContext = Omit<QuickCreateFormProps, 'draft' | 'onHandOff'>;
type DraftProps = QuickCreateContext & { dateIso: string; scale: HourScale };

/** The block a click or a drag drafts in a day column, where the event will land, with its form beside it. */
export const QuickCreateDraft: React.FC<DraftProps> = ({ dateIso, scale, ...formProps }) => {
  const draft = useCalendarUiStore((s) => s.quickDraft);
  const setQuickDraft = useCalendarUiStore((s) => s.setQuickDraft);
  const draggingId = useDraggingDraft((s) => s.id);
  const anchor = useRef<HTMLDivElement>(null);
  const handedOff = useRef(false);
  if (!draft || draft.date !== dateIso) return null;
  const dragging = draggingId === draft.id;
  const top = scale.y(draft.startHour);
  const height = Math.max(scale.y(Math.min(draft.endHour, 24)) - top, 18);

  return (
    <Popover.Root
      open={!dragging}
      onOpenChange={(open, details) => {
        // A press on the draft block itself is not a press outside the draft.
        if (details.reason === 'outside-press' && anchor.current?.contains(details.event.target as Node)) return;
        if (!open) setQuickDraft(null);
      }}
    >
      <div
        ref={anchor}
        aria-hidden
        data-quick-draft
        style={{ top: `${top + 1}px`, height: `${height - 2}px` }}
        className={`absolute left-[3px] right-[4px] z-20 overflow-hidden rounded-[6px] pl-2.5 pr-2 py-1 text-xs leading-4 shadow-lg ring-2 ring-[var(--ce-bar)] ${dragging ? '' : 'transition-[top,height] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]'} ${COLOR_STYLES[LAYER_COLOR_MAP[draft.layer]]}`}
      >
        <span className="absolute inset-y-0 left-0 w-1 bg-[var(--ce-bar)]" />
        <span className="block truncate font-semibold">{draft.title.trim() || '(No title)'}</span>
        <span className="block tabular-nums">{`${formatHour(draft.startHour)}–${formatHour(draft.endHour % 24)}`}</span>
      </div>
      <Popover.Portal>
        <Popover.Positioner anchor={anchor} side="right" sideOffset={8} align="start" className="z-40">
          <Popover.Popup
            aria-label="New event"
            initialFocus={() => document.querySelector<HTMLElement>('[data-quick-title]')}
            finalFocus={() => {
              const back = !handedOff.current;
              handedOff.current = false;
              return back;
            }}
            className={EVENT_POPOVER_SURFACE}
          >
            <QuickCreateForm key={draft.id} draft={draft} {...formProps} onHandOff={() => (handedOff.current = true)} />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
};

/** Opens a one-hour draft at a clicked slot. */
export function startQuickDraft(date: string, hour: number): void {
  useCalendarUiStore.getState().setQuickDraft({ id: Date.now(), date, startHour: hour, endHour: Math.min(hour + 1, 24), title: '', layer: 'personal' });
}

/** Drops the draft when its view goes away, so Back and return never bring back half of it. */
export function useDropQuickDraftOnLeave(): void {
  useEffect(() => () => useCalendarUiStore.getState().setQuickDraft(null), []);
}
