// Lists and tables of a paste, built from what was read in their items and cells. `room` is how many
// levels of nodes there still are below the node they go into.
import type { Node, Schema } from '@tiptap/pm/model';
import { DOC_LIMITS } from './limits';

export type ListKind = 'bulletList' | 'orderedList' | 'taskList';

export interface Item {
  kind: ListKind;
  checked: boolean;
  blocks: Node[];
  attrs?: Record<string, unknown>;
}

/** A list costs the list and the item before the paragraph of the item. */
export const LIST_DEPTH = 3;
export const TABLE_DEPTH = 4;

/** An item starts with a paragraph; what cannot be one comes after an empty one. */
function itemContent(schema: Schema, blocks: Node[]): Node[] {
  const { paragraph, heading } = schema.nodes;
  const [first, ...rest] = blocks;
  if (first?.type === paragraph) return blocks;
  if (first?.type === heading) return [paragraph.create(null, first.content), ...rest];
  return [paragraph.create(), ...blocks];
}

/** One list for each run of items of the same kind; without room, their blocks on their own. */
export function lists(schema: Schema, items: Item[], room: number): Node[] {
  if (room < LIST_DEPTH) return items.flatMap((item) => item.blocks);
  const out: Node[] = [];
  for (let from = 0; from < items.length; ) {
    const { kind, attrs } = items[from];
    let to = from;
    while (to < items.length && items[to].kind === kind) to += 1;
    const item = kind === 'taskList' ? schema.nodes.taskItem : schema.nodes.listItem;
    const content = items
      .slice(from, to)
      .map(({ checked, blocks }) => item.create(kind === 'taskList' ? { checked } : null, itemContent(schema, blocks)));
    out.push(schema.nodes[kind].create(attrs, content));
    from = to;
  }
  return out;
}

/** Word writes a list as paragraphs that each name their level. */
export function listsByLevel(schema: Schema, items: (Item & { level: number })[], room: number): Node[] {
  const read: Item[] = [];
  for (let from = 0; from < items.length; ) {
    let to = from + 1;
    while (to < items.length && items[to].level > items[from].level) to += 1;
    const below = items.slice(from + 1, to);
    const own = items[from];
    // A level that would not fit goes beside its parent.
    if (room - 2 < LIST_DEPTH) read.push(own, ...below);
    else read.push({ ...own, blocks: [...own.blocks, ...listsByLevel(schema, below, room - 2)] });
    from = to;
  }
  return lists(schema, read, room);
}

export interface Cell {
  header: boolean;
  colspan: number;
  rowspan: number;
  align: string | null;
  blocks: Node[];
}

/** One paragraph a row, the cells apart by tabs: a table that is too large or has no room. */
export function tableLines(schema: Schema, rows: Cell[][]): Node[] {
  return rows.map((row) => {
    const line = row
      .map((cell) => cell.blocks.map((block) => block.textBetween(0, block.content.size, ' ', ' ')).join(' '))
      .join('\t');
    return schema.nodes.paragraph.create(null, line ? schema.text(line) : null);
  });
}

/**
 * The table with every place of its grid filled once, which is what `prosemirror-tables` calls even.
 * A table past the limits becomes lines.
 */
export function table(schema: Schema, rows: Cell[][]): Node[] {
  if (rows.length === 0) return [];
  if (rows.length > DOC_LIMITS.maxTableRows) return tableLines(schema, rows);
  const taken = rows.map(() => [] as boolean[]);
  let width = 0;
  const placed: { cell: Cell; col: number; colspan: number; rowspan: number }[][] = [];
  for (const [r, row] of rows.entries()) {
    let col = 0;
    placed.push([]);
    for (const cell of row) {
      while (taken[r][col]) col += 1;
      let colspan = 1;
      while (colspan < cell.colspan && !taken[r][col + colspan]) colspan += 1;
      const rowspan = Math.min(cell.rowspan, rows.length - r);
      if (col + colspan > DOC_LIMITS.maxTableCols) return tableLines(schema, rows);
      for (let y = r; y < r + rowspan; y += 1) for (let x = col; x < col + colspan; x += 1) taken[y][x] = true;
      placed[r].push({ cell, col, colspan, rowspan });
      col += colspan;
      width = Math.max(width, col);
    }
  }
  if (width === 0) return [];
  const { tableCell, tableHeader, tableRow, paragraph } = schema.nodes;
  const made = placed.map((row, r) => {
    const cells: Node[] = [];
    let col = 0;
    const fill = (to: number) => {
      for (; col < to; col += 1) if (!taken[r][col]) cells.push(tableCell.create(null, paragraph.create()));
    };
    for (const { cell, col: at, colspan, rowspan } of row) {
      fill(at);
      const type = cell.header ? tableHeader : tableCell;
      const content = cell.blocks.length > 0 ? cell.blocks : [paragraph.create()];
      cells.push(type.create({ colspan, rowspan, align: cell.align }, content));
      col = at + colspan;
    }
    fill(width);
    return tableRow.create(null, cells);
  });
  return [schema.nodes.table.create(null, made)];
}
