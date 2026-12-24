export interface Tile {
  left: number;
  top: number;
  width: number;
  height: number;
}

const FULL = { width: 640, height: 360 };

/**
 * Places for `count` videos of one size, all of them inside the window at once. The client pauses a
 * video it can not see and asks for a smaller layer when it is shown smaller, so the size is the
 * largest that fits, 640x360 at most, and it never changes afterwards.
 */
export function layTiles(count: number, room: { width: number; height: number }): Tile[] {
  let best = { columns: 1, scale: 0 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const scale = Math.min(1, room.width / (columns * FULL.width), room.height / (rows * FULL.height));
    if (scale > best.scale) best = { columns, scale };
  }
  const width = Math.floor(FULL.width * best.scale);
  const height = Math.floor(FULL.height * best.scale);
  return Array.from({ length: count }, (_, i) => ({
    left: (i % best.columns) * width,
    top: Math.floor(i / best.columns) * height,
    width,
    height,
  }));
}
