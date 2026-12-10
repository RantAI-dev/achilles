import React from 'react';
import { ASSET_META } from '../../components/ui/AssetBadge';
import { Clock3 } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { UserProfile, WorkspaceAsset, WorkspaceAssetType } from '../../types/achilles';
import { HomeCard, HomeEmpty, HomeLink } from './homeUi';

/** Simple drawn previews, one per kind. They are decoration, not the file's real content. */
const Preview: React.FC<{ type: WorkspaceAssetType }> = ({ type }) => {
  if (type === 'sheet') {
    return (
      <div className="absolute inset-x-3 top-3 -bottom-1.5 rounded-md bg-background p-2 shadow-[0_0_0_1px_var(--border)]">
        <div className="grid grid-cols-4 gap-0.5">
          {Array.from({ length: 24 }, (_, i) => (
            <i key={i} className={cn('h-[9px] rounded-[1px]', [5, 9, 10, 14].includes(i) ? 'bg-ok/55' : 'bg-muted')} />
          ))}
        </div>
      </div>
    );
  }
  if (type === 'slide') {
    return (
      <div className="absolute inset-x-4 inset-y-3.5 grid content-center rounded-md bg-[var(--art-slide)] px-2.5">
        <b className="mb-1.5 block h-1.5 w-[55%] rounded-sm bg-[var(--art-slide-accent)]" />
        <i className="block h-1 w-4/5 rounded-sm bg-white/35" />
      </div>
    );
  }
  if (type === 'base') {
    return (
      <div className="absolute inset-x-3 top-3 -bottom-1.5 grid grid-cols-3 gap-1.5">
        {[0, 1, 2].map((i) => (
          <div key={i} className="rounded-[5px] bg-background p-[5px] shadow-[0_0_0_1px_var(--border)]">
            <i className={cn('mb-1 block h-1 w-3/5 rounded-sm opacity-70', ['bg-sky-500', 'bg-amber-500', 'bg-emerald-500'][i])} />
            <i className="mb-1 block h-1 rounded-sm bg-border" />
            <i className="block h-1 w-2/3 rounded-sm bg-border" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="absolute inset-x-3 top-3 -bottom-1.5 rounded-md bg-background p-2 shadow-[0_0_0_1px_var(--border)]">
      <i className="mb-1.5 block h-1.5 w-3/5 rounded-sm bg-fg-3/50" />
      {[100, 85, 92, 70].map((w, i) => (
        <i key={i} className="mb-[5px] block h-1 rounded-sm bg-border" style={{ width: `${w}%` }} />
      ))}
    </div>
  );
};

interface HomeFilesProps {
  assets: WorkspaceAsset[];
  getUser: (id: string) => UserProfile;
  onOpen: (id: string) => void;
  onAll: () => void;
  /** Cards per row; the widget sets it from its size. Without it the row follows the width. */
  columns?: 2 | 3 | 4;
}

const COLUMNS = { 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4' } as const;

export const HomeFiles: React.FC<HomeFilesProps> = ({ assets, getUser, onOpen, onAll, columns }) => (
  <HomeCard title="Recent files" icon={Clock3} action={<HomeLink onClick={onAll}>All files</HomeLink>}>
    {assets.length === 0 ? (
      <HomeEmpty>No files yet.</HomeEmpty>
    ) : (
      <div className="@container/files">
        <div
          className={cn(
            'grid grid-cols-2 gap-x-4 gap-y-3',
            columns ? [COLUMNS[columns], 'gap-4 @max-[420px]/files:grid-cols-2'] : '@[560px]/files:grid-cols-4 @[560px]/files:gap-4'
          )}
        >
          {(columns ? assets.slice(0, columns) : assets).map((a) => {
            const meta = ASSET_META[a.type];
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => onOpen(a.id)}
                className="group/file min-w-0 rounded-xl text-left outline-none cursor-pointer focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="relative h-[108px] overflow-hidden rounded-xl bg-muted transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] group-hover/file:-translate-y-0.5 group-hover/file:shadow-[0_10px_24px_-14px_rgb(16_24_64/0.28)] group-active/file:scale-[0.98] motion-reduce:transition-none">
                  <Preview type={a.type} />
                </div>
                <div className="mt-2 flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
                  <meta.Icon className={cn('h-3.5 w-3.5 shrink-0', meta.colorClass)} />
                  <span className="truncate">{a.title}</span>
                </div>
                <div className="truncate text-xs text-fg-3">
                  Edited {a.updatedAt} · {getUser(a.ownerId).name}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    )}
  </HomeCard>
);
