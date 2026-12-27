/** A version number that React watches, so that what changes each frame can live outside its state. */
export class Signal {
  private count = 0;
  private readonly runs = new Set<() => void>();

  emit(): void {
    this.count += 1;
    for (const run of [...this.runs]) run();
  }

  subscribe = (run: () => void): (() => void) => {
    this.runs.add(run);
    return () => this.runs.delete(run);
  };

  version = (): number => this.count;
}
