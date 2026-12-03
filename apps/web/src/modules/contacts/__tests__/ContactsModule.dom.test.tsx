import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { WorkspaceDataSource } from '../../../data/dataSource';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { ContactsModule } from '../ContactsModule';

const ROOT_DEPT_ID = '11111111-1111-5111-8111-111111111111';
const PROD_DEPT_ID = '22222222-2222-5222-8222-222222222222';
const ENG_DEPT_ID = '33333333-3333-5333-8333-333333333333';

function makeUuidDeptDataSource(): WorkspaceDataSource {
  return {
    id: 'test-uuid-departments',
    mode: 'api',
    loadInitialSnapshot: () => {
      const base = seedWorkspaceDataSource.loadInitialSnapshot();
      const [owner, member] = base.users;
      return {
        ...base,
        departments: [
          { id: ROOT_DEPT_ID, name: 'RantAI', headId: owner.id, memberCount: 2 },
          { id: PROD_DEPT_ID, name: 'Product', headId: owner.id, parentId: ROOT_DEPT_ID, memberCount: 1 },
          { id: ENG_DEPT_ID, name: 'Engineering', headId: member.id, parentId: ROOT_DEPT_ID, memberCount: 1 },
        ],
        users: [
          { ...owner, departmentId: PROD_DEPT_ID, departmentName: 'Product' },
          { ...member, departmentId: ENG_DEPT_ID, departmentName: 'Engineering' },
        ],
        defaultUserId: owner.id,
      };
    },
  };
}

function DepartmentSelectorHarness() {
  const { setSelectedDepartmentId } = useAchilles();
  return (
    <div>
      <button type="button" onClick={() => setSelectedDepartmentId(ROOT_DEPT_ID)}>
        Select Root Dept
      </button>
      <button type="button" onClick={() => setSelectedDepartmentId(PROD_DEPT_ID)}>
        Select Product Dept
      </button>
      <ContactsModule />
    </div>
  );
}

describe('ContactsModule root department resolution', () => {
  it('shows all internal members when the selected department has no parent, regardless of ID', async () => {
    const user = userEvent.setup();
    render(
      <AchillesProvider dataSource={makeUuidDeptDataSource()}>
        <DepartmentSelectorHarness />
      </AchillesProvider>
    );

    // Default selected department is the root department (no parentId) with a UUID ID.
    expect(screen.getByRole('heading', { level: 3, name: 'Alex Morgan' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Jordan Lee' })).toBeTruthy();

    // Selecting a child department filters to only members in that department.
    await user.click(screen.getByRole('button', { name: 'Select Product Dept' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Alex Morgan' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 3, name: 'Jordan Lee' })).toBeNull();

    // Returning to the root department shows all internal members again.
    await user.click(screen.getByRole('button', { name: 'Select Root Dept' }));
    expect(screen.getByRole('heading', { level: 3, name: 'Alex Morgan' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 3, name: 'Jordan Lee' })).toBeTruthy();
  });
});
