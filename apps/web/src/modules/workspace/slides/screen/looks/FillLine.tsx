/* The toolbar's part for the fill and the outline of the chosen boxes. */
import { PaintBucket, PenLine } from 'lucide-react';
import type { LineEnd } from '../../deck';
import type { Dash } from '../../model/styleValues';
import { cssColor } from '../../stage/css';
import { ColorMenu } from '../ColorMenu';
import { Pick } from '../Pick';
import { styling } from './styling';
import type { LooksGround } from './ground';

/** In EMU; 12,700 are one point. */
const WIDTHS = [9_525, 12_700, 19_050, 28_575, 38_100, 57_150, 76_200, 152_400];
const DASHES: readonly (readonly [Dash | 'solid', string])[] = [
  ['solid', 'Solid'], ['dash', 'Dash'], ['dot', 'Dot'], ['dashDot', 'Dash dot'], ['longDash', 'Long dash'],
];
const ENDS: readonly (readonly [LineEnd, string])[] = [
  ['none', 'None'], ['arrow', 'Arrow'], ['triangle', 'Triangle'], ['stealth', 'Stealth'], ['diamond', 'Diamond'], ['oval', 'Oval'],
];

const points = (width: number) => `${Math.round((width / 12_700) * 100) / 100} pt`;
const shown = <T,>({ value, mixed }: { value: T | null; mixed: boolean }, name: (value: T) => string) =>
  mixed ? 'Mixed' : value === null ? 'None' : name(value);
const named = <T extends string>(options: readonly (readonly [T, string])[]) => (value: T) => options.find(([key]) => key === value)![1];

export function FillLine({ ground }: { ground: LooksGround }) {
  const style = styling(ground);
  const { fill, color, can } = style;
  return (
    <>
      {can.fill && (
        <ColorMenu
          label="Fill colour"
          icon={PaintBucket}
          current={fill.value?.type === 'solid' ? cssColor(fill.value.color) : null}
          mixed={fill.mixed}
          css={style.css}
          extra={[{ name: 'No fill', pressed: fill.value?.type === 'none', onPick: () => style.setFill(null) }]}
          onPick={style.setFill}
        />
      )}
      {can.line && (
        <>
          <ColorMenu
            label="Line colour"
            icon={PenLine}
            current={color.value}
            mixed={color.mixed}
            css={style.css}
            extra={can.none ? [{ name: 'No line', pressed: !color.mixed && color.value === null, onPick: () => style.setLine({ none: true }) }] : undefined}
            onPick={(value) => style.setLine({ color: value })}
          />
          <Pick
            label="Line width"
            shown={shown(style.width, points)}
            value={String(style.width.value)}
            options={WIDTHS.map((width) => [String(width), points(width)])}
            onPick={(width) => style.setLine({ width: Number(width) })}
          />
          <Pick
            label="Line dash"
            shown={shown(style.dash, named(DASHES))}
            value={String(style.dash.value)}
            options={DASHES}
            onPick={(dash) => style.setLine({ dash: dash as Dash | 'solid' })}
          />
        </>
      )}
      {can.ends &&
        (['start', 'end'] as const).map((side) => (
          <Pick
            key={side}
            label={`Line ${side}`}
            shown={shown(style[side], named(ENDS))}
            value={String(style[side].value)}
            options={ENDS}
            onPick={(end) => style.setLine({ [side]: end as LineEnd })}
          />
        ))}
    </>
  );
}
