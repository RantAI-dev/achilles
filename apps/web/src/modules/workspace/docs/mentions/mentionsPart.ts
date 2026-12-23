import type { DocPart } from '../editor/parts';
import { MentionsOverlay } from './MentionsOverlay';
import { MentionSuggest } from './mentionSuggest';

export const mentionsPart: DocPart = {
  name: 'doc-mentions',
  extensions: () => [MentionSuggest],
  Overlay: MentionsOverlay,
};
