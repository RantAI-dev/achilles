/*
 * The context menu of a box. It opens by a right press, by the context menu keys and by a long
 * press on a chosen box; anywhere else the browser keeps its own menu.
 */
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { MenuContent } from '../../../../../components/ui/menu';
import { pagePoint } from '../../edit/geometry';
import { hitTest } from '../../edit/hitTest';
import { pressed } from '../../edit/selection';
import { reach, selectedUnder } from '../../edit/useDrag';
import { groupIds } from '../../edit/useKeys';
import { arranging } from './arranging';
import { ArrangeItems } from './ArrangeMenu';
import type { LooksGround } from './ground';

interface Props {
  ground: LooksGround;
  scale: number;
  onSelect: (ids: readonly string[]) => void;
  /** The layer of the boxes. */
  children: ReactNode;
}

export function BoxMenu({ ground, scale, onSelect, children }: Props) {
  const [open, setOpen] = useState(false);
  const { page, selection } = ground;
  const own = page?.elements.filter((element) => element.from === page.type) ?? [];

  const under = (target: Element, [x, y]: readonly [number, number]) => {
    const layer = target.closest('[role="application"]');
    if (!page || !layer) return null;
    const point = pagePoint([x, y], layer.getBoundingClientRect(), scale);
    return hitTest(page.elements, point, reach(6, scale), page.type) ?? selectedUnder(own, selection, point);
  };

  const onContextMenu = (event: SyntheticEvent & { preventBaseUIHandler: () => void }) => {
    const native = event.nativeEvent as MouseEvent;
    const target = event.target as Element;
    let next: readonly string[];
    if (native.button === 2) {
      const hit = under(target, [native.clientX, native.clientY]);
      next = hit ? pressed(selection, hit, false) : [];
    } else {
      // By key: the box with the focus, or what is chosen.
      const held = own.find((element) => element.id === target.closest('[data-id]')?.getAttribute('data-id'));
      next = held ? pressed(selection, { id: held.id, ids: groupIds(own, held) }, false) : selection;
    }
    if (next.length === 0) {
      event.preventBaseUIHandler();
      // Base UI cancels at the document whatever starts inside its trigger.
      event.stopPropagation();
      return;
    }
    onSelect(next);
  };

  return (
    <ContextMenu.Root open={open && selection.length > 0} onOpenChange={setOpen}>
      <ContextMenu.Trigger
        className="contents"
        onContextMenu={onContextMenu}
        // A long press elsewhere stays what it is: a pan of the slide.
        onTouchStart={(event) => {
          const touch = event.touches[0];
          const hit = touch && under(event.target as Element, [touch.clientX, touch.clientY]);
          if (!hit || !selection.includes(hit.id)) event.preventBaseUIHandler();
        }}
      >
        {children}
      </ContextMenu.Trigger>
      <MenuContent side="bottom" align="start" sideOffset={2} aria-label="Box" className="max-h-[var(--available-height)] overflow-y-auto">
        <ArrangeItems arrange={arranging(ground)} />
      </MenuContent>
    </ContextMenu.Root>
  );
}
