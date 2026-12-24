/** Which condition a column has, and the fields it takes. */
import { ChevronDown } from 'lucide-react';
import { Fragment } from 'react';
import { Button } from '../../../../components/ui/button';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuSeparator, MenuTrigger } from '../../../../components/ui/menu';
import { fieldsOf, GROUPS, LABELS, type Choice } from './condition';

interface ConditionFieldsProps {
  choice: Choice;
  fields: readonly string[];
  /** The field that cannot be read, and why. */
  problem: { problem: string; field: number } | null;
  onChoice(choice: Choice): void;
  onField(at: number, text: string): void;
}

export function ConditionFields({ choice, fields, problem, onChoice, onField }: ConditionFieldsProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <MenuRoot modal={false}>
        <MenuTrigger
          render={<Button variant="outline" size="sm" className="w-full justify-between" />}
          aria-label={`Condition: ${LABELS[choice]}`}
        >
          <span className="truncate">Condition: {LABELS[choice]}</span>
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </MenuTrigger>
        <MenuContent side="bottom" align="start" sideOffset={4} aria-label="Condition" className="max-h-[var(--available-height)] overflow-y-auto">
          <MenuRadioGroup value={choice} onValueChange={(next) => onChoice(next as Choice)}>
            {GROUPS.map((group, at) => (
              <Fragment key={group[0]}>
                {at > 0 && <MenuSeparator />}
                {group.map((each) => (
                  <MenuRadioItem key={each} value={each} closeOnClick>
                    {LABELS[each]}
                  </MenuRadioItem>
                ))}
              </Fragment>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </MenuRoot>
      {fieldsOf(choice).map((name, at) => (
        <input
          key={name}
          type="text"
          aria-label={name}
          placeholder={name}
          aria-invalid={problem?.field === at}
          value={fields[at]}
          onChange={(event) => onField(at, event.target.value)}
          className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/10 aria-invalid:border-destructive"
        />
      ))}
    </div>
  );
}
