/** The few parts of Bun the rig uses; the repository has no types package for it. */
declare module 'bun:test' {
  interface Matchers {
    not: Matchers;
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toBeNull(): void;
    toBeCloseTo(expected: number, digits?: number): void;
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

declare namespace Bun {
  interface ServerWebSocket<T> {
    readonly data: T;
    send(text: string): number;
    close(code?: number, reason?: string): void;
  }
  interface Server<T> {
    upgrade(request: Request, options: { data: T }): boolean;
  }
  interface WebSocketHandler<T> {
    maxPayloadLength?: number;
    open?(socket: ServerWebSocket<T>): void;
    message(socket: ServerWebSocket<T>, message: string | Uint8Array): void;
    close?(socket: ServerWebSocket<T>): void;
  }
  function serve<T>(options: {
    hostname?: string;
    port: number;
    fetch(request: Request, server: Server<T>): Response | undefined | Promise<Response | undefined>;
    websocket: WebSocketHandler<T>;
  }): Server<T>;
  function file(path: string): Blob & { exists(): Promise<boolean> };
  function build(options: {
    entrypoints: string[];
    outdir: string;
    naming?: string;
    target: 'browser' | 'bun';
    minify?: boolean;
  }): Promise<{ success: boolean; logs: unknown[] }>;
}

interface ImportMeta {
  /** True in the file that was started. */
  readonly main: boolean;
  readonly dir: string;
}
