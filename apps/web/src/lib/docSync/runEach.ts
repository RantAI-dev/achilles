/** Runs every step, also after one that threw. The report names no document and none of its text. */
export function runEach(...steps: (() => unknown)[]): void {
  for (const step of steps) {
    try {
      step();
    } catch {
      console.error('Closing a document session: one step failed.');
    }
  }
}
