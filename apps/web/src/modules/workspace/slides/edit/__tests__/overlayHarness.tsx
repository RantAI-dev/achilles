/* The overlay on a page of two boxes, with the selection held as the editor would hold it. */
import { useState } from 'react';
import { fireEvent, render } from '@testing-library/react';
import type { Page, SlideElement } from '../../deck';
import { emu, page, shape } from '../../stage/__tests__/slideFixtures';
import { Overlay, type OverlayProps } from '../Overlay';
import type { Placements } from '../transform';

/** `a` covers 10..210 by 20..120 on screen, `b` 400..500 by 300..400. */
export const a = shape('a');
export const b = shape('b', { frame: [emu(400), emu(300), emu(100), emu(100)] });

export interface Calls {
  select: string[][];
  place: [Placements, boolean][];
  drag: (Placements | null)[];
  edit: [string, unknown][];
  command: string[];
  clipboard: string[];
}

type Given = Partial<Pick<OverlayProps, 'page' | 'scale' | 'editable' | 'editing' | 'peers' | 'mac'>> & { selection?: readonly string[] };

export function mount(elements: readonly SlideElement[] = [a, b], given: Given = {}) {
  const calls: Calls = { select: [], place: [], drag: [], edit: [], command: [], clipboard: [] };
  const first: Page = given.page ?? page(elements);

  function Editor({ props }: { props: Given }) {
    const [selection, setSelection] = useState<readonly string[]>(given.selection ?? []);
    return (
      <Overlay
        page={props.page ?? first}
        scale={props.scale ?? 1}
        editable={props.editable ?? true}
        editing={props.editing}
        peers={props.peers}
        mac={props.mac ?? false}
        selection={selection}
        onSelect={(ids) => {
          calls.select.push([...ids]);
          setSelection(ids);
        }}
        onEdit={(id, point) => calls.edit.push([id, point])}
        onDrag={(places) => calls.drag.push(places)}
        onPlace={(places, { copy }) => calls.place.push([places, copy])}
        onCommand={(command) => calls.command.push(command)}
        onCopy={() => calls.clipboard.push('copy')}
        onCut={() => calls.clipboard.push('cut')}
        onPaste={() => calls.clipboard.push('paste')}
      />
    );
  }

  const view = render(<Editor props={given} />);
  const root = view.getByRole('application');
  const find = (selector: string) => view.container.querySelector<HTMLElement>(selector);
  const box = (id: string) => find(`button[data-id="${id}"]`) as HTMLButtonElement;
  const handle = (name: string) => find(`[data-handle="${name}"]`);

  type Init = Record<string, unknown>;
  const at = (x: number, y: number, init: Init = {}) => ({ clientX: x, clientY: y, pointerId: 1, button: 0, pointerType: 'mouse', ...init });
  const down = (x: number, y: number, init?: Init, target: Element = root) => fireEvent.pointerDown(target, at(x, y, init));
  const to = (x: number, y: number, init?: Init) => fireEvent.pointerMove(root, at(x, y, init));
  const up = (x: number, y: number, init?: Init) => fireEvent.pointerUp(root, at(x, y, init));
  const click = (x: number, y: number, init?: Init) => {
    down(x, y, init);
    up(x, y, init);
  };
  const drag = (from: [number, number], end: [number, number], init?: Init, target?: Element) => {
    down(from[0], from[1], init, target);
    to(end[0], end[1], init);
    up(end[0], end[1], init);
  };
  return {
    ...view,
    root,
    calls,
    box,
    handle,
    find,
    down,
    to,
    up,
    click,
    drag,
    selected: () => [...view.container.querySelectorAll('button[aria-pressed="true"]')].map((node) => node.getAttribute('data-id')),
    change: (props: Given) => view.rerender(<Editor props={{ ...given, ...props }} />),
  };
}
