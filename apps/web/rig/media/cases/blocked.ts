import type { StepMark } from '../types.ts';
import { NotTested } from './types.ts';

/** A step that has to stop packets and stopped none says nothing about the server. `none` is what to say then. */
export function blocked(mark: StepMark, none: string): StepMark {
  const { shaped } = mark;
  if (!shaped || shaped.up.bypassedPackets + shaped.down.bypassedPackets > 0) throw new NotTested('packets of ana went around the filter');
  if (shaped.up.sentPackets + shaped.down.sentPackets > 0) throw new NotTested('packets of ana came through the filter');
  if (shaped.up.droppedPackets === 0) throw new NotTested(none);
  return mark;
}
