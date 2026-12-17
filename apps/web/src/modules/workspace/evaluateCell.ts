/** What a sheet cell shows: its text, or the result of its formula. */
export function evaluateCell(ref: string, cells: Record<string, string>, depth = 0): string {
  if (depth > 8) return '#CYCLE';
  const raw = cells[ref] ?? '';
  if (!raw.startsWith('=')) return raw;
  const expr = raw.slice(1).trim().toUpperCase();

  const numOf = (cellRef: string): number => {
    const val = evaluateCell(cellRef, cells, depth + 1);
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
      return String(Math.round(total * 100) / 100);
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
      return count ? String(Math.round((total / count) * 100) / 100) : '0';
    }
  }

  // Replace cell refs and evaluate safe arithmetic
  try {
    const substituted = expr.replace(/([A-E]\d+)/g, (match) => String(numOf(match)));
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
