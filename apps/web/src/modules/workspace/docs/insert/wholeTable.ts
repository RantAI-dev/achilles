// The library's repair of a table, run only as part of a command of ours and only on its own table.
// The editor refuses the repair the library makes by itself, so a command that needs the table even
// asks for it here.
import { EditorState, Selection, type Command, type Transaction } from '@tiptap/pm/state';
import { findTable, fixTables } from '@tiptap/pm/tables';
import { StepMap, type Step } from '@tiptap/pm/transform';

/** A repair can leave something for the next one to do; more than this is not tried. */
const ROUNDS = 4;

/** The steps that make the table at the selection even, none when it is. */
function repairOf(state: EditorState): Step[] {
  const table = findTable(state.selection.$from);
  if (!table) return [];
  let alone = EditorState.create({ doc: state.schema.topNodeType.create(null, [table.node]) });
  const steps: Step[] = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const fix = fixTables(alone);
    if (!fix?.docChanged) break;
    steps.push(...fix.steps);
    alone = EditorState.create({ doc: fix.doc });
  }
  return steps.map((step) => step.map(StepMap.offset(table.pos))!);
}

function withSteps(state: EditorState, steps: readonly Step[]): Transaction {
  const tr = state.tr;
  for (const step of steps) tr.step(step);
  return tr;
}

/** The state a command sees: its table even. */
export function evenState(state: EditorState): EditorState {
  const steps = repairOf(state);
  if (steps.length === 0) return state;
  const tr = withSteps(state, steps);
  return EditorState.create({ doc: tr.doc, selection: tr.selection });
}

/**
 * `command` on an even table. What it dispatches makes the table even first and leaves it even, all
 * in one transaction, so one undo step takes it back.
 */
export function onEvenTable(command: Command): Command {
  return (state, dispatch, view) => {
    const before = repairOf(state);
    const seen = before.length > 0 ? evenState(state) : state;
    if (!dispatch) return command(seen, undefined, view);
    return command(
      seen,
      (made) => {
        const tr = withSteps(state, [...before, ...made.steps]);
        tr.setSelection(Selection.fromJSON(tr.doc, made.selection.toJSON()));
        for (const step of repairOf(EditorState.create({ doc: tr.doc, selection: tr.selection }))) tr.step(step);
        dispatch(tr);
      },
      view,
    );
  };
}
