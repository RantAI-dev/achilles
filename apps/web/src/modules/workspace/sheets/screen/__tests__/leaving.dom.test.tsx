// What the editor does about its open edit when it is taken away, also under strict mode.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { createRef, StrictMode } from 'react';
import type { Controller } from '../controller';
import { SheetEditor } from '../SheetEditor';
import type { LostText, SheetLeave } from '../types';
import { at, person, room, useGridSize } from './support/mount';

useGridSize(beforeAll, afterAll);

async function strict() {
  const given = room();
  const me = await person(given.h, 'ada');
  const lost: LostText[] = [];
  const leave = createRef<SheetLeave>();
  let writes = 0;
  let controller!: Controller;
  const clipboard = { copy() {}, cut() {}, paste() {}, open: (opened: Controller) => ((controller = opened), () => {}) };
  given.h.room.doc.getMap('sheets').observeDeep((events) => {
    writes += events.filter((event) => event.path.at(-1) === 'cells').length;
  });
  const view = render(
    <StrictMode>
      <SheetEditor
        session={me.session}
        me={{ id: 'ada', displayName: 'Ada' }}
        text={given.text}
        startCalc={given.calc.start}
        leave={leave}
        clipboard={clipboard}
        onLost={(told) => lost.push(told)}
      />
    </StrictMode>,
  );
  const input = () => view.container.querySelector<HTMLTextAreaElement>('[data-grid-scroller] textarea')!;
  const settle = async () => {
    await act(() => given.h.settle());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 180)));
    await act(() => given.h.settle());
  };
  await waitFor(() => expect(input() !== null).toBe(true));
  await settle();
  const open = (value: string) => {
    const surface = input().parentElement as HTMLElement;
    const press = { ...at(2, 2), button: 0, pointerId: 1, pointerType: 'mouse' };
    fireEvent.pointerDown(surface, press);
    fireEvent.pointerUp(surface, press);
    fireEvent.input(input(), { target: { value } });
  };
  return { ...view, given, leave, lost, open, settle, writes: () => writes, controller: () => controller };
}

describe('an editor in strict mode', () => {
  test('writes nothing and hands nothing on as it mounts', async () => {
    const view = await strict();
    expect([view.writes(), view.lost]).toEqual([0, []]);
  });

  test('keeps its notices on itself while it is still there', async () => {
    const view = await strict();
    view.open('Half');
    await act(() => void view.given.h.room.setRole('ada', 'viewer'));
    await view.settle();
    expect(view.getByRole('region', { name: 'Notices' }).textContent).toContain('Half');
    expect(view.lost).toEqual([]);
  });

  test('writes the open edit once as it goes', async () => {
    const view = await strict();
    view.open('Travel');
    view.unmount();
    await view.settle();
    expect([view.writes(), view.lost]).toEqual([1, []]);
  });

  test('writes on request, and says when it cannot', async () => {
    const view = await strict();
    await act(() => void view.given.text.setStatus('failed'));
    view.open('=1+1');
    let wrote = true;
    act(() => void (wrote = view.leave.current!.write()));
    expect(wrote).toBe(false);
    view.open('Travel');
    act(() => void (wrote = view.leave.current!.write()));
    await view.settle();
    expect([wrote, view.writes()]).toEqual([true, 1]);
  });

  test('says which sheet is open, and whether a change is still being written', async () => {
    const view = await strict();
    const handle = view.leave.current!;
    expect(handle.sheetId()).toBe(view.given.h.room.doc.getMap('sheets').keys().next().value!);
    expect(handle.writing()).toBe(false);
    view.controller().progress = { done: 0, total: 1 };
    expect(handle.writing()).toBe(true);
  });
});
