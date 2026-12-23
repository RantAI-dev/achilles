import React from 'react';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import type { VersionHistory } from './useVersionHistory';
import { VersionNameForm } from './VersionNameForm';
import { VERSION_TEXT } from './versionText';

/** What the last action did. Each message stays until the next action. */
export const VersionMessages: React.FC<{ history: VersionHistory }> = ({ history }) => {
  const { restored, problem, naming } = history;
  const formHere = naming?.from === 'message';
  return (
    <div className={cn('shrink-0', (restored || problem) && 'space-y-2 border-b border-border bg-muted/40 px-5 py-3')}>
      <div className={cn(restored && 'flex flex-wrap items-center gap-x-3 gap-y-2')}>
        {/* Always in the tree, so a screen reader hears what appears in it. */}
        <div
          role="status"
          data-testid="version-message"
          data-focus="restored"
          tabIndex={-1}
          className={cn(
            'rounded-sm text-sm text-foreground outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring/40',
            restored && '-mx-2 min-w-0 flex-1 px-2 py-1',
          )}
        >
          {restored && (
            <>
              <span className="block">{VERSION_TEXT.restored}</span>
              {restored.name && <span className="block font-medium">{restored.name}</span>}
            </>
          )}
        </div>
        {restored?.nameIt && !formHere && (
          <Button
            variant="outline"
            size="sm"
            data-focus="nameIt"
            onClick={() => history.openNaming(restored.nameIt, 'message')}
          >
            Name it
          </Button>
        )}
      </div>
      {formHere && (
        <VersionNameForm
          key={naming.key}
          initial=""
          pending={history.savingName}
          error={history.formError}
          onSubmit={history.submitName}
          onCancel={history.cancelNaming}
        />
      )}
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
};
