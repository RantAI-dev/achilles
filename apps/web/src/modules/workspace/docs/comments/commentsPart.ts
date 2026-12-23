import type { DocPart } from '../editor/parts';
import { commentMarks } from './commentMarks';
import { CommentsOverlay } from './CommentsOverlay';
import { CommentsRail } from './CommentsRail';
import { commentsStore } from './commentsStore';

export const commentsPart: DocPart = {
  name: 'doc-comments',
  extensions: ({ session }) => commentMarks(commentsStore(session)),
  Overlay: CommentsOverlay,
  Rail: CommentsRail,
};
