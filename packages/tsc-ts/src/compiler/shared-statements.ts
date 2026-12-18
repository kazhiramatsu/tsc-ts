// The statements of a huge container checked by more than one checker.
//
// A checker checks a file on one thread, and one file can be most of a program's check: the TypeScript
// compiler's checker.ts is one function of three megabytes, and the thread that checks it runs twice as
// long as the threads that check the 77 other files of the compiler, whose processors then wait for it.
//
// A container of that size (a file's statements, or the body of a function declared at the top of one)
// has a board in shared memory: a cursor over its statements. The checker that checks the file takes the
// statements from the cursor, one at a time, where it would have looped over them, and goes on with the
// container as it always does. A checker that has no file left to take (parallel-check.ts, the fixed
// ranges with help) takes what is left of such a container with it, a run of statements at a time, and
// checks them with its own checker: what a statement needs of the others (types, signatures, control
// flow) any checker computes on demand.
//
// What is reported is what the file's checker alone reports:
// - While no other checker has taken a statement, the file's checker has checked every statement, in
//   order, and nothing differs from a checker without a board.
// - Once one has, the file is clean or checked again: where neither the file's checker nor a helper has a
//   diagnostic in the file, checking it whole would find none either (each statement was checked, by the
//   checker that took it), and otherwise a new checker checks the file whole on the main thread
//   (`startParallelCheck`). A diagnostic's text and place can depend on the order a checker resolved the
//   file's declarations in, so the diagnostics of several checkers are not put together. A helper leaves
//   a board alone once a checker has found a diagnostic in its file.
// - Taking another checker's statements is taking its files: the round is no longer the fixed ranges'
//   own, and an instantiation limit after it ends the round (`helpedSchedule`).
//
// What needs the side effects of every statement in one checker keeps a container whole
// (`sharedStatementBoards`, and the round's conditions in parallel-check.ts): unused identifiers, emit and
// declaration diagnostics, imported helpers, and the names the emit of private identifiers reserves.
import { type Node, type NodeList, type SourceFile, getBody, getLocals, getStatements } from './ast.js';
import type { Checker } from './checker.js';
import { checkUnusedRenamedBindingElements } from './checker-declarations.js';
import { checkDeferredNodes, checkSourceElement, produceDeferredDiagnostics } from './checker-source-file.js';
import { type CompilerOptions, getEmitScriptTarget, ScriptTarget } from './options.js';
import { SyntaxKind } from './syntax-kind.js';
import { mark, timeline } from './timeline.js';

/**
 * The least text, in characters, of a container whose statements are shared (TSC_TS_SHARE_STATEMENTS;
 * 0 for none; 1, for tests, shares every file's and every top-level function's).
 */
export const sharedContainerText: number = (() => {
  const raw = process.env.TSC_TS_SHARE_STATEMENTS;
  if (raw === undefined) return 200_000;
  const n = Number(raw);
  return n >= 0 ? n : 200_000;
})();

/** The words of a board: [0] the cursor, [1] the runs helpers took, [2] 1 once a checker found a diagnostic in the file. */
export const boardWords = 4;
/** The most statements a helper takes at once. */
const mostAtOnce = 64;

/** What the checker threads of a round are given: the boards' containers and their memory. */
export interface SharedStatementsData {
  /** For each board: the file's index, the top-level statement whose body is the container (-1: the file), the statements. */
  readonly keys: number[];
  readonly words: SharedArrayBuffer;
}

/**
 * The boards of the program's huge containers, or undefined when it has none: the files of `order` of
 * at least `sharedContainerText` characters, and in them the functions declared at the top of at least
 * as many. A module only: the declarations at the top of a script are globals. Not a container whose
 * scope declares a name the emit of private identifiers reserves below ES2022: such a declaration is
 * checked against what every statement of its scope found.
 */
export function sharedStatementBoards(
  files: readonly SourceFile[],
  order: readonly number[],
  options: CompilerOptions,
): SharedStatementsData | undefined {
  if (sharedContainerText === 0) return undefined;
  const reserves = getEmitScriptTarget(options) <= ScriptTarget.ES2021;
  const keys: number[] = [];
  for (const i of order) {
    if (i < 0) continue;
    const file = files[i]!;
    if (file.isDeclarationFile || file.text.length < sharedContainerText || file.externalModuleIndicator === undefined)
      continue;
    const statements = getStatements(file)!;
    if (reserves && declaresReservedName(file)) continue;
    if (statements.length >= 2) keys.push(i, -1, statements.length);
    for (let s = 0; s < statements.length; s++) {
      const statement = statements.slots[statements.start + s]!;
      if (statement.kind !== SyntaxKind.FunctionDeclaration || statement.end - statement.pos < sharedContainerText)
        continue;
      const body = getBody(statement);
      if (body === undefined || body.kind !== SyntaxKind.Block) continue;
      const inner = getStatements(body)!;
      if (inner.length < 2 || (reserves && declaresReservedName(statement))) continue;
      keys.push(i, s, inner.length);
    }
  }
  if (keys.length === 0) return undefined;
  return { keys, words: new SharedArrayBuffer(4 * boardWords * (keys.length / 3)) };
}

function declaresReservedName(scope: Node): boolean {
  const locals = getLocals(scope);
  if (locals === undefined) return false;
  return locals.has('WeakMap') || locals.has('WeakSet') || locals.has('Reflect');
}

/** The boards as a checker thread reads them. */
export class SharedStatements {
  readonly keys: readonly number[];
  readonly words: Int32Array;
  private readonly files: readonly SourceFile[];
  /** The board of each container, by node. */
  private readonly boards = new Map<Node, number>();
  /** The boards this checker took statements of as a helper, and those in whose file it then had diagnostics. */
  readonly helped: number[] = [];
  readonly reporting: number[] = [];

  constructor(data: SharedStatementsData, files: readonly SourceFile[]) {
    this.keys = data.keys;
    this.words = new Int32Array(data.words);
    this.files = files;
    for (let b = 0; b < this.keys.length / 3; b++) {
      const container = this.container(b);
      if (container !== undefined) this.boards.set(container, b);
    }
  }

  file(b: number): SourceFile {
    return this.files[this.keys[3 * b]!]!;
  }

  /** The container of board `b`: its file, or the body of the function at the top of it. */
  container(b: number): Node | undefined {
    const file = this.file(b);
    const s = this.keys[3 * b + 1]!;
    if (s < 0) return file;
    const statements = getStatements(file)!;
    return getBody(statements.slots[statements.start + s]!);
  }

  /** The board of `container`, or -1. */
  boardOf(container: Node): number {
    const b = this.boards.get(container);
    return b === undefined ? -1 : b;
  }
}

/**
 * Checks the statements of `container` that no other checker has taken, for the checker that checks the
 * container's file, and returns true; false, and nothing checked, when the container has no board.
 */
export function checkOwnStatements(c: Checker, shared: SharedStatements, container: Node, statements: NodeList): boolean {
  const b = shared.boardOf(container);
  if (b < 0) return false;
  const words = shared.words;
  const at = boardWords * b;
  const count = statements.length;
  const file = shared.file(b);
  for (;;) {
    const k = Atomics.add(words, at, 1);
    if (k >= count) break;
    checkSourceElement(c, statements.slots[statements.start + k]!);
    // A helper leaves the container to this checker once it has a diagnostic in the file: the file is
    // then checked again whole, and what a helper checks of it is checked for nothing.
    if (Atomics.load(words, at + 2) === 0 && c.diagnostics.forFile(file.fileName).length > 0)
      Atomics.store(words, at + 2, 1);
  }
  if (timeline && Atomics.load(words, at + 1) > 0)
    mark(`statements of ${file.fileName} shared: ${Atomics.load(words, at + 1)} runs taken by others`);
  return true;
}

/** Whether a container has statements left that a helper may take (`helpWithStatements`). */
export function statementsLeft(shared: SharedStatements): boolean {
  const words = shared.words;
  const keys = shared.keys;
  for (let b = 0; b < keys.length / 3; b++) {
    const at = boardWords * b;
    if (Atomics.load(words, at + 2) === 0 && keys[3 * b + 2]! - Atomics.load(words, at) > 1) return true;
  }
  return false;
}

/**
 * Takes a run of statements of the container with the most left to check and checks them with `c`, a
 * checker that has no file left to take; false when no container has two statements left, or a
 * diagnostic in its file. `checkers` is the number of checkers of the round.
 */
export function helpWithStatements(c: Checker, shared: SharedStatements, checkers: number): boolean {
  const words = shared.words;
  const keys = shared.keys;
  let best = -1;
  let most = 1;
  for (let b = 0; b < keys.length / 3; b++) {
    const at = boardWords * b;
    if (Atomics.load(words, at + 2) !== 0) continue;
    const left = keys[3 * b + 2]! - Atomics.load(words, at);
    if (left > most) {
      most = left;
      best = b;
    }
  }
  if (best < 0) return false;
  const at = boardWords * best;
  const count = keys[3 * best + 2]!;
  const run = Math.max(1, Math.min(mostAtOnce, (most / (2 * checkers)) | 0));
  const start = Atomics.add(words, at, run);
  // Taken meanwhile: the caller looks again.
  if (start >= count) return true;
  const end = Math.min(count, start + run);
  Atomics.add(words, at + 1, 1);
  if (shared.helped.indexOf(best) < 0) shared.helped.push(best);
  const file = shared.file(best);
  const statements = getStatements(shared.container(best)!)!;
  // As a range of a file's statements is checked (`checkSourceFileRange`): the statements, then what they
  // deferred; the checks that end the container and the file are its checker's.
  c.flowAnalysisDisabled = false;
  c.flowAnalysisDisabledBody = undefined;
  c.fileBeingChecked = file;
  for (let k = start; k < end; k++) checkSourceElement(c, statements.slots[statements.start + k]!);
  checkDeferredNodes(c, file);
  checkUnusedRenamedBindingElements(c);
  c.fileBeingChecked = undefined;
  produceDeferredDiagnostics(c);
  // Deferred nodes of a later run are queued again (checkNodeDeferred).
  c.nodeLinks(file).deferredNodes = undefined;
  c.flowAnalysisDisabled = false;
  c.flowAnalysisDisabledBody = undefined;
  if (c.diagnostics.forFile(file.fileName).length > 0) {
    Atomics.store(words, at + 2, 1);
    if (shared.reporting.indexOf(best) < 0) shared.reporting.push(best);
  }
  if (timeline) mark(`helped ${file.fileName} statements ${start}-${end}`);
  return true;
}
