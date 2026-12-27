// Thin wrapper around the public lazy MarkdownEditor + near-limit character notice.
import React from 'react';
import { MarkdownEditor } from '../../../components/markdown';
import type { MarkdownEditorProps } from '../../../components/markdown';

export const WorkMarkdownEditor: React.FC<MarkdownEditorProps> = (props) => (
  <MarkdownEditor {...props} />
);

/** Shows a clear remaining-character message when approaching the limit (within 10%). */
export const DescriptionCharNotice: React.FC<{ length: number; maxLength: number }> = ({
  length,
  maxLength,
}) => {
  const remaining = maxLength - length;
  const nearThreshold = Math.min(2000, Math.floor(maxLength * 0.1));
  if (remaining < 0 || remaining > nearThreshold) return null;
  return (
    <p role="status" aria-live="polite" className="text-right text-xs tabular-nums text-fg-2">
      {remaining.toLocaleString()} {remaining === 1 ? 'character' : 'characters'} remaining (
      {length.toLocaleString()} / {maxLength.toLocaleString()})
    </p>
  );
};
