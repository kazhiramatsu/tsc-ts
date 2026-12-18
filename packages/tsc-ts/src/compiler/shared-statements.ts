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
import { type Node, type NodeList, ScriptKind, type SourceFile, getBody, getLocals, getMembers, getStatements } from './ast.js';
import type { Checker } from './checker.js';
import { checkClassMember } from './checker-classes.js';
import { checkUnusedRenamedBindingElements } from './checker-declarations.js';
import { checkDeferredNodes, checkSourceElement, produceDeferredDiagnostics } from './checker-source-file.js';
import { isFastMode } from './fast-mode.js';
import { type CompilerOptions, getEmitScriptTarget, ScriptTarget } from './options.js';
import { SyntaxKind } from './syntax-kind.js';
import { mark, timeline } from './timeline.js';

/**
 * The least text, in characters, of a container whose statements are shared (TSC_TS_SHARE_STATEMENTS;
 * 0 for none; 1, for tests, shares every file's and every top-level function's).
 * In `--fast` mode the default drops from 200_000 to 20_000 so mid-size tail files are also shared.
 */
export function sharedContainerThreshold(): number {
  const raw = process.env.TSC_TS_SHARE_STATEMENTS;
  if (raw !== undefined) {
    const n = Number(raw);
    if (n >= 0) return n;
  }
  return isFastMode() ? 40_000 : 200_000;
}

/** The words of a board: [0] the cursor, [1] the runs helpers took, [2] 1 once a checker found a diagnostic in the file. */
export const boardWords = 4;
/** The most statements a helper takes at once. */
const mostAtOnce = 64;

/** What the checker threads of a round are given: the boards' containers and their memory. */
export interface SharedStatementsData {
  /**
   * For each board: the file's index, the container selector (`-1`: the file, `s >= 0`: top-level
   * function `s`'s body, `-(s + 2) <= -2`: top-level class `s`'s members in `--fast` mode), and
   * the element count.
   */
  readonly keys: number[];
  readonly words: SharedArrayBuffer;
  /** Shared `symbolReferenceKinds` bitmask for `--fast` mode when `noUnusedLocals` / `noUnusedParameters` is on. */
  readonly refKinds: SharedArrayBuffer | undefined;
}

/**
 * The boards of the program's huge containers, or undefined when it has none: the files of `order` of
 * at least `sharedContainerThreshold()` characters, and in them the functions declared at the top of at least
 * as many (plus large top-level classes in `--fast` mode). A module only: the declarations at the top of a script are globals. Not a container whose
 * scope declares a name the emit of private identifiers reserves below ES2022: such a declaration is
 * checked against what every statement of its scope found.
 */
export function sharedStatementBoards(
  files: readonly SourceFile[],
  order: readonly number[],
  options: CompilerOptions,
  refKindCount = 0,
): SharedStatementsData | undefined {
  const threshold = sharedContainerThreshold();
  if (threshold === 0) return undefined;
  const fast = isFastMode();
  const minClassChars = fast ? Math.min(threshold, 12_000) : threshold;
  const reserves = getEmitScriptTarget(options) <= ScriptTarget.ES2021;
  const keys: number[] = [];
  for (const i of order) {
    if (i < 0) continue;
    const file = files[i]!;
    if (file.isDeclarationFile || file.text.length < minClassChars || file.externalModuleIndicator === undefined)
      continue;
    const statements = getStatements(file)!;
    if (reserves && declaresReservedName(file)) continue;
    if (file.text.length >= threshold && statements.length >= 2) keys.push(i, -1, statements.length);
    const isJs = file.scriptKind === ScriptKind.JS || file.scriptKind === ScriptKind.JSX;
    for (let s = 0; s < statements.length; s++) {
      const statement = statements.slots[statements.start + s]!;
      const len = statement.end - statement.pos;
      if (statement.kind === SyntaxKind.FunctionDeclaration && len >= threshold) {
        const body = getBody(statement);
        if (body === undefined || body.kind !== SyntaxKind.Block) continue;
        const inner = getStatements(body)!;
        if (inner.length < 2 || (reserves && declaresReservedName(statement))) continue;
        keys.push(i, s, inner.length);
      } else if (fast && !isJs && statement.kind === SyntaxKind.ClassDeclaration && len >= minClassChars) {
        const members = getMembers(statement);
        if (members === undefined || members.length < 2) continue;
        keys.push(i, -(s + 2), members.length);
      }
    }
  }
  if (keys.length === 0) return undefined;
  return {
    keys,
    words: new SharedArrayBuffer(4 * boardWords * (keys.length / 3)),
    refKinds: refKindCount > 0 ? new SharedArrayBuffer(4 * refKindCount) : undefined,
  };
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
  readonly refKinds: Int32Array | undefined;
  private readonly files: readonly SourceFile[];
  /** The board of each container, by node. */
  private readonly boards = new Map<Node, number>();
  /** File indices and SourceFile nodes that have at least one board. */
  private readonly fileSet = new Set<number>();
  private readonly fileNodes = new Set<SourceFile>();
  /** The boards this checker took statements of as a helper, and those in whose file it then had diagnostics. */
  readonly helped: number[] = [];
  readonly reporting: number[] = [];
  /** Unique file indices this checker took statements/members of as a helper. */
  readonly helpedFiles: number[] = [];

  constructor(data: SharedStatementsData, files: readonly SourceFile[]) {
    this.keys = data.keys;
    this.words = new Int32Array(data.words);
    this.refKinds = data.refKinds === undefined ? undefined : new Int32Array(data.refKinds);
    this.files = files;
    for (let b = 0; b < this.keys.length / 3; b++) {
      const fileIdx = this.keys[3 * b]!;
      this.fileSet.add(fileIdx);
      this.fileNodes.add(files[fileIdx]!);
      const container = this.container(b);
      if (container !== undefined) this.boards.set(container, b);
    }
  }

  hasFile(fileIndex: number): boolean {
    return this.fileSet.has(fileIndex);
  }

  hasFileNode(file: SourceFile): boolean {
    return this.fileNodes.has(file);
  }

  isClassBoard(b: number): boolean {
    return this.keys[3 * b + 1]! <= -2;
  }

  file(b: number): SourceFile {
    return this.files[this.keys[3 * b]!]!;
  }

  /** The container of board `b`: its file, the body of a top-level function, or a top-level class. */
  container(b: number): Node | undefined {
    const file = this.file(b);
    const s = this.keys[3 * b + 1]!;
    if (s === -1) return file;
    const statements = getStatements(file)!;
    if (s <= -2) return statements.slots[statements.start + (-s - 2)]!;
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
  const stopOnDiag = !isFastMode();
  for (;;) {
    const k = Atomics.add(words, at, 1);
    if (k >= count) break;
    checkSourceElement(c, statements.slots[statements.start + k]!);
    // A helper leaves the container to this checker once it has a diagnostic in the file: the file is
    // then checked again whole, and what a helper checks of it is checked for nothing.
    if (stopOnDiag && Atomics.load(words, at + 2) === 0 && c.diagnostics.forFile(file.fileName).length > 0)
      Atomics.store(words, at + 2, 1);
  }
  if (timeline && Atomics.load(words, at + 1) > 0)
    mark(`statements of ${file.fileName} shared: ${Atomics.load(words, at + 1)} runs taken by others`);
  return true;
}

/**
 * Checks the members of class `container` that no other checker has taken, in `--fast` mode,
 * and returns true; false when the class has no board.
 */
export function checkOwnClassMembers(c: Checker, shared: SharedStatements, container: Node, members: NodeList): boolean {
  const b = shared.boardOf(container);
  if (b < 0) return false;
  const words = shared.words;
  const at = boardWords * b;
  const count = members.length;
  const file = shared.file(b);
  const stopOnDiag = !isFastMode();
  for (;;) {
    const k = Atomics.add(words, at, 1);
    if (k >= count) break;
    checkClassMember(c, members.slots[members.start + k]!);
    if (stopOnDiag && Atomics.load(words, at + 2) === 0 && c.diagnostics.forFile(file.fileName).length > 0)
      Atomics.store(words, at + 2, 1);
  }
  if (timeline && Atomics.load(words, at + 1) > 0)
    mark(`members of ${file.fileName} shared: ${Atomics.load(words, at + 1)} runs taken by others`);
  return true;
}

/** Whether a container has statements left that a helper may take (`helpWithStatements`). */
export function statementsLeft(shared: SharedStatements): boolean {
  const words = shared.words;
  const keys = shared.keys;
  const fast = isFastMode();
  for (let b = 0; b < keys.length / 3; b++) {
    const at = boardWords * b;
    const cur = Atomics.load(words, at);
    if (fast) {
      if (cur > 0 && keys[3 * b + 2]! - cur > 1) return true;
    } else if (Atomics.load(words, at + 2) === 0 && keys[3 * b + 2]! - cur > 1) {
      return true;
    }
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
  const fast = isFastMode();
  let best = -1;
  let most = 1;
  for (let b = 0; b < keys.length / 3; b++) {
    const at = boardWords * b;
    const cur = Atomics.load(words, at);
    if (fast) {
      if (cur <= 0) continue;
    } else if (Atomics.load(words, at + 2) !== 0) {
      continue;
    }
    const left = keys[3 * b + 2]! - cur;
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
  const fileIndex = keys[3 * best]!;
  if (shared.helpedFiles.indexOf(fileIndex) < 0) shared.helpedFiles.push(fileIndex);
  const file = shared.file(best);
  const isClass = shared.isClassBoard(best);
  const items = isClass ? getMembers(shared.container(best)!)! : getStatements(shared.container(best)!)!;
  // As a range of a file's statements is checked (`checkSourceFileRange`): the statements, then what they
  // deferred; the checks that end the container and the file are its checker's.
  c.flowAnalysisDisabled = false;
  c.flowAnalysisDisabledBody = undefined;
  c.fileBeingChecked = file;
  const prevRef = c.sharedRefKinds;
  if (shared.refKinds !== undefined) c.sharedRefKinds = shared.refKinds;
  if (isClass) {
    for (let k = start; k < end; k++) checkClassMember(c, items.slots[items.start + k]!);
  } else {
    for (let k = start; k < end; k++) checkSourceElement(c, items.slots[items.start + k]!);
  }
  checkDeferredNodes(c, file);
  checkUnusedRenamedBindingElements(c);
  c.fileBeingChecked = undefined;
  produceDeferredDiagnostics(c);
  c.sharedRefKinds = prevRef;
  // Deferred nodes of a later run are queued again (checkNodeDeferred).
  c.nodeLinks(file).deferredNodes = undefined;
  c.flowAnalysisDisabled = false;
  c.flowAnalysisDisabledBody = undefined;
  if (c.diagnostics.forFile(file.fileName).length > 0) {
    if (!fast) Atomics.store(words, at + 2, 1);
    if (shared.reporting.indexOf(best) < 0) shared.reporting.push(best);
  }
  if (timeline) mark(`helped ${file.fileName} ${isClass ? 'members' : 'statements'} ${start}-${end}`);
  return true;
}
