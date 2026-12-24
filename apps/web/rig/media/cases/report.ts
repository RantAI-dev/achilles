import { redact } from '../driver/redact.ts';
import type { CaseResult, Failure } from './types.ts';

export interface About {
  recipe: string;
  /** The version the server gave, and the browser and client library the page gave. */
  server: string | null;
  browser: string;
  client: string | null;
  /** Path of the recipe and folder of the run, for the lines that say how to go on. */
  recipePath: string;
  from?: string;
  kind: string;
  out: string;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const WORDS = { pass: 'pass', fail: 'FAIL', 'not-tested': 'NOT TESTED' } as const;

/** One line per case. */
export function caseLine({ name, result, broken, reason, notes, seconds: took, load }: CaseResult): string {
  const said = broken === undefined ? WORDS[result] : result === 'pass' ? 'breaks as it should' : WORDS[result];
  const line = `${said.padEnd(broken === undefined ? 10 : 19)}  ${name.padEnd(22)} ${took.toFixed(1).padStart(5)} s  load ${load.toFixed(1)}`;
  return redact([line, broken && `broken: ${broken}`, reason, ...notes].filter(Boolean).join('  '));
}

export function againWith({ recipePath, from, kind }: Pick<About, 'recipePath' | 'from' | 'kind'>, name: string, breakIt: boolean): string {
  return `flock -o ~/.cache/achilles-heavy.lock timeout -k 20 5m bun rig/media/cases/run.ts --recipe ${recipePath} --browser ${kind} --case ${name}${from === undefined ? '' : ` --from ${from}`}${breakIt ? ' --break' : ''}`;
}

function failureLines({ step, check, who, withinMs, came, afterMs, last }: Failure): string[] {
  return [
    `  step      ${step}`,
    `  expected  ${check}${withinMs === null ? '' : `, ${seconds(withinMs)} from the end of the step`}`,
    ...came.map((what, i) => `  ${i === 0 ? 'came     ' : '         '} ${what}`),
    `  given up  ${seconds(afterMs)} after the step began`,
    `  last of ${who}, time since the step began:`,
    ...last.map((line) => `    ${line}`),
  ];
}

/** Everything somebody needs who was not there. Empty for a case that did what it should. */
export function failureText(about: About, result: CaseResult): string {
  if (result.result === 'pass') return '';
  const { recipe, server, browser, client, out } = about;
  return redact([
    `${WORDS[result.result]} ${result.name}, load ${result.load.toFixed(1)}`,
    `  with      ${recipe} (${server ?? 'no version'}), ${browser}, client ${client ?? 'unknown'}`,
    ...(result.broken === undefined ? [] : [`  broken    ${result.broken}`]),
    ...(result.reason === undefined ? [] : [`  because   ${result.reason}`]),
    ...(result.failure ? failureLines(result.failure) : []),
    `  again     ${againWith(about, result.name, result.broken !== undefined)}`,
    `  all of it ${out}`,
  ].join('\n'));
}

/** The last line. Only a suite in which every case ran and passed is a pass. */
export function suiteLine(results: readonly CaseResult[], planned: number, gone?: string): string {
  const count = (result: CaseResult['result']) => results.filter((each) => each.result === result).length;
  const notRun = planned - results.length;
  const parts = [`${count('pass')} passed`, `${count('fail')} failed`, `${count('not-tested') + notRun} not tested`];
  const good = planned > 0 && count('pass') === planned && gone === undefined;
  return redact(`suite: ${good ? 'PASS' : 'FAIL'}, ${parts.join(', ')}${gone === undefined ? '' : `. The stack broke: ${gone}`}`);
}
