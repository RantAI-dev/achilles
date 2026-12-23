import React from 'react';
import { Plus } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import type { Feature } from '../model/types';
import type { TabBase } from '../ui/types';
import { Card, formatDate } from '../ui/shared';

export const FeatureDecisionsSection: React.FC<{
  feature: Feature;
  editable: boolean;
  retired: boolean;
  currentUser: TabBase['currentUser'];
  getUser: TabBase['getUser'];
  onAddSpec: () => void;
  onAddDecision: () => void;
}> = ({ feature, editable, retired, currentUser, getUser, onAddSpec, onAddDecision }) => (
  <div className="grid min-w-0 gap-4 lg:grid-cols-2">
    <Card
      title="Product decisions"
      aside={
        editable && !retired ? (
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onAddDecision}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Add decision
          </Button>
        ) : undefined
      }
    >
      {feature.decisions.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No decisions yet.</p>
      ) : (
        <ul className="space-y-2">
          {feature.decisions.map((decision) => (
            <li key={decision.id} className="min-w-0 rounded-md border border-border p-2.5">
              <p className="text-[13px] font-medium text-foreground">{decision.title}</p>
              <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{decision.reason}</p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {decision.actorId === currentUser.id ? currentUser.name : getUser(decision.actorId).name} ·{' '}
                {formatDate(decision.at)}
                {decision.supersedesId ? ' · supersedes an earlier decision' : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Card>
    <div className="min-w-0 space-y-4">
      <Card
        title="Specifications"
        aside={
          editable && !retired ? (
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-link hover:text-link" onClick={onAddSpec}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add spec
            </Button>
          ) : undefined
        }
      >
        {feature.documents.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No specifications linked.</p>
        ) : (
          <ul className="space-y-2">
            {feature.documents.map((doc) => (
              <li key={doc.id} className="min-w-0 rounded-md border border-border p-2.5">
                <p className="text-[13px] font-medium text-foreground">{doc.title}</p>
                <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{doc.reference}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {getUser(doc.addedBy).name} · {formatDate(doc.addedAt)}
                  {doc.revision ? ` · revision ${doc.revision}` : ''}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title="Catalog history">
        {feature.audit.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No history yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {feature.audit.map((entry) => (
              <li key={entry.id} className="text-xs text-muted-foreground">
                <span className="text-foreground">{entry.text}</span> · {formatDate(entry.at)}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  </div>
);
