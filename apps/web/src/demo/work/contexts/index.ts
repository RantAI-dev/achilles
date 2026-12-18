import type { WorkRoutes } from '../state';
import {
  handleCreateProject,
  handleCreateProduct,
  handleGetProject,
  handleGetProduct,
  handleListProjects,
  handleListProducts,
} from './handlers-contexts';
import {
  handleListProductLinks,
  handleReplaceProductLinks,
} from './handlers-product-links';
import { handlePatchProduct, handlePatchProject } from './edits';
import {
  handleLinkProductTeam,
  handleLinkProjectTeam,
  handleListProductTeams,
  handleListProjectTeams,
  handleUnlinkProductTeam,
  handleUnlinkProjectTeam,
  handleUpdateProductTeam,
  handleUpdateProjectTeam,
} from './handlers-links';
import {
  handleAddProductContributor,
  handleAddProjectContributor,
  handleListProductContributors,
  handleListProjectContributors,
  handleRemoveProductContributor,
  handleRemoveProjectContributor,
  handleUpdateProductContributor,
  handleUpdateProjectContributor,
} from './handlers-contributors';
import {
  handleGetTeamSettings,
  handleListPersonRoles,
  handleListTeamContexts,
  handleListWorkTeams,
  handlePinWorkTeam,
  handleUnpinWorkTeam,
  handleUpdateTeamSettings,
} from './handlers-queries';
import { handleCreateWorkTeam } from './handlers-create-team';

/** `/v1` Work context and team roster routes for the in-process demo transport. */
export const CONTEXT_ROUTES: WorkRoutes = [
  ['/v1/projects', true, { GET: handleListProjects, POST: [handleCreateProject, 'json'] }],
  [
    '/v1/projects/:projectId',
    true,
    { GET: handleGetProject, PATCH: [handlePatchProject, 'json'] },
  ],
  [
    '/v1/projects/:projectId/product-links',
    true,
    {
      GET: handleListProductLinks,
      PUT: [handleReplaceProductLinks, 'json'],
    },
  ],
  ['/v1/products', true, { GET: handleListProducts, POST: [handleCreateProduct, 'json'] }],
  [
    '/v1/products/:productId',
    true,
    { GET: handleGetProduct, PATCH: [handlePatchProduct, 'json'] },
  ],
  [
    '/v1/projects/:projectId/teams',
    true,
    { GET: handleListProjectTeams, POST: [handleLinkProjectTeam, 'json'] },
  ],
  [
    '/v1/projects/:projectId/teams/:teamId',
    true,
    {
      PATCH: [handleUpdateProjectTeam, 'json'],
      DELETE: handleUnlinkProjectTeam,
    },
  ],
  [
    '/v1/products/:productId/teams',
    true,
    { GET: handleListProductTeams, POST: [handleLinkProductTeam, 'json'] },
  ],
  [
    '/v1/products/:productId/teams/:teamId',
    true,
    {
      PATCH: [handleUpdateProductTeam, 'json'],
      DELETE: handleUnlinkProductTeam,
    },
  ],
  [
    '/v1/projects/:projectId/contributors',
    true,
    { GET: handleListProjectContributors, POST: [handleAddProjectContributor, 'json'] },
  ],
  [
    '/v1/projects/:projectId/contributors/:userId',
    true,
    {
      PATCH: [handleUpdateProjectContributor, 'json'],
      DELETE: handleRemoveProjectContributor,
    },
  ],
  [
    '/v1/products/:productId/contributors',
    true,
    { GET: handleListProductContributors, POST: [handleAddProductContributor, 'json'] },
  ],
  [
    '/v1/products/:productId/contributors/:userId',
    true,
    {
      PATCH: [handleUpdateProductContributor, 'json'],
      DELETE: handleRemoveProductContributor,
    },
  ],
  ['/v1/work-teams', true, { GET: handleListWorkTeams, POST: [handleCreateWorkTeam, 'json'] }],
  ['/v1/work-teams/:teamId/contexts', true, { GET: handleListTeamContexts }],
  [
    '/v1/work-teams/:teamId/settings',
    true,
    { GET: handleGetTeamSettings, PATCH: [handleUpdateTeamSettings, 'json'] },
  ],
  ['/v1/work-people/:userId/roles', true, { GET: handleListPersonRoles }],
  [
    '/v1/me/work-team-pins/:teamId',
    true,
    { PUT: handlePinWorkTeam, DELETE: handleUnpinWorkTeam },
  ],
];
