import { describe, expect, it } from 'bun:test';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mountDirectory } from './directoryHarness';

const AT = '2026-11-11T08:30:00.000Z';
const PARENT = '0193b2c4-0000-7000-8000-0000000000d1';
const CHILD = '0193b2c4-0000-7000-8000-0000000000d2';
const INVITED_ONLY = '0193b2c4-0000-7000-8000-0000000000d3';

function person(id: string, displayName: string, departmentId: string) {
  return {
    id,
    displayName,
    email: `${displayName.toLowerCase().replace(' ', '.')}@example.test`,
    jobTitle: 'Engineer',
    role: 'member',
    teamIds: [],
    departmentId,
    managerId: null,
    timeZone: null,
    workingHours: null,
  };
}

// The server memberCount includes invited members, who are absent from the directory. The directory
// entries, and so the chart and the cards, count only the active members listed below.
const DEPARTMENTS = [
  { id: PARENT, name: 'Parent Unit', parentId: null, headId: null, memberCount: 5, createdAt: AT, updatedAt: AT },
  { id: CHILD, name: 'Child Team', parentId: PARENT, headId: null, memberCount: 2, createdAt: AT, updatedAt: AT },
  { id: INVITED_ONLY, name: 'Invited Only', parentId: null, headId: null, memberCount: 2, createdAt: AT, updatedAt: AT },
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

/** The sidebar department row: a button without aria-pressed whose name span matches. */
function sidebarCount(name: string): number {
  const row = Array.from(document.querySelectorAll<HTMLButtonElement>('button:not([aria-pressed])')).find((b) =>
    Array.from(b.querySelectorAll('span')).some((s) => s.textContent === name)
  );
  if (!row?.lastElementChild) throw new Error(`no sidebar department row named ${name}`);
  return Number(row.lastElementChild.textContent);
}

function chartCount(name: string): number {
  const match = /(\d+) (?:people|person)\b/.exec(nodeButton(name).textContent ?? '');
  if (!match) throw new Error(`no people count on chart node ${name}`);
  return Number(match[1]);
}

/** Member cards under the chart: each is a row directly inside the list's divide-y container. */
function listedCards(): number {
  return document.querySelectorAll('.divide-y > .px-4').length;
}

const routes = {
  'GET /v1/departments?limit=200': () => Response.json({ data: DEPARTMENTS, nextCursor: null }),
  'GET /v1/contacts/directory?limit=200': () => Response.json({ data: DIRECTORY, nextCursor: null }),
};

describe('department people counts in the sidebar and the org chart', () => {
  it('shows the sidebar count, the chart count and the listed cards as the same number', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: PARENT,
      sidebar: true,
      routes,
    });
    expect(await screen.findByText('Ada Direct')).toBeTruthy();

    // Parent Unit has two of its own and one in Child Team, so all three, not the server's larger total.
    expect(sidebarCount('Parent Unit')).toBe(3);
    expect(chartCount('Parent Unit')).toBe(3);
    expect(listedCards()).toBe(3);

    // Child Team has one active member; its two invited members are not counted anywhere.
    expect(sidebarCount('Child Team')).toBe(1);
    expect(chartCount('Child Team')).toBe(1);
    await userEvent.click(nodeButton('Child Team'));
    expect(await screen.findByText('Cy Nested')).toBeTruthy();
    expect(listedCards()).toBe(1);
  });

  it('shows 0 in the sidebar, the chart and the list for a department with only invited members', async () => {
    mountDirectory({
      capabilities: ['contacts', 'contacts.departments'],
      departmentId: INVITED_ONLY,
      sidebar: true,
      routes,
    });
    expect(await screen.findByText(/No one is in this department yet/)).toBeTruthy();

    expect(sidebarCount('Invited Only')).toBe(0);
    expect(chartCount('Invited Only')).toBe(0);
    expect(listedCards()).toBe(0);
  });
});
