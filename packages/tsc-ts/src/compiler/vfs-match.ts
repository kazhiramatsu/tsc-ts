/**
 * `include`/`exclude` glob matching and directory traversal, without regular expressions.
 *
 * ```ts
 * const files = readDirectory(fs, '/app', '/app', ['.ts'], ['node_modules'], ['src/**\/*'], unlimitedDepth);
 * ```
 */
import { compareCodePoints } from './diagnostics.js';
import { DirectoryEntries, type FileSystem } from './file-system.js';
import { sortStable } from './sort.js';
import {
  combinePaths,
  compareStringsCaseInsensitive,
  equateStringsCaseInsensitive,
  fileExtensionIsOneOf,
  getBaseFileName,
  getCanonicalFileName,
  getDirectoryPath,
  getPathComponents,
  isRootedDiskPath,
  normalizePath,
  reducePathComponents,
  removeTrailingDirectorySeparator,
  toFileNameLowerCase,
} from './path.js';

export const enum MatchUsage {
  Files,
  Directories,
  Exclude,
}

/** A depth for `readDirectory` without a limit. */
export const unlimitedDepth = Number.MAX_SAFE_INTEGER;

/** Whether an `include` component without an extension or wildcard stands for `component/**\/*`. */
export function isImplicitGlob(lastPathComponent: string): boolean {
  for (let i = 0; i < lastPathComponent.length; i++) {
    const ch = lastPathComponent.charCodeAt(i);
    if (ch === 0x2e /* . */ || ch === 0x2a /* * */ || ch === 0x3f /* ? */) return false;
  }
  return true;
}

function hasWildcard(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x2a || ch === 0x3f) return true;
  }
  return false;
}

/**
 * Reads directories ahead, where the host reads several at once on threads of its own into the cache its
 * file calls answer from (garnet's `__garnet_node.prefetchDirs`): the walk below then reads them from memory,
 * in the same order.
 */
const hostPrefetch: ((directories: string[], maxDepth?: number, skipDirs?: string[]) => void) | undefined = (
  globalThis as { __garnet_node?: { prefetchDirs?: (directories: string[], maxDepth?: number, skipDirs?: string[]) => void } }
).__garnet_node?.prefetchDirs;

/** A directory the host refuses to read ahead (a name it cannot pass on) is read by the walk, which answers for it. */
function prefetchDirectories(directories: string[], maxDepth?: number, skipDirs?: string[]): void {
  try {
    // The host consults skipDirs when discovering children. Paths passed as roots have
    // already passed the directory matcher, even for "out.dir/**/*" which excludes their
    // contents. Leave those roots to the normal walk without prefetching their descendants.
    const roots =
      skipDirs === undefined ? directories : directories.filter((d) => !skipDirs.includes(d));
    if (roots.length > 0) hostPrefetch!(roots, maxDepth, skipDirs);
  } catch {
    // Read by the walk.
  }
}

/** Extracts directory paths or trailing basenames from tsconfig excludes so prefetch skips excluded subtrees. */
function prefetchSkipDirs(absolutePath: string, excludes: readonly string[]): string[] | undefined {
  if (excludes.length === 0) return undefined;
  const skips: string[] = [];
  for (let i = 0; i < excludes.length; i++) {
    let raw = normalizePath(excludes[i]!);
    const subtree = raw.endsWith('/**') || raw.endsWith('/*');
    while (raw.endsWith('/**') || raw.endsWith('/*')) raw = raw.slice(0, raw.lastIndexOf('/'));
    while (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1);
    if (raw.length === 0) continue;
    if (!hasWildcard(raw)) {
      const lastSlash = raw.lastIndexOf('/');
      const tail = lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw;
      if (subtree || tail.indexOf('.') < 0) skips.push(combinePaths(absolutePath, raw));
    } else {
      const lastSlash = raw.lastIndexOf('/');
      if (lastSlash >= 0) {
        const tail = raw.slice(lastSlash + 1);
        if (tail.length > 0 && !hasWildcard(tail) && (subtree || tail.indexOf('.') < 0)) skips.push(tail);
      }
    }
  }
  return skips.length > 0 ? skips : undefined;
}

/** Files under `path` with one of `extensions` matched by `includes` and not `excludes`, grouped by the first matching include. */
export function readDirectory(
  fs: FileSystem,
  currentDirectory: string,
  path: string,
  extensions: readonly string[],
  excludes: readonly string[],
  includes: readonly string[],
  depth: number,
  onMatch?: (path: string) => void,
): string[] {
  path = normalizePath(path);
  currentDirectory = normalizePath(currentDirectory);
  const absolutePath = combinePaths(currentDirectory, path);
  const caseSensitive = fs.useCaseSensitiveFileNames;
  const visitor = new GlobVisitor(
    fs,
    new GlobMatcher(includes, excludes, absolutePath, caseSensitive, MatchUsage.Files),
    new GlobMatcher(includes, excludes, absolutePath, caseSensitive, MatchUsage.Directories),
    extensions,
    onMatch,
    hostPrefetch !== undefined ? prefetchSkipDirs(absolutePath, excludes) : undefined,
  );
  const basePaths = getBasePaths(path, includes, caseSensitive);
  for (const basePath of basePaths) {
    visitor.visit(basePath, combinePaths(currentDirectory, basePath), depth, '', 0);
  }
  const results = visitor.results;
  if (results.length === 1) return results[0];
  const flat: string[] = [];
  for (const bucket of results) for (const file of bucket) flat.push(file);
  return flat;
}

/** Matches paths against any of several specs. */
export class SpecMatcher {
  private constructor(private readonly patterns: readonly GlobPattern[]) {}

  /** `undefined` when no spec can match anything. */
  static create(
    specs: readonly string[],
    basePath: string,
    usage: MatchUsage,
    useCaseSensitiveFileNames: boolean,
  ): SpecMatcher | undefined {
    const patterns: GlobPattern[] = [];
    for (const spec of specs) {
      const pattern = GlobPattern.compile(spec, basePath, usage, useCaseSensitiveFileNames);
      if (pattern !== undefined) patterns.push(pattern);
    }
    return patterns.length === 0 ? undefined : new SpecMatcher(patterns);
  }

  matches(path: string): boolean {
    return this.matchIndex(path) !== -1;
  }

  /** Index of the first matching pattern, or -1. */
  matchIndex(path: string): number {
    for (let i = 0; i < this.patterns.length; i++) if (this.patterns[i].matches(path, '', false)) return i;
    return -1;
  }
}

// ---- Base paths

function getIncludeBasePath(absolute: string): string {
  let wildcard = -1;
  for (let i = 0; i < absolute.length; i++) {
    const ch = absolute.charCodeAt(i);
    if (ch === 0x2a || ch === 0x3f) {
      wildcard = i;
      break;
    }
  }
  if (wildcard < 0) {
    return hasExtension(absolute) ? removeTrailingDirectorySeparator(getDirectoryPath(absolute)) : absolute;
  }
  return absolute.slice(0, Math.max(absolute.lastIndexOf('/', wildcard - 1), 0));
}

/** Whether the base name of `path` has a `.`. */
export function hasExtension(path: string): boolean {
  return getBaseFileName(path).includes('.');
}

/**
 * Orders base paths in place the way the include walk visits them, stably: equal paths keep their
 * input order. A project's `include` list is arbitrary, so the sort must not block the compiler
 * before it reads a directory.
 */
export function sortBasePaths(basePaths: string[], caseSensitive: boolean): void {
  if (caseSensitive) sortStable(basePaths, compareCodePoints);
  else sortStable(basePaths, compareStringsCaseInsensitive);
}

/**
 * The components `containsPath` compares for `basePath` resolved against `path`. A root keeps its
 * form (`C:` is a drive-relative root, `C:/` the drive's root), since `containsPath` compares the
 * root component too; an empty path has no components.
 */
function containmentComponents(path: string, basePath: string): string[] {
  const effective = combinePaths(path, basePath);
  return effective === '' ? [] : reducePathComponents(getPathComponents(effective));
}

/** The key `containsPath` compares a component by: the root case-insensitively, the rest per `caseSensitive`. */
function containmentComponentKey(component: string, index: number, caseSensitive: boolean): string {
  return index === 0 || !caseSensitive ? toFileNameLowerCase(component) : component;
}

/**
 * A kept base path's components: a candidate is contained when a kept path is one of its component
 * prefixes. Walking components keeps the check linear in the candidate's length, where rebuilding
 * each ancestor string would cost the square of the length of a very deep path.
 */
class KeptPaths {
  private readonly root = new PathTrieNode();

  constructor(private readonly caseSensitive: boolean) {}

  add(components: readonly string[]): void {
    let node = this.root;
    for (let i = 0; i < components.length; i++) {
      const key = containmentComponentKey(components[i]!, i, this.caseSensitive);
      let child = node.children.get(key);
      if (child === undefined) {
        child = new PathTrieNode();
        node.children.set(key, child);
      }
      node = child;
    }
    node.kept = true;
  }

  /** Whether one of the kept paths is a component prefix of `components`. */
  hasPrefix(components: readonly string[]): boolean {
    let node = this.root;
    for (let i = 0; i < components.length; i++) {
      const child = node.children.get(containmentComponentKey(components[i]!, i, this.caseSensitive));
      if (child === undefined) return false;
      if (child.kept) return true;
      node = child;
    }
    return false;
  }
}

class PathTrieNode {
  readonly children = new Map<string, PathTrieNode>();
  kept = false;
}

/** `path` and the literal prefixes of `includes` that are not inside it or each other. */
function getBasePaths(path: string, includes: readonly string[], caseSensitive: boolean): string[] {
  const basePaths = [path];
  if (includes.length === 0) return basePaths;
  const includeBasePaths: string[] = [];
  for (const include of includes) {
    const absolute = isRootedDiskPath(include) ? include : normalizePath(combinePaths(path, include));
    includeBasePaths.push(getIncludeBasePath(absolute));
  }
  sortBasePaths(includeBasePaths, caseSensitive);
  // containsPath resolves both paths against `path`, and a kept path contains a candidate exactly
  // when it is one of the candidate's directory ancestors. Checking the components of each
  // candidate against the kept paths is linear in the include count, unlike comparing every kept
  // path or rebuilding every ancestor string.
  const keptPaths = new KeptPaths(caseSensitive);
  keptPaths.add(containmentComponents(path, path));
  for (const includeBasePath of includeBasePaths) {
    const components = containmentComponents(path, includeBasePath);
    if (!keptPaths.hasPrefix(components)) {
      basePaths.push(includeBasePath);
      keptPaths.add(components);
    }
  }
  return basePaths;
}

// ---- Patterns

const enum ComponentKind {
  Literal,
  Wildcard,
  /** `**`: zero or more directories. */
  DoubleAsterisk,
}

const enum SegmentKind {
  Literal,
  /** `*`: any characters but `/`. */
  Star,
  /** `?`: one character but `/`. */
  Question,
}

class Segment {
  constructor(
    readonly kind: SegmentKind,
    readonly literal: string,
  ) {}
}

class Component {
  constructor(
    readonly kind: ComponentKind,
    readonly literal: string,
    readonly segments: readonly Segment[],
    /** Include wildcards don't match `node_modules`, `bower_components` or `jspm_packages`. */
    readonly skipPackageFolders: boolean,
    /** A literal segment mentions `.min.`, so `.min.js` files aren't skipped. */
    readonly mentionsMinSuffix: boolean,
  ) {}
}

function parseComponent(text: string, isInclude: boolean, caseSensitive: boolean): Component {
  if (text === '**') return new Component(ComponentKind.DoubleAsterisk, '', [], false, false);
  if (!hasWildcard(text)) return new Component(ComponentKind.Literal, text, [], false, false);
  const segments: Segment[] = [];
  let mentionsMinSuffix = false;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text.charCodeAt(i) : -1;
    if (ch !== 0x2a && ch !== 0x3f && ch !== -1) continue;
    if (i > start) {
      const literal = text.slice(start, i);
      if ((caseSensitive ? literal : literal.toLowerCase()).includes('.min.')) mentionsMinSuffix = true;
      segments.push(new Segment(SegmentKind.Literal, literal));
    }
    if (ch !== -1) segments.push(new Segment(ch === 0x2a ? SegmentKind.Star : SegmentKind.Question, ''));
    start = i + 1;
  }
  return new Component(ComponentKind.Wildcard, '', segments, isInclude, mentionsMinSuffix);
}

/**
 * Reads the components of `prefix + suffix` without concatenating them, where `prefix` is empty or
 * a directory ending in `/` and `suffix` is a single name. `read` sets `text`, `start` and `end` to the
 * component and `next` to the offset after it, in combined coordinates.
 */
class PathReader {
  text = '';
  start = 0;
  end = 0;
  next = 0;

  read(prefix: string, suffix: string, offset: number): boolean {
    if (suffix === '') return this.readSingle(prefix, offset, 0);
    if (prefix === '') return this.readSingle(suffix, offset, 0);
    const pLen = prefix.length;
    const sLen = suffix.length;
    if (offset >= pLen + sLen) return false;
    if (offset === 0 && prefix.charCodeAt(0) === 0x2f) {
      this.text = prefix;
      this.start = 0;
      this.end = 0;
      this.next = 1;
      return true;
    }
    if (offset < pLen) {
      while (offset < pLen && prefix.charCodeAt(offset) === 0x2f) offset++;
      if (offset < pLen) {
        const end = prefix.indexOf('/', offset);
        this.text = prefix;
        this.start = offset;
        this.end = end;
        this.next = end;
        return true;
      }
    }
    const start = offset - pLen;
    if (start >= sLen) return false;
    this.text = suffix;
    this.start = start;
    this.end = sLen;
    this.next = pLen + sLen;
    return true;
  }

  /** Reads from `text`, whose offset 0 is `base` in combined coordinates. */
  private readSingle(text: string, offset: number, base: number): boolean {
    if (offset >= text.length) return false;
    if (offset === 0 && text.charCodeAt(0) === 0x2f) return this.found(text, 0, 0, base + 1);
    while (offset < text.length && text.charCodeAt(offset) === 0x2f) offset++;
    if (offset >= text.length) return false;
    let end = text.indexOf('/', offset);
    if (end === -1) end = text.length;
    return this.found(text, offset, end, base + end);
  }

  private found(text: string, start: number, end: number, next: number): boolean {
    this.text = text;
    this.start = start;
    this.end = end;
    this.next = next;
    return true;
  }
}

/** The components a pattern can be at after the directory `prefix` (`GlobPattern.frontierFrom`). */
class Frontier {
  /** The directory, ending in `/`; `undefined` before the first. */
  prefix: string | undefined = undefined;
  readonly indices: number[] = [];
  /** Whether matching ended with a match within `prefix`. */
  matched = false;
}

/** A compiled glob spec such as `src/**\/*.ts`. */
class GlobPattern {
  private readonly reader = new PathReader();
  /** Where matching files, and directories (`prefixOnly`), of the last directory got to. */
  private readonly fileFrontier = new Frontier();
  private readonly directoryFrontier = new Frontier();

  private constructor(
    private readonly components: readonly Component[],
    private readonly isExclude: boolean,
    private readonly caseSensitive: boolean,
    /** `files` patterns skip `.min.js` files unless the pattern mentions them. */
    private readonly excludeMinJs: boolean,
  ) {}

  /** `undefined` if the spec matches nothing. */
  static compile(spec: string, basePath: string, usage: MatchUsage, caseSensitive: boolean): GlobPattern | undefined {
    const parts = reducePathComponents(getPathComponents(spec, basePath));
    if (usage !== MatchUsage.Exclude && parts[parts.length - 1] === '**') return undefined;
    parts[0] = removeTrailingDirectorySeparator(parts[0]);
    if (isImplicitGlob(parts[parts.length - 1])) parts.push('**', '*');
    const isInclude = usage !== MatchUsage.Exclude;
    const components: Component[] = [];
    for (const part of parts) components.push(parseComponent(part, isInclude, caseSensitive));
    return new GlobPattern(components, !isInclude, caseSensitive, usage === MatchUsage.Files);
  }

  /** Whether `prefix + suffix` matches, or with `prefixOnly`, whether files below it could. */
  matches(prefix: string, suffix: string, prefixOnly: boolean): boolean {
    if (prefix.charCodeAt(prefix.length - 1) !== 0x2f || suffix === '')
      return this.matchFrom(prefix, suffix, 0, 0, prefixOnly);
    // The names of a directory share its prefix: matching goes through it once, to the components
    // matching can be at when it reaches the name.
    const frontier = prefixOnly ? this.directoryFrontier : this.fileFrontier;
    if (frontier.prefix !== prefix) {
      frontier.prefix = prefix;
      frontier.indices.length = 0;
      frontier.matched = this.frontierFrom(prefix, 0, 0, prefixOnly, frontier.indices);
    }
    if (frontier.matched) return true;
    const indices = frontier.indices;
    const n = indices.length;
    for (let k = 0; k < n; k++)
      if (this.matchSuffix(suffix, indices[k]!, prefixOnly)) return true;
    return false;
  }

  /**
   * Matches a single directory entry name (`suffix`, containing no `/`) starting at component `index`.
   * Equivalent to `matchFrom(prefix, suffix, prefix.length, index, prefixOnly)` without `PathReader`.
   */
  private matchSuffix(suffix: string, index: number, prefixOnly: boolean): boolean {
    const components = this.components;
    const compLen = components.length;
    const sLen = suffix.length;
    if (index >= compLen) return this.isExclude && !prefixOnly;
    const component = components[index]!;
    if (component.kind === ComponentKind.DoubleAsterisk) {
      if (this.matchSuffix(suffix, index + 1, prefixOnly)) return true;
      if (!this.isExclude && (isHidden(suffix, 0, sLen) || isPackageFolder(suffix, 0, sLen))) return false;
      return prefixOnly || this.satisfiedFrom(index);
    }
    if (component.kind === ComponentKind.Literal) {
      if (!this.equalAt(component.literal, suffix, 0, sLen)) return false;
    } else {
      if (component.skipPackageFolders && isPackageFolder(suffix, 0, sLen)) return false;
      if (!this.matchWildcard(component, suffix, 0, sLen)) return false;
    }
    return prefixOnly || this.satisfiedFrom(index + 1);
  }

  /**
   * `matchFrom` over the components of `prefix`, a directory ending in `/`, up to the name after it:
   * adds to `indices` the components matching can be at there, and returns whether matching ends with a
   * match before it.
   */
  private frontierFrom(prefix: string, offset: number, index: number, prefixOnly: boolean, indices: number[]): boolean {
    const reader = this.reader;
    const components = this.components;
    for (;;) {
      // Any name after `prefix` reads the same components of it.
      if (!reader.read(prefix, '*', offset)) return false;
      if (reader.next > prefix.length) {
        if (!indices.includes(index)) indices.push(index);
        return false;
      }
      if (index >= components.length) return this.isExclude && !prefixOnly;
      const text = reader.text;
      const start = reader.start;
      const end = reader.end;
      const next = reader.next;
      const component = components[index];
      if (component.kind === ComponentKind.DoubleAsterisk) {
        if (this.frontierFrom(prefix, offset, index + 1, prefixOnly, indices)) return true;
        if (!this.isExclude && (isHidden(text, start, end) || isPackageFolder(text, start, end))) return false;
        offset = next;
        continue;
      }
      if (component.kind === ComponentKind.Literal) {
        if (!this.equalAt(component.literal, text, start, end)) return false;
      } else {
        if (component.skipPackageFolders && isPackageFolder(text, start, end)) return false;
        if (!this.matchWildcard(component, text, start, end)) return false;
      }
      offset = next;
      index++;
    }
  }

  private matchFrom(prefix: string, suffix: string, offset: number, index: number, prefixOnly: boolean): boolean {
    const reader = this.reader;
    const components = this.components;
    for (;;) {
      if (!reader.read(prefix, suffix, offset)) return prefixOnly || this.satisfiedFrom(index);
      if (index >= components.length) return this.isExclude && !prefixOnly;
      const text = reader.text;
      const start = reader.start;
      const end = reader.end;
      const next = reader.next;
      const component = components[index];
      if (component.kind === ComponentKind.DoubleAsterisk) {
        if (this.matchFrom(prefix, suffix, offset, index + 1, prefixOnly)) return true;
        if (!this.isExclude && (isHidden(text, start, end) || isPackageFolder(text, start, end))) return false;
        offset = next;
        continue;
      }
      if (component.kind === ComponentKind.Literal) {
        if (!this.equalAt(component.literal, text, start, end)) return false;
      } else {
        if (component.skipPackageFolders && isPackageFolder(text, start, end)) return false;
        if (!this.matchWildcard(component, text, start, end)) return false;
      }
      offset = next;
      index++;
    }
  }

  /** Whether the components from `index` on can match nothing: only `**` remain. */
  private satisfiedFrom(index: number): boolean {
    for (let i = index; i < this.components.length; i++) {
      if (this.components[i].kind !== ComponentKind.DoubleAsterisk) return false;
    }
    return true;
  }

  private matchWildcard(component: Component, text: string, start: number, end: number): boolean {
    const segments = component.segments;
    // Leading wildcards of includes don't match hidden names.
    if (!this.isExclude && isHidden(text, start, end) && segments[0].kind !== SegmentKind.Literal) return false;
    if (segments.length === 2 && segments[0].kind === SegmentKind.Star && segments[1].kind === SegmentKind.Literal) {
      const literal = segments[1].literal;
      if (end - start < literal.length || !this.equalAt(literal, text, end - literal.length, end)) return false;
    } else if (!this.matchSegments(segments, text, start, end)) {
      return false;
    }
    return !this.excludeMinJs || component.mentionsMinSuffix || !this.hasMinJsSuffix(text, start, end);
  }

  /** Matches with backtracking to the last star only, in O(length × segments). */
  private matchSegments(segments: readonly Segment[], text: string, start: number, end: number): boolean {
    let index = 0;
    let position = start;
    let starIndex = -1;
    let starPosition = start;
    while (position < end) {
      if (index < segments.length) {
        const segment = segments[index];
        if (segment.kind === SegmentKind.Literal) {
          const literalEnd = position + segment.literal.length;
          if (literalEnd <= end && this.equalAt(segment.literal, text, position, literalEnd)) {
            position = literalEnd;
            index++;
            continue;
          }
        } else if (segment.kind === SegmentKind.Question) {
          if (text.charCodeAt(position) !== 0x2f) {
            position += codePointLength(text, position);
            index++;
            continue;
          }
        } else {
          starIndex = index;
          starPosition = position;
          index++;
          continue;
        }
      }
      if (starIndex >= 0 && starPosition < end && text.charCodeAt(starPosition) !== 0x2f) {
        starPosition += codePointLength(text, starPosition);
        position = starPosition;
        index = starIndex + 1;
        continue;
      }
      return false;
    }
    while (index < segments.length && segments[index].kind === SegmentKind.Star) index++;
    return index >= segments.length;
  }

  private hasMinJsSuffix(text: string, start: number, end: number): boolean {
    if (end - start < 7) return false;
    return this.caseSensitive
      ? text.startsWith('.min.js', end - 7)
      : equalIgnoringCaseAt('.min.js', text, end - 7, end);
  }

  private equalAt(literal: string, text: string, start: number, end: number): boolean {
    if (this.caseSensitive) return end - start === literal.length && text.startsWith(literal, start);
    return equalIgnoringCaseAt(literal, text, start, end);
  }
}

function codePointLength(text: string, position: number): number {
  const ch = text.charCodeAt(position);
  return ch >= 0xd800 && ch <= 0xdbff && position + 1 < text.length ? 2 : 1;
}

/** Whether `text.slice(start, end)` equals `literal` under case folding. */
function equalIgnoringCaseAt(literal: string, text: string, start: number, end: number): boolean {
  if (end - start !== literal.length) return equateStringsCaseInsensitive(literal, text.slice(start, end));
  for (let i = 0; i < literal.length; i++) {
    const a = literal.charCodeAt(i);
    const b = text.charCodeAt(start + i);
    if (a === b) continue;
    if (a >= 0x80 || b >= 0x80) return equateStringsCaseInsensitive(literal, text.slice(start, end));
    const lower = a | 0x20;
    if (lower !== (b | 0x20) || lower < 0x61 || lower > 0x7a) return false;
  }
  return true;
}

function isHidden(text: string, start: number, end: number): boolean {
  return end > start && text.charCodeAt(start) === 0x2e;
}

function isPackageFolder(text: string, start: number, end: number): boolean {
  switch (end - start) {
    case 12:
      return equalIgnoringCaseAt('node_modules', text, start, end);
    case 13:
      return equalIgnoringCaseAt('jspm_packages', text, start, end);
    case 16:
      return equalIgnoringCaseAt('bower_components', text, start, end);
  }
  return false;
}

// ---- Traversal

/** Include and exclude patterns together. */
class GlobMatcher {
  readonly includes: GlobPattern[] = [];
  private readonly excludes: GlobPattern[] = [];
  readonly hasExcludes: boolean;
  /** Include specs were given, even if none compiled. */
  private readonly hadIncludes: boolean;

  constructor(
    includeSpecs: readonly string[],
    excludeSpecs: readonly string[],
    basePath: string,
    caseSensitive: boolean,
    usage: MatchUsage,
  ) {
    this.hadIncludes = includeSpecs.length > 0;
    this.hasExcludes = excludeSpecs.length > 0;
    for (const spec of includeSpecs) {
      const pattern = GlobPattern.compile(spec, basePath, usage, caseSensitive);
      if (pattern !== undefined) this.includes.push(pattern);
    }
    for (const spec of excludeSpecs) {
      const pattern = GlobPattern.compile(spec, basePath, MatchUsage.Exclude, caseSensitive);
      if (pattern !== undefined) this.excludes.push(pattern);
    }
  }

  /** The index of the first include matching `directory + name`, or -1; 0 without includes. */
  matchFile(directory: string, name: string): number {
    if (this.isExcluded(directory, name)) return -1;
    if (this.includes.length === 0) return this.hadIncludes ? -1 : 0;
    for (let i = 0; i < this.includes.length; i++) {
      if (this.includes[i].matches(directory, name, false)) return i;
    }
    return -1;
  }

  /** Whether files below `directory + name` could match. */
  matchesDirectory(directory: string, name: string): boolean {
    if (this.isExcluded(directory, name)) return false;
    if (this.includes.length === 0) return !this.hadIncludes;
    for (const include of this.includes) if (include.matches(directory, name, true)) return true;
    return false;
  }

  private isExcluded(directory: string, name: string): boolean {
    for (const exclude of this.excludes) if (exclude.matches(directory, name, false)) return true;
    return false;
  }
}

class GlobVisitor {
  private readonly visited = new Set<string>();
  readonly results: string[][];

  constructor(
    private readonly fs: FileSystem,
    private readonly fileMatcher: GlobMatcher,
    private readonly directoryMatcher: GlobMatcher,
    private readonly extensions: readonly string[],
    /** Called with each file as it matches. */
    private readonly onMatch: ((path: string) => void) | undefined,
    private readonly skipDirs: string[] | undefined,
  ) {
    const buckets = Math.max(fileMatcher.includes.length, 1);
    this.results = [];
    for (let i = 0; i < buckets; i++) this.results.push([]);
  }

  /** Walks `absolutePath`; `realPath` is its known real path, or `''` to look it up. */
  visit(path: string, absolutePath: string, depth: number, realPath: string, prefetchedDepth: number): void {
    if (realPath === '') realPath = this.fs.realpath(absolutePath);
    const canonical = getCanonicalFileName(realPath, this.fs.useCaseSensitiveFileNames);
    if (this.visited.has(canonical)) return;
    this.visited.add(canonical);

    const entries: DirectoryEntries = this.fs.getAccessibleEntries(absolutePath);
    const pathPrefix = withTrailingSlash(path);
    const absolutePrefix = withTrailingSlash(absolutePath);
    for (const file of entries.files) {
      if (this.extensions.length > 0 && !fileExtensionIsOneOf(file, this.extensions)) continue;
      const include = this.fileMatcher.matchFile(absolutePrefix, file);
      if (include === -1) continue;
      const match = pathPrefix + file;
      this.results[include].push(match);
      if (this.onMatch !== undefined) this.onMatch(match);
    }

    if (depth !== unlimitedDepth) {
      depth--;
      if (depth === 0) return;
    }

    const directories = entries.directories;
    const symlinks = entries.symlinks;
    if (hostPrefetch !== undefined && prefetchedDepth <= 1 && directories.length >= 1) {
      // Prefetch only the subdirectories that match `directoryMatcher`, passing tsconfig exclude skips
      // so unrelated repo subtrees (e.g. tests/, dist-bench.noindex/, docs/) are never read ahead.
      const matched: string[] = [];
      const matchedPaths: string[] = [];
      for (const directory of directories) {
        if (!this.directoryMatcher.matchesDirectory(absolutePrefix, directory)) continue;
        matched.push(directory);
        matchedPaths.push(absolutePrefix + directory);
      }
      let nextPrefetched = 0;
      if (matchedPaths.length >= 2 || (this.visited.size === 1 && matchedPaths.length === 1)) {
        const prefetchDepth = depth === unlimitedDepth ? 8 : Math.min(8, depth);
        prefetchDirectories(matchedPaths, prefetchDepth, this.skipDirs);
        nextPrefetched = prefetchDepth;
      }
      for (let i = 0; i < matched.length; i++) {
        const directory = matched[i]!;
        const isPlain = symlinks !== undefined && !symlinks.has(directory);
        const childRealPath = isPlain ? combinePaths(realPath, directory) : '';
        this.visit(pathPrefix + directory, matchedPaths[i]!, depth, childRealPath, isPlain ? nextPrefetched : 0);
      }
      return;
    }
    const nextPrefetched = prefetchedDepth > 1 ? prefetchedDepth - 1 : 0;
    for (const directory of directories) {
      if (!this.directoryMatcher.matchesDirectory(absolutePrefix, directory)) continue;
      // Real paths of plain subdirectories follow from the parent's; symlinks need a lookup.
      const isPlain = symlinks !== undefined && !symlinks.has(directory);
      const childRealPath = isPlain ? combinePaths(realPath, directory) : '';
      this.visit(pathPrefix + directory, absolutePrefix + directory, depth, childRealPath, isPlain ? nextPrefetched : 0);
    }
  }
}

function withTrailingSlash(path: string): string {
  return path.length > 0 && path.charCodeAt(path.length - 1) !== 0x2f ? path + '/' : path;
}
