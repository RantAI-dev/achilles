/** The few parts of Bun the rig uses; the repository has no types package for it. */
declare module 'bun:test' {
  interface Matchers {
    not: Matchers;
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toThrow(expected?: unknown): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
  }
  export function describe(name: string, body: () => void): void;
  export function test(name: string, body: () => void): void;
  export function expect(actual: unknown): Matchers;
}
