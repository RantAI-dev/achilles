// The screen of one shared document. A lazy chunk: the editor and yjs load with it.
import React from 'react';
import { ScreenMenu } from './ScreenMenu';

export interface DocScreenProps {
  assetId: string;
  title: string;
}

const DocScreen: React.FC<DocScreenProps> = () => (
  <div className="flex min-h-0 flex-1 flex-col" data-doc-screen="">
    <div className="flex shrink-0 justify-end border-b border-border px-3 py-1">
      <ScreenMenu />
    </div>
  </div>
);

export default DocScreen;
