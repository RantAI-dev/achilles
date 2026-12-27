// ProseMirror NodeViews (image + mermaid codeBlock) and their React portal views.
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { NodeViewConstructor } from '@tiptap/pm/view';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import type { EditorPortal, EditorPortalStore } from './editorPortals';
import { MermaidBlock } from './MermaidBlock';
import type { MarkdownImages } from './types';
import type { MarkdownUploadManager, UploadEntry } from './uploadManager';
import { ViewerImage } from './ViewerImage';

const nodeViewsKey = new PluginKey('markdownEditorNodeViews');

/**
 * NodeViews for `image` (resolved safely via portal) and `codeBlock` (native editable `<pre><code>`
 * with a live debounced Mermaid preview rendered underneath whenever `language === 'mermaid'`).
 */
export function createEditorNodeViewsPlugin(portals: EditorPortalStore): Plugin {
  const imageView: NodeViewConstructor = (initialNode) => {
    const dom = document.createElement('div');
    dom.dataset.editorImage = '';
    dom.contentEditable = 'false';
    let current = initialNode;
    let selected = false;
    const key = portals.add(dom, { kind: 'image', node: current, selected });

    const sync = () => {
      portals.update(key, { kind: 'image', node: current, selected });
    };

    return {
      dom,
      update(next) {
        if (next.type !== current.type) return false;
        if (next !== current) {
          current = next;
          sync();
        }
        return true;
      },
      selectNode() {
        selected = true;
        sync();
      },
      deselectNode() {
        selected = false;
        sync();
      },
      ignoreMutation: () => true,
      destroy() {
        portals.remove(key);
      },
    };
  };

  const codeBlockView: NodeViewConstructor = (initialNode) => {
    const dom = document.createElement('div');
    dom.dataset.editorCodeBlock = '';

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    pre.appendChild(code);
    dom.appendChild(pre);

    const previewHost = document.createElement('div');
    previewHost.dataset.mermaidEditorPreview = '';
    previewHost.contentEditable = 'false';

    let current = initialNode;
    let portalKey: number | null = null;

    const syncMermaid = () => {
      const isMermaid = String(current.attrs.language ?? '').toLowerCase() === 'mermaid';
      if (isMermaid) {
        dom.dataset.language = 'mermaid';
        if (!previewHost.parentNode) {
          dom.appendChild(previewHost);
        }
        const source = current.textContent;
        if (portalKey === null) {
          portalKey = portals.add(previewHost, { kind: 'mermaid', source });
        } else {
          portals.update(portalKey, { kind: 'mermaid', source });
        }
      } else {
        delete dom.dataset.language;
        if (portalKey !== null) {
          portals.remove(portalKey);
          portalKey = null;
        }
        if (previewHost.parentNode) {
          previewHost.remove();
        }
      }
    };

    syncMermaid();

    return {
      dom,
      contentDOM: code,
      update(next) {
        if (next.type !== current.type) return false;
        if (next !== current) {
          current = next;
          syncMermaid();
        }
        return true;
      },
      stopEvent(event) {
        return previewHost.contains(event.target as globalThis.Node);
      },
      ignoreMutation(mutation) {
        return previewHost.contains(mutation.target);
      },
      destroy() {
        if (portalKey !== null) {
          portals.remove(portalKey);
          portalKey = null;
        }
      },
    };
  };

  return new Plugin({
    key: nodeViewsKey,
    props: {
      nodeViews: {
        image: imageView,
        codeBlock: codeBlockView,
      },
    },
  });
}

const MERMAID_DEBOUNCE_MS = 400;

const EditorMermaidPreview: React.FC<{ source: string }> = ({ source }) => {
  const [debounced, setDebounced] = useState(source);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(source), MERMAID_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [source]);

  return (
    <div
      onMouseDown={(event) => event.preventDefault()}
      className="mt-1.5 rounded-md border border-border bg-background"
    >
      <div className="border-b border-border bg-muted/35 px-3 py-1 text-[11px] font-medium text-fg-2">
        Diagram preview
      </div>
      {debounced.trim() ? (
        <MermaidBlock source={debounced} compact />
      ) : (
        <div className="px-3 py-3 text-xs text-fg-3">Type a Mermaid diagram above to see the preview.</div>
      )}
    </div>
  );
};

const UploadPlaceholderCard: React.FC<{
  upload: UploadEntry;
  manager: MarkdownUploadManager;
  disabled: boolean;
}> = ({ upload, manager, disabled }) => {
  const percent = Math.round(upload.progress * 100);
  return (
    <div
      onMouseDown={(event) => event.preventDefault()}
      className="my-2 flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border bg-muted/40 px-3 py-2.5 text-xs whitespace-normal"
    >
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{upload.name}</span>
      {upload.failed ? (
        <>
          <span role="alert" className="text-destructive">
            {upload.error ?? 'Upload failed.'}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            className="h-7 px-2.5"
            onClick={() => manager.retry(upload.id)}
          >
            Retry
          </Button>
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2.5" onClick={() => manager.cancel(upload.id)}>
            Remove
          </Button>
        </>
      ) : (
        <>
          <progress
            aria-label={`Uploading ${upload.name}`}
            max={100}
            value={percent}
            className="h-1.5 w-24 accent-primary"
          />
          <span className="tabular-nums text-fg-2">{percent}%</span>
          <Button type="button" variant="outline" size="sm" className="h-7 px-2.5" onClick={() => manager.cancel(upload.id)}>
            Cancel
          </Button>
        </>
      )}
    </div>
  );
};

interface EditorPortalLayerProps {
  portals: EditorPortalStore;
  uploads: MarkdownUploadManager;
  images?: MarkdownImages;
  disabled?: boolean;
}

export const EditorPortalLayer: React.FC<EditorPortalLayerProps> = ({
  portals,
  uploads,
  images,
  disabled = false,
}) => {
  const entries = useSyncExternalStore(portals.subscribe, portals.snapshot, portals.snapshot);
  const uploadList = useSyncExternalStore(uploads.subscribe, uploads.snapshot, uploads.snapshot);

  const renderEntry = (portal: EditorPortal): React.ReactNode => {
    switch (portal.content.kind) {
      case 'image': {
        const { node, selected } = portal.content;
        const src = String(node.attrs.src ?? '');
        const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : undefined;
        const title = typeof node.attrs.title === 'string' ? node.attrs.title : undefined;
        const width = typeof node.attrs.width === 'number' ? node.attrs.width : null;
        const height = typeof node.attrs.height === 'number' ? node.attrs.height : null;
        return (
          <div
            className={cn(
              'my-2 inline-block max-w-full rounded-md',
              selected && 'ring-2 ring-ring ring-offset-2 ring-offset-background',
            )}
          >
            <ViewerImage src={src} alt={alt} title={title} width={width} height={height} images={images} lightbox={false} />
          </div>
        );
      }
      case 'mermaid':
        return <EditorMermaidPreview source={portal.content.source} />;
      case 'upload': {
        const uploadId = portal.content.id;
        const upload = uploadList.find((item) => item.id === uploadId);
        return upload ? <UploadPlaceholderCard upload={upload} manager={uploads} disabled={disabled} /> : null;
      }
    }
  };

  return (
    <>
      {entries.map((portal) => (
        <React.Fragment key={portal.key}>{createPortal(renderEntry(portal), portal.dom)}</React.Fragment>
      ))}
    </>
  );
};
