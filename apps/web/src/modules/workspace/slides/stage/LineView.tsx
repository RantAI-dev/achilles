import type { LineBox } from '../deck';
import { Canvas, mirror, strokeProps } from './Drawing';
import { lineShape } from './lines';
import { px, ratio } from './units';

/** Page pixels a line answers the pointer across, however thin it is drawn. */
const REACH = 16;

export function LineView({ element, w, h }: { element: LineBox; w: number; h: number }) {
  const { stroke } = element;
  const width = stroke.type === 'none' ? 0 : px(stroke.width);
  const shape = lineShape(element.geom, w, h, element.adjust, element.ends, width);
  return (
    <Canvas w={w} h={h} style={mirror(w, h, element.flipH, element.flipV)}>
      {stroke.type !== 'none' && (
        <>
          <path d={shape.stroke} fill="none" {...strokeProps(stroke)} />
          {shape.heads.map((head, i) =>
            head.open ? (
              <path key={i} d={head.d} fill="none" {...strokeProps(stroke)} strokeDasharray={undefined} />
            ) : (
              <path
                key={i}
                d={head.d}
                fill={stroke.color.hex}
                fillOpacity={stroke.color.alpha < 100_000 ? ratio(stroke.color.alpha) : undefined}
                stroke="none"
              />
            ),
          )}
        </>
      )}
      <path d={shape.full} fill="none" stroke="transparent" strokeWidth={Math.max(REACH, width)} style={{ pointerEvents: 'stroke' }} />
    </Canvas>
  );
}
