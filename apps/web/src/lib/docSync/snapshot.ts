// Snapshot equality check and isolated subscriber notification for a document session.
import type { DocNotice, DocSnapshot } from './types';

export const CONNECTION_NOTICES: ReadonlySet<DocNotice['kind']> = new Set([
  'documentLimit',
  'temporarilyUnavailable',
  'cannotSend',
  'signedOut',
  'connectionRefused',
]);

export function snapshotEqual(a: DocSnapshot, b: DocSnapshot): boolean {
  return (
    Object.is(a.phase, b.phase) &&
    Object.is(a.doc, b.doc) &&
    Object.is(a.generation, b.generation) &&
    Object.is(a.role, b.role) &&
    Object.is(a.editable, b.editable) &&
    Object.is(a.online, b.online) &&
    Object.is(a.unsent, b.unsent) &&
    Object.is(a.notice, b.notice) &&
    Object.is(a.recovery, b.recovery)
  );
}

export class SnapshotStore {
  private readonly listeners = new Set<() => void>();
  private current: DocSnapshot;

  constructor(initial: DocSnapshot) {
    this.current = initial;
  }

  get(): DocSnapshot {
    return this.current;
  }

  update(next: DocSnapshot): void {
    if (snapshotEqual(this.current, next)) return;
    this.current = next;
    for (const run of [...this.listeners]) {
      try {
        run();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(run: () => void): () => void {
    this.listeners.add(run);
    return () => {
      this.listeners.delete(run);
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}
