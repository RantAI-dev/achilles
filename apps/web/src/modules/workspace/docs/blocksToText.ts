// Plain text of editor blocks, for the clipboard.
import type { PmNode } from '../../../lib/docCodec';

const INLINE = new Set(['text', 'hardBreak', 'mention', 'slideNumber']);

function textOf(node: PmNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  // In the text of a slide, as its editor writes it out.
  if (node.type === 'slideNumber') return '#';
  if (node.type === 'mention') return `@${typeof node.attrs?.label === 'string' ? node.attrs.label : ''}`;
  const children = node.content ?? [];
  return children.map(textOf).join(children.every((child) => INLINE.has(child.type)) ? '' : '\n');
}

export const blocksToText = (blocks: readonly PmNode[]): string => blocks.map(textOf).join('\n');
