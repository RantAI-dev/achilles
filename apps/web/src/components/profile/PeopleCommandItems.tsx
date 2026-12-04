import React from 'react';
import { Command } from 'cmdk';
import { User } from 'lucide-react';

/** One person as the people search and the palette list them. */
export interface PersonItem {
  id: string;
  name: string;
  role: string;
  departmentName: string;
  email: string;
}

interface PeopleCommandItemsProps {
  people: PersonItem[];
  /** The hint on the right of each row, such as "DM in Chat" or "Profile". */
  actionLabel: string;
  onSelect: (userId: string) => void;
}

/**
 * The contact rows of the command palette and of Contacts search. The cmdk value string is the only
 * place the people matching is defined, so both lists filter the same way.
 */
export const PeopleCommandItems: React.FC<PeopleCommandItemsProps> = ({ people, actionLabel, onSelect }) => (
  <>
    {people.map((person) => (
      <Command.Item
        key={person.id}
        value={`contact ${person.name} ${person.role} ${person.departmentName} ${person.email}`}
        onSelect={() => onSelect(person.id)}
        className="flex items-center justify-between gap-3 rounded-md px-2.5 py-2 cursor-pointer transition-colors data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <User className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground truncate">{person.name}</p>
            <p className="text-xs text-muted-foreground truncate">
              {person.role} · {person.departmentName}
            </p>
          </div>
        </div>
        <span className="text-xs text-muted-foreground">{actionLabel}</span>
      </Command.Item>
    ))}
  </>
);
