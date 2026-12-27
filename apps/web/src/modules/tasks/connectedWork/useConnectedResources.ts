import { useMemo } from 'react';
import { useAccess } from '../../../api/AccessProvider';
import { useConversations } from '../../../modules/chat/state/useChat';
import { useMeetingsList } from '../../../api/queries/useMeetings';
import { useRecentWorkspaceAssets } from '../../../api/queries/useRecentWorkspaceAssets';
import { useWorkspaceSpaces } from '../../../api/queries/useWorkspaceSpaces';
import type { AssetResponse } from '../../../api/clients/workspace';
import { workspaceKindKey } from '../../../api/access';
import { canViewEmail } from '../../../lib/permissions';
import { useAchilles } from '../../../store/AchillesContext';
import type { TaskItem } from '../../../types/achilles';
import { resourceRefKey } from './connectedWorkStore';
import type { ResourceRef, VisibleResource } from './types';

const ASSET_KIND_LABEL: Record<string, string> = {
  doc: 'Document',
  sheet: 'Sheet',
  slide: 'Slide',
  form: 'Form',
  base: 'Base',
};

function sourceRefOfTask(task: TaskItem): ResourceRef | null {
  if (!task.sourceModule || task.sourceModule === 'tasks' || !task.sourceEntityId) return null;
  const module = task.sourceModule;
  if (module === 'workspace') {
    return {
      sourceModule: 'workspace',
      resourceType: task.sourceType === 'base' ? 'base' : 'document',
      resourceId: task.sourceEntityId,
    };
  }
  if (module === 'chat') {
    return { sourceModule: 'chat', resourceType: 'channel', resourceId: task.sourceEntityId };
  }
  if (module === 'meetings') {
    return { sourceModule: 'meetings', resourceType: 'meeting', resourceId: task.sourceEntityId };
  }
  if (module === 'mail') {
    return { sourceModule: 'mail', resourceType: 'thread', resourceId: task.sourceEntityId };
  }
  return null;
}

export function taskSourceRef(task: TaskItem): ResourceRef | null {
  return sourceRefOfTask(task);
}

function assetVisibleResource(asset: AssetResponse): VisibleResource {
  const kind = asset.kind;
  const resourceType =
    kind === 'file'
      ? 'file'
      : kind === 'base'
        ? 'base'
        : kind === 'sheet'
          ? 'sheet'
          : kind === 'slide'
            ? 'slide'
            : kind === 'form'
              ? 'form'
              : 'document';
  return {
    ref: {
      sourceModule: 'workspace',
      resourceType,
      resourceId: asset.id,
    },
    title: asset.currentVersion?.filename ?? asset.title,
    subtitle: asset.space ? `Workspace · ${asset.space.name}` : 'Workspace · My Drive',
    moduleLabel: 'Workspace',
    kindLabel: ASSET_KIND_LABEL[kind] ?? 'File',
    assetKind: kind,
  };
}

/**
 * The resources the current viewer may read, from the real app hooks:
 * Workspace assets (ACL-filtered by the API), Chat conversations (membership-filtered),
 * Meetings (participant-filtered) and existing Mail rows for origin resolution only.
 */
export function useConnectedResources() {
  const app = useAchilles();
  const access = useAccess();
  const canUseWorkspace = access.canAccess('workspace');
  const canUseDocs = canUseWorkspace && access.canAccess(workspaceKindKey('doc'));
  const canAttachDocs = canUseDocs;
  const assetsQuery = useRecentWorkspaceAssets({}, { enabled: canUseWorkspace });
  const spacesQuery = useWorkspaceSpaces({ enabled: canUseWorkspace });
  const conversationsQuery = useConversations({ enabled: access.canAccess('chat') });
  const meetingsQuery = useMeetingsList({ enabled: access.canAccess('meetings') });

  const assets = useMemo(
    () => (assetsQuery.assets ?? []).filter((asset) => !asset.trashedAt),
    [assetsQuery.assets]
  );
  const docs = useMemo(
    () => assets.filter((asset) => asset.kind === 'doc'),
    [assets]
  );
  const spaces = spacesQuery.data ?? [];

  const assetsById = useMemo(() => new Map(assets.map((asset) => [asset.id, asset])), [assets]);

  const resources = useMemo<VisibleResource[]>(() => {
    const rows: VisibleResource[] = [];
    for (const asset of assets) rows.push(assetVisibleResource(asset));
    for (const conversation of conversationsQuery.data ?? []) {
      const title = conversation.kind === 'channel'
        ? `#${conversation.name ?? 'Channel'}`
        : conversation.name ?? conversation.peer?.displayName ?? 'Direct message';
      rows.push({
        ref: {
          sourceModule: 'chat',
          resourceType: 'channel',
          resourceId: conversation.id,
        },
        title,
        subtitle: `Chat · ${conversation.kind === 'channel' ? 'Channel' : 'Message thread'}`,
        moduleLabel: 'Chat',
        kindLabel: conversation.kind === 'channel' ? 'Channel' : 'Conversation',
      });
    }
    for (const meeting of meetingsQuery.data ?? []) {
      if (meeting.kind === 'call') continue;
      rows.push({
        ref: {
          sourceModule: 'meetings',
          resourceType: 'meeting',
          resourceId: meeting.id,
        },
        title: meeting.title,
        subtitle: 'Meetings · Meeting',
        moduleLabel: 'Meetings',
        kindLabel: 'Meeting',
      });
    }
    return rows;
  }, [assets, conversationsQuery.data, meetingsQuery.data]);

  const resourceByKey = useMemo(() => {
    const map = new Map<string, VisibleResource>();
    for (const resource of resources) map.set(resourceRefKey(resource.ref), resource);
    for (const email of app.emails) {
      if (!canViewEmail(app.currentUser, email)) continue;
      const ref: ResourceRef = {
        sourceModule: 'mail',
        resourceType: 'thread',
        resourceId: email.id,
      };
      // Mail is read-only here: existing task origins resolve, but Mail is not offered for new links.
      map.set(resourceRefKey(ref), {
        ref,
        title: email.subject,
        subtitle: `Mail · ${email.fromName}`,
        moduleLabel: 'Mail',
        kindLabel: 'Message',
      });
    }
    return map;
  }, [resources, app.emails, app.currentUser]);

  const resolveSource = (task: TaskItem): { ref: ResourceRef; resource: VisibleResource | null } | null => {
    const ref = taskSourceRef(task);
    if (!ref) return null;
    // An asset source with a matching visible row resolves; otherwise it is restricted.
    let resource = resourceByKey.get(resourceRefKey(ref)) ?? null;
    if (!resource && ref.resourceId) {
      const asset = assetsById.get(ref.resourceId);
      if (asset) resource = assetVisibleResource(asset);
    }
    return { ref, resource };
  };

  const resolveRef = (ref: ResourceRef): VisibleResource | null => {
    const direct = resourceByKey.get(resourceRefKey(ref));
    if (direct) return direct;
    if (ref.sourceModule === 'workspace') {
      const asset = assetsById.get(ref.resourceId);
      if (asset) return assetVisibleResource(asset);
    }
    return null;
  };

  const openResource = (ref: ResourceRef) => {
    if (ref.sourceModule === 'workspace' || ref.sourceModule === 'base') {
      app.openWorkspaceAsset(ref.resourceId);
      return;
    }
    app.navigateToEntity(ref.sourceModule, ref.resourceId);
  };

  return {
    app,
    resources,
    assets,
    docs,
    spaces,
    resourceByKey,
    resolveSource,
    resolveRef,
    openResource,
    canUseWorkspace,
    canUseDocs,
    canAttachDocs,
    docsLoading: assetsQuery.isPending || spacesQuery.isPending,
    docsError: assetsQuery.error ?? spacesQuery.error ?? null,
    hasDocsPartialError: assetsQuery.hasPartialError,
    refetchDocs: () => {
      assetsQuery.refetch();
      void spacesQuery.refetch();
    },
  };
}

export type ConnectedResources = ReturnType<typeof useConnectedResources>;
