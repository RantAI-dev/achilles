import { ImagePlus } from 'lucide-react';
import React from 'react';
import type { DocPartProps } from '../editor/parts';
import { ToolbarButton, ToolbarTip } from '../ToolbarButton';
import { canAddImage, uploadsOf } from './imageUploads';

export const ImageToolbar: React.FC<DocPartProps> = ({ editor }) => (
  <ToolbarTip label="Image">
    <ToolbarButton
      label="Image"
      icon={ImagePlus}
      aria-disabled={!canAddImage(editor)}
      onClick={() => canAddImage(editor) && uploadsOf(editor)?.choose()}
    />
  </ToolbarTip>
);
