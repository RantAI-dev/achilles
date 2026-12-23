// The limits of crates/achilles-doc-codec/doc-schema.v1.json, counted as the server's codec counts
// them. Written by hand, because scripts/check.sh does not let a web test read that file; the tests
// hold each result against the server's codec (validateDoc) instead.
import type { Node } from '@tiptap/pm/model';
import { TableMap } from '@tiptap/pm/tables';

export const DOC_LIMITS = {
  maxImportBytes: 524_288,
  maxDepth: 32,
  maxNodes: 100_000,
  maxTopLevelBlockNodes: 20_000,
  maxTextblockBytes: 65_536,
  maxTableRows: 500,
  maxTableCols: 50,
} as const;

export const TABLE_TOO_LARGE = `A table can have at most ${DOC_LIMITS.maxTableRows} rows and ${DOC_LIMITS.maxTableCols} columns.`;
export const TOO_DEEP = 'That would nest the text too deeply.';
export const TOO_LARGE = 'That would make the document too large.';
export const BLOCK_TOO_LONG = 'A paragraph would be too long.';

export const utf8Length = (value: string) => new TextEncoder().encode(value).length;

interface Measures {
  nodes: number;
  depth: number;
  top: number;
  textblock: number;
  rows: number;
  cols: number;
}

function measure(doc: Node): Measures {
  const found: Measures = { nodes: 1, depth: 0, top: doc.childCount, textblock: 0, rows: 0, cols: 0 };
  const walk = (node: Node, depth: number) => {
    node.forEach((child) => {
      found.nodes += 1;
      if (child.isText) return;
      found.depth = Math.max(found.depth, depth + 1);
      if (child.isTextblock) found.textblock = Math.max(found.textblock, utf8Length(child.textContent));
      if (child.type.name === 'table') {
        found.rows = Math.max(found.rows, child.childCount);
        found.cols = Math.max(found.cols, TableMap.get(child).width);
      }
      walk(child, depth + 1);
    });
  };
  walk(doc, 0);
  return found;
}

const RULES: [keyof Measures, number, string][] = [
  ['rows', DOC_LIMITS.maxTableRows, TABLE_TOO_LARGE],
  ['cols', DOC_LIMITS.maxTableCols, TABLE_TOO_LARGE],
  ['depth', DOC_LIMITS.maxDepth, TOO_DEEP],
  ['textblock', DOC_LIMITS.maxTextblockBytes, BLOCK_TOO_LONG],
  ['nodes', DOC_LIMITS.maxNodes, TOO_LARGE],
  ['top', DOC_LIMITS.maxTopLevelBlockNodes, TOO_LARGE],
];

/** Why the change from `before` to `after` must not be made, or null. */
export function limitProblem(before: Node, after: Node): string | null {
  const next = measure(after);
  let last: Measures | null = null;
  for (const [name, limit, why] of RULES) {
    if (next[name] <= limit) continue;
    // A document that already is over does not stop changes that leave it as it was.
    last ??= measure(before);
    if (next[name] > last[name]) return why;
  }
  return null;
}
