import React, { useState } from 'react';
import { render } from '@testing-library/react';
import type { Explorer, QueryContext, QueryRow } from '../../contract';
import { emptyExplorer } from '../../contract';
import { ExplorerControls } from '../ExplorerControls';

export const testContext: QueryContext = {
  userId: 'jo',
  today: '2026-12-31',
  options: {
    team: [{ value: 'tm1', label: 'Growth team' }],
    project: [{ value: 'pr1', label: 'Q4 Launch' }],
    assignee: [
      { value: 'jo', label: 'Jo' },
      { value: 'kim', label: 'Kim' },
    ],
    'cf[region]': [{ value: 'eu', label: 'Europe' }],
  },
  custom: [{ field: 'cf[region]', label: 'Region', kind: 'choice' }],
};

export const testRows: QueryRow[] = [
  {
    id: 'a',
    values: {
      team: 'tm1',
      status: 'done',
      points: 5,
      priority: 'high',
      label: ['web', 'ui'],
      due: '2027-01-02',
      'cf[region]': 'eu',
    },
  },
  {
    id: 'b',
    values: {
      team: 'tm1',
      status: 'todo',
      points: 2,
      priority: 'urgent',
      label: ['web'],
      due: '2026-12-30',
      'cf[region]': 'eu',
    },
  },
  {
    id: 'c',
    values: { team: null, status: 'todo', project: null, label: [] },
  },
];

interface HarnessProps {
  initial?: Explorer;
  context?: QueryContext;
  rows?: QueryRow[];
  loading?: boolean;
  onExplore?: () => void;
  onChange?: (value: Explorer) => void;
}

const ExplorerHarness: React.FC<HarnessProps> = ({
  initial = emptyExplorer(),
  context = testContext,
  rows = testRows,
  loading,
  onExplore,
  onChange,
}) => {
  const [value, setValue] = useState<Explorer>(initial);
  return (
    <ExplorerControls
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
      context={context}
      rows={rows}
      onExplore={onExplore}
      loading={loading}
    />
  );
};

export function renderExplorer(props: HarnessProps = {}) {
  const changes: Explorer[] = [];
  const result = render(
    <ExplorerHarness
      {...props}
      onChange={(value) => {
        changes.push(value);
        props.onChange?.(value);
      }}
    />,
  );
  return { changes, ...result };
}

export function lastValue(changes: Explorer[]): Explorer {
  const value = changes.at(-1);
  if (!value) throw new Error('No Explorer change was emitted');
  return value;
}
