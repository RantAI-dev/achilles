import React from 'react';
import { cn } from '../../lib/cn';

interface VersionNoticesProps {
  /** What the last action did, or nothing. */
  done: string | null | false | undefined;
  /** Why the last action did not happen, or what changed under the person. */
  problem: string | null;
  /** A follow-up to the done message, on its line. */
  action?: React.ReactNode;
  children?: React.ReactNode;
}

/** The message bar above a version history. Each message stays until the next action. */
export const VersionNotices: React.FC<VersionNoticesProps> = ({ done, problem, action, children }) => (
  <div className={cn('shrink-0', (done || problem) && 'border-b border-border bg-muted/40 px-5 py-3', done && 'space-y-2')}>
    <div className={cn(done && 'flex flex-wrap items-center gap-x-3 gap-y-2')}>
      {/* Always in the tree, so a screen reader hears what appears in it. */}
      <div
        role="status"
        data-testid="version-message"
        data-focus="restored"
        tabIndex={-1}
        className={cn(
          'rounded-sm text-sm text-foreground outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring/40',
          done && '-mx-2 min-w-0 flex-1 px-2 py-1',
        )}
      >
        {done}
      </div>
      {action}
    </div>
    {children}
    {problem && (
      <p
        role="alert"
        tabIndex={-1}
        data-focus="problem"
        className="-mx-2 rounded-sm px-2 py-1 text-sm font-medium text-destructive outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {problem}
      </p>
    )}
  </div>
);
