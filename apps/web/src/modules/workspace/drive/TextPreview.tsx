import React, { useEffect, useRef, useState } from 'react';
import { formatMutationError } from '../../../api/errors';
import { useRuntime } from '../../../api/RuntimeProvider';
import { isShareLinkEndError, type MintFileDownload } from './useAssetDownload';

interface TextPreviewProps {
  mint: MintFileDownload;
  /** Tells the file view the link ended, with the error registry's wording for the refusal. */
  onLinkEnd: (message: string) => void;
}

type TextPhase =
  | { kind: 'loading' }
  | { kind: 'ready'; text: string }
  | { kind: 'failed' };

/**
 * Plain text rendered as escaped text: the attachment bytes are fetched with an abort signal
 * (aborted on unmount or file change), decoded as UTF-8, and shown in a pre. Never HTML.
 */
export const TextPreview: React.FC<TextPreviewProps> = ({ mint, onLinkEnd }) => {
  const external = useRuntime().router.external('workspace');
  // The router hands back a fresh fetch function each render; the refs keep the fetch
  // below keyed to the file (mint), not to that identity.
  const externalRef = useRef(external);
  externalRef.current = external;
  const onLinkEndRef = useRef(onLinkEnd);
  onLinkEndRef.current = onLinkEnd;
  const [phase, setPhase] = useState<TextPhase>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    setPhase({ kind: 'loading' });
    void (async () => {
      try {
        const target = await mint('attachment', controller.signal);
        if (controller.signal.aborted) return;
        const res = await externalRef.current(target.url, { signal: controller.signal });
        if (!res.ok) throw new Error('download refused');
        const bytes = await res.arrayBuffer();
        if (controller.signal.aborted) return;
        setPhase({ kind: 'ready', text: new TextDecoder('utf-8').decode(bytes) });
      } catch (err) {
        if (controller.signal.aborted) return;
        if (isShareLinkEndError(err)) {
          onLinkEndRef.current(formatMutationError(err));
        } else {
          setPhase({ kind: 'failed' });
        }
      }
    })();
    return () => controller.abort();
  }, [mint]);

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
