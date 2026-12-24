import { toast } from 'sonner';
import { useAccess } from '../../../api/AccessProvider';
import { useFeatureTransport, useRuntime } from '../../../api/RuntimeProvider';
import { exportDocAsWord } from '../../../api/clients/docExports';
import { triggerFileDownload } from '../../../api/clients/fileDownload';
import { isApiError } from '../../../api/errors';
import { registerStoreReset } from '../../../store/resetRegistry';
import { LeftOutList } from '../imports/LeftOutList';
import { checkedDownloadUrl } from '../sheets/export/csvDownload';

const LEFT_OUT: Readonly<Record<string, string>> = {
  comments: 'Comments',
  images: 'Pictures',
  internalLinks: 'Links to other pages',
};

/** The screen's words for a refused export, chosen by `code`: the server's own text is never shown. */
const WORDS: Readonly<Record<string, string>> = {
  not_found: 'This document is no longer available to you.',
  permission_denied: 'You do not have permission to download this document.',
  payload_too_large: 'This document is too large for a Word file. Shorten the text or remove some pictures, then try again.',
  workspace_storage_limit_reached:
    'Your organization has reached its Workspace storage limit. Delete files or empty Trash to free space.',
  rate_limited: 'Too many downloads. Wait a moment, then try again.',
  unavailable: 'The server is busy or cannot be reached. Try again in a moment.',
  timeout: 'The download took too long. Try again.',
};

// One export of a document at a time, across every menu that offers it: the message is the way
// back to it, and it outlives the screen that started it.
const running = new Set<string>();
let epoch = 0;

registerStoreReset(() => {
  epoch += 1;
  for (const id of running) toast.dismiss(messageId(id));
  running.clear();
});

const messageId = (assetId: string) => `word-export-${assetId}`;

export interface DocWordExport {
  /** `needsServer` is the demo, which shows the entry and cannot run it; `null` offers none. */
  offered: 'ready' | 'needsServer' | null;
  start: (doc: { id: string; title: string }) => void;
}

/** "Download as Word" for one Doc: progress, the download and what was left out, as app messages. */
export function useDocWordExport(): DocWordExport {
  const { route, canSignOut } = useAccess();
  const transport = useFeatureTransport('docs.export');
  const external = useRuntime().router.external('docs.export');
  const offered = route('docs.export') === 'api' ? 'ready' : canSignOut ? null : 'needsServer';

  const start = ({ id, title }: { id: string; title: string }) => {
    if (running.has(id)) return;
    running.add(id);
    const openedIn = epoch;
    const message = messageId(id);
    toast.loading(`Preparing “${title}” for Word…`, {
      id: message,
      description: 'You can keep working. The download starts when it is ready.',
      duration: Infinity,
    });
    void (async () => {
      try {
        const file = await exportDocAsWord(transport, id);
        // Sign-out or a change of person: the file is not for the next one.
        if (openedIn !== epoch) return;
        const url = checkedDownloadUrl(file.url);
        if (url === null) throw new Error('Not an address to open.');
        await triggerFileDownload(external, url, file.filename);
        const dropped = file.dropped ?? [];
        // "Ready", not "downloaded": the page is never told whether the browser saved the file.
        toast.success(`“${title}” is ready as a Word file.`, {
          id: message,
          description:
            dropped.length === 0 ? (
              'Nothing was left out.'
            ) : (
              <div className="space-y-2">
                <span className="block">Some content was left out or changed:</span>
                <LeftOutList dropped={dropped} words={LEFT_OUT} />
              </div>
            ),
          // What was left out stays until it is read.
          duration: dropped.length === 0 ? 4000 : Infinity,
        });
      } catch (err) {
        if (openedIn !== epoch) return;
        const code = isApiError(err) ? err.code : '';
        toast.error(`“${title}” was not downloaded.`, {
          id: message,
          description: Object.hasOwn(WORDS, code) ? WORDS[code] : 'Something went wrong. Try again.',
          duration: Infinity,
        });
      } finally {
        if (openedIn === epoch) running.delete(id);
      }
    })();
  };

  return { offered, start };
}
