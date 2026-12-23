// The carets of other people and who is here, as a part of the document editor.
import type { DocPart } from '../editor/parts';
import { caretsExtension } from './extension';
import { PeopleHere } from './PeopleHere';

export const caretsPart: DocPart = {
  name: 'carets',
  extensions: ({ session }) => [caretsExtension(session)],
  Header: PeopleHere,
};
