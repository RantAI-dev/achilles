import React, { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { cn } from '../../lib/cn';
import { RequestList } from './RequestQueue';
import { RequestDetail } from './RequestDetail';
import { useRequests } from './useRequests';

export const TeamQueue: React.FC<{ teamId: string | 'all' }> = ({ teamId }) => {
  const req = useRequests();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const access = teamId === 'all' ? { allowed: true, team: undefined } : req.teamAccess(teamId);
  const queue = access.allowed ? req.teamQueue(teamId) : [];
  const team = access.team;

  useEffect(() => {
    if (selectedId && !queue.some((item) => item.id === selectedId)) {
      setSelectedId(null);
    }
  }, [queue, selectedId]);

  if (!access.allowed) {
    return (
      <div className="flex h-full min-h-40 items-center justify-center px-6 py-10 text-center">
        <p className="flex max-w-sm items-start gap-2 text-[13px] text-fg-3">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          Only the {team?.name ?? 'team'} lead or an organization admin can triage this queue.
        </p>
      </div>
    );
  }

  const selectedInQueue = selectedId && queue.some((item) => item.id === selectedId);
  const active =
    (selectedInQueue ? queue.find((item) => item.id === selectedId) : undefined) ??
    queue[0] ??
    null;
  const showDetailOnMobile = Boolean(selectedId && active);

  const list = (
    <RequestList
      sections={[
        {
          id: 'team-queue',
          title: team ? `${team.name} intake` : 'Pending triage',
          items: queue,
        },
      ]}
      selectedId={active?.id ?? null}
      onSelect={setSelectedId}
      empty="No requests pending."
      ariaLabel={team ? `${team.name} intake` : 'Team intake'}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      <div
        className={cn(
          'w-full border-b border-border bg-card lg:w-[360px] lg:shrink-0 lg:overflow-y-auto lg:border-b-0 lg:border-r',
          showDetailOnMobile && 'hidden lg:block',
          !queue.length && 'lg:flex lg:items-start lg:justify-center'
        )}
      >
        {list}
      </div>
      {active && (
        <div
          className={cn(
            'min-w-0 flex-1 overflow-y-auto',
            showDetailOnMobile ? 'block' : 'hidden lg:block'
          )}
        >
          <RequestDetail
            request={active}
            mode="review"
            onBack={() => setSelectedId(null)}
          />
        </div>
      )}
    </div>
  );
};
