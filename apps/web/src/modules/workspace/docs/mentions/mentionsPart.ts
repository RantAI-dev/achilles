import type { DocPart } from '../editor/parts';
import { MentionsOverlay } from './MentionsOverlay';
import { mentionSuggest } from './mentionSuggest';

export const mentionsPart: DocPart = {
  name: 'doc-mentions',
  extensions: () => [mentionSuggest.extension],
  Overlay: MentionsOverlay,
};
