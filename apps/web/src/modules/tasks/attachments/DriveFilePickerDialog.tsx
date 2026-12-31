import React, { useEffect, useMemo, useState } from 'react';
import type { AssetResponse } from '../../../api/clients/workspace';
import { formatMutationError } from '../../../api/errors';
import { useRecentWorkspaceAssets } from '../../../api/queries/useRecentWorkspaceAssets';
import { Button } from '../../../components/ui/button';
import { Checkbox } from '../../../components/ui/checkbox';
import { Dialog, DialogContent } from '../../../components/ui/dialog';
import { SearchInput } from '../../../components/ui/SearchInput';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import { AssetKindIcon, fileSummaryLabel, placeLabel } from '../../workspace/drive/driveCells';
import { useDebouncedSearch } from '../../workspace/drive/useDebouncedSearch';
import {
  describeShareRecipients,
  type WorkPerson,
} from './workPeople';

const KIND_LABELS: Record<string, string> = {
  doc: 'Document',
  sheet: 'Sheet',
  slide: 'Slide',
  form: 'Form',
  base: 'Base',
  file: 'File',
};

export interface DriveFilePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  itemLabel: string;
  people: readonly WorkPerson[];
  peopleNote?: string;
  currentUserId: string;
  isGuest: boolean;
  alreadyLinkedAssetIds: ReadonlySet<string>;
  onAttach: (asset: AssetResponse, shareWithWorkPeople: boolean) => Promise<string | null>;
}

export const DriveFilePickerDialog: React.FC<DriveFilePickerDialogProps> = ({
  open,
  onOpenChange,
  itemLabel,
  people,
  peopleNote,
  currentUserId,
  isGuest,
  alreadyLinkedAssetIds,
  onAttach,
}) => {
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebouncedSearch(query);
  const [selectedId, setSelectedId] = useState('');
  const [shareChecked, setShareChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  usePhoneBack(open, () => {
    if (submitting) return false;
    onOpenChange(false);
  });

  const recent = useRecentWorkspaceAssets(
    { q: debouncedQuery || undefined },
    { enabled: open },
  );

  const available = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return recent.assets.filter((asset) => {
      if (asset.trashedAt) return false;
      if (alreadyLinkedAssetIds.has(asset.id)) return false;
      if (!trimmed) return true;
      const filename = asset.currentVersion?.filename ?? '';
      return (
        asset.title.toLowerCase().includes(trimmed) ||
        filename.toLowerCase().includes(trimmed)
      );
    });
  }, [recent.assets, alreadyLinkedAssetIds, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedId('');
    setShareChecked(false);
    setError(null);
    setSubmitting(false);
  }, [open]);

  // Clear selection only if the chosen file disappears from filtered results; never auto-pick the first file.
  useEffect(() => {
    if (!open || !selectedId) return;
    if (!available.some((asset) => asset.id === selectedId)) {
      setSelectedId('');
    }
  }, [open, available, selectedId]);

  const selectedAsset = useMemo(
    () => available.find((asset) => asset.id === selectedId) ?? null,
    [available, selectedId],
  );

  // Reset sharing checkbox to unchecked (default for Drive picks) when switching selected file.
  useEffect(() => {
    setShareChecked(false);
  }, [selectedAsset?.id]);

  const canShareSelected = Boolean(selectedAsset && selectedAsset.access.canShare && !isGuest);
  const recipients = useMemo(() => {
    if (!selectedAsset) return [];
    return people.filter((person) => person.id !== selectedAsset.owner.id);
  }, [selectedAsset, people]);

  // The people can load again while the dialog is open. Until they are back, nobody is shown here, so
  // an earlier tick must not share the file.
  const willShare = canShareSelected && shareChecked && recipients.length > 0;

  const submit = async () => {
    if (!selectedAsset || submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const failure = await onAttach(selectedAsset, willShare);
      if (failure) {
        setError(failure);
        return;
      }
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onOpenChange(false);
      }}
    >
      <DialogContent
        title={`Attach to ${itemLabel}`}
        description="Pick a Drive file you can open. Linking keeps its permissions unless you share it below."
      >
        <div className="space-y-3 p-4">
          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder="Search Drive files…"
            ariaLabel="Search Drive files"
            size="sm"
            inputClassName="max-md:h-11"
          />

          {recent.isPending && (
            <p role="status" className="py-4 text-center text-xs text-muted-foreground">
              Loading Drive files…
            </p>
          )}

          {!recent.isPending && recent.error && available.length === 0 && (
            <div className="space-y-2">
              <p
                role="alert"
                className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
              >
                {formatMutationError(recent.error)}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 max-md:h-11"
                onClick={() => recent.refetch()}
              >
                Retry
              </Button>
            </div>
          )}

          {!recent.isPending && !recent.error && available.length === 0 && (
            <p className="py-4 text-center text-xs text-muted-foreground">
              {query.trim()
                ? 'No Drive files match your search.'
                : 'All visible Drive files are already linked.'}
            </p>
          )}

          {available.length > 0 && (
            <fieldset className="max-h-64 space-y-1 overflow-y-auto">
              <legend className="sr-only">Drive files</legend>
              {available.map((asset) => {
                const name = asset.currentVersion?.filename ?? asset.title;
                const summary = fileSummaryLabel(asset.fileSummary, name);
                const place = asset.space?.name ?? placeLabel(asset.owner.id, currentUserId);
                const kindLabel = KIND_LABELS[asset.kind] ?? 'File';
                return (
                  <label
                    key={asset.id}
                    className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
                  >
                    <input
                      type="radio"
                      name="drive-file-pick"
                      value={asset.id}
                      checked={selectedId === asset.id}
                      onChange={() => setSelectedId(asset.id)}
                      className="accent-primary"
                    />
                    <AssetKindIcon kind={asset.kind} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-foreground">{name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {summary ? `${summary} · ${place}` : `${kindLabel} · ${place}`}
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
          )}

          {canShareSelected && (
            <div className="space-y-1 border-t border-border pt-3">
              <label className="flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-foreground max-md:min-h-11">
                <Checkbox
                  checked={willShare}
                  onCheckedChange={setShareChecked}
                  disabled={submitting || recipients.length === 0}
                  aria-label="Let people on this work open the file"
                />
                <span>Let people on this work open the file</span>
              </label>
              <p className="pl-6 text-xs text-muted-foreground">
                {peopleNote ?? describeShareRecipients(recipients)}
              </p>
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="cal-tone-red rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]"
            >
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 max-md:h-11"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              className="h-8 max-md:h-11"
              disabled={!selectedAsset || submitting}
              onClick={() => void submit()}
            >
              {submitting ? 'Attaching…' : 'Attach file'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
