/* The fill and the outline of the chosen boxes: what they have, and what can be set. */
import type { LineEnd, SlideElement, Stroke } from '../../deck';
import type { LinePart } from '../../model/actions';
import { resolveColor } from '../../model/color';
import type { ColorValue } from '../../model/styleValues';
import { cssColor } from '../../stage/css';
import { chosenOf, written, type LooksGround } from './ground';

/** What the boxes share, or `mixed`. */
function common<T>(values: readonly T[]): { value: T | null; mixed: boolean } {
  const mixed = new Set(values).size > 1;
  return { value: mixed ? null : (values[0] ?? null), mixed };
}

const strokeOf = (box: SlideElement): Stroke | null => (box.kind === 'table' ? null : box.stroke);

export function styling(ground: LooksGround) {
  const { model, page, selection, say, may } = ground;
  const chosen = chosenOf(ground);
  const filled = chosen.flatMap((box) => (box.kind === 'text' || box.kind === 'shape' ? [box.fill] : []));
  const lines = chosen.flatMap((box) => (box.kind === 'line' ? [box] : []));
  const strokes = chosen.flatMap((box) => strokeOf(box) ?? []);
  const solid = <T>(read: (stroke: Extract<Stroke, { type: 'solid' }>) => T) => common(strokes.map((stroke) => (stroke.type === 'solid' ? read(stroke) : null)));
  const palette = (page && model.theme(page.id))?.palette;

  const run = (write: (on: string) => unknown) => {
    if (page && may() && selection.length > 0) written(say, write(page.id));
  };
  return {
    can: { fill: filled.length > 0, line: strokes.length > 0, none: strokes.length > lines.length, ends: lines.length > 0 },
    /** A colour of the document as this page draws it. */
    css: (value: ColorValue) => (palette ? cssColor(resolveColor(value, palette)) : 'transparent'),
    fill: common(filled.map((fill) => (fill.type === 'solid' ? cssColor(fill.color) : fill.type))),
    color: solid((stroke) => cssColor(stroke.color)),
    width: solid((stroke) => stroke.width),
    dash: solid((stroke) => stroke.dash),
    start: common(lines.map((line) => line.ends[0] as LineEnd)),
    end: common(lines.map((line) => line.ends[1] as LineEnd)),
    setFill: (color: ColorValue | null) => run((on) => model.actions.format(on, selection, { fill: color ? { type: 'solid', color } : { type: 'none' } })),
    setLine: (part: LinePart) => run((on) => model.actions.setLine(on, selection, part)),
  };
}
