import { buildAxis } from '../axisGeometry';
import { paint, type Scene } from '../paint';
import { selectCell } from '../selection';
import { createMeasure, type Measure } from '../paintText';
import type { GridTheme } from '../theme';
import type { Area, GridCell, GridSource, PaintContext, SheetStyle } from '../types';
import { makeView } from '../viewport';

export interface Call {
  name: string;
  args: unknown[];
  fillStyle: string;
  font: string;
  alpha: number;
  dash: number[];
}

/** A 2D context that writes down what it was asked to draw. A character is 7 px wide. */
export function recorder(): PaintContext & { calls: Call[] } {
  const calls: Call[] = [];
  const state = { fillStyle: '', strokeStyle: '', font: '', globalAlpha: 1, lineWidth: 1, textBaseline: '', textAlign: '' };
  const stack: (typeof state)[] = [];
  let dash: number[] = [];
  const record = (name: string) => (...args: unknown[]) => {
    calls.push({ name, args, fillStyle: state.fillStyle, font: state.font, alpha: state.globalAlpha, dash });
  };
  const target = {
    calls,
    measureText: (text: string) => ({ width: text.length * 7 }),
    save: () => void stack.push({ ...state }),
    restore: () => {
      Object.assign(state, stack.pop());
      dash = [];
    },
    setLineDash: (next: number[]) => {
      dash = next;
    },
  };
  const names = ['beginPath', 'rect', 'clip', 'fillRect', 'strokeRect', 'clearRect', 'fillText', 'setTransform', 'moveTo', 'lineTo', 'stroke', 'fill', 'closePath'];
  for (const name of names) Object.assign(target, { [name]: record(name) });
  for (const key of Object.keys(state) as (keyof typeof state)[]) {
    Object.defineProperty(target, key, { get: () => state[key], set: (value) => Object.assign(state, { [key]: value }) });
  }
  return target as unknown as PaintContext & { calls: Call[] };
}

export const theme: GridTheme = {
  background: '#ffffff',
  foreground: '#111111',
  gridLine: '#eeeeee',
  headerBackground: '#f3f3f2',
  headerText: '#6b6b6b',
  headerMarked: '#e6e6e5',
  accent: '#050a30',
  frozenLine: '#8a8a8a',
  font: 'Geist, sans-serif',
  peers: ['#4a9ee0', '#ec8a47'],
};

export const text = (value: string, style: SheetStyle | null = null): GridCell => ({ text: value, kind: 'text', style });
export const num = (value: string, style: SheetStyle | null = null): GridCell => ({ text: value, kind: 'number', style });

export interface SourceSpec {
  rows?: number;
  cols?: number;
  frozenRows?: number;
  frozenCols?: number;
  cells?: Record<string, GridCell>;
  merges?: Area[];
  rowSize?: (row: number) => number;
  colSize?: (col: number) => number;
  cell?: GridSource['cell'];
}

export function source(spec: SourceSpec = {}): GridSource {
  return {
    rowCount: spec.rows ?? 100,
    colCount: spec.cols ?? 26,
    frozenRows: spec.frozenRows ?? 0,
    frozenCols: spec.frozenCols ?? 0,
    rowSize: spec.rowSize ?? (() => 20),
    colSize: spec.colSize ?? (() => 100),
    cell: spec.cell ?? ((row, col) => spec.cells?.[`${row},${col}`] ?? null),
    merges: spec.merges ?? [],
    subscribe: () => () => {},
  };
}

export function draw(spec: SourceSpec = {}, over: Partial<Scene> & { scrollX?: number; scrollY?: number; measure?: Measure } = {}) {
  const sheet = source(spec);
  const { scrollX = 0, scrollY = 0, measure, ...rest } = over;
  const view = makeView({
    width: 500,
    height: 224,
    rows: buildAxis(sheet.rowCount, (i) => sheet.rowSize(i)),
    cols: buildAxis(sheet.colCount, (i) => sheet.colSize(i)),
    frozenRows: sheet.frozenRows,
    frozenCols: sheet.frozenCols,
    scrollX,
    scrollY,
  });
  const ctx = recorder();
  const scene: Scene = {
    view,
    source: sheet,
    theme,
    dpr: 1,
    selection: selectCell(sheet.merges, { row: 1, col: 1 }),
    peers: [],
    tags: new Set(),
    pointArea: null,
    guide: null,
    ...rest,
  };
  paint(ctx, scene, measure ?? createMeasure(ctx));
  const calls = ctx.calls;
  const texts = () => calls.filter((c) => c.name === 'fillText').map((c) => c.args[0] as string);
  const textCall = (value: string) => calls.find((c) => c.name === 'fillText' && c.args[0] === value);
  const rects = (color: string) =>
    calls.filter((c) => c.name === 'fillRect' && c.fillStyle === color).map((c) => c.args as number[]);
  return { calls, view, texts, textCall, rects };
}
