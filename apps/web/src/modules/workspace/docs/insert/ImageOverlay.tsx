// What React draws into the text for the images part, and the uploads of this editor.
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { useAccess } from '../../../../api/AccessProvider';
import { useFeatureTransport, useRuntime } from '../../../../api/RuntimeProvider';
import type { DocPartProps } from '../editor/parts';
import { DocImageView } from './DocImageView';
import { ImageMenu } from './ImageMenu';
import { createUploads, IMAGE_TYPES, type ImageUploads } from './imageUploads';
import { portalsOf } from './portals';
import { UploadPlaceholder } from './UploadPlaceholder';
import { ySyncPluginKey } from '@tiptap/y-tiptap';

const noUploads: readonly never[] = [];
const noSubscribe = () => () => {};

/** The uploads live as long as the editor: a new document or another page ends them. */
function useImageUploads({ editor, assetId, session }: DocPartProps): ImageUploads | null {
  const transport = useFeatureTransport('workspace');
  const external = useRuntime().router.external('workspace');
  const { uploadLimits } = useAccess();
  const latest = useRef({ transport, external, uploadLimits });
  latest.current = { transport, external, uploadLimits };
  const [uploads, setUploads] = useState<ImageUploads | null>(null);

  useEffect(() => {
    const shown = ySyncPluginKey.getState(editor.state)?.doc;
    const isCurrent = () => session.getSnapshot().doc === shown;
    const next = createUploads({
      editor,
      assetId,
      transport: latest.current.transport,
      external: latest.current.external,
      limits: () => latest.current.uploadLimits,
      say: (message) => void toast.error(message),
      isCurrent,
    });
    const unfollow = session.subscribe(() => {
      if (!isCurrent()) next.cancelAll(true);
    });
    const leave = () => next.cancelAll(false);
    window.addEventListener('pagehide', leave);
    setUploads(next);
    return () => {
      unfollow();
      window.removeEventListener('pagehide', leave);
      next.cancelAll(!isCurrent());
    };
  }, [editor, assetId, session]);

  return uploads;
}

export const ImageOverlay: React.FC<DocPartProps> = (props) => {
  const { editor, assetId } = props;
  const store = portalsOf(editor);
  const portals = useSyncExternalStore(store.subscribe, store.snapshot);
  const uploads = useImageUploads(props);
  const running = useSyncExternalStore(uploads?.subscribe ?? noSubscribe, uploads?.snapshot ?? (() => noUploads));
  const picker = useRef<HTMLInputElement>(null);
  if (uploads) uploads.choose = () => picker.current?.click();

  return (
    <>
      <input
        ref={picker}
        data-image-input=""
        type="file"
        accept={IMAGE_TYPES.join(',')}
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          // The same file can be chosen again.
          event.target.value = '';
          uploads?.add(files, editor.state.selection.head);
        }}
      />
      {portals.map(({ key, dom, content }) => {
        if (content.kind === 'upload') {
          const upload = running.find((item) => item.id === content.id);
          return upload && createPortal(<UploadPlaceholder upload={upload} uploads={uploads!} />, dom, String(key));
        }
        const { src, alt, title, width, height } = content.node.attrs;
        return createPortal(
          <div className="relative">
            <DocImageView
              assetId={assetId}
              src={src}
              alt={alt}
              title={title}
              width={width}
              height={height}
              selected={content.selected}
            />
            {content.selected && <ImageMenu editor={editor} getPos={content.getPos} />}
          </div>,
          dom,
          String(key),
        );
      })}
    </>
  );
};
