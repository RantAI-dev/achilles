import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { useAccess } from '../../api/AccessProvider';
import { workspaceKindKey } from '../../api/access';
import type { AssetResponse, SpaceResponse } from '../../api/clients/workspace';
import { getAsset, listSpaces } from '../../api/clients/workspace';
import { formatMutationError } from '../../api/errors';
import { useFeatureTransport, useSessionEpoch } from '../../api/RuntimeProvider';
import { useCreateAsset } from '../../api/queries/useWorkspaceAssets';
import { useWorkspaceQueryClient, workspaceKeys } from '../../api/queries/workspaceKeys';
import { useAchilles } from '../../store/AchillesContext';
import { getAssetContent, setAssetContent } from '../../store/assetContent';
import type { BaseTemplateId, WorkspaceAssetType } from '../../types/achilles';
import { CREATE_FILE_META } from './createKinds';

/** What creating one file needs beyond its kind. */
export interface CreateFileOptions {
  title?: string;
  /** The Base template to seed rows from. */
  template?: BaseTemplateId;
  /** The Base a Form writes to; a Form without one picks the readable seeded feedback Base. */
  backingBaseId?: string;
  /** An explicit place: this Space, or refused when the person may not create there. */
  spaceId?: string;
  /** The caller is the Workspace screen, so its selected Space decides the place. */
  fromWorkspace?: boolean;
}

export type CreateFileResult =
  | { ok: true; asset: AssetResponse }
  | { ok: false; busy: true }
  | { ok: false; error: unknown };

interface PlaceRefusal {
  title: string;
  description: string;
  error?: unknown;
}

interface ResolvedPlace {
  spaceId: string | null;
  spaceName: string | null;
}

// One create at a time in the whole app, whichever screen asked.
let createInFlight = false;

function readOnlyRefusal(spaceName: string): PlaceRefusal {
  return {
    title: 'Read-only Space',
    description: `You have view-only access in "${spaceName}". Ask a Space Manager to create files here.`,
  };
}

/**
 * The only way to create a file: choose its place, POST it, write its prototype content, seed a
 * Base's rows, open it, and toast once. Place: an explicit Space; else, on the Workspace screen,
 * the selected Space; else a linked Form's Base Space when creating there is allowed; else the
 * scoped project's default Space when allowed; else My Drive. A guest without an explicit place
 * always gets My Drive. An explicit or selected Space without the right is refused, never moved.
 */
export function useCreateFile() {
  const {
    currentUser,
    projects,
    activeProjectScope,
    selectedSpaceId,
    activeModule,
    assets,
    baseTemplates,
    openWorkspaceAsset,
    seedBaseRecords,
    showToast,
  } = useAchilles();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const transport = useFeatureTransport('workspace');
  const queryClient = useWorkspaceQueryClient();
  const createAsset = useCreateAsset();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // The in-flight create reads the live person and screen, not the render that started it.
  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const userIdRef = useRef(currentUser.id);
  userIdRef.current = currentUser.id;
  const activeModuleRef = useRef(activeModule);
  activeModuleRef.current = activeModule;

  const createFile = async (
    kind: WorkspaceAssetType,
    options: CreateFileOptions = {}
  ): Promise<CreateFileResult> => {
    if (createInFlight) return { ok: false, busy: true };

    const epoch0 = epochRef.current;
    const userId0 = userIdRef.current;
    const module0 = activeModuleRef.current;
    const stale = () => epochRef.current !== epoch0 || userIdRef.current !== userId0;

    const fail = (title: string, description: string, cause?: unknown): CreateFileResult => {
      const failure = cause ?? new Error(description);
      setError(cause ?? failure);
      showToast(title, description, 'info');
      return { ok: false, error: failure };
    };

    if (!canAccess('workspace') || !canAccess(workspaceKindKey(kind))) {
      return fail('Could not create file', 'You do not have access to create this file.');
    }

    createInFlight = true;
    setPending(true);
    setError(null);
    try {
      const scopedProject = activeProjectScope
        ? projects.find((p) => p.id === activeProjectScope)
        : undefined;
      const isGuest = currentUser.orgRole === 'guest';

      const loadSpaces = async (): Promise<SpaceResponse[]> => {
        const cached = queryClient.getQueryData<SpaceResponse[]>(workspaceKeys.spaces(epoch0));
        if (cached) return cached;
        return queryClient.fetchQuery({
          queryKey: workspaceKeys.spaces(epoch0),
          queryFn: ({ signal }) => listSpaces(transport, signal),
        });
      };

      const spacesOrRefusal = async (): Promise<SpaceResponse[] | PlaceRefusal> => {
        try {
          return await loadSpaces();
        } catch (err) {
          return {
            title: 'Could not create file',
            description: formatMutationError(err),
            error: err,
          };
        }
      };

      const placeIn = (
        spaces: SpaceResponse[],
        spaceId: string
      ): ResolvedPlace | PlaceRefusal => {
        const space = spaces.find((s) => s.id === spaceId);
        if (!space) {
          return {
            title: 'Space not available',
            description: 'That Space could not be found. Nothing was created.',
          };
        }
        if (!space.access.canCreateAssets) return readOnlyRefusal(space.name);
        return { spaceId: space.id, spaceName: space.name };
      };

      const resolvePlace = async (
        backingBaseId: string | undefined
      ): Promise<ResolvedPlace | PlaceRefusal> => {
        if (options.spaceId) {
          const spaces = await spacesOrRefusal();
          return Array.isArray(spaces) ? placeIn(spaces, options.spaceId) : spaces;
        }
        if (kind === 'form' && backingBaseId) {
          const backingSpaceId =
            queryClient.getQueryData<AssetResponse>(workspaceKeys.asset(epoch0, backingBaseId))
              ?.space?.id ??
            assets.find((a) => a.id === backingBaseId)?.spaceId ??
            null;
          if (!backingSpaceId) return { spaceId: null, spaceName: null };
          const spaces = await spacesOrRefusal();
          if (!Array.isArray(spaces)) return spaces;
          const space = spaces.find((s) => s.id === backingSpaceId);
          return space?.access.canCreateAssets
            ? { spaceId: space.id, spaceName: space.name }
            : { spaceId: null, spaceName: null };
        }
        if (isGuest) return { spaceId: null, spaceName: null };
        if (options.fromWorkspace && selectedSpaceId) {
          const spaces = await spacesOrRefusal();
          return Array.isArray(spaces) ? placeIn(spaces, selectedSpaceId) : spaces;
        }
        if (scopedProject?.defaultSpaceId) {
          const spaces = await spacesOrRefusal();
          if (!Array.isArray(spaces)) return spaces;
          const space = spaces.find((s) => s.id === scopedProject.defaultSpaceId);
          return space?.access.canCreateAssets
            ? { spaceId: space.id, spaceName: space.name }
            : { spaceId: null, spaceName: null };
        }
        return { spaceId: null, spaceName: null };
      };

      const canReadAsset = async (assetId: string): Promise<boolean> => {
        if (queryClient.getQueryData<AssetResponse>(workspaceKeys.asset(epoch0, assetId))) {
          return true;
        }
        try {
          await queryClient.fetchQuery({
            queryKey: workspaceKeys.asset(epoch0, assetId),
            queryFn: ({ signal }) => getAsset(transport, assetId, signal),
          });
          return true;
        } catch {
          return false;
        }
      };

      // No backing Base named: the seeded feedback Base, only when this person can read it.
      let backingBaseId = options.backingBaseId;
      if (kind === 'form' && !backingBaseId) {
        const bases = assets.filter((a) => a.type === 'base');
        const kindOf = (assetId: string) =>
          getAssetContent(assetId)?.templateKind ??
          bases.find((a) => a.id === assetId)?.templateKind;
        const ordered = [
          ...bases.filter((a) => kindOf(a.id) === 'feedback'),
          ...bases.filter((a) => kindOf(a.id) !== 'feedback'),
        ];
        for (const base of ordered) {
          if (await canReadAsset(base.id)) {
            backingBaseId = base.id;
            break;
          }
        }
      }

      const place = await resolvePlace(backingBaseId);
      if ('title' in place) return fail(place.title, place.description, place.error);
      if (stale()) return { ok: false, error: null };

      const meta =
        kind === 'base' && options.template
          ? (baseTemplates.find((t) => t.id === options.template) ?? CREATE_FILE_META.base)
          : CREATE_FILE_META[kind];
      const title = options.title?.trim() || meta.title;

      const created = await createAsset.mutateAsync({
        kind,
        title,
        spaceId: place.spaceId,
      });
      // The person left meanwhile: no content, no navigation, no toast.
      if (stale()) return { ok: false, error: null };

      setAssetContent(created.id, {
        description: meta.description,
        ...(kind === 'form' && backingBaseId ? { backingBaseId } : {}),
        ...(kind === 'base' && options.template === 'project'
          ? { templateKind: 'roadmap' as const }
          : {}),
        ...(scopedProject ? { projectIds: [scopedProject.id] } : {}),
      });
      if (kind === 'base') seedBaseRecords(options.template ?? 'blank', created.id);

      const locationLabel = created.space?.name ?? place.spaceName ?? 'My Drive';
      const toastTitle = scopedProject
        ? `Created in ${locationLabel} · Linked to ${scopedProject.name}`
        : kind === 'base'
          ? 'Created new Base'
          : `Created new ${kind.toUpperCase()}`;
      const toastDescription = scopedProject
        ? `"${created.title}" opened in Workspace.`
        : place.spaceId || created.space
          ? `"${created.title}" created inside ${locationLabel}.`
          : `"${created.title}" opened in Workspace.`;

      if (activeModuleRef.current !== module0) {
        toast.success(toastTitle, {
          description: toastDescription,
          action: { label: 'Open', onClick: () => openWorkspaceAsset(created.id) },
        });
      } else {
        openWorkspaceAsset(created.id);
        showToast(toastTitle, toastDescription, 'success');
      }
      return { ok: true, asset: created };
    } catch (err) {
      if (stale()) return { ok: false, error: null };
      return fail('Could not create file', formatMutationError(err), err);
    } finally {
      createInFlight = false;
      setPending(false);
    }
  };

  return { createFile, pending, error };
}
