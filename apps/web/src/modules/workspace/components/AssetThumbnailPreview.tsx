import React from 'react';
import { Lock } from 'lucide-react';
import { ASSET_META } from '../../../components/ui/AssetBadge';
import type { BaseRecord, BaseStage, WorkspaceAsset } from '../../../types/achilles';

interface AssetThumbnailPreviewProps {
  asset: WorkspaceAsset;
  baseRecords: BaseRecord[];
}

const STAGE_DOT_CLASS: Record<BaseStage, string> = {
  Done: 'bg-emerald-500',
  Review: 'bg-amber-500',
  'In Progress': 'bg-sky-500',
  Backlog: 'bg-muted-foreground/45',
};

const STAGE_PILL_CLASS: Record<BaseStage, string> = {
  Done: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  Review: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  'In Progress': 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  Backlog: 'bg-muted text-muted-foreground',
};

const CARD_CLASS =
  'relative h-full w-full rounded-t-md border border-b-0 border-border/80 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5';
const FADE_CLASS =
  'pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-card via-card/55 to-transparent';

/** The large kind icon shown when a file has no content to preview, as a plain file does. */
const KindFallback: React.FC<{ asset: WorkspaceAsset }> = ({ asset }) => {
  const meta = ASSET_META[asset.type];
  return (
    <div className={`${CARD_CLASS} flex items-center justify-center`} aria-hidden="true">
      <meta.Icon className={`h-10 w-10 ${meta.colorClass}`} />
    </div>
  );
};

/** The first rows and columns a sheet actually holds, or null when it holds no cells. */
function sheetPreviewRows(cells: Record<string, string> | undefined): string[][] | null {
  if (!cells) return null;
  const byRow = new Map<number, Map<string, string>>();
  for (const [ref, value] of Object.entries(cells)) {
    const match = /^([A-Z]+)(\d+)$/.exec(ref);
    if (!match) continue;
    const row = Number(match[2]);
    if (!byRow.has(row)) byRow.set(row, new Map());
    byRow.get(row)!.set(match[1], value);
  }
  const rows = [...byRow.keys()]
    .sort((a, b) => a - b)
    .filter((row) => [...byRow.get(row)!.values()].some((value) => value.trim() !== ''));
  if (rows.length === 0) return null;
  const cols = [...new Set(rows.flatMap((row) => [...byRow.get(row)!.keys()]))]
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .slice(0, 4);
  return rows.slice(0, 4).map((row) => cols.map((col) => byRow.get(row)!.get(col) ?? ''));
}

export const AssetThumbnailPreview: React.FC<AssetThumbnailPreviewProps> = ({
  asset,
  baseRecords,
}) => {
  const description = asset.description.trim();

  if (asset.type === 'doc') {
    if (!description) return <KindFallback asset={asset} />;
    const isConfidential = Boolean(asset.aiExcluded);
    return (
      <div className={CARD_CLASS}>
        <div className={`p-3 space-y-1.5 ${isConfidential ? 'blur-[1.5px] opacity-55 select-none' : ''}`}>
          <p className="text-[10.5px] font-semibold tracking-[-0.01em] text-foreground/90 leading-snug truncate">
            {asset.title}
          </p>
          <p className="text-[8.5px] leading-[1.45] text-muted-foreground line-clamp-3">
            {description}
          </p>
        </div>

        {isConfidential && (
          <div className="absolute inset-0 flex items-center justify-center bg-card/35">
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-card/95 px-2.5 py-1 text-[10px] font-medium text-amber-700 dark:text-amber-300 shadow-xs">
              <Lock className="h-2.5 w-2.5 shrink-0" />
              Confidential
            </span>
          </div>
        )}

        <div className={FADE_CLASS} />
      </div>
    );
  }

  if (asset.type === 'sheet') {
    const rows = sheetPreviewRows(asset.sheetCells);
    if (!rows) return <KindFallback asset={asset} />;
    const colCount = rows[0].length;
    return (
      <div className={CARD_CLASS}>
        <div className="divide-y divide-border/55">
          {rows.map((row, rowIndex) => (
            <div
              key={rowIndex}
              className={`grid px-2.5 py-1.5 text-[8.5px] leading-none ${
                rowIndex === 0
                  ? 'bg-muted/35 font-semibold text-foreground'
                  : 'text-muted-foreground'
              }`}
              style={{ gridTemplateColumns: `repeat(${colCount}, minmax(0, 1fr))` }}
            >
              {row.map((cell, colIndex) => (
                <span key={colIndex} className="truncate pr-1 last:pr-0">
                  {cell}
                </span>
              ))}
            </div>
          ))}
        </div>
        <div className={FADE_CLASS} />
      </div>
    );
  }

  if (asset.type === 'slide') {
    const roadmapCount = asset.embeddedBaseId
      ? baseRecords.filter((r) => r.tableId === asset.embeddedBaseId).length
      : 0;
    if (!description && !asset.embeddedBaseId) return <KindFallback asset={asset} />;
    return (
      <div className={CARD_CLASS}>
        <div className="p-3 space-y-1.5">
          <p className="text-[10.5px] font-bold tracking-[-0.02em] text-foreground leading-tight truncate">
            {asset.title}
          </p>
          {description && (
            <p className="text-[8.5px] leading-[1.45] text-muted-foreground line-clamp-3">
              {description}
            </p>
          )}
          {asset.embeddedBaseId && (
            <p className="pt-0.5 text-[8px] font-medium text-muted-foreground tabular-nums">
              {roadmapCount} roadmap items
            </p>
          )}
        </div>
        <div className={FADE_CLASS} />
      </div>
    );
  }

  if (asset.type === 'form') {
    const responseCount = asset.backingBaseId
      ? baseRecords.filter((r) => r.tableId === asset.backingBaseId).length
      : 0;
    if (!description && !asset.backingBaseId) return <KindFallback asset={asset} />;
    return (
      <div
        className={`${CARD_CLASS} border-t-2 border-t-rose-500/80`}
      >
        <div className="p-3 space-y-1.5">
          <p className="text-[9.5px] font-semibold text-foreground/90 truncate">{asset.title}</p>
          {description && (
            <p className="text-[8.5px] leading-[1.45] text-muted-foreground line-clamp-3">
              {description}
            </p>
          )}
          {asset.backingBaseId && (
            <p className="pt-0.5 text-[8px] font-medium text-muted-foreground tabular-nums">
              {responseCount} responses
            </p>
          )}
        </div>
        <div className={FADE_CLASS} />
      </div>
    );
  }

  // Base preview: the records the file really has, when it has any.
  const records = baseRecords.filter((r) => r.tableId === asset.id);
  if (records.length === 0) return <KindFallback asset={asset} />;
  const previewRecords = records.slice(0, 4);

  return (
    <div className={CARD_CLASS}>
      <div className="flex items-center justify-between gap-2 border-b border-border/75 bg-muted/45 px-2.5 py-1.5">
        <span className="text-[8px] font-semibold uppercase tracking-wider text-muted-foreground">
          Records
        </span>
        <span className="text-[8px] font-mono tabular-nums text-muted-foreground">
          {records.length} {records.length === 1 ? 'row' : 'rows'}
        </span>
      </div>

      <div className="divide-y divide-border/50">
        {previewRecords.map((rec) => (
          <div
            key={rec.id}
            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[8.5px]"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${STAGE_DOT_CLASS[rec.stage]}`} />
              <span className="truncate text-foreground/85">{rec.title}</span>
            </div>
            <span
              className={`rounded px-1.5 py-0.5 text-[7.5px] font-medium leading-none shrink-0 ${STAGE_PILL_CLASS[rec.stage]}`}
            >
              {rec.stage}
            </span>
          </div>
        ))}
      </div>

      <div className={FADE_CLASS} />
    </div>
  );
};
