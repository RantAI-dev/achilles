import React from 'react';
import { Layers } from 'lucide-react';

/** Shown in the main shell area when no workspace module is accessible to the user. */
export const EmptyWorkspaceState: React.FC = () => (
  <div className="h-full w-full flex items-center justify-center bg-muted/25 p-6">
    <div className="max-w-sm rounded-xl border border-border bg-card p-6 text-center space-y-3 shadow-2xs">
      <div className="mx-auto h-10 w-10 rounded-full border border-border bg-muted/60 text-muted-foreground flex items-center justify-center">
        <Layers className="h-4 w-4" />
      </div>
      <div className="space-y-1">
        <h1 className="text-base font-semibold text-foreground">
          Nothing is available here yet.
        </h1>
        <p className="text-xs text-muted-foreground leading-relaxed">
          An organization admin enables modules on the server.
        </p>
      </div>
    </div>
  </div>
);
