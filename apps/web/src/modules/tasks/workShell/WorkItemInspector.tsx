import React, { useState } from 'react';
import { Lock } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import type { TaskItem } from '../../../types/achilles';
import { PhoneTaskPage } from '../PhoneTaskPage';
import {
  ItemAttachmentsSection,
  ItemLinkedResourcesSection,
  useDemoItemResources,
} from '../connectedWork';
import { ItemProductLinks } from '../productWork';
import { WorkInspector } from '../registryWork';
import type { ItemSurfaceProps, WorkSurface } from '../workSurface';

export interface WorkItemInspectorProps extends WorkSurface {
  item: TaskItem | undefined;
  itemId: string | null;
  onClose: () => void;
  phone?: boolean;
  backLabel?: string;
}

const ConnectedInspectorContent: React.FC<
  ItemSurfaceProps & { onClose: () => void; phone?: boolean; phoneDock?: HTMLElement | null }
> = ({ onClose, phone, phoneDock, ...itemProps }) => {
  const resources = useDemoItemResources(itemProps);
  return (
    <WorkInspector
      {...itemProps}
      onClose={onClose}
      phone={phone}
      phoneDock={phoneDock}
      attachments={<ItemAttachmentsSection state={resources} />}
      attachmentCount={resources.attachmentCount}
      onOpenAttachments={resources.scrollToAttachments}
    >
      <ItemLinkedResourcesSection state={resources} />
      <ItemProductLinks {...itemProps} />
    </WorkInspector>
  );
};

/** The real WorkInspector with ProductLinks and Connected resources, or a safe unavailable panel. */
export const WorkItemInspector: React.FC<WorkItemInspectorProps> = ({
  item,
  itemId,
  onClose,
  phone = false,
  backLabel = 'Work',
  ...surface
}) => {
  const [commentDock, setCommentDock] = useState<HTMLDivElement | null>(null);
  const missing = (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-background px-6 text-center">
      <span className="grid h-10 w-10 place-items-center rounded-full bg-muted text-fg-3" aria-hidden="true">
        <Lock className="h-4 w-4" />
      </span>
      <h1 className="text-base font-semibold text-foreground">Work item unavailable</h1>
      <p className="max-w-sm text-sm text-fg-2">
        This item may be private, archived, or no longer accessible. No details are shown.
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onClose} className="max-md:h-11">
        Back to Work
      </Button>
    </div>
  );

  const content = item ? (
    <ConnectedInspectorContent
      {...surface}
      item={item}
      onClose={onClose}
      phone={phone}
      phoneDock={phone ? commentDock : undefined}
    />
  ) : (
    missing
  );

  if (!phone) return <>{content}</>;

  const project = item?.projectId ? surface.projects.find((row) => row.id === item.projectId) : undefined;
  const headerAside = item ? (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-xs text-fg-3">
      {project && (
        <>
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} aria-hidden="true" />
          <span className="min-w-0 truncate font-medium text-fg-2">{project.name}</span>
          <span className="shrink-0" aria-hidden="true">/</span>
        </>
      )}
      <span className="shrink-0 tabular-nums text-fg-2">{item.key ?? 'Work'}</span>
    </div>
  ) : undefined;

  return (
    <PhoneTaskPage
      key={item?.id ?? itemId ?? 'missing'}
      label={item ? `${item.key ?? item.title} details` : 'Work item details'}
      back={backLabel}
      headerAside={headerAside}
      onClose={onClose}
      footer={item ? <div ref={setCommentDock} /> : null}
    >
      <div className="flex min-h-0 flex-1 flex-col [&>aside]:min-h-0 [&>aside]:flex-1 [&>aside]:border-l-0">
        {content}
      </div>
    </PhoneTaskPage>
  );
};

/** True when a selected id resolves to a row inside the ACL-filtered surface. */
export function visibleSelectedItem(surface: Pick<WorkSurface, 'items'>, itemId: string | null): TaskItem | undefined {
  if (!itemId) return undefined;
  return surface.items.find((item) => item.id === itemId);
}

/** Small helper for tests and the shell: an item surface carrying the same context. */
export function itemSurface(surface: WorkSurface, item: TaskItem): ItemSurfaceProps {
  return { ...surface, item };
}
