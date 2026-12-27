/** A calculation whose values and stale cells a test sets itself. */
import type { CalcChange, CalcClient, CalcSnapshot, CalcValue } from '../../../calc/types';

export class FakeCalc implements CalcClient {
  readonly changes: CalcChange[] = [];
  readonly values = new Map<string, CalcValue>();
  readonly stale = new Set<string>();
  loads = 0;
  private listeners = new Set<(changed: { sheet: string; keys: string[] }[]) => void>();
  private snapshot: CalcSnapshot = { status: 'ready', version: 1 };

  load(): void {
    this.loads += 1;
  }
  change(changes: CalcChange[]): void {
    this.changes.push(...changes);
  }
  valueOf(sheet: string, key: string): CalcValue | null {
    return this.values.get(`${sheet}/${key}`) ?? null;
  }
  isStale(sheet: string, key: string): boolean {
    return this.stale.has(`${sheet}/${key}`);
  }
  // Handed to React on their own, so they hold on to `this`.
  getSnapshot = (): CalcSnapshot => this.snapshot;
  subscribe = (run: (changed: { sheet: string; keys: string[] }[]) => void): (() => void) => {
    this.listeners.add(run);
    return () => void this.listeners.delete(run);
  };
  retry(): void {}
  destroy(): void {
    this.listeners.clear();
  }
  /** As a finished calculation does. */
  post(sheet: string, keys: string[]): void {
    for (const run of this.listeners) run([{ sheet, keys }]);
  }
}
