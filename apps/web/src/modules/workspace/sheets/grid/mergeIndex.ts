/** A tree over a sheet's merges, so that a frame or a key press looks only at those near it. */
import type { Area } from './types';

const FAN = 8;

/** A box around its children; a leaf has none and stands for one merge. */
interface Node extends Area {
  kids: Node[];
  merge?: Area;
}

export interface MergeIndex {
  at(row: number, col: number): Area | undefined;
  /** The merges that cut `area`. */
  within(area: Area): Area[];
  /** `area` grown until it cuts no merge; `area` itself when it already does not. */
  grow(area: Area): Area;
}

const intersects = (a: Area, b: Area): boolean =>
  a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

const around = (kids: Node[]): Node => ({
  top: Math.min(...kids.map((kid) => kid.top)),
  left: Math.min(...kids.map((kid) => kid.left)),
  bottom: Math.max(...kids.map((kid) => kid.bottom)),
  right: Math.max(...kids.map((kid) => kid.right)),
  kids,
});

function treeOf(merges: readonly Area[]): Node | undefined {
  const leaves = Array.from(merges, (merge): Node => {
    const { top, left, bottom, right } = merge;
    return { top, left, bottom, right, kids: [], merge };
  });
  // Bands of rows, each ordered by column: neighbours in the list are then neighbours on the sheet.
  leaves.sort((a, b) => a.top - b.top);
  const band = Math.max(1, Math.ceil(Math.sqrt(leaves.length / FAN))) * FAN;
  let level: Node[] = [];
  for (let i = 0; i < leaves.length; i += band) level = level.concat(leaves.slice(i, i + band).sort((a, b) => a.left - b.left));
  while (level.length > 1) {
    const up: Node[] = [];
    for (let i = 0; i < level.length; i += FAN) up.push(around(level.slice(i, i + FAN)));
    level = up;
  }
  return level[0];
}

function indexOf(root: Node | undefined): MergeIndex {
  const within = (area: Area): Area[] => {
    const found: Area[] = [];
    const visit = (node: Node) => {
      if (!intersects(node, area)) return;
      if (node.merge) found.push(node.merge);
      else node.kids.forEach(visit);
    };
    if (root) visit(root);
    return found;
  };
  return {
    within,
    at: (row, col) => within({ top: row, bottom: row, left: col, right: col })[0],
    grow(area) {
      let grown = area;
      const take = (node: Node) => {
        // What lies wholly inside cannot push an edge out.
        const inside =
          node.top >= grown.top && node.bottom <= grown.bottom && node.left >= grown.left && node.right <= grown.right;
        if (inside || !intersects(node, grown)) return;
        if (!node.merge) return node.kids.forEach(take);
        grown = {
          top: Math.min(grown.top, node.top),
          left: Math.min(grown.left, node.left),
          bottom: Math.max(grown.bottom, node.bottom),
          right: Math.max(grown.right, node.right),
        };
      };
      for (let before: Area | undefined; root && before !== grown; ) {
        before = grown;
        take(root);
      }
      return grown;
    },
  };
}

const indexes = new WeakMap<readonly Area[], MergeIndex>();

/** Built once per array: a source replaces `merges` and never changes it in place. */
export function mergeIndex(merges: readonly Area[]): MergeIndex {
  let index = indexes.get(merges);
  if (!index) indexes.set(merges, (index = indexOf(treeOf(merges))));
  return index;
}
