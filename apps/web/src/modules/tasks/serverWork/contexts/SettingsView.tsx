import React from 'react';
import type { ServerContextsProps } from '../contract';
import { ProductSettings } from './ProductSettings';
import { ProjectSettings } from './ProjectSettings';
import { ErrorState } from './shared';

export const SettingsView: React.FC<ServerContextsProps> = ({ product, project }) => {
  if (product) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ProductSettings key={product.id} product={product} />
      </div>
    );
  }
  if (project) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ProjectSettings key={project.id} project={project} />
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 md:px-6">
      <ErrorState
        denied
        message="This settings view needs a visible product or project. Open one from the portfolio or picker."
      />
    </div>
  );
};
