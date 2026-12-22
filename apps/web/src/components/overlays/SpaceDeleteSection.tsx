import React, { useEffect, useId, useRef, useState } from 'react';
import type { SpaceResponse } from '../../api/clients/workspace';
import { formatMutationError, isApiError } from '../../api/errors';
import { useDeleteSpace } from '../../api/queries/useWorkspaceSpaces';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../ui/button';

interface SpaceDeleteSectionProps {
  space: SpaceResponse;
  /** Called after the server confirms the deletion, so the dialog can close. */
  onDeleted: () => void;
  /** Reports the in-flight delete so the host dialog can refuse to close or save meanwhile. */
  onPendingChange?: (pending: boolean) => void;
  /** A settings save is in flight: the delete must not run beside it. */
  saving?: boolean;
}

/** The actionable line for a refused delete, by the server's error code. */
function deleteRefusalText(err: unknown): string {
  if (isApiError(err)) {
    if (err.code === 'space_team_default') {
      return "This Space is still a team's default Space. Unlink it from the team or delete the team first, then try again.";
    }
    if (err.code === 'space_not_empty') {
      return 'This Space still contains files, including files in Trash. Remove them first, then try again.';
    }
    if (err.code === 'space_legal_hold') {
      return 'This Space is under a legal hold and cannot be deleted until the hold is lifted.';
    }
  }
  return formatMutationError(err);
}

/**
 * The danger zone of Space settings: permanently deleting one empty Space. Only a manager
 * sees it. Typing the Space's exact name arms the delete; a team-default Space explains
 * why it cannot go yet, and a refusal the server still returns shows its remedy.
 */
export const SpaceDeleteSection: React.FC<SpaceDeleteSectionProps> = ({
  space,
  onDeleted,
  onPendingChange,
  saving = false,
}) => {
  const { selectedSpaceId, driveSection, setSelectedSpaceId, setDriveSection, setActiveAssetId } =
    useAchilles();
  const deleteSpace = useDeleteSpace();
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  // The selection as it stands when the delete answers, not as it stood when the click
  // started: the user may have moved elsewhere while the request was in flight, and
  // only a Space that is still the selected one gets its navigation reset.
  const liveSelection = useRef({ selectedSpaceId, driveSection });
  liveSelection.current = { selectedSpaceId, driveSection };
  // Whether this section is still the mounted one when the delete answers. The host
  // keys the section by Space, so switching Spaces unmounts it mid-flight; its stale
  // resolution must then neither reset the newer Space's selection nor close its dialog.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const pending = deleteSpace.isPending;
  useEffect(() => {
    onPendingChange?.(pending);
    return () => onPendingChange?.(false);
  }, [pending, onPendingChange]);

  if (!space.access.canManage) return null;

  const armed = confirmation === space.name && !space.isTeamDefault;

  const handleDelete = async () => {
    if (!armed || pending || saving) return;
    setError(null);
    try {
      await deleteSpace.mutateAsync(space.id);
      if (!mountedRef.current) return;
      const live = liveSelection.current;
      if (live.selectedSpaceId === space.id) {
        setSelectedSpaceId(null);
        if (live.driveSection === 'wiki') setDriveSection('all');
        setActiveAssetId(null);
      }
      onDeleted();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(deleteRefusalText(err));
    }
  };

  return (
    <section aria-label="Delete Space" className="space-y-3 border-t border-destructive/30 pt-4">
      <div>
        <h3 className="text-xs font-medium text-destructive">Delete Space</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Permanently deletes this empty Space. This cannot be undone.
        </p>
      </div>
      {space.isTeamDefault && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          This Space is a team&apos;s default Space. Unlink it from the team before deleting it.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs font-medium text-destructive">
          {error}
        </p>
      )}
      <div className="space-y-1.5">
        <label htmlFor={inputId} className="block text-xs font-medium text-foreground">
          Type {space.name} to confirm
        </label>
        <input
          id={inputId}
          type="text"
          aria-label={`Type ${space.name} to confirm`}
          value={confirmation}
          disabled={pending || space.isTeamDefault}
          onChange={(e) => setConfirmation(e.target.value)}
          className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 disabled:opacity-50"
        />
      </div>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        disabled={!armed || pending || saving}
        onClick={() => void handleDelete()}
      >
        Delete Space
      </Button>
    </section>
  );
};
