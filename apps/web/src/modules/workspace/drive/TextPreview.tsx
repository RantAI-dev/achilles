import React, { useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { useRuntime } from '../../../api/RuntimeProvider';
import { isShareLinkEndError, type MintFileDownload } from './useAssetDownload';
import { useInlineFileUrl, type InlineFileKey } from './useInlineFileUrl';

interface TextPreviewProps {
  mint: MintFileDownload;
  fileKey: InlineFileKey;
  /** Tells the file view the link ended, with the error registry's wording for the refusal. */
  onLinkEnd: (message: string) => void;
}

type TextPhase =
  | { kind: 'loading' }
  | { kind: 'ready'; text: string }
  | { kind: 'failed' };

/**
 * Plain text rendered as escaped text. The bytes come from the file's cached inline URL (the server
 * signs text as an attachment whatever is asked), fetched with an abort signal that ends on unmount
 * or file change, decoded as UTF-8 and shown in a pre. Never HTML.
 */
export const TextPreview: React.FC<TextPreviewProps> = ({ mint, fileKey, onLinkEnd }) => {
  const external = useRuntime().router.external('workspace');
  // The router hands back a fresh fetch function each render; the refs keep the fetch
  // below keyed to the file, not to that identity.
  const externalRef = useRef(external);
  externalRef.current = external;
  const onLinkEndRef = useRef(onLinkEnd);
  onLinkEndRef.current = onLinkEnd;
  const [phase, setPhase] = useState<TextPhase>({ kind: 'loading' });
  const { data, error, isError } = useInlineFileUrl(fileKey, mint);
  const url = data ?? null;

  useEffect(() => {
    if (!isError) return;
    if (isShareLinkEndError(error)) onLinkEndRef.current(formatMutationError(error));
    else setPhase({ kind: 'failed' });
  }, [isError, error]);

  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    setPhase({ kind: 'loading' });
    void (async () => {
      try {
        const res = await externalRef.current(url, { signal: controller.signal });
        if (!res.ok) throw new Error('download refused');
        const bytes = await res.arrayBuffer();
        if (controller.signal.aborted) return;
        setPhase({ kind: 'ready', text: new TextDecoder('utf-8').decode(bytes) });
      } catch {
        if (controller.signal.aborted) return;
        setPhase({ kind: 'failed' });
      }
    })();
    return () => controller.abort();
  }, [url]);

  if (phase.kind === 'ready') {
    return (
      <pre className="max-h-full overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/30 p-4 font-mono text-sm text-foreground">
        {phase.text}
      </pre>
    );
  }
  return (
    <div className="flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/30 px-6 py-10 text-center">
      {phase.kind === 'loading' ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading preview…
        </p>
      ) : (
        <p className="max-w-md text-sm text-muted-foreground">
          This text could not be loaded here. Download it to read it.
        </p>
      )}
    </div>
  );
};
