// Tracks the exact original Markdown source span of each untouched top-level ProseMirror block node.
// ProseMirror nodes are immutable: an unedited top-level block keeps its JS object identity across
// edits to sibling blocks, so WeakMap lookup returns its original slice and original inter-block
// blank lines verbatim.
import type { Node as PmNode } from '@tiptap/pm/model';

export interface BlockSourceSpan {
  /** The full original Markdown document string this block was parsed from. */
  readonly source: string;
  /** Inclusive start offset in `source`. */
  readonly start: number;
  /** Exclusive end offset in `source`. */
  readonly end: number;
  /** Original 0-based index among top-level blocks in `source`. */
  readonly index: number;
}

const blockSources = new WeakMap<PmNode, BlockSourceSpan>();

export function recordBlockSource(node: PmNode, span: BlockSourceSpan): void {
  blockSources.set(node, span);
}

export function getBlockSource(node: PmNode): BlockSourceSpan | undefined {
  return blockSources.get(node);
}

export function getBlockRawMarkdown(node: PmNode): string | undefined {
  const span = blockSources.get(node);
  return span ? span.source.slice(span.start, span.end) : undefined;
}
