// A text field in which `@` offers the people who can read the document comment.
import React, { useState } from 'react';
import { useMentionCandidates } from '../../../../api/queries/useMentionCandidates';
import { SharedMentionTextarea } from '../../../../components/mentions/MentionTextarea';

export interface MentionTextareaProps extends Omit<React.ComponentPropsWithoutRef<'textarea'>, 'onChange' | 'value'> {
  assetId: string;
  value: string;
  /** `picked` comes with the text a chosen name made. */
  onText: (text: string, picked?: { id: string; displayName: string }) => void;
}

export const MentionTextarea: React.FC<MentionTextareaProps> = ({ assetId, value, onText, ...rest }) => {
  const [query, setQuery] = useState<string | null>(null);
  const { people, loading } = useMentionCandidates(assetId, 'comments', query);
  return (
    <SharedMentionTextarea
      {...rest}
      value={value}
      people={people}
      loading={loading}
      onQueryChange={setQuery}
      onText={onText}
    />
  );
};
