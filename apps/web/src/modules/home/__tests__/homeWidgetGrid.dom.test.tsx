import { describe, expect, it } from 'bun:test';
import { fireEvent, render } from '@testing-library/react';
import React, { useState } from 'react';
import { TooltipProvider } from '../../../components/ui/tooltip';
import type { PlacedWidget, WidgetId } from '../homeLayout';
import { HomeWidgetGrid } from '../HomeWidgetGrid';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const W = (id: WidgetId, y: number): PlacedWidget => ({ id, size: 'l', x: 0, y });

function Harness({ initial }: { initial: PlacedWidget[] }) {
  const [layout, setLayout] = useState(initial);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  return (
    <TooltipProvider>
      <button data-home-add>Add widget</button>
      <div ref={scrollRef}>
        {layout.length > 0 && (
          <HomeWidgetGrid
            layout={layout}
            editing
            scrollRef={scrollRef}
            renderWidget={(w) => <div>{w.id}</div>}
            onPlace={() => {}}
            onResize={() => {}}
            onRemove={(id) => setLayout((l) => l.filter((w) => w.id !== id))}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

const remove = (container: HTMLElement, id: string) =>
  fireEvent.click(container.querySelector<HTMLElement>(`[data-widget="${id}"] [aria-label^="Remove"]`)!);
const grip = (container: HTMLElement, id: string) => container.querySelector(`[data-widget="${id}"] [data-grip]`);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('focus after removing a widget', () => {
  it('moves to the next widget', async () => {
    const { container } = render(<Harness initial={[W('files', 0), W('inbox', 100), W('agenda', 200)]} />);
    remove(container, 'inbox');
    await tick();
    expect(document.activeElement).toBe(grip(container, 'agenda'));
  });
  it('moves to the previous widget when the last one is removed', async () => {
    const { container } = render(<Harness initial={[W('files', 0), W('inbox', 100)]} />);
    remove(container, 'inbox');
    await tick();
    expect(document.activeElement).toBe(grip(container, 'files'));
  });
  it('moves to "Add widget" when none remain', async () => {
    const { container } = render(<Harness initial={[W('files', 0)]} />);
    remove(container, 'files');
    await tick();
    expect(document.activeElement).toBe(container.querySelector('[data-home-add]'));
  });
});

describe('dragging on touch', () => {
  const down = (el: Element, pointerType: string) => fireEvent.pointerDown(el, { pointerId: 1, pointerType, button: 0, clientX: 50, clientY: 50 });

  it('a finger that moves before the long press does not start a drag', async () => {
    const { container } = render(<Harness initial={[W('files', 0), W('inbox', 100)]} />);
    const el = container.querySelector('[data-widget="files"]')!;
    down(el, 'touch');
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 90 });
    await new Promise((r) => setTimeout(r, 450));
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 140 });
    expect(document.body.style.cursor).toBe('');
    fireEvent.pointerUp(window, { pointerId: 1 });
  });

  it('a finger held still arms the drag, and the next move drags', async () => {
    const { container } = render(<Harness initial={[W('files', 0), W('inbox', 100)]} />);
    const el = container.querySelector('[data-widget="files"]')!;
    down(el, 'touch');
    await new Promise((r) => setTimeout(r, 450));
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 90 });
    expect(document.body.style.cursor).toBe('grabbing');
    fireEvent.pointerUp(window, { pointerId: 1 });
  });

  it('a mouse drags at once, with no wait', () => {
    const { container } = render(<Harness initial={[W('files', 0), W('inbox', 100)]} />);
    const el = container.querySelector('[data-widget="files"]')!;
    down(el, 'mouse');
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 90 });
    expect(document.body.style.cursor).toBe('grabbing');
    fireEvent.pointerUp(window, { pointerId: 1 });
  });
});
