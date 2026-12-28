import React, { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '../../../../components/ui/button';
import { formatMutationError } from '../../../../api/errors';
import type { WorkItemDetail, WorkItemSummary } from '../../../../api/clients/work/items';
import type { WorkProduct, WorkProject } from '../../../../api/clients/work/contexts';
import type { TeamResponse } from '../../../../api/clients/teams';
import { useAchilles } from '../../../../store/AchillesContext';
import { useVersionAtOpen } from '../heldVersion';
import {
  AttachmentsShortcutButton,
  scrollAndFocusSection,
} from '../../attachments/AttachmentsShortcutButton';
import { Section } from '../../taskDetailParts';
import {
  ServerItemAttachmentsSection,
  ServerItemLinkedResourcesSection,
  useOptionalServerItemResources,
} from '../resources';
import { useWorkApi, useIdempotencyKey, isGuestUser, isWorkConflict } from './api';
import type { WorkRef } from './queries';
import type { PersonOption } from './people';
import { WorkType, WorkStatusBadge } from './ItemBits';
import { WorkFieldsForm } from './WorkFieldsForm';
import { WorkStatusSection } from './WorkStatusSection';
import { WorkApprovals } from './WorkApprovals';
import { WorkProductLinks } from './WorkProductLinks';
import { WorkStructure } from './WorkStructure';
import { WorkBlockers } from './WorkBlockers';
import { WorkChecklist } from './WorkChecklist';
import { WorkWatchers } from './WorkWatchers';
import { WorkComments } from './WorkComments';
import { WorkHistory } from './WorkHistory';
import { MoveWorkDialog } from './MoveWorkDialog';
import { CreateWorkDialog } from './CreateWorkDialog';

export interface WorkDetailBodyProps {
  detail: WorkItemDetail;
  items: readonly WorkItemSummary[];
  projects: readonly WorkProject[];
  products: readonly WorkProduct[];
  teams: readonly TeamResponse[];
  people: readonly PersonOption[];
  getRef: (id: string | null | undefined) => WorkRef | undefined;
  onOpen: (id: string) => void;
  renderResources?: (item: WorkItemDetail, people?: readonly PersonOption[]) => React.ReactNode;
  renderDetailResources?: (
    item: WorkItemDetail,
    people: readonly PersonOption[],
    children: React.ReactNode,
  ) => React.ReactNode;
  hasMoreProjects: boolean;
  loadingMoreProjects: boolean;
  projectsLoadMoreError?: unknown;
  onLoadMoreProjects: () => void;
  hasMoreProducts: boolean;
  loadingMoreProducts: boolean;
  productsLoadMoreError?: unknown;
  onLoadMoreProducts: () => void;
}

function childDefaults(detail: WorkItemDetail) {
  const typeKey =
    detail.typeKey === 'epic' || detail.typeKey === 'approval' ? 'task' : detail.typeKey;
  return {
    projectId: detail.projectId ?? '',
    teamId: detail.teamId ?? '',
    parentId: detail.id,
    parentLabel: `${detail.key} · ${detail.title}`,
    assigneeId: detail.assigneeId ?? null,
    typeKey,
    dueOn: detail.dueOn ?? '',
  };
}

export const WorkDetailBody: React.FC<WorkDetailBodyProps> = (props) => {
  const { renderDetailResources, detail, people } = props;
  const inner = <WorkDetailBodyContent {...props} />;
  return renderDetailResources ? <>{renderDetailResources(detail, people, inner)}</> : inner;
};

const WorkDetailBodyContent: React.FC<WorkDetailBodyProps> = ({
  detail,
  items,
  projects,
  products,
  teams,
  people,
  getRef,
  onOpen,
  renderResources,
  hasMoreProjects,
  loadingMoreProjects,
  projectsLoadMoreError,
  onLoadMoreProjects,
  hasMoreProducts,
  loadingMoreProducts,
  productsLoadMoreError,
  onLoadMoreProducts,
}) => {
  const api = useWorkApi();
  const app = useAchilles();
  const keys = useIdempotencyKey();
  const sharedResources = useOptionalServerItemResources();
  const fallbackAttachmentsRef = useRef<HTMLElement>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveError, setMoveError] = useState('');
  const [moveNotice, setMoveNotice] = useState('');
  const [childOpen, setChildOpen] = useState(false);
  const [moveVersion, retakeMoveVersion] = useVersionAtOpen(moveOpen, detail.version);
  const [announcement, setAnnouncement] = useState('');

  const moveMutation = useMutation({
    mutationFn: (input: {
      expectedVersion: number;
      projectId: string | null;
      teamId: string | null;
      key: string;
    }) =>
      api.items.moveWorkItem(
        detail.id,
        {
          expectedVersion: input.expectedVersion,
          projectId: input.projectId,
          teamId: input.teamId,
        },
        { idempotencyKey: input.key },
      ),
  });

  const canMove = detail.capabilities.canMove && !detail.isArchived && !isGuestUser(app.currentUser.orgRole);

  const submitMove = async (projectId: string | null, teamId: string | null) => {
    if (moveMutation.isPending) return;
    setMoveError('');
    setMoveNotice('');
    const body = { expectedVersion: moveVersion, projectId, teamId };
    try {
      const updated = await moveMutation.mutateAsync({ ...body, key: keys.keyFor(body) });
      keys.reset();
      api.putDetail(updated);
      await api.invalidate();
      setMoveOpen(false);
      setMoveNotice('Work moved.');
    } catch (caught) {
      if (isWorkConflict(caught)) {
        await api.invalidate();
        await retakeMoveVersion();
        setMoveError(
          `${formatMutationError(caught)} Latest values were loaded; review the destination and try again.`,
        );
      } else {
        setMoveError(formatMutationError(caught));
      }
    }
  };

  return (
    <div className="min-h-0">
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <WorkType typeKey={detail.typeKey} />
        <WorkStatusBadge typeKey={detail.typeKey} category={detail.category} />
        {detail.parentId && <span className="text-xs text-fg-3">Child work</span>}
        <AttachmentsShortcutButton
          count={sharedResources?.state.attachmentCount ?? 0}
          onClick={() => {
            if (sharedResources) sharedResources.state.scrollToAttachments();
            else scrollAndFocusSection(fallbackAttachmentsRef.current);
          }}
        />
      </div>
      {detail.isArchived && (
        <p className="cal-tone-orange mt-3 rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          Read-only · Archived work
        </p>
      )}
      {!detail.isArchived && !detail.capabilities.canEdit && (
        <p className="cal-tone-orange mt-3 rounded-md bg-[var(--ce-bg)] px-3 py-2 text-xs text-[var(--ce-text)]">
          Read-only · You can view this work but cannot change it.
        </p>
      )}

      <WorkFieldsForm
        detail={detail}
        people={people}
        teams={teams}
        projects={projects}
        attachments={
          sharedResources ? (
            <ServerItemAttachmentsSection state={sharedResources.state} />
          ) : (
            <section
              ref={fallbackAttachmentsRef}
              tabIndex={-1}
              aria-label="Attachments"
              className="mt-7 outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded-md"
            >
              <div className="mb-2 flex h-6 items-center justify-between">
                <h3 className="text-[13px] font-semibold text-foreground">Attachments</h3>
              </div>
              <p className="text-[13px] text-fg-3">No attachments.</p>
            </section>
          )
        }
        side={
          <>
            <WorkStatusSection detail={detail} />
            <WorkApprovals detail={detail} people={people} />
          </>
        }
      >
        {sharedResources ? (
          <ServerItemLinkedResourcesSection
            state={sharedResources.state}
            extras={sharedResources.extras}
          />
        ) : (
          <Section title="Linked resources">
            {renderResources ? (
              renderResources(detail, people)
            ) : (
              <p className="text-[13px] text-fg-3">No linked resources.</p>
            )}
          </Section>
        )}

        <WorkProductLinks
          detail={detail}
          products={products}
          hasMoreProducts={hasMoreProducts}
          loadingMoreProducts={loadingMoreProducts}
          productsLoadMoreError={productsLoadMoreError}
          onLoadMoreProducts={onLoadMoreProducts}
        />
        <WorkStructure
          detail={detail}
          items={items}
          getRef={getRef}
          onOpen={onOpen}
          onAddChild={() => setChildOpen(true)}
        />
        <WorkBlockers detail={detail} items={items} getRef={getRef} onOpen={onOpen} />
        <WorkChecklist detail={detail} onOpen={onOpen} />

        <Section title="Move">
          <p className="text-xs text-fg-3">
            Move changes the project context without changing the item key. Items with a parent or child cannot move.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {canMove ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setMoveError('');
                  setMoveNotice('');
                  setMoveOpen(true);
                }}
                className="max-md:h-11"
              >
                Move work
              </Button>
            ) : (
              <span className="text-xs text-fg-3">
                Move is unavailable for this item or your access.
              </span>
            )}
          </div>
          {moveError && !moveOpen && (
            <p role="alert" className="cal-tone-red mt-2 rounded-md bg-[var(--ce-bg)] px-2.5 py-2 text-xs text-[var(--ce-text)]">
              {moveError}
            </p>
          )}
          {moveNotice && (
            <p role="status" className="mt-1.5 text-xs text-fg-2">
              {moveNotice}
            </p>
          )}
        </Section>

        <WorkWatchers detail={detail} people={people} />
        <WorkComments detail={detail} people={people} />
        <WorkHistory detail={detail} people={people} />
      </WorkFieldsForm>

      <MoveWorkDialog
        open={moveOpen}
        onOpenChange={(open) => {
          setMoveOpen(open);
          if (!open) setMoveError('');
        }}
        detail={detail}
        projects={projects}
        teams={teams}
        hasMoreProjects={hasMoreProjects}
        loadingMoreProjects={loadingMoreProjects}
        projectsLoadMoreError={projectsLoadMoreError}
        onLoadMoreProjects={onLoadMoreProjects}
        pending={moveMutation.isPending}
        error={moveError}
        onSubmit={(projectId, teamId) => void submitMove(projectId, teamId)}
      />

      <CreateWorkDialog
        open={childOpen}
        onOpenChange={setChildOpen}
        context={{ projectId: detail.projectId ?? undefined, teamId: detail.teamId ?? undefined }}
        defaults={childDefaults(detail)}
        projects={projects}
        products={products}
        teams={teams}
        people={people}
        items={items}
        hasMoreProjects={hasMoreProjects}
        loadingMoreProjects={loadingMoreProjects}
        projectsLoadMoreError={projectsLoadMoreError}
        onLoadMoreProjects={onLoadMoreProjects}
        hasMoreProducts={hasMoreProducts}
        loadingMoreProducts={loadingMoreProducts}
        productsLoadMoreError={productsLoadMoreError}
        onLoadMoreProducts={onLoadMoreProducts}
        onOpenWork={onOpen}
        onCreated={(child) => {
          setAnnouncement(`Child work ${child.key} created.`);
          onOpen(child.id);
        }}
      />
    </div>
  );
};
