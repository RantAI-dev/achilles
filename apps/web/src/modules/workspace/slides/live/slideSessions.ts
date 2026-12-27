// How every session of a deck is opened: it offers the unsaved words of notes, boxes and cells. A
// session keeps the reader of whoever opened it first, so the screen and the own restore both take
// theirs from here. It loads yjs.
import type { DocOpenOptions } from '../../../../lib/docSync/types';
import { unsavedSlideText } from '../model/touched';

export const slideOpenOptions: DocOpenOptions = { touched: unsavedSlideText };
