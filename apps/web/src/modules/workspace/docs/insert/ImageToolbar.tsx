import { ImagePlus } from 'lucide-react';
import React from 'react';
import type { DocPartProps } from '../editor/parts';
import { ToolbarButton, ToolbarTip } from '../ToolbarButton';
import { uploadsOf } from './imageUploads';

export const ImageToolbar: React.FC<DocPartProps> = ({ editor }) => (
  <ToolbarTip label="Image">
    <ToolbarButton
      label="Image"
      icon={ImagePlus}
      aria-disabled={!editor.isEditable}
      onClick={() => editor.isEditable && uploadsOf(editor)?.choose()}
    />
  </ToolbarTip>
);
