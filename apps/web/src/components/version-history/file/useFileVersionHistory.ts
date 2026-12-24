import { useCallback, useEffect, useRef, useState } from 'react';
import { triggerFileDownload } from '../../../api/clients/fileDownload';
import { getFileVersionDownload } from '../../../api/clients/fileVersions';
import type { FileDownloadResponse, FileVersion } from '../../../api/clients/fileVersionTypes';
import type { DownloadDisposition } from '../../../api/clients/workspaceFiles';
import { formatMutationError, isApiError } from '../../../api/errors';
import { fileVersionRows, useFileVersionList, usePinFileVersion, useRestoreFileVersion } from '../../../api/queries/useFileVersions';
import { invalidateAssetReads, useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { VERSION_TEXT } from '../versionText';
import { goesSoonUnkept } from './fileVersionFacts';
import { FILE_VERSION_TEXT } from './fileVersionText';

/** The question open under the preview. A restore keeps the current version the person saw. */
export type FileVersionQuestion =
  | { kind: 'restore'; versionId: string; expectedCurrentVersionId: string }
  | { kind: 'unpin'; versionId: string };

/** Mints one version's download URL, for the preview's viewers and the Download button. */
export type MintVersionDownload = (
  disposition: DownloadDisposition,
  signal?: AbortSignal
) => Promise<FileDownloadResponse>;

const statusOf = (error: unknown) => (isApiError(error) ? error.status : null);

/** No answer or a server failure: the write may have landed. */
const isUncertain = (error: unknown) => {
  const status = statusOf(error);
  return status === 0 || (status !== null && status >= 500);
};

/** What ends the panel's use: this person, or this file, has no history to work with any more. */
function endingText(error: unknown): string | null {
  if (isApiError(error, 'asset_trashed')) return FILE_VERSION_TEXT.trashed;
  return statusOf(error) === 403 ? VERSION_TEXT.refused : null;
}

interface Options {
  assetId: string;
  wide: boolean;
  focus: (key: string) => void;
  /** The file or the right to its history is gone; the panel says so and waits to be closed. */
  onStopped?: () => void;
}

/**
 * One opening of the panel: the chosen version, the open question and the messages. An answer about
 * a version that is no longer chosen changes nothing that is on the screen for another one.
 */
export function useFileVersionHistory({ assetId, wide, focus, onStopped }: Options) {
  const list = useFileVersionList(assetId);
  const versions = fileVersionRows(list.data);
  const transport = useFeatureTransport('drive.versions');
  const external = useRuntime().router.external('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const restore = useRestoreFileVersion(assetId);
  const pin = usePinFileVersion(assetId);

  const [chosen, setChosen] = useState<FileVersion | null>(null);
  const chosenId = useRef<string | null>(null);
  const shown = chosen && (versions.find((version) => version.id === chosen.id) ?? chosen);
  const [question, setQuestion] = useState<FileVersionQuestion | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);
  // Set in the same tick as the click: a second one can come before the buttons are drawn as busy.
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  // The question whose Yes is on its way. Cancel and Escape clear it: the answer is then only told.
  const confirmed = useRef<FileVersionQuestion | null>(null);
  // Gone, and told to someone who had left its change: its preview stays, as it may hold their focus,
  // and offers no change to it.
  const [toldGone, setToldGone] = useState<string | null>(null);
  const gone = shown !== null && shown.id === toldGone;

  const pinnedCount = list.data?.pages[0]?.pinnedCount ?? null;
  const pinLimit = list.data?.pages[0]?.pinLimit ?? 200;

  const quiet = () => {
    setDone(null);
    setProblem(null);
  };

  const pick = (version: FileVersion | null) => {
    chosenId.current = version?.id ?? null;
    setToldGone(null);
    setChosen(version);
    setQuestion(null);
  };

  const fail = (text: string, letGo = false) => {
    setProblem(text);
    if (!letGo) focus('problem');
  };

  const stop = (error: unknown): boolean => {
    const text = endingText(error);
    if (text) setStopped(text);
    return text !== null;
  };

  const versionGone = (versionId: string, letGo = false) => {
    // Its row goes with it, and focus left on that row would fall to the page.
    const onItsRow = document.activeElement?.getAttribute('data-focus') === `row:${versionId}`;
    const chosenIt = chosenId.current === versionId;
    if (!chosenIt && !onItsRow) return;
    if (chosenIt && letGo) setToldGone(versionId);
    else if (chosenIt) pick(null);
    setDone(null);
    fail(VERSION_TEXT.gone, letGo && !onItsRow);
    void list.refetch();
  };

  const choose = (version: FileVersion) => {
    pick(version);
    quiet();
    if (!wide) focus('previewHeading');
  };

  const back = () => {
    const id = chosenId.current;
    // A version that is gone has no row to go back to, or is about to lose it.
    const left = versions.filter((version) => version.id !== toldGone);
    const target = left.find((version) => version.id === id) ?? left[0];
    pick(null);
    quiet();
    if (!id) return;
    if (target) focus(`row:${target.id}`);
    else fail(VERSION_TEXT.gone);
  };

  // Wide screens open on the current version; a choice that is cleared later stays cleared.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !list.data) return;
    opened.current = true;
    if (wide && versions[0] && chosenId.current === null) pick(versions[0]);
  }, [list.data]);

  // With every page read, a chosen version that is not in them was deleted.
  useEffect(() => {
    if (!chosen || !list.data || list.isFetching || list.hasNextPage || list.isError) return;
    if (toldGone === chosen.id) return;
    if (!versions.some((version) => version.id === chosen.id)) versionGone(chosen.id);
  }, [list.data, list.isFetching]);

  useEffect(() => {
    if (!list.error) return;
    if (stop(list.error)) return;
    if (statusOf(list.error) === 404) setStopped(FILE_VERSION_TEXT.fileGone);
    else if (isApiError(list.error, 'conflict')) setStopped(FILE_VERSION_TEXT.noHistory);
  }, [list.error]);

  useEffect(() => {
    if (!stopped) return;
    // The file is read again, so the screen behind shows what happened to it.
    void invalidateAssetReads(queryClient, epoch);
    onStopped?.();
  }, [stopped]);

  // Through a ref: a viewer keeps the minter it got, which must still report to the latest screen.
  const failedMint = useRef<(versionId: string, error: unknown) => void>(() => {});
  failedMint.current = (versionId, error) => {
    if (!stop(error) && statusOf(error) === 404) versionGone(versionId);
  };
  const mintFor = useCallback(
    (versionId: string): MintVersionDownload =>
      (disposition, signal) =>
        getFileVersionDownload(transport, assetId, versionId, { variant: 'file', disposition }, signal).catch(
          (error: unknown) => {
            failedMint.current(versionId, error);
            throw error;
          }
        ),
    [transport, assetId]
  );

  const download = async (version: FileVersion) => {
    quiet();
    try {
      const target = await getFileVersionDownload(transport, assetId, version.id, {
        variant: 'file',
        disposition: 'attachment',
      });
      await triggerFileDownload(external, target.url, target.filename);
    } catch (error) {
      if (stop(error)) return;
      if (statusOf(error) === 404) return versionGone(version.id);
      fail(statusOf(error) === 0 ? FILE_VERSION_TEXT.offlineDownload : formatMutationError(error));
    }
  };

  const unsaved = (error: unknown) =>
    statusOf(error) === 0 ? FILE_VERSION_TEXT.offlineUnsaved : FILE_VERSION_TEXT.maybeUnsaved;

  const setPinned = async (version: FileVersion, isPinned: boolean, asked?: FileVersionQuestion) => {
    if (sending.current) return;
    if (asked) confirmed.current = asked;
    const letGo = () => asked !== undefined && confirmed.current !== asked;
    sending.current = true;
    setBusy(true);
    quiet();
    try {
      await pin.mutateAsync({ versionId: version.id, isPinned });
      if (chosenId.current !== version.id) return;
      setDone(
        isPinned ? FILE_VERSION_TEXT.kept(version.versionNumber) : FILE_VERSION_TEXT.notKept(version.versionNumber)
      );
      if (letGo()) return;
      setQuestion(null);
      focus('pin');
    } catch (error) {
      if (stop(error)) return;
      if (chosenId.current !== version.id) return void (statusOf(error) === 404 && versionGone(version.id, true));
      if (!letGo()) setQuestion(null);
      if (statusOf(error) === 404) return versionGone(version.id, letGo());
      if (isApiError(error, 'conflict')) return fail(FILE_VERSION_TEXT.full(pinLimit), letGo());
      if (!isUncertain(error)) return fail(formatMutationError(error), letGo());
      await list.refetch();
      if (chosenId.current === version.id) fail(unsaved(error), letGo());
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const togglePin = () => {
    if (!shown || gone) return;
    if (!shown.isPinned) {
      if (pinnedCount !== null && pinnedCount >= pinLimit) return;
      void setPinned(shown, true);
    } else if (goesSoonUnkept(shown)) {
      quiet();
      setQuestion({ kind: 'unpin', versionId: shown.id });
      focus('cancelRestore');
    } else {
      void setPinned(shown, false);
    }
  };

  const askRestore = () => {
    const current = versions.find((version) => version.isCurrent);
    if (!shown || !current || gone) return;
    quiet();
    setQuestion({ kind: 'restore', versionId: shown.id, expectedCurrentVersionId: current.id });
    focus('cancelRestore');
  };

  const cancel = () => {
    confirmed.current = null;
    const from = question?.kind === 'unpin' ? 'pin' : 'restore';
    setQuestion(null);
    focus(from);
  };

  const confirmRestore = async (asked: Extract<FileVersionQuestion, { kind: 'restore' }>) => {
    const { versionId, expectedCurrentVersionId } = asked;
    const from = shown?.versionNumber;
    if (from === undefined || sending.current) return;
    sending.current = true;
    confirmed.current = asked;
    const letGo = () => confirmed.current !== asked;
    setBusy(true);
    quiet();
    try {
      const restored = await restore.mutateAsync({ versionId, expectedCurrentVersionId });
      if (chosenId.current !== versionId) return;
      if (letGo()) return setDone(FILE_VERSION_TEXT.nowCurrent(restored.version.versionNumber));
      // The version the file is at now takes the preview, so the result is on the screen.
      pick(restored.version);
      setDone(FILE_VERSION_TEXT.restored(from, restored.version.versionNumber));
      focus('restored');
    } catch (error) {
      if (stop(error)) return;
      if (chosenId.current !== versionId) {
        if (statusOf(error) === 404) versionGone(versionId, true);
        return void list.refetch();
      }
      if (!letGo()) setQuestion(null);
      if (statusOf(error) === 404) return versionGone(versionId, letGo());
      if (isApiError(error, 'conflict')) {
        void list.refetch();
        fail(FILE_VERSION_TEXT.newer, letGo());
      } else if (isUncertain(error)) {
        // The list is read before anything is said: only it tells whether the restore landed.
        const read = await list.refetch();
        if (chosenId.current !== versionId) return;
        if (read.isError) fail(unsaved(error), letGo());
        else {
          const current = fileVersionRows(read.data).find((version) => version.isCurrent);
          const landed = current?.id !== expectedCurrentVersionId;
          fail(landed ? FILE_VERSION_TEXT.changed : FILE_VERSION_TEXT.notChanged, letGo());
        }
      } else {
        fail(formatMutationError(error), letGo());
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const confirm = () => {
    if (question?.kind === 'restore') void confirmRestore(question);
    else if (question && shown) void setPinned(shown, false, question);
  };

  const showOlder = async () => {
    const before = versions.length;
    quiet();
    const read = await list.fetchNextPage();
    const next = fileVersionRows(read.data)[before];
    if (next) focus(`row:${next.id}`);
  };

  return {
    list,
    versions,
    shown,
    gone,
    pinnedCount,
    pinLimit,
    question,
    busy,
    done,
    problem,
    stopped,
    choose,
    back,
    mintFor,
    download,
    togglePin,
    askRestore,
    cancel,
    confirm,
    showOlder,
  };
}

export type FileVersionHistory = ReturnType<typeof useFileVersionHistory>;
