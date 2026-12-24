// What a toolbar shows of the open body.
import type { EditorState } from '@tiptap/pm/state';
import type { Color, ParagraphStyle, RunStyle } from '../deck';
import type { ListKind, Numbering } from '../model/styleValues';
import { same } from '../model/values';
import { chosen } from './lists';
import { lookOf } from './look';
import { chosenRuns, linkAround, pieces, type Toggle } from './marks';

export interface TextState extends Record<Toggle, boolean | null> {
  /** The text can be changed here. */
  editable: boolean;
  /** The caret stands before the words of a list item, where Tab indents it. */
  itemStart: boolean;
  /** The body holds what this editor does not know. It is shown as far as it can be, and stays as it is. */
  unknown: boolean;
  /** Of all the selected text, as the marks and what follows; where it differs, `null`. */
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
  const runs = chosenRuns(state);
  const run = <K extends keyof RunStyle>(key: K) => all(runs.map((style) => style[key]));
  const paragraphs = chosen(state).map(({ node }) => rules.paragraph(node.attrs));
  const styled = <K extends 'align' | 'lineSpacing' | 'level'>(key: K) => all(paragraphs.map(({ style }) => style[key]));
  const links = pieces(state).map(({ node }) => node.marks.find(({ type }) => type.name === 'link')?.attrs ?? null);
  return {
    editable, unknown,
    itemStart: state.selection.empty && state.selection.$from.parentOffset === 0 && paragraphs.some(({ list }) => list !== 'none'),
    bold: run('bold'), italic: run('italic'), underline: run('underline'), strike: run('strike'),
    size: run('size'), font: run('font'), color: run('color'),
    link: ((links.length > 0 ? all(links) : linkAround(state)?.link.attrs) ?? null) as TextState['link'],
    align: styled('align'), lineSpacing: styled('lineSpacing'), level: styled('level'),
    list: all(paragraphs.map(({ list }) => list)),
    numbering: all(paragraphs.map(({ numbering }) => numbering as Numbering)),
    start: all(paragraphs.map(({ start }) => start)),
  };
}
