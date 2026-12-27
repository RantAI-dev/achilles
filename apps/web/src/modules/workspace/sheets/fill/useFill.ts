/** What the grid's fill handle and fill keys do to the open sheet. */
import { useRef } from 'react';
import type { GridFill } from '../grid/types';
import type { Controller } from '../screen/controller';
import { useForSheet } from '../screen/useForSheet';
import { fillBeside, fillDragged, fillKeyed, holdSource, type Held, type Report } from './fillSheet';

export function useFill(controller: Controller): GridFill {
  const [report, setReport] = useForSheet<Report>(controller);
  const held = useRef<Held | null>(null);
  return {
    start: () => void (held.current = holdSource(controller)),
    drag: (direction, to, counting) => {
      if (held.current) fillDragged(controller, held.current, { direction, to }, counting, setReport);
    },
    down: () => fillBeside(controller, setReport),
    key: (direction) => fillKeyed(controller, direction, setReport),
    report,
  };
}
