import type { WorkRoutes } from '../state';
import { handleCreateWorkApprovalRequest, handleListWorkApprovalRequests } from './approvals';
import {
  handleCreateRequest,
  handleCreateWorkRequest,
  handleGetRequest,
  handleGetWorkRequest,
  handleListRequests,
  handleListWorkRequests,
} from './requests';
import {
  handleDecideRequest,
  handleDecideWorkRequest,
} from './requestDecisions';
import {
  handleFulfillRequest,
  handleResolveRequest,
  handleResubmitRequest,
} from './requestFulfillment';
import {
  handleCreateMilestone,
  handleGetControls,
  handleListMilestones,
  handleListTargetChanges,
  handleRecordTargetChange,
  handleUpdateMilestone,
} from './controls';
import {
  handleGetBudget,
  handleRecordBudgetPayment,
  handleUpsertBudget,
} from './budget';
import {
  handleListFinanceAccess,
  handleRevokeFinanceAccess,
  handleUpsertFinanceAccess,
} from './financeAccess';
import {
  handleCreateRisk,
  handleListRisks,
  handleUpdateRisk,
} from './risks';
import {
  handleArchiveProject,
  handleDecideHandover,
  handleListHandovers,
  handleReopenProject,
  handleRestoreProject,
  handleSubmitHandover,
} from './handovers';
import {
  handleCreateSprint,
  handleFinishSprint,
  handleGetSprint,
  handleListSprints,
  handleReplaceSprintItems,
  handleStartSprint,
} from './sprints';

export const DELIVERY_ROUTES: WorkRoutes = [
  ['/v1/work-requests', true, { GET: handleListWorkRequests, POST: [handleCreateWorkRequest, 'json'] }],
  ['/v1/work-requests/:requestId', true, { GET: handleGetWorkRequest }],
  ['/v1/work-requests/:requestId/decide', true, { POST: [handleDecideWorkRequest, 'json'] }],
  [
    '/v1/work-items/:itemId/approval-requests',
    true,
    { GET: handleListWorkApprovalRequests, POST: [handleCreateWorkApprovalRequest, 'json'] },
  ],
  ['/v1/requests', true, { GET: handleListRequests, POST: [handleCreateRequest, 'json'] }],
  ['/v1/requests/:requestId', true, { GET: handleGetRequest }],
  ['/v1/requests/:requestId/decisions', true, { POST: [handleDecideRequest, 'json'] }],
  ['/v1/requests/:requestId/resubmit', true, { POST: [handleResubmitRequest, 'json'] }],
  ['/v1/requests/:requestId/fulfill', true, { POST: [handleFulfillRequest, 'json'] }],
  ['/v1/requests/:requestId/resolve', true, { POST: [handleResolveRequest, 'json'] }],
  ['/v1/projects/:projectId/controls', true, { GET: handleGetControls }],
  [
    '/v1/projects/:projectId/milestones',
    true,
    { GET: handleListMilestones, POST: [handleCreateMilestone, 'json'] },
  ],
  [
    '/v1/projects/:projectId/milestones/:milestoneId',
    true,
    { PATCH: [handleUpdateMilestone, 'json'] },
  ],
  [
    '/v1/projects/:projectId/target-changes',
    true,
    { GET: handleListTargetChanges, POST: [handleRecordTargetChange, 'json'] },
  ],
  ['/v1/projects/:projectId/budget', true, { GET: handleGetBudget, PUT: [handleUpsertBudget, 'json'] }],
  ['/v1/projects/:projectId/budget/payments', true, { POST: [handleRecordBudgetPayment, 'json'] }],
  ['/v1/projects/:projectId/finance-access', true, { GET: handleListFinanceAccess }],
  [
    '/v1/projects/:projectId/finance-access/:userId',
    true,
    {
      PUT: [handleUpsertFinanceAccess, 'json'],
      DELETE: handleRevokeFinanceAccess,
    },
  ],
  ['/v1/projects/:projectId/risks', true, { GET: handleListRisks, POST: [handleCreateRisk, 'json'] }],
  ['/v1/projects/:projectId/risks/:riskId', true, { PATCH: [handleUpdateRisk, 'json'] }],
  [
    '/v1/projects/:projectId/handovers',
    true,
    { GET: handleListHandovers, POST: [handleSubmitHandover, 'json'] },
  ],
  ['/v1/handovers/:handoverId/decide', true, { POST: [handleDecideHandover, 'json'] }],
  ['/v1/projects/:projectId/archive', true, { POST: [handleArchiveProject, 'json'] }],
  ['/v1/projects/:projectId/restore', true, { POST: [handleRestoreProject, 'json'] }],
  ['/v1/projects/:projectId/reopen', true, { POST: [handleReopenProject, 'json'] }],
  [
    '/v1/projects/:projectId/sprints',
    true,
    { GET: handleListSprints, POST: [handleCreateSprint, 'json'] },
  ],
  ['/v1/sprints/:sprintId', true, { GET: handleGetSprint }],
  ['/v1/sprints/:sprintId/items', true, { PUT: [handleReplaceSprintItems, 'json'] }],
  ['/v1/sprints/:sprintId/start', true, { POST: [handleStartSprint, 'json'] }],
  ['/v1/sprints/:sprintId/finish', true, { POST: [handleFinishSprint, 'json'] }],
];
