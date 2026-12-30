import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Link2, Pencil } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import {
  Dialog,
  DialogContent,
} from '../../../components/ui/dialog';
import { Checkbox } from '../../../components/ui/checkbox';
import { cn } from '../../../lib/cn';
import { usePhoneBack } from '../../../lib/usePhoneBack';
import type { ItemSurfaceProps } from '../workSurface';
import type { WorkDestination } from '../workSurface';
import type { WorkContext } from '../workTeams/contract';
import type { ProductKey } from './model/types';
import { isProductKey, productIdOf } from './model/types';
import { featureById } from './model/catalog';
import { reasonsForTask } from './model/membership';
import { useEnsureAllProducts, useViewer, useWorkspacesMap } from './ui/hooks';
import { Badge, Card, DialogFooter, ReadOnlyNotice } from './ui/shared';
import { useProductWorkStore } from './store';

export const ItemProductLinks: React.FC<ItemSurfaceProps> = ({
  teams,
  items,
  projects,
  open,
  item,
}) => {
  const { currentUser, users } = useViewer();
  const workspaces = useWorkspacesMap();
  const viewerId = currentUser.id;
  const productContexts = useMemo(
    () =>
      teams.contexts.filter(
        (context): context is WorkContext & { key: ProductKey } =>
          isProductKey(context.key)
      ),
    [teams.contexts]
  );
  useEnsureAllProducts(viewerId, productContexts, users, items, projects);

  const [editing, setEditing] = useState(false);
  usePhoneBack(editing, () => setEditing(false));
  const visibleProjects = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects]
  );
  const canEdit =
    (currentUser.orgRole !== 'guest' || item.assigneeId === currentUser.id) &&
    items.some((entry) => entry.id === item.id);

  const attributions = useMemo(() => {
    const rows: Array<{
      key: ProductKey;
      name: string;
      direct: boolean;
      featureNames: string[];
      projectNames: string[];
      hiddenProject: boolean;
      linkedFeedback: string[];
      linkedReleases: string[];
    }> = [];
    for (const context of productContexts) {
      const workspace = workspaces[`${viewerId}::${context.key}`];
      const reasons = reasonsForTask(workspace, teams, context.key, item);
      if (!reasons.direct && !reasons.featureIds.length && !reasons.projectIds.length) continue;
      const featureNames = reasons.featureIds
        .map((id) => featureById(workspace, id)?.name)
        .filter((name): name is string => !!name);
      const visibleIds = reasons.projectIds.filter((id) => visibleProjects.has(id));
      const projectNames = visibleIds
        .map((id) => visibleProjects.get(id)?.name)
        .filter((name): name is string => !!name);
      const hiddenProject = visibleIds.length !== reasons.projectIds.length;
      const linkedFeedback =
        workspace?.opportunities
          .filter((opportunity) => opportunity.itemIds.includes(item.id))
          .map((opportunity) => opportunity.title) ?? [];
      const linkedReleases =
        workspace?.releases
          .filter((release) => release.itemIds.includes(item.id))
          .map((release) => release.name) ?? [];
      rows.push({
        key: context.key,
        name: context.name,
        direct: reasons.direct,
        featureNames,
        projectNames,
        hiddenProject,
        linkedFeedback,
        linkedReleases,
      });
    }
    return rows;
  }, [productContexts, workspaces, viewerId, teams, item, visibleProjects]);

  const destination = (productKey: ProductKey): WorkDestination => ({
    kind: 'product',
    id: productIdOf(productKey),
    tab: 'overview',
  });

  return (
    <Card
      title="Product context"
      className="mt-7 rounded-none border-0 bg-transparent p-0"
      aside={
        canEdit ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            Edit links
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-2">
        {attributions.length === 0 && (
          <p className="text-[13px] text-muted-foreground">No product linked.</p>
        )}
        {attributions.map((entry) => (
          <div key={entry.key} className="min-w-0 rounded-md border border-border p-2.5">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => open(destination(entry.key))}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left text-[13px] font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <span className="truncate">{entry.name}</span>
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
              <div className="flex flex-wrap gap-1">
                {entry.direct && <Badge tone="blue">Direct</Badge>}
                {entry.featureNames.map((name) => (
                  <Badge key={name} tone="purple">{`Feature · ${name}`}</Badge>
                ))}
                {entry.projectNames.map((name) => (
                  <Badge key={name} tone="green">{`Project · ${name}`}</Badge>
                ))}
                {entry.hiddenProject && <Badge tone="gray">Project</Badge>}
              </div>
            </div>
            {(entry.linkedFeedback.length > 0 || entry.linkedReleases.length > 0) && (
              <div className="mt-2 space-y-0.5 text-[11px] text-muted-foreground">
                {entry.linkedFeedback.length > 0 && (
                  <p className="truncate">Feedback · {entry.linkedFeedback.join(', ')}</p>
                )}
                {entry.linkedReleases.length > 0 && (
                  <p className="truncate">Releases · {entry.linkedReleases.join(', ')}</p>
                )}
              </div>
            )}
          </div>
        ))}
        {!canEdit && (
          <ReadOnlyNotice>
            {currentUser.orgRole === 'guest'
              ? 'View only. Guests can change links only on their own assigned work.'
              : 'View only. Open the item from Tasks to edit its links.'}
          </ReadOnlyNotice>
        )}
      </div>

      {editing && (
        <LinkEditorDialog
          open={editing}
          onClose={() => setEditing(false)}
          itemId={item.id}
          productContexts={productContexts}
          workspaces={workspaces}
          viewerId={viewerId}
        />
      )}
    </Card>
  );
};

const LinkEditorDialog: React.FC<{
  open: boolean;
  onClose: () => void;
  itemId: string;
  productContexts: Array<{ key: ProductKey; name: string; archived: boolean }>;
  workspaces: ReturnType<typeof useWorkspacesMap>;
  viewerId: string;
}> = ({ open, onClose, itemId, productContexts, workspaces, viewerId }) => {
  const allKeys = productContexts.map((context) => context.key);
  const initialDirect = productContexts
    .filter((context) => workspaces[`${viewerId}::${context.key}`]?.directTaskIds.includes(itemId))
    .map((context) => context.key);
  const initialFeatures = productContexts.flatMap(
    (context) => workspaces[`${viewerId}::${context.key}`]?.featureLinks[itemId] ?? []
  );
  const [direct, setDirect] = useState<ProductKey[]>(initialDirect);
  const [features, setFeatures] = useState<string[]>(initialFeatures);

  const toggleDirect = (key: ProductKey) =>
    setDirect((current) =>
      current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key]
    );
  const toggleFeature = (id: string) =>
    setFeatures((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
    );

  const save = () => {
    useProductWorkStore.getState().setItemLinks(viewerId, allKeys, itemId, direct, features);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent title="Work links" className="max-w-xl">
        <div className="max-h-[65vh] space-y-5 overflow-y-auto px-5 py-4">
          <div className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">Direct product links</h3>
            <p className="text-xs text-muted-foreground">
              Direct and project links coexist. A feature adds its product automatically.
            </p>
            {productContexts.map((context) => {
              const archived = context.archived;
              const already = initialDirect.includes(context.key) || direct.includes(context.key);
              const disabled = archived && !already;
              return (
                <label
                  key={context.key}
                  htmlFor={`direct-${context.key}`}
                  className={cn(
                    'flex items-center gap-2 rounded-md border border-border px-3 py-2 text-[13px]',
                    disabled ? 'opacity-55' : 'cursor-pointer hover:bg-hover/60'
                  )}
                >
                  <Checkbox
                    id={`direct-${context.key}`}
                    checked={direct.includes(context.key)}
                    onCheckedChange={() => !disabled && toggleDirect(context.key)}
                    disabled={disabled}
                  />
                  <span className="min-w-0 flex-1 truncate">{context.name}</span>
                  {archived && <Badge tone="gray">Archived</Badge>}
                </label>
              );
            })}
          </div>

          <div className="space-y-3">
            <h3 className="text-[13px] font-semibold text-foreground">Features</h3>
            {productContexts.map((context) => {
              const workspace = workspaces[`${viewerId}::${context.key}`];
              if (!workspace) return null;
              const roots = workspace.features.filter((feature) => !feature.parentId);
              if (!roots.length) return null;
              const currently = new Set(initialFeatures);
              return (
                <div key={context.key} className="space-y-1.5">
                  <p className="text-xs font-medium text-fg-2">{context.name}</p>
                  {roots.flatMap((root) => {
                    const children = workspace.features.filter(
                      (feature) => feature.parentId === root.id
                    );
                    return [root, ...children];
                  }).map((feature) => {
                    const isChild = !!feature.parentId;
                    const disabled =
                      feature.stage === 'Retired' && !currently.has(feature.id);
                    const inputId = `feature-${feature.id}`;
                    return (
                      <label
                        key={feature.id}
                        htmlFor={inputId}
                        className={cn(
                          'flex items-center gap-2 rounded-md border border-border px-3 py-1.5 text-[13px]',
                          isChild && 'ml-4',
                          disabled ? 'opacity-55' : 'cursor-pointer hover:bg-hover/60'
                        )}
                      >
                        <Checkbox
                          id={inputId}
                          checked={features.includes(feature.id)}
                          onCheckedChange={() => !disabled && toggleFeature(feature.id)}
                          disabled={disabled}
                        />
                        <span className="min-w-0 flex-1 truncate">{feature.name}</span>
                        {feature.stage === 'Retired' && <Badge tone="gray">Retired</Badge>}
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </div>

          <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
            <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Removing one reason keeps the other direct, feature and project links.
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={save}>
            Save links
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
