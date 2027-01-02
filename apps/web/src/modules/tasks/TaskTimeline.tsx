import React, { useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { cn } from '../../lib/cn';
import { formatDateRange, formatTaskDueDate, isTaskOverdue, type TimelineWindow } from '../../lib/taskDates';
import { useElementWidth } from '../../lib/useElementWidth';
import type { TaskItem } from '../../types/achilles';
import { STATUS_TEXT, STATUS_TONE_CLASS, TypeIcon } from './taskVisuals';

export interface TimelineGroup {
  epic: TaskItem;
  children: TaskItem[];
  pct: number;
  totalCount: number;
}

export interface TaskTimelineProps {
  groups: TimelineGroup[];
  unlinked: TaskItem[];
  window: TimelineWindow;
  selectedId: string | null;
  onOpen: (id: string) => void;
  /** Labelled sections of plain rows after the epics, such as My work by project. */
  sections?: { key: string; label: React.ReactNode; tasks: TaskItem[] }[];
  /** Narrow the days to the panel instead of scrolling sideways; day numbers thin out to Mondays. */
  fit?: boolean;
  emptyText?: string;
}

const DAY_MIN = 32;
const NAME_COL = 280;
// In a narrow panel (beside an open item) the names give up room to the days, down to this.
const NAME_COL_MIN = 140;
// Half the turned diamond's width, so a title beside it starts clear of it.
const DIAMOND_HALF = 7;
// Below this a bar keeps only its colour and the title sits beside it.
const LABEL_INSIDE_MIN = 120;

/** The block tone for a work item: epics purple, late work red, the rest in its status tone. */
export const workTone = (t: TaskItem) =>
  t.issueType === 'epic' ? 'cal-tone-purple' : isTaskOverdue(t.dueDate, t.completed, t.status) ? 'cal-tone-red' : STATUS_TONE_CLASS[t.status];

/** A Notion Calendar block: pastel fill, a thick bar on the left, the title in the deep shade. */
const Bar: React.FC<{ task: TaskItem; window: TimelineWindow; chartWidth: number; label: string; hint: string }> = ({
  task,
  window,
  chartWidth,
  label,
  hint,
}) => {
  const m = window.getBarMetrics(task.startDate, task.dueDate);
  if (!m) return null;
  const tone = workTone(task);
  // A title beside its bar or diamond goes to the side with more room and is cut there, never past the panel.
  const sideOf = (before: number, after: number) =>
    after >= before ? { className: 'left-full ml-2', maxWidth: after - 12 } : { className: 'right-full mr-2', maxWidth: before - 12 };
  if (m.isMilestone) {
    const at = (m.leftPercent / 100) * chartWidth;
    const side = sideOf(at - DIAMOND_HALF, chartWidth - at - DIAMOND_HALF);
    return (
      <span className={cn(tone, 'absolute inset-y-0 flex -translate-x-1/2 items-center')} style={{ left: `${m.leftPercent}%` }} title={hint}>
        <span className="h-2.5 w-2.5 shrink-0 rotate-45 rounded-[2px] bg-[var(--ce-bar)]" />
        <span className={cn('absolute truncate whitespace-nowrap text-xs text-fg-2', side.className)} style={{ maxWidth: Math.max(side.maxWidth, 0) }}>
          {label}
        </span>
      </span>
    );
  }
  const inside = (m.widthPercent / 100) * chartWidth >= LABEL_INSIDE_MIN;
  const before = (m.leftPercent / 100) * chartWidth;
  const after = chartWidth - ((m.leftPercent + m.widthPercent) / 100) * chartWidth;
  const side = sideOf(before, after);
  return (
    <span className="absolute inset-y-0 flex items-center" style={{ left: `${m.leftPercent}%`, width: `${m.widthPercent}%` }} title={hint}>
      <span
        className={cn(
          tone,
          'flex h-6 w-full min-w-1.5 items-center overflow-hidden rounded-[5px] border-l-[3px] border-[var(--ce-bar)] bg-[var(--ce-bg)] pl-1.5 pr-2 text-xs font-medium text-[var(--ce-text)]'
        )}
      >
        {inside && <span className="truncate">{label}</span>}
      </span>
      {!inside && (
        <span className={cn('absolute truncate whitespace-nowrap text-xs text-fg-2', side.className)} style={{ maxWidth: Math.max(side.maxWidth, 0) }}>
          {label}
        </span>
      )}
    </span>
  );
};

/**
 * The roadmap: epics with their tasks as bars over the days. Borderless like the list; the names
 * stay pinned on the left while the days scroll, weekends are faintly shaded and today is the red
 * day with a red line, as in Calendar.
 */
export const TaskTimeline: React.FC<TaskTimelineProps> = ({ groups, unlinked, window, selectedId, onOpen, sections = [], fit, emptyText }) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [chartRef, chartWidth] = useElementWidth<HTMLDivElement>();
  const [rootRef, rootWidth] = useElementWidth<HTMLDivElement>();
  const nameCol = fit && rootWidth > 0 ? Math.max(NAME_COL_MIN, Math.min(NAME_COL, Math.round(rootWidth * 0.3))) : NAME_COL;
  const months = useMemo(() => {
    const out: { key: string; label: string; span: number }[] = [];
    for (const d of window.days) {
      const last = out[out.length - 1];
      if (last && last.key === `${d.year}-${d.monthShort}`) last.span += 1;
      else out.push({ key: `${d.year}-${d.monthShort}`, label: `${d.monthShort} ${d.year}`, span: 1 });
    }
    return out;
  }, [window]);
  const dayPct = 100 / window.totalDays;

  // Below about 22 px a day has no room for its number, so only Mondays and today keep theirs.
  const roomy = !fit || chartWidth / window.totalDays >= 22;

  if (groups.length === 0 && unlinked.length === 0 && sections.every((s) => s.tasks.length === 0))
    return <p className="py-12 text-center text-[13px] text-fg-3">{emptyText ?? 'No epics or tasks with dates match this view.'}</p>;

  const label = (key: string, text: React.ReactNode, tasks: TaskItem[]) => (
    <div key={key} role="rowgroup">
      <div role="row" className="flex h-9">
        {/* Full row height, or the day grid behind shows through above the label once scrolled sideways. */}
        <div role="rowheader" className="sticky left-0 z-20 flex shrink-0 items-end bg-background pb-1.5 pl-1 text-xs font-medium text-fg-3 shadow-[inset_-1px_0_0_var(--border)]" style={{ width: nameCol }}>
          {text}
        </div>
      </div>
      {tasks.map((c) => row(c, 12))}
    </div>
  );

  const row = (task: TaskItem, indent: number, extra?: React.ReactNode, trailing?: React.ReactNode) => {
    const selected = selectedId === task.id;
    const isEpic = task.issueType === 'epic';
    return (
      <div
        key={task.id}
        role="row"
        aria-selected={selected}
        onClick={() => onOpen(task.id)}
        className="group/tl flex h-10 cursor-pointer"
      >
        <div role="rowheader" className="sticky left-0 z-20 shrink-0 bg-background" style={{ width: nameCol }}>
          <div
            className={cn(
              'flex h-full min-w-0 items-center gap-2 pr-3 shadow-[inset_-1px_0_0_var(--border)] transition-colors duration-100',
              selected ? 'bg-brand-soft' : 'group-hover/tl:bg-hover'
            )}
            style={{ paddingLeft: indent }}
          >
            {extra}
            <TypeIcon type={task.issueType} className="h-3.5 w-3.5" />
            <span className="shrink-0 text-[13px] tabular-nums text-fg-3">{task.key}</span>
            {/* The title is the keyboard way in; the whole row stays clickable for the mouse. */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpen(task.id);
              }}
              className={cn(
                'min-w-0 truncate rounded-sm text-left text-[13px] cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                isEpic ? 'font-medium text-foreground' : 'text-fg-2'
              )}
            >
              {task.title}
            </button>
            {trailing && <span className="ml-auto shrink-0 text-xs tabular-nums text-fg-3">{trailing}</span>}
          </div>
        </div>
        <div
          role="cell"
          className={cn('relative min-w-0 flex-1 transition-colors duration-100', selected ? 'bg-brand-soft' : 'group-hover/tl:bg-hover')}
        >
          <Bar
            task={task}
            window={window}
            chartWidth={chartWidth}
            label={task.title}
            hint={`${task.key ? `${task.key} · ` : ''}${isEpic ? 'Epic' : STATUS_TEXT[task.status]} · ${
              task.startDate ? formatDateRange(task.startDate, task.dueDate) : `Due ${formatTaskDueDate(task.dueDate)}`
            }`}
          />
        </div>
      </div>
    );
  };

  return (
    <div role="table" aria-label="Timeline" className="relative min-h-0 flex-1 overflow-auto">
      <div ref={rootRef} className={cn('relative', fit && 'flex min-h-full flex-col')} style={{ minWidth: fit ? undefined : nameCol + window.totalDays * DAY_MIN }}>
        {/* Header: months over days, pinned above the rows. */}
        <div role="row" className="sticky top-0 z-30 flex bg-background shadow-[inset_0_-1px_0_var(--border)]">
          <div className="sticky left-0 z-10 flex shrink-0 items-end bg-background pb-2 text-[13px] tabular-nums text-fg-3 shadow-[inset_-1px_0_0_var(--border)]" style={{ width: nameCol }}>
            {formatDateRange(window.startIso, window.endIso)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex h-7 items-end">
              {months.map((m) => (
                <span key={m.key} style={{ width: `${m.span * dayPct}%` }} className="truncate px-1.5 text-[13px] font-medium text-foreground">
                  {m.label}
                </span>
              ))}
            </div>
            <div className="flex h-8 items-center">
              {window.days.map((d) => (
                <span key={d.iso} style={{ width: `${dayPct}%` }} className="flex justify-center" title={d.iso}>
                  <span
                    className={cn(
                      'inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] px-0.5 text-[11px] tabular-nums',
                      d.isToday ? 'cal-tone-red bg-[var(--ce-bar)] font-semibold text-white' : d.isWeekend ? 'text-fg-3/70' : 'text-fg-3'
                    )}
                  >
                    {roomy || d.isToday || new Date(`${d.iso}T00:00:00`).getDay() === 1 ? d.dayNum : ''}
                  </span>
                </span>
              ))}
            </div>
          </div>
        </div>

        <div className={cn('relative', fit && 'flex-1')}>
          {/* Day grid: weekend shading, month edges and today's line, drawn once behind every row. */}
          <div ref={chartRef} aria-hidden="true" className={cn('pointer-events-none absolute inset-y-0 right-0 flex', fit && 'shadow-[inset_1px_0_0_var(--border)]')} style={{ left: nameCol }}>
            {window.days.map((d, i) => (
              <span
                key={d.iso}
                style={{ width: `${dayPct}%` }}
                className={cn('h-full', d.isWeekend && 'bg-hover/60', d.isFirstOfMonth && i > 0 && 'shadow-[inset_1px_0_0_var(--border)]')}
              />
            ))}
            {window.todayPercent !== null && (
              <span className="cal-tone-red absolute inset-y-0 w-px bg-[var(--ce-bar)]" style={{ left: `${window.todayPercent}%` }} />
            )}
          </div>

          {groups.map(({ epic, children, pct }) => {
            const open = !collapsed[epic.id];
            return (
              <div key={epic.id} role="rowgroup">
                {row(
                  epic,
                  4,
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setCollapsed((c) => ({ ...c, [epic.id]: open }));
                    }}
                    aria-expanded={open}
                    aria-label={open ? `Collapse ${epic.title}` : `Expand ${epic.title}`}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-3 cursor-pointer transition-colors duration-150 hover:bg-hover hover:text-foreground"
                  >
                    <ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-200 ease-[cubic-bezier(0.23,1,0.32,1)]', open && 'rotate-90')} />
                  </button>,
                  `${pct}%`
                )}
                {open && children.map((c) => row(c, 36))}
              </div>
            );
          })}

          {unlinked.length > 0 && label('__unlinked__', 'No epic', unlinked)}
          {sections.filter((sec) => sec.tasks.length > 0).map((sec) => label(sec.key, sec.label, sec.tasks))}
        </div>
      </div>
    </div>
  );
};
