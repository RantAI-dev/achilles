import React, { useEffect, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatUserFacingError, isApiError } from '../../../../api/errors';
import type { TeamSettings, WorkTeamSummary } from '../../../../api/clients/work/contexts';
import { useWorkApi } from './data';
import {
  Field,
  InlineAlert,
  StatusNote,
  dialogContentClass,
  inputClass,
  selectClass,
} from './shared';

const TEMPLATES = ['Custom', 'Engineering', 'Marketing', 'Business', 'Operations'];
const VIEWS = ['Board', 'List', 'Calendar', 'Timeline'];

interface SettingsDraft {
  template: string;
  defaultView: string;
  todo: string;
  inProgress: string;
  inReview: string;
  done: string;
}

function draftFrom(settings: TeamSettings): SettingsDraft {
  return {
    template: settings.template,
    defaultView: settings.defaultView,
    todo: settings.stages.todo,
    inProgress: settings.stages.inProgress,
    inReview: settings.stages.inReview,
    done: settings.stages.done,
  };
}

export const TeamSettingsDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  team: WorkTeamSummary;
  onSaved?: () => void;
}> = ({ open, onOpenChange, team, onSaved }) => {
  const { client, queryClient } = useWorkApi();
  const [expectedVersion, setExpectedVersion] = useState(team.settings.version);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFrom(team.settings));
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setExpectedVersion(team.settings.version);
    setDraft(draftFrom(team.settings));
    setError(null);
    setStatus(null);
    // Re-seed only when the dialog opens for a specific team revision.
  }, [open, team.id]);

  const canManage = team.canManageWorkflow;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setStatus(null);
    if (!canManage) {
      setError('Only an organization owner or admin, or the team lead, can change team settings.');
      return;
    }
    if (!TEMPLATES.includes(draft.template)) {
      setError('Choose a workflow template.');
      return;
    }
    if (!VIEWS.includes(draft.defaultView)) {
      setError('Choose a default view.');
      return;
    }
    const stages = {
      todo: draft.todo.trim(),
      inProgress: draft.inProgress.trim(),
      inReview: draft.inReview.trim(),
      done: draft.done.trim(),
    };
    if (Object.values(stages).some((label) => !label || label.length > 60)) {
      setError('Enter a stage label of 1 to 60 characters for every stage.');
      return;
    }
    setPending(true);
    try {
      await client.updateTeamSettings(team.id, {
        template: draft.template,
        defaultView: draft.defaultView,
        defaultTypeId: null,
        stages,
        expectedVersion,
      });
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setStatus('Team settings saved.');
      onSaved?.();
      setPending(false);
      onOpenChange(false);
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          const latest = await client.getTeamSettings(team.id);
          setExpectedVersion(latest.version);
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError('These settings changed. The latest version is loaded; review your draft and save again.');
        } catch (refreshErr) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError(formatUserFacingError(refreshErr, 'Team settings changed and the latest version could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'Team settings could not be saved. Try again.'));
      }
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title="Team settings"
        description={`Workflow defaults for ${team.name} (@${team.handle}). Changing workflow settings never edits People membership.`}
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            {!canManage && (
              <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
                Read only · Only an organization owner or admin, or the team lead, can change these settings.
              </p>
            )}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Template" htmlFor="team-settings-template">
                <select
                  id="team-settings-template"
                  value={draft.template}
                  disabled={pending || !canManage}
                  onChange={(event) => setDraft((prev) => ({ ...prev, template: event.target.value }))}
                  className={selectClass}
                >
                  {TEMPLATES.map((template) => (
                    <option key={template} value={template}>
                      {template}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Default view" htmlFor="team-settings-view">
                <select
                  id="team-settings-view"
                  value={draft.defaultView}
                  disabled={pending || !canManage}
                  onChange={(event) => setDraft((prev) => ({ ...prev, defaultView: event.target.value }))}
                  className={selectClass}
                >
                  {VIEWS.map((view) => (
                    <option key={view} value={view}>
                      {view}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Task stage labels</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="To do label" htmlFor="team-settings-todo">
                  <input
                    id="team-settings-todo"
                    type="text"
                    value={draft.todo}
                    maxLength={60}
                    disabled={pending || !canManage}
                    onChange={(event) => setDraft((prev) => ({ ...prev, todo: event.target.value }))}
                    className={inputClass}
                  />
                </Field>
                <Field label="In progress label" htmlFor="team-settings-in-progress">
                  <input
                    id="team-settings-in-progress"
                    type="text"
                    value={draft.inProgress}
                    maxLength={60}
                    disabled={pending || !canManage}
                    onChange={(event) => setDraft((prev) => ({ ...prev, inProgress: event.target.value }))}
                    className={inputClass}
                  />
                </Field>
                <Field label="In review label" htmlFor="team-settings-in-review">
                  <input
                    id="team-settings-in-review"
                    type="text"
                    value={draft.inReview}
                    maxLength={60}
                    disabled={pending || !canManage}
                    onChange={(event) => setDraft((prev) => ({ ...prev, inReview: event.target.value }))}
                    className={inputClass}
                  />
                </Field>
                <Field label="Done label" htmlFor="team-settings-done">
                  <input
                    id="team-settings-done"
                    type="text"
                    value={draft.done}
                    maxLength={60}
                    disabled={pending || !canManage}
                    onChange={(event) => setDraft((prev) => ({ ...prev, done: event.target.value }))}
                    className={inputClass}
                  />
                </Field>
              </div>
            </fieldset>
            {status && <StatusNote>{status}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending || !canManage}>
              {pending ? 'Saving settings…' : 'Save settings'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
