import { describe, expect, it } from 'bun:test';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectAbsent } from '../../../test/expectAbsent';
import { chartNode as nodeButton, mountDirectory } from './directoryHarness';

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

describe('org chart people count', () => {
  it('shows a parent with no direct members as its sub-team total, and lists those people', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: PARENT,
      chart: true,
      routes: {
        'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
        'GET /v1/contacts/directory?limit=200': () =>
          Response.json({ data: [DIRECTORY[2], person('0193b2c4-0000-7000-8000-0000000000e4', 'Dee Nested', CHILD)], nextCursor: null }),
      },
    });
    await screen.findByRole('button', { name: /Parent Unit.*people/ });

    // Parent has nobody of its own; both people live in Child Team, and both nodes say so.
    expect(within(nodeButton('Parent Unit')).getByText('2 people')).toBeTruthy();
    expect(within(nodeButton('Child Team')).getByText('2 people')).toBeTruthy();

    // Choosing the parent lists both, not an empty department.
    await userEvent.click(nodeButton('Parent Unit'));
    expect(await screen.findByText('Cy Nested')).toBeTruthy();
    expect(screen.getByText('Dee Nested')).toBeTruthy();
    expectAbsent(screen.queryByText(/No one is in this department yet/));
  });

  it('counts the people the list shows, not the invited members it leaves out', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: PARENT,
      chart: true,
      routes: {
        'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
        'GET /v1/contacts/directory?limit=200': () => Response.json({ data: DIRECTORY, nextCursor: null }),
      },
    });
    await screen.findByRole('button', { name: /Parent Unit.*people/ });

    // The parent node counts its own two plus the child's one, and choosing it lists all three.
    expect(within(nodeButton('Parent Unit')).getByText('3 people')).toBeTruthy();
    expect(within(nodeButton('Child Team')).getByText('1 person')).toBeTruthy();
    await userEvent.click(nodeButton('Parent Unit'));
    expect(await screen.findByText('Cy Nested')).toBeTruthy();
    expect(screen.getByText('Ben Direct')).toBeTruthy();
    expect(screen.getByText('Ada Direct')).toBeTruthy();
  });
});
