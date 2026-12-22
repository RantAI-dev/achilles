import React, { useEffect, useState } from 'react';
import { ArrowUpRight, Cpu, Globe, Lock, Settings, ShieldCheck, Users } from 'lucide-react';
import { formatMutationError } from '../../api/errors';
import {
  useRecoverSpace,
  useSpaceRecovery,
  useUpdateWorkspaceSettings,
  useWorkspaceSettings,
  useWorkspaceSpaces,
} from '../../api/queries/useWorkspaceSpaces';
import { Button } from '../../components/ui/button';
import { Select, type SelectOption } from '../../components/ui/select';
import { SpaceIcon } from '../../components/ui/SpaceIcon';
import type { SpaceCreationPolicy, Team, WorkspaceSpace } from '../../types/achilles';

const SPACE_CREATION_POLICY_OPTIONS: SelectOption<SpaceCreationPolicy>[] = [
  { value: 'admins_and_leads', label: 'Admins & Team Leads (Recommended)' },
  { value: 'all_members', label: 'All Workspace Members' },
  { value: 'admins_only', label: 'Org Admins Only' },
];

/**
 * The creation policy for the Workspace Governance card: it reads the server's policy and
 * writes through the settings hook. A refused change shows the server's error and the policy
 * falls back to the value the server still holds.
 */
export const SpaceCreationPolicyCard: React.FC<{
  showPolicy: boolean;
  canAiGov: boolean;
  onOpenAiGov: () => void;
}> = ({ showPolicy, canAiGov, onOpenAiGov }) => {
  const settingsQuery = useWorkspaceSettings({ enabled: showPolicy });
  const updateSettings = useUpdateWorkspaceSettings();
  const serverPolicy = settingsQuery.data?.spaceCreationPolicy as SpaceCreationPolicy | undefined;

  const [policy, setPolicy] = useState<SpaceCreationPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (serverPolicy && !updateSettings.isPending) setPolicy(serverPolicy);
  }, [serverPolicy, updateSettings.isPending]);

  const handleChange = (next: SpaceCreationPolicy) => {
    setPolicy(next);
    setError(null);
    updateSettings.mutate(
      { spaceCreationPolicy: next },
      {
        // The effect above puts the server's policy back once the request has ended.
        onError: (err) => setError(formatMutationError(err)),
      }
    );
  };

  return (
    <div className="rounded-lg border border-border bg-card p-4 shadow-2xs flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
      <div className="flex items-start gap-3 min-w-0">
        <div className="h-9 w-9 rounded-lg border border-primary/20 bg-primary/10 text-primary flex items-center justify-center shrink-0">
          <ShieldCheck className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-semibold text-foreground">Workspace Governance Policy</h2>
            <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              RBAC/ABAC Enforced
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Control who can create new Spaces. AI Copilot &amp; ⌘K Search strictly filter RAG context per signed-in user.
          </p>
          {(error ?? settingsQuery.error) && (
            <p role="alert" className="text-xs text-destructive font-medium mt-1">
              {error ?? formatMutationError(settingsQuery.error)}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2.5 shrink-0">
        {showPolicy && serverPolicy && (
          <div className="w-64">
            <Select
              size="sm"
              value={policy ?? serverPolicy}
              disabled={updateSettings.isPending}
              onValueChange={handleChange}
              options={SPACE_CREATION_POLICY_OPTIONS}
              aria-label="Space creation policy"
              className="w-full"
            />
          </div>
        )}
        {canAiGov && (
          <Button type="button" variant="outline" size="sm" onClick={onOpenAiGov}>
            <Cpu className="h-3.5 w-3.5" />
            <span>AI Governance</span>
            <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
          </Button>
        )}
      </div>
    </div>
  );
};

/**
 * Locked Spaces nobody can manage, for org owners and admins. Taking one over makes the
 * caller a direct manager. An empty list renders nothing; a failed list is shown with a
 * retry instead of being mistaken for an empty one.
 */
export const SpaceRecoverySection: React.FC = () => {
  const recoveryQuery = useSpaceRecovery();
  const recoverMutation = useRecoverSpace();
  const candidates = recoveryQuery.data ?? [];
  if (recoveryQuery.isError) {
    return (
      <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
        <div className="px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">Spaces needing recovery</h2>
            <p role="alert" className="text-xs text-destructive font-medium mt-0.5">
              Could not load locked Spaces. {formatMutationError(recoveryQuery.error)}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={recoveryQuery.isFetching}
            onClick={() => void recoveryQuery.refetch()}
          >
            Retry
          </Button>
        </div>
      </div>
    );
  }
  if (candidates.length === 0) return null;

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
      <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Spaces needing recovery</h2>
          <p className="text-xs text-muted-foreground">
            No one can manage these Spaces. Take one over to become its manager; its files stay in place.
          </p>
        </div>
        <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
          {candidates.length} {candidates.length === 1 ? 'space' : 'spaces'}
        </span>
      </div>
      {recoverMutation.isError && (
        <p role="alert" className="px-4 py-2 text-xs text-destructive font-medium">
          {formatMutationError(recoverMutation.error)}
        </p>
      )}
      <div className="divide-y divide-border">
        {candidates.map((space) => (
          <div
            key={space.id}
            className="px-4 py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-4 gap-y-2.5 hover:bg-muted/25 transition-colors duration-150"
          >
            <div className="flex items-start gap-3 min-w-0 basis-full sm:basis-auto">
              <div className="h-8 w-8 rounded-md border border-border bg-muted/50 text-foreground flex items-center justify-center shrink-0 mt-0.5">
                <Lock className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-foreground truncate">{space.name}</span>
                  <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {space.legacyBroken ? 'Team Space · no team' : 'Private · no manager'}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {space.assetCount} {space.assetCount === 1 ? 'file' : 'files'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0 max-sm:ml-11">
              <Button
                variant="outline"
                size="sm"
                disabled={recoverMutation.isPending && recoverMutation.variables === space.id}
                onClick={() => recoverMutation.mutate(space.id)}
                aria-label={`Take over ${space.name}`}
              >
                Take over
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

/**
 * The Spaces the server lists for this caller. A private Space is listed only to its members —
 * also for admins — so this is a list of what the caller can see, never an org total.
 */
export const AdminSpacesList: React.FC<{
  teams: readonly Team[];
  onManage: (spaceId: string) => void;
  onOpen: (spaceId: string) => void;
}> = ({ teams, onManage, onOpen }) => {
  const spacesQuery = useWorkspaceSpaces();
  const spaces = spacesQuery.data ?? [];

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
      <div className="px-4 py-3 border-b border-border flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Workspace Spaces</h2>
          <p className="text-xs text-muted-foreground">
            Flat content containers holding Docs, Bases, Sheets, Slides, and Forms
          </p>
        </div>
        <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs font-mono tabular-nums text-muted-foreground shrink-0">
          {spacesQuery.isSuccess
            ? `${spaces.length} ${spaces.length === 1 ? 'space' : 'spaces'} you can see`
            : ''}
        </span>
      </div>
      {spacesQuery.isPending ? (
        <p role="status" className="px-4 py-3 text-xs text-muted-foreground">
          Loading Spaces…
        </p>
      ) : spacesQuery.isError ? (
        <div className="px-4 py-3 space-y-1">
          <p role="alert" className="text-xs text-destructive font-medium">
            {formatMutationError(spacesQuery.error)}
          </p>
          <button
            type="button"
            onClick={() => void spacesQuery.refetch()}
            className="text-xs font-medium text-primary hover:underline cursor-pointer"
          >
            Try again
          </button>
        </div>
      ) : spaces.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">No Spaces you can see.</p>
      ) : (
        <div className="divide-y divide-border">
          {spaces.map((space) => {
            const ownerTeam = space.teamId ? teams.find((t) => t.id === space.teamId) : undefined;
            const VisIcon =
              space.visibility === 'company' ? Globe : space.visibility === 'private' ? Lock : Users;
            return (
              <div
                key={space.id}
                className="px-4 py-3 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-4 gap-y-2.5 hover:bg-muted/25 transition-colors duration-150"
              >
                <div className="flex items-start gap-3 min-w-0 basis-full sm:basis-auto">
                  <div className="h-8 w-8 rounded-md border border-border bg-muted/50 text-foreground flex items-center justify-center shrink-0 mt-0.5">
                    <SpaceIcon
                      icon={space.icon as WorkspaceSpace['icon']}
                      className="h-4 w-4 text-muted-foreground"
                    />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-foreground truncate">
                        {space.name}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                        <VisIcon className="h-2.5 w-2.5 shrink-0" />
                        {space.visibility === 'company'
                          ? 'Company'
                          : space.visibility === 'private'
                            ? 'Private'
                            : ownerTeam
                              ? `Team · @${ownerTeam.handle}`
                              : 'Team'}
                      </span>
                      {space.defaultAccess === 'view' && (
                        <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          View-only default
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 truncate">
                      {space.description}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 max-sm:ml-11">
                  {space.access.canManage && (
                    <Button variant="outline" size="sm" onClick={() => onManage(space.id)} aria-label={`Manage ${space.name}`}>
                      <Settings className="h-3.5 w-3.5" />
                      Manage
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={() => onOpen(space.id)} aria-label={`Open ${space.name}`}>
                    Open
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
