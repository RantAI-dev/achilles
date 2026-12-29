// Drag a range: press on an empty slot, drag, and the quick create form opens with that range.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { eventRow } from './calendarFocus.harness';
import { installLayoutStubs, mountView, restoreLayoutStubs, scroller, stubRect, teamBusyHandlers } from './calendarFullDay.harness';
import { openAllHours } from './openAllHours';

beforeEach(() => {
  installLayoutStubs();
  openAllHours();
});
afterEach(() => {
  cleanup();
  restoreLayoutStubs();
});

const saveHandler = {
  'POST /v1/calendar/events': (req: { body: unknown }) => Response.json(eventRow(req.body as Record<string, unknown>), { status: 201 }),
};

const slot = (hour: string) => screen.getByRole('button', { name: `Schedule on Tue, Dec 15 at ${hour}` });
const draftText = () => document.querySelector('[data-quick-draft]')?.textContent;
// The column starts at y 0 in the test DOM, so an hour's y is its row height times the hour.
const hourPx = () => parseFloat(slot('10:00').style.height);
const yOf = (hour: number) => hour * hourPx();
const pointer = (type: string, hour: number) => act(() => void window.dispatchEvent(new PointerEvent(type, { clientY: yOf(hour), bubbles: true })));

/** Presses at `from`, moves through `to`, and leaves the button down. */
async function dragFrom(from: number, to: number[]) {
  const press = slot(`${String(Math.floor(from)).padStart(2, '0')}:00`);
  fireEvent.pointerDown(press, { button: 0, pointerType: 'mouse', clientY: yOf(from) });
  for (const hour of to) await pointer('pointermove', hour);
  return press;
}

describe('drag a range', () => {
  it('drafts the dragged range, opens the form on release and saves its length', async () => {
    const { calls } = await mountView('day', '2026-12-15', { handlers: { ...teamBusyHandlers([]), ...saveHandler } });
    await dragFrom(11.05, [11.6, 12.4, 13.45]);
    expect(draftText()).toContain('11:00–13:30');
    expectAbsent(screen.queryByRole('dialog', { name: 'New event' }));

    await pointer('pointerup', 13.45);
    const form = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(form).getByRole('combobox', { name: 'End time' }).textContent).toContain('13:30');
    expect(draftText()).toContain('11:00–13:30');

    const user = userEvent.setup();
    await user.type(within(form).getByRole('textbox', { name: 'Title' }), 'Design review{Enter}');
    await waitFor(() => expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/calendar/events')?.body).toMatchObject({
      startLocal: '2026-12-15T11:00:00',
      durationMinutes: 150,
    }));
  });

  it('keeps the dragged range when the release leaves a click on the pressed slot', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    const press = await dragFrom(11.05, [12.4]);
    // The browser sends the click before React renders the form the release opens.
    act(() => {
      window.dispatchEvent(new PointerEvent('pointerup', { clientY: yOf(12.4), bubbles: true }));
      fireEvent.click(press);
    });
    await screen.findByRole('dialog', { name: 'New event' });
    expect(draftText()).toContain('11:00–12:30');
  });

  it('drags upward and keeps a quarter-hour end in the form', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    await dragFrom(15.6, [15.1, 14.6]);
    expect(draftText()).toContain('14:30–15:45');
    await pointer('pointerup', 14.6);
    const form = await screen.findByRole('dialog', { name: 'New event' });
    expect(within(form).getByRole('combobox', { name: 'Start time' }).textContent).toContain('14:30');
    expect(within(form).getByRole('combobox', { name: 'End time' }).textContent).toContain('15:45');
  });

  it('drops the range on Escape, and the release after it drafts nothing', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    const press = await dragFrom(9.1, [10.2]);
    expect(draftText()).toContain('09:00–10:15');
    await act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expectAbsent(document.querySelector('[data-quick-draft]'));
    await pointer('pointerup', 10.2);
    // The browser then sends a click to the pressed slot; it must not draft the slot's hour.
    fireEvent.click(press);
    expectAbsent(document.querySelector('[data-quick-draft]'));
    expectAbsent(screen.queryByRole('dialog', { name: 'New event' }));
  });

  it('leaves the next click alone when the release left no click behind', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    await dragFrom(9.1, [10.2]);
    await act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    // Released over another element: the browser sends no click to a slot.
    await pointer('pointerup', 10.2);
    fireEvent.pointerDown(slot('12:00'), { button: 0, pointerType: 'mouse', clientY: yOf(12.1) });
    await pointer('pointerup', 12.1);
    fireEvent.click(slot('12:00'));
    await screen.findByRole('dialog', { name: 'New event' });
    expect(draftText()).toContain('12:00–13:00');
  });

  it('keeps a press that barely moves a click, and ignores touch', async () => {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    const press = await dragFrom(16.2, [16.21]);
    await pointer('pointerup', 16.21);
    fireEvent.click(press);
    await screen.findByRole('dialog', { name: 'New event' });
    expect(draftText()).toContain('16:00–17:00');
    cleanup();

    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    fireEvent.pointerDown(slot('10:00'), { button: 0, pointerType: 'touch', clientY: yOf(10) });
    await pointer('pointermove', 12);
    expectAbsent(document.querySelector('[data-quick-draft]'));
    await pointer('pointerup', 12);
  });
});

describe('drag near an edge', () => {
  const frames = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 80)));
  const at = (type: string, y: number) => act(() => void window.dispatchEvent(new PointerEvent(type, { clientY: y, bubbles: true })));
  /** The grid scrolled to 300 px, with the press 20 px from its sticky header or from its bottom. */
  async function pressNearEdges(hour: number, edge: 'top' | 'bottom') {
    await mountView('day', '2026-12-15', { handlers: teamBusyHandlers([]) });
    const grid = scroller('day');
    const y = yOf(hour);
    const top = edge === 'top' ? y - 70 : y - 400;
    stubRect(grid, top, edge === 'top' ? y + 400 : y + 20);
    const header = grid.querySelector<HTMLElement>('[data-sticky-header]');
    if (header) stubRect(header, top, edge === 'top' ? y - 20 : top + 50);
    grid.scrollTop = 300;
    fireEvent.pointerDown(slot(`${String(Math.floor(hour)).padStart(2, '0')}:00`), { button: 0, pointerType: 'mouse', clientY: y });
    return { grid, y };
  }

  it('does not scroll up while the drag goes down from a press under the header', async () => {
    const { grid, y } = await pressNearEdges(9.1, 'top');
    await at('pointermove', y + 6);
    await frames();
    expect(grid.scrollTop).toBe(300);
    expect(draftText()).toContain('09:00–09:15');
    await at('pointermove', y - 30);
    await frames();
    expect(grid.scrollTop).toBeLessThan(300);
    await at('pointerup', y - 30);
  });

  it('does not scroll down while the drag goes up from a press near the bottom', async () => {
    const { grid, y } = await pressNearEdges(9.1, 'bottom');
    await at('pointermove', y - 12);
    await frames();
    expect(grid.scrollTop).toBe(300);
    await at('pointermove', y + 30);
    await frames();
    expect(grid.scrollTop).toBeGreaterThan(300);
    await at('pointerup', y + 30);
  });
});
