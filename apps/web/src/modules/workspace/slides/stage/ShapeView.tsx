import type { ShapeBox } from '../deck';
import { Drawing, mirror } from './Drawing';
import { shapePath } from './shapes/shapePath';
import { round } from './units';

export function ShapeView({ element, w, h }: { element: ShapeBox; w: number; h: number }) {
  const { flipH, flipV } = element;
  const { d, text } = shapePath(element.geom, w, h, element.adjust);
  const [x, y, textW, textH] = text;
  return (
    <>
      <Drawing d={d} fill={element.fill} stroke={element.stroke} w={w} h={h} style={mirror(w, h, flipH, flipV)} />
      <div
        data-text=""
        style={{
          position: 'absolute',
          left: round(flipH ? w - x - textW : x),
          top: round(flipV ? h - y - textH : y),
          width: round(textW),
          height: round(textH),
          transform: flipV ? 'rotate(180deg)' : undefined,
        }}
      >
        {element.text.paragraphs.map((paragraph, i) => (
          <div key={i}>{paragraph.runs.map((run, j) => (run.type === 'text' ? <span key={j}>{run.text}</span> : null))}</div>
        ))}
      </div>
    </>
  );
}
