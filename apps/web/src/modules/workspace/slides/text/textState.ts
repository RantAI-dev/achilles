// What a toolbar shows of the open body.
import type { EditorState } from '@tiptap/pm/state';
import type { Color, ParagraphStyle } from '../deck';
import type { ListKind, Numbering } from '../model/styleValues';
import { same } from '../model/values';
import { chosen } from './lists';
import { lookOf } from './look';
import { linkAround, pieces, typedMarks } from './marks';

export interface TextState {
  /** The text can be changed here. */
  editable: boolean;
  /** The body holds what this editor does not know. It is shown as far as it can be, and stays as it is. */
  unknown: boolean;
  /** Of all the selected text; where it differs, `null`. */
  bold: boolean | null;
  italic: boolean | null;
  underline: boolean | null;
  strike: boolean | null;
  size: number | null;
  font: string | null;
  color: Color | null;
  /** The stored link of the selection or around the caret. */
  link: { href: string } | { page: string } | null;
  align: ParagraphStyle['align'] | null;
  lineSpacing: number | null;
  level: number | null;
  list: ListKind | null;
  numbering: Numbering | null;
  start: number | null;
}

const all = <T>(values: readonly T[]): T | null => (values.every((value) => same(value, values[0])) ? values[0] : null);

export function textState(state: EditorState, { editable, unknown }: { editable: boolean; unknown: boolean }): TextState {
  const { rules } = lookOf(state);
  const found = state.selection.empty ? [] : pieces(state);
  const marked = found.length > 0
    ? found.map(({ node, parent }) => ({ marks: node.marks, parent }))
    : [{ marks: typedMarks(state), parent: state.selection.$from.parent }];
  const runs = marked.map(({ marks, parent }) => rules.run(parent.attrs, Object.fromEntries(marks.map((mark) => [mark.type.name, mark.attrs]))));
  const links = found.map(({ node }) => node.marks.find(({ type }) => type.name === 'link')?.attrs ?? null);
  const paragraphs = chosen(state).map(({ node }) => rules.paragraph(node.attrs));
  const of = <K extends 'align' | 'lineSpacing' | 'level'>(key: K) => all(paragraphs.map(({ style }) => style[key]));
  return {
    editable,
    unknown,
    bold: all(runs.map(({ bold }) => bold)),
    italic: all(runs.map(({ italic }) => italic)),
    underline: all(runs.map(({ underline }) => underline)),
    strike: all(runs.map(({ strike }) => strike)),
    size: all(runs.map(({ size }) => size)),
    font: all(runs.map(({ font }) => font)),
    color: all(runs.map(({ color }) => color)),
    link: ((found.length > 0 ? all(links) : linkAround(state)?.link.attrs) ?? null) as TextState['link'],
    align: of('align'),
    lineSpacing: of('lineSpacing'),
    level: of('level'),
    list: all(paragraphs.map(({ list }) => list)),
    numbering: all(paragraphs.map(({ numbering }) => numbering as Numbering)),
    start: all(paragraphs.map(({ start }) => start)),
  };
}
