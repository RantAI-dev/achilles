// The one quote function (docs/doc-comments.md "Anchors and quotes"): a new thread stores what it
// answers, and another generation and a second look compare with it.
import type { Node } from '@tiptap/pm/model';

export const MAX_QUOTE_CODE_POINTS = 500;

export const isControl = (char: string) =>
  char !== '\n' && char !== '\t' && (char < ' ' || (char >= '\u007f' && char <= '\u009f'));

export function quoteBetween(doc: Node, { from, to }: { from: number; to: number }): string {
  const points = [...doc.textBetween(from, to, '\n', '\ufffc')].filter((char) => !isControl(char));
  return points.slice(0, MAX_QUOTE_CODE_POINTS).join('');
}
