import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAccess } from '../../api/AccessProvider';
import { useDirectory } from '../../api/queries/useContacts';
import { useCreateTeam } from '../../api/queries/useTeams';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import {
  invalidateSpaceReads,
  useWorkspaceQueryClient,
} from '../../api/queries/workspaceKeys';
import { AppearancePicker } from '../../components/appearance/AppearancePicker';
import { Button } from '../../components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../../components/ui/dialog';
import { Select, type SelectOption } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { useAchilles } from '../../store/AchillesContext';
import { formatMutationError } from '../../api/errors';
import { type Appearance, appearanceChanges } from '../../lib/appearance';
import { useFormIdempotencyKey } from '../../lib/useFormIdempotencyKey';
import { teamVisual } from '../tasks/workTeams/teamVisual';
import { buildTeamPickerCandidates } from './teamPickers';

interface CreateTeamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function slugifyHandle(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
}

export const CreateTeamDialog: React.FC<CreateTeamDialogProps> = ({ open, onOpenChange }) => {
  const { currentUser, users, teams } = useAchilles();
  const { canAccess } = useAccess();
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();
  const canCreateWorkspaceSpace = canAccess('workspace');
  const directoryQuery = useDirectory({ enabled: open && canAccess('contacts') });
  const createTeamMutation = useCreateTeam();

  const [teamName, setTeamName] = useState('');
  const [teamHandle, setTeamHandle] = useState('');
  const [handleEdited, setHandleEdited] = useState(false);
  const [teamDescription, setTeamDescription] = useState('');
  const [look, setLook] = useState<Required<Appearance>>({ icon: null, color: null });
  const [teamLeadId, setTeamLeadId] = useState<string>(currentUser.id);
  const [autoCreateSpace, setAutoCreateSpace] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const createKey = useFormIdempotencyKey(open, currentUser.id);
  const submittingRef = useRef(false);
  // Snapshotted per opening: a teams refetch between a lost reply and its retry must not move
  // the fallback handle, or the retry would answer 409 for a handle that was never taken.
  const fallbackIndexRef = useRef<number | null>(null);

  const { leadCandidates } = useMemo(
    () => buildTeamPickerCandidates(directoryQuery.data, users),
    [directoryQuery.data, users]
  );

  const userSelectOptions = useMemo<SelectOption[]>(
    () =>
      leadCandidates.map((u) => ({
        value: u.id,
        label: u.role ? `${u.name} · ${u.role}` : u.name,
      })),
    [leadCandidates]
  );

  useEffect(() => {
    if (open) {
      setTeamName('');
      setTeamHandle('');
      setHandleEdited(false);
      setTeamDescription('');
      setLook({ icon: null, color: null });
      setTeamLeadId(currentUser.id);
      setAutoCreateSpace(true);
      setError(null);
      fallbackIndexRef.current = teams.length + 1;
    }
  }, [open, currentUser.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!teamName.trim() || submittingRef.current || createTeamMutation.isPending) return;
    submittingRef.current = true;
    setError(null);
    const resolvedHandle =
      slugifyHandle(teamHandle || teamName) || `team-${fallbackIndexRef.current ?? teams.length + 1}`;
    const resolvedAutoSpace = canCreateWorkspaceSpace ? autoCreateSpace : false;
    try {
      // Both doors provision the team's Space from `autoSpace`; nothing to create here.
      await createTeamMutation.mutateAsync({
        body: {
          name: teamName.trim(),
          handle: resolvedHandle,
          description: teamDescription.trim(),
          leadId: teamLeadId,
          memberIds: Array.from(new Set([teamLeadId, currentUser.id])),
          autoSpace: resolvedAutoSpace,
          ...appearanceChanges(look),
        },
        idempotencyKey: createKey.getKey(),
      });
      createKey.reset();
      if (resolvedAutoSpace) void invalidateSpaceReads(queryClient, epoch);
      onOpenChange(false);
    } catch (err) {
      setError(formatMutationError(err));
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // While the create runs, closing would lose its refusal.
        if (!next && createTeamMutation.isPending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col" showCloseButton={false}>
        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
          <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <DialogTitle>New Team</DialogTitle>
              <DialogDescription className="mt-0.5">
                Add a people &amp; permissions group for Approvals, Projects, and Spaces.
              </DialogDescription>
            </div>
            <DialogClose disabled={createTeamMutation.isPending} />
          </div>

          <div className="p-5 space-y-4 flex-1 min-h-0 overflow-y-auto">
            <div className="space-y-1.5">
              <label htmlFor="create-team-name" className="text-xs font-medium text-foreground block">
                Team Name
              </label>
              <div className="flex items-center gap-2">
                <AppearancePicker label="Team icon" auto={teamVisual(teamName)} value={look} onChange={setLook} tileClassName="h-9 w-9" />
                <input
                  id="create-team-name"
                  type="text"
                  autoFocus
                  required
                  value={teamName}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setTeamName(nextName);
                    if (!handleEdited) {
                      setTeamHandle(slugifyHandle(nextName));
                    }
                  }}
                  placeholder="e.g., Growth Marketing, Platform Security"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="create-team-handle" className="text-xs font-medium text-foreground block">
                Team Handle
              </label>
              <div className="flex items-center rounded-md border border-input bg-background px-3 h-9 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
                <span className="text-xs font-mono text-muted-foreground mr-1">@</span>
                <input
                  id="create-team-handle"
                  type="text"
                  value={teamHandle}
                  onChange={(e) => {
                    setHandleEdited(true);
                    setTeamHandle(slugifyHandle(e.target.value));
                  }}
                  placeholder="growth"
                  className="w-full bg-transparent text-sm font-mono text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="create-team-desc" className="text-xs font-medium text-foreground block">
                Description
              </label>
              <input
                id="create-team-desc"
                type="text"
                value={teamDescription}
                onChange={(e) => setTeamDescription(e.target.value)}
                placeholder="Scope of ownership and responsibilities"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Team Lead</span>
              <Select
                value={teamLeadId}
                onValueChange={setTeamLeadId}
                options={userSelectOptions}
                aria-label="Team Lead"
                className="w-full"
              />
            </div>

            {canCreateWorkspaceSpace && (
              <div className="rounded-lg border border-border bg-muted/35 p-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground truncate">
                    Auto-create &ldquo;{teamName.trim() || 'Team'}&rdquo; Space in Workspace
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Creates a Team-visible Space linked to this group for Docs, Bases, and Sheets.
                  </p>
                </div>
                <Switch
                  checked={autoCreateSpace}
                  onCheckedChange={setAutoCreateSpace}
                  aria-label="Auto-create linked Space in Workspace"
                />
              </div>
            )}

            {error && (
              <p role="alert" className="text-xs text-destructive font-medium">
                {error}
              </p>
            )}
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={createTeamMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={!teamName.trim() || createTeamMutation.isPending}
            >
              Create Team
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
