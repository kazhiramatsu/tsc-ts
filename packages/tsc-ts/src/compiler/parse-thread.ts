/**
 * A parse thread of parallel-parse.ts: loads the chunks of files the main thread sends with a
 * FileLoader of its own, which parses, binds and resolves them as the program's FileLoader will, and
 * returns their bound source files, published, with the files they add.
 */
import { publish } from '@scriptc/threads';
import { ExternalModuleIndicatorOptions, ParseOptions, ScriptKind, type SourceFile } from './ast.js';
import { forgetNavigationFile } from './astnav.js';
import { bindSourceFile } from './binder.js';
import { forgetRangeScannerFile } from './binder-utilities.js';
import { checkGrammarSourceFileInParseThread } from './checker-grammar.js';
import { useThreadTextCaches } from './diagnostics.js';
import { CompilerHost, FileLoader, type ParseTask } from './file-loader.js';
import { isFastMode } from './fast-mode.js';
import { computeHash } from './incremental.js';
import { type CompilerOptions, isIncremental } from './options.js';
import type { FileSystem } from './file-system.js';
import {
  fileSize,
  LoadJobs,
  LoadKind,
  type LoadMessage,
  PackageJsonLookups,
  PreparedBatch,
  PreparedFile,
  parallelParse,
} from './parallel-parse.js';
import { forgetLazyJSDocFile, parseSourceFile } from './parser.js';
import { mark, markAt, timeline } from './timeline.js';
import type { ParsedCommandLine } from './tsconfig.js';

/** Parses and binds the files the loader asks for, and keeps them with their parse inputs. */
class PreparingHost extends CompilerHost {
  prepared: PreparedFile[] = [];
  /** Whether the files' build info versions are computed (an incremental program). */
  computesVersions = false;
  /**
   * Whether the files the loader parses here run their grammar checks before they are published. The
   * walk is the checker's, run off the checking threads (checker-grammar.ts).
   */
  grammarChecks = true;
  /** The program's options, which the grammar checks of a file are given. */
  readonly options: CompilerOptions;

  constructor(fs: FileSystem, currentDirectory: string, defaultLibraryPath: string, options: CompilerOptions) {
    super(fs, currentDirectory, defaultLibraryPath);
    this.options = options;
  }
  readMs = 0;
  parseMs = 0;
  bindMs = 0;
  private lastT0 = 0;
  private lastT1 = 0;
  private lastT2 = 0;
  private lastT3 = 0;
  private lastTextLen = 0;

  getSourceFile(
    fileName: string,
    path: string,
    externalModuleIndicatorOptions: ExternalModuleIndicatorOptions,
  ): SourceFile | undefined {
    // The file's text, tree and symbols are made in one scope of the host's, where it has one
    // (`ParallelParse.scope`): they all outlive the thread, and nothing of them is written later.
    this.lastT3 = -1;
    const scope = parallelParse.scope;
    const file =
      scope === undefined
        ? this.parsed(fileName, path, externalModuleIndicatorOptions, false)
        : scope(() => {
            const made = this.parsed(fileName, path, externalModuleIndicatorOptions, true);
            // What the work makes for itself on first use and keeps between files (the scanner that finds a
            // diagnostic's range, the parser of lazily read JSDoc) is the scope's too, and nothing of a
            // scope is written once it has ended: the next file makes its own.
            forgetRangeScannerFile();
            forgetLazyJSDocFile();
            return made;
          });
    // `forgetNavigationFile()` resets the navigation scanner and allocates a fresh tokenCache Map,
    // so it runs outside the arena scope to avoid freezing the newly created Map.
    if (scope !== undefined) forgetNavigationFile();
    // Log timeline events outside the arena scope so stderr stream state is never frozen.
    if (timeline && this.lastT3 >= 0 && this.lastT3 - this.lastT0 >= 10) {
      markAt(
        this.lastT0,
        `file read ${(this.lastT1 - this.lastT0).toFixed(1)} parse ${(this.lastT2 - this.lastT1).toFixed(1)} bind ${(this.lastT3 - this.lastT2).toFixed(1)} ${this.lastTextLen} ${fileName}`,
      );
    }
    if (file === undefined) return undefined;
    const version = this.computesVersions ? computeHash(file.text) : '';
    this.prepared.push(
      new PreparedFile(
        fileName,
        path,
        externalModuleIndicatorOptions.jsx,
        externalModuleIndicatorOptions.force,
        file,
        version,
      ),
    );
    return file;
  }

  /** The file read, parsed, bound and checked for its grammar; `scoped` in a scope that publishes it. */
  private parsed(
    fileName: string,
    path: string,
    externalModuleIndicatorOptions: ExternalModuleIndicatorOptions,
    scoped: boolean,
  ): SourceFile | undefined {
    const t0 = timeline ? performance.now() : 0;
    const text = this.fs.readFile(fileName);
    if (text === undefined) return undefined;
    const t1 = timeline ? performance.now() : 0;
    const file = parseSourceFile(
      fileName,
      text,
      // In a scope the file keeps options made with it, not the loader's object, which is not the scope's.
      new ParseOptions(
        path,
        ScriptKind.Unknown,
        scoped
          ? new ExternalModuleIndicatorOptions(externalModuleIndicatorOptions.jsx, externalModuleIndicatorOptions.force)
          : externalModuleIndicatorOptions,
        this.lazyDtsMembers,
        this.skipDtsJSDoc,
      ),
    );
    const t2 = timeline ? performance.now() : 0;
    bindSourceFile(file);
    // The checker does not check the declaration files `skipLibCheck` names, so it does not walk their
    // grammar either. The walk reads the metadata the loader computed for the file, which is the one the
    // checking thread reads it with, so it looks up no package.json the load has not looked up.
    const metadata = this.loadingSourceFileMetadata;
    if (this.grammarChecks && metadata !== undefined && !(this.options.skipLibCheck === true && file.isDeclarationFile))
      checkGrammarSourceFileInParseThread(file, this.options, metadata);
    // Published now, while its nodes are in cache: the chunk's publish (`ParseThread.load`) then skips
    // them, where walking the whole chunk's files at once reads each node from memory again. A scope
    // publishes what was made in it when it ends, without a walk.
    if (!scoped) publish(file);
    if (timeline) {
      const t3 = performance.now();
      this.readMs += t1 - t0;
      this.parseMs += t2 - t1;
      this.bindMs += t3 - t2;
      this.lastT0 = t0;
      this.lastT1 = t1;
      this.lastT2 = t2;
      this.lastT3 = t3;
      this.lastTextLen = text.length;
    }
    return file;
  }
}

export class ParseThread {
  private readonly host: PreparingHost;
  private readonly loader: FileLoader;
  // The `package.json` lookups of earlier chunks, sent with them.
  private sentPackageJsons = 0;
  // Minimum depth at which each added job key has already been sent to the main thread.
  private readonly seenAddedDepth = new Map<string, number>();

  constructor(config: ParsedCommandLine, fs: FileSystem, currentDirectory: string, defaultLibraryPath: string) {
    this.host = new PreparingHost(fs, currentDirectory, defaultLibraryPath, config.options);
    // The versions of an incremental program's files are computed here rather than one after another
    // on the main thread (programToSnapshot, incremental.ts).
    this.host.computesVersions = isIncremental(config.options);
    this.loader = new FileLoader(this.host, config);
    // A program that does not check has no grammar diagnostics to report. An incremental program checks
    // the files a change affects and parses all of them, so the walk stays with the checker there.
    this.host.grammarChecks = config.options.noCheck !== true && !isIncremental(config.options);
    // The files this thread loads are published with their chunk: text caches it computes later (of
    // declaration files, which the parser leaves out) go to copies.
    useThreadTextCaches();
  }

  /** Loads `chunk`: its bound files, published, and the files they add. */
  load(chunk: LoadMessage): PreparedBatch {
    const start = performance.now();
    const added = new LoadJobs();
    const files = this.host.prepared;
    const count = chunk.names.length;
    if (count <= 1) {
      for (let i = 0; i < count; i++) {
        const before = files.length;
        const loaded = this.loader.loadAhead(chunk.kinds[i]!, chunk.names[i]!, chunk.depths[i]!, added);
        // What the loader found loading the file it just prepared.
        if (loaded !== undefined && files.length === before + 1 && files[before]!.file === loaded.file)
          files[before]!.loaded = loaded;
      }
    } else {
      // Parse+bind all files in the chunk back-to-back before running module resolution for any of
      // them, so transient module-resolution scratch stays in young gen instead of being promoted
      // to old/published memory by the next file's arena.
      const tasks: (ParseTask | undefined)[] = [];
      const preparedIdx: number[] = [];
      for (let i = 0; i < count; i++) {
        const before = files.length;
        const task = this.loader.loadAheadParse(chunk.kinds[i]!, chunk.names[i]!);
        tasks.push(task);
        preparedIdx.push(files.length === before + 1 ? before : -1);
      }
      for (let i = 0; i < count; i++) {
        const task = tasks[i];
        if (task === undefined) continue;
        const loaded = this.loader.loadAheadResolve(task, chunk.depths[i]!, added);
        const idx = preparedIdx[i]!;
        if (loaded !== undefined && idx >= 0 && files[idx]!.file === loaded.file) files[idx]!.loaded = loaded;
      }
    }
    this.host.prepared = [];
    // Deduplicate added jobs already reported by this thread at <= depth, then stat only unique files.
    const uniqueAdded = new LoadJobs();
    const seen = this.seenAddedDepth;
    for (let k = 0; k < added.names.length; k++) {
      const kind = added.kinds[k]!;
      const name = added.names[k]!;
      const depth = added.depths[k]!;
      const key = kind === LoadKind.Library ? 'lib:' + name : name;
      const prev = seen.get(key);
      if (prev !== undefined && prev <= depth) continue;
      seen.set(key, depth);
      uniqueAdded.push(kind, name, depth, kind === LoadKind.File ? fileSize(name) : 0);
    }
    const end = performance.now();
    if (timeline) {
      const h = this.host;
      markAt(
        start,
        `chunk ${chunk.names.length} jobs ${files.length} files ${(end - start).toFixed(1)}ms: read ${h.readMs.toFixed(1)} parse ${h.parseMs.toFixed(1)} bind ${h.bindMs.toFixed(1)} other ${(end - start - h.readMs - h.parseMs - h.bindMs).toFixed(1)}`,
      );
      h.readMs = 0;
      h.parseMs = 0;
      h.bindMs = 0;
    }
    // The lookups this chunk added to the module resolution's cache (which keeps insertion order).
    const packageJsons = new PackageJsonLookups();
    const infos = this.loader.resolver.packageJsonInfoCache.infos();
    for (let k = this.sentPackageJsons; k < infos.length; k++) {
      const info = infos[k]!;
      packageJsons.directories.push(info.packageDirectory);
      packageJsons.exists.push(info.contents !== undefined);
      packageJsons.directoryExists.push(info.directoryExists);
    }
    this.sentPackageJsons = infos.length;
    const batch = publish(new PreparedBatch(files, uniqueAdded, end - start, packageJsons));
    if (timeline) mark(`published ${(performance.now() - end).toFixed(1)}ms`);
    return batch;
  }
}
