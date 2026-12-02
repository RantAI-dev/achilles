import React from 'react';
import { Lock } from 'lucide-react';
import type { BaseRecord, BaseStage, WorkspaceAsset } from '../../../types/achilles';

interface AssetThumbnailPreviewProps {
  asset: WorkspaceAsset;
  baseRecords: BaseRecord[];
}

const SHEET_PREVIEW_ROWS = [
  { label: 'Social Media', plan: '$4,500', actual: '$3,200' },
  { label: 'Event Sponsors', plan: '$6,000', actual: '$4,800' },
  { label: 'Content & Design', plan: '$3,500', actual: '$2,400' },
  { label: 'Total Q4', plan: '$19,000', actual: '$13,950', bold: true },
];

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

export const AssetThumbnailPreview: React.FC<AssetThumbnailPreviewProps> = ({
  asset,
  baseRecords,
}) => {
  if (asset.type === 'doc') {
    const isConfidential = Boolean(asset.aiExcluded);
    return (
      <div className="relative h-full w-full rounded-t-md border border-b-0 border-border/80 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5">
        <div className={`p-3 space-y-1.5 ${isConfidential ? 'blur-[1.5px] opacity-55 select-none' : ''}`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[8px] font-mono uppercase tracking-wider text-muted-foreground/75 truncate">
              {asset.folder}
            </span>
            <span className="h-1.5 w-6 rounded-full bg-sky-500/25 shrink-0" />
          </div>
          <p className="text-[10.5px] font-semibold tracking-[-0.01em] text-foreground/90 leading-snug truncate">
            {asset.title}
          </p>
          <p className="text-[8.5px] leading-[1.45] text-muted-foreground line-clamp-3">
            {asset.description || 'Collaborative team document with live editing and comments.'}
          </p>
          <div className="pt-1 space-y-1.5">
            <div className="h-1.5 w-11/12 rounded-full bg-muted/80" />
            <div className="h-1.5 w-3/4 rounded-full bg-muted/65" />
          </div>
        </div>

        {isConfidential && (
          <div className="absolute inset-0 flex items-center justify-center bg-card/35">
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-card/95 px-2.5 py-1 text-[10px] font-medium text-amber-700 dark:text-amber-300 shadow-xs">
              <Lock className="h-2.5 w-2.5 shrink-0" />
              Confidential
            </span>
          </div>
        )}

        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-card via-card/60 to-transparent" />
      </div>
    );
  }

  if (asset.type === 'sheet') {
    const isBudgetTemplate = asset.templateKind === 'budget';
    const rows = isBudgetTemplate
      ? SHEET_PREVIEW_ROWS
      : [
          { label: 'Q1 Forecast', plan: '$12,000', actual: '$11,400' },
          { label: 'Q2 Forecast', plan: '$14,500', actual: '$13,200' },
          { label: 'Q3 Forecast', plan: '$15,000', actual: '$14,100' },
          { label: 'Total', plan: '$41,500', actual: '$38,700', bold: true },
        ];

    return (
      <div className="relative h-full w-full rounded-t-md border border-b-0 border-border/80 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5">
        {/* Mini Spreadsheet Header */}
        <div className="grid grid-cols-[1.5fr_1fr_1fr] border-b border-border/75 bg-emerald-500/[0.08] px-2.5 py-1.5 text-[8px] font-semibold text-emerald-800 dark:text-emerald-300">
          <span className="truncate">Category</span>
          <span className="text-right tabular-nums">Planned</span>
          <span className="text-right tabular-nums">Actual</span>
        </div>
        {/* Mini Cells */}
        <div className="divide-y divide-border/55">
          {rows.map((row) => (
            <div
              key={row.label}
              className={`grid grid-cols-[1.5fr_1fr_1fr] px-2.5 py-1.5 text-[8.5px] leading-none ${
                row.bold
                  ? 'bg-muted/35 font-semibold text-foreground'
                  : 'text-muted-foreground'
              }`}
            >
              <span className="truncate pr-1 text-foreground/85">{row.label}</span>
              <span className="text-right font-mono tabular-nums">{row.plan}</span>
              <span className="text-right font-mono tabular-nums text-foreground/85">
                {row.actual}
              </span>
            </div>
          ))}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-card via-card/50 to-transparent" />
      </div>
    );
  }

  if (asset.type === 'slide') {
    const embeddedBaseId = asset.embeddedBaseId;
    const roadmapCount = embeddedBaseId
      ? baseRecords.filter((r) => r.tableId === embeddedBaseId).length
      : 0;
    return (
      <div className="relative h-full w-full flex items-center justify-center pb-2.5">
        <div className="w-full h-full rounded-md border border-border/85 bg-card shadow-[0_1px_3px_rgba(0,0,0,0.05)] p-2.5 flex flex-col justify-between overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="rounded bg-amber-500/10 border border-amber-500/20 px-1.5 py-0.5 text-[7.5px] font-mono font-semibold text-amber-700 dark:text-amber-300">
              SLIDE 01
            </span>
            <span className="text-[8px] font-mono tabular-nums text-muted-foreground">
              3 slides
            </span>
          </div>

          <div className="space-y-0.5">
            <p className="text-[10.5px] font-bold tracking-[-0.02em] text-foreground leading-tight truncate">
              {asset.title}
            </p>
            <p className="text-[8px] text-muted-foreground truncate">
              {asset.description || 'Team presentation & live metrics'}
            </p>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded border border-border/70 bg-muted/35 px-1.5 py-1">
              <p className="text-[9px] font-bold font-mono tabular-nums text-primary leading-none">
                94%
              </p>
              <p className="text-[7px] text-muted-foreground truncate mt-0.5">CSAT</p>
            </div>
            <div className="rounded border border-border/70 bg-muted/35 px-1.5 py-1">
              <p className="text-[9px] font-bold font-mono tabular-nums text-primary leading-none">
                4
              </p>
              <p className="text-[7px] text-muted-foreground truncate mt-0.5">Teams</p>
            </div>
            <div className="rounded border border-border/70 bg-muted/35 px-1.5 py-1">
              <p className="text-[9px] font-bold font-mono tabular-nums text-primary leading-none">
                {roadmapCount}
              </p>
              <p className="text-[7px] text-muted-foreground truncate mt-0.5">Items</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (asset.type === 'form') {
    const backingId = asset.backingBaseId;
    const responseCount = backingId
      ? baseRecords.filter((r) => r.tableId === backingId).length
      : 0;
    return (
      <div className="relative h-full w-full rounded-t-md border border-b-0 border-t-2 border-border/80 border-t-rose-500/80 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5">
        <div className="p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-1.5">
            <p className="text-[9.5px] font-semibold text-foreground/90 truncate">
              {asset.title}
            </p>
            <span className="rounded-full bg-rose-500/10 px-1.5 py-0.5 text-[7.5px] font-mono font-medium tabular-nums text-rose-700 dark:text-rose-300 shrink-0">
              {responseCount} resp
            </span>
          </div>

          {/* Mini field 1 */}
          <div className="space-y-1">
            <div className="h-1.5 w-1/2 rounded-full bg-muted-foreground/30" />
            <div className="h-4 w-full rounded border border-border/80 bg-muted/30 px-1.5 flex items-center">
              <span className="text-[7.5px] text-muted-foreground/75 truncate">
                Your feedback summary...
              </span>
            </div>
          </div>

          {/* Mini field 2 */}
          <div className="flex items-center gap-2 pt-0.5">
            <span className="inline-flex items-center gap-1 text-[7.5px] text-muted-foreground">
              <span className="h-2 w-2 rounded-full border border-rose-500 bg-rose-500/20" />
              Product
            </span>
            <span className="inline-flex items-center gap-1 text-[7.5px] text-muted-foreground">
              <span className="h-2 w-2 rounded-full border border-border" />
              Design
            </span>
            <span className="inline-flex items-center gap-1 text-[7.5px] text-muted-foreground">
              <span className="h-2 w-2 rounded-full border border-border" />
              Ops
            </span>
          </div>
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-card via-card/60 to-transparent" />
      </div>
    );
  }

  // Base preview: live records from AchillesContext
  const records = baseRecords.filter((r) => r.tableId === asset.id);
  const previewRecords = records.slice(0, 4);

  return (
    <div className="relative h-full w-full rounded-t-md border border-b-0 border-border/80 bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] overflow-hidden transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover:-translate-y-0.5">
      {/* Mini Base Table Header */}
      <div className="flex items-center justify-between gap-2 border-b border-border/75 bg-muted/45 px-2.5 py-1.5">
        <span className="text-[8px] font-semibold uppercase tracking-wider text-muted-foreground">
          Records
        </span>
        <span className="text-[8px] font-mono tabular-nums text-muted-foreground">
          {records.length} {records.length === 1 ? 'row' : 'rows'}
        </span>
      </div>

      {previewRecords.length === 0 ? (
        <div className="p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="h-1.5 w-3/5 rounded-full bg-muted/80" />
            <div className="h-2.5 w-10 rounded bg-muted/70" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="h-1.5 w-1/2 rounded-full bg-muted/65" />
            <div className="h-2.5 w-10 rounded bg-muted/55" />
          </div>
        </div>
      ) : (
        <div className="divide-y divide-border/50">
          {previewRecords.map((rec) => (
            <div
              key={rec.id}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[8.5px]"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className={`h-1.5 w-1.5 rounded-full shrink-0 ${STAGE_DOT_CLASS[rec.stage]}`}
                />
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
      )}

      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-card via-card/55 to-transparent" />
    </div>
  );
};
