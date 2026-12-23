// What React draws into the text for the images part.
import React, { useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { DocPartProps } from '../editor/parts';
import { DocImageView } from './DocImageView';
import { portalsOf } from './portals';

export const ImageOverlay: React.FC<DocPartProps> = ({ editor, assetId }) => {
  const store = portalsOf(editor);
  const portals = useSyncExternalStore(store.subscribe, store.snapshot);
  return portals.map(({ key, dom, content }) => {
    if (content.kind !== 'image') return null;
    const { src, alt, title, width, height } = content.node.attrs;
    return createPortal(
      <DocImageView
        assetId={assetId}
        src={src}
        alt={alt}
        title={title}
        width={width}
        height={height}
        selected={content.selected}
      />,
      dom,
      String(key),
    );
  });
};
