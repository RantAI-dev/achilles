import React from 'react';
import type { WorkProduct } from '../../../api/clients/work/contexts';
import { NewProductDialog } from './contexts/NewProductDialog';
import { NewProjectDialog } from './contexts/PortfolioDialogs';
import { useServerNavigation } from './navigation';

/** Creates a product or project on the server from anywhere, then opens it. */
export const ServerCreateContext: React.FC<{
  kind: 'product' | 'project';
  products: WorkProduct[];
  onClose: () => void;
}> = ({ kind, products, onClose }) => {
  const { open } = useServerNavigation();
  const onOpenChange = (next: boolean) => {
    if (!next) onClose();
  };
  return kind === 'product' ? (
    <NewProductDialog open onOpenChange={onOpenChange} onCreated={({ id }) => open({ kind: 'product', id, tab: 'overview' })} />
  ) : (
    <NewProjectDialog
      open
      onOpenChange={onOpenChange}
      products={products}
      onCreated={({ id }) => open({ kind: 'project', id, tab: 'overview' })}
    />
  );
};
