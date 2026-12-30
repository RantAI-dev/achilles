import { useCallback } from 'react';
import { useAccess } from '../../../../api/AccessProvider';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../../api/RuntimeProvider';
import { useWorkspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { useAchilles } from '../../../../store/AchillesContext';
import { driveUploadSession } from '../../../workspace/uploads/driveUploadStore';
import { showAttachmentFailureToast } from '../../attachments/attachmentFailureToast';
import type { CreateAttachmentPlan } from '../../attachments/draftAttachments';
import { itemUploadSessionStore } from '../../attachments/itemUploadStore';
import type { WorkPerson } from '../../attachments/workPeople';
import { requestOpenWorkItem } from '../../workShell/workNavStore';
import { isGuestUser } from '../items/api';
import type { PersonOption } from '../items/people';
import { useWorkQueryClient } from '../navigation';
import { createServerItemLinker } from './useServerItemResources';

/**
 * Runs staged Create-work attachments after the work item exists on the server, using the same
 * session upload store, Drive queue, version-serialized linker, and readable-people share check.
 */
export function useServerCreateAttachments() {
  const app = useAchilles();
  const access = useAccess();
  const tasksTransport = useFeatureTransport('tasks');
  const workspaceTransport = useFeatureTransport('workspace');
  const versionTransport = useFeatureTransport('drive.versions');
  const runtime = useRuntime();
  const epoch = useSessionEpoch();
  const workspaceQueryClient = useWorkspaceQueryClient();
  const workQueryClient = useWorkQueryClient();

  const isGuest = isGuestUser(app.currentUser.orgRole);
  const canAttach = !isGuest && access.canAccess('workspace');

  const attachToCreatedWork = useCallback(
    (
      created: WorkItemDetail,
      plan: readonly CreateAttachmentPlan[],
      people: readonly PersonOption[],
      onOpenWork?: (id: string) => void,
    ) => {
      if (!canAttach || plan.length === 0) return;

      const scopeKey = `${epoch}|${app.organization.id}|${app.currentUser.id}`;
      const sessionStore = itemUploadSessionStore(scopeKey);
      sessionStore.syncItemVersion(created.id, created.version);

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

      const workPeople: WorkPerson[] =
        people.length > 0
          ? people.map((person) => ({ id: person.id, name: person.name, email: person.email }))
          : app.users.map((user) => ({ id: user.id, name: user.name, email: user.email }));

      const runLink = createServerItemLinker({
        itemId: created.id,
        initialVersion: created.version,
        target: {
          assigneeId: created.assigneeId,
          reporterId: created.reporterId,
          watcherIds: created.watcherIds,
        },
        people: workPeople,
        actorId: app.currentUser.id,
        tasksTransport,
        workspaceTransport,
        workspaceQueryClient,
        workQueryClient,
        epoch,
        sessionStore,
      });

      const itemLabel = created.key ? `${created.key} · ${created.title}` : created.title;
      const openItem = () => {
        if (onOpenWork) onOpenWork(created.id);
        else requestOpenWorkItem(created.id);
      };
      const onFailure = ({ fileName, reason }: { fileName: string; reason: string }) => {
        showAttachmentFailureToast({
          itemLabel,
          fileName,
          reason,
          onOpenWork: openItem,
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
      app.users,
      workspaceTransport,
      versionTransport,
      runtime,
      workspaceQueryClient,
      workQueryClient,
      tasksTransport,
      access.uploadLimits,
    ],
  );

  return { canAttach, isGuest, attachToCreatedWork };
}
