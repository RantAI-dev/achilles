// Who else is in the document: their faces in the bar, and a list that goes to their carets.
import type { Editor } from '@tiptap/core';
import React, { useState, useSyncExternalStore } from 'react';
import { Button } from '../../../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../../../components/ui/popover';
import { UserAvatar } from '../../../../components/ui/UserAvatar';
import type { DocRole } from '../../../../lib/docSync/types';
import { getInitials } from '../../../../lib/initials';
import type { UserProfile } from '../../../../types/achilles';
import type { DocPartProps } from '../editor/parts';
import { personTone, scrollToCaret } from './decorations';
import { peersOf, type Peer } from './peers';

const ROLE_WORDS: Record<DocRole, string> = { editor: 'Editing', commenter: 'Commenting', viewer: 'Viewing' };
const RANK: Record<DocRole, number> = { viewer: 0, commenter: 1, editor: 2 };
const FACES = 3;

interface Person {
  userId: string;
  name: string;
  role: DocRole;
  /** The caret that moved last, of all their tabs. */
  caret: Peer | null;
  heard: number;
}

/** One entry per other person, however many tabs they have. */
function peopleOf(peers: readonly Peer[], me: string): Person[] {
  const people = new Map<string, Person>();
  for (const peer of peers) {
    const { userId, name, role } = peer;
    if (userId === me) continue;
    const person = people.get(userId) ?? { userId, name, role, caret: null, heard: 0 };
    // A rename reaches each tab only with the next thing it says, so the latest has the newest name.
    if (peer.heard > person.heard) Object.assign(person, { name, heard: peer.heard });
    if (RANK[role] > RANK[person.role]) person.role = role;
    if (peer.cursor && (!person.caret || peer.moved > person.caret.moved)) person.caret = peer;
    people.set(userId, person);
  }
  return [...people.values()];
}

const Face: React.FC<{ person: Person; className?: string }> = ({ person, className }) => (
  <span aria-hidden="true" className="inline-flex">
    <UserAvatar
      size="xs"
      className={className}
      // Only what the envelope says: the colour is the one of their caret.
      user={
        {
          id: person.userId,
          name: person.name,
          initials: getInitials(person.name),
          role: ROLE_WORDS[person.role],
          avatarColor: `${personTone(person.userId)} bg-[var(--ce-bg)] text-[var(--ce-text)]!`,
          status: 'available',
        } as UserProfile
      }
    />
  </span>
);

const Row: React.FC<{ person: Person }> = ({ person }) => (
  <>
    <Face person={person} />
    <span className="min-w-0 flex-1 truncate">{person.name}</span>{' '}
    <span className="text-xs text-muted-foreground">{ROLE_WORDS[person.role]}</span>
  </>
);

const ROW = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm';

const People: React.FC<{ people: Person[]; editor: Editor }> = ({ people, editor }) => {
  const [open, setOpen] = useState(false);
  const more = people.length - FACES;
  const label = people.length === 1 ? '1 other person is here' : `${people.length} other people are here`;
  const go = (peer: Peer) => {
    setOpen(false);
    scrollToCaret(editor.view, peer);
  };
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="ghost" size="sm" className="h-7 gap-1 px-1.5" aria-label={label} />}>
        <span className="flex -space-x-1">
          {people.slice(0, FACES).map((person) => (
            <Face key={person.userId} person={person} className="rounded-full ring-2 ring-background" />
          ))}
        </span>
        {more > 0 && <span className="text-xs text-muted-foreground">+{more}</span>}
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" aria-label="People here" className="w-64 p-1">
        <ul aria-label="People here" className="max-h-72 overflow-y-auto">
          {people.map((person) => (
            <li key={person.userId}>
              {person.caret ? (
                <button
                  type="button"
                  className={`${ROW} outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring`}
                  onClick={() => go(person.caret!)}
                >
                  <Row person={person} />
                </button>
              ) : (
                <div className={ROW}>
                  <Row person={person} />
                </div>
              )}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </PopoverRoot>
  );
};

export const PeopleHere: React.FC<DocPartProps> = ({ session, me, editor }) => {
  const peers = peersOf(session);
  const people = peopleOf(useSyncExternalStore(peers.subscribe, peers.list), me.id);
  return people.length > 0 ? <People people={people} editor={editor} /> : null;
};
