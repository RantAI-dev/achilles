/** Something per cell: by sheet id, then `rowId:colId`. */
export class CellMap<T> {
  private sheets = new Map<string, Map<string, T>>();

  get(sheet: string, key: string): T | undefined {
    return this.sheets.get(sheet)?.get(key);
  }

  set(sheet: string, key: string, value: T): void {
    let cells = this.sheets.get(sheet);
    if (!cells) this.sheets.set(sheet, (cells = new Map()));
    cells.set(key, value);
  }

  delete(sheet: string, key: string): void {
    this.sheets.get(sheet)?.delete(key);
  }

  clear(): void {
    this.sheets.clear();
  }

  *entries(): Generator<[string, string, T]> {
    for (const [sheet, cells] of this.sheets) for (const [key, value] of cells) yield [sheet, key, value];
  }

  /** The keys by sheet, sheets without any left out. */
  keys(): { sheet: string; keys: string[] }[] {
    return [...this.sheets].filter(([, cells]) => cells.size > 0).map(([sheet, cells]) => ({ sheet, keys: [...cells.keys()] }));
  }
}
