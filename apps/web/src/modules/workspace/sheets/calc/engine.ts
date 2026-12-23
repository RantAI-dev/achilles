/** The formula engine as the calculation worker loads it: WebAssembly, fetched when first asked for. */
import type { CalcEngine, CalcValue } from './types';

type BunLike = { file(path: string | URL): { arrayBuffer(): Promise<ArrayBuffer> } };

/** What `calculate` gives back, by sheet id. */
type Values = [string, [string, CalcValue][]][];

async function loadOutput() {
  const mod = await import('@/generated/sheet-calc/sheet_calc.js');
  const bun = (globalThis as { Bun?: BunLike }).Bun;
  if (bun) {
    // Bun's fetch cannot read the file:// URL the web glue defaults to, so hand it the bytes.
    const bytes = await bun.file(new URL('../../../../generated/sheet-calc/sheet_calc_bg.wasm', import.meta.url)).arrayBuffer();
    mod.initSync({ module: new WebAssembly.Module(bytes) });
  } else {
    await mod.default();
  }
  return mod;
}

/** An engine of its own, with no document yet. */
export async function loadCalcEngine(): Promise<CalcEngine> {
  const calc = new (await loadOutput()).SheetCalc();
  return {
    load: (book, sheets) => calc.load(JSON.stringify(book), JSON.stringify(sheets)),
    apply: (changes) => calc.apply(JSON.stringify(changes)),
    calculate: (careful) => new Map((JSON.parse(calc.calculate(careful)) as Values).map(([sheet, cells]) => [sheet, new Map(cells)])),
  };
}
