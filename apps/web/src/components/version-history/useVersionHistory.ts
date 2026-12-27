import { useEffect, useRef, useState } from 'react';
import type { DocumentVersion, RestoredDocumentVersion } from '../../api/clients/docVersions';
import { formatMutationError, isApiError } from '../../api/errors';
import {
  useDocVersionList,
  useDocVersionState,
  useNameLiveVersion,
  useRenameVersion,
  useRestoreVersion,
  useVersionSnapshot,
  versionRows,
} from '../../api/queries/useDocVersions';
import { useSessionEpoch } from '../../api/RuntimeProvider';
import { invalidateAssetReads, useWorkspaceQueryClient } from '../../api/queries/workspaceKeys';
import type { RestoreOutcome } from '../../lib/docSync/types';
import { kindText, VERSION_TEXT, type VersionNoun } from './versionText';

/** Where a name form was opened, so Cancel can give focus back. */
export type NamingFrom = 'list' | 'preview' | 'message';

export interface Naming {
  key: number;
  /** The version being named, or null for the live document. */
  versionId: string | null;
  from: NamingFrom;
}

/** What is left to say about a restore: the replaced version's name, or the id that can take one. */
export interface RestoredNotice {
  name: string | null;
  nameIt: string | null;
}

const OPENER: Record<NamingFrom, string> = { list: 'nameLive', preview: 'nameVersion', message: 'nameIt' };

const statusOf = (error: unknown) => (isApiError(error) ? error.status : null);

/** No answer or a server failure: the write may have landed. */
const isUncertain = (error: unknown) => {
  const status = statusOf(error);
  return status === 0 || (status !== null && status >= 500);
};

interface Options {
  assetId: string;
  noun?: VersionNoun;
  wide: boolean;
  focus: (key: string) => void;
  onRestored?: (restored: RestoredDocumentVersion) => void;
  onRestoreStarted?: () => void;
  onRestoreSettled?: (outcome: RestoreOutcome) => void;
  onAccessRefused?: () => void;
}

/**
 * One opening of the panel: the chosen version, the open form or question and the messages. An answer
 * about a version that is no longer chosen, or a form that was closed, changes nothing here.
 */
export function useVersionHistory(options: Options) {
  const { assetId, wide, focus, onRestored, onRestoreStarted, onRestoreSettled, onAccessRefused } = options;
  const words = kindText(options.noun ?? 'document');
  const list = useDocVersionList(assetId);
  const versions = versionRows(list.data);
  const snapshot = useVersionSnapshot(assetId);
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();

  const [chosen, setChosen] = useState<DocumentVersion | null>(null);
  const chosenId = useRef<string | null>(null);
  // The row's latest facts; a version that left the list keeps the ones it was chosen with.
  const shown = chosen && (versions.find((version) => version.id === chosen.id) ?? chosen);
  const preview = useDocVersionState(assetId, chosen?.id ?? null);

  const [naming, setNaming] = useState<Naming | null>(null);
  const namingRef = useRef<Naming | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restored, setRestored] = useState<RestoredNotice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const gone = statusOf(list.error) === 404;

  // Set in the same tick as the click: a second one can come before the buttons are drawn disabled.
  const saving = useRef(false);
  const sending = useRef(false);
  const nameLive = useNameLiveVersion(assetId);
  const rename = useRenameVersion(assetId);
  const restore = useRestoreVersion(assetId, onRestored);

  const quiet = () => {
    setRestored(null);
    setProblem(null);
  };

  const showNaming = (next: Naming | null) => {
    namingRef.current = next;
    setNaming(next);
    setFormError(null);
  };

  const pick = (version: DocumentVersion | null) => {
    chosenId.current = version?.id ?? null;
    setChosen(version);
    setAsking(false);
  };

  const choose = (version: DocumentVersion) => {
    pick(version);
    quiet();
    // Beside the preview the live document's form stays in view; on a narrow screen the list goes.
    if (!wide || namingRef.current?.versionId) showNaming(null);
    if (!wide) focus('previewHeading');
  };

  const back = () => {
    const id = chosenId.current;
    pick(null);
    showNaming(null);
    quiet();
    if (id) focus(`row:${id}`);
  };

  const fail = (text: string) => {
    setProblem(text);
    focus('problem');
  };

  const versionGone = (versionId: string) => {
    if (chosenId.current !== versionId) return;
    pick(null);
    if (namingRef.current?.versionId) showNaming(null);
    setRestored(null);
    fail(VERSION_TEXT.gone);
    void list.refetch();
  };

  // Wide screens open on the newest version; a choice that is cleared later stays cleared.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !list.data) return;
    opened.current = true;
    if (wide && versions[0] && chosenId.current === null) pick(versions[0]);
  }, [list.data]);

  useEffect(() => {
    if (chosen && statusOf(preview.error) === 404) versionGone(chosen.id);
  }, [preview.error]);

  useEffect(() => {
    if (statusOf(list.error) === 403 || statusOf(preview.error) === 403) setRefused(true);
  }, [list.error, preview.error]);

  useEffect(() => {
    if (!refused) return;
    // The file is read again so the header drops the button.
    void invalidateAssetReads(queryClient, epoch);
    onAccessRefused?.();
  }, [refused]);

  const openNaming = (versionId: string | null, from: NamingFrom) => {
    setAsking(false);
    setProblem(null);
    if (from !== 'message') setRestored(null);
    showNaming({ key: (namingRef.current?.key ?? 0) + 1, versionId, from });
  };

  const cancelNaming = () => {
    const from = namingRef.current?.from;
    showNaming(null);
    setProblem(null);
    if (from !== 'message') setRestored(null);
    if (from) focus(OPENER[from]);
  };

  const submitName = async (name: string) => {
    const session = namingRef.current;
    if (!session || saving.current) return;
    saving.current = true;
    const { versionId, from } = session;
    setProblem(null);
    setFormError(null);
    try {
      const saved = versionId
        ? await rename.mutateAsync({ versionId, name })
        : await nameLive.mutateAsync({ name });
      if (namingRef.current !== session) return;
      showNaming(null);
      if (from === 'message') {
        setRestored({ name: saved.name, nameIt: null });
        focus('restored');
      } else {
        focus(OPENER[from]);
      }
    } catch (error) {
      if (statusOf(error) === 403) return setRefused(true);
      if (namingRef.current !== session) return;
      if (statusOf(error) === 404) {
        if (from === 'preview' && versionId) return versionGone(versionId);
        if (from === 'message') {
          showNaming(null);
          setRestored(null);
          fail(VERSION_TEXT.gone);
        }
        void list.refetch();
      } else if (isUncertain(error)) {
        setProblem(VERSION_TEXT.maybeUnsaved);
        void list.refetch();
      } else {
        setFormError(formatMutationError(error));
      }
    } finally {
      saving.current = false;
    }
  };

  const ask = () => {
    showNaming(null);
    quiet();
    setAsking(true);
    focus('cancelRestore');
  };

  const cancelRestore = () => {
    setAsking(false);
    focus('restore');
  };

  const confirmRestore = async () => {
    const versionId = chosenId.current;
    const generation = list.data?.pages[0]?.generation;
    if (versionId === null || generation === undefined || sending.current) return;
    sending.current = true;
    setRestoring(true);
    quiet();
    onRestoreStarted?.();
    try {
      const done = await restore.mutateAsync({ versionId, generation });
      // Told before anything that depends on what the panel still shows: an editor waits for this answer.
      onRestoreSettled?.({ kind: 'restored', generation: done.generation });
      if (chosenId.current !== versionId) return;
      const previous = snapshot().find((version) => version.id === done.previousVersionId);
      setAsking(false);
      // A replaced version that is not among the loaded rows may have a name, so it gets no "Name it".
      setRestored({ name: previous?.name ?? null, nameIt: previous && previous.name === null ? previous.id : null });
      focus('restored');
    } catch (error) {
      // The list is read before anything is said: only its generation tells whether it landed.
      const reread = isUncertain(error) ? list.refetch() : null;
      if (!reread) onRestoreSettled?.({ kind: 'failed' });
      else {
        void reread.then((read) =>
          onRestoreSettled?.({
            kind: 'unclear',
            generation: read.isError ? null : (read.data?.pages[0]?.generation ?? null),
          }),
        );
      }
      if (statusOf(error) === 403) return setRefused(true);
      if (chosenId.current !== versionId) return void (reread ?? list.refetch());
      setAsking(false);
      if (statusOf(error) === 404) return versionGone(versionId);
      if (statusOf(error) === 409) {
        void list.refetch();
        fail(VERSION_TEXT.conflict);
      } else if (reread) {
        const read = await reread;
        if (chosenId.current !== versionId) return;
        if (read.isError) fail(VERSION_TEXT.maybeUnsaved);
        else fail(read.data?.pages[0]?.generation === generation ? words.notChanged : words.changed);
      } else {
        fail(formatMutationError(error));
      }
    } finally {
      sending.current = false;
      setRestoring(false);
    }
  };

  const showOlder = async () => {
    const before = versions.length;
    quiet();
    const read = await list.fetchNextPage();
    const next = versionRows(read.data)[before];
    if (next) focus(`row:${next.id}`);
  };

  return {
    list,
    versions,
    shown,
    preview,
    naming,
    savingName: nameLive.isPending || rename.isPending,
    formError,
    asking,
    restoring,
    restored,
    words,
    problem,
    stopped: refused ? VERSION_TEXT.refused : gone ? words.documentGone : null,
    choose,
    back,
    openNaming,
    cancelNaming,
    submitName,
    ask,
    cancelRestore,
    confirmRestore,
    showOlder,
  };
}

export type VersionHistory = ReturnType<typeof useVersionHistory>;
