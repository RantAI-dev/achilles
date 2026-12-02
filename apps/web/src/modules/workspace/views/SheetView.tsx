import React, { useEffect, useMemo, useState } from 'react';
import { Cpu, Download, Sparkles } from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type { WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';

const COLS = ['A', 'B', 'C', 'D', 'E'];
const ROWS = [1, 2, 3, 4, 5, 6, 7];

const DEFAULT_FALLBACK_CELLS: Record<string, string> = {
  A1: 'Item',
  B1: 'Category',
  C1: 'Amount',
  D1: 'Notes',
};

function evaluateCell(ref: string, cells: Record<string, string>, depth = 0): string {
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

export const SheetView: React.FC<{ asset: WorkspaceAsset; canEdit?: boolean }> = ({
  asset,
  canEdit = false,
}) => {
  const { showToast } = useAchilles();
  const [cells, setCells] = useState<Record<string, string>>(
    () => asset.sheetCells ?? DEFAULT_FALLBACK_CELLS
  );
  const [selectedRef, setSelectedRef] = useState<string>('D7');
  const [copilotPrompt, setCopilotPrompt] = useState('');

  useEffect(() => {
    setCells(asset.sheetCells ?? DEFAULT_FALLBACK_CELLS);
  }, [asset.id, asset.sheetCells]);

  const computed = useMemo(() => {
    const out: Record<string, string> = {};
    for (const r of ROWS) {
      for (const c of COLS) {
        const key = `${c}${r}`;
        out[key] = evaluateCell(key, cells);
      }
    }
    return out;
  }, [cells]);

  const formatDisplay = (ref: string, val: string) => {
    if (!val) return '';
    const col = ref[0];
    const row = Number(ref.slice(1));
    if (row === 1 || col === 'A') return val;
    const n = Number(val);
    if (!Number.isFinite(n)) return val;
    if (col === 'E') return `${(n * 100).toFixed(1)}%`;
    return `$${n.toLocaleString('en-US')}`;
  };

  const applyCopilotFormula = () => {
    if (!canEdit) return;
    const lower = copilotPrompt.toLowerCase();
    let formula = '=SUM(D2:D6)';
    let target = selectedRef;
    if (lower.includes('average') || lower.includes('avg')) {
      formula = '=AVERAGE(C2:C6)';
    } else if (lower.includes('ratio') || lower.includes('%') || lower.includes('spent')) {
      formula = '=C7/B7';
      target = 'E7';
    } else {
      formula = '=SUM(D2:D6)';
      target = 'D7';
    }
    setCells((prev) => ({ ...prev, [target]: formula }));
    setSelectedRef(target);
    setCopilotPrompt('');
    showToast('Copilot Formula applied', `Inserted ${formula} into ${target}.`, 'ai');
  };

  return (
    <div className="flex-1 flex flex-col bg-background overflow-hidden">
      {/* Engine & Formula Bar */}
      <div className="px-6 py-2.5 border-b border-border bg-muted/30 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-mono font-medium text-emerald-700 dark:text-emerald-300">
            <Cpu className="h-3.5 w-3.5" />
            Live Formula Engine
          </span>
          <span className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-mono text-muted-foreground tabular-nums">
            .xlsx Compatible
          </span>
          <span className="text-xs text-muted-foreground hidden sm:inline tabular-nums">
            {canEdit ? 'Instant Cell Recalculation' : 'Read-only workbook'}
          </span>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            showToast('Exported .xlsx workbook', `${asset.title}.xlsx downloaded.`, 'success')
          }
        >
          <Download className="h-3.5 w-3.5" />
          Export .xlsx
        </Button>
      </div>

      {/* Live Formula Bar + Copilot Formula Helper */}
      <div className="px-6 py-2.5 border-b border-border flex flex-col md:flex-row gap-2.5 bg-card">
        <div className="flex-1 h-9 flex items-center gap-2 rounded-md border border-input bg-muted/30 px-3 focus-within:border-primary">
          <span className="w-9 text-center font-mono text-xs font-bold text-primary border-r border-border pr-2 tabular-nums">
            {selectedRef}
          </span>
          <span className="font-mono text-xs text-muted-foreground italic">fx</span>
          <input
            type="text"
            value={cells[selectedRef] ?? ''}
            readOnly={!canEdit}
            disabled={!canEdit}
            onChange={(e) => {
              if (!canEdit) return;
              setCells((prev) => ({ ...prev, [selectedRef]: e.target.value }));
            }}
            className="flex-1 bg-transparent font-mono text-sm text-foreground focus:outline-none disabled:opacity-75 disabled:cursor-default"
            placeholder={canEdit ? 'Enter value or Excel formula e.g. =SUM(B2:B6)' : 'Read-only cell'}
          />
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={copilotPrompt}
            disabled={!canEdit}
            onChange={(e) => setCopilotPrompt(e.target.value)}
            placeholder={
              canEdit ? "Copilot Formula: e.g. 'spent %' or 'average spend'" : 'Read-only workbook'
            }
            className="w-64 h-9 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary disabled:opacity-60 disabled:cursor-not-allowed"
          />
          <Button variant="copilot" size="md" disabled={!canEdit} onClick={applyCopilotFormula}>
            <Sparkles className="h-4 w-4" />
            Generate
          </Button>
        </div>
      </div>

      {/* Interactive Spreadsheet Grid */}
      <div className="flex-1 overflow-auto pb-24">
        <table className="w-full border-collapse text-sm min-w-[720px]">
          <thead>
            <tr className="bg-muted/50 text-xs text-muted-foreground font-mono">
              <th className="w-10 border border-border py-2 text-center">#</th>
              {COLS.map((c) => (
                <th key={c} className="border border-border py-2 text-center font-semibold">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((r) => (
              <tr
                key={r}
                className={
                  r === 1
                    ? 'bg-muted/35 font-semibold'
                    : r === 7
                      ? 'bg-primary/[0.05] font-semibold'
                      : ''
                }
              >
                <td className="border border-border bg-muted/40 text-center font-mono text-xs text-muted-foreground py-2.5 tabular-nums">
                  {r}
                </td>
                {COLS.map((c) => {
                  const ref = `${c}${r}`;
                  const isSel = selectedRef === ref;
                  const isNumeric = c !== 'A' && r > 1;
                  return (
                    <td
                      key={ref}
                      onClick={() => setSelectedRef(ref)}
                      className={`border border-border px-3 py-2.5 cursor-cell transition-colors ${
                        isSel
                          ? 'ring-2 ring-inset ring-primary bg-primary/[0.06]'
                          : 'hover:bg-muted/35'
                      } ${isNumeric ? 'text-right font-mono tabular-nums' : 'text-left'} ${
                        c === 'E' && r > 1
                          ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                          : 'text-foreground'
                      }`}
                    >
                      {formatDisplay(ref, computed[ref])}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>

        <div className="px-6 py-4 text-xs text-muted-foreground flex flex-wrap items-center justify-between gap-2">
          <span>
            {canEdit
              ? 'Tip: Click any cell (e.g. B2 or C2) and edit its number in the formula bar above — totals and spent % recalculate live!'
              : 'Read-only access: click any cell to inspect its formula in the formula bar above.'}
          </span>
          <span className="font-mono text-emerald-600 dark:text-emerald-400">
            Sheet1 · {asset.title}
          </span>
        </div>
      </div>
    </div>
  );
};
