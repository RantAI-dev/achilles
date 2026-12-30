import { useCallback, useRef } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem } from '../../../types/achilles';
import { driveUploadSession } from '../../workspace/uploads/driveUploadStore';
import { showAttachmentFailureToast } from '../attachments/attachmentFailureToast';
import type { CreateAttachmentPlan } from '../attachments/draftAttachments';
import { itemUploadSessionStore } from '../attachments/itemUploadStore';
import {
  createDemoItemLinker,
  resolveDemoReadableRecipients,
} from './useDemoItemResources';

/**
 * Runs staged Create-work attachments after the demo work item exists, using the same session
 * upload store, Drive queue, connected-work store, and visibleWorkItems share check.
 */
export function useDemoCreateAttachments() {
  const app = useAchilles();
  const access = useAccess();
  const workspaceTransport = useFeatureTransport('workspace');
  const versionTransport = useFeatureTransport('drive.versions');
  const runtime = useRuntime();
  const epoch = useSessionEpoch();
  const workspaceQueryClient = useWorkspaceQueryClient();

  const isGuest = app.currentUser.orgRole === 'guest';
  const canAttach = !isGuest && access.canAccess('workspace');

  // Keep latest users/projects/teams in a ref so delayed post-upload sharing reads live ACLs.
  const aclRef = useRef({
    tasks: app.tasks,
    users: app.users,
    projects: app.projects,
    teams: app.teams,
  });
  aclRef.current = {
    tasks: app.tasks,
    users: app.users,
    projects: app.projects,
    teams: app.teams,
  };

  const attachToCreatedWork = useCallback(
    (
      created: TaskItem,
      plan: readonly CreateAttachmentPlan[],
      openWork: (id: string) => void,
    ) => {
      if (!canAttach || plan.length === 0) return;

      const scopeKey = `${epoch}|${app.organization.id}|${app.currentUser.id}`;
      const sessionStore = itemUploadSessionStore(scopeKey);

      const driveSession = driveUploadSession(
        { epoch, userId: app.currentUser.id, orgId: app.organization.id },
        {
          transport: workspaceTransport,
          external: runtime.router.external('workspace'),
          versionDoor: {
            transport: versionTransport,
            external: runtime.router.external('drive.versions'),
          },
          ws: runtime.ws,
          queryClient: workspaceQueryClient,
        },
      );
      driveSession.limits = access.uploadLimits;

      const actorId = app.currentUser.id;
      const runLink = createDemoItemLinker({
        itemId: created.id,
        actorId,
        actorName: app.currentUser.name,
        organizationId: app.organization.id,
        resetDemoData: app.resetDemoData,
        epoch,
        workspaceTransport,
        workspaceQueryClient,
        getReadableRecipients: () => {
          const live = aclRef.current.tasks.find((row) => row.id === created.id) ?? created;
          return resolveDemoReadableRecipients({
            item: live,
            users: aclRef.current.users,
            projects: aclRef.current.projects,
            teams: aclRef.current.teams,
            excludeIds: [actorId],
          });
        },
      });

      const itemLabel = created.key ? `${created.key} · ${created.title}` : created.title;
      const onFailure = ({ fileName, reason }: { fileName: string; reason: string }) => {
        showAttachmentFailureToast({
          itemLabel,
          fileName,
          reason,
          onOpenWork: () => openWork(created.id),
        });
      };

      const driveHandle = {
        queue: driveSession.queue,
        attach: () => driveSession.attach(),
      };

      for (const entry of plan) {
        if (entry.kind === 'upload') {
          const ids = driveSession.queue.enqueue([entry.file], null);
          sessionStore.registerUploads(
            driveHandle,
            created.id,
            ids,
            entry.shareWithWorkPeople,
            (assetId, share) => runLink(assetId, share),
            onFailure,
          );
        } else {
          const asset = entry.asset;
          const fileName = asset.currentVersion?.filename ?? asset.title;
          sessionStore.registerDirectLink(created.id, {
            assetId: asset.id,
            fileName,
            share: entry.shareWithWorkPeople,
            linkFn: (assetId, share) => runLink(assetId, share, asset, entry.shareRecipientIds),
            onFailure,
          });
        }
      }
    },
    [
      canAttach,
      epoch,
      app.organization.id,
      app.currentUser.id,
      app.currentUser.name,
      app.resetDemoData,
      workspaceTransport,
      versionTransport,
      runtime,
      workspaceQueryClient,
      access.uploadLimits,
    ],
  );

  return { canAttach, isGuest, attachToCreatedWork };
}
