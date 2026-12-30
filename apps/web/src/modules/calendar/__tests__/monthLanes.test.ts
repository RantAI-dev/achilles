// Month cell lines: an empty lane line never hides an event while the cell still has room.
import { describe, expect, it } from 'bun:test';
import type { CalendarViewEvent } from '../calendarMappers';
import { layoutMonth, type MonthLine } from '../monthLanes';

const allDay = (id: string, startOn: string, endOn: string) =>
  ({ id, title: id, isAllDay: true, startOn, endOn, date: startOn, startHour: 0 }) as CalendarViewEvent;
const timed = (id: string, date: string, startHour: number) =>
  ({ id, title: id, isAllDay: false, date, startHour }) as CalendarViewEvent;
const week = (monday: string) =>
  Array.from({ length: 7 }, (_, i) => new Date(Date.parse(`${monday}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));
const read = (line: MonthLine) =>
  line.kind === 'bar' ? `bar ${line.event.id}${line.joinLeft ? ' <' : ''}${line.joinRight ? ' >' : ''}` : line.kind === 'row' ? `row ${line.event.id}` : line.kind;
const cell = (isos: string[], events: CalendarViewEvent[], iso: string, holiday?: string) => {
  const layout = layoutMonth(isos, events, (d) => d === holiday)[isos.indexOf(iso)];
  return { lines: layout.lines.map(read), hidden: layout.hidden };
};

describe('month cell lines', () => {
  it('lets timed rows use the lines that bars of earlier days leave empty', () => {
    const isos = week('2026-12-07');
    const events = [
      allDay('leave-a', '2026-12-07', '2026-12-08'),
      allDay('leave-b', '2026-12-07', '2026-12-08'),
      allDay('conference', '2026-12-08', '2026-12-10'),
      timed('standup', '2026-12-10', 9),
      timed('review', '2026-12-10', 15),
    ];
    expect(cell(isos, events, '2026-12-10')).toEqual({ lines: ['row standup', 'row review', 'bar conference <'], hidden: 0 });
    expect(cell(isos, events, '2026-12-09')).toEqual({ lines: ['gap', 'gap', 'bar conference < >'], hidden: 0 });
  });

  it('moves a bar whose lane is past the last line up to a free line, with its title', () => {
    const isos = week('2027-01-18');
    const four = ['a', 'b', 'c', 'd'].map((id) => allDay(id, '2027-01-18', '2027-01-19'));
    const events = [...four, allDay('warehouse', '2027-01-19', '2027-01-21')];
    expect(cell(isos, events, '2027-01-19')).toEqual({ lines: ['bar a <', 'bar b <', 'bar c <'], hidden: 2 });
    expect(cell(isos, events, '2027-01-20')).toEqual({ lines: ['bar warehouse >'], hidden: 0 });
    expect(cell(isos, events, '2027-01-21')).toEqual({ lines: ['bar warehouse <'], hidden: 0 });
  });

  it('keeps a bar that runs into a holiday on a line of its own there', () => {
    const isos = week('2026-12-07');
    // The three start the week before, so they keep the upper lanes.
    const three = ['a', 'b', 'c'].map((id) => allDay(id, '2026-12-05', '2026-12-07'));
    const events = [...three, allDay('handover', '2026-12-07', '2026-12-08')];
    expect(cell(isos, events, '2026-12-08', '2026-12-08')).toEqual({ lines: ['bar handover', 'holiday'], hidden: 0 });
    expect(cell(isos, events, '2026-12-07', '2026-12-08')).toEqual({ lines: ['bar a', 'bar b', 'bar c', 'bar handover'], hidden: 0 });
  });

  it('puts the holiday under the last bar, so a bar below a timed row keeps its line', () => {
    const isos = week('2026-12-07');
    const events = [
      allDay('leave-a', '2026-12-07', '2026-12-08'),
      allDay('leave-b', '2026-12-07', '2026-12-08'),
      allDay('conference', '2026-12-08', '2026-12-09'),
      timed('standup', '2026-12-09', 9),
    ];
    expect(cell(isos, events, '2026-12-08', '2026-12-09')).toEqual({ lines: ['bar leave-a <', 'bar leave-b <', 'bar conference >'], hidden: 0 });
    expect(cell(isos, events, '2026-12-09', '2026-12-09')).toEqual({ lines: ['row standup', 'gap', 'bar conference <', 'holiday'], hidden: 0 });
  });
});
