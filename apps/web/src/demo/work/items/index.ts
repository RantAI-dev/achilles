import type { WorkRoutes } from '../state';
import { handleMoveWorkItem, handleReparentWorkItem, handleTransitionWorkItem } from './actions';
import { handleAddChecklistEntry, handleDeleteChecklistEntry, handlePatchChecklistEntry, handlePromoteChecklistEntry } from './checklist';
import { handleCreateComment, handleListComments, handleListHistory, handleReplaceWatchers } from './collab';
import { handleGetWorkItem } from './get';
import { handleDownloadWorkItemImage, handleRegisterWorkItemImage } from './images';
import { handleReplaceWorkItemLinks } from './links';
import { handleListWorkItems } from './list';
import { handleListMentionCandidates } from './mentions';
import { handleBulkEditWorkItems, handleCreateWorkItem, handlePatchWorkItem } from './mutations';
import { handleRankWorkItem } from './rank';
import { handleCreateWorkView, handleDeleteWorkView, handleGetWorkView, handleListWorkViews, handlePatchWorkView } from './views';

export const ITEM_ROUTES: WorkRoutes = [
  ['/v1/work-items', true, { GET: handleListWorkItems, POST: [handleCreateWorkItem, 'json'] }],
  ['/v1/work-items/bulk-edit', true, { POST: [handleBulkEditWorkItems, 'json'] }],
  ['/v1/work-items/:itemId', true, { GET: handleGetWorkItem, PATCH: [handlePatchWorkItem, 'json'] }],
  ['/v1/work-items/:itemId/move', true, { POST: [handleMoveWorkItem, 'json'] }],
  ['/v1/work-items/:itemId/reparent', true, { POST: [handleReparentWorkItem, 'json'] }],
  ['/v1/work-items/:itemId/transition', true, { POST: [handleTransitionWorkItem, 'json'] }],
  ['/v1/work-items/:itemId/links', true, { PUT: [handleReplaceWorkItemLinks, 'json'] }],
  ['/v1/work-items/:itemId/rank', true, { POST: [handleRankWorkItem, 'json'] }],
  ['/v1/work-items/:itemId/mention-candidates', true, { GET: handleListMentionCandidates }],
  ['/v1/work-items/:itemId/images', true, { POST: [handleRegisterWorkItemImage, 'json'] }],
  ['/v1/work-items/:itemId/images/:blobId/download', true, { GET: handleDownloadWorkItemImage }],
  [
    '/v1/work-items/:itemId/comments',
    true,
    { GET: handleListComments, POST: [handleCreateComment, 'json'] },
  ],
  ['/v1/work-items/:itemId/watchers', true, { PUT: [handleReplaceWatchers, 'json'] }],
  ['/v1/work-items/:itemId/history', true, { GET: handleListHistory }],
  ['/v1/work-items/:itemId/checklist', true, { POST: [handleAddChecklistEntry, 'json'] }],
  [
    '/v1/work-items/:itemId/checklist/:entryId',
    true,
    {
      PATCH: [handlePatchChecklistEntry, 'json'],
      DELETE: handleDeleteChecklistEntry,
    },
  ],
  [
    '/v1/work-items/:itemId/checklist/:entryId/promote',
    true,
    { POST: handlePromoteChecklistEntry },
  ],
  ['/v1/work-views', true, { GET: handleListWorkViews, POST: [handleCreateWorkView, 'json'] }],
  [
    '/v1/work-views/:viewId',
    true,
    {
      GET: handleGetWorkView,
      PATCH: [handlePatchWorkView, 'json'],
      DELETE: handleDeleteWorkView,
    },
  ],
];
