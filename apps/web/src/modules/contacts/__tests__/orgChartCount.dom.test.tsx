import { describe, expect, it } from 'bun:test';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mountDirectory } from './directoryHarness';

const AT = '2026-11-11T08:30:00.000Z';
const PARENT = '0193b2c4-0000-7000-8000-0000000000d1';
const CHILD = '0193b2c4-0000-7000-8000-0000000000d2';

function person(id: string, displayName: string, departmentId: string) {
  return {
    id,
    displayName,
    email: `${displayName.toLowerCase()}@example.test`,
    jobTitle: 'Engineer',
    role: 'member',
    teamIds: [],
    departmentId,
    managerId: null,
    timeZone: null,
    workingHours: null,
  };
}

// Parent has two people of its own and one in its child department. Its server member count also
// includes an invited member, whom the directory does not list. The cards are the truth.
const DEPARTMENTS = [
  { id: PARENT, name: 'Parent Unit', parentId: null, headId: null, memberCount: 3, createdAt: AT, updatedAt: AT },
  { id: CHILD, name: 'Child Team', parentId: PARENT, headId: null, memberCount: 1, createdAt: AT, updatedAt: AT },
];
const DIRECTORY = [
  person('0193b2c4-0000-7000-8000-0000000000e1', 'Ada Direct', PARENT),
  person('0193b2c4-0000-7000-8000-0000000000e2', 'Ben Direct', PARENT),
  person('0193b2c4-0000-7000-8000-0000000000e3', 'Cy Nested', CHILD),
];

function nodeButton(name: string): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('button[aria-pressed]')).find((b) =>
    b.textContent?.includes(name)
  );
  if (!found) throw new Error(`no org chart node named ${name}`);
  return found;
}

describe('org chart people count', () => {
  it('shows a parent with no direct members as its sub-team total, with those cards listed', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: PARENT,
      routes: {
        'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({ data: [DIRECTORY[2], person('0193b2c4-0000-7000-8000-0000000000e4', 'Dee Nested', CHILD)], nextCursor: null }),
      },
    });
    expect(await screen.findByText('Cy Nested')).toBeTruthy();

    // Parent has nobody of its own; both people live in Child Team, and both nodes say so.
    expect(within(nodeButton('Parent Unit')).getByText('2 people')).toBeTruthy();
    expect(within(nodeButton('Child Team')).getByText('2 people')).toBeTruthy();
    expect(screen.getByText('Dee Nested')).toBeTruthy();
    expect(screen.queryByText(/No one is in this department yet/)).toBeNull();

    // Selecting the sub-team lists the same two cards.
    await userEvent.click(nodeButton('Child Team'));
    expect(await screen.findByText('Cy Nested')).toBeTruthy();
    expect(screen.getByText('Dee Nested')).toBeTruthy();
  });

  it('counts the people the cards list, not the sub-team or invited members the card list leaves out', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: PARENT,
      routes: {
        'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
        'GET /v1/contacts/directory?limit=200': () => Response.json({ data: DIRECTORY, nextCursor: null }),
      },
    });
    expect(await screen.findByText('Ada Direct')).toBeTruthy();

    // The parent node counts its own two plus the child's one, and the card list shows all three.
    expect(within(nodeButton('Parent Unit')).getByText('3 people')).toBeTruthy();
    expect(within(nodeButton('Child Team')).getByText('1 person')).toBeTruthy();
    expect(screen.getByText('Cy Nested')).toBeTruthy();
    expect(screen.getByText('Ben Direct')).toBeTruthy();
  });
});
