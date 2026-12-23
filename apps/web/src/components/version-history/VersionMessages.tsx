import React from 'react';
import { Button } from '../ui/button';
import type { VersionHistory } from './useVersionHistory';
import { VersionNameForm } from './VersionNameForm';
import { VersionNotices } from './VersionNotices';

/** What the last action on a document's history did. */
export const VersionMessages: React.FC<{ history: VersionHistory }> = ({ history }) => {
  const { restored, problem, naming, words } = history;
  const formHere = naming?.from === 'message';
  return (
    <VersionNotices
      done={restored && (restored.name ? words.restoredNamed(restored.name) : words.restored)}
      problem={problem}
      action={
        restored?.nameIt && !formHere && (
          <Button
            variant="outline"
            size="sm"
            data-focus="nameIt"
            onClick={() => history.openNaming(restored.nameIt, 'message')}
          >
            Name it
          </Button>
        )
      }
    >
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
    </VersionNotices>
  );
};
