import React from 'react';
import { DataTable, type DataColumn, type DataGroup } from '../../../../../components/ui/data-table';
import { UserAvatar } from '../../../../../components/ui/UserAvatar';
import { useElementWidth } from '../../../../../lib/useElementWidth';
import type { PortfolioRow } from '../../portfolioData';
import { HealthBadge, ProgressBar } from '../shared';
import { ProjectTile, TargetChip } from './projectBits';

interface PortfolioTableProps {
  groups: DataGroup<PortfolioRow>[];
  today: string;
  selectedId: string | null;
  onOpen: (id: string) => void;
  empty: React.ReactNode;
}

/** Projects in the app's one list table, in sections by the view's grouping. A row opens the project's peek. */
export const PortfolioTable: React.FC<PortfolioTableProps> = ({ groups, today, selectedId, onOpen, empty }) => {
  const [box, width] = useElementWidth<HTMLDivElement>();
  // A narrow panel (the peek open, a small window) keeps what decides: project, health, progress, target.
  const wide = width === 0 || width >= 860;
  const columns: DataColumn<PortfolioRow>[] = [
    {
      id: 'project',
      header: 'Project',
      sortValue: (r) => r.project.name,
      cell: (r) => (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpen(r.project.id);
          }}
          className="flex min-w-0 items-center gap-2.5 text-left outline-none cursor-pointer focus-visible:underline"
        >
          <ProjectTile project={r.project} />
          <span className="truncate text-sm font-medium text-foreground">{r.project.name}</span>
          <span className="shrink-0 text-xs text-fg-3">{r.project.key}</span>
        </button>
      ),
    },
    {
      id: 'health',
      header: 'Health',
      width: 136,
      sortValue: (r) => r.health.health,
      cell: (r) => <HealthBadge health={r.health.health} />,
    },
    {
      id: 'progress',
      header: 'Progress',
      width: 136,
      sortValue: (r) => r.health.progress.pct,
      cell: (r) => (
        <ProgressBar
          done={r.health.progress.done}
          total={r.health.progress.total}
          label={`${r.project.name}: ${r.health.progress.done} of ${r.health.progress.total} deliverables done`}
        />
      ),
    },
    ...(wide
      ? ([
          {
            id: 'lead',
            header: 'Lead',
            width: 168,
            sortValue: (r) => r.lead?.name ?? '',
            cell: (r) => (
              <span className="flex min-w-0 items-center gap-2 text-[13px] text-fg-2">
                {r.lead && <UserAvatar user={r.lead} size="xs" />}
                <span className="truncate">{r.lead?.name ?? 'No lead'}</span>
              </span>
            ),
          },
          {
            id: 'teams',
            header: 'Teams',
            width: 180,
            sortValue: (r) => r.teams[0] ?? '',
            cell: (r) =>
              r.teams.length === 0 ? (
                <span className="text-[13px] text-fg-3">No team</span>
              ) : (
                <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-fg-2" title={r.teams.join(', ')}>
                  <span className="truncate">{r.teams[0]}</span>
                  {r.teams.length > 1 && <span className="shrink-0 text-xs tabular-nums text-fg-3">+{r.teams.length - 1}</span>}
                </span>
              ),
          },
        ] satisfies DataColumn<PortfolioRow>[])
      : []),
    {
      id: 'target',
      header: 'Target',
      width: 112,
      sortValue: (r) => r.delivery.targetDate,
      cell: (r) => <TargetChip target={r.delivery.targetDate} today={today} />,
    },
  ];
  return (
    <div ref={box} className="min-w-0">
      <DataTable
        ariaLabel="Projects"
        rows={[]}
        groups={groups}
        columns={columns}
        rowKey={(r) => r.project.id}
        onRowClick={(r) => onOpen(r.project.id)}
        selectedKey={selectedId}
        empty={empty}
      />
    </div>
  );
};
