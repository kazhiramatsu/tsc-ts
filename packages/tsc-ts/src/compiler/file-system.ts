/**
 * The file system the compiler reads, and a caching layer over it.
 */
import { getCanonicalFileName } from './path.js';

/** The files and directories directly inside a directory, sorted by name. */
export class DirectoryEntries {
  constructor(
    readonly files: readonly string[],
    readonly directories: readonly string[],
    /** Entries reached through a symlink; `undefined` if the file system doesn't track symlinks. */
    readonly symlinks: ReadonlySet<string> | undefined,
  ) {}
}

export const emptyDirectoryEntries = new DirectoryEntries([], [], undefined);

/** File system access. Paths are absolute and use `/`. */
export abstract class FileSystem {
  constructor(readonly useCaseSensitiveFileNames: boolean) {}

  abstract fileExists(path: string): boolean;
  abstract directoryExists(path: string): boolean;
  /** Returns `undefined` if the file can't be read. */
  abstract readFile(path: string): string | undefined;
  /** Entries of a readable directory; empty if it can't be read. */
  abstract getAccessibleEntries(path: string): DirectoryEntries;
  /** The path with symlinks resolved, or `path` itself if it does not exist. */
  abstract realpath(path: string): string;

  /**
   * Called before the file system is shared with other threads, which makes it immutable
   * (parallel-check.ts): a file system that caches keeps caching on each thread from then on.
   */
  prepareForSharing(): void {}
}

/** The answers a CachedFileSystem keeps. */
class FileSystemCaches {
  readonly files = new Map<string, boolean>();
  readonly directories = new Map<string, boolean>();
  readonly entries = new Map<string, DirectoryEntries>();
  readonly realpaths = new Map<string, string>();
  /** The file names and the directory names of a directory whose entries are cached, made on first use. */
  readonly entryFiles = new Map<string, EntryNames>();
  readonly entryDirs = new Map<string, EntryNames>();
}

/** The names of one kind, files or directories, among a directory's entries, as `CachedFileSystem` asks them. */
class EntryNames {
  /** The names as the directory lists them. */
  readonly listed: ReadonlySet<string>;
  /**
   * The names in lower case, where every one is ASCII (`listed` itself where none has an upper-case
   * letter); undefined where one is not: a file system may find such a name under spellings this does
   * not know (another normal form, a letter's other case in its tables, a compatibility form).
   */
  readonly folded: ReadonlySet<string> | undefined;

  constructor(names: readonly string[]) {
    const listed = new Set<string>();
    let ascii = true;
    let upper = false;
    for (const name of names) {
      listed.add(name);
      for (let i = 0; ascii && i < name.length; i++) {
        const ch = name.charCodeAt(i);
        if (ch >= 0x80) ascii = false;
        else if (ch >= 0x41 && ch <= 0x5a) upper = true;
      }
    }
    this.listed = listed;
    if (!ascii) this.folded = undefined;
    else if (!upper) this.folded = listed;
    else {
      const folded = new Set<string>();
      for (const name of names) folded.add(name.toLowerCase());
      this.folded = folded;
    }
  }
}

const enum PlainName {
  No,
  /** Plain, without an upper-case letter. */
  Lower,
  /** Plain, with an upper-case letter. */
  Upper,
}

/**
 * Whether a file system finds `name` only under that spelling or its letters' other case: ASCII, without
 * a character some file system reads for something else (the `~` of a short name, the `:` of a stream, a
 * wildcard, a backslash, a control character), and not ending in a period or a space, which some drop.
 */
function plainName(name: string): PlainName {
  const last = name.charCodeAt(name.length - 1);
  if (last === 0x2e || last === 0x20) return PlainName.No;
  let plain = PlainName.Lower;
  for (let i = 0; i < name.length; i++) {
    const ch = name.charCodeAt(i);
    if (ch >= 0x61 && ch <= 0x7a) continue;
    if (ch >= 0x41 && ch <= 0x5a) {
      plain = PlainName.Upper;
      continue;
    }
    if (
      ch < 0x20 ||
      ch >= 0x7e || // `~`, DEL and everything past ASCII
      ch === 0x22 || // "
      ch === 0x2a || // *
      ch === 0x3a || // :
      ch === 0x3c || // <
      ch === 0x3e || // >
      ch === 0x3f || // ?
      ch === 0x5c || // backslash
      ch === 0x7c // |
    )
      return PlainName.No;
  }
  return plain;
}

// What each file system shared with other threads (and so immutable) did not know yet when it was
// shared, as this thread learned it.
const threadCaches = new Map<CachedFileSystem, FileSystemCaches>();

/**
 * Caches every query of another file system; for a single compilation, where files don't change.
 * Once shared with other threads (`prepareForSharing`), what was cached until then is read by every
 * thread, and each thread caches new answers in tables of its own.
 */
export class CachedFileSystem extends FileSystem {
  private readonly caches = new FileSystemCaches();
  private shared = false;
  /** Whether a directory's cached entries answer for the files and directories asked of it (`entriesAnswer`). */
  private readonly entriesAnswer: boolean;

  /**
   * With `entriesAnswer`, a directory whose entries are cached answers whether a path in it is a file or a
   * directory, without a call to the system for each. That is for a compilation that makes nothing where
   * it then looks (one compile of the command line, whose outputs are written after its files are
   * resolved): a build's later project asks for what an earlier one wrote into a directory listed before,
   * and a host with files of its own (an editor's) knows of files no directory lists. It needs the paths
   * as they are asked, so a file system whose names fold is asked as before.
   */
  constructor(
    private readonly inner: FileSystem,
    entriesAnswer: boolean = false,
  ) {
    super(inner.useCaseSensitiveFileNames);
    this.entriesAnswer = entriesAnswer && inner.useCaseSensitiveFileNames;
  }

  prepareForSharing(): void {
    // A file system already shared (with an earlier program of a build) is immutable.
    if (!this.shared) this.shared = true;
  }

  /** Where new answers go: this file system's caches, or once it is shared, this thread's. */
  private ownCaches(): FileSystemCaches {
    if (!this.shared) return this.caches;
    let caches = threadCaches.get(this);
    if (caches === undefined) {
      caches = new FileSystemCaches();
      threadCaches.set(this, caches);
    }
    return caches;
  }

  /**
   * Whether `key` is a file (with `wantDir`, a directory) by the entries of its directory, where those are
   * cached; undefined where the system is to be asked. A name the directory lists is there. A name it
   * does not list is absent only where no file system finds it under another spelling: a plain name
   * (`plainName`) among names that are all ASCII, none of which differs from it only in its letters' case
   * (a file system that folds case finds that one). A directory without entries answers nothing: one
   * that could not be read has none either, and what is in it is still found by its path.
   */
  private lookupInCachedParent(key: string, own: FileSystemCaches, wantDir: boolean): boolean | undefined {
    const slash = key.lastIndexOf('/');
    if (slash <= 0 || slash >= key.length - 1) return undefined;
    const dirKey = key.slice(0, slash);
    const parentEntries = this.caches.entries.get(dirKey) ?? own.entries.get(dirKey);
    if (parentEntries === undefined) return undefined;
    if (parentEntries.files.length === 0 && parentEntries.directories.length === 0) return undefined;
    const made = wantDir ? own.entryDirs : own.entryFiles;
    let names = (wantDir ? this.caches.entryDirs : this.caches.entryFiles).get(dirKey) ?? made.get(dirKey);
    if (names === undefined) {
      names = new EntryNames(wantDir ? parentEntries.directories : parentEntries.files);
      made.set(dirKey, names);
    }
    const base = key.slice(slash + 1);
    if (names.listed.has(base)) return true;
    const folded = names.folded;
    if (folded === undefined) return undefined;
    const plain = plainName(base);
    if (plain === PlainName.No) return undefined;
    if (plain === PlainName.Lower) return folded !== names.listed && folded.has(base) ? undefined : false;
    return folded.has(base.toLowerCase()) ? undefined : false;
  }

  fileExists(path: string): boolean {
    const key = this.key(path);
    let exists = this.caches.files.get(key);
    if (exists !== undefined) return exists;
    const own = this.ownCaches();
    exists = own.files.get(key);
    if (exists === undefined) {
      const fromParent = this.entriesAnswer ? this.lookupInCachedParent(key, own, false) : undefined;
      exists = fromParent !== undefined ? fromParent : this.inner.fileExists(path);
      own.files.set(key, exists);
    }
    return exists;
  }

  directoryExists(path: string): boolean {
    const key = this.key(path);
    let exists = this.caches.directories.get(key);
    if (exists !== undefined) return exists;
    const own = this.ownCaches();
    exists = own.directories.get(key);
    if (exists === undefined) {
      const fromParent = this.entriesAnswer ? this.lookupInCachedParent(key, own, true) : undefined;
      exists = fromParent !== undefined ? fromParent : this.inner.directoryExists(path);
      own.directories.set(key, exists);
    }
    return exists;
  }

  readFile(path: string): string | undefined {
    return this.inner.readFile(path);
  }

  getAccessibleEntries(path: string): DirectoryEntries {
    const key = this.key(path);
    let entries = this.caches.entries.get(key);
    if (entries !== undefined) return entries;
    const own = this.ownCaches();
    entries = own.entries.get(key);
    if (entries === undefined) {
      entries = this.inner.getAccessibleEntries(path);
      own.entries.set(key, entries);
    }
    return entries;
  }

  realpath(path: string): string {
    const key = this.key(path);
    let real = this.caches.realpaths.get(key);
    if (real !== undefined) return real;
    const own = this.ownCaches();
    real = own.realpaths.get(key);
    if (real === undefined) {
      real = this.inner.realpath(path);
      own.realpaths.set(key, real);
    }
    return real;
  }

  /** Whether `fileExists` was called for `path`. */
  lookedUpFile(path: string): boolean {
    return this.caches.files.has(this.key(path));
  }

  private key(path: string): string {
    return getCanonicalFileName(path, this.useCaseSensitiveFileNames);
  }
}
