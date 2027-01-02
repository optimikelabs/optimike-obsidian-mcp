/** A list longer than this is cut in the answers of moves and of undo. Shorter ones are given whole, as they always were. */
const WHOLE = 50;
/** One move: up to here its answer was always whole, and there was no longer one. */
const WHOLE_MOVE = 17;
const SHOWN = 10;
/** Notes that are not as the person expects: always all of them. */
const NEVER_CUT: ReadonlySet<string> = new Set(["linksRepairedOnly", "sameNamePaths", "emptyNotesFilled", "notesLeftEmpty", "linksNotRepaired", "changedSince"]);

type Answer = Record<string, unknown>;
type Step = { action?: unknown; state?: unknown; reasonCode?: unknown };

/** The first entries of a long list, and how many there are in `<name>Total`. */
export function shortList(name: string, list: readonly unknown[], whole = WHOLE): Answer {
  return list.length > whole ? { [name]: list.slice(0, SHOWN), [`${name}Total`]: list.length } : { [name]: list };
}

/** A move that two hundred notes cite has as many steps to take back: the notes that move, and the steps with something to say. */
function shortSteps(steps: readonly Step[]): Answer {
  if (steps.length <= WHOLE) return { steps };
  const told = ({ action, state, reasonCode }: Step) => action === "move" || reasonCode !== undefined || !["pending", "done"].includes(String(state));
  return { steps: steps.filter(told), stepsTotal: steps.length, stepsDone: steps.filter((step) => step.state === "done").length };
}

/** For the AI: every call repeats its answer, and its context pays for it. Nothing is lost that no total says.
 * `sameNamePaths` names part of `affectedPaths`: said only when that list is cut. */
export function shortAnswer(answer: unknown): unknown {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return answer;
  const whole = "operationKind" in answer ? WHOLE_MOVE : WHOLE, { affectedPaths: every } = answer as Answer;
  return Object.assign({}, ...Object.entries(answer).map(([name, value]): Answer => {
    if (name === "sameNamePaths" && !(Array.isArray(every) && every.length > whole)) return {};
    if (!Array.isArray(value) || NEVER_CUT.has(name)) return { [name]: value };
    if (name === "steps") return shortSteps(value);
    if (name === "warnings") return { warnings: value.map((warning) => Array.isArray(warning?.paths) ? { ...warning, ...shortList("paths", warning.paths) } : warning) };
    return shortList(name, value, whole);
  }));
}

const affected = new WeakMap<object, readonly string[]>();
/** Keeps, next to a tool result, every path of a list its text gives in part: the instruction files of all of them apply. */
export function withAffectedPaths<T extends object>(result: T, answer: unknown): T {
  const paths = (answer as { affectedPaths?: unknown } | null)?.affectedPaths;
  if (Array.isArray(paths)) affected.set(result, paths);
  return result;
}
export const affectedPathsOf = (result: object): readonly string[] | undefined => affected.get(result);
