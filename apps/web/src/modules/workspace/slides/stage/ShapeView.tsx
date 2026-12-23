import type { ShapeBox } from '../deck';
import { Drawing, mirror } from './Drawing';
import { boxLabel } from './labels';
import type { SourceOf } from './pictures';
import { promptParagraph } from './prompts';
import { anchorProps } from './RunLink';
import { shapePath } from './shapes/shapePath';
import { Paragraphs, TextColumn, type Written } from './TextBody';
import { round } from './units';

interface Props extends Written {
  element: ShapeBox;
  w: number;
  h: number;
  sourceOf: SourceOf;
  prompt: string | null;
}

export function ShapeView({ element, w, h, number, live, sourceOf, prompt }: Props) {
  const { flipH, flipV } = element;
  const { d, fill, text } = shapePath(element.geom, w, h, element.adjust);
  const [x, y, textW, textH] = text;
  const anchor = anchorProps(element.link, live);
  return (
    <>
      <Drawing d={d} fillD={fill} fill={element.fill} stroke={element.stroke} w={w} h={h} sourceOf={sourceOf} style={mirror(w, h, flipH, flipV)} />
      {/* Under the text, which lets the pointer through, so a link among the words still wins. */}
      {anchor && <a {...anchor} aria-label={boxLabel(element)} style={{ position: 'absolute', inset: 0 }} />}
      <div
        data-text=""
        style={{
          position: 'absolute',
          left: round(flipH ? w - x - textW : x),
          top: round(flipV ? h - y - textH : y),
          width: round(textW),
          height: round(textH),
          transform: flipV ? 'rotate(180deg)' : undefined,
          opacity: prompt ? 0.55 : undefined,
          pointerEvents: anchor ? 'none' : undefined,
        }}
      >
        <TextColumn inset={element.text.inset} vAlign={element.text.vAlign}>
          <Paragraphs
            paragraphs={prompt ? [promptParagraph(prompt, element.text.paragraphs[0])] : element.text.paragraphs}
            fit={element.text.fit}
            number={number}
            live={live}
          />
        </TextColumn>
      </div>
    </>
  );
}
