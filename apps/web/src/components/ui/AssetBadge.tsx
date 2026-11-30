import React from 'react';
import {
  ClipboardList,
  Database,
  FileSpreadsheet,
  FileText,
  Presentation,
} from 'lucide-react';
import type { WorkspaceAssetType } from '../../types/achilles';

export const ASSET_META: Record<
  WorkspaceAssetType,
  { label: string; shortLabel: string; colorClass: string; bgClass: string; Icon: React.FC<{ className?: string }> }
> = {
  doc: {
    label: 'Doc',
    shortLabel: 'DOC',
    colorClass: 'text-sky-700 dark:text-sky-400',
    bgClass: 'bg-muted/60 border-border',
    Icon: FileText,
  },
  sheet: {
    label: 'Sheet',
    shortLabel: 'SHEET',
    colorClass: 'text-emerald-700 dark:text-emerald-400',
    bgClass: 'bg-muted/60 border-border',
    Icon: FileSpreadsheet,
  },
  slide: {
    label: 'Slide',
    shortLabel: 'SLIDE',
    colorClass: 'text-amber-700 dark:text-amber-400',
    bgClass: 'bg-muted/60 border-border',
    Icon: Presentation,
  },
  form: {
    label: 'Form',
    shortLabel: 'FORM',
    colorClass: 'text-rose-700 dark:text-rose-400',
    bgClass: 'bg-muted/60 border-border',
    Icon: ClipboardList,
  },
  base: {
    label: 'Base',
    shortLabel: 'BASE',
    colorClass: 'text-foreground/75',
    bgClass: 'bg-muted/60 border-border',
    Icon: Database,
  },
};

export const AssetIcon: React.FC<{ type: WorkspaceAssetType; size?: 'sm' | 'md' }> = ({ type, size = 'md' }) => {
  const { Icon, colorClass, bgClass } = ASSET_META[type];
  const box = size === 'sm' ? 'h-7 w-7 rounded-md' : 'h-9 w-9 rounded-lg';
  const ic = size === 'sm' ? 'h-3.5 w-3.5' : 'h-4.5 w-4.5';
  return (
    <div className={`${box} ${bgClass} border inline-flex shrink-0 items-center justify-center`}>
      <Icon className={`${ic} ${colorClass}`} />
    </div>
  );
};
