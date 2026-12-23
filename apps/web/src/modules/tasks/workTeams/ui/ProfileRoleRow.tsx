import React from 'react';
import type { ContextKey } from '../contract';
import { ContextGlyph } from './WorkTeamBits';

interface ProfileRoleRowProps {
  contextKey: ContextKey;
  contextName: string;
  onOpenRoster: () => void;
  /** The team the role comes from; absent for someone added on their own. */
  team?: { name: string; onOpen: () => void };
  role: string;
  responsibility?: string | null;
}

/** One role in a profile: the product or project first, then the team it comes through and the role held there. */
export const ProfileRoleRow: React.FC<ProfileRoleRowProps> = ({ contextKey, contextName, onOpenRoster, team, role, responsibility }) => (
  <div className="-mx-2 flex items-start gap-2.5 rounded-lg px-2 py-1.5 transition-colors duration-150 hover:bg-hover">
    <ContextGlyph context={{ key: contextKey }} className="mt-0.5" />
    <div className="min-w-0 flex-1">
      <button
        type="button"
        onClick={onOpenRoster}
        aria-label={`Open ${contextName} roster`}
        className="block max-w-full truncate rounded-sm text-left text-sm text-foreground underline-offset-2 hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {contextName}
      </button>
      <p className="flex min-w-0 flex-wrap gap-x-1.5 text-[13px] text-fg-2">
        <span className="break-words">{role}</span>
        <span aria-hidden="true">·</span>
        {team ? (
          <button
            type="button"
            onClick={team.onOpen}
            className="min-w-0 truncate rounded-sm text-left underline-offset-2 hover:text-foreground hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {team.name}
          </button>
        ) : (
          <span>Individual</span>
        )}
      </p>
      {responsibility && <p className="break-words text-[13px] text-fg-2">{responsibility}</p>}
    </div>
  </div>
);

/** The block that holds a person's roles, in the demo and on the server alike. */
export const ProfileRoles: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <section className="mt-5 border-t border-border pt-4" aria-label="Roles across Achilles">
    <h3 className="mb-1.5 text-[13px] font-medium text-foreground">Roles across Achilles</h3>
    {children}
  </section>
);
