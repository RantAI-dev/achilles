/**
 * What each server's log says about its stream allocator while a `jitter` step runs, for the person
 * whose link is shaped. Information only: nothing is judged or voided by it.
 */
import { congestion, isLiveKit, stateChanges } from '../metrics/allocator.ts';
import type { StepMark } from '../types.ts';
import type { PairKind, SideName } from './schedule.ts';
import type { PairRecord } from './session.ts';
import type { TimelinePart } from './timeline.ts';

export interface AllocatorStep {
  /** `label` of the timeline part. */
  label: string;
  /** State when the step began. The timeline has no share inside a step, so no share can begin in it. */
  began: string;
  deficientMs: number;
  /** Still in `DEFICIENT` when the step ended. */
  stayed: boolean;
}

const during = (step: string) => step.startsWith('jitter');

/** One entry per `jitter` step that was reached. None without a log, or with that of a server that does not write such lines. */
export function allocatorSteps(
  log: string | null,
  shaped: string,
  marks: readonly StepMark[],
  timeline: readonly TimelinePart[],
): AllocatorStep[] {
  const text = log ?? '';
  const changes = stateChanges(text);
  return marks.flatMap(({ step, start, end }, i) => {
    const found = during(step) ? congestion(changes, shaped, start, end, isLiveKit(text)) : null;
    return found ? [{ label: timeline[i]!.label, began: found.began, deficientMs: found.deficientMs, stayed: found.stayed }] : [];
  });
}

interface Style {
  table(head: readonly string[], body: readonly (readonly string[])[]): string[];
  pairName(kind: PairKind, no: number): string;
  sideName(kind: PairKind, side: SideName): string;
}

/** One section per `jitter` step, with a line for each run of the pairs that count. */
export function allocatorLines(pairs: readonly PairRecord[], timeline: readonly TimelinePart[], style: Style): string[] {
  const counted = pairs.filter((pair) => pair.voidBecause.length === 0);
  if (counted.length === 0) return [];
  return timeline
    .filter(({ step }) => during(step))
    .flatMap(({ label }, index) => {
      const body = counted.flatMap(({ slot, sides }) =>
        (['a', 'b'] as const).map((side) => {
          const found = sides[side].result?.allocator?.find((one) => one.label === label);
          return [
            style.pairName(slot.kind, slot.no),
            style.sideName(slot.kind, side),
            found?.began ?? '',
            found ? `${(found.deficientMs / 1000).toFixed(1)}${found.stayed ? '+' : ''}` : '',
          ];
        }),
      );
      return [
        ...(index > 0 ? [''] : []),
        `## Allocator during ${label}`,
        '',
        "From each server's log, for the person whose link is shaped. It changes no outcome. `+`: still `DEFICIENT` when the step ended.",
        'An empty field is not zero, nothing is known: the server writes no line about its allocator, there is no log, or the run did not reach the step.',
        '',
        ...style.table(['pair', 'side', 'state when the step began', 'in DEFICIENT, s'], body),
      ];
    });
}
