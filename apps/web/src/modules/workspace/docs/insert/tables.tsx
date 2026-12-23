// Tables in a shared document.
import { Extension } from '@tiptap/core';
import { Table } from 'lucide-react';
import React from 'react';
import type { DocPart, DocPartProps } from '../editor/parts';
import { ToolbarButton, ToolbarTip } from '../ToolbarButton';
import { addTable } from './tableActions';
import { TableMenu } from './TableMenu';
import { tablePlugin } from './tablePlugin';

const TableToolbar: React.FC<DocPartProps> = ({ editor }) => (
  <ToolbarTip label="Table">
    <ToolbarButton
      label="Table"
      icon={Table}
      aria-disabled={!editor.isEditable}
      onClick={() => addTable(editor)}
    />
  </ToolbarTip>
);

export const tablesPart: DocPart = {
  name: 'tables',
  extensions: () => [
    Extension.create({
      name: 'docTables',
      addProseMirrorPlugins() {
        return [tablePlugin(this.editor)];
      },
    }),
  ],
  Toolbar: TableToolbar,
  Overlay: TableMenu,
  slashItems: [
    { id: 'table', label: 'Table', keywords: ['grid', 'rows', 'columns'], icon: Table, group: 'insert', run: addTable },
  ],
};
