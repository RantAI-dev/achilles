import type { Inset, Paragraph, TextBox, VAlign } from '../deck';
import { Linked, type LiveLinks } from './RunLink';
import { fitted, fontPx, paragraphCss, runCss } from './textStyle';
import { px, round } from './units';

export interface Written {
  number: number | null;
  live: LiveLinks;
}

function ParagraphBlock({ paragraph, number, live }: Written & { paragraph: Paragraph }) {
  const { style, sign, base, runs } = paragraph;
  const sizes = runs.flatMap((run) => (run.type === 'break' ? [] : [run.style.size]));
  const hanging = round(px(style.hanging));
  return (
    // The block's own size is the smallest of its runs, so it holds no line further apart than they do.
    <div data-paragraph="" style={{ ...paragraphCss(style), fontSize: fontPx(sizes.length ? Math.min(...sizes) : base.size) }}>
      {sign !== null && (
        <span
          data-sign=""
          style={{
            ...runCss(base),
            display: 'inline-block',
            textDecorationLine: 'none',
            marginLeft: -hanging,
            minWidth: hanging,
            paddingRight: hanging ? 0 : '0.25em',
          }}
        >
          {sign}
        </span>
      )}
      {runs.map((run, i) =>
        run.type === 'break' ? (
          <br key={i} />
        ) : (
          <Linked key={i} link={run.link} live={live} style={runCss(run.style)}>
            {run.type === 'text' ? run.text : (number ?? '‹#›')}
          </Linked>
        ),
      )}
      {/* A break at the end opens no line of its own, and a paragraph of no runs has no height. */}
      {(runs.length === 0 || runs[runs.length - 1].type === 'break') && <br />}
    </div>
  );
}

export function Paragraphs({ paragraphs, fit = 'none', ...written }: Written & { paragraphs: readonly Paragraph[]; fit?: TextBox['fit'] }) {
  return (
    <>
      {paragraphs.map((paragraph, i) => (
        <ParagraphBlock key={i} paragraph={fitted(paragraph, fit)} {...written} />
      ))}
    </>
  );
}

const JUSTIFY: Record<VAlign, string> = { top: 'flex-start', middle: 'center', bottom: 'flex-end' };

/** Text stands out of a box it does not fit: at the bottom, at both ends or at the top, by `vAlign`. */
export function TextColumn({ inset, vAlign, children }: { inset: Inset; vAlign: VAlign; children: React.ReactNode }) {
  const [left, top, right, bottom] = inset.map((value) => round(px(value)));
  return (
    <div
      data-text-body=""
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: JUSTIFY[vAlign],
        boxSizing: 'border-box',
        width: '100%',
        height: '100%',
        padding: `${top}px ${right}px ${bottom}px ${left}px`,
      }}
    >
      <div style={{ flexShrink: 0 }}>{children}</div>
    </div>
  );
}
