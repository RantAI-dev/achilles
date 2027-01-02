import React from 'react';
import { useAchilles } from '../../store/AchillesContext';
import type { RequestHistoryEntry } from './requestsTypes';

export const RequestHistory: React.FC<{ history: RequestHistoryEntry[]; title?: string }> = ({
  history,
  title = 'History',
}) => {
  const { getUserById } = useAchilles();
  if (history.length === 0) return null;
  return (
    <section aria-label="Request history" className="space-y-2.5">
      <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
      <ol className="space-y-2">
        {history.map((item) => (
          <li key={item.id} className="flex items-start gap-2.5 text-xs">
            <span
              className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-fg-3"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="text-fg-2">
                <span className="font-medium text-foreground">
                  {getUserById(item.actorId).name}
                </span>{' '}
                {item.summary}
              </p>
              <p className="mt-0.5 text-fg-3">
                {item.at} · v{item.version}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
};
