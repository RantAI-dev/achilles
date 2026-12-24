/** What the menu of a column holds: sorting, a condition, the values, and OK. */
import { ArrowDownAZ, ArrowUpAZ } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '../../../../components/ui/button';
import { SearchInput } from '../../../../components/ui/SearchInput';
import type { FilterCondition, SheetFilter } from '../model/filterTypes';
import type { Controller } from '../screen/controller';
import { sortRows } from '../screen/sorting';
import { ConditionFields } from './ConditionFields';
import { fieldsFrom, readTest, type Choice } from './condition';
import { filterSpan } from './filterRows';
import { columnTexts, listsFor, listsOf, shownBy, type ColumnTexts } from './menuValues';
import { ValueList } from './ValueList';

/** Typing goes on for this long before the list is searched. */
const SEARCH_DELAY = 150;

/** Read once as the menu opens, or as soon after as the formulas are calculated. */
function useColumnTexts(c: Controller, col: number): ColumnTexts | 'wait' | 'failed' {
  const read = () => {
    const view = c.view();
    const filter = view.filter();
    return filter ? columnTexts(c, view, filter, col) : 'wait';
  };
  const [found, setFound] = useState(read);
  useEffect(() => {
    if (found !== 'wait') return;
    const again = () => {
      const next = read();
      if (next !== 'wait') setFound(next);
    };
    const offs = [c.workbook!.calc.subscribe(again), c.text.subscribe(again)];
    again();
    return () => offs.forEach((off) => off());
  }, [found]);
  return found;
}

function useDelayed(value: string): string {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDelayed(value), SEARCH_DELAY);
    return () => window.clearTimeout(timer);
  }, [value]);
  return delayed;
}

const Divide = () => <div role="separator" className="h-px shrink-0 bg-border" />;

interface ColumnFormProps {
  controller: Controller;
  filter: SheetFilter;
  col: number;
  close(): void;
}

export function ColumnForm({ controller, filter, col, close }: ColumnFormProps) {
  const view = controller.view();
  const { locale } = controller.workbook!.model.raw;
  const condition = filter.cols.get(col);
  const [choice, setChoice] = useState<Choice>(condition?.if?.is ?? 'none');
  const [fields, setFields] = useState(() => fieldsFrom(condition?.if, locale));
  const [problem, setProblem] = useState<{ problem: string; field: number } | null>(null);
  const values = useColumnTexts(controller, col);
  const [ticks, setTicks] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [query, setQuery] = useState('');
  const needle = useDelayed(query).toLowerCase();
  const was = shownBy(condition);
  const ticked = (text: string) => ticks.get(text) ?? was(text);
  const listed = typeof values === 'string' ? [] : values.listed.filter((text) => (text || '(Blanks)').toLowerCase().includes(needle));
  const tick = (texts: readonly string[], on: boolean) => setTicks(new Map([...ticks, ...texts.map((text) => [text, on] as const)]));

  /** Writes the column and closes, or stays with the reason it was refused. */
  const write = (next: FilterCondition | null) => {
    let done = false;
    const { actions } = controller.workbook!.model;
    controller.run(
      () => actions.setFilterColumn(view.id, col, next),
      'cell',
      () => (done = true),
    );
    const refused = done ? null : controller.callout?.text;
    if (!refused) return close();
    controller.callout = null;
    controller.emit();
    setProblem({ problem: refused, field: -1 });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = readTest(choice, fields, locale, controller.today());
    if ('problem' in read) return setProblem(read);
    const lists = typeof values === 'string' ? listsOf(condition) : listsFor(condition, values, ticked);
    const next = { ...lists, ...(read.test && { if: read.test }) };
    write(Object.keys(next).length > 0 ? next : null);
  };

  const sort = (descending: boolean) => {
    const { top, bottom } = filterSpan(view, filter);
    close();
    sortRows(controller, { top, bottom, left: filter.area.left, right: filter.area.right }, [{ col, descending }]);
  };

  return (
    <form onSubmit={submit} noValidate className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 text-sm">
      <div className="flex gap-1">
        <Button variant="ghost" size="sm" className="flex-1" onClick={() => sort(false)}>
          <ArrowDownAZ aria-hidden="true" className="h-4 w-4" />
          Sort A to Z
        </Button>
        <Button variant="ghost" size="sm" className="flex-1" onClick={() => sort(true)}>
          <ArrowUpAZ aria-hidden="true" className="h-4 w-4" />
          Sort Z to A
        </Button>
      </div>
      <Divide />
      <ConditionFields
        choice={choice}
        fields={fields}
        problem={problem}
        onChoice={(next) => {
          setChoice(next);
          setProblem(null);
        }}
        onField={(at, text) => {
          setFields((old) => (at === 0 ? [text, old[1]] : [old[0], text]));
          setProblem(null);
        }}
      />
      <Divide />
      <SearchInput size="sm" value={query} onChange={setQuery} placeholder="Search values" />
      <div className="flex gap-1">
        <Button variant="ghost" size="sm" onClick={() => tick(listed, true)}>
          Select all
        </Button>
        <Button variant="ghost" size="sm" onClick={() => tick(listed, false)}>
          Clear
        </Button>
      </div>
      {typeof values === 'string' ? (
        <p role="status" className="px-1 py-2 text-xs text-muted-foreground">
          {values === 'wait' ? 'Waiting for the formulas' : 'The formulas could not be calculated, so the values cannot be listed'}
        </p>
      ) : (
        <ValueList texts={listed} ticked={ticked} onToggle={(text) => tick([text], !ticked(text))} />
      )}
      {problem && (
        <p role="alert" className="text-xs text-destructive">
          {problem.problem}
        </p>
      )}
      <Divide />
      <div className="flex flex-wrap items-center justify-end gap-1">
        {condition && (
          <Button variant="ghost" size="sm" className="mr-auto" onClick={() => write(null)}>
            Clear filter for this column
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={close}>
          Cancel
        </Button>
        <Button type="submit" size="sm">
          OK
        </Button>
      </div>
    </form>
  );
}
