import React, { useRef } from 'react';
import { Popover } from '@base-ui/react/popover';
import { COLOR_STYLES } from '../../lib/calendarTone';
import { formatHour } from '../../lib/schedule';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { LAYER_COLOR_MAP } from './calendarMappers';
import type { HourScale } from './hourScale';
import { QuickCreateForm, type QuickCreateFormProps } from './QuickCreateForm';

/** What the Calendar hands every day column so a draft there can save. */
export type QuickCreateContext = Omit<QuickCreateFormProps, 'draft'>;
type DraftProps = QuickCreateContext & { dateIso: string; scale: HourScale };

/** The block a click drafts in a day column, where the event will land, with its form beside it. */
export const QuickCreateDraft: React.FC<DraftProps> = ({ dateIso, scale, ...formProps }) => {
  const draft = useCalendarUiStore((s) => s.quickDraft);
  const setQuickDraft = useCalendarUiStore((s) => s.setQuickDraft);
  const anchor = useRef<HTMLDivElement>(null);
  if (!draft || draft.date !== dateIso) return null;
  const top = scale.y(draft.startHour);
  const height = Math.max(scale.y(Math.min(draft.endHour, 24)) - top, 18);

  return (
    <Popover.Root open onOpenChange={(open) => !open && setQuickDraft(null)}>
      <div
        ref={anchor}
        aria-hidden
        data-quick-draft
        style={{ top: `${top + 1}px`, height: `${height - 2}px` }}
        className={`absolute left-[3px] right-[4px] z-20 overflow-hidden rounded-[6px] pl-2.5 pr-2 py-1 text-xs leading-4 shadow-lg ring-2 ring-[var(--ce-bar)] transition-[top,height] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${COLOR_STYLES[LAYER_COLOR_MAP[draft.layer]]}`}
      >
        <span className="absolute inset-y-0 left-0 w-1 bg-[var(--ce-bar)]" />
        <span className="block truncate font-semibold">{draft.title.trim() || '(No title)'}</span>
        <span className="block tabular-nums opacity-80">{`${formatHour(draft.startHour)}–${formatHour(draft.endHour % 24)}`}</span>
      </div>
      <Popover.Portal>
        <Popover.Positioner anchor={anchor} side="right" sideOffset={8} align="start" className="z-40">
          <Popover.Popup
            aria-label="New event"
            initialFocus={() => document.querySelector<HTMLElement>('[data-quick-title]')}
            className="w-88 rounded-[14px] border border-border bg-popover p-4 text-popover-foreground shadow-lg outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:scale-[0.96] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.96] data-[ending-style]:opacity-0"
          >
            <QuickCreateForm key={draft.id} draft={draft} {...formProps} />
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
