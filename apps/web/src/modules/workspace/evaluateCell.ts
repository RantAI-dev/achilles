const CELL_ERRORS = ['#CYCLE', '#ERR', '#FORMULA'];

/**
 * What a sheet cell shows: its text, or the result of its formula. `path` holds the cells being
 * computed, so a formula that comes back to one of them is a cycle. `done` holds the results so far:
 * without it, cells that read the same cells again and again double the work at each step.
 */
export function evaluateCell(
  ref: string,
  cells: Record<string, string>,
  path: string[] = [],
  done = new Map<string, string>()
): string {
  if (path.includes(ref)) return '#CYCLE';
  const known = done.get(ref);
  if (known !== undefined) return known;
  const result = computeCell(ref, cells, path, done);
  done.set(ref, result);
  return result;
}

function computeCell(
  ref: string,
  cells: Record<string, string>,
  path: string[],
  done: Map<string, string>
): string {
  const raw = cells[ref] ?? '';
  if (!raw.startsWith('=')) return raw;
  const expr = raw.slice(1).trim().toUpperCase();

  // An error in a cell this formula reads is this cell's error too, not a zero.
  let failed: string | null = null;
  const numOf = (cellRef: string): number => {
    if (failed) return 0;
    const val = evaluateCell(cellRef, cells, [...path, ref], done);
    if (CELL_ERRORS.includes(val)) failed = val;
    const parsed = parseFloat(val);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  // SUM(X1:X9)
  const sumMatch = expr.match(/^SUM\(([A-E])(\d+):([A-E])(\d+)\)$/);
  if (sumMatch) {
    const [, col1, r1, col2, r2] = sumMatch;
    if (col1 === col2) {
      let total = 0;
      for (let r = Number(r1); r <= Number(r2); r++) {
        total += numOf(`${col1}${r}`);
      }
      return failed ?? String(Math.round(total * 100) / 100);
    }
  }

  // AVERAGE(X1:X9)
  const avgMatch = expr.match(/^AVERAGE\(([A-E])(\d+):([A-E])(\d+)\)$/);
  if (avgMatch) {
    const [, col1, r1, col2, r2] = avgMatch;
    if (col1 === col2) {
      let total = 0;
      let count = 0;
      for (let r = Number(r1); r <= Number(r2); r++) {
        total += numOf(`${col1}${r}`);
        count++;
      }
      if (failed) return failed;
      return count ? String(Math.round((total / count) * 100) / 100) : '0';
    }
  }

  // Only arithmetic over cells is evaluated; anything else is not a formula this sheet knows.
  if (!/^[0-9+\-*/().\s]+$/.test(expr.replace(/[A-E]\d+/g, '0'))) return '#FORMULA';
  try {
    const substituted = expr.replace(/([A-E]\d+)/g, (match) => String(numOf(match)));
    if (failed) return failed;
    if (/^[0-9+\-*/().\s]+$/.test(substituted)) {
      const fn = new Function(`return (${substituted});`);
      const res = Number(fn());
      if (Number.isFinite(res)) {
        return String(Math.round(res * 1000) / 1000);
      }
    }
  } catch {
    return '#ERR';
  }
  return '#FORMULA';
}
