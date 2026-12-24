
/**
 * The structure of one document, and the texts read against it.
 */
export class SheetTexts {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `1` or `0` for each of `cells`, `[text, number | null][]`: whether it passes the
     * `FilterCondition`.
     */
    filterCells(condition: string, cells: string): string;
    constructor();
    /**
     * `{"text", "caret"}` of the typed text moved from the held structure to `next`. Both carets
     * count UTF-16 units, as the page does.
     */
    retarget(text: string, sheet: string, caret: number, next: string): string;
    /**
     * Takes a `SheetStructure` in place of the one held.
     */
    setStructure(structure: string): void;
    /**
     * `[sheetId, name][]` in tab order, the names as the reading rules make them unique (R8).
     */
    shownNames(): string;
    /**
     * The A1 form of a stored formula on `sheet`.
     */
    toA1(stored: string, sheet: string): string;
    /**
     * `{"ok": stored}` of a formula typed on `sheet`, or `{"error": "syntax" | "tooLong"}`.
     */
    toStable(text: string, sheet: string): string;
}

export function __wbg_reset_state(): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_sheettexts_free: (a: number, b: number) => void;
    readonly sheettexts_filterCells: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly sheettexts_new: () => number;
    readonly sheettexts_retarget: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
    readonly sheettexts_setStructure: (a: number, b: number, c: number, d: number) => void;
    readonly sheettexts_shownNames: (a: number, b: number) => void;
    readonly sheettexts_toA1: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly sheettexts_toStable: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export4: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
