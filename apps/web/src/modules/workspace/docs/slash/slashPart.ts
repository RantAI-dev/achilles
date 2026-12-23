import type { DocPart } from '../editor/parts';
import { SlashOverlay } from './SlashOverlay';
import { slashSuggest } from './slashSuggest';

export const slashPart: DocPart = {
  name: 'doc-slash',
  extensions: () => [slashSuggest.extension],
  Overlay: SlashOverlay,
};
