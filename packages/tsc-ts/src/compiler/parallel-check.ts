/**
 * Checking on several threads (`--checkers N`).
 *
 * In scriptc builds the main thread starts N checker threads and only collects their results
 * (`mainThreadChecks`); under Node.js it is checker 0 and starts N-1. Checking a file is not
 * independent of the files its checker checked before it: a checker caches the types it resolves, and
 * where an infinitely circular instantiation (TS5115) is reported depends on that state. The checkers
 * therefore take files from the schedule's shared queue (`planSchedule`): the costliest files first,
 * groups of files that share costly declarations as a whole, then a range of neighboring files of its
 * own, then the end of other checkers' ranges where that makes them finish earlier, so the last heavy
 * files do not set the wall. What a run reports does not depend on that order: every file's
 * diagnostics and the threads' global diagnostics are sorted and deduplicated when the main thread
 * merges them (`sortAndDeduplicateDiagnostics`), and the declarations checkers share are resolved
 * before checking starts (the library pre-phase), so a run reports the same diagnostics however the
 * checkers' finishes interleave. An instantiation limit (`TS2589`, `TS5114`, `TS5115`) is the
 * exception: which checker reaches it, and at which node, follows what that checker resolved before,
 * so when one is reported the program is checked again on the fixed ranges (`planStaticSchedule`, the
 * schedule of `TSC_TS_CHECK_DYNAMIC=0`, whose assignment is a function of the program), and that
 * round is reported.
 * The threads send back the semantic diagnostics of their files (and under `noEmit` with declarations,
 * their declaration diagnostics) and their global diagnostics, and the main thread reports them like a
 * single checker would. When the program emits, each checker also emits the files it checks, right
 * after checking each one, as tsgo emits on its checkers, and sends back what it wrote
 * (`checkersEmit`).
 *
 * Emitting without checking reports no diagnostics, so those threads keep the schedule that balances
 * their work (`planSchedule`): the costliest files first, groups of files that share costly
 * declarations as a whole (`checkGroups`), then a range of neighboring files of its own, then the end
 * of other checkers' ranges where that makes them finish earlier (`takePosition`). Checkers beyond
 * tsgo's four stop when the process's memory nears its limit, and checkers 1-3 when it is about to
 * run out; the others take over their files (`retires`).
 *
 * In scriptc builds, threads share one program: the main thread computes the program's lazy caches,
 * publishes it with `@scriptc/threads` (the program becomes immutable and immortal, and threads
 * receive it by reference), and keeps the JSDoc that checking parses lazily in tables of each thread.
 * Checker threads publish their diagnostics back. Under Node.js, which copies what it posts, every
 * checker thread builds its own copy of the program from the command line instead, and the main
 * thread revives the diagnostics it receives against its own files.
 */
import { lazyLibrariesAllowed } from './lazy-libraries.js';
import { fastCheckerCap, isFastMode } from './fast-mode.js';
import {
  boardWords,
  helpWithStatements,
  SharedStatements,
  sharedStatementBoards,
  type SharedStatementsData,
  statementsLeft,
} from './shared-statements.js';
import { mark, markAt, timeline } from './timeline.js';
import type { Worker } from 'node:worker_threads';
import { publish, sharesPublishedGraphs } from '@scriptc/threads';
import { lastNodeIdValue } from './ast.js';
import {
  declarationDiagnosticsOfFile,
  EmitIndexes,
  HoldingWriter,
  type OutputWriter,
  ProgramEmitter,
} from './compile-program.js';
import {
  Diagnostic,
  DiagnosticFile,
  type DiagnosticFormatOptions,
  Diagnostics,
  formatDiagnostic,
  formattedReports,
  RepopulateInfo,
} from './diagnostics.js';
import { EmitOnly, EmitResult } from './emitter.js';
import { getEmitDeclarations, isIncremental } from './options.js';
import { DeclarationSignatureWriter } from './incremental.js';
import { useLazyJSDocTable } from './parser.js';
import type { CheckedProgram } from './program-checker.js';
import { type Program, sortAndDeduplicateDiagnostics } from './program.js';
import type { SourceFile } from './ast.js';
import { SyntaxKind } from './syntax-kind.js';
import { isDeclarationStatementKind } from './binder-utilities.js';
import { maxSharedVarianceId, varianceWords } from './shared-variances.js';
import { disposeChecker } from './checker.js';
import { InternalSymbolName, lastSymbolIdValue } from './symbol.js';
import { getExportsOfModule, shareMergedGlobals } from './checker-symbols.js';
import { checkUnusedIdentifiers } from './checker-unused.js';
import { availableCpus, cgroupMemoryLimit } from './cgroup.js';
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { checkerAssociation, localityCheckerAssociation } from './checker-association.js';
import { getDirectoryPath } from './path.js';
import {
  forbiddenWords,
  isForbidden,
  maxSharingCheckers,
  numberLogSize,
  recordTableSize,
  resultTableSize,
  shareStatColumns,
  shareStatExport,
  shareStatPosted,
  shareStatSaved,
  shareStatTranslation,
  shareStatTranslated,
  resolveLibrarySlice,
  stringLogSize,
  usedStride,
  waitForLibrarySlices,
  type ThreadSharingData,
} from './shared-results.js';
import {
  autoCheckers,
  Automaticity,
  CheckSignals,
  checkersPolicy,
  decideCheck,
  learns,
  libraryBoundCount,
  maxAutoCheckers,
  minSharingCheckers,
  sharePin,
  sharingCandidate,
  sharingPeakShare,
  Source,
  tsgoCheckers,
  type CheckDecision,
  type CheckFit,
  type RunConfig,
} from './run-config.js';
import type { RecordShape } from './run-records.js';

// The tests of the scheduler read these here, next to the plans they choose between.
export { autoCheckers, libraryBoundCount };

/** Keeps the standalone import-graph association available in CLI-entrypoint builds. */
export { checkerAssociation };

/**
 * `TSC_TS_SHARE` for a run without a run configuration (the emit threads, which share no program to
 * translate against): `1` shares, `0` does not, and unset shares nothing (`sharePin`).
 */
const shareThreads = sharePin(process.env);

/**
 * TSC_TS_SHARE_STOP_AT_MS: `t` or `t:level` stops a sharing run's sharing `t` milliseconds in, whatever
 * the run's numbers say, to check the switch: `2` (the default) stops posting and translating, `1`
 * stops posting. Testing only.
 */
function shareStopHook(): { readonly at: number; readonly level: number } | undefined {
  const value = process.env.TSC_TS_SHARE_STOP_AT_MS;
  if (value === undefined || value === '') return undefined;
  const colon = value.indexOf(':');
  const at = Number(colon < 0 ? value : value.substring(0, colon));
  if (!Number.isFinite(at) || at < 0) return undefined;
  return { at, level: colon >= 0 && value.substring(colon + 1) === '1' ? 1 : 2 };
}

const shareStop = shareStopHook();

/**
 * The window a run without a configuration uses before the main thread weighs what sharing saved against
 * what it cost (`sharingNumbers`): 300 ms. A run with one uses the larger of 200 ms and a tenth of the
 * check time its record measured (`RunConfig.shareWindowMs`, `shareWindowOf`).
 */
const shareWindowMs = 300;

/** With TSC_TS_CHECKERS_TRACE: the process's resident and peak resident set in MB (Linux), else 0. */
export function residentMB(): number[] {
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const rss = /VmRSS:\s+(\d+)/.exec(status);
    const hwm = /VmHWM:\s+(\d+)/.exec(status);
    return [rss === null ? 0 : Math.round(Number(rss[1]) / 1024), hwm === null ? 0 : Math.round(Number(hwm[1]) / 1024)];
  } catch {
    return [0, 0];
  }
}

/**
 * Starts checker thread `index` (main.ts owns the worker entry point). `program` is the shared,
 * published program in scriptc builds and `undefined` under Node.js; ids continue above `nodeIds` and
 * `symbolIds`. `reserved` are the positions of a group the thread's predecessor on `index` left
 * (`CheckerResult.reserved`). With `emits` false the thread doesn't emit the files it checks, where
 * the main thread emits the program (`checkersEmit`). `emitKinds`, by file index, is what the emit of
 * each file includes (an `EmitOnly`, or -1 for none) where not every output of every file is emitted
 * (an incremental program's rebuild); `undefined` for all of them. `units` are the statement ranges of
 * declaration files the order has positions for (`CheckPlan.units`). `globalsInFileDiagnostics` is the main
 * thread's `CheckedProgram.globalsInFileDiagnostics`.
 */
export type CheckerSpawn = (
  program: Program | undefined,
  index: number,
  counter: SharedArrayBuffer,
  order: number[],
  nodeIds: number,
  symbolIds: number,
  reserved: number[],
  emits: boolean,
  emitKinds: number[] | undefined,
  checking: boolean,
  units: number[],
  globalsInFileDiagnostics: boolean,
  sharing: ThreadSharingData | undefined,
  statements: SharedStatementsData | undefined,
) => Worker;

export class ParallelCheck {
  /** Set where checker threads can be started. */
  spawn: CheckerSpawn | undefined = undefined;
  /**
   * Starts the threads `spawn` made, together, where a host can start several at the cost of one
   * (`startThreads`): `spawn` then returns threads that are not started. Undefined where `spawn`
   * starts each thread itself.
   */
  together: ((workers: readonly Worker[]) => void) | undefined = undefined;
  /** Pre-warms `count` idle checker workers while the main thread merges globals and plans. */
  prewarm: ((count: number, totalChars: number) => void) | undefined = undefined;
  /** Takes a pre-warmed checker worker and posts its `CheckerThreadData`, or undefined if none left. */
  takeWarm: ((
    program: Program | undefined,
    index: number,
    counter: SharedArrayBuffer,
    order: number[],
    nodeIds: number,
    symbolIds: number,
    reserved: number[],
    emits: boolean,
    emitKinds: number[] | undefined,
    checking: boolean,
    units: number[],
    globalsInFileDiagnostics: boolean,
    sharing: ThreadSharingData | undefined,
    statements: SharedStatementsData | undefined,
  ) => Worker | undefined) | undefined = undefined;
  /** Terminates any unused pre-warmed checker workers. */
  drainWarm: (() => void) | undefined = undefined;
  /**
   * On a checker thread: tells the thread that started it that this checker made an instantiation-limit
   * hit (`limitHitMessage`). The round of the shared queue is unusable from the first hit on
   * (`startParallelCheck`), so the main thread ends it there instead of at its end. Undefined where
   * threads cannot post it.
   */
  limitHit: (() => void) | undefined = undefined;
  /** Where checkers write the files they emit (`checkersEmit`); set where they can write files. */
  writer: OutputWriter | undefined = undefined;
}

export const parallelCheck = new ParallelCheck();

/** What a checker thread posts at its first instantiation-limit hit (`ParallelCheck.limitHit`). */
export const limitHitMessage = { limitHit: true };

/**
 * Whether a round of the shared queue ends at its first instantiation-limit hit (TSC_TS_LIMIT_END=0 lets
 * it run to its end, as before). Either way the program is checked again on the fixed ranges and that
 * round is reported: what ends early is work whose results are not used.
 */
const endsAtLimit: boolean = process.env.TSC_TS_LIMIT_END !== '0';

/**
 * What a checker thread sends back: the files it checked (indices) with their semantic diagnostics,
 * their declaration diagnostics when the program reports them without emitting, and the results of
 * emitting them when it emits them (`checkersEmit`).
 */
export class CheckerResult {
  constructor(
    readonly index: number,
    readonly files: number[],
    readonly diagnostics: Diagnostic[][],
    readonly declarations: Diagnostic[][],
    readonly globals: Diagnostic[],
    readonly checkTime: number,
    /**
     * With TSC_TS_CHECKERS_TRACE: wall clock (ms since the epoch) when the thread started, when its
     * checker was ready and when it finished; types and instantiations it created; thread CPU ms
     * (user, system); process RSS MB when it finished.
     */
    readonly stats: number[],
    /** Whether the thread stopped at its file limit (`recycleFiles`) with files possibly left. */
    readonly more: boolean = false,
    /** The positions of a group the thread took and had not checked when it stopped at its file limit. */
    readonly reserved: number[] = [],
    readonly emits: EmitResult[] = [],
    /** The statement ranges of declaration files it checked (`rangeUnits`). */
    readonly units: number[] = [],
    /** Those of `units` after which its checker had diagnostics in their file (`checkSourceFileRange`). */
    readonly reportingUnits: number[] = [],
    /**
     * The types, instantiations and transient symbols its checker created, which `--diagnostics` adds to
     * the main thread's (`CheckedProgram.addCheckerCounts`); empty for a result without a checker of its own.
     */
    readonly counts: number[] = [],
    /**
     * Instantiation-limit hits its checker made (`Checker.instantiationLimitHits`), reported or suppressed.
     * A hit primes the checker's caches, so a round with any hit is checked again on the fixed ranges.
     */
    readonly limitHits: number = 0,
    /**
     * The boards of huge containers it took statements of as a helper (shared-statements.ts), and those in
     * whose file its checker then had diagnostics.
     */
    readonly helped: number[] = [],
    readonly helpedReporting: number[] = [],
    /** In `--fast` mode: file indices this helper found diagnostics in, and those raw diagnostics. */
    readonly helpedDiagFiles: number[] = [],
    readonly helpedDiagnostics: Diagnostic[][] = [],
    readonly starConflictFiles: string[] | undefined = undefined,
  ) {}
}

/**
 * Whether checker threads send their results as plain data (`PackedResult`), which the message
 * copies, instead of publishing them (TSC_TS_REGION, default on in scriptc builds). Then nothing a
 * checker thread allocated is reachable from another thread, and the scriptc runtime discards the
 * thread's whole heap when it ends: a finished or retired checker returns its memory.
 */
export const packsResults: boolean = sharesPublishedGraphs && process.env.TSC_TS_REGION !== '0';

/**
 * The number of files after which a checker thread ends and a new one takes over its schedule
 * index (TSC_TS_RECYCLE=n; 0, the default, for none). A new checker starts empty, so with packed
 * results the old one's types, links and caches go back to the system.
 */
export const recycleFiles: number = Math.max(0, Number(process.env.TSC_TS_RECYCLE ?? '0') | 0);

/**
 * A `CheckerResult` as plain data. `nums` holds, in order, the diagnostic lists of `files`, the
 * declaration diagnostic lists, the global diagnostics and the emit results, each list as a count
 * followed by that many items. A diagnostic is file name (an index into `strs`, -1 for none), file
 * text (index, -1 when the program has the file), pos, end, code, category, message,
 * skippedOnNoEmit, the argument count and indices, its repopulate kind (0 for none) followed by the
 * module reference (index), mode and package name (index) of other kinds, then its message chain and
 * related information as lists. A diagnostic of a reported list (the files' diagnostic and declaration
 * diagnostic lists, the global diagnostics and an emit result's diagnostics) is followed by its text in
 * the main thread's report format (`Diagnostic.formatted`, an index, -1 for none). An emit result is
 * emitSkipped, the emitted files, errors and unsupported files as lists of indices, then its
 * diagnostics and its declaration signatures as a list of indices. `files` and `nums` are typed
 * arrays, which postMessage copies as one block of memory each; it copies an array of numbers element
 * by element.
 */
export type PackedResult = {
  readonly index: number;
  readonly files: Int32Array;
  readonly nums: Int32Array;
  readonly strs: string[];
  readonly checkTime: number;
  readonly stats: number[];
  readonly more: boolean;
  readonly reserved: number[];
  readonly units: Int32Array;
  readonly reportingUnits: Int32Array;
  readonly counts: number[];
  readonly limitHits: number;
  readonly starConflictFiles: string[] | undefined;
  readonly helped: number[];
  readonly helpedReporting: number[];
  readonly helpedDiagFiles: Int32Array;
};

class ResultPacker {
  readonly nums: number[] = [];
  readonly strs: string[] = [];
  private readonly indices = new Map<string, number>();

  constructor(
    private readonly program: Program,
    /** The main thread's report format, which this thread formats the reported diagnostics in. */
    private readonly format: DiagnosticFormatOptions | undefined,
  ) {}

  private str(text: string): number {
    let k = this.indices.get(text);
    if (k === undefined) {
      k = this.strs.length;
      this.strs.push(text);
      this.indices.set(text, k);
    }
    return k;
  }

  list(diagnostics: readonly Diagnostic[]): void {
    this.nums.push(diagnostics.length);
    for (const d of diagnostics) this.diagnostic(d);
  }

  /** A list the main thread reports: each diagnostic with its text in the report format. */
  reported(diagnostics: readonly Diagnostic[]): void {
    const nums = this.nums;
    const format = this.format;
    nums.push(diagnostics.length);
    for (const d of diagnostics) {
      this.diagnostic(d);
      if (format === undefined) nums.push(-1);
      else {
        nums.push(this.strs.length);
        this.strs.push(formatDiagnostic(d, format));
      }
    }
  }

  private strList(texts: readonly string[]): void {
    this.nums.push(texts.length);
    for (const text of texts) this.nums.push(this.str(text));
  }

  emit(result: EmitResult): void {
    this.nums.push((result.emitSkipped ? 1 : 0) | (result.declarationTransformed ? 2 : 0));
    this.strList(result.emittedFiles);
    this.strList(result.errors);
    this.strList(result.unsupported);
    this.reported(result.diagnostics);
    this.strList(result.declarationSignatures);
    this.strList(result.heldOutputs);
  }

  private diagnostic(d: Diagnostic): void {
    const nums = this.nums;
    const file = d.file;
    if (file === undefined) nums.push(-1, -1);
    else
      nums.push(
        this.str(file.fileName),
        this.program.getSourceFile(file.fileName) === undefined ? this.str(file.text) : -1,
      );
    nums.push(d.pos, d.end, d.code, d.category, d.message, d.skippedOnNoEmit ? 1 : 0, d.args.length);
    for (const arg of d.args) nums.push(this.str(arg));
    const repopulate = d.repopulateInfo;
    if (repopulate === undefined) nums.push(0);
    else
      nums.push(
        repopulate.kind,
        this.str(repopulate.moduleReference),
        repopulate.mode,
        this.str(repopulate.packageName),
      );
    this.list(d.messageChain);
    this.list(d.relatedInformation);
  }
}

/** Packs `result` (on the checker thread) for `postMessage`. */
export function packResult(result: CheckerResult, program: Program): PackedResult {
  const packer = new ResultPacker(program, formattedReports.format);
  for (const list of result.diagnostics) packer.reported(list);
  packer.nums.push(result.declarations.length);
  for (const list of result.declarations) packer.reported(list);
  packer.reported(result.globals);
  packer.nums.push(result.emits.length);
  for (const emit of result.emits) packer.emit(emit);
  packer.nums.push(result.helpedDiagnostics.length);
  for (const list of result.helpedDiagnostics) packer.reported(list);
  return {
    index: result.index,
    files: Int32Array.from(result.files),
    nums: Int32Array.from(packer.nums),
    strs: packer.strs,
    checkTime: result.checkTime,
    stats: result.stats,
    more: result.more,
    reserved: result.reserved,
    units: Int32Array.from(result.units),
    reportingUnits: Int32Array.from(result.reportingUnits),
    counts: result.counts,
    limitHits: result.limitHits,
    starConflictFiles: result.starConflictFiles,
    helped: result.helped,
    helpedReporting: result.helpedReporting,
    helpedDiagFiles: Int32Array.from(result.helpedDiagFiles),
  };
}

/** Rebuilds a packed result on the main thread against `program`'s files. */
class ResultUnpacker {
  private at = 0;

  constructor(
    private readonly packed: PackedResult,
    private readonly program: Program,
    private readonly files: Map<string, DiagnosticFile>,
  ) {}

  private next(): number {
    return this.packed.nums[this.at++]!;
  }

  count(): number {
    return this.next();
  }

  list(): Diagnostic[] {
    const n = this.next();
    const result: Diagnostic[] = [];
    for (let k = 0; k < n; k++) result.push(this.diagnostic());
    return result;
  }

  /** A list `ResultPacker.reported` packed. */
  reported(): Diagnostic[] {
    const n = this.next();
    const result: Diagnostic[] = [];
    for (let k = 0; k < n; k++) {
      const d = this.diagnostic();
      const text = this.next();
      if (text >= 0) d.formatted = this.packed.strs[text]!;
      result.push(d);
    }
    return result;
  }

  private diagnostic(): Diagnostic {
    const strs = this.packed.strs;
    const name = this.next();
    const text = this.next();
    let file: DiagnosticFile | undefined = undefined;
    if (name >= 0) {
      const fileName = strs[name]!;
      file = this.files.get(fileName);
      if (file === undefined) {
        file =
          text >= 0
            ? new DiagnosticFile(fileName, strs[text]!)
            : this.program.getSourceFile(fileName)!.diagnosticFile();
        this.files.set(fileName, file);
      }
    }
    const pos = this.next();
    const end = this.next();
    const code = this.next();
    const category = this.next();
    const message = this.next();
    const skipped = this.next() === 1;
    const argc = this.next();
    const args: string[] = [];
    for (let k = 0; k < argc; k++) args.push(strs[this.next()]!);
    const result = new Diagnostic(file, pos, end, message, args);
    result.code = code;
    result.category = category;
    result.skippedOnNoEmit = skipped;
    const kind = this.next();
    if (kind !== 0) {
      const moduleReference = strs[this.next()]!;
      const mode = this.next();
      result.repopulateInfo = new RepopulateInfo(kind, moduleReference, mode, strs[this.next()]!);
    }
    result.messageChain = this.list();
    result.relatedInformation = this.list();
    return result;
  }

  private strList(into: string[]): void {
    const n = this.next();
    for (let k = 0; k < n; k++) into.push(this.packed.strs[this.next()]!);
  }

  emit(): EmitResult {
    const result = new EmitResult();
    const flags = this.next();
    result.emitSkipped = (flags & 1) !== 0;
    result.declarationTransformed = (flags & 2) !== 0;
    this.strList(result.emittedFiles);
    this.strList(result.errors);
    this.strList(result.unsupported);
    for (const d of this.reported()) result.diagnostics.push(d);
    this.strList(result.declarationSignatures);
    this.strList(result.heldOutputs);
    return result;
  }
}

export function unpackResult(
  packed: PackedResult,
  program: Program,
  files: Map<string, DiagnosticFile>,
): CheckerResult {
  const unpacker = new ResultUnpacker(packed, program, files);
  const diagnostics: Diagnostic[][] = [];
  for (let k = 0; k < packed.files.length; k++) diagnostics.push(unpacker.reported());
  const declarations: Diagnostic[][] = [];
  const nd = unpacker.count();
  for (let k = 0; k < nd; k++) declarations.push(unpacker.reported());
  const globals = unpacker.reported();
  const emits: EmitResult[] = [];
  const ne = unpacker.count();
  for (let k = 0; k < ne; k++) emits.push(unpacker.emit());
  const helpedDiagnostics: Diagnostic[][] = [];
  const nh = unpacker.count();
  for (let k = 0; k < nh; k++) helpedDiagnostics.push(unpacker.reported());
  return new CheckerResult(
    packed.index,
    Array.from(packed.files),
    diagnostics,
    declarations,
    globals,
    packed.checkTime,
    packed.stats,
    packed.more,
    packed.reserved,
    emits,
    Array.from(packed.units),
    Array.from(packed.reportingUnits),
    packed.counts,
    packed.limitHits,
    packed.helped,
    packed.helpedReporting,
    Array.from(packed.helpedDiagFiles),
    helpedDiagnostics,
    packed.starConflictFiles,
  );
}

/**
 * Whether checkers also compute declaration diagnostics: under `noEmit` with declarations, reporting
 * collects them for every file (getDiagnosticsOfProgram), and tsgo computes them per file on its
 * checkers too. Otherwise they come from emitting.
 */
function checkersReportDeclarations(checked: CheckedProgram): boolean {
  const options = checked.program.options;
  return options.noEmit === true && getEmitDeclarations(options);
}

/**
 * Records in the shared schedule that a checked file has diagnostics, which under `noEmitOnError`
 * keeps the program from emitting: checkers stop emitting the files they check.
 */
function blockEmit(schedule: Int32Array): void {
  Atomics.store(schedule, schedule.length - 1, 1);
}

function blocksEmit(schedule: Int32Array): boolean {
  return Atomics.load(schedule, schedule.length - 1) !== 0;
}

/**
 * Whether checkers emit the files they check, each right after checking it (where they can write
 * files): unless the program doesn't emit. The checker that checked a file has its types at hand, and
 * its declarations print as on the checker tsgo emits the file with. Under `noEmitOnError`, which
 * makes emit wait for every file's diagnostics, they hold the outputs (`EmitResult.heldOutputs`) for
 * the main thread, which writes them if there are no errors. The main thread emits the files no
 * checker emitted. With `emits` false checkers don't emit.
 */
function checkersEmit(checked: CheckedProgram, emits: boolean): boolean {
  const options = checked.program.options;
  return emits && parallelCheck.writer !== undefined && options.noEmit !== true && options.listFilesOnly !== true;
}

/**
 * The number of checker threads for `checkers` (`--checkers`), or 1 to check on this thread. Without
 * the option, native builds follow the checker policy (with `program`, the memory estimate of `auto`
 * applies); under Node.js, where every thread builds its own copy of the program, tsc-ts checks on
 * one thread.
 */
export function checkerThreads(
  checkers: number | undefined,
  singleThreaded: boolean | undefined,
  program?: Program,
): number {
  if (parallelCheck.spawn === undefined || singleThreaded === true) return 1;
  const count = checkers ?? defaultCheckers(program);
  return count > 1 ? Math.min(Math.floor(count), 256) : 1;
}

function defaultCheckers(program: Program | undefined): number {
  if (!sharesPublishedGraphs) return 1;
  if (program !== undefined && checksLittle(program)) return 1;
  if (checkersPolicy(process.env) === 'fixed') return tsgoCheckers;
  const cpus = Math.min(availableCpus(), maxAutoCheckers);
  return autoCheckers(cpus, program === undefined ? Number.MAX_SAFE_INTEGER : memoryCheckers(program));
}

/**
 * The most text of the files to check, in characters, of a program checked on this thread without
 * `--checkers`: starting checker threads and sharing the program with them takes about 10 ms on 16
 * CPUs, more than checking that much.
 */
const littleText = 20_000;

/**
 * Whether `program` has less than `littleText` characters to check, not counting the declaration
 * files `skipLibCheck` skips or the libraries that ship with the compiler (not checked).
 */
function checksLittle(program: Program): boolean {
  const options = program.options;
  let text = 0;
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile && options.skipLibCheck === true) continue;
    if (
      lazyLibrariesAllowed() &&
      program.isShippedDefaultLibrary(file.path) &&
      !program.checksShippedDefaultLibraries()
    )
      continue;
    text += file.end;
    if (text >= littleText) return false;
  }
  return true;
}

/**
 * The program's memory per character of source text, where it can't be measured (`residentBytes`):
 * 23-28 bytes on the benchmark apps when checking starts (parse threads' arenas included).
 */
const programBytesPerChar = 32;

/**
 * What the first checker adds, as a share of the program's memory: measured 0.24 (tRPC), 0.7-0.9
 * (TypeORM, Playwright, Excalidraw), 1.0 (VS Code) and 1.4 (Sentry). The first checker needs this
 * whatever the count, so the estimate mostly decides how many further checkers fit; programs above
 * it stay within memory by retiring checkers (`retires`).
 */
const firstCheckerShare = 1;

/**
 * What each further checker adds, per character of declaration files, for a typical program:
 * measured 6 bytes for VS Code, 9 for Excalidraw, 15 for Sentry and up to 31 for T3 Code's
 * Effect-based projects (every checker resolves the declarations its files use; under 2 for tRPC).
 */
const checkerBytesPerDeclarationChar = 24;

/** The share of the memory limit that checking may use (`checkersFittingMemory`, `retires`). */
const memoryShare = 0.85;

/**
 * The share of the memory limit at which even checkers 1-3 retire, to finish on fewer threads rather
 * than run out of memory (`retires`).
 */
const lastResortShare = 0.95;

/**
 * The most checkers whose estimated peak memory fits `memoryShare` of the memory limit, of `memory`
 * bytes, for a program of `programBytes` (`firstCheckerShare`, `checkerBytesPerDeclarationChar`);
 * at least 1.
 */
export function checkersFittingMemory(
  programBytes: number,
  declarationChars: number,
  memory: number,
  peakShare: number = 1,
): number {
  const peak = programBytes * (1 + firstCheckerShare) * peakShare;
  const perChecker = Math.max(1, declarationChars * checkerBytesPerDeclarationChar * peakShare);
  return Math.max(1, 1 + Math.floor((memoryShare * memory - peak) / perChecker));
}

/**
 * The memory this process may use, in bytes: the smallest of the total, its constrained memory, and
 * the limits of its cgroup (`cgroupMemoryLimit`).
 */
export function memoryLimit(): number {
  let limit = totalmem();
  const constrained = process.constrainedMemory();
  if (constrained > 0 && constrained < limit) limit = constrained;
  const cgroup = cgroupMemoryLimit();
  if (cgroup > 0 && cgroup < limit) limit = cgroup;
  return limit;
}

/** The program whose text lengths `textLengths` holds. */
let lengthsProgram: Program | undefined = undefined;
let lengthsOfProgram: number[] = [];

/**
 * The text length of each of `program`'s files, by index, computed once per program: a file's `end`,
 * the length the parser found. In scriptc builds a thread caches the UTF-16 length of only the few
 * non-ASCII strings it read last, so reading a non-ASCII file's `text.length` scans its text.
 */
export function textLengths(program: Program): number[] {
  if (lengthsProgram !== program) {
    const lengths: number[] = [];
    for (const file of program.getSourceFiles()) lengths.push(file.end);
    lengthsProgram = program;
    lengthsOfProgram = lengths;
  }
  return lengthsOfProgram;
}

/**
 * The most checkers whose estimated peak memory fits (`checkersFittingMemory`), for `program`: its
 * memory is this process's resident memory now (it is parsed and bound, and nothing is checked yet),
 * or an estimate from its text where that is unknown.
 */
export function memoryCheckers(program: Program): number {
  const estimate = memoryEstimate(program);
  const fit = checkersFittingMemory(estimate.programBytes, estimate.declarationChars, estimate.memory);
  if (process.env.TSC_TS_CHECKERS_TRACE !== undefined)
    process.stderr.write(
      `checkers: ${estimate.chars} source chars (${estimate.declarationChars} in declaration files), program ${Math.round(estimate.programBytes / 1048576)}MB${estimate.resident > 0 ? '' : ' (estimated)'}, memory ${Math.round(estimate.memory / 1048576)}MB fits ${fit} checkers\n`,
    );
  return fit;
}

/** What the memory fit reads of a program: its text, the declarations in it, and this process's memory. */
interface MemoryEstimate {
  readonly chars: number;
  readonly declarationChars: number;
  readonly programBytes: number;
  /** Whether `programBytes` is the resident set (`0` where it is an estimate from the text). */
  readonly resident: number;
  readonly memory: number;
}

/** The memory estimate of `program`, of its text (`textLengths`, computed once) and this process's memory. */
function memoryEstimate(program: Program): MemoryEstimate {
  let chars = 0;
  let declarationChars = 0;
  const files = program.getSourceFiles();
  const length = textLengths(program);
  for (let i = 0; i < files.length; i++) {
    chars += length[i]!;
    if (files[i]!.isDeclarationFile) declarationChars += length[i]!;
  }
  const resident = residentBytes();
  return {
    chars,
    declarationChars,
    programBytes: resident > 0 ? resident : chars * programBytesPerChar,
    resident,
    memory: memoryLimit(),
  };
}

/**
 * The checkers a run admits: `wanted` (`--checkers`, or the count a rule chose), cut to what the
 * memory estimate fits (`checkersFittingMemory`), but never below tsgo's four. A pin is a maximum,
 * not a mandate: on a host where starting every pinned checker would peak into the memory limit, the
 * run starts the checkers that fit and the rest of the plan's files wait for them (`planStaticSchedule`
 * still fixes each file's checker before checking starts, so diagnostics stay deterministic).
 */
export function admittedCheckers(wanted: number, fit: number): number {
  return wanted <= tsgoCheckers ? wanted : Math.max(tsgoCheckers, Math.min(wanted, fit));
}

/**
 * The checkers whose estimated peak memory fits `program` (`checkersFittingMemory`), without sharing and
 * with the peak sharing adds (`sharingPeakShare`), which the sharing rule requires of the count it keeps.
 */
export function memoryFit(program: Program): CheckFit {
  const estimate = memoryEstimate(program);
  return {
    sharing: checkersFittingMemory(estimate.programBytes, estimate.declarationChars, estimate.memory, sharingPeakShare),
  };
}

/**
 * The files to check, costliest first, ties in program order. A file's estimated cost is its text
 * length plus a share of the declaration files it makes its checker resolve: for each unchecked
 * declaration file it imports, the text length of everything that file reaches through imports,
 * divided by the number of checked files importing it (each checker resolves a library once, so a
 * library many files import costs little per file, while one only a single small file imports, like
 * a server framework's types under an adapter, makes that file one of the most expensive).
 */
export function checkOrder(checked: CheckedProgram): number[] {
  return costOrder(checked).order;
}

/** The files to check, in program order: what a static schedule spreads over the checkers. */
export function checkedFiles(checked: CheckedProgram): number[] {
  const files = checked.program.getSourceFiles();
  const only = checked.checkOnly;
  const order: number[] = [];
  for (let i = 0; i < files.length; i++)
    if (!checked.skipTypeChecking(files[i]!) && (only === undefined || only.has(files[i]!))) order.push(i);
  return order;
}

/**
 * What the signals rules read of a program's files (`checkSignals`): the files to check, the
 * unchecked modules each imports, and the program files each imports. It leaves out the estimated
 * file and library costs for the schedules, which walk every unchecked module a file's imports reach.
 */
class CheckStructure {
  constructor(
    /** The files to check (indices into the program files), in program order. */
    readonly order: number[],
    /** The libraries (indices) each file of `order` imports, by index. */
    readonly libraries: number[][],
    /** The program files (indices) each file imports (`ProcessedFiles.addedFiles`), by index. */
    readonly imports: readonly (readonly number[])[],
  ) {}
}

/** The estimated costs of checking a program's files (`checkOrder`). */
class CheckCosts {
  constructor(
    /** The files to check (indices into the program files), costliest first. */
    readonly order: number[],
    /** The estimated cost of each file, by index. */
    readonly cost: number[],
    /** The libraries (indices) each file of `order` imports, by index. */
    readonly libraries: number[][],
    /** The cost of a library's own text, by index. */
    readonly libraryCost: number[],
    /** What resolving a library root costs a checker the first time (`libraryFirstUseShare` of the text it reaches). */
    readonly libraryReachCost: number[],
    /** Bounded transitive library closures by root, or `undefined` when the closure budget was exceeded. */
    readonly libraryReach: ReadonlyMap<number, Int32Array> | undefined,
    /** The program files (indices) each file imports (`ProcessedFiles.addedFiles`), by index. */
    readonly imports: readonly (readonly number[])[],
  ) {}
}

/** What each file of `order` imports, without the estimated costs (`CheckStructure`). */
function checkStructure(checked: CheckedProgram, order: number[] = checkedFiles(checked)): CheckStructure {
  const program = checked.program;
  const files = program.getSourceFiles();
  const checkedFile: boolean[] = [];
  for (let i = 0; i < files.length; i++) checkedFile.push(false);
  for (const i of order) checkedFile[i] = true;
  // Libraries: unchecked modules that are not default libraries (globals every checker has).
  const isLibrary = (i: number): boolean =>
    !checkedFile[i]! && !program.isSourceFileDefaultLibrary(files[i]!.path) && isExternalModuleFile(files[i]!);
  const edges = program.addedFiles();
  const libraries: number[][] = [];
  for (let i = 0; i < files.length; i++) libraries.push([]);
  for (const i of order) {
    const own = libraries[i]!;
    for (const k of edges[i]!) if (isLibrary(k) && own.indexOf(k) < 0) own.push(k);
  }
  // The fixed-range plan depends on these exact edges. Adding the imports
  // of checked wrappers only in fast mode can change which file reaches a
  // depth limit, even when the checker count is pinned.
  return new CheckStructure(order, libraries, edges);
}

function costOrder(
  checked: CheckedProgram,
  structure: CheckStructure = checkStructure(checked),
  closureBudget = maxLibraryClosureEntries,
): CheckCosts {
  const order = structure.order.slice();
  const costs = checkCosts(checked, structure, closureBudget, order);
  const cost = costs.cost;
  order.sort((a, b) => cost[b]! - cost[a]! || a - b);
  return costs;
}

/** How much of a library's text counts as checking cost of the files importing it. */
const libraryCostShare = 0.25;

/**
 * How much of a library's text counts as the cost of a checker resolving it for the first time, in
 * the steals of `takeCheapestEnd`: all of it. A checker pays that once for all the files importing
 * the library, so the estimate of each file counts only a share (`libraryCostShare`); but a thief
 * that takes files whose libraries it has not resolved pays for them all at once. Counted at a
 * quarter, the end of a range was often taken in pieces by checkers that each paid for the
 * library again: Playwright's 41 MCP tool files (zod, its MCP SDK and Playwright's own types)
 * went to up to seven checkers, each paying 100-260 ms before its first tool file checked, often
 * at the very end.
 */
const libraryFirstUseShare = 1;

/** Maximum total library indices retained across all root closures during static planning. */
const maxLibraryClosureEntries = 65_536;

/** The estimated cost of checking each file of `structure.order` (indices into the program files). */
function checkCosts(
  checked: CheckedProgram,
  structure: CheckStructure,
  closureBudget = maxLibraryClosureEntries,
  order: number[] = structure.order,
): CheckCosts {
  const program = checked.program;
  const files = program.getSourceFiles();
  const librariesOf = structure.libraries;
  const cost: number[] = [];
  const libraryReachCost: number[] = [];
  for (let i = 0; i < files.length; i++) {
    cost.push(0);
    libraryReachCost.push(0);
  }
  const length = textLengths(program);
  for (const i of order) cost[i] = length[i]!;
  const checkedFile = new Uint8Array(files.length);
  for (const i of order) checkedFile[i] = 1;
  // Libraries: unchecked modules that are not default libraries (globals every checker has).
  const isLib = new Uint8Array(files.length);
  for (let i = 0; i < files.length; i++) {
    if (checkedFile[i] === 0 && isExternalModuleFile(files[i]!) && !program.isSourceFileDefaultLibrary(files[i]!.path))
      isLib[i] = 1;
  }
  // The files each file imports: those it added to the program (`ProcessedFiles.addedFiles`).
  const edges = structure.imports;
  const importers = new Map<number, number>();
  for (const i of order) for (const k of librariesOf[i]!) importers.set(k, (importers.get(k) ?? 0) + 1);
  // The text length of the libraries each library reaches (itself included).
  const reach = new Map<number, number>();
  const libraryReach = new Map<number, Int32Array>();
  let closureEntries = 0;
  let closureExceeded = closureBudget <= 0;
  const reachOf = (root: number): number => {
    let total = reach.get(root);
    if (total !== undefined) return total;
    total = 0;
    const seen = new Set<number>([root]);
    const stack = [root];
    while (stack.length > 0) {
      const k = stack.pop()!;
      total += length[k]!;
      for (const t of edges[k]!)
        if (!seen.has(t) && isLib[t] !== 0) {
          seen.add(t);
          stack.push(t);
        }
    }
    reach.set(root, total);
    if (!closureExceeded) {
      if (closureEntries + seen.size <= closureBudget) {
        const list = new Int32Array(seen.size);
        let at = 0;
        for (const id of seen) list[at++] = id;
        libraryReach.set(root, list);
        closureEntries += seen.size;
      } else {
        closureExceeded = true;
        libraryReach.clear();
      }
    }
    return total;
  };
  for (let n = 0; n < order.length; n++) {
    const i = order[n]!;
    let share = 0;
    for (const k of librariesOf[i]!) {
      libraryReachCost[k] = libraryFirstUseShare * reachOf(k);
      share += reachOf(k) / importers.get(k)!;
    }
    cost[i] = cost[i]! + libraryCostShare * share;
  }
  return new CheckCosts(
    order,
    cost,
    librariesOf,
    length,
    libraryReachCost,
    closureExceeded ? undefined : libraryReach,
    edges,
  );
}

function isExternalModuleFile(file: SourceFile): boolean {
  return file.externalModuleIndicator !== undefined;
}

/**
 * The shared schedule (an Int32Array over a SharedArrayBuffer). Header: [0] the cursor of the
 * shared queue, [1] a lock, [2] the number of leading positions of the order that every checker
 * takes from the shared queue first, -1 when the whole order is one shared queue, or `staticSchedule`
 * when each checker takes only its own range (`planStaticSchedule`), [3] the number
 * of checkers, [4] the number of positions with costs (0 for none), [5] the number of libraries, [6]
 * the words of a set of libraries, [7] the number of library references. Then, for each checker, the
 * start and end of its range of positions; with costs, for each position the text length of its file
 * and the start of its libraries in the library references (one more start at the end), the library
 * references, for each library what resolving it costs, and for each checker the set of libraries it
 * has resolved (one bit per library), and for each position the number of files of the group starting
 * there (0 or 1 for a file of its own). Between the ranges and the costs, the time of the latest
 * retirement (`Date.now()` modulo 2^31, 0 for none) and for each checker whether it retired
 * (`retires`). The last word is 1 once a checked file has diagnostics (`blocksEmit`).
 *
 * The leading positions are the shared queue: the costliest files, and groups of files that a
 * checker takes as a whole (`checkGroups`), which no other checker takes from it.
 *
 * With ranges, each checker checks a contiguous run of the program's files (files next to each
 * other in program order tend to use the same declarations, so its checker resolves fewer of them),
 * and a checker whose range is empty takes the end of another checker's range: the part that brings
 * the later of the two checkers' estimated finishing times furthest forward, counting for itself the
 * libraries it has not resolved yet. It takes nothing when that would not finish earlier: the end of
 * a range is often a few files that are cheap only to the checker that resolved their libraries.
 * Without costs, it takes the back half of the largest remaining range.
 */
const scheduleHeader = 8;

/**
 * The `heavy` header word of a static schedule (`planStaticSchedule`): every checker checks only its
 * own range, in order, and takes nothing from another checker. Whether a generic type explodes into
 * infinitely circular instantiations (TS5115) depends on what a checker resolved before it reached
 * the type, so which checker checks a file, and in which order, is part of the diagnostics.
 */
export const staticSchedule = -3;

/**
 * The `heavy` header word of the fixed ranges with help (`helpsRanges`): every checker checks its own
 * range, in order, as in a static schedule, and one whose range is empty takes the back half of the
 * largest range left (`takeHelpedPosition`). Word [0], which a schedule of ranges has no use for, says
 * how far the round is the fixed ranges' own: 0 while no checker has taken another's files, 1 once one
 * has, 2 once a checker made an instantiation-limit hit before any did, after which none does
 * (`keepRangesFixed`). A round that ends on 0 or 2 checked every file on the checker and in the order the
 * fixed ranges give it, so its instantiation limits are theirs and it is not checked again.
 */
export const helpedSchedule = -4;

/**
 * The `heavy` header word of the `--fast` locality schedule (ported from `tsc-rs` `shard.rs`):
 * each checker takes its own lane from the front (heavy & high-taker-cost files first, light
 * files in program order) and when empty steals one file at a time from the back of the fullest
 * admitted lane. For 4 to 15 checkers only one helper at a time assists each active owner.
 * After a limit, keep each affected checker's prefix fixed. A checker that already hit a
 * limit may never assist another. The schedule lock also protects transfers and recovery.
 */
export const fastLocalitySchedule = -5;

/**
 * Like helpedSchedule, word zero is 0 before any transfers and 2 after
 * protecting the prefixes of the checkers that hit limits. State 1 means
 * a limit requires recovery. The automatic plan can distinguish a transfer
 * between unrelated lanes until then. Keep this distinct from 0 so that a
 * limit reported only at the end of a round still forces a fixed retry.
 */
const localityTransferred = 3;

/**
 * Whether a check that may take files in any order (`dynamicCheck`) starts on the fixed ranges with help
 * instead of the shared queue (TSC_TS_CHECK_HELPED=0 for the queue). What the two report is the same;
 * the difference is a program with an instantiation limit: the queue's round is thrown away at the hit
 * and the program checked again on the fixed ranges, where these ranges, while nobody has helped yet,
 * are that check already.
 */
const helpsRanges: boolean = process.env.TSC_TS_CHECK_HELPED !== '0';

/**
 * Whether the host is the one the fixed ranges with help and the round's end at a limit were made and
 * measured under: the one that starts its threads together (`ParallelCheck.together`). Under any other
 * (Node) a check is upstream's, on its schedule and to its end.
 */
function hostTakesHelp(): boolean {
  return parallelCheck.together !== undefined;
}

export function newSchedule(count: number, positions = 0, libraries = 0, references = 0, extra = 0): SharedArrayBuffer {
  const words = (libraries + 31) >> 5;
  const plan = positions === 0 ? 0 : 3 * positions + 1 + references + libraries + count * words;
  const buffer = new SharedArrayBuffer(4 * (scheduleHeader + 3 * count + 1 + plan + extra + 1));
  const schedule = new Int32Array(buffer);
  schedule[3] = count;
  if (positions > 0) {
    schedule[4] = positions;
    schedule[5] = libraries;
    schedule[6] = words;
    schedule[7] = references;
  }
  return buffer;
}

/** Where the parts of a schedule with costs start (`newSchedule`). */
class PlanLayout {
  readonly lengths: number;
  readonly starts: number;
  readonly references: number;
  readonly costs: number;
  readonly groups: number;
  readonly resolved: number;
  readonly words: number;

  constructor(schedule: Int32Array) {
    const positions = schedule[4]!;
    this.lengths = scheduleHeader + 3 * schedule[3]! + 1;
    this.starts = this.lengths + positions;
    this.references = this.starts + positions + 1;
    this.costs = this.references + schedule[7]!;
    this.groups = this.costs + schedule[5]!;
    this.resolved = this.groups + positions;
    this.words = schedule[6]!;
  }
}

/**
 * The costs of a schedule, copied out of the shared buffer once per checker: they do not change, and
 * in scriptc builds every access to a shared buffer takes a process-wide lock, which the checkers
 * waiting for the schedule's own lock also take.
 */
export class SchedulePlan {
  readonly layout: PlanLayout;
  /** The schedule from its first length up to the sets of resolved libraries. */
  private readonly data: Int32Array;

  constructor(schedule: Int32Array) {
    this.layout = new PlanLayout(schedule);
    this.data = schedule.slice(this.layout.lengths, this.layout.resolved);
  }

  length(position: number): number {
    return this.data[position]!;
  }

  /** The start of the libraries of `position` in the references (`referenceStart(position + 1)` is its end). */
  referenceStart(position: number): number {
    return this.data[this.layout.starts - this.layout.lengths + position]!;
  }

  /** Prefix scheduling weight of positions `[0..position)` in `fastLocalitySchedule`. */
  weightBefore(position: number): number {
    return this.data[this.layout.starts - this.layout.lengths + position]!;
  }

  reference(k: number): number {
    return this.data[this.layout.references - this.layout.lengths + k]!;
  }

  cost(library: number): number {
    return this.data[this.layout.costs - this.layout.lengths + library]!;
  }

  /** The number of files of the group starting at `position` (0 or 1 for a file of its own). */
  group(position: number): number {
    return this.data[this.layout.groups - this.layout.lengths + position]!;
  }

  /** A copy of the set of libraries `checker` has resolved. */
  resolvedBy(schedule: Int32Array, checker: number): number[] {
    const words: number[] = [];
    const at = this.layout.resolved + checker * this.layout.words;
    for (let w = 0; w < this.layout.words; w++) words.push(Atomics.load(schedule, at + w));
    return words;
  }
}

/** The costs of `schedule`, or `undefined` if it has none. */
export function schedulePlan(schedule: Int32Array): SchedulePlan | undefined {
  return Atomics.load(schedule, 4) > 0 ? new SchedulePlan(schedule) : undefined;
}

function isResolved(words: readonly number[], library: number): boolean {
  return (words[library >> 5]! & (1 << (library & 31))) !== 0;
}

/**
 * Fills the costs of a schedule from `newSchedule(count, lengths.length, libraryCosts.length, R)`:
 * the text length of the file at each position, the libraries (0 to `libraryCosts.length - 1`) it
 * imports, R in total, what resolving each library costs, and the number of files of the group
 * starting at each position (`groups`, by default none).
 */
export function fillScheduleCosts(
  schedule: Int32Array,
  lengths: readonly number[],
  libraries: readonly (readonly number[])[],
  libraryCosts: readonly number[],
  groups: readonly number[] = [],
): void {
  const layout = new PlanLayout(schedule);
  for (let p = 0; p < groups.length; p++) schedule[layout.groups + p] = groups[p]!;
  let reference = 0;
  for (let p = 0; p < lengths.length; p++) {
    schedule[layout.lengths + p] = lengths[p]!;
    schedule[layout.starts + p] = reference;
    for (const library of libraries[p]!) schedule[layout.references + reference++] = library;
  }
  schedule[layout.starts + lengths.length] = reference;
  for (let k = 0; k < libraryCosts.length; k++) schedule[layout.costs + k] = Math.round(libraryCosts[k]!);
}

/** Records that `checker` resolves the libraries of the file at `position`. */
function markResolved(schedule: Int32Array, plan: SchedulePlan | undefined, checker: number, position: number): void {
  if (plan === undefined) return;
  const set = plan.layout.resolved + checker * plan.layout.words;
  const end = plan.referenceStart(position + 1);
  for (let r = plan.referenceStart(position); r < end; r++) {
    const library = plan.reference(r);
    Atomics.or(schedule, set + (library >> 5), 1 << (library & 31));
  }
}

/**
 * The next position of the order for checker `index`, or -1 when every file is taken. `plan` is
 * `schedulePlan(schedule)`, which a checker reads once.
 */
export function takePosition(
  schedule: Int32Array,
  length: number,
  index: number,
  plan: SchedulePlan | undefined = schedulePlan(schedule),
): number {
  const reserved = reservedBy(index);
  if (reserved.length > 0) return reserved.shift()!;
  const heavy = Atomics.load(schedule, 2);
  if (heavy === staticSchedule) return takeOwnPosition(schedule, index);
  if (heavy === helpedSchedule) return takeHelpedPosition(schedule, index, plan);
  if (heavy === fastLocalitySchedule) return takeFastLocalityPosition(schedule, index, plan);
  if (heavy < 0) {
    const k = Atomics.add(schedule, 0, 1);
    return k < length ? k : -1;
  }
  for (;;) {
    // The shared queue: a group goes to one checker as a whole.
    const k = Atomics.load(schedule, 0);
    if (k >= heavy) break;
    const files = plan === undefined ? 1 : Math.max(1, plan.group(k));
    if (Atomics.compareExchange(schedule, 0, k, k + files) !== k) continue;
    for (let j = k; j < k + files; j++) {
      markResolved(schedule, plan, index, j);
      if (j > k) reserved.push(j);
    }
    return k;
  }
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Another checker is taking a file; this takes nanoseconds, or microseconds to take a range.
  }
  const own = scheduleHeader + 2 * index;
  let lo = Atomics.load(schedule, own);
  let hi = Atomics.load(schedule, own + 1);
  if (lo >= hi) {
    const taken = plan !== undefined ? takeCheapestEnd(schedule, plan, index) : takeBackHalf(schedule);
    if (taken === undefined) {
      Atomics.store(schedule, 1, 0);
      return -1;
    }
    lo = taken[0]!;
    hi = taken[1]!;
  }
  Atomics.store(schedule, own, lo + 1);
  Atomics.store(schedule, own + 1, hi);
  markResolved(schedule, plan, index, lo);
  Atomics.store(schedule, 1, 0);
  return lo;
}

/** The next position of checker `index`'s own range in a static schedule, or -1 when it has none left. */
function takeOwnPosition(schedule: Int32Array, index: number): number {
  const own = scheduleHeader + 2 * index;
  const lo = Atomics.load(schedule, own);
  if (lo >= Atomics.load(schedule, own + 1)) return -1;
  Atomics.store(schedule, own, lo + 1);
  return lo;
}

/**
 * The next position of checker `index` on the fixed ranges with help (`helpedSchedule`): of its own range,
 * or once that is empty of the back half of the largest range left, unless the ranges are kept fixed
 * (`keepRangesFixed`). The end of a range is what its checker would check last, so the checker it is taken
 * from goes on exactly as it would have. With the plan's costs (`helpedPlan`) it takes the end that brings
 * the later of the two checkers' finishes furthest forward, counting the libraries it has not resolved,
 * and nothing where that helps nobody (`takeCheapestEnd`): half a range by its file count went, in
 * playwright, to a checker that then resolved the range's libraries for 200 ms.
 */
function takeHelpedPosition(schedule: Int32Array, index: number, plan: SchedulePlan | undefined): number {
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Another checker is taking a file.
  }
  const own = scheduleHeader + 2 * index;
  let lo = Atomics.load(schedule, own);
  let hi = Atomics.load(schedule, own + 1);
  if (lo >= hi) {
    const taken =
      Atomics.load(schedule, 0) === 2
        ? undefined
        : plan !== undefined
          ? takeCheapestEnd(schedule, plan, index)
          : takeBackHalf(schedule);
    if (taken === undefined) {
      Atomics.store(schedule, 1, 0);
      return -1;
    }
    Atomics.store(schedule, 0, 1);
    lo = taken[0]!;
    hi = taken[1]!;
  }
  Atomics.store(schedule, own, lo + 1);
  Atomics.store(schedule, own + 1, hi);
  markResolved(schedule, plan, index, lo);
  Atomics.store(schedule, 1, 0);
  return lo;
}

interface FastLocalityCursor {
  buf: SharedArrayBuffer | undefined;
  lane: number;
  last: number;
}

/** Per-checker stealing cursor for `fastLocalitySchedule` (mirrors `tsc-rs` `TakeCursor`). */
const fastLocalityCursors = new Map<number, FastLocalityCursor>();

/**
 * The next position for checker `index` under `fastLocalitySchedule` (ported from `tsc-rs`
 * `shard.rs::ShardFileQueue::next_fixture`): takes from the front of its own lane, and once empty
 * steals one file at a time from the back of the fullest admitted lane. Between 4 and 15 checkers,
 * at most one thief takes from a given victim lane at a time and stays with that lane until empty.
 */
function takeFastLocalityPosition(schedule: Int32Array, index: number, plan: SchedulePlan | undefined): number {
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Another checker is taking a file.
  }
  const own = scheduleHeader + 2 * index;
  const ownLo = Atomics.load(schedule, own);
  const ownHi = Atomics.load(schedule, own + 1);
  if (ownLo < ownHi) {
    Atomics.store(schedule, own, ownLo + 1);
    Atomics.store(schedule, 1, 0);
    return ownLo;
  }
  const count = Atomics.load(schedule, 3);
  const positions = Atomics.load(schedule, 4);
  const ownerBase = plan !== undefined ? plan.layout.resolved : -1;
  // Once a checker has hit a limit, its history can affect later instantiations.
  // Keep that checker on its own prefix. A helper that hits a limit retries the
  // program on the fixed ranges, even if it was checking a different file.
  const roundState = Atomics.load(schedule, 0);
  const locked = roundState === 2;
  const minIdle = plan === undefined ? 0 : schedule[plan.layout.lengths]!;
  if (minIdle > 0) {
    // Pinned ranges preserve the ordinary checker's history after any
    // limit. Before the first transfer, let a few short ranges finish on
    // large pools. A single early transfer followed by a limit would make
    // every checker restart, even those that never exchanged files.
    let idle = 1;
    if (roundState === 0 && minIdle > 1) {
      idle = 0;
      for (let v = 0; v < count && idle < minIdle; v++) {
        const at = scheduleHeader + 2 * v;
        if (Atomics.load(schedule, at) >= Atomics.load(schedule, at + 1)) idle++;
      }
    }
    if (locked || idle < minIdle) {
      Atomics.store(schedule, 1, 0);
      return -1;
    }
  }
  const laneStates = ownerBase + count;
  let firstFinisher = false;
  let limits = 0;
  if (locked && ownerBase >= 0) {
    let exhausted = 0;
    for (let v = 0; v < count; v++) {
      const at = scheduleHeader + 2 * v;
      if (Atomics.load(schedule, at) >= Atomics.load(schedule, at + 1)) exhausted++;
      if (Atomics.load(schedule, laneStates + v) === 2) limits++;
    }
    firstFinisher = exhausted < 2;
  }
  const retireFlags = retirementAt(schedule) + 1;
  const takerLimit = count >= 4 && count < 16 ? 1 : 0;
  const stays = count >= 4 && count < 16;
  const sticky = count >= 16 || (count >= 8 && positions >= 24_000);
  let cursor = fastLocalityCursors.get(index);
  if (cursor === undefined) {
    cursor = { buf: schedule.buffer as SharedArrayBuffer, lane: -1, last: -1 };
    fastLocalityCursors.set(index, cursor);
  } else if (cursor.buf !== schedule.buffer) {
    cursor.buf = schedule.buffer as SharedArrayBuffer;
    cursor.lane = -1;
    cursor.last = -1;
  }
  const leave = (): void => {
    if (cursor!.lane >= 0 && takerLimit > 0 && ownerBase >= 0) {
      if (Atomics.load(schedule, ownerBase + cursor!.lane) === index) {
        Atomics.store(schedule, ownerBase + cursor!.lane, -1);
      }
      cursor!.lane = -1;
    }
  };
  // With an isolated limit, wait for the tail. Moving the next file to
  // hit a limit would force a second pass. Once multiple lanes have hit
  // limits the first idle checker can already help one of those lanes.
  if (locked && (ownerBase < 0 || (firstFinisher && limits < 2) || Atomics.load(schedule, laneStates + index) === 2)) {
    // This checker may already own a tail it took before the first hit.
    leave();
    Atomics.store(schedule, 1, 0);
    return -1;
  }
  const admits = (v: number): boolean => {
    if (locked) {
      // Leave an isolated limit's whole range alone. During a cluster of
      // limits take only from affected lanes, to avoid moving the next
      // affected file. Once a third of the lanes have hit limits, allow
      // help with the light suffixes of the other lanes too.
      const limited = Atomics.load(schedule, laneStates + v) === 2;
      if (limits <= 1 ? limited : !limited && (firstFinisher || limits * 3 < count)) return false;
    }
    if (takerLimit === 0 || ownerBase < 0) return true;
    if (Atomics.load(schedule, retireFlags + v) !== 0) return true;
    const owner = Atomics.load(schedule, ownerBase + v);
    if (owner === -1 || owner === index) return true;
    return Atomics.load(schedule, retireFlags + owner) !== 0;
  };
  const takeable = (v: number): number => {
    const at = scheduleHeader + 2 * v;
    let lo = Atomics.load(schedule, at);
    const hi = Atomics.load(schedule, at + 1);
    if (lo >= hi) return 0;
    if (plan === undefined) return hi - lo;
    // A fast starter must not drain a range before its owner sees a
    // file. That can hide discrepancies between independent checkers.
    if (positions <= count) return 0;
    lo = Math.max(lo, plan.length(v + 1));
    if (lo >= hi) return 0;
    if (locked && limits > 1) {
      // A helper that encounters another deep instantiation can force all
      // checkers to repeat their work. Share only the light suffix.
      lo = Math.max(lo, plan.group(v));
      if (lo >= hi) return 0;
    }
    const w = plan.weightBefore(hi) - plan.weightBefore(lo);
    return w > 0 ? w : 1;
  };
  let bestLane = -1;
  let bestLeft = 0;
  for (let v = 0; v < count; v++) {
    if (v === index || !admits(v)) continue;
    const left = takeable(v);
    if (left > bestLeft) {
      bestLeft = left;
      bestLane = v;
    }
  }
  if (bestLane < 0) {
    // Every remaining non-empty lane already has its own checker and its admitted primary thief
    // (mirrors `tsc-rs` `shard.rs::next_fixture`); retiring avoids cold-cache stampedes on
    // lanes that hold expensive private/library closures (e.g. zod in playwright, hono core).
    leave();
    Atomics.store(schedule, 1, 0);
    return -1;
  }
  let from = bestLane;
  if ((sticky || stays) && cursor.last >= 0 && cursor.last !== index) {
    const last = cursor.last;
    if (admits(last)) {
      const lastLeft = takeable(last);
      if ((sticky && lastLeft * 2 >= bestLeft) || (stays && lastLeft > 0)) {
        from = last;
      }
    }
  }
  const at = scheduleHeader + 2 * from;
  const lo = Atomics.load(schedule, at);
  const hi = Atomics.load(schedule, at + 1) - 1;
  // The same lock protects the limit callback and the first claim from
  // a different lane, including a claim by a helper checking statements.
  if (!locked && (minIdle > 0 || ownerBase < 0 || roundState === 1)) {
    // Pinned ranges and split statements retain whole-round recovery.
    Atomics.store(schedule, 0, 1);
  } else {
    if (!locked) Atomics.store(schedule, 0, localityTransferred);
    Atomics.store(schedule, laneStates + index, 1);
    // Giving away a light suffix preserves the donor's prefix, including
    // a transfer just before the first limit. A transfer from the protected
    // prefix also taints the donor. After two limits takeable excludes it.
    if (limits < 2 && (plan === undefined || positions < count || hi < plan.group(from)))
      Atomics.store(schedule, laneStates + from, 1);
  }
  if (sticky || stays) cursor.last = from;
  if (from !== cursor.lane) {
    leave();
    if (takerLimit > 0 && ownerBase >= 0 && Atomics.load(schedule, retireFlags + from) === 0) {
      Atomics.store(schedule, ownerBase + from, index);
      cursor.lane = from;
    }
  }
  Atomics.store(schedule, at + 1, hi);
  if (hi <= lo) leave();
  Atomics.store(schedule, 1, 0);
  if (traceSteals) {
    process.stderr.write(`checkers: fast-steal ${index} from ${from} pos ${hi} (${hi - lo} left)\n`);
  }
  return hi;
}

/**
 * Before a checker on the fixed ranges with help takes what is another checker's other than through
 * `takeHelpedPosition` (the statements of a huge container): false when the ranges are kept fixed.
 */
function takesOthersFiles(schedule: Int32Array): boolean {
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Another checker is taking a file.
  }
  const state = Atomics.load(schedule, 0);
  if (state !== 2) Atomics.store(schedule, 0, 1);
  Atomics.store(schedule, 1, 0);
  return state !== 2;
}

/**
 * At an instantiation limit, preserve the original order of every affected
 * checker. A limit after helping, or after giving up a file from the
 * protected prefix, requires a retry.
 * The ordinary helped schedule freezes the entire pool on the first limit.
 */
function keepRangesFixed(schedule: Int32Array, index: number, plan: SchedulePlan | undefined): boolean {
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Another checker is taking a file.
  }
  const state = Atomics.load(schedule, 0);
  if (state !== 1 && plan !== undefined && Atomics.load(schedule, 2) === fastLocalitySchedule) {
    // Lane states follow the owner words. A lane retains its prefix (0)
    // until it receives a file or donates from its protected prefix (1).
    // A lane that hit a limit on its prefix (2) can no longer help.
    const at = plan.layout.resolved + Atomics.load(schedule, 3) + index;
    if (Atomics.load(schedule, at) === 1) {
      Atomics.store(schedule, 0, 1);
      Atomics.store(schedule, 1, 0);
      return false;
    }
    Atomics.store(schedule, at, 2);
  }
  if (state === 0 || state === localityTransferred) Atomics.store(schedule, 0, 2);
  Atomics.store(schedule, 1, 0);
  return state !== 1;
}

/** The rest of a group that checker `index` took from the shared queue, by checker index. */
const reservedPositions = new Map<number, number[]>();

function reservedBy(index: number): number[] {
  let reserved = reservedPositions.get(index);
  if (reserved === undefined) {
    reserved = [];
    reservedPositions.set(index, reserved);
  }
  return reserved;
}

/** Where the retirement state starts in `schedule` (`newSchedule`). */
function retirementAt(schedule: Int32Array): number {
  return scheduleHeader + 2 * Atomics.load(schedule, 3);
}

/** For checker `thief`, the whole remaining range of a checker that retired (its positions), or `undefined`. */
function takeRetired(schedule: Int32Array, thief: number): number[] | undefined {
  const count = Atomics.load(schedule, 3);
  const flags = retirementAt(schedule) + 1;
  for (let v = 0; v < count; v++) {
    if (v === thief || Atomics.load(schedule, flags + v) === 0) continue;
    const at = scheduleHeader + 2 * v;
    const lo = Atomics.load(schedule, at);
    const hi = Atomics.load(schedule, at + 1);
    if (lo >= hi) continue;
    Atomics.store(schedule, at + 1, lo);
    if (traceSteals)
      process.stderr.write(`checkers: steal ${thief} from retired ${v} [${lo},${hi}) at ${Date.now()}\n`);
    return [lo, hi];
  }
  return undefined;
}

/** How long after a retirement the next checker may retire: the first one's memory returns as its thread ends. */
const retirementSpacing = 1000;

/**
 * Whether checker `index` stops taking files: it is not checker 0 and holds no group, the process's
 * resident memory has reached `limit` bytes (`retirementMemory`), and no other checker retired in the
 * last `retirementSpacing` ms. Its thread then ends, which returns its memory (with ProgramLifetime
 * classes, only its other objects: it still stops adding to it), and idle checkers take the rest of
 * its range.
 */
export function retires(schedule: Int32Array, index: number, limit: number, resident = residentBytes()): boolean {
  if (index === 0 || reservedBy(index).length > 0 || resident < limit) return false;
  const at = retirementAt(schedule);
  const now = (Date.now() % 0x7fffffff) + 1;
  const last = Atomics.load(schedule, at);
  if (last !== 0 && (now - last + 0x7fffffff) % 0x7fffffff < retirementSpacing) return false;
  if (Atomics.compareExchange(schedule, at, last, now) !== last) return false;
  while (Atomics.compareExchange(schedule, 1, 0, 1) !== 0) {
    // Idle checkers read the flags under the schedule's lock.
  }
  Atomics.store(schedule, at + 1 + index, 1);
  Atomics.store(schedule, 1, 0);
  if (process.env.TSC_TS_CHECKERS_TRACE !== undefined)
    process.stderr.write(`checkers: thread ${index} retires at rss ${Math.round(resident / 1048576)}MB\n`);
  return true;
}

/** The process's resident memory in bytes (Linux), or 0 where it is unknown. */
function residentBytes(): number {
  try {
    // VmRSS is in kB, so this holds on kernels with any page size (statm counts pages).
    const rss = /VmRSS:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'utf8'));
    return rss === null ? 0 : Number(rss[1]) * 1024;
  } catch {
    return 0;
  }
}

/**
 * The resident memory, in bytes, at which checker `index` retires: `memoryShare` of the memory limit
 * beyond tsgo's four, `lastResortShare` for checkers 1-3; checker 0 never retires.
 */
export function retirementMemory(index: number, memory = memoryLimit()): number {
  if (index === 0) return 0;
  return (index >= tsgoCheckers ? memoryShare : lastResortShare) * memory;
}

/** Takes the back half of the largest remaining range: its positions, or `undefined` if none is left. */
function takeBackHalf(schedule: Int32Array): number[] | undefined {
  const count = Atomics.load(schedule, 3);
  const retired = takeRetired(schedule, -1);
  if (retired !== undefined) return retired;
  let victim = -1;
  let most = 0;
  for (let v = 0; v < count; v++) {
    const at = scheduleHeader + 2 * v;
    const left = Atomics.load(schedule, at + 1) - Atomics.load(schedule, at);
    if (left > most) {
      most = left;
      victim = v;
    }
  }
  if (victim < 0) return undefined;
  const at = scheduleHeader + 2 * victim;
  const hi = Atomics.load(schedule, at + 1);
  const lo = Atomics.load(schedule, at) + (most >> 1);
  Atomics.store(schedule, at + 1, lo);
  return [lo, hi];
}

/**
 * For checker `thief`: takes the end of another checker's range that brings the later of the two
 * estimated finishing times furthest forward (its positions), or nothing (`undefined`) if every part
 * would make it later. The owner's remaining cost counts its files and, once, the libraries they import that it
 * has not resolved; the thief's cost of an end counts its files and the libraries they import that
 * the thief has not resolved.
 */
/** With TSC_TS_CHECKERS_TRACE=3: what each idle checker takes. */
const traceSteals = process.env.TSC_TS_CHECKERS_TRACE === '3';

function takeCheapestEnd(schedule: Int32Array, plan: SchedulePlan, thief: number): number[] | undefined {
  const count = Atomics.load(schedule, 3);
  const retired = takeRetired(schedule, thief);
  if (retired !== undefined) return retired;
  const thiefResolved = plan.resolvedBy(schedule, thief);
  let bestVictim = -1;
  let bestStart = 0;
  // Even taking what changes nothing helps when the owner is busy with a long file, or never starts.
  let bestGain = -1;
  let bestRemaining = 0;
  let bestThiefCost = 0;
  for (let v = 0; v < count; v++) {
    if (v === thief) continue;
    const at = scheduleHeader + 2 * v;
    const lo = Atomics.load(schedule, at);
    const hi = Atomics.load(schedule, at + 1);
    if (lo >= hi) continue;
    const ownerResolved = plan.resolvedBy(schedule, v);
    let remaining = 0;
    const counted = new Set<number>();
    for (let p = lo; p < hi; p++) {
      remaining += plan.length(p);
      const end = plan.referenceStart(p + 1);
      for (let r = plan.referenceStart(p); r < end; r++) {
        const library = plan.reference(r);
        if (!counted.has(library) && !isResolved(ownerResolved, library)) {
          counted.add(library);
          remaining += plan.cost(library);
        }
      }
    }
    // The thief takes [start, hi): the owner keeps the rest, the thief pays for libraries it lacks.
    let taken = 0;
    let thiefCost = 0;
    const lacking = new Set<number>();
    for (let start = hi - 1; start >= lo; start--) {
      const length = plan.length(start);
      taken += length;
      thiefCost += length;
      const end = plan.referenceStart(start + 1);
      for (let r = plan.referenceStart(start); r < end; r++) {
        const library = plan.reference(r);
        if (!lacking.has(library) && !isResolved(thiefResolved, library)) {
          lacking.add(library);
          thiefCost += plan.cost(library);
        }
      }
      const gain = remaining - Math.max(remaining - taken, thiefCost);
      if (gain > bestGain) {
        bestGain = gain;
        bestVictim = v;
        bestStart = start;
        bestRemaining = remaining;
        bestThiefCost = thiefCost;
      }
      // Taking more only makes the thief finish later.
      if (thiefCost >= remaining - taken) break;
    }
  }
  if (bestVictim < 0) {
    if (traceSteals) process.stderr.write(`checkers: steal ${thief} none at ${Date.now()}\n`);
    return undefined;
  }
  const at = scheduleHeader + 2 * bestVictim;
  const hi = Atomics.load(schedule, at + 1);
  if (traceSteals)
    process.stderr.write(
      `checkers: steal ${thief} from ${bestVictim} [${bestStart},${hi}) of [${Atomics.load(schedule, at)},${hi}) remaining ${bestRemaining} thief ${bestThiefCost} at ${Date.now()}\n`,
    );
  Atomics.store(schedule, at + 1, bestStart);
  return [bestStart, hi];
}

/**
 * A plan for checking a program with several checkers (`planSchedule`): the order of its files, the
 * number of leading positions every checker takes from the shared queue (-1 for all), the start and
 * end of each checker's range, and the costs of each position (`fillScheduleCosts`).
 */
export class CheckPlan {
  constructor(
    readonly order: number[],
    readonly heavy: number,
    readonly ranges: number[],
    readonly lengths: number[],
    readonly libraries: number[][],
    readonly libraryCosts: number[],
    readonly references: number,
    /**
     * The number of files of the group starting at each position (0 elsewhere).
     * For the locality schedule, the first stealable position per lane after multiple limits.
     */
    readonly groups: number[] = [],
    /**
     * The statement ranges of declaration files that several checkers check (`rangeUnits`): for each,
     * the file's index and its first and end statement. Position `k` of `order` is range `u` where
     * `order[k]` is `-1 - u`.
     */
    readonly units: number[] = [],
    /**
     * Whether each checker takes only its own range, in order (`planStaticSchedule`), and no other
     * checker takes from it: the positions of each checker's files, in program order.
     */
    readonly staticOrder: boolean = false,
    /** First transferable position per checker on a small locality schedule. */
    readonly firstTransfer: readonly number[] | undefined = undefined,
  ) {}
}

/** The shared schedule of `plan` for `count` checkers. */
export function scheduleOf(plan: CheckPlan, count: number, varianceLimit = 0, pinnedRanges = false): SharedArrayBuffer {
  if (plan.heavy === fastLocalitySchedule) {
    const positions = plan.order.length;
    // One owner and one state per lane, then the optional variance table
    // and its limit word immediately before the final blockEmit flag.
    const buffer = newSchedule(count, positions, 0, 0, 2 * count + varianceWords(varianceLimit));
    const schedule = new Int32Array(buffer);
    schedule[schedule.length - 2] = varianceLimit;
    const layout = new PlanLayout(schedule);
    // This schedule uses starts for the prefix sums, leaving lengths
    // free. Its first word, immutable after publication, is zero for the
    // automatic plan. For pinned ranges it is the minimum number of idle
    // lanes before a transfer. Keep help immediate on small programs.
    if (pinnedRanges) schedule[layout.lengths] = count >= 8 && positions >= count * 24 ? 1 + Math.floor(count / 4) : 1;
    // Reserve the first file of each nonempty range for its owner.
    if (positions > count) {
      for (let c = 0; c < count; c++) {
        schedule[layout.lengths + 1 + c] = plan.firstTransfer?.[c] ?? plan.ranges[2 * c]! + 1;
      }
    }
    // In a locality plan the group lengths are unused. Keep the per-lane
    // offsets there so each worker gets a private copy with SchedulePlan.
    if (positions >= count) {
      for (let c = 0; c < plan.groups.length; c++) schedule[layout.groups + c] = plan.groups[c]!;
    }
    const wb = plan.lengths;
    for (let p = 0; p <= positions; p++) schedule[layout.starts + p] = wb[p]!;
    for (let c = 0; c < count; c++) schedule[layout.resolved + c] = -1;
    Atomics.store(schedule, 2, fastLocalitySchedule);
    for (let k = 0; k < plan.ranges.length; k++) Atomics.store(schedule, scheduleHeader + k, plan.ranges[k]!);
    return buffer;
  }
  const buffer = newSchedule(count, plan.lengths.length, plan.libraryCosts.length, plan.references);
  const schedule = new Int32Array(buffer);
  if (plan.lengths.length > 0)
    fillScheduleCosts(schedule, plan.lengths, plan.libraries, plan.libraryCosts, plan.groups);
  Atomics.store(schedule, 2, plan.heavy);
  for (let k = 0; k < plan.ranges.length; k++) Atomics.store(schedule, scheduleHeader + k, plan.ranges[k]!);
  return buffer;
}

/** The most checked files that may import a file that starts a group (`checkGroups`), and the most files joining it from its importers. */
const groupImporters = 16;

/** The least load (`checkGroups`) of a file that starts a group, in characters. */
const groupLoad = 1_000_000;

/**
 * Groups of checked files that one of `count` checkers should check together, each costliest first
 * (`costs`, the estimate of `checkOrder`, also has the files' imports). A checker resolving the declarations of a file pays for much
 * of what the files it imports declare, and so does every checker checking a file that imports it:
 * a large generated schema and the files importing it, or a module that composes a server from
 * everything else, can cost each checker seconds. So a file whose load, its own text and the text
 * of the checked files it imports directly, is at least a sixteenth of all checked text and
 * `least` characters, and that 1 to `groupImporters` checked files import, starts a group. Such files
 * join the groups of those they import or that import them, and the files importing one directly
 * or indirectly join its group when there are at most `groupImporters` of them. Only groups of small
 * files around one large file form: the text of the others may be at most a quarter of a checker's
 * share, so that checking them together costs little more than their shared declarations (a group
 * of large components, each mostly its own work, would only make its checker finish last).
 */
export function checkGroups(
  checked: CheckedProgram,
  count: number,
  least: number = groupLoad,
  costs: CheckCosts = costOrder(checked),
): number[][] {
  const files = checked.program.getSourceFiles();
  const n = files.length;
  const length = textLengths(checked.program);
  const order = costs.order;
  const cost = costs.cost;
  const isChecked: boolean[] = [];
  const isStart: boolean[] = [];
  const mark: number[] = [];
  const parent: number[] = [];
  const imports: (number[] | undefined)[] = [];
  const importers: (number[] | undefined)[] = [];
  for (let i = 0; i < n; i++) {
    isChecked.push(false);
    isStart.push(false);
    mark.push(-1);
    parent.push(-1);
    imports.push(undefined);
    importers.push(undefined);
  }
  for (const i of order) isChecked[i] = true;
  // The checked files that each checked file imports, once each, and their importers.
  let total = 0;
  for (const i of order) {
    total += length[i]!;
    const own: number[] = [];
    for (const k of costs.imports[i] ?? []) {
      if (!isChecked[k]! || mark[k] === i) continue;
      mark[k] = i;
      own.push(k);
      let by = importers[k];
      if (by === undefined) importers[k] = by = [];
      by.push(i);
    }
    imports[i] = own;
  }
  const threshold = Math.max(least, total / 16);
  const starts: number[] = [];
  for (const i of order) {
    const by = importers[i]?.length ?? 0;
    if (by < 1 || by > groupImporters) continue;
    let load = length[i]!;
    for (const k of imports[i]!) load += length[k]!;
    if (load < threshold) continue;
    starts.push(i);
    isStart[i] = true;
  }
  if (starts.length === 0) return [];
  // Union-find over the files of groups (`parent` -1: in none).
  const find = (x: number): number => {
    if (parent[x]! < 0) parent[x] = x;
    let root = x;
    while (parent[root] !== root) root = parent[root]!;
    while (parent[x] !== root) {
      const next = parent[x]!;
      parent[x] = root;
      x = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < n; i++) mark[i] = -1;
  for (const start of starts) {
    find(start);
    for (const k of imports[start]!) if (isStart[k]!) union(start, k);
    for (const k of importers[start]!) if (isStart[k]!) union(start, k);
    // The files importing it directly or indirectly, if they are few.
    const closure = [start];
    mark[start] = start;
    let complete = true;
    for (let q = 0; q < closure.length && complete; q++)
      for (const k of importers[closure[q]!] ?? []) {
        if (mark[k] === start) continue;
        mark[k] = start;
        closure.push(k);
        if (closure.length > groupImporters + 1) {
          complete = false;
          break;
        }
      }
    if (complete) for (const k of closure) union(start, k);
  }
  const members = new Map<number, number[]>();
  for (const i of order) {
    if (parent[i]! < 0) continue;
    const root = find(i);
    let group = members.get(root);
    if (group === undefined) members.set(root, (group = []));
    group.push(i);
  }
  const groups: number[][] = [];
  for (const group of members.values()) {
    if (group.length < 2) continue;
    let largest = 0;
    let text = 0;
    for (const i of group) {
      text += length[i]!;
      largest = Math.max(largest, length[i]!);
    }
    if (text - largest > total / count / 4) continue;
    group.sort((a, b) => cost[b]! - cost[a]! || a - b);
    groups.push(group);
  }
  return groups;
}

/**
 * How many ranges a declaration file checked in statement ranges (`rangeUnits`) has per checker's share
 * of the program's estimated cost, and at most per checker.
 */
const rangesPerShare = 2;
const rangesPerChecker = 2;

/**
 * The statement ranges that `count` checkers check declaration files in, as `CheckPlan.units`: those of
 * the files of `costs` whose estimated cost is more than a checker's share, which one checker would
 * finish long after the others. lib.dom.d.ts (2.4 MB) is such a file in a small program: one checker
 * took 150 ms on it while 15 waited. Each range is about half a share, of about equal text, and the
 * last one ends the file (`checkSourceFileRange`). `grouped` files (`checkGroups`) are checked whole.
 * TSC_TS_RANGES=0 checks every file whole; TSC_TS_RANGES=all checks every checked declaration file in
 * ranges, `count` of them.
 */
export function rangeUnits(
  checked: CheckedProgram,
  count: number,
  costs: CheckCosts,
  grouped: ReadonlySet<number> = new Set<number>(),
): number[] {
  const units: number[] = [];
  const mode = process.env.TSC_TS_RANGES;
  if (count < 2 || mode === '0') return units;
  const files = checked.program.getSourceFiles();
  const cost = costs.cost;
  let all = 0;
  for (const i of costs.order) all += cost[i]!;
  const share = all / count;
  for (const i of costs.order) {
    const file = files[i]!;
    if (!file.isDeclarationFile || grouped.has(i) || (mode !== 'all' && cost[i]! <= share)) continue;
    const statements = file.statements.nodes;
    const n = Math.min(
      statements.length,
      mode === 'all' ? count : Math.min(rangesPerChecker * count, Math.ceil((rangesPerShare * cost[i]!) / share)),
    );
    if (n < 2) continue;
    const text = file.end;
    let start = 0;
    for (let r = 1; r <= n && start < statements.length; r++) {
      let end = statements.length;
      if (r < n) {
        const target = (text * r) / n;
        end = start + 1;
        while (end < statements.length && statements[end - 1]!.end < target) end++;
      }
      units.push(i, start, end);
      start = end;
    }
  }
  return units;
}

/** The estimated cost of range `u` of `units`, its file's share by text. */
function unitCost(checked: CheckedProgram, costs: CheckCosts, units: readonly number[], u: number): number {
  const file = checked.program.getSourceFiles()[units[3 * u]!]!;
  return (costs.cost[units[3 * u]!]! * unitLength(file, units, u)) / Math.max(1, file.end);
}

/** The text length of the statements of range `u` of `units` of `file`. */
function unitLength(file: SourceFile, units: readonly number[], u: number): number {
  const statements = file.statements;
  return statements.at(units[3 * u + 2]! - 1).end - statements.at(units[3 * u + 1]!).pos;
}

/**
 * Plans emitting with `count` checkers (checking uses `planStaticSchedule`, whose order a run's
 * diagnostics depend on): the order to emit files in, the costliest files and the groups
 * (`checkGroups`; at least `count` entries, and every file costing more than a 32nd of a checker's
 * share), costliest first, from the shared queue; then the others split, in program order, into one
 * range of about equal cost per checker, each costliest first. With `inRanges`, the statement ranges
 * of large declaration files (`rangeUnits`) replace them in the shared queue.
 */
export function planSchedule(
  checked: CheckedProgram,
  count: number,
  costs = costOrder(checked),
  inRanges = false,
): CheckPlan {
  const order = costs.order;
  const cost = costs.cost;
  if (order.length <= count) {
    const units = inRanges ? rangeUnits(checked, count, costs) : [];
    if (units.length === 0) return new CheckPlan(order, -1, [], [], [], [], 0);
    // The ranges take the place of their files, all in one shared queue, costliest first.
    const split = new Set<number>();
    for (let u = 0; u < units.length; u += 3) split.add(units[u]!);
    const entries: number[] = order.filter((i) => !split.has(i));
    for (let u = 0; u < units.length / 3; u++) entries.push(-1 - u);
    const costOf = (k: number): number => (k < 0 ? unitCost(checked, costs, units, -1 - k) : cost[k]!);
    entries.sort((a, b) => costOf(b) - costOf(a));
    return new CheckPlan(entries, -1, [], [], [], [], 0, [], units);
  }
  let all = 0;
  for (const i of order) all += cost[i]!;
  // Files that cost more than a 128th of the program go first, costliest first: at the end of a range
  // they would make its checker finish last. A fixed fraction of the program, rather than of a
  // checker's share, keeps the cut in proportion to how many checkers drain the shared queue: it is a
  // 32nd of a share at 4 checkers and an eighth at 16, where a range is shorter and a file of the
  // same size would otherwise sit in it.
  let heavyCount = count;
  while (heavyCount < order.length && cost[order[heavyCount]!]! * 128 >= all) heavyCount++;
  // The groups go to the shared queue as one entry each, among the costliest files, by total cost.
  const groups = checkGroups(checked, count, groupLoad, costs);
  const grouped = new Set<number>();
  for (const group of groups) for (const i of group) grouped.add(i);
  const units = inRanges ? rangeUnits(checked, count, costs, grouped) : [];
  const split = new Set<number>();
  for (let u = 0; u < units.length; u += 3) split.add(units[u]!);
  const entries: number[][] = groups.slice();
  for (const i of order.slice(0, heavyCount)) if (!grouped.has(i) && !split.has(i)) entries.push([i]);
  for (let u = 0; u < units.length / 3; u++) entries.push([-1 - u]);
  const entryCost = (entry: number[]): number => {
    let sum = 0;
    for (const i of entry) sum += i < 0 ? unitCost(checked, costs, units, -1 - i) : cost[i]!;
    return sum;
  };
  entries.sort((a, b) => entryCost(b) - entryCost(a) || a[0]! - b[0]!);
  const heavy: number[] = [];
  const groupAt: number[] = [];
  for (const entry of entries)
    for (let k = 0; k < entry.length; k++) {
      heavy.push(entry[k]!);
      groupAt.push(k === 0 && entry.length > 1 ? entry.length : 0);
    }
  const rest = order
    .slice(heavyCount)
    .filter((i) => !grouped.has(i) && !split.has(i))
    .sort((a, b) => a - b);
  heavyCount = heavy.length;
  const planned = heavy.concat(rest);
  let total = 0;
  for (const i of rest) total += cost[i]!;
  const ranges: number[] = [];
  let position = heavyCount;
  let sum = 0;
  for (let c = 0; c < count; c++) {
    const start = position;
    const target = (total * (c + 1)) / count;
    while (position < planned.length && (c === count - 1 || sum + cost[planned[position]!]! / 2 <= target)) {
      sum += cost[planned[position]!]!;
      position++;
    }
    ranges.push(start, position);
    // A range is the files of a checker; within it, costliest first, so that the files other
    // checkers take from its end, and the last files anyone checks, are cheap.
    const range = planned.slice(start, position).sort((a, b) => cost[b]! - cost[a]! || a - b);
    for (let k = 0; k < range.length; k++) planned[start + k] = range[k]!;
  }
  // The costs of each position, with the libraries numbered in order of first use.
  const files = checked.program.getSourceFiles();
  const textLength = textLengths(checked.program);
  const libraryIds = new Map<number, number>();
  const libraryCosts: number[] = [];
  const lengths: number[] = [];
  const libraries: number[][] = [];
  let references = 0;
  for (const i of planned) {
    lengths.push(i < 0 ? unitLength(files[units[-3 * i - 3]!]!, units, -1 - i) : textLength[i]!);
    const ids: number[] = [];
    for (const k of costs.libraries[i < 0 ? units[-3 * i - 3]! : i]!) {
      let id = libraryIds.get(k);
      if (id === undefined) {
        id = libraryCosts.length;
        libraryIds.set(k, id);
        libraryCosts.push(costs.libraryReachCost[k]!);
      }
      ids.push(id);
    }
    libraries.push(ids);
    references += ids.length;
  }
  while (groupAt.length < planned.length) groupAt.push(0);
  if (process.env.TSC_TS_CHECKERS_TRACE !== undefined)
    for (const group of groups)
      process.stderr.write(
        `checkers: group of ${group.length}: ${group.map((i) => files[i]!.fileName.split('/').slice(-2).join('/')).join(' ')}\n`,
      );
  return new CheckPlan(planned, heavyCount, ranges, lengths, libraries, libraryCosts, references, groupAt, units);
}

/**
 * `plan`, a static schedule, as the fixed ranges with help (`helpedSchedule`): the same order and ranges,
 * with the text length of each position's file and the libraries it imports, numbered in order of first
 * use, as `planSchedule` gives a schedule of ranges (`takeCheapestEnd` reads them).
 */
function helpedPlan(checked: CheckedProgram, plan: CheckPlan, costs: CheckCosts): CheckPlan {
  const textLength = textLengths(checked.program);
  const libraryIds = new Map<number, number>();
  const libraryCosts: number[] = [];
  const lengths: number[] = [];
  const libraries: number[][] = [];
  const groups: number[] = [];
  let references = 0;
  for (const i of plan.order) {
    lengths.push(textLength[i]!);
    const ids: number[] = [];
    for (const k of costs.libraries[i]!) {
      let id = libraryIds.get(k);
      if (id === undefined) {
        id = libraryCosts.length;
        libraryIds.set(k, id);
        libraryCosts.push(costs.libraryReachCost[k]!);
      }
      ids.push(id);
    }
    libraries.push(ids);
    references += ids.length;
    groups.push(0);
  }
  return new CheckPlan(plan.order, helpedSchedule, plan.ranges, lengths, libraries, libraryCosts, references, groups, [], true);
}

/** Deterministic direct-edge static schedule used when transitive library closure expansion exceeds its budget. */
function planDirectStaticSchedule(checked: CheckedProgram, count: number, checkedOrder: readonly number[]): CheckPlan {
  const files = checked.program.getSourceFiles();
  const association = checkerAssociation(checked.program, count);
  const checkedFile: boolean[] = [];
  for (let i = 0; i < files.length; i++) checkedFile.push(false);
  for (const i of checkedOrder) checkedFile[i] = true;
  const members: number[][] = [];
  for (let c = 0; c < association.count; c++) members.push([]);
  for (let i = 0; i < files.length; i++) if (checkedFile[i]!) members[association.checkers[i]!]!.push(i);
  const order: number[] = [];
  const ranges: number[] = [];
  for (let c = 0; c < count; c++) {
    const start = order.length;
    for (const i of members[c] ?? []) order.push(i);
    ranges.push(start, order.length);
  }
  return new CheckPlan(order, staticSchedule, ranges, [], [], [], 0, [], [], true);
}

function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

/**
 * Port of `tsc-rs` `shard.rs::takers_costs`: what each checked file would cost a checker of another
 * lane that steals it, beyond its own placement weight — the node counts of the direct non-declaration
 * source files it imports, weighted by the share of other lanes that do not already hold them.
 */
function takersCosts(
  laneOf: Int32Array,
  checkedOrder: readonly number[],
  targets: readonly (readonly number[])[],
  files: readonly SourceFile[],
  lanes: number,
  coldCost: number,
): Float64Array {
  const nFiles = files.length;
  const costs = new Float64Array(nFiles);
  if (lanes < 2 || lanes > 64 || targets.length !== nFiles) return costs;
  // Rarely shared declaration dependencies have a cold, relatively expensive
  // first lookup. Schedule the files relying on those dependencies early,
  // while the lane still owns its entire range.
  const uses = new Int32Array(nFiles);
  const holdersLo = new Uint32Array(nFiles);
  const holdersHi = new Uint32Array(nFiles);
  for (let k = 0; k < checkedOrder.length; k++) {
    const file = checkedOrder[k]!;
    const lane = laneOf[file]!;
    if (lane < 32) {
      const bit = 1 << lane;
      holdersLo[file] = holdersLo[file]! | bit;
      const tList = targets[file]!;
      for (let j = 0; j < tList.length; j++) {
        const t = tList[j]!;
        uses[t]!++;
        holdersLo[t] = holdersLo[t]! | bit;
      }
    } else {
      const bit = 1 << (lane - 32);
      holdersHi[file] = holdersHi[file]! | bit;
      const tList = targets[file]!;
      for (let j = 0; j < tList.length; j++) {
        const t = tList[j]!;
        uses[t]!++;
        holdersHi[t] = holdersHi[t]! | bit;
      }
    }
  }
  const others = lanes - 1;
  for (let k = 0; k < checkedOrder.length; k++) {
    const file = checkedOrder[k]!;
    const tList = targets[file]!;
    let sum = 0;
    let cold = 0;
    for (let j = 0; j < tList.length; j++) {
      const t = tList[j]!;
      if (t === file) continue;
      if (files[t]!.isDeclarationFile) {
        if (uses[t]! < lanes) cold++;
        continue;
      }
      const heldBy = popcount32(holdersLo[t]!) + popcount32(holdersHi[t]!);
      const without = lanes - heldBy;
      sum += Math.floor((files[t]!.nodeCount * without) / others);
    }
    costs[file] = cold === 0 ? sum : sum + coldCost * cold / tList.length;
  }
  return costs;
}

/**
 * Reserve a piece of a large generated declaration module for its owner, then queue the rest on
 * the least loaded checkers before they start on their small files. As in tsrs's plan_splits, a
 * module taking even 40% of a lane's estimated load can dominate the whole round. Splitting small
 * modules or the default library instead duplicates the cost of resolving their declarations.
 *
 * A negative position encodes one entry in units (see CheckPlan). Only split top-level declarations.
 * An executable statement in an ambient context reports once per block, in visitation order.
 */
function placeDeclarationRanges(
  checked: CheckedProgram,
  members: number[][],
  weights: Float64Array,
  share: number,
  units: number[],
  unitWeights: number[],
): void {
  if (process.env.TSC_TS_RANGES === '0') return;
  const files = checked.program.getSourceFiles();
  const owners: number[] = [];
  const queue: number[] = [];
  const lanes: number[] = [];
  const loads: number[] = [];
  for (let c = 0; c < members.length; c++) {
    const list = members[c]!;
    if (list.length > 0) lanes.push(c);
    let load = 0;
    nextFile: for (let k = 0; k < list.length; k++) {
      const i = list[k]!;
      const w = weights[i]!;
      if (w > share / 200) load += w;
      if (w < share * 0.4) continue;
      const file = files[i]!;
      if (
        !file.isDeclarationFile ||
        file.end < 500_000 ||
        file.externalModuleIndicator === undefined ||
        checked.program.isSourceFileDefaultLibrary(file.path)
      )
        continue;
      const statements = file.statements;
      const n = Math.min(members.length, statements.length, Math.ceil((w * 8) / share));
      if (n < 2) continue;
      for (let j = 0; j < statements.length; j++) {
        const kind = statements.at(j).kind;
        if (kind !== SyntaxKind.VariableStatement && !isDeclarationStatementKind(kind)) continue nextFile;
      }
      // Cut at the closest statement boundary. A single very long declaration can span
      // several targets. Skip those targets rather than handing out tiny trailing pieces.
      let start = 0;
      let end = 0;
      for (let r = 1; r <= n; r++) {
        if (r === n) end = statements.length;
        else {
          const target = (file.end * r) / n;
          while (end < statements.length && statements.at(end).end < target) end++;
          if (end < statements.length) {
            const node = statements.at(end);
            if (node.end - target <= target - node.pos) end++;
          }
        }
        if (end === start || (start === 0 && end === statements.length)) continue;
        const u = unitWeights.length;
        units.push(i, start, end);
        const weight = (w * unitLength(file, units, u)) / file.end;
        unitWeights.push(weight);
        owners.push(c);
        if (start === 0) {
          list[k] = -1 - u;
          load += weight - w;
        } else queue.push(u);
        start = end;
      }
    }
    loads.push(load);
  }
  queue.sort((a, b) => unitWeights[b]! - unitWeights[a]!);
  for (const u of queue) {
    const owner = owners[u]!;
    let dest = -1;
    for (const c of lanes) {
      if (c !== owner && (dest < 0 || loads[c]! < loads[dest]!)) dest = c;
    }
    loads[dest] = loads[dest]! + unitWeights[u]!;
    members[dest]!.push(-1 - u);
  }
}

/**
 * Locality-grouped `--fast` schedule (ported from `tsc-rs` `shard.rs`): assigns directory subtrees
 * with module-worth FENNEL + 3 refinement passes + oversized isolation (`localityCheckerAssociation`),
 * then orders each lane heavy-and-high-taker-cost-first (`orderKey = weight + takersCost > share / 200`)
 * followed by light files in program order so the back of each lane is one cheap contiguous region
 * for 1-file-at-a-time back stealing (`takeFastLocalityPosition`).
 */
function planLocalityStaticSchedule(
  checked: CheckedProgram,
  count: number,
  checkedOrder: readonly number[],
  steal: boolean,
  pinnedRanges: boolean,
): CheckPlan {
  const ranges: number[] = [];
  if (count <= 1 || checkedOrder.length === 0) {
    const order = count === 1 ? checkedOrder.slice().sort((a, b) => a - b) : [];
    for (let c = 0; c < count; c++) ranges.push(0, order.length);
    return new CheckPlan(order, staticSchedule, ranges, [], [], [], 0, [], [], true);
  }
  const files = checked.program.getSourceFiles();
  if (pinnedRanges) {
    // At a requested width use the ordinary fixed ranges and file order.
    // Retain fine-grained tail stealing and shared variances, but freeze
    // these ranges together on an early limit, like the ordinary planner.
    const fixed = planStaticSchedule(checked, count, checkedOrder);
    if (!steal) return fixed;
    const prefix = [0];
    let total = 0;
    for (const i of fixed.order) {
      const file = files[i]!;
      total += Math.max(1, file.nodeCount + file.checkWeight);
      prefix.push(total);
    }
    if (total > 1_000_000_000) {
      const scale = 1_000_000_000 / total;
      for (let k = 1; k < prefix.length; k++) prefix[k] = Math.round(prefix[k]! * scale);
    }
    return new CheckPlan(fixed.order, fastLocalitySchedule, fixed.ranges, prefix, [], [], 0, [], [], false);
  }
  const association = localityCheckerAssociation(checked.program, count, checkedOrder);
  const weights = association.weights;
  const members: number[][] = [];
  for (let c = 0; c < count; c++) members.push([]);
  for (let k = 0; k < checkedOrder.length; k++) {
    const i = checkedOrder[k]!;
    members[association.checkers[i]!]!.push(i);
  }
  // On small projects, place the heaviest lane on c0 (main thread / P-core) before computing
  // taker costs so the critical file starts immediately.
  if (checkedOrder.length < 250) {
    const bucketOrder: number[] = [];
    const bucketMax: number[] = [];
    const bucketSum: number[] = [];
    for (let c = 0; c < count; c++) {
      bucketOrder.push(c);
      let mx = 0;
      let sm = 0;
      const list = members[c]!;
      for (let k = 0; k < list.length; k++) {
        const v = weights[list[k]!]!;
        if (v > mx) mx = v;
        sm += v;
      }
      bucketMax.push(mx);
      bucketSum.push(sm);
    }
    bucketOrder.sort((a, b) => bucketMax[b]! - bucketMax[a]! || bucketSum[b]! - bucketSum[a]! || a - b);
    const remap = new Int32Array(count);
    const sortedMembers: number[][] = [];
    for (let c = 0; c < count; c++) {
      const old = bucketOrder[c]!;
      remap[old] = c;
      sortedMembers.push(members[old]!);
    }
    for (let c = 0; c < count; c++) members[c] = sortedMembers[c]!;
    for (let k = 0; k < checkedOrder.length; k++) {
      const i = checkedOrder[k]!;
      association.checkers[i] = remap[association.checkers[i]!]!;
    }
  }
  let totalW = 0;
  let active = 0;
  let syntaxWeight = 0;
  let syntaxFiles = 0;
  for (let c = 0; c < count; c++) {
    const list = members[c]!;
    if (list.length > 0) active++;
    for (const i of list) {
      totalW += weights[i]!;
      if (steal && files[i]!.checkWeight > 0) {
        syntaxWeight += weights[i]!;
        syntaxFiles++;
      }
    }
  }
  const tCosts = takersCosts(association.checkers, checkedOrder, association.targets, files, count, totalW / (3 * count));
  const heavyAbove = totalW / (Math.max(active, 1) * 200);
  const protectedEnds: number[] = [];
  const units: number[] = [];
  const unitWeights: number[] = [];
  if (
    steal &&
    active > 1 &&
    checked.program.options.skipLibCheck !== true &&
    checked.program.options.noEmit === true &&
    !checkersReportDeclarations(checked) &&
    !checked.globalsInFileDiagnostics &&
    shareThreads !== true &&
    recycleFiles === 0
  ) {
    placeDeclarationRanges(checked, members, weights, totalW / active, units, unitWeights);
  }
  // After repeated limits, keep files over half the mean placement
  // weight with their owners. Compute the mean over files with weighted
  // syntax so that re-export stubs do not drive the cutoff down.
  const limitWeight = syntaxFiles > 0 ? syntaxWeight / (2 * syntaxFiles) : totalW / (2 * checkedOrder.length);
  const firstTransfer: number[] | undefined =
    checkedOrder.length < 250 && count > 4 && association.targets.length === files.length && units.length === 0
      ? [] : undefined;
  const order: number[] = [];
  for (let c = 0; c < count; c++) {
    const list = members[c]!;
    const start = order.length;
    if (list.length > 1) {
      const heavy: number[] = [];
      const light: number[] = [];
      for (let k = 0; k < list.length; k++) {
        const idx = list[k]!;
        if (idx < 0 || weights[idx]! + tCosts[idx]! > heavyAbove) heavy.push(idx);
        else light.push(idx);
      }
      if (heavy.length > 1) {
        if (units.length === 0) heavy.sort((a, b) => weights[b]! + tCosts[b]! - (weights[a]! + tCosts[a]!) || a - b);
        else {
          const cost = (i: number): number => (i < 0 ? unitWeights[-1 - i]! : weights[i]! + tCosts[i]!);
          heavy.sort((a, b) => cost(b) - cost(a) || a - b);
        }
      }
      if (light.length > 1) light.sort((a, b) => a - b);
      for (let k = 0; k < heavy.length; k++) order.push(heavy[k]!);
      for (let k = 0; k < light.length; k++) order.push(light[k]!);
    } else {
      for (let k = 0; k < list.length; k++) order.push(list[k]!);
    }
    if (firstTransfer !== undefined) {
      // A short wrapper may trigger the full cost of its dependency on a
      // fresh checker. Leave the first file in place and keep these wrappers
      // on its checker. Move the rest to the back without changing their order.
      let next = Math.min(start + 1, order.length);
      const tail: number[] = [];
      for (let p = next; p < order.length; p++) {
        const i = order[p]!;
        const file = files[i]!;
        let keep = false;
        if (file.checkWeight > 0) {
          const imports = association.targets[i]!;
          for (let j = 0; j < imports.length; j++) {
            const target = imports[j]!;
            const dep = files[target]!;
            if (dep.nodeCount > file.nodeCount * 10 || (dep.checkWeight === 0 && association.targets[target]!.length > 0)) {
              keep = true;
              break;
            }
          }
        }
        if (keep) order[next++] = i;
        else tail.push(i);
      }
      firstTransfer.push(next);
      for (let p = 0; p < tail.length; p++) order[next++] = tail[p]!;
    }
    ranges.push(start, order.length);
    if (steal) {
      let end = order.length;
      for (; end > start; end--) {
        const i = order[end - 1]!;
        if (i < 0) break;
        const file = files[i]!;
        if (file.nodeCount + file.checkWeight > limitWeight) break;
        // A small, syntactically dense wrapper can also hit a limit
        // if loading its cold dependencies costs more than the file.
        if (file.checkWeight > 2 * file.nodeCount && tCosts[i]! > weights[i]!) break;
      }
      protectedEnds.push(end);
    }
  }
  if (!steal) return new CheckPlan(order, staticSchedule, ranges, [], [], [], 0, [], [], true);
  // Prefix scheduling weights scaled to fit signed Int32 (`SchedulePlan.weightBefore`).
  const scale = totalW > 1_000_000_000 ? 1_000_000_000 / totalW : 1;
  const weightsBefore: number[] = [0];
  let acc = 0;
  for (let p = 0; p < order.length; p++) {
    const i = order[p]!;
    acc += (i < 0 ? unitWeights[-1 - i]! : weights[i]!) * scale;
    weightsBefore.push(Math.round(acc) | 0);
  }
  return new CheckPlan(order, fastLocalitySchedule, ranges, weightsBefore, [], [], 0, protectedEnds, units, false, firstTransfer);
}

/** Fixes each checked file's checker and its place in program order before any checker starts. */
export function planStaticSchedule(
  checked: CheckedProgram,
  count: number,
  checkedOrder: readonly number[] = checkedFiles(checked),
  costs?: CheckCosts,
  closureBudget = maxLibraryClosureEntries,
  costFirst = false,
): CheckPlan {
  const ranges: number[] = [];
  if (count <= 1 || checkedOrder.length === 0) {
    const order = count === 1 ? checkedOrder.slice().sort((a, b) => a - b) : [];
    for (let c = 0; c < count; c++) ranges.push(0, order.length);
    return new CheckPlan(order, staticSchedule, ranges, [], [], [], 0, [], [], true);
  }

  if (costs === undefined) {
    const structure = checkStructure(checked);
    costs = checkCosts(checked, structure, closureBudget);
    const cost = costs.cost;
    structure.order.sort((a, b) => cost[b]! - cost[a]! || a - b);
  }
  const libraryReach = costs.libraryReach;
  if (libraryReach === undefined) return planDirectStaticSchedule(checked, count, checkedOrder);

  const files = checked.program.getSourceFiles();
  const length = textLengths(checked.program);
  const included = new Set(checkedOrder);
  const ungrouped = new Set(checkedOrder);
  const groups: number[][] = [];
  for (const group of checkGroups(checked, count, groupLoad, costs)) {
    const members = group.filter((i) => ungrouped.delete(i));
    if (members.length > 0) groups.push(members);
  }
  for (const i of ungrouped) groups.push([i]);

  const importers = new Map<number, number[]>();
  for (const i of included) {
    for (const k of costs.imports[i]!) {
      if (!included.has(k)) continue;
      let by = importers.get(k);
      if (by === undefined) importers.set(k, (by = []));
      by.push(i);
    }
  }
  const libColdFactor = 0.5;
  const libraryCost = costs.libraryCost;
  const libraryReachCost = costs.libraryReachCost;
  const librariesOf = costs.libraries;
  const imports = costs.imports;
  const seenStamp = new Int32Array(files.length);
  let stamp = 0;
  const nextStamp = (): number => {
    if (stamp === 0x7fffffff) {
      seenStamp.fill(0);
      stamp = 0;
    }
    return ++stamp;
  };

  let totalOwn = 0;
  const entries = groups.map((members) => {
    const roots: number[] = [];
    const directories = new Set<string>();
    const neighbors = new Set<number>();
    let first = members[0]!;
    let own = 0;
    for (const i of members) {
      first = Math.min(first, i);
      own += length[i]!;
      directories.add(getDirectoryPath(files[i]!.fileName));
      for (const from of importers.get(i) ?? []) neighbors.add(from);
      for (const to of imports[i]!) if (included.has(to)) neighbors.add(to);
      for (const root of librariesOf[i]!) if (roots.indexOf(root) < 0) roots.push(root);
    }
    let weight = own;
    if (roots.length === 1) {
      weight += libColdFactor * libraryReachCost[roots[0]!]!;
    } else if (roots.length > 1) {
      const mark = nextStamp();
      for (const root of roots) {
        const reached = libraryReach.get(root);
        if (reached === undefined) continue;
        for (let r = 0; r < reached.length; r++) {
          const lib = reached[r]!;
          if (seenStamp[lib]! !== mark) {
            seenStamp[lib] = mark;
            weight += libColdFactor * libraryCost[lib]!;
          }
        }
      }
    }
    totalOwn += own;
    return { members, first, own, roots, directories, neighbors, weight };
  });
  entries.sort((a, b) => b.weight - a.weight || a.first - b.first);

  const avgOwn = totalOwn / count;
  const ceiling = avgOwn * 1.08;
  const libraryWords = (files.length + 31) >>> 5;
  const assigned = new Map<number, number>();
  const checkers = Array.from({ length: count }, () => ({
    files: [] as number[],
    roots: new Set<number>(),
    libraries: new Uint32Array(libraryWords),
    directories: new Set<string>(),
    load: 0,
  }));
  for (const entry of entries) {
    let best = 0;
    let bestOverflow = Infinity;
    let bestScore = Infinity;
    for (let c = 0; c < count; c++) {
      const checker = checkers[c]!;
      const load = checker.load;
      const overflow = Math.max(0, load + entry.own - ceiling);
      if (overflow > bestOverflow) continue;
      let score = load;
      if (overflow === 0) {
        let marginalLib = 0;
        if (entry.roots.length > 0) {
          let mark = 0;
          const bits = checker.libraries;
          for (const root of entry.roots) {
            if (checker.roots.has(root)) continue;
            const reached = libraryReach.get(root);
            if (reached === undefined) continue;
            if (mark === 0) mark = nextStamp();
            for (let r = 0; r < reached.length; r++) {
              const lib = reached[r]!;
              if (seenStamp[lib]! !== mark && (bits[lib >>> 5]! & (1 << (lib & 31))) === 0) {
                seenStamp[lib] = mark;
                marginalLib += libColdFactor * libraryCost[lib]!;
              }
            }
          }
        }
        score += marginalLib;
        if (marginalLib === 0) {
          let affinity = false;
          for (const dir of entry.directories) if (checker.directories.has(dir)) affinity = true;
          for (const i of entry.neighbors) if (assigned.get(i) === c) affinity = true;
          if (affinity) score -= Math.min(entry.own, avgOwn * 0.25);
        }
      }
      if (overflow < bestOverflow || score < bestScore || (score === bestScore && load < checkers[best]!.load)) {
        best = c;
        bestOverflow = overflow;
        bestScore = score;
      }
    }
    const checker = checkers[best]!;
    checker.load += entry.own;
    for (const i of entry.members) {
      checker.files.push(i);
      assigned.set(i, best);
    }
    const bits = checker.libraries;
    for (const root of entry.roots) {
      if (checker.roots.has(root)) continue;
      checker.roots.add(root);
      const reached = libraryReach.get(root);
      if (reached === undefined) continue;
      for (let r = 0; r < reached.length; r++) {
        const lib = reached[r]!;
        bits[lib >>> 5] = bits[lib >>> 5]! | (1 << (lib & 31));
      }
    }
    for (const dir of entry.directories) checker.directories.add(dir);
  }

  const order: number[] = [];
  const cost = costs.cost;
  for (const checker of checkers) {
    const start = order.length;
    if (costFirst) checker.files.sort((a, b) => cost[b]! - cost[a]! || a - b);
    else checker.files.sort((a, b) => a - b);
    for (const i of checker.files) order.push(i);
    ranges.push(start, order.length);
  }
  return new CheckPlan(order, staticSchedule, ranges, [], [], [], 0, [], [], true);
}

/** With TSC_TS_CHECKERS_TRACE: the single-threaded checker's statistics, like a checker thread's. */
export function traceSingleChecker(checked: CheckedProgram): void {
  if (process.env.TSC_TS_CHECKERS_TRACE === undefined) return;
  const c = checked.checker;
  const relations =
    c.subtypeRelation.size() +
    c.strictSubtypeRelation.size() +
    c.assignableRelation.size() +
    c.comparableRelation.size() +
    c.identityRelation.size();
  const cpu = process.threadCpuUsage();
  process.stderr.write(
    `checkers: single types ${c.typeCount} inst ${c.totalInstantiations} user ${Math.round(cpu.user / 1000)} sys ${Math.round(cpu.system / 1000)} rss ${residentMB().join('/')}MB symlinks ${c.symbolLinkTable.size} nodelinks ${c.nodeLinkTable.size} sigs ${c.signatureCount} rel ${relations}\n`,
  );
}

/** The file a position of the order checks: a file index, or for a statement range, its file's. */
function fileOfPosition(order: readonly number[], units: readonly number[], k: number): number {
  const i = order[k]!;
  return i >= 0 ? i : units[3 * (-1 - i)]!;
}

/**
 * Hands position `k` of the order on to another checker (TSC_TS_SHARE). The handed-on positions are a list in
 * `handoff`: a lock, their number, the number of checkers that may still hand positions on, then the positions.
 */
function handOff(handoff: Int32Array, k: number): void {
  while (Atomics.compareExchange(handoff, 0, 0, 1) !== 0) {
    // Another checker hands a position on or takes one.
  }
  const n = handoff[1]!;
  handoff[3 + n] = k;
  Atomics.store(handoff, 1, n + 1);
  Atomics.store(handoff, 0, 0);
  // Checkers with nothing else to check wait for handed-on positions.
  Atomics.notify(handoff, 1);
}

/**
 * Once checker `index` has no more positions of its own: a handed-on position it may check, waiting while other
 * checkers may still hand some on; -1 when none is left for it.
 */
function waitForHandedOff(
  handoff: Int32Array,
  forbidden: Int32Array,
  count: number,
  order: readonly number[],
  units: readonly number[],
  index: number,
): number {
  Atomics.sub(handoff, 2, 1);
  const start = performance.now();
  for (;;) {
    const n = Atomics.load(handoff, 1);
    const k = takeHandedOff(handoff, forbidden, count, order, units, index);
    if (k >= 0) {
      // Checking it, this checker may hand positions on again.
      Atomics.add(handoff, 2, 1);
      return k;
    }
    // The main thread checks what is handed on later, as it does the files of a thread that failed.
    if (Atomics.load(handoff, 2) === 0 || performance.now() - start > 2000) return -1;
    Atomics.wait(handoff, 1, n, 1);
  }
}

/**
 * A handed-on position checker `index` of `count` may check, removed from the handed-on positions; -1 if there is
 * none.
 */
function takeHandedOff(
  handoff: Int32Array,
  forbidden: Int32Array,
  count: number,
  order: readonly number[],
  units: readonly number[],
  index: number,
): number {
  if (Atomics.load(handoff, 1) === 0) return -1;
  while (Atomics.compareExchange(handoff, 0, 0, 1) !== 0) {
    // Another checker hands a position on or takes one.
  }
  const n = handoff[1]!;
  let found = -1;
  for (let j = 0; j < n; j++) {
    const k = handoff[3 + j]!;
    if (!isForbidden(forbidden, count, fileOfPosition(order, units, k), index)) {
      found = k;
      handoff[3 + j] = handoff[3 + n - 1]!;
      Atomics.store(handoff, 1, n - 1);
      break;
    }
  }
  Atomics.store(handoff, 0, 0);
  return found;
}

/**
 * The least text of shared library roots for the pre-phase to pay (`prephase`). The roots are the modules
 * checked files import directly, a subset of the reached library text `libraryBoundText` measures, so this
 * floor is lower than that one.
 */
const prephaseLeastText = 4_500_000;

/** TSC_TS_SHARE: the sharing data of each of `count` checker threads. */
// oxfmt-ignore
function threadSharingOf( // scriptc-allow SC6107 the array is built from a runtime value

  count: number,
  order: readonly number[],
  units: readonly number[],
  files: number,
  bounded: boolean,
  libraryRoots: readonly number[] = [],
): ThreadSharingData[] {
  const takers = new SharedArrayBuffer(4 * files);
  const forbidden = new SharedArrayBuffer(4 * files * forbiddenWords(count));
  // The checkers that missed on a key in each file, which a post requires (`ThreadSharing.demanded`). An unbounded
  // run posts as Phase 1 does and never reads it, so it gets a word rather than a bit per checker per file.
  const wanted = bounded ? new SharedArrayBuffer(4 * files * forbiddenWords(count)) : new SharedArrayBuffer(4);
  const handoff = new SharedArrayBuffer(4 * (3 + order.length));
  new Int32Array(handoff)[2] = count;
  const taken = new Int32Array(takers);
  taken.fill(-2);
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    if (i >= 0) {
      if (taken[i] === -2) taken[i] = 0;
    } else taken[units[3 * (-1 - i)]!] = -1;
  }
  const typeTable = new SharedArrayBuffer(8 * resultTableSize);
  const returnTable = new SharedArrayBuffer(8 * resultTableSize);
  const numberLogs: SharedArrayBuffer[] = [];
  const recordTables: SharedArrayBuffer[] = [];
  const stringLogs: SharedArrayBuffer[] = [];
  for (let i = 0; i < count; i++) {
    numberLogs.push(new SharedArrayBuffer(4 * numberLogSize));
    recordTables.push(new SharedArrayBuffer(4 * recordTableSize));
    stringLogs.push(new SharedArrayBuffer(2 * stringLogSize));
  }
  const used = new SharedArrayBuffer(4 * usedStride * count);
  // The stop switch (0 runs, 1 stops posting, 2 stops posting and translating) and the counters the
  // main thread reads at its window, a row per checker.
  const control = new SharedArrayBuffer(4);
  const stats = new SharedArrayBuffer(8 * shareStatColumns * count);
  // TSC_TS_PREPHASE: one word, the checkers that finished their library slice (`waitForLibrarySlices`), and
  // the roots to resolve: their count, then each root's file index.
  const prephaseBarrier = new SharedArrayBuffer(4);
  const prephaseRoots = new SharedArrayBuffer(4 * (1 + libraryRoots.length));
  const roots = new Int32Array(prephaseRoots);
  roots[0] = libraryRoots.length;
  for (let i = 0; i < libraryRoots.length; i++) roots[1 + i] = libraryRoots[i]!;
  const data: ThreadSharingData[] = [];
  for (let i = 0; i < count; i++)
    data.push({
      index: i,
      count,
      bounded,
      takers,
      forbidden,
      wanted,
      handoff,
      prephaseBarrier,
      prephaseRoots,
      typeTable,
      returnTable,
      nodeIds: lastNodeIdValue(),
      symbolIds: lastSymbolIdValue(),
      numberLogs,
      recordTables,
      stringLogs,
      used,
      control,
      stats,
    });
  return data;
}

/** TSC_TS_PREPHASE: the roots the checkers resolve before checking: none unless the main thread armed the pass. */
export function prephaseRootsFor(armed: boolean, roots: readonly number[]): readonly number[] {
  return armed ? roots : [];
}

/**
 * TSC_TS_PREPHASE: the unchecked declaration files that checked files of at least two checkers import, costliest
 * first (`end`): what the pre-phase resolves. A library only one checker reaches is resolved once at checking time
 * anyway, so resolving it ahead saves nothing.
 */
function prephaseRootFiles(checked: CheckedProgram, plan: CheckPlan, count: number): number[] {
  const program = checked.program;
  const files = program.getSourceFiles();
  const n = files.length;
  // Unchecked external declaration modules are the candidates; one pass over the files, then one over imports.
  const checkedFile = new Uint8Array(n);
  for (const i of plan.order) if (i >= 0) checkedFile[i] = 1;
  for (let u = 0; u < plan.units.length; u += 3) checkedFile[plan.units[u]!] = 1;
  const candidate = new Uint8Array(n);
  let candidateChars = 0;
  for (let i = 0; i < n; i++)
    if (checkedFile[i] === 0 && !program.isSourceFileDefaultLibrary(files[i]!.path) && isExternalModuleFile(files[i]!)) {
      candidate[i] = 1;
      candidateChars += files[i]!.end;
    }
  // If all external declaration candidates combined fall below `prephaseLeastText`, the shared
  // subset cannot reach the threshold either; skip the expensive `checkerAssociation` pass.
  if (candidateChars < prephaseLeastText) return [];
  // A shared root must be directly imported by at least two checked files; if all such candidates
  // combined fall below `prephaseLeastText`, skip `checkerAssociation`.
  const edges = program.addedFiles();
  const hits = new Uint8Array(n);
  let multiHitChars = 0;
  for (const i of plan.order) {
    if (i < 0) continue;
    for (const k of edges[i]!) {
      if (candidate[k] === 0) continue;
      const h = hits[k]!;
      if (h === 0) hits[k] = 1;
      else if (h === 1) {
        hits[k] = 2;
        multiHitChars += files[k]!.end;
      }
    }
  }
  if (multiHitChars < prephaseLeastText) return [];
  // The checkers a checked file would be assigned to, from the program alone (`checkerAssociation`): the
  // schedule may be a shared queue, where which checker takes a file is not fixed before checking, but the roots
  // worth resolving are the ones more than one checker's share of the program imports, and that share depends only
  // on the program and the count.
  const association = checkerAssociation(program, count);
  const roots = prephaseSharedRoots(plan.order, association.checkers, edges, candidate);
  roots.sort((a, b) => files[b]!.end - files[a]!.end || a - b);
  return roots;
}

/**
 * TSC_TS_PREPHASE: the candidates that checked files of at least two checkers import, from each checker's range of
 * `order` (`ranges`, two entries per checker) and the files each checked file adds (`edges`). The first two checkers
 * that import a candidate are kept per candidate: a bit mask would fold checkers `c` and `c + 32` into one bit, and
 * the count may pass 32 (`maxSharingCheckers` is 1023).
 */
export function prephaseSharedRoots(
  order: readonly number[],
  checkerOf: Int32Array,
  edges: readonly (readonly number[])[],
  candidate: Uint8Array,
): number[] {
  const n = candidate.length;
  const first = new Int32Array(n).fill(-1);
  const second = new Int32Array(n).fill(-1);
  const touched: number[] = [];
  for (const i of order) {
    if (i < 0) continue;
    const c = checkerOf[i]!;
    for (const k of edges[i]!) {
      if (candidate[k] === 0) continue;
      if (first[k] === -1) {
        first[k] = c;
        touched.push(k);
      } else if (second[k] === -1 && first[k] !== c) second[k] = c;
    }
  }
  return touched.filter((k) => second[k] !== -1);
}

/**
 * Checks files from the shared queue until it is empty; the main thread and checker threads alike.
 * A checker thread (`onMainThread` false) also sends back its global diagnostics. At `limit` files
 * it stops; `reserved` are the positions of a group its predecessor on `index` had not checked then.
 * With `emit` false it doesn't emit the files it checks (`checkersEmit`). With `checking` false it
 * only emits them (`startParallelCheck`). A position of the order below 0 is a statement range of a
 * declaration file, `-1 - u` for the range at `3 * u` in `units` (`CheckPlan.units`).
 */
export function checkFromQueue(
  checked: CheckedProgram,
  index: number,
  counter: Int32Array,
  order: number[],
  startedAt: number = Date.now(),
  onMainThread: boolean = true,
  limit: number = 0,
  reserved: readonly number[] = [],
  emit: boolean = true,
  emitKinds: readonly number[] | undefined = undefined,
  checking: boolean = true,
  units: readonly number[] = [],
  sharing: ThreadSharingData | undefined = undefined,
  statements: SharedStatementsData | undefined = undefined,
): CheckerResult {
  const start = performance.now();
  // TSC_TS_SHARE: each file's taker, which other checkers then take the results of its declarations from.
  const takers = sharing === undefined ? undefined : new Int32Array(sharing.takers);
  const forbidden = sharing === undefined ? undefined : new Int32Array(sharing.forbidden);
  const handoff = sharing === undefined ? undefined : new Int32Array(sharing.handoff);
  const sharingCount = sharing === undefined ? 0 : sharing.count;
  const readyAt = Date.now();
  const verbose = process.env.TSC_TS_CHECKERS_TRACE === '3';
  mark('checking');
  const files = checked.program.getSourceFiles();
  const done: number[] = [];
  const diagnostics: Diagnostic[][] = [];
  const declarations: Diagnostic[][] = [];
  const emits: EmitResult[] = [];
  const unitsDone: number[] = [];
  const reportingUnits: number[] = [];
  // Emit (or declaration emit) of a file right after checking it, with this checker.
  const emitting = checkersEmit(checked, emit);
  // Outputs are held for the main thread under `noEmitOnError`, where emit waits for every file's diagnostics,
  // and when a composite program's rebuild emits on the threads (`emitKinds`): its main thread decides which
  // unchanged declaration files not to write (`EmitFilesHandler.skipDtsOutputOfComposite`).
  // Under `noEmitOnError` a file with diagnostics keeps the program from emitting (`blockEmit`).
  const blocksOnErrors = emitting && checked.program.options.noEmitOnError === true;
  const holding =
    blocksOnErrors || (emitting && checked.program.options.composite === true && emitKinds !== undefined)
      ? new HoldingWriter()
      : undefined;
  const writer = emitting ? (holding ?? parallelCheck.writer) : undefined;
  const emitter = writer !== undefined || checkersReportDeclarations(checked) ? new ProgramEmitter(checked) : undefined;
  // An incremental program records the signatures of the declaration files on the main thread.
  const options = checked.program.options;
  const signatures =
    writer !== undefined && isIncremental(options) && getEmitDeclarations(options)
      ? new DeclarationSignatureWriter(writer, options)
      : undefined;
  const plan = schedulePlan(counter);
  // A checker in a static schedule never hands its files to another: whether a file's checker had
  // resolved a type before it reached the file is part of the file's diagnostics.
  const staticOrder = Atomics.load(counter, 2) === staticSchedule;
  const helped = Atomics.load(counter, 2) === helpedSchedule || Atomics.load(counter, 2) === fastLocalitySchedule;
  const fast = isFastMode();
  if (Atomics.load(counter, 2) === fastLocalitySchedule) {
    const limit = Atomics.load(counter, counter.length - 2);
    if (limit > 0) {
      checked.checker.sharedVariances = counter;
      checked.checker.sharedVarianceLimit = limit;
    }
  }
  const retirement = staticOrder ? 0 : retirementMemory(index);
  // A round of the shared queue is checked again on the fixed ranges once a checker made an
  // instantiation-limit hit (`startParallelCheck`): the main thread hears of the first hit when it is made,
  // not with this thread's result. Not where this thread writes files: the main thread lets such a round end.
  // A limit hit changes subsequent instantiations even when its diagnostic is suppressed.
  if (endsAtLimit && hostTakesHelp() && !onMainThread && !staticOrder && checking && writer === undefined) {
    const post = parallelCheck.limitHit;
    if (post !== undefined) {
      const checker = checked.checker;
      checker.onInstantiationLimit = () => {
        checker.onInstantiationLimit = undefined;
        mark('instantiation limit');
        // A limit on a still-fixed lane needs no retry.
        if (helped && keepRangesFixed(counter, index, plan)) return;
        post();
      };
    }
  }
  // The statements of the program's huge containers are shared between the checkers of the fixed ranges with
  // help (shared-statements.ts), or dynamic queue in `--fast` mode, where this thread only checks: every
  // statement's side effects are not then in one checker, which emit, declaration diagnostics and a checker
  // continued at its file limit need.
  const allowSharedStatements = helped || (fast && !staticOrder);
  const sharedStatements =
    statements !== undefined &&
    allowSharedStatements &&
    !onMainThread &&
    checking &&
    limit === 0 &&
    writer === undefined &&
    (fast || emitter === undefined)
      ? new SharedStatements(statements, files)
      : undefined;
  if (sharedStatements !== undefined) {
    checked.checker.sharedStatements = sharedStatements;
    if (sharedStatements.refKinds !== undefined) checked.checker.recordSharedRefKinds = sharedStatements.refKinds;
  }
  let memoryReadAt = 0;
  let more = false;
  let left: number[] = [];
  for (const k of reserved) reservedBy(index).push(k);
  // TSC_TS_PREPHASE: resolve this thread's slice of the unchecked declaration files, then wait for the
  // others (`ThreadSharing.prephase` is set only where the pre-phase armed).
  if (sharing !== undefined && checking) {
    const threadSharing = checked.checker.threadSharing;
    if (threadSharing !== undefined && threadSharing.prephase) {
      if (process.env.TSC_TS_CHECKERS_TRACE !== undefined)
        process.stderr.write(
          `prephase: thread ${threadSharing.data.index} resolves ${threadSharing.prephaseRoots[0]} roots\n`,
        );
      mark('prephase slice');
      resolveLibrarySlice(checked.checker);
      mark('prephase resolved');
      waitForLibrarySlices(checked.checker);
      mark('prephase done');
    }
  }
  for (;;) {
    // At its file limit the thread ends; a new one continues its schedule index, and the rest of the
    // group it took, which no other checker takes.
    if (limit > 0 && done.length >= limit) {
      more = true;
      left = reservedBy(index).splice(0);
      // The thread that continues doesn't share results, so it hands nothing on.
      if (handoff !== undefined) Atomics.sub(handoff, 2, 1);
      break;
    }
    // Except on checker 0, read the process's memory every 20 ms at most.
    if (retirement > 0 && performance.now() - memoryReadAt >= 20) {
      memoryReadAt = performance.now();
      // On the fixed ranges with help the rest of a retired checker's range is taken by the others: that is
      // taking another's files, which ranges kept fixed at an instantiation limit do not allow.
      const resident = residentBytes();
      if (
        resident >= retirement &&
        (!helped || takesOthersFiles(counter)) &&
        retires(counter, index, retirement, resident)
      ) {
        if (handoff !== undefined) Atomics.sub(handoff, 2, 1);
        break;
      }
    }
    let k = handoff !== undefined ? takeHandedOff(handoff, forbidden!, sharingCount, order, units, index) : -1;
    if (k < 0) k = takePosition(counter, order.length, index, plan);
    if (k < 0 && handoff !== undefined) k = waitForHandedOff(handoff, forbidden!, sharingCount, order, units, index);
    if (k < 0) break;
    const i = order[k]!;
    // A file this checker took results for before anyone took it goes to another checker.
    if (forbidden !== undefined && i >= 0 && isForbidden(forbidden, sharingCount, i, index)) {
      handOff(handoff!, k);
      continue;
    }
    if (takers !== undefined && i >= 0) Atomics.store(takers, i, index + 1);
    if (i < 0) {
      // A statement range of a declaration file, which has nothing to emit.
      const u = -1 - i;
      const file = files[units[3 * u]!]!;
      const rangeStart = verbose || timeline ? performance.now() : 0;
      const reports = checking && checked.checkRange(file, units[3 * u + 1]!, units[3 * u + 2]!);
      unitsDone.push(u);
      if (reports) reportingUnits.push(u);
      // A range doesn't block emit under `noEmitOnError`: what its checker found may be suppressed
      // (`// @ts-ignore`) or not the file's, which this thread doesn't know. The main thread decides
      // from the file's diagnostics, and the outputs are held for it.
      if (timeline)
        markAt(
          rangeStart,
          `range ${(performance.now() - rangeStart).toFixed(1)} pos ${k} statements ${units[3 * u + 1]}-${units[3 * u + 2]} ${file.fileName}`,
        );
      if (verbose)
        process.stderr.write(
          `checkers: range ${index} ${(performance.now() - rangeStart).toFixed(1)}ms statements ${units[3 * u + 1]}-${units[3 * u + 2]} ${file.fileName}\n`,
        );
      continue;
    }
    done.push(i);
    const fileStart = verbose || timeline ? performance.now() : 0;
    // Without `checking` the file is only emitted: declaration emit checks what it needs.
    // In `--fast` mode, board files return raw checker diagnostics so `joinSharedStatements` can merge
    // helper diagnostics before applying `// @ts-expect-error` / `// @ts-ignore` directives.
    const fileDiagnostics = checking
      ? fast && sharedStatements !== undefined && sharedStatements.hasFile(i)
        ? checked.checker.getDiagnostics(files[i]!)
        : checked.unfilteredDiagnosticsOfFile(files[i]!)
      : [];
    diagnostics.push(fileDiagnostics);
    if (blocksOnErrors && fileDiagnostics.length > 0) blockEmit(counter);
    if (timeline)
      markAt(
        fileStart,
        `file ${(performance.now() - fileStart).toFixed(1)} pos ${k} ${files[i]!.text.length} ${files[i]!.fileName}`,
      );
    if (verbose)
      process.stderr.write(
        `checkers: file ${index} ${(performance.now() - fileStart).toFixed(1)}ms ${files[i]!.text.length} ${files[i]!.fileName}\n`,
      );
    if (blocksOnErrors && blocksEmit(counter)) {
      // The program won't emit (`handleNoEmitOnError`).
      const skipped = new EmitResult();
      skipped.emitSkipped = true;
      emits.push(skipped);
    } else if (writer !== undefined) {
      const emitStart = timeline ? performance.now() : 0;
      const kind = (emitKinds === undefined ? EmitOnly.All : emitKinds[i]!) as EmitOnly;
      // Global diagnostics found while emitting are not reported: the program collects them
      // before it emits.
      const checker = checked.checker;
      if (kind < 0) emits.push(new EmitResult());
      else if (signatures !== undefined) {
        signatures.file = files[i]!;
        const result = checker.withoutGlobalDiagnostics(() => emitter!.emit([files[i]!], kind, signatures));
        for (const s of signatures.take()) result.declarationSignatures.push(s);
        if (holding !== undefined) for (const o of holding.take()) result.heldOutputs.push(o);
        emits.push(result);
      } else {
        const result = checker.withoutGlobalDiagnostics(() => emitter!.emit([files[i]!], kind, writer));
        if (holding !== undefined) for (const o of holding.take()) result.heldOutputs.push(o);
        emits.push(result);
      }
      if (timeline) markAt(emitStart, `emit ${(performance.now() - emitStart).toFixed(1)} ${files[i]!.fileName}`);
    } else if (emitter !== undefined)
      declarations.push(
        checked.checker.withoutGlobalDiagnostics(() => declarationDiagnosticsOfFile(emitter, files[i]!)),
      );
    // What emitting found and forgot can stay cached in this checker (a missing global type, an
    // instantiation too deep), where checking a later file would report it: a new checker continues
    // the schedule, as at the file limit.
    if (checked.checker.forgottenGlobalDiagnostics() > 0) {
      more = true;
      left = reservedBy(index).splice(0);
      break;
    }
  }
  // No file left to take: this checker takes statements of a huge container another checker is in, unless
  // the ranges are kept fixed. That is taking another's files (`helpedSchedule`).
  if (sharedStatements !== undefined && !more) {
    let taking = false;
    while (statementsLeft(sharedStatements)) {
      if (!taking) {
        if (helped && !takesOthersFiles(counter)) break;
        taking = true;
        mark('helping with statements');
      }
      if (!helpWithStatements(checked.checker, sharedStatements, Atomics.load(counter, 3))) break;
    }
  }
  const helpedDiagFiles: number[] = [];
  const helpedDiagnostics: Diagnostic[][] = [];
  if (fast && sharedStatements !== undefined && sharedStatements.helpedFiles.length > 0) {
    for (const fileIdx of sharedStatements.helpedFiles) {
      if (done.indexOf(fileIdx) >= 0) continue;
      const hd = checked.checker.diagnostics.forFile(files[fileIdx]!.fileName);
      if (hd.length > 0) {
        helpedDiagFiles.push(fileIdx);
        helpedDiagnostics.push(hd);
      }
    }
  }
  mark(`checked ${done.length} files, ${unitsDone.length} ranges`);
  // On the main thread, those from before checking are the program's own (`ownGlobalDiagnostics`), and
  // CheckedProgram.getGlobalDiagnostics deduplicates them with these.
  const globals = (onMainThread ? checked.checker.getGlobalDiagnostics() : checked.getGlobalDiagnostics()).slice();
  let stats: number[] = [];
  if (process.env.TSC_TS_CHECKERS_TRACE !== undefined) {
    const cpu = process.threadCpuUsage();
    const checker = checked.checker;
    const relations =
      checker.subtypeRelation.size() +
      checker.strictSubtypeRelation.size() +
      checker.assignableRelation.size() +
      checker.comparableRelation.size() +
      checker.identityRelation.size();
    stats = [
      startedAt,
      readyAt,
      Date.now(),
      checker.typeCount,
      checker.totalInstantiations,
      cpu.user / 1000,
      cpu.system / 1000,
      residentMB()[0]!,
      checker.symbolLinkTable.size,
      checker.nodeLinkTable.size,
      checker.signatureCount,
      relations,
    ];
  }
  return new CheckerResult(
    index,
    done,
    diagnostics,
    declarations,
    globals,
    performance.now() - start,
    stats,
    more,
    left,
    emits,
    unitsDone,
    reportingUnits,
    onMainThread ? [] : [checked.checker.typeCount, checked.checker.totalInstantiations, checked.checker.symbolCount],
    checked.checker.instantiationLimitHits,
    sharedStatements === undefined ? [] : sharedStatements.helped,
    sharedStatements === undefined ? [] : sharedStatements.reporting,
    helpedDiagFiles,
    helpedDiagnostics,
    checked.checker.starConflictFiles === undefined ? undefined : Array.from(checked.checker.starConflictFiles),
  );
}

/**
 * Whether the main thread is one of the checkers, given whether threads share the published program.
 * In scriptc builds it is not: the main thread carries the memory state of loading the program, and
 * checking there is slower than on a new thread (on Playwright the same files took 1.5 times as long
 * on the main thread, its cycle collector took twice the share of a checker thread's, and a checker
 * created on it after publishing was no faster), so the main thread often finished last. Starting
 * one more thread costs well under a millisecond. Under Node.js, where every checker thread builds
 * its own copy of the program, the main thread checks too.
 */
export function mainThreadChecks(shared: boolean): boolean {
  return !shared;
}

/**
 * Whether the run reads the memory fit of sharing (`checkDecisionOf`): the static rule reads it where
 * the signals point at sharing, and a run the learning rules read may adopt sharing the static rule
 * leaves off, or explore it, when its samples show the configuration faster (DESIGN 4.3-4.4).
 *
 * A pin on sharing chooses sharing without a rule, but where it pins sharing on the learning rules still
 * compare checker counts with it, and every count they may adopt reads how many fit memory with sharing's
 * peak: a pinned count that no rule can change, and `TSC_TS_AUTO=0`, read nothing.
 */
export function sharingFitNeeded(config: RunConfig, signals: CheckSignals): boolean {
  if (config.automaticity === Automaticity.Off) return false;
  if (config.shareSource === Source.Pinned) {
    return (
      config.share &&
      !config.checkersPinned &&
      config.checkersSource !== Source.Pinned &&
      learns(config.automaticity) &&
      config.record !== undefined
    );
  }
  if (sharingCandidate(signals)) return true;
  return learns(config.automaticity) && config.record !== undefined;
}

/**
 * What `decideCheck` needs of the run besides its signals: whether the checker threads of a shared
 * program may share results (`startParallelCheck` makes the same test), and, where sharing is possible
 * and a rule that may choose it reads the estimate, how many checkers fit memory with sharing's peak
 * (`sharingFitNeeded`). The estimate costs a pass over the program's files and its memory limit, so it
 * is computed only where a rule reads it: a run without a record pays only where the static rule's
 * signals point at sharing, and one checker, a program that is not shared, a pinned run or
 * `TSC_TS_AUTO=0` pay nothing.
 */
function checkDecisionOf(config: RunConfig, signals: CheckSignals, program: Program, shared: boolean): CheckDecision {
  // `mainThreadChecks` is false whenever the program is shared (`!shared`), as sharing needs.
  const possible = shared && signals.count > 1 && signals.count <= maxSharingCheckers;
  const fit = possible && sharingFitNeeded(config, signals) ? memoryFit(program) : undefined;
  // A run whose record the learning rules read also names the shape its samples describe, the CPUs a
  // count may use, the memory a configuration may not exceed and the time a control sample ages from.
  const learning = config.records || config.record !== undefined;
  return {
    possible,
    fit,
    shape: learning ? recordShapeOf(program, signals) : undefined,
    cpus: Math.min(availableCpus(), maxAutoCheckers),
    memoryBytes: memoryLimit(),
    now: Math.floor(Date.now() / 1000),
  };
}

/** The program's shape for its record (`RecordShape`), with the shares the sharing rule reads as `F`. */
function recordShapeOf(program: Program, signals: CheckSignals): RecordShape {
  const files = program.getSourceFiles();
  let chars = 0;
  let declarationChars = 0;
  for (const file of files) {
    chars += file.end;
    if (file.isDeclarationFile) declarationChars += file.end;
  }
  return {
    files: files.length,
    chars,
    declarationChars,
    checkChars: chars - declarationChars,
    library: Math.round(signals.library),
    own: Math.round(signals.own),
    redundancy: signals.redundancy,
    fileShare: Math.max(signals.declarationShare, signals.nodeModulesShare),
  };
}

/** What the counters of `count` checkers say at the sharing window: milliseconds saved and spent. */
interface SharingNumbers {
  /** What taking posted results saved, over the checkers: the computations they did not repeat. */
  readonly saved: number;
  /**
   * What posting cost: exporting and translating results. Translating a result reads its records in
   * place inside `ThreadSharing.translatePosted`'s timed translation, so `translationMs` holds that
   * reading too; counting a separate unpacking time would charge the window for it twice.
   */
  readonly spent: number;
  readonly posted: number;
  readonly translated: number;
}

/**
 * The counters of `count` checkers' rows of `stats` (`ThreadSharing.writeStats`), summed. The tests read
 * this, next to the window it feeds.
 */
export function sharingNumbers(stats: Float64Array, count: number): SharingNumbers {
  let saved = 0;
  let spent = 0;
  let posted = 0;
  let translated = 0;
  for (let i = 0; i < count; i++) {
    const row = i * shareStatColumns;
    saved += stats[row + shareStatSaved]!;
    spent += stats[row + shareStatExport]! + stats[row + shareStatTranslation]!;
    posted += stats[row + shareStatPosted]!;
    translated += stats[row + shareStatTranslated]!;
  }
  return { saved, spent, posted, translated };
}

/**
 * The control a sharing run's numbers ask for: 2 when it saved less than 1.5 times what it spent, 1
 * when the posts go untaken (under 5% of them, and at least one), else 0. Stopping takes a minute at
 * worst, when the window's numbers are still too early to tell.
 */
export function stopLevel(numbers: SharingNumbers): number {
  if (numbers.saved < 1.5 * numbers.spent) return 2;
  if (numbers.posted > 0 && numbers.translated / numbers.posted < 0.05) return 1;
  return 0;
}

/**
 * Whether the rules of a run of `config` at `count` checkers read the check signals (`checkSignals`).
 * Two rules read them:
 *
 * - the library-bound cut (`decideCheck`), wherever the count is not pinned and is above tsgo's four.
 *   This is the decision a run made before the automatic selection, and `TSC_TS_AUTO=0` keeps it: with
 *   selection off the count is not cut for sharing either, but dropping the signals would leave the
 *   cut nothing to read and start checkers the cut would not;
 * - the sharing rule, at `minSharingCheckers` or more, where neither the count nor sharing is pinned
 *   (the cut may leave the count sharing was measured at, so the signals are read before it).
 *
 * A pinned count and a pinned sharing read neither, and pay nothing for the pass over the ranges.
 */
export function signalsNeeded(config: RunConfig, count: number): boolean {
  const cut = config.checkersSource === Source.Default && count > tsgoCheckers;
  if (config.automaticity === Automaticity.Off) return cut;
  return cut || (config.shareSource === Source.Default && count >= minSharingCheckers);
}

/**
 * What `plan`, made with `count` checkers, shows about the cost of checking (`CheckSignals`): the
 * libraries a range reaches and the files it checks, the share of that a second range reaches too, and
 * the shares of declaration and node_modules files of the program. Computed where a rule may read them
 * (`signalsNeeded`) and left at zero elsewhere: a pinned count needs none of them, and the pass over
 * every range's libraries costs a millisecond on a large program.
 */
function checkSignals(
  checked: CheckedProgram,
  plan: CheckPlan,
  structureOf: () => CheckStructure,
  count: number,
  config: RunConfig | undefined = undefined,
): CheckSignals {
  const ranges = plan.ranges.length >> 1;
  const signals = new CheckSignals(count, ranges);
  const program = checked.program;
  // What a rule would read, what the run's record writes (`config.records`), or what a doctor child
  // reports (`config.measure`), is computed; a pinned count with records off and no report pays nothing.
  const deciding =
    config === undefined
      ? checkersPolicy(process.env) === 'auto' && program.options.checkers === undefined && count > tsgoCheckers
      : signalsNeeded(config, count);
  const wanted = deciding || (config !== undefined && (config.records || config.measure));
  if (!wanted || ranges === 0) return signals;
  // The libraries each range's files import and what they reach; computed only where a rule reads them.
  const structure = structureOf();
  const files = program.getSourceFiles();
  const length = textLengths(program);
  const nFiles = files.length;
  const isLib = new Uint8Array(nFiles);
  let declarationFiles = 0;
  let nodeModulesFiles = 0;
  for (let i = 0; i < nFiles; i++) {
    const f = files[i]!;
    if (f.isDeclarationFile) declarationFiles++;
    if (f.path.indexOf('/node_modules/') >= 0) nodeModulesFiles++;
    if (!program.isSourceFileDefaultLibrary(f.path) && isExternalModuleFile(f)) isLib[i] = 1;
  }
  for (let k = 0; k < structure.order.length; k++) isLib[structure.order[k]!] = 0;
  let library = 0;
  let own = 0;
  // The libraries every range reaches together, each counted once (`CheckSignals.redundancy`).
  const inUnion = new Uint8Array(nFiles);
  const seen = new Int32Array(nFiles);
  const stack: number[] = [];
  let unionChars = 0;
  for (let r = 0; r < ranges; r++) {
    const stamp = (r + 1) | 0;
    const pEnd = plan.ranges[2 * r + 1]!;
    for (let p = plan.ranges[2 * r]!; p < pEnd; p++) {
      const position = plan.order[p]!;
      const i = position >= 0 ? position : plan.units[3 * (-1 - position)]!;
      own += position >= 0 ? length[i]! : unitLength(files[i]!, plan.units, -1 - position);
      const libs = structure.libraries[i]!;
      for (let j = 0; j < libs.length; j++) {
        const k = libs[j]!;
        if (seen[k] !== stamp) {
          seen[k] = stamp;
          stack.push(k);
        }
      }
    }
    while (stack.length > 0) {
      const k = stack.pop()!;
      library += length[k]!;
      if (inUnion[k] === 0) {
        inUnion[k] = 1;
        unionChars += length[k]!;
      }
      const imps = structure.imports[k];
      if (imps !== undefined) {
        for (let j = 0; j < imps.length; j++) {
          const t = imps[j]!;
          if (seen[t] !== stamp && isLib[t] !== 0) {
            seen[t] = stamp;
            stack.push(t);
          }
        }
      }
    }
  }
  signals.library = library / ranges;
  signals.own = own / ranges;
  // Every range can be empty (all of a program's files in the shared queue), so `library + own` can be 0.
  signals.redundancy = library + own === 0 ? 0 : (library - unionChars) / (library + own);
  signals.declarationShare = declarationFiles / files.length;
  signals.nodeModulesShare = nodeModulesFiles / files.length;
  if (config !== undefined) config.signals = signals;
  if (process.env.TSC_TS_CHECKERS_TRACE !== undefined)
    process.stderr.write(
      `checkers: ranges reach ${Math.round(signals.library / 1000)}K library chars and check ${Math.round(signals.own / 1000)}K on average, ${Math.round(signals.redundancy * 100)}% of it reached twice: ${libraryBoundCount(count, signals.library, signals.own)} checkers\n`,
    );
  return signals;
}

/**
 * Checks `checked` with `checkers` checkers (fewer where the configuration chooses so: `decideCheck`,
 * run-config.ts) and calls `done` with the wall time once `checked` holds every file's diagnostics.
 */
/**
 * Shares the program of `checked` with checker threads (scriptc builds): this thread's checker merges the
 * globals and module augmentations, which checker threads start from, and the program is published, so
 * immutable from then on. `startParallelCheck` does this first unless it was done before.
 */
export function shareWithCheckers(checked: CheckedProgram): void {
  const program = checked.program;
  program.prepareForSharing();
  mark('prepared for sharing');
  program.mergedGlobals = shareMergedGlobals(checked.checker);
  mark('globals merged');
  // Checker threads emit, or report declaration errors, with the program's indexes.
  const options = program.options;
  if (options.noEmit !== true || getEmitDeclarations(options)) {
    program.emitIndexes = new EmitIndexes(program);
    mark('emit indexes built');
  }
  mark('libraries verified');
  publish(program);
  mark('program published');
  // Lazily parsed JSDoc goes to a table of this thread.
  useLazyJSDocTable();
  checked.sharedWithCheckers = true;
}

/**
 * Whether any file reports an instantiation limit (`TS2589`, `TS5114`, `TS5115`). A checker reports one at
 * the node it is resolving when the instantiation reaches the depth limit, and whether it reaches it there
 * depends on the types the checker resolved before: with the shared queue that is the order its checkers
 * took the files in, with the fixed ranges a function of the program.
 */
function hasInstantiationLimitDiagnostic(perFile: readonly (Diagnostic[] | undefined)[]): boolean {
  for (const diagnostics of perFile) {
    if (diagnostics === undefined) continue;
    for (const d of diagnostics) {
      const message = d.message;
      if (
        message === Diagnostics.Type_instantiation_is_excessively_deep_and_possibly_infinite ||
        message === Diagnostics.Instantiations_of_type_0_appear_infinitely_circular ||
        message === Diagnostics.Instantiations_of_the_following_types_appear_infinitely_circular_Colon_0
      )
        return true;
    }
  }
  return false;
}

/**
 * Checks `checked` on `checkers` threads and calls `done` once they are done. With `emits`, each thread
 * emits the files it checks (`emitKinds` limits what). With `checking` false, the threads only emit:
 * for a program whose report has no semantic diagnostics, so that no file is checked in full. With
 * `emitsTo`, the emit results go only there, by file index, and nothing else the threads find reaches
 * the program: a declaration thread (parallel-emit.ts), while this thread's checker checks. With
 * `declarationsTo`, the same holds for the declaration errors of a `noEmit` program
 * (`checkersReportDeclarations`). `config` is the run's configuration: the count it chose is decided
 * here, once the program is bound and the plan made, and sharing is what it holds. `fixedRanges` checks
 * every file on the schedule that fixes a file's checker (`planStaticSchedule`); a check of the shared
 * queue that reports an instantiation limit starts one of these, as described where `finish` does.
 */
const parkedCheckerWorkers: Worker[] = [];

function drainParkedCheckerWorkers(): void {
  while (parkedCheckerWorkers.length > 0) {
    const w = parkedCheckerWorkers.pop()!;
    try {
      w.postMessage(null);
    } catch {
      // Already exited.
    }
  }
}

export function startParallelCheck(
  checked: CheckedProgram,
  checkers: number,
  done: (checkTime: number) => void,
  emits: boolean = true,
  emitKinds: number[] | undefined = undefined,
  checking: boolean = true,
  emitsTo: (EmitResult | undefined)[] | undefined = undefined,
  declarationsTo: (Diagnostic[] | undefined)[] | undefined = undefined,
  config: RunConfig | undefined = undefined,
  fixedRanges: boolean = false,
): void {
  drainParkedCheckerWorkers();
  let count = checkers;
  const start = performance.now();
  // A round that the shared queue's output makes unusable (an instantiation limit) is checked again with
  // the fixed ranges; this puts back the counters and the global diagnostics it reported first.
  const typesAtStart = checked.threadTypeCount;
  const instantiationsAtStart = checked.threadInstantiations;
  const symbolsAtStart = checked.threadSymbolCount;
  const globalsAtStart = checked.parallelGlobalDiagnostics.length;
  const program = checked.program;
  const files = program.getSourceFiles();
  const trace = process.env.TSC_TS_CHECKERS_TRACE !== undefined;
  const shared = sharesPublishedGraphs;
  const epoch = Date.now();
  if (trace) process.stderr.write(`checkers: start at ${epoch} rss ${residentMB().join('/')}MB\n`);
  if (shared && !checked.sharedWithCheckers) {
    shareWithCheckers(checked);
    if (trace)
      process.stderr.write(
        `checkers: published the program in ${(performance.now() - start).toFixed(1)}ms rss ${residentMB().join('/')}MB\n`,
      );
  }
  const orderStart = performance.now();
  const checkedOrder = checkedFiles(checked);
  let structure: CheckStructure | undefined = undefined;
  const structureOf = (): CheckStructure => (structure ??= checkStructure(checked, checkedOrder));
  const fast = isFastMode();
  const dynamicCheck = !fixedRanges && (process.env.TSC_TS_CHECK_DYNAMIC ?? '1') !== '0';
  // A restarted round uses precisely the same initial assignment and file order
  // as the first round, with help disabled. The chosen count carries over too.
  const localityEnv = process.env.TSC_TS_FAST_LOCALITY;
  const useFastLocality =
    fast && checking && localityEnv !== '0' && (localityEnv === '1' || checkedOrder.length >= 100);
  const pinnedRanges =
    useFastLocality && localityEnv !== '1' &&
    (program.options.checkers !== undefined || process.env.TSC_TS_CHECKERS !== undefined);
  let costs: CheckCosts | undefined = undefined;
  const costOf = (): CheckCosts =>
    (costs ??= costOrder(checked, structureOf(), useFastLocality ? 0 : maxLibraryClosureEntries));
  const helped = dynamicCheck && checking && helpsRanges && hostTakesHelp();
  const planFixed = (checkers: number): CheckPlan =>
    useFastLocality
      ? planLocalityStaticSchedule(checked, checkers, checkedOrder, dynamicCheck, pinnedRanges)
      : planStaticSchedule(
          checked,
          checkers,
          checkedOrder,
          checkers > 1 && checkedOrder.length > 0 ? costOf() : undefined,
          maxLibraryClosureEntries,
        );
  // The plan upstream checks by, which is also what the number of checkers is decided from (`checkSignals`
  // reads its ranges): a round on the fixed ranges with help has that number, and is planned once it is known.
  const planFor = (checkers: number): CheckPlan =>
    checking && (!dynamicCheck || useFastLocality) ? planFixed(checkers) : planSchedule(checked, checkers, costOf(), false);
  let plan: CheckPlan;
  if (useFastLocality) {
    // Apply the automatic file budget once before planning, as in
    // tsc-rs. Both plans respect memory admission limits.
    if (!fixedRanges) {
      if (
        count > tsgoCheckers &&
        program.options.checkers === undefined &&
        process.env.TSC_TS_CHECKERS === undefined
      ) {
        let maxChars = 0;
        for (let k = 0; k < checkedOrder.length; k++) {
          const len = files[checkedOrder[k]!]!.end;
          if (len > maxChars) maxChars = len;
        }
        if (maxChars < 200_000) {
          const byFiles = fastCheckerCap(checkedOrder.length);
          if (byFiles < count) count = byFiles;
        }
      }
      if (count > tsgoCheckers) {
        const fit = memoryCheckers(program);
        const admitted = admittedCheckers(count, fit);
        if (admitted < count) {
          const wanted = count;
          count = admitted;
          if (config !== undefined) {
            config.checkersSource = Source.Measured;
            config.checkersReasons.push(`memory fits ${count} of ${wanted}`);
          }
        }
      }
      if (config !== undefined) config.checkers = count;
    }
    plan = planFixed(count);
    if (!fixedRanges && config !== undefined && (config.records || config.measure)) {
      config.signals = checkSignals(checked, plan, structureOf, count, config);
    }
  } else {
    plan = planFor(count);
    // A fixed-range round keeps this run's count: the numbers and the sharing it holds are the run's, and
    // re-deciding them for the round could make its output differ from a run on the fixed ranges.
    if (!fixedRanges) {
      const signals = checkSignals(checked, plan, structureOf, count, config);
      if (config !== undefined) config.signals = signals;
      const fewer =
        config === undefined
          ? libraryBoundCount(signals.count, signals.library, signals.own)
          : decideCheck(config, signals, checkDecisionOf(config, signals, program, shared));
      if (fewer < count) {
        count = fewer;
        plan = planFor(count);
      }
      // Apply the same file budget on the fallback path.
      if (
        fast &&
        checking &&
        count > tsgoCheckers &&
        program.options.checkers === undefined &&
        process.env.TSC_TS_CHECKERS === undefined
      ) {
        let maxChars = 0;
        for (let k = 0; k < checkedOrder.length; k++) {
          const len = files[checkedOrder[k]!]!.end;
          if (len > maxChars) maxChars = len;
        }
        if (maxChars < 200_000) {
          const byFiles = fastCheckerCap(checkedOrder.length);
          if (byFiles < count) {
            count = byFiles;
            plan = planFor(count);
          }
        }
      }
      // A pinned count is a maximum: admit only the checkers whose estimated peak fits the memory limit, never
      // fewer than tsgo's four. This runs after `decideCheck` so the library-bound cut, sharing and learning read
      // the signals of the count the plan was made for, not of the admitted one; the plan is made again for the
      // admitted count, so each file's checker (and the diagnostics that depend on it) stays fixed.
      if (count > tsgoCheckers) {
        const fit = memoryCheckers(program);
        const admitted = admittedCheckers(count, fit);
        if (admitted < count) {
          const wanted = count;
          count = admitted;
          plan = planFor(count);
          const admittedSignals = checkSignals(checked, plan, structureOf, count, config);
          if (config !== undefined) {
            config.checkers = count;
            config.signals = admittedSignals;
            config.checkersSource = Source.Measured;
            config.checkersReasons.push(`memory fits ${count} of ${wanted}`);
            // A static sharing choice was measured at the larger count; below the count sharing was measured at,
            // it does not keep it.
            if (config.share && config.shareSource === Source.Static && count < minSharingCheckers) {
              config.share = false;
              config.shareSource = Source.Default;
              config.shareReasons.length = 0;
            }
            // The record keeps what this run actually used.
            if (config.chosen !== undefined && config.chosen.checkers === wanted) config.chosen.checkers = count;
          }
        }
      }
    }
  }
  if (helped && !useFastLocality) plan = planFixed(count);
  const staticOrder = plan.staticOrder;
  const order = plan.order;
  const units = plan.units;
  // The fixed ranges with help: the static plan with the costs a checker reads to take another's files.
  if (helped && plan.staticOrder && count > 1 && checkedOrder.length > 0) plan = helpedPlan(checked, plan, costOf());
  const helpedRound = plan.heavy === helpedSchedule || plan.heavy === fastLocalitySchedule;
  // Only binder symbols in the published graph have the same meaning for
  // every checker. Exclude per-checker symbols and cap the table at 4 MiB.
  const varianceLimit = shared && dynamicCheck && plan.heavy === fastLocalitySchedule &&
      program.options.noEmit === true && process.env.TSC_TS_SHARED_VARIANCES !== '0'
    ? Math.min(lastSymbolIdValue(), maxSharedVarianceId)
    : 0;
  const counter = scheduleOf(plan, count, varianceLimit, pinnedRanges);
  const scheduleWords = new Int32Array(counter);
  // TSC_TS_CHECK_HELPED=taken, for tests: the round starts as if a checker had taken another's files, so a
  // hit ends it and the program is checked again on the fixed ranges, as when the hit comes late.
  // Splitting a declaration already changes its owner's instantiation history.
  if (helpedRound && (units.length > 0 || process.env.TSC_TS_CHECK_HELPED === 'taken')) Atomics.store(scheduleWords, 0, 1);
  if (trace) {
    let top = '';
    for (let k = 0; k < Math.min(5, order.length); k++)
      top +=
        ' ' +
        (order[k]! < 0 ? `range ${-1 - order[k]!} of ` : '') +
        files[order[k]! < 0 ? units[-3 * order[k]! - 3]! : order[k]!]!.fileName;
    process.stderr.write(
      `checkers: ordered ${order.length} positions (${units.length / 3} statement ranges) in ${(performance.now() - orderStart).toFixed(1)}ms, first:${top}\n`,
    );
  }
  if (shared) {
    publish(order);
    publish(units);
    if (emitKinds !== undefined) publish(emitKinds);
  }
  mark(`planned ${order.length} files, ${plan.heavy} heavy`);
  const perFile: (Diagnostic[] | undefined)[] = [];
  const perFileHelped: (Diagnostic[] | undefined)[] = [];
  const perFileDeclarations: (Diagnostic[] | undefined)[] = [];
  const perFileEmits: (EmitResult | undefined)[] = [];
  for (let i = 0; i < files.length; i++) {
    perFile.push(undefined);
    perFileHelped.push(undefined);
    perFileDeclarations.push(undefined);
    perFileEmits.push(undefined);
  }
  // For each statement range (`CheckPlan.units`): 0 until checked, 1 once checked, 2 if its checker then had
  // diagnostics in the file.
  const perUnit: number[] = [];
  for (let u = 0; u < units.length / 3; u++) perUnit.push(0);
  const revival = shared ? undefined : new Revival(program);
  // This thread's checker checked files in an earlier round of this run, which cached what it resolved there:
  // a fixed-range round checks on the threads, whose checkers start from freshly merged globals.
  const mainChecks = !fixedRanges && mainThreadChecks(shared);
  /** By board: 1 once a helper took statements of it, and once one then had diagnostics in its file. */
  const boardHelped: number[] = [];
  const boardReporting: number[] = [];
  const firstThread = mainChecks ? 1 : 0;
  let remaining = count - firstThread;
  let ownDone = false;
  /** Whether any checker of this round made an instantiation-limit hit, reported or suppressed. */
  let limitHit = false;
  let starConflicts: Set<string> | undefined;
  /** Whether a checker thread of this round failed: what it had taken and not checked is checked on this thread. */
  let threadFailed = false;
  /** The sharing window's timer, where the threads share results; cleared when they are done. */
  let shareStopTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  const finish = (): void => {
    if (shareStopTimer !== undefined) {
      clearTimeout(shareStopTimer);
      shareStopTimer = undefined;
    }
    if (emitsTo !== undefined || declarationsTo !== undefined) {
      mark('emitted on checker threads');
      done(performance.now() - start);
      return;
    }
    if (checking) {
      const hitsBefore = checked.limitHitsOnNewCheckers;
      joinRanges(checked, units, perUnit, perFile);
      if (statementBoards !== undefined) {
        joinSharedStatements(
          checked,
          statementBoards,
          boardHelped,
          boardReporting,
          perFile,
          perFileHelped,
          threadFailed,
        );
      }
      // A file checked again whole had a checker of its own, whose hits are the round's as any checker's.
      if (checked.limitHitsOnNewCheckers > hitsBefore) limitHit = true;
      // A thread that failed may have taken files it never checked, and with TSC_TS_SHARE every checker left may
      // have taken results for declarations of a file handed on: check them here.
      let left = 0;
      for (const i of order)
        if (i >= 0 && perFile[i] === undefined) {
          perFile[i] = checked.unfilteredDiagnosticsOfFile(files[i]!);
          left++;
        }
      if (trace && left > 0) process.stderr.write(`checkers: the main thread checked ${left} files\n`);
      // A checker that stops an instantiation at its depth limit reports it at the node it is resolving, and
      // only if its earlier work left nothing resolved there; the shared queue's order decides both. The fixed
      // ranges make a file's checker a function of the program, so when this round made a limit hit — reported
      // or suppressed by a directive or a skipped file — check the program again on them and report that round;
      // a program without a hit keeps the shared queue's output.
      // The helped schedule preserves every range after an early hit.
      // Locality scheduling preserves the prefix that reached each limit.
      // A checker that took other work and then hit a limit forces recovery.
      // Not where a thread failed: its files were checked by this thread's checker, not by the range's.
      const finalState = helpedRound ? Atomics.load(scheduleWords, 0) : 1;
      const affectedRangesFixed = helpedRound && !threadFailed && (finalState === 0 || finalState === 2);
      if (helpedRound && trace)
        process.stderr.write(
          `checkers: fixed ranges with help: ${['no checker took another\'s files', 'checkers took others\' files', 'kept fixed at an instantiation limit', 'local transfers'][finalState]}\n`,
        );
      const varianceConflict = varianceLimit > 0 && Atomics.load(scheduleWords, scheduleWords.length - 2) < 0;
      if (varianceConflict || (dynamicCheck && !affectedRangesFixed && (limitHit || hasInstantiationLimitDiagnostic(perFile)))) {
        checked.threadTypeCount = typesAtStart;
        checked.threadInstantiations = instantiationsAtStart;
        checked.threadSymbolCount = symbolsAtStart;
        checked.parallelGlobalDiagnostics.length = globalsAtStart;
        if (trace) process.stderr.write(varianceConflict
          ? 'checkers: inconsistent variances: checking on the fixed ranges\n'
          : 'checkers: an instantiation limit hit: checking on the fixed ranges\n');
        // The check time is both rounds': the fixed ranges' checking pays for the queue's.
        startParallelCheck(
          checked,
          count,
          () => done(performance.now() - start),
          emits,
          emitKinds,
          checking,
          emitsTo,
          declarationsTo,
          config,
          true,
        );
        return;
      }
      // An export-star walk visits a module only once. Starting in an
      // importer can suppress a name or change which declaration is first.
      // Its TS2308 can also belong to a file handled by a different worker.
      // Reproduce source order for the export walks and check just the files
      // with conflicts. Apply comment directives to the corrected diagnostics.
      if (threadFailed && checked.checker.starConflictFiles !== undefined) {
        starConflicts ??= new Set<string>();
        for (const name of checked.checker.starConflictFiles) starConflicts.add(name);
      }
      if (starConflicts !== undefined) {
        const replay = checked.createChecker();
        let recount = 0;
        for (let i = 0; i < files.length; i++) {
          const f = files[i]!;
          if (perFile[i] === undefined || checked.skipTypeChecking(f)) continue;
          if (starConflicts.has(f.fileName)) {
            perFile[i] = checked.unfilteredDiagnosticsFromChecks(f, replay.getDiagnostics(f));
            recount++;
          } else if (f.symbol?.exports?.has(InternalSymbolName.ExportStar)) {
            getExportsOfModule(replay, f.symbol);
          }
        }
        checked.addCheckerCounts([replay.typeCount, replay.totalInstantiations, replay.symbolCount]);
        disposeChecker(replay);
        if (trace) process.stderr.write('checkers: ambiguous reexports ' + recount + '\n');
      }
      checked.checkedInParallel = perFile;
    }
    mark('all checked');
    if (trace)
      process.stderr.write(
        `checkers: finished at ${(performance.now() - start).toFixed(1)}ms rss ${residentMB().join('/')}MB\n`,
      );
    // Files without declaration diagnostics or emit results here get them on this thread (PlainProgram).
    if (checkersReportDeclarations(checked)) checked.declarationsInParallel = perFileDeclarations;
    for (const [i, result] of emittedHere) perFileEmits[i] = result;
    if (checkersEmit(checked, emits)) {
      checked.emittedInParallel = perFileEmits;
      // A file whose declarations were emitted has its declaration diagnostics in the emit result, so
      // the program doesn't transform it again for them (handleNoEmitOnError).
      if (!checkersReportDeclarations(checked) && getEmitDeclarations(checked.program.options)) {
        for (let i = 0; i < perFileEmits.length; i++) {
          const emitted = perFileEmits[i];
          if (emitted !== undefined && emitted.declarationTransformed) perFileDeclarations[i] = emitted.diagnostics;
        }
        checked.declarationsInParallel = perFileDeclarations;
      }
    }
    done(performance.now() - start);
  };
  const record = (result: CheckerResult): void => {
    checked.addCheckerCounts(result.counts);
    if (result.limitHits > 0) limitHit = true;
    if (result.starConflictFiles !== undefined) {
      starConflicts ??= new Set<string>();
      for (const name of result.starConflictFiles) starConflicts.add(name);
    }
    if (declarationsTo !== undefined) {
      for (let k = 0; k < result.declarations.length; k++) declarationsTo[result.files[k]!] = result.declarations[k]!;
      if (trace)
        process.stderr.write(
          `checkers: emit-only thread ${result.index} found the declaration errors of ${result.declarations.length} files in ${result.checkTime.toFixed(1)}ms, done at ${(performance.now() - start).toFixed(1)}ms rss ${result.stats[7] ?? '?'}MB\n`,
        );
      return;
    }
    if (emitsTo !== undefined) {
      for (let k = 0; k < result.emits.length; k++) emitsTo[result.files[k]!] = result.emits[k]!;
      if (trace)
        process.stderr.write(
          `checkers: emit-only thread ${result.index} emitted ${result.emits.length} files in ${result.checkTime.toFixed(1)}ms, done at ${(performance.now() - start).toFixed(1)}ms rss ${result.stats[7] ?? '?'}MB\n`,
        );
      return;
    }
    for (let k = 0; k < result.files.length; k++) perFile[result.files[k]!] = result.diagnostics[k]!;
    for (let k = 0; k < result.declarations.length; k++)
      perFileDeclarations[result.files[k]!] = result.declarations[k]!;
    for (let k = 0; k < result.emits.length; k++) perFileEmits[result.files[k]!] = result.emits[k]!;
    for (const u of result.units) perUnit[u] = 1;
    for (const u of result.reportingUnits) perUnit[u] = 2;
    for (const d of result.globals) checked.parallelGlobalDiagnostics.push(d);
    for (const b of result.helped) boardHelped[b] = 1;
    for (const b of result.helpedReporting) boardReporting[b] = 1;
    for (let k = 0; k < result.helpedDiagFiles.length; k++) {
      const fileIdx = result.helpedDiagFiles[k]!;
      const diags = result.helpedDiagnostics[k]!;
      let list = perFileHelped[fileIdx];
      if (list === undefined) perFileHelped[fileIdx] = list = [];
      for (const d of diags) list.push(d);
    }
    if (trace) {
      const st = result.stats;
      const rel = (t: number | undefined): string => (t === undefined ? '?' : String(t - epoch));
      process.stderr.write(
        `checkers: thread ${result.index} checked ${result.files.length} files and ${result.units.length} ranges in ${result.checkTime.toFixed(1)}ms, done at ${(performance.now() - start).toFixed(1)}ms` +
          ` [start ${rel(st[0])} ready ${rel(st[1])} end ${rel(st[2])} types ${st[3]} inst ${st[4]} user ${Math.round(st[5] ?? 0)} sys ${Math.round(st[6] ?? 0)} rss ${st[7]}MB symlinks ${st[8]} nodelinks ${st[9]} sigs ${st[10]} rel ${st[11]}]\n`,
      );
    }
  };
  const threadDone = (): void => {
    remaining--;
    if (remaining === 0 && ownDone) finish();
  };
  // The round's threads, and whether it was ended at an instantiation-limit hit (`endAtLimit`).
  const workers: Worker[] = [];
  let ended = false;
  /**
   * Ends this round of the shared queue at the first instantiation-limit hit a checker thread posts
   * (`ParallelCheck.limitHit`), and checks the program on the fixed ranges at once. `finish` does the same
   * when the round is over: a round with a hit is not reported, so the rest of it is work for nothing (vue:
   * the hit comes a third into a round whose every file is then checked again). Only where the threads
   * write no files and this thread checks none; the threads still running are ended.
   */
  const endAtLimit = (i: number): void => {
    if (ended || !dynamicCheck || !checking || mainChecks || emitsTo !== undefined || declarationsTo !== undefined) return;
    if (checkersEmit(checked, emits)) return;
    ended = true;
    if (shareStopTimer !== undefined) {
      clearTimeout(shareStopTimer);
      shareStopTimer = undefined;
    }
    mark(`instantiation limit on c${i}: the round ends`);
    for (const worker of workers) void worker.terminate();
    checked.threadTypeCount = typesAtStart;
    checked.threadInstantiations = instantiationsAtStart;
    checked.threadSymbolCount = symbolsAtStart;
    checked.parallelGlobalDiagnostics.length = globalsAtStart;
    if (trace)
      process.stderr.write(
        `checkers: an instantiation limit hit on thread ${i} at ${(performance.now() - start).toFixed(1)}ms: checking on the fixed ranges\n`,
      );
    startParallelCheck(
      checked,
      count,
      () => done(performance.now() - start),
      emits,
      emitKinds,
      checking,
      emitsTo,
      declarationsTo,
      config,
      true,
    );
  };
  const diagnosticFiles = new Map<string, DiagnosticFile>();
  // Whether checker threads share results (shared-results.ts), which the run's configuration decides;
  // the emit threads of parallel-emit.ts have no configuration and never share (count 1).
  const sharesResults = config === undefined ? shareThreads === true : config.share;
  // Sharing hands a file's declarations to the checker that checks a later file, which changes what
  // that checker resolved before it, and so can change its diagnostics: a check that fixes each
  // file's checker does not share, unless the run pins sharing on, which is the caller's decision.
  const pinnedSharing =
    config === undefined ? shareThreads === true : config.share && config.shareSource === Source.Pinned;
  // TSC_TS_PREPHASE: the checker threads resolve the library roots more than one checker reaches
  // (`prephaseRootFiles`) in deterministic slices before checking, when those roots are large enough
  // that repeating their resolution in every checker costs more than resolving them once up front.
  // On by default; `TSC_TS_PREPHASE=0` turns it off, and the gate below decides per program.
  const prephaseEnabled = process.env.TSC_TS_PREPHASE !== '0' && checking && (staticOrder || dynamicCheck) && count > 1;
  // The roots cannot total more than the program's declaration text, so a smaller total skips the scan.
  let declarationChars = 0;
  if (prephaseEnabled) for (const file of files) if (file.isDeclarationFile) declarationChars += file.end;
  const libraryRoots =
    prephaseEnabled && declarationChars >= prephaseLeastText ? prephaseRootFiles(checked, plan, count) : [];
  let rootChars = 0;
  for (const i of libraryRoots) rootChars += files[i]!.end;
  const prephase = prephaseEnabled && rootChars >= prephaseLeastText;
  if (trace && prephaseEnabled)
    process.stderr.write(
      `prephase: ${prephase ? 'runs' : 'skipped'}, ${libraryRoots.length} library roots, ${Math.round(rootChars / 1000)}K chars\n`,
    );
  // A pinned sharing run shares (and the pre-phase, where it arms, builds the same object); the static
  // rule's choice is a recommendation and does not start sharing on either schedule.
  const sharing =
    units.length === 0 && (prephase || (sharesResults && pinnedSharing)) && shared && !mainChecks &&
    count > 1 && count <= maxSharingCheckers
      ? threadSharingOf(
          count,
          order,
          units,
          files.length,
          config !== undefined && config.bounded,
          prephaseRootsFor(prephase, libraryRoots),
        )
      : undefined;
  if (sharing !== undefined && !prephase) {
    // The main thread is idle while the checkers run, so a timer reads their counters at the window and
    // stops what does not pay (control 1 or 2); every checker computes what it does not take, so the
    // diagnostics stay the same. A pre-phase run keeps translating for the whole check.
    const control = new Int32Array(sharing[0]!.control);
    const stats = new Float64Array(sharing[0]!.stats);
    const stop = shareStop;
    const at = stop !== undefined ? stop.at : config !== undefined ? config.shareWindowMs : shareWindowMs;
    shareStopTimer = setTimeout(() => {
      const numbers = sharingNumbers(stats, count);
      if (stop !== undefined) Atomics.store(control, 0, stop.level);
      else {
        const level = stopLevel(numbers);
        if (level === 0) return;
        Atomics.store(control, 0, level);
      }
      // The section says what the window saw, instead of the rule that turned sharing on.
      if (config !== undefined) {
        config.shareSource = Source.Measured;
        config.shareReasons.length = 0;
        config.shareReasons.push(
          `stopped after ${at} ms: ${Math.round(numbers.saved)} ms saved for ${Math.round(numbers.spent)} ms spent`,
        );
      }
      if (trace)
        process.stderr.write(
          `checkers: stopped sharing after ${at} ms: ${Math.round(numbers.saved)} ms saved for ${Math.round(numbers.spent)} ms spent, ${numbers.translated}/${numbers.posted} posted results taken\n`,
        );
    }, at);
  }
  // The boards of the program's huge containers (shared-statements.ts), on the fixed ranges with help and
  // where the threads only check: unused identifiers, the helpers a file imports, emit and declaration
  // diagnostics need every statement's side effects in one checker. Not where a global diagnostic found
  // while a file is checked is reported as the file's (`globalsInFileDiagnostics`: a build, a watch, an
  // incremental program): a helper's is not the file's checker's. And not where the checkers share
  // results or resolve the library roots first: a checker that took another's results for a file's
  // declarations does not check that file (`forbidden`), which taking its statements would get around.
  const checksUnused = program.options.noUnusedLocals === true || program.options.noUnusedParameters === true;
  const statementBoards =
    (helpedRound || (fast && dynamicCheck && checking && count > 1)) &&
    shared &&
    !mainChecks &&
    sharing === undefined &&
    !checked.globalsInFileDiagnostics &&
    recycleFiles === 0 &&
    emitsTo === undefined &&
    declarationsTo === undefined &&
    !checkersEmit(checked, emits) &&
    (fast || !checkersReportDeclarations(checked)) &&
    (fast || !checksUnused) &&
    program.options.importHelpers !== true
      ? sharedStatementBoards(files, order, program.options, fast && checksUnused ? lastSymbolIdValue() + 1 : 0)
      : undefined;
  if (statementBoards !== undefined && shared) publish(statementBoards.keys);
  if (trace && statementBoards !== undefined)
    process.stderr.write(`checkers: ${statementBoards.keys.length / 3} containers' statements are shared\n`);
  const sharingStarted: boolean[] = [];
  for (let i = 0; i < count; i++) sharingStarted.push(false);
  const startSharingOf = (i: number): ThreadSharingData => {
    sharingStarted[i] = true;
    return sharing![i]!;
  };
  const first: Worker[] = [];
  // oxfmt-ignore
  const spawn = (i: number, reserved: number[], collectFresh = false): Worker => { // scriptc-allow SC6107 the callback comes from the Node worker runtime

    const sharingData = reserved.length === 0 && sharing !== undefined && !sharingStarted[i] ? startSharingOf(i) : undefined;
    const warmWorker = parallelCheck.takeWarm?.(
      shared ? program : undefined,
      i,
      counter,
      order,
      lastNodeIdValue(),
      lastSymbolIdValue(),
      reserved,
      emits,
      emitKinds,
      checking,
      units,
      checked.globalsInFileDiagnostics,
      sharingData,
      statementBoards,
    );
    const worker =
      warmWorker ??
      parallelCheck.spawn!(
        shared ? program : undefined,
        i,
        counter,
        order,
        lastNodeIdValue(),
        lastSymbolIdValue(),
        reserved,
        emits,
        emitKinds,
        checking,
        units,
        checked.globalsInFileDiagnostics,
        sharingData,
        statementBoards,
      );
    if (warmWorker === undefined && collectFresh) first.push(worker);
// oxfmt-ignore
    worker.on('message', (message: unknown) => { // scriptc-allow SC6107 the value crosses the worker boundary untyped

      // A round ended at an instantiation limit takes nothing more from its threads.
      if (ended) return;
      if ((message as { limitHit?: boolean }).limitHit === true) {
        endAtLimit(i);
        return;
      }
      mark(`result from c${i}`);
      let result: CheckerResult;
      if (packsResults) {
        result = unpackResult(message as PackedResult, program, diagnosticFiles);
        record(result);
      } else {
        result = (message as { result: CheckerResult }).result;
        record(revival === undefined ? publish(result) : revival.result(result));
      }
      // A thread at its file limit hands its schedule index to a new one.
      if (result.more) {
        try {
          worker.postMessage(null);
        } catch {
          // Already exited.
        }
        const next = spawn(i, result.reserved);
        if (parallelCheck.together !== undefined) parallelCheck.together([next]);
      } else {
        worker.unref();
        parkedCheckerWorkers.push(worker);
        threadDone();
      }
    });
// oxfmt-ignore
    worker.on('error', (error: unknown) => { // scriptc-allow SC6107 throwing builds an error whose constructor is resolved at run time

      if (ended) return;
      // Sharing results (TSC_TS_SHARE) is still checked for such failures, which the main thread hides otherwise.
// oxfmt-ignore
      if (trace || sharesResults) process.stderr.write(`checkers: thread ${i} failed: ${String(error)}\n`); // scriptc-allow SC6107 the callback comes from the Node worker runtime
      threadFailed = true;
      threadDone();
    });
    workers.push(worker);
    return worker;
  };
  const spawnOrder: number[] = [];
  for (let i = firstThread; i < count; i++) spawnOrder.push(i);
  if (spawnOrder.length > 4 && plan.ranges.length >= 2 * count && checkedOrder.length < 600) {
    const smallProject = checkedOrder.length < 250;
    const cInfo = smallProject ? costOf() : costs;
    const len = smallProject ? textLengths(checked.program) : undefined;
    const fileCost = cInfo !== undefined ? cInfo.cost : textLengths(checked.program);
    const fileImp = cInfo !== undefined ? cInfo.imports : undefined;
    const bMax: number[] = [];
    const bSum: number[] = [];
    for (let i = 0; i < count; i++) {
      let mx = 0;
      let sm = 0;
      const lo = plan.ranges[2 * i]!;
      const hi = plan.ranges[2 * i + 1]!;
      for (let p = lo; p < hi; p++) {
        const idx = order[p]!;
        if (idx < 0) continue;
        let w = fileCost[idx]!;
        if (smallProject && fileImp !== undefined && len !== undefined) {
          const imps = fileImp[idx];
          if (imps !== undefined) {
            for (let k = 0; k < imps.length; k++) w += 0.5 * len[imps[k]!]!;
          }
        }
        if (w > mx) mx = w;
        sm += w;
      }
      bMax.push(mx);
      bSum.push(sm);
    }
    spawnOrder.sort((a, b) => bMax[b]! - bMax[a]! || bSum[b]! - bSum[a]! || a - b);
  }
  for (let k = 0; k < spawnOrder.length; k++) spawn(spawnOrder[k]!, [], true);
  // One after another, each freshly created checker starts most of a millisecond after the one before it.
  if (first.length > 0 && parallelCheck.together !== undefined) parallelCheck.together(first);
  parallelCheck.drainWarm?.();
  mark('checkers spawned');
  // Without a shared program, this thread's checker (`CheckedProgram.checker`) merges the globals
  // while the threads start.
  void checked.checker;
  mark('reporting checker created');
  const emittedHere =
    !mainChecks && emitKinds === undefined ? emitUncheckedFiles(checked, order, emits) : new Map<number, EmitResult>();
  if (mainChecks) {
    // The program reports the global diagnostics this checker has before checking files as found before
    // checking; those it finds checking them come with the threads' (`record`).
    checked.ownGlobalDiagnostics = checked.checker.getGlobalDiagnostics().slice();
    const own = checkFromQueue(
      checked,
      0,
      new Int32Array(counter),
      order,
      epoch,
      true,
      0,
      [],
      emits,
      emitKinds,
      checking,
      units,
    );
    record(own);
    // A thread continues where this checker stopped (`checkFromQueue`).
    if (own.more) {
      remaining++;
      const next = spawn(0, own.reserved);
      if (parallelCheck.together !== undefined) parallelCheck.together([next]);
    }
  }
  ownDone = true;
  if (remaining === 0) finish();
}

/**
 * Sets the diagnostics in `perFile` of each file checked in statement ranges (`units`): none from its
 * checkers where every range was checked and found no diagnostics in it (`perUnit`, by range:
 * `checkSourceFileRange`); otherwise a new checker on this thread checks it whole.
 */
/**
 * Sets the diagnostics in `perFile` of each file with a board (shared-statements.ts) of which a checker
 * other than the file's took statements: the file's checker's own where neither it nor a helper has a
 * diagnostic in the file, which is then what checking it whole finds; otherwise a new checker on this
 * thread checks it whole (a diagnostic's text and place can depend on the order one checker resolved the
 * file's declarations in). A file whose checker checked every statement keeps its diagnostics.
 * With `threadFailed`, a checker of the round ended without its result: what it took of a board it may not
 * have checked, and what it found it did not say (`helped` and `reporting` come with a result), so every
 * file with a board is checked whole. A file without diagnostics of its own (its checker is the one that
 * failed) is left to the caller, which checks the files nobody reported.
 */
function joinSharedStatements(
  checked: CheckedProgram,
  boards: SharedStatementsData,
  helped: readonly number[],
  reporting: readonly number[],
  perFile: (Diagnostic[] | undefined)[],
  perFileHelped: readonly (Diagnostic[] | undefined)[],
  threadFailed: boolean,
): void {
  const files = checked.program.getSourceFiles();
  const words = new Int32Array(boards.words);
  const keys = boards.keys;
  const trace = process.env.TSC_TS_CHECKERS_TRACE !== undefined;
  const fast = isFastMode();
  const refKinds = fast && boards.refKinds !== undefined ? new Int32Array(boards.refKinds) : undefined;
  // A file's boards are consecutive.
  for (let b = 0; b < keys.length / 3;) {
    const i = keys[3 * b]!;
    let taken = threadFailed;
    let clean = !threadFailed;
    for (; b < keys.length / 3 && keys[3 * b] === i; b++) {
      if (helped[b] === 1 || Atomics.load(words, boardWords * b + 1) > 0) taken = true;
      // The board's own word too: a checker sets it when it finds a diagnostic in the file.
      if (reporting[b] === 1 || Atomics.load(words, boardWords * b + 2) !== 0) clean = false;
    }
    const own = perFile[i];
    if (fast) {
      if (own === undefined) continue;
      if (threadFailed && taken) {
        perFile[i] = checked.unfilteredDiagnosticsOfFileOnNewChecker(files[i]!);
        continue;
      }
      const extra = perFileHelped[i];
      let unusedDiags: Diagnostic[] | undefined = undefined;
      if (refKinds !== undefined) {
        const mainChecker = checked.checker;
        const prevRef = mainChecker.sharedRefKinds;
        mainChecker.sharedRefKinds = refKinds;
        checkUnusedIdentifiers(mainChecker, files[i]!);
        mainChecker.sharedRefKinds = prevRef;
        const found = mainChecker.diagnostics.forFile(files[i]!.fileName);
        if (found.length > 0) unusedDiags = found;
      }
      let combined = own;
      if (extra !== undefined || unusedDiags !== undefined) {
        const merged = own.slice();
        if (extra !== undefined) for (const d of extra) merged.push(d);
        if (unusedDiags !== undefined) for (const d of unusedDiags) merged.push(d);
        combined = sortAndDeduplicateDiagnostics(merged);
      }
      perFile[i] = checked.unfilteredDiagnosticsFromChecks(files[i]!, combined);
      if (trace && taken)
        process.stderr.write(
          `checkers: ${files[i]!.fileName}: statements shared (fast merged, ${combined.length} raw diags)\n`,
        );
      continue;
    }
    if (!taken) continue;
    if (own === undefined) continue;
    if (clean && own.length === checked.unfilteredDiagnosticsOfCleanRanges(files[i]!).length) {
      if (trace) process.stderr.write(`checkers: ${files[i]!.fileName}: statements shared, no diagnostics\n`);
      continue;
    }
    if (trace)
      process.stderr.write(`checkers: checking ${files[i]!.fileName} whole: its shared statements have diagnostics\n`);
    perFile[i] = checked.unfilteredDiagnosticsOfFileOnNewChecker(files[i]!);
  }
}

function joinRanges(
  checked: CheckedProgram,
  units: readonly number[],
  perUnit: readonly number[],
  perFile: (Diagnostic[] | undefined)[],
): void {
  const files = checked.program.getSourceFiles();
  const trace = process.env.TSC_TS_CHECKERS_TRACE !== undefined;
  // A file's ranges are consecutive.
  for (let u = 0; u < perUnit.length;) {
    const i = units[3 * u]!;
    let clean = true;
    for (; u < perUnit.length && units[3 * u] === i; u++) if (perUnit[u] !== 1) clean = false;
    if (clean) perFile[i] = checked.unfilteredDiagnosticsOfCleanRanges(files[i]!);
    else {
      if (trace) process.stderr.write(`checkers: checking ${files[i]!.fileName} whole: its ranges have diagnostics\n`);
      perFile[i] = checked.unfilteredDiagnosticsOfFileOnNewChecker(files[i]!);
    }
  }
}

/**
 * Emits, on this thread and into memory, the files that checker threads emit nothing for because
 * they don't check them (`skipTypeChecking`, such as a file with `// @ts-nocheck`), while the threads
 * check the others: the program would emit them here after the threads finish. This thread's checker
 * hasn't checked anything yet either way, so the outputs are the same. Returns the results by file
 * index; the program writes them in order with the threads' (`writeHeldOutputs`).
 */
function emitUncheckedFiles(
  checked: CheckedProgram,
  order: readonly number[],
  emits: boolean,
): Map<number, EmitResult> {
  const results = new Map<number, EmitResult>();
  const program = checked.program;
  const options = program.options;
  if (!checkersEmit(checked, emits) || options.noEmitOnError === true || isIncremental(options)) return results;
  const files = program.getSourceFiles();
  const inOrder: boolean[] = [];
  for (let i = 0; i < files.length; i++) inOrder.push(false);
  for (const i of order) if (i >= 0) inOrder[i] = true;
  let emitter: ProgramEmitter | undefined = undefined;
  let holding: HoldingWriter | undefined = undefined;
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    if (inOrder[i]! || file.isDeclarationFile || !program.sourceFileMayBeEmitted(file, false)) continue;
    if (emitter === undefined) {
      emitter = new ProgramEmitter(checked);
      // The program reports the global diagnostics this checker has before emitting, as it would
      // collect them before emitting these files.
      checked.ownGlobalDiagnostics = checked.checker.getGlobalDiagnostics().slice();
    }
    if (holding === undefined) holding = new HoldingWriter();
    const start = timeline ? performance.now() : 0;
    const result = emitter.emit([file], EmitOnly.All, holding);
    for (const output of holding.take()) result.heldOutputs.push(output);
    results.set(i, result);
    if (timeline) markAt(start, `emit ${(performance.now() - start).toFixed(1)} ${file.fileName}`);
  }
  return results;
}

/** Diagnostics copied from another thread (Node.js), attached to this program's files again. */
class Revival {
  private readonly files = new Map<string, DiagnosticFile>();

  constructor(program: Program) {
    for (const file of program.getSourceFiles()) this.files.set(file.fileName, file.diagnosticFile());
  }

  result(copy: CheckerResult): CheckerResult {
    return new CheckerResult(
      copy.index,
      copy.files,
      copy.diagnostics.map((diagnostics) => diagnostics.map((d) => this.diagnostic(d))),
      copy.declarations.map((diagnostics) => diagnostics.map((d) => this.diagnostic(d))),
      copy.globals.map((d) => this.diagnostic(d)),
      copy.checkTime,
      copy.stats,
      copy.more,
      copy.reserved,
      copy.emits.map((emit) => this.emit(emit)),
      copy.units,
      copy.reportingUnits,
      copy.counts,
      copy.limitHits,
      copy.helped,
      copy.helpedReporting,
      copy.helpedDiagFiles,
      copy.helpedDiagnostics.map((diagnostics) => diagnostics.map((d) => this.diagnostic(d))),
      copy.starConflictFiles,
    );
  }

  private emit(copy: EmitResult): EmitResult {
    const result = new EmitResult();
    result.emitSkipped = copy.emitSkipped;
    result.declarationTransformed = copy.declarationTransformed;
    for (const f of copy.emittedFiles) result.emittedFiles.push(f);
    for (const e of copy.errors) result.errors.push(e);
    for (const u of copy.unsupported) result.unsupported.push(u);
    for (const d of copy.diagnostics) result.diagnostics.push(this.diagnostic(d));
    for (const s of copy.declarationSignatures) result.declarationSignatures.push(s);
    for (const o of copy.heldOutputs) result.heldOutputs.push(o);
    return result;
  }

  private diagnostic(copy: Diagnostic): Diagnostic {
    let file: DiagnosticFile | undefined = undefined;
    const copied = copy.file;
    if (copied !== undefined) {
      file = this.files.get(copied.fileName);
      if (file === undefined) {
        file = new DiagnosticFile(copied.fileName, copied.text);
        this.files.set(copied.fileName, file);
      }
    }
    const result = new Diagnostic(file, copy.pos, copy.end, copy.message, copy.args);
    result.code = copy.code;
    result.category = copy.category;
    result.skippedOnNoEmit = copy.skippedOnNoEmit;
    const repopulate = copy.repopulateInfo;
    if (repopulate !== undefined)
      result.repopulateInfo = new RepopulateInfo(
        repopulate.kind,
        repopulate.moduleReference,
        repopulate.mode,
        repopulate.packageName,
      );
    result.messageChain = copy.messageChain.map((d) => this.diagnostic(d));
    result.relatedInformation = copy.relatedInformation.map((d) => this.diagnostic(d));
    return result;
  }
}
