// The threads of tsc-ts: starting them from the main thread, and what a thread runs. The entry module of the
// executable (main.ts) creates the workers, on itself, and hands each one's `workerData` to `runThread`; the
// command line supplies what depends on it (`ThreadDrivers`).
import type { Worker } from 'node:worker_threads';
import type { SharedStatementsData } from './shared-statements.js';
import { parentPort } from 'node:worker_threads';
import { publish, sharesPublishedGraphs } from '@scriptc/threads';
import { reserveNodeIds, shareNodeIds } from './ast.js';
import type { OutputWriter } from './compile-program.js';
import { type DiagnosticFormatOptions, formattedReports, useThreadTextCaches } from './diagnostics.js';
import { compareReferencesOfThread, type ReferenceJob, referenceThreads } from './incremental.js';
import {
  CheckerResult,
  checkFromQueue,
  limitHitMessage,
  packResult,
  packsResults,
  parallelCheck,
  recycleFiles,
} from './parallel-check.js';
import { emitFromQueue, parallelEmit, postedEmitResult } from './parallel-emit.js';
import { type LoadMessage, parallelParse } from './parallel-parse.js';
import type { ParseThread } from './parse-thread.js';
import { useLazyJSDocTable } from './parser.js';
import { CheckedProgram } from './program-checker.js';
import type { Program } from './program.js';
import { assignSymbolIdsAtCreation, reserveSymbolIds, shareSymbolIds } from './symbol.js';
import { mark, setTimelineThread } from './timeline.js';
import { setThreadSharingData, type ThreadSharingData } from './shared-results.js';
import { parseFastArg, setFastMode } from './fast-mode.js';

/** What threads need from the command line that starts them. */
export interface ThreadDrivers {
  /** Where checker threads write the files they emit. */
  outputWriter(): OutputWriter;
  /** The program of a command line, for a checker thread that builds its own (under Node.js). */
  programOfCommandLine(args: readonly string[]): Program | undefined;
  /** A parse thread for the project of a command line and config file, or undefined if it can't be read. */
  parseThreadOfCommandLine(args: readonly string[], configFileName: string): ParseThread | undefined;
}

/**
 * Makes a worker that runs `runThread(data)`: started, or with `together` to be started with the other
 * workers given to the `together` function of `startThreads`.
 */
export type ThreadSpawn = (data: ThreadData, together?: boolean) => Worker;

/** The `workerData` of a thread of tsc-ts. */
export type ThreadData = CheckerThreadData | CheckWaitThreadData | EmitThreadData | ParseThreadData | ReferenceThreadData;

export interface CheckWaitThreadData {
  readonly kind: 'check-wait';
  readonly args: readonly string[];
  readonly totalChars: number;
}

export interface CheckerThreadData {
  readonly kind: 'check';
  /** The shared, published program in scriptc builds; undefined under Node.js, where the thread builds its own. */
  readonly program: Program | undefined;
  readonly args: readonly string[];
  readonly index: number;
  readonly counter: SharedArrayBuffer;
  readonly order: number[];
  readonly nodeIds: number;
  readonly symbolIds: number;
  readonly reserved: number[];
  readonly emits: boolean;
  readonly emitKinds: number[] | undefined;
  readonly checking: boolean;
  readonly units: number[];
  /** See `CheckedProgram.globalsInFileDiagnostics`. */
  readonly globalsInFileDiagnostics: boolean;
  /** The main thread's report format (`formattedReports`), which the thread formats its diagnostics in. */
  readonly reportFormat: DiagnosticFormatOptions | undefined;
  /** TSC_TS_SHARE: what the thread shares results with the other checker threads through. */
  readonly sharing: ThreadSharingData | undefined;
  /** The boards of the program's huge containers, whose statements the checker threads share. */
  readonly statements: SharedStatementsData | undefined;
}

export interface EmitThreadData {
  readonly kind: 'emit';
  /** The shared, published program. */
  readonly program: Program;
  readonly index: number;
  readonly counter: SharedArrayBuffer;
  readonly files: number[];
  readonly kinds: number[];
  readonly nodeIds: number;
  readonly symbolIds: number;
}

export interface ParseThreadData {
  readonly kind: 'parse';
  readonly configFileName: string;
  readonly args: readonly string[];
  readonly counter: SharedArrayBuffer;
  readonly index: number;
}

export interface ReferenceThreadData {
  readonly kind: 'references';
  readonly job: ReferenceJob;
}

/**
 * Lets `--checkers N` start checker threads that write the files they emit, and parse threads where
 * threads share objects; `args` is the command line the threads read.
 */
export function startThreads(
  spawn: ThreadSpawn,
  drivers: ThreadDrivers,
  args: readonly string[],
  together: ((workers: readonly Worker[]) => void) | undefined = undefined,
  scope: (<T>(work: () => T) => T) | undefined = undefined,
  prewarm: boolean = false,
  endShared: ((youngMb?: number) => void) | undefined = undefined,
): void {
  parallelCheck.writer = drivers.outputWriter();
  // Where the threads of one kind can be started together (`together`), the parse threads and the
  // checker threads are made unstarted and started by the session that made them all.
  parallelCheck.together = together;
  parallelParse.together = together;
  if (process.env.TSC_TS_ARENA !== '0') parallelParse.scope = scope;
  parallelParse.endShared = endShared;
  const unstarted = together !== undefined;
  const warmCheckers: Worker[] = [];
  if (prewarm && sharesPublishedGraphs) {
    parallelParse.recycle = (workers) => {
      for (const w of workers) {
        w.unref();
        warmCheckers.push(w);
      }
    };
    parallelCheck.prewarm = (count, totalChars) => {
      const need = count - warmCheckers.length;
      if (need <= 0) return;
      const batch: Worker[] = [];
      for (let i = 0; i < need; i++) {
        batch.push(spawn({ kind: 'check-wait', args, totalChars }, unstarted));
      }
      if (together !== undefined) together(batch);
      for (const w of batch) {
        w.unref();
        warmCheckers.push(w);
      }
    };
    parallelCheck.takeWarm = (
      program,
      index,
      counter,
      order,
      nodeIds,
      symbolIds,
      reserved,
      emits,
      emitKinds,
      checking,
      units,
      globalsInFileDiagnostics,
      sharing,
      statements,
    ) => {
      const worker = warmCheckers.pop();
      if (worker === undefined) return undefined;
      worker.ref();
      worker.postMessage({
        kind: 'check',
        program,
        args,
        index,
        counter,
        order,
        nodeIds,
        symbolIds,
        reserved,
        emits,
        emitKinds,
        checking,
        units,
        globalsInFileDiagnostics,
        reportFormat: formattedReports.format,
        sharing,
        statements,
      });
      return worker;
    };
    parallelCheck.drainWarm = () => {
      while (warmCheckers.length > 0) {
        const w = warmCheckers.pop()!;
        w.postMessage(null);
      }
    };
  }
  parallelCheck.spawn = (
    program,
    index,
    counter,
    order,
    nodeIds,
    symbolIds,
    reserved,
    emits,
    emitKinds,
    checking,
    units,
    globalsInFileDiagnostics,
    sharing,
    statements,
  ) =>
    spawn(
      {
        kind: 'check',
        program,
        args,
        index,
        counter,
        order,
        nodeIds,
        symbolIds,
        reserved,
        emits,
        emitKinds,
        checking,
        units,
        globalsInFileDiagnostics,
        reportFormat: formattedReports.format,
        sharing,
        statements,
      },
      unstarted,
    );
  if (sharesPublishedGraphs) {
    parallelEmit.spawn = (program, index, counter, files, kinds, nodeIds, symbolIds) =>
      spawn({ kind: 'emit', program, index, counter, files, kinds, nodeIds, symbolIds });
    parallelParse.spawn = (configFileName, counter, index) =>
      spawn({ kind: 'parse', configFileName, args, counter, index }, unstarted);
    // The main thread compares the files a reference thread that failed did not.
    // oxfmt-ignore
    referenceThreads.spawn = (job) => { // scriptc-allow SC6107 the callback comes from the Node worker runtime

      const worker = spawn({ kind: 'references', job });
      worker.on('error', () => {});
    };
  }
}

/**
 * Runs the thread that `data`, its `workerData` (a `ThreadData`), describes. The data is read as the type of its
 * kind: a native build checks `workerData` against the type it is read as.
 */
export function runThread(data: ThreadData, drivers: ThreadDrivers): void {
  switch (data.kind) {
    case 'parse':
      runParseThread(data, drivers);
      break;
    case 'references':
      runReferenceThread(data);
      break;
    case 'emit':
      runEmitThread(data, drivers);
      break;
    case 'check':
      runCheckerThread(data, drivers);
      break;
    case 'check-wait':
      runCheckWaitThread(data, drivers);
      break;
  }
}

/** A pre-warmed checker thread waiting for its CheckerThreadData via postMessage. */
// oxfmt-ignore
function runCheckWaitThread(data: CheckWaitThreadData, drivers: ThreadDrivers): void { // scriptc-allow SC6107 the callback comes from the Node worker runtime
  const fastArg = parseFastArg(data.args);
  if (fastArg !== undefined) setFastMode(fastArg);
  const port = parentPort!;
  // oxfmt-ignore
  port.on('message', (message: unknown) => { // scriptc-allow SC6107 the value crosses the worker boundary untyped
    if (message === null || message === undefined) {
      port.close();
      return;
    }
    runCheckerThread(message as CheckerThreadData, drivers);
  });
}

/** A reference thread (incremental.ts): compares the references of the program's files with its old state. */
function runReferenceThread(data: ReferenceThreadData): void {
  const job = data.job;
  setTimelineThread('r' + String(job.index));
  mark('thread start');
  // As on a checker thread, the shared program is never written.
  reserveNodeIds(job.nodeIds);
  reserveSymbolIds(job.symbolIds);
  assignSymbolIdsAtCreation();
  useLazyJSDocTable();
  useThreadTextCaches();
  compareReferencesOfThread(publish(job.program), job);
  mark('references compared');
}

/** An emit thread (parallel-emit.ts): emits JavaScript, without a checker. */
// oxfmt-ignore
function runEmitThread(job: EmitThreadData, drivers: ThreadDrivers): void { // scriptc-allow SC6107 the callback comes from the Node worker runtime

  setTimelineThread('e' + String(job.index));
  mark('thread start');
  // As on a checker thread, the shared program is never written.
  reserveNodeIds(job.nodeIds);
  reserveSymbolIds(job.symbolIds);
  assignSymbolIdsAtCreation();
  useLazyJSDocTable();
  useThreadTextCaches();
  const program = publish(job.program);
  const result = emitFromQueue(
    program,
    job.index,
    new Int32Array(job.counter),
    job.files,
    job.kinds,
    drivers.outputWriter(),
  );
  parentPort!.postMessage(postedEmitResult(result, program));
  mark('result posted');
}

/** A checker thread (parallel-check.ts). */
// oxfmt-ignore
function runCheckerThread(job: CheckerThreadData, drivers: ThreadDrivers): void { // scriptc-allow SC6107 the callback comes from the Node worker runtime

  const startedAt = Date.now();
  setTimelineThread('c' + String(job.index));
  const fastArg = parseFastArg(job.args);
  if (fastArg !== undefined) setFastMode(fastArg);
  mark('thread start');
  parallelCheck.writer = drivers.outputWriter();
  formattedReports.format = job.reportFormat;
  let program: Program | undefined = undefined;
  if (job.program !== undefined) {
    // The shared program is never written: new ids continue above its own, and lazily parsed JSDoc
    // goes to a table of this thread.
    reserveNodeIds(job.nodeIds);
    reserveSymbolIds(job.symbolIds);
    assignSymbolIdsAtCreation();
    useLazyJSDocTable();
    useThreadTextCaches();
    program = publish(job.program);
    mark('program received');
  } else program = drivers.programOfCommandLine(job.args);
  // Without a program this thread checks nothing; the main thread checks the files it would have.
  let checked: CheckedProgram | undefined = undefined;
  if (program !== undefined) {
    // The checker the program creates shares results with the other checker threads.
    setThreadSharingData(job.sharing);
    checked = new CheckedProgram(program);
    checked.globalsInFileDiagnostics = job.globalsInFileDiagnostics;
  }
  // An instantiation-limit hit ends a round of the shared queue: the main thread hears of it at once.
  parallelCheck.limitHit = () => parentPort!.postMessage(limitHitMessage);
  const result =
    checked === undefined
      ? new CheckerResult(job.index, [], [], [], [], 0, [])
      : checkFromQueue(
          checked,
          job.index,
          new Int32Array(job.counter),
          job.order,
          startedAt,
          false,
          recycleFiles,
          job.reserved,
          job.emits,
          job.emitKinds,
          job.checking,
          job.units,
          job.sharing,
          job.statements,
        );
  // Packed results are copied: nothing this thread allocated stays reachable after it ends.
  if (packsResults) parentPort!.postMessage(packResult(result, program!));
  else parentPort!.postMessage({ result: sharesPublishedGraphs ? publish(result) : result });
  mark('result posted');
}

/** A parse thread (parallel-parse.ts): loads the chunks the main thread posts until it posts `stop`. */
// oxfmt-ignore
function runParseThread(job: ParseThreadData, drivers: ThreadDrivers): void { // scriptc-allow SC6107 the callback comes from the Node worker runtime

  setTimelineThread('p' + String(job.index));
  const fastArg = parseFastArg(job.args);
  if (fastArg !== undefined) setFastMode(fastArg);
  mark('thread start');
  // Ids, also of the nodes of the config, come in chunks from the counter shared with the other threads.
  shareNodeIds(new Int32Array(job.counter, 0, 1));
  shareSymbolIds(new Int32Array(job.counter, 4, 1));
  assignSymbolIdsAtCreation();
  // The command line comes from the main thread: native worker threads don't inherit process.argv.
  let thread = drivers.parseThreadOfCommandLine(job.args, job.configFileName);
  mark('project read');
  let standby = false;
  const port = parentPort!;
// oxfmt-ignore
  port.on('message', (message: unknown) => { // scriptc-allow SC6107 the value crosses the worker boundary untyped

    if (standby) {
      if (message === null || message === undefined) {
        port.close();
        return;
      }
      runCheckerThread(message as CheckerThreadData, drivers);
      return;
    }
    const chunk = message as LoadMessage;
    if (chunk.recycle) {
      thread = undefined;
      shareNodeIds(undefined);
      shareSymbolIds(undefined);
      if (parallelParse.endShared !== undefined) parallelParse.endShared();
      standby = true;
    } else if (chunk.stop) {
      port.close();
    }
    // The main thread read the project, so this one can too; if not, the program's FileLoader
    // parses the files of the chunk (the main thread sees this thread fail).
    else if (thread === undefined) throw new Error('A parse thread could not read the project');
    else port.postMessage({ batch: thread.load(chunk) });
  });
}
