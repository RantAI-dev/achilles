import React, { useState } from 'react';
import { canManageProject } from '../../../../lib/permissions';
import { useAchilles } from '../../../../store/AchillesContext';
import { updateOwnershipRecord } from '../controls';
import {
  ButtonRow,
  Field,
  FormError,
  PrimaryButton,
  ReadOnlyNote,
  SectionHeading,
  SurfaceSection,
  selectClass,
} from './shared';
import type { ProjectTabProps } from './context';

export const ControlsOwnership: React.FC<ProjectTabProps> = (tab) => {
  const { project, delivery, access, current, users, orgTeams, commit } = tab;
  const { updateProject } = useAchilles();
  const editable = access.canManage && delivery.status === 'active';
  const assignable = users.filter((user) => user.orgRole !== 'guest');
  const [leadId, setLeadId] = useState(project.leadId);
  const [error, setError] = useState('');
  const lead = users.find((user) => user.id === project.leadId);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (!editable) {
      setError('This project is read-only.');
      return;
    }
    if (!assignable.some((user) => user.id === leadId)) {
      setError('Choose an available internal project lead.');
      return;
    }
    if (!canManageProject(current, project, orgTeams)) {
      setError('Only the project lead, owner team lead or an org admin can change the project lead.');
      return;
    }
    if (leadId === project.leadId) return;
    const nextLead = users.find((user) => user.id === leadId);
    updateProject(project.id, { leadId });
    commit((currentDelivery) =>
      updateOwnershipRecord(currentDelivery, nextLead?.name ?? leadId, current.id)
    );
  };

  return (
    <SurfaceSection>
      <SectionHeading>Ownership</SectionHeading>
      <form onSubmit={save} className="space-y-3" noValidate>
        <FormError>{error}</FormError>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Project lead" htmlFor="project-lead" className="min-w-[200px] flex-1">
            <select
              id="project-lead"
              className={selectClass}
              value={editable ? leadId : project.leadId}
              disabled={!editable}
              onChange={(event) => setLeadId(event.target.value)}
            >
              {assignable.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          {editable && (
            <ButtonRow>
              <PrimaryButton type="submit">Save lead</PrimaryButton>
            </ButtonRow>
          )}
        </div>
      </form>
      <p className="text-xs text-fg-3">
        Current lead: {lead?.name ?? 'No lead'} · role: {lead?.role ?? '—'}
      </p>
      {!editable && (
        <ReadOnlyNote>
          {delivery.status === 'archived'
            ? 'Archived projects are read-only.'
            : delivery.status === 'accepted'
              ? 'Accepted projects keep ownership read-only until reopened.'
              : 'Only the project lead, owner team lead or an org admin can change ownership.'}
        </ReadOnlyNote>
      )}
    </SurfaceSection>
  );
};
