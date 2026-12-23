// On the Drive's start, one line for each document with unsent text of an earlier page: a document
// that is gone, or that this person lost, cannot show its own banner.
import React from 'react';
import { EarlierTextNotice, useEarlierText } from '../docs/EarlierText';

export const UnsentTextLines: React.FC<{ userId: string }> = ({ userId }) => {
  const { texts, reread } = useEarlierText(userId);
  const documents = [...new Set(texts.map((text) => text.entry.assetId))];
  return documents.map((assetId) => {
    const own = texts.filter((text) => text.entry.assetId === assetId);
    return (
      <div key={assetId} className="mb-3 overflow-hidden rounded-lg border border-border [&>div]:border-b-0">
        <EarlierTextNotice texts={own} message={() => `Unsaved text from ${own[0].entry.title}`} onDiscarded={reread} />
      </div>
    );
  });
};
