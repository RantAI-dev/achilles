/** A `Storage` in memory that can be full or blocked. */
export class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  full = false;
  blocked = false;

  private guard(): void {
    if (this.blocked) throw new DOMException('denied', 'SecurityError');
  }

  get length(): number {
    this.guard();
    return this.items.size;
  }

  key(index: number): string | null {
    this.guard();
    return [...this.items.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    this.guard();
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.guard();
    if (this.full) throw new DOMException('full', 'QuotaExceededError');
    this.items.set(key, String(value));
  }

  removeItem(key: string): void {
    this.guard();
    this.items.delete(key);
  }

  clear(): void {
    this.guard();
    this.items.clear();
  }

  /** The keys, whatever the switches say. */
  keys(): string[] {
    return [...this.items.keys()];
  }
}
