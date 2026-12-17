import React, { useEffect, useMemo, useState } from 'react';
import { Check, FolderKanban, Lock } from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { getAssetContent, setAssetContent } from '../../store/assetContent';
import type { WorkspaceAsset } from '../../types/achilles';
import { canViewProject } from '../../lib/permissions';
import { AssetIcon } from '../ui/AssetBadge';
import { Button } from '../ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog';

interface LinkToProjectDialogProps {
  asset: WorkspaceAsset | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const LinkToProjectDialog: React.FC<LinkToProjectDialogProps> = ({
  asset,
  open,
  onOpenChange,
}) => {
  const { currentUser, projects, teams, showToast } = useAchilles();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const visibleProjects = useMemo(
    () =>
      projects.filter(
        (p) => p.status !== 'archived' && canViewProject(currentUser, p, teams)
      ),
    [projects, currentUser, teams]
  );

  useEffect(() => {
    if (open && asset) {
      setSelectedIds(getAssetContent(asset.id)?.projectIds ?? asset.projectIds ?? []);
    }
  }, [open, asset]);

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
    );
  };

  // The menu already checked the server's canMove right; only valid projects are kept.
  // Linking writes the content store only, so the file's Modified time does not change.
  const handleSave = () => {
    if (!asset) return;
    const validIds = [
      ...new Set(selectedIds.filter((id) => visibleProjects.some((p) => p.id === id))),
    ];
    setAssetContent(asset.id, { projectIds: validIds });
    const names = validIds
      .map((id) => projects.find((p) => p.id === id)?.name)
      .filter(Boolean);
    showToast(
      names.length > 0 ? 'Updated project links' : 'Removed project links',
      names.length > 0
        ? `"${asset.title}" linked to ${names.join(', ')}.`
        : `"${asset.title}" is no longer linked to any project.`,
      'success'
    );
    onOpenChange(false);
  };

  return (
    <Dialog open={open && Boolean(asset)} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0 overflow-hidden" showCloseButton={false}>
        {asset && (
          <>
            <div className="px-4 py-3.5 border-b border-border flex items-center gap-3">
              <div className="h-8 w-8 rounded-lg border border-border bg-muted/60 text-foreground flex items-center justify-center shrink-0">
                <FolderKanban className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <DialogTitle className="text-sm">Link to Project</DialogTitle>
                <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
                  <AssetIcon type={asset.type} size="sm" />
                  <DialogDescription className="truncate">{asset.title}</DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="p-2 max-h-72 overflow-y-auto space-y-0.5">
              {visibleProjects.length === 0 ? (
                <p className="px-3 py-4 text-xs text-muted-foreground text-center">
                  No active projects available.
                </p>
              ) : (
                visibleProjects.map((proj) => {
                  const selected = selectedIds.includes(proj.id);
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      onClick={() => toggleProject(proj.id)}
                      className={`w-full flex items-center justify-between gap-2.5 rounded-md px-3 py-2 text-left transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                        selected
                          ? 'bg-primary/10 text-foreground'
                          : 'hover:bg-accent text-foreground'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: proj.color }}
                        />
                        <span className="rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-muted-foreground shrink-0">
                          {proj.key}
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <p className="text-sm font-medium truncate">{proj.name}</p>
                            {proj.visibility === 'private' && (
                              <Lock className="h-3 w-3 text-muted-foreground shrink-0" />
                            )}
                          </div>
                          {proj.description && (
                            <p className="text-[11px] text-muted-foreground truncate">
                              {proj.description}
                            </p>
                          )}
                        </div>
                      </div>
                      <span
                        aria-hidden="true"
                        className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                          selected
                            ? 'bg-primary border-primary text-primary-foreground'
                            : 'border-input bg-background'
                        }`}
                      >
                        {selected && <Check className="h-3 w-3" />}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="px-4 py-2.5 bg-muted/35 border-t border-border flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {selectedIds.length} {selectedIds.length === 1 ? 'project' : 'projects'} linked
              </span>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button type="button" variant="default" size="sm" onClick={handleSave}>
                  Save
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
