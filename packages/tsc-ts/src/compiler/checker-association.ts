// Which checker checks which file, fixed before checking starts.
//
// Checking a file is not independent of the files its checker checked before: a checker caches the
// types it resolves, so whether a generic type explodes into infinitely circular instantiations
// (TS5115) can depend on what its checker had already resolved when it reached the type. A schedule
// that lets checkers take files from a shared queue in whatever order they finish therefore reports
// a different set of diagnostics from run to run. This assigns every file to a checker before
// checking starts, from the program alone, and each checker checks its files in program order, so a
// run reports the same diagnostics every time.
//
// The assignment is the one tsgo's checker pool makes, with the same weights, constants and tie
// breaks: a weighted adaptation of FENNEL (Tsourakakis et al., "FENNEL: Streaming Graph Partitioning
// for Massive Scale Graphs", WSDM 2014), over the import graph of the program. Files that import
// each other stay with one checker, which resolves their shared declarations once, while the load
// penalty keeps the checkers' estimated work balanced.
import type { Program } from './program.js';
import type { SourceFile } from './ast.js';
import { utf8Length } from './character-codes.js';

/** A file's base weight is its node count plus its text in 100-byte units, at least 1. */
const textWeightDivisor = 100;

/** Declaration-heavy programs at four or more checkers weight source files four times as heavily. */
const sourceFileWeightMultiplier = 4;

/** How strongly the balance penalty outweighs import affinity in the FENNEL score. */
const balancePenaltyMultiplier = 16;

/** The balance penalty where source files are placed first by descending weight. */
const prioritizedSourcePenalty = 12;

/** From this many checkers, declaration-heavy programs use the strong balance penalty. */
const strongBalanceMinCheckerCount = 4;

/** The most checkers a program is spread over, as tsgo's checker pool limits it. */
const maxCheckers = 256;

export interface CheckerAssociation {
  /** The checkers the files are spread over: at most one per file and `maxCheckers`. */
  readonly count: number;
  /** For each program file (index into `getSourceFiles`), the checker that checks it. */
  readonly checkers: Int32Array;
}

export interface LocalityAssociation extends CheckerAssociation {
  /** Normalized placement weights per file (`0` for unchecked files). */
  readonly weights: Float64Array;
  /** Direct resolved import target file indices per checked file (empty for unchecked files). */
  readonly targets: readonly (readonly number[])[];
}

interface AssociationPolicy {
  /** Place source files before declarations, by descending weight, and put weight on neither. */
  readonly prioritizeSourceFiles: boolean;
  readonly sourceFileWeightMultiplier: number;
  readonly balancePenaltyMultiplier: number;
}

/**
 * The association of the program's files to `requested` checkers. With one checker every file is
 * checker 0. The association depends only on the program: the same program gives the same result.
 */
export function checkerAssociation(program: Program, requested: number): CheckerAssociation {
  const files = program.getSourceFiles();
  const count = Math.max(Math.min(requested, files.length, maxCheckers), 1);
  const checkers = new Int32Array(files.length);
  if (count <= 1) return { count: 1, checkers };
  const baseWeights: number[] = [];
  const importCounts: number[] = [];
  const isDeclaration: boolean[] = [];
  let totalBaseWeight = 0;
  let declarationBaseWeight = 0;
  for (const file of files) {
    // tsgo weighs the file's text in bytes, not UTF-16 units.
    const weight = Math.max(file.nodeCount + Math.floor(utf8Length(file.text) / textWeightDivisor), 1);
    baseWeights.push(weight);
    importCounts.push(file.imports.length);
    isDeclaration.push(file.isDeclarationFile);
    totalBaseWeight += weight;
    if (file.isDeclarationFile) declarationBaseWeight += weight;
  }
  const policy = associationPolicy(totalBaseWeight, declarationBaseWeight, count);
  if (policy.sourceFileWeightMultiplier !== 1) {
    // Applied before import normalization, so it increases both the source file's own work and the
    // normalized weight of each of its imports.
    for (let i = 0; i < baseWeights.length; i++)
      if (!isDeclaration[i]!) baseWeights[i]! *= policy.sourceFileWeightMultiplier;
  }
  const fileWeights = associationWeights(baseWeights, importCounts);
  const adjacentFiles = importAdjacency(program, files);
  const fileOrder = associationOrder(fileWeights, isDeclaration, policy.prioritizeSourceFiles);
  const associations = associateInOrder(fileWeights, adjacentFiles, fileOrder, count, policy.balancePenaltyMultiplier);
  for (let i = 0; i < associations.length; i++) checkers[i] = associations[i]!;
  return { count, checkers };
}

/** Strength of the shared-module worth term relative to direct import edges in locality FENNEL. */
const localityModuleAffinity = 1.0;

/** Refinement passes moving groups lightest-first to cut duplicated module worth across checkers. */
const localityRefinementPasses = 3;

/**
 * Locality-aware FENNEL assignment (`--fast` mode, ported from `tsc-rs` `shard.rs`):
 * 1. Groups checked files by their shallowest directory subtree whose checked weight is at most
 *    `1/2` of an average checker load.
 * 2. Places groups by descending weight with FENNEL (`penaltyMultiplier = 1`) plus a module-worth
 *    affinity term (`sqrt(nodeCount)`) over each group's files and direct imports (including `.d.ts`).
 * 3. Runs up to 3 refinement passes moving groups lightest-first under the load cap to minimize
 *    duplicated module worth across checkers.
 * 4. Isolates oversized single-file groups (`sourceWeight > syntaxShare`) off neighbor critical paths.
 */
export function localityCheckerAssociation(
  program: Program,
  requested: number,
  checkedOrder: readonly number[],
): LocalityAssociation {
  const files = program.getSourceFiles();
  const nFiles = files.length;
  const count = Math.max(Math.min(requested, checkedOrder.length, maxCheckers), 1);
  const checkers = new Int32Array(nFiles);
  const emptyTargets: number[][] = [];
  if (count <= 1 || checkedOrder.length === 0) {
    return { count: 1, checkers, weights: new Float64Array(nFiles), targets: emptyTargets };
  }

  // With few workers the lower duplication cost of grouping by source
  // size is more important than the finer estimate for balancing many lanes.
  const wide = count > 4;
  const sourceWeights = new Float64Array(nFiles);
  const importCounts = new Int32Array(nFiles);
  let totalSourceWeight = 0;
  let totalImports = 0;
  for (let k = 0; k < checkedOrder.length; k++) {
    const i = checkedOrder[k]!;
    const file = files[i]!;
    const base = Math.max(file.nodeCount + Math.floor(file.end / textWeightDivisor), 1);
    // Calls, contextual literals and generic type operations often cost much
    // more than their raw node count suggests. Collect the counts while binding.
    const sw = (base + (wide ? file.checkWeight : 0)) * sourceFileWeightMultiplier;
    sourceWeights[i] = sw;
    importCounts[i] = file.imports.length;
    totalSourceWeight += sw;
    totalImports += file.imports.length;
  }
  const importWeight = totalImports > 0 ? Math.max(Math.floor(totalSourceWeight / totalImports), 1) : 0;
  const fileWeights = new Float64Array(nFiles);
  let totalWeight = 0;
  for (let k = 0; k < checkedOrder.length; k++) {
    const i = checkedOrder[k]!;
    // Imports share much of their resolution work within a lane. Give them
    // a quarter of the aggregate syntax weight so they do not dominate it.
    const w = sourceWeights[i]! + importCounts[i]! * importWeight * 0.25;
    fileWeights[i] = w;
    totalWeight += w;
  }

  const order = checkedOrder.slice().sort((a, b) => {
    const pa = files[a]!.path;
    const pb = files[b]!.path;
    return pa < pb ? -1 : pa > pb ? 1 : a - b;
  });

  const threshold = Math.floor(totalWeight / (count * 2));
  // Files sharing a directory prefix form a contiguous run in path order.
  // Close the inner directories first so an eligible parent starting at
  // the same position wins. Only materialize one prefix per directory.
  const runEnds = new Int32Array(order.length);
  const runKeys = new Array<string | undefined>(order.length);
  const prefixes: string[] = [];
  const starts: number[] = [];
  const before: number[] = [];
  let weight = 0;
  for (let k = 0; k <= order.length; k++) {
    const path = k === order.length ? '' : files[order[k]!]!.path;
    while (prefixes.length !== 0 && !path.startsWith(prefixes[prefixes.length - 1]!)) {
      const prefix = prefixes.pop()!;
      const start = starts.pop()!;
      if (weight - before.pop()! <= threshold) {
        runEnds[start] = k;
        runKeys[start] = prefix.slice(0, -1);
      }
    }
    if (k === order.length) break;
    const common = prefixes.length === 0 ? 0 : prefixes[prefixes.length - 1]!.length;
    for (let pos = path.indexOf('/', common); pos >= 0; pos = path.indexOf('/', pos + 1)) {
      prefixes.push(path.slice(0, pos + 1));
      starts.push(k);
      before.push(weight);
    }
    weight += fileWeights[order[k]!]!;
  }

  const groupIds = new Map<string, number>();
  const groupOfFile = new Int32Array(nFiles).fill(-1);
  const groupWeights: number[] = [];
  const groupSizes: number[] = [];
  for (let k = 0; k < order.length; ) {
    // Preserve ties between an individual file and a directory of the same name.
    const end = runEnds[k]! || k + 1;
    const key = runKeys[k] ?? files[order[k]!]!.path;
    let g = groupIds.get(key);
    if (g === undefined) {
      g = groupWeights.length;
      groupIds.set(key, g);
      groupWeights.push(0);
      groupSizes.push(0);
    }
    for (; k < end; k++) {
      const i = order[k]!;
      groupOfFile[i] = g;
      groupWeights[g] = groupWeights[g]! + fileWeights[i]!;
      groupSizes[g] = groupSizes[g]! + 1;
    }
  }

  // Parallel checkers already share this file-to-index map.
  const sharedIndex = program.mergedGlobals?.fileIndex;
  const allIndices = new Map<string, number>();
  if (sharedIndex === undefined) {
    for (let i = 0; i < nFiles; i++) allIndices.set(files[i]!.path, i);
  }

  const numGroups = groupWeights.length;
  const groupAdj: number[][] = [];
  const groupModules: number[][] = [];
  for (let g = 0; g < numGroups; g++) {
    groupAdj.push([]);
    groupModules.push([]);
  }
  // A resolved name always selects the same file in this program, even
  // when a project reference redirects it. Normalize each one only once.
  const byName = new Map<string, number>();
  const lastImporter = new Int32Array(nFiles);
  const targets: number[][] = [];
  for (let i = 0; i < nFiles; i++) targets.push([]);
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    const gi = groupOfFile[i]!;
    const gMods = groupModules[gi]!;
    gMods.push(i);
    const tList = targets[i]!;
    for (const resolved of program.resolvedModulesOf(files[i]!)) {
      const name = resolved.resolvedFileName;
      if (name === '') continue;
      let j = byName.get(name);
      if (j === undefined) {
        const imported = program.getSourceFileForResolvedModule(name);
        if (imported === undefined) continue;
        j = sharedIndex !== undefined ? sharedIndex.get(imported) : allIndices.get(imported.path);
        if (j === undefined) continue;
        byName.set(name, j);
      }
      if (j === i) continue;
      if (lastImporter[j] !== i + 1) {
        lastImporter[j] = i + 1;
        tList.push(j);
      }
      gMods.push(j);
      const gj = groupOfFile[j]!;
      if (gj >= 0 && gj !== gi) {
        groupAdj[gi]!.push(gj);
        groupAdj[gj]!.push(gi);
      }
    }
  }
  for (let g = 0; g < numGroups; g++) {
    const mods = groupModules[g]!;
    if (mods.length > 1) {
      mods.sort((a, b) => a - b);
      let w = 1;
      for (let r = 1; r < mods.length; r++) {
        if (mods[r] !== mods[w - 1]) mods[w++] = mods[r]!;
      }
      mods.length = w;
    }
  }

  const worth = new Float64Array(nFiles);
  for (let i = 0; i < nFiles; i++) worth[i] = Math.sqrt(Math.max(files[i]!.nodeCount, 1));

  const placed = placeLocalityGroups(groupWeights, groupAdj, groupModules, worth, count);

  const syntaxShare = Math.floor(totalSourceWeight / (wide ? count * 2 : count));
  const oversized: number[] = [];
  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    const g = groupOfFile[i]!;
    if (g >= 0 && groupSizes[g] === 1 && sourceWeights[i]! > syntaxShare) {
      oversized.push(g);
    }
  }
  if (oversized.length > 0) isolateOversizedGroups(groupWeights, oversized, count, placed);

  for (let k = 0; k < order.length; k++) {
    const i = order[k]!;
    checkers[i] = placed[groupOfFile[i]!]!;
  }
  return { count, checkers, weights: fileWeights, targets };
}

/**
 * Places locality groups via FENNEL with shared-module worth affinity, then refines by moving
 * groups lightest-first to minimize duplicated module worth across checkers.
 */
function placeLocalityGroups(
  weights: readonly number[],
  adjacent: readonly (readonly number[])[],
  modules: readonly (readonly number[])[],
  worth: Float64Array,
  count: number,
): Int32Array {
  const nGroups = weights.length;
  const nFiles = worth.length;
  let total = 0;
  let heaviest = 0;
  let edges = 0;
  for (let g = 0; g < nGroups; g++) {
    const w = weights[g]!;
    total += w;
    if (w > heaviest) heaviest = w;
    edges += adjacent[g]!.length;
  }
  const average = Math.floor((total + count - 1) / count);
  const cap = Math.max(heaviest, average + Math.floor(average / (count > 4 ? 20 : 100)));
  const alpha = total > 0 ? (Math.floor(edges / 2) * Math.sqrt(count)) / (total * Math.sqrt(total)) : 0;

  const groupWorth = new Float64Array(nGroups);
  for (let g = 0; g < nGroups; g++) {
    const mods = modules[g]!;
    let sum = 0;
    for (let k = 0; k < mods.length; k++) sum += worth[mods[k]!]!;
    groupWorth[g] = sum;
  }

  const words = (count + 31) >>> 5;
  const counts = new Int32Array(nFiles * count);
  const held = new Uint32Array(nFiles * words);
  const once = new Uint32Array(nFiles * words);
  const fits = new Uint32Array(words);
  const placed = new Int32Array(nGroups).fill(-1);
  const loads = new Float64Array(count);
  const neighbors = new Int32Array(count);
  const sums = new Float64Array(count);

  const changeHolding = (mod: number, checker: number, delta: number): void => {
    const idx = mod * count + checker;
    const next = (counts[idx]! + delta) | 0;
    counts[idx] = next;
    const wIdx = mod * words + (checker >>> 5);
    const bit = 1 << (checker & 31);
    if (next !== 0) held[wIdx] = held[wIdx]! | bit;
    else held[wIdx] = held[wIdx]! & ~bit;
    if (next === 1) once[wIdx] = once[wIdx]! | bit;
    else once[wIdx] = once[wIdx]! & ~bit;
  };

  const addWorth = (mod: number, missing: boolean, w: number): void => {
    const base = mod * words;
    for (let wi = 0; wi < words; wi++) {
      let mask = ((missing ? ~held[base + wi]! : held[base + wi]!) & fits[wi]!) | 0;
      const shift = wi << 5;
      while (mask !== 0) {
        const c = shift + (31 - Math.clz32(mask & -mask));
        sums[c] = sums[c]! + w;
        mask &= mask - 1;
      }
    }
  };

  const order: number[] = [];
  for (let g = 0; g < nGroups; g++) order.push(g);
  order.sort((a, b) => weights[b]! - weights[a]! || a - b);

  for (let oi = 0; oi < nGroups; oi++) {
    const g = order[oi]!;
    const gw = weights[g]!;
    const adj = adjacent[g]!;
    neighbors.fill(0);
    for (let k = 0; k < adj.length; k++) {
      const c = placed[adj[k]!]!;
      if (c >= 0) neighbors[c] = neighbors[c]! + 1;
    }
    const gwWorth = groupWorth[g]!;
    const scale = gwWorth > 0 ? (localityModuleAffinity * (adj.length + 1)) / gwWorth : 0;
    fits.fill(0);
    for (let c = 0; c < count; c++) {
      if (loads[c]! + gw <= cap) fits[c >>> 5] = fits[c >>> 5]! | (1 << (c & 31));
    }
    sums.fill(0);
    const mods = modules[g]!;
    if (scale > 0) {
      for (let k = 0; k < mods.length; k++) {
        const m = mods[k]!;
        addWorth(m, false, worth[m]!);
      }
    }
    let best = -1;
    let bestScore = -Infinity;
    for (let c = 0; c < count; c++) {
      const load = loads[c]!;
      if (load + gw > cap) continue;
      const newLoad = load + gw;
      const penalty = alpha * (newLoad * Math.sqrt(newLoad) - load * Math.sqrt(load));
      const score = neighbors[c]! + scale * sums[c]! - penalty;
      if (score > bestScore || (score === bestScore && (best < 0 || load < loads[best]!))) {
        best = c;
        bestScore = score;
      }
    }
    if (best < 0) {
      best = 0;
      for (let c = 1; c < count; c++) if (loads[c]! < loads[best]!) best = c;
    }
    placed[g] = best;
    loads[best] = loads[best]! + gw;
    for (let k = 0; k < mods.length; k++) changeHolding(mods[k]!, best, 1);
  }

  const sequence: number[] = [];
  for (let g = 0; g < nGroups; g++) sequence.push(g);
  sequence.sort((a, b) => weights[a]! - weights[b]! || a - b);
  for (let pass = 0; pass < localityRefinementPasses; pass++) {
    let moved = false;
    for (let si = 0; si < nGroups; si++) {
      const g = sequence[si]!;
      const gw = weights[g]!;
      const from = placed[g]!;
      fits.fill(0);
      let anyFit = false;
      for (let to = 0; to < count; to++) {
        if (to !== from && loads[to]! + gw <= cap) {
          fits[to >>> 5] = fits[to >>> 5]! | (1 << (to & 31));
          anyFit = true;
        }
      }
      if (!anyFit) continue;
      const mods = modules[g]!;
      const fromWordOff = from >>> 5;
      const fromBit = 1 << (from & 31);
      let released = 0;
      sums.fill(0);
      for (let k = 0; k < mods.length; k++) {
        const m = mods[k]!;
        const w = worth[m]!;
        if ((once[m * words + fromWordOff]! & fromBit) !== 0) released += w;
        addWorth(m, true, w);
      }
      let best = -1;
      let bestGain = 1e-9;
      for (let to = 0; to < count; to++) {
        if (to === from || loads[to]! + gw > cap) continue;
        const gain = released - sums[to]!;
        if (gain > bestGain) {
          best = to;
          bestGain = gain;
        }
      }
      if (best < 0) continue;
      for (let k = 0; k < mods.length; k++) {
        const m = mods[k]!;
        changeHolding(m, from, -1);
        changeHolding(m, best, 1);
      }
      loads[from] = loads[from]! - gw;
      loads[best] = loads[best]! + gw;
      placed[g] = best;
      moved = true;
    }
    if (!moved) break;
  }

  return placed;
}

/** Keeps each oversized single-file group on its own checker and moves its neighbors off its critical path. */
function isolateOversizedGroups(
  weights: readonly number[],
  oversized: readonly number[],
  count: number,
  placed: Int32Array,
): void {
  const reserved = new Uint8Array(count);
  const stays = new Uint8Array(weights.length);
  for (let k = 0; k < oversized.length; k++) {
    const g = oversized[k]!;
    reserved[placed[g]!] = 1;
    stays[g] = 1;
  }
  let hasUnreserved = false;
  for (let c = 0; c < count; c++) {
    if (reserved[c] === 0) {
      hasUnreserved = true;
      break;
    }
  }
  if (!hasUnreserved) return;
  const loads = new Float64Array(count);
  const movables: number[] = [];
  for (let g = 0; g < weights.length; g++) {
    const c = placed[g]!;
    loads[c] = loads[c]! + weights[g]!;
    if (reserved[c] !== 0 && stays[g] === 0) movables.push(g);
  }
  movables.sort((a, b) => weights[b]! - weights[a]! || a - b);
  for (let k = 0; k < movables.length; k++) {
    const g = movables[k]!;
    const from = placed[g]!;
    let to = -1;
    for (let c = 0; c < count; c++) {
      if (reserved[c] === 0 && (to < 0 || loads[c]! < loads[to]!)) to = c;
    }
    if (to < 0) break;
    loads[from] = loads[from]! - weights[g]!;
    loads[to] = loads[to]! + weights[g]!;
    placed[g] = to;
  }
}

/**
 * Whether all declaration work is at most half of one average checker's load: source-dominated
 * programs such as VS Code then place source files first, and declaration-heavy ones such as MUI
 * docs, TypeScript and XState keep program order for locality.
 */
function shouldPrioritizeSourceFiles(totalWeight: number, declarationWeight: number, count: number): boolean {
  return declarationWeight * count * 2 <= totalWeight;
}

function associationPolicy(totalWeight: number, declarationWeight: number, count: number): AssociationPolicy {
  if (shouldPrioritizeSourceFiles(totalWeight, declarationWeight, count))
    return {
      prioritizeSourceFiles: true,
      sourceFileWeightMultiplier: 1,
      balancePenaltyMultiplier: prioritizedSourcePenalty,
    };
  if (count >= strongBalanceMinCheckerCount)
    return {
      prioritizeSourceFiles: false,
      sourceFileWeightMultiplier,
      balancePenaltyMultiplier,
    };
  return { prioritizeSourceFiles: false, sourceFileWeightMultiplier: 1, balancePenaltyMultiplier: 1 };
}

/**
 * The base weights plus one normalized unit per syntactic import: imports collectively weigh as much
 * as the program's syntax, so a file that imports much is placed with the files it imports.
 */
function associationWeights(baseWeights: readonly number[], importCounts: readonly number[]): number[] {
  let totalBaseWeight = 0;
  let totalImports = 0;
  for (let i = 0; i < baseWeights.length; i++) {
    totalBaseWeight += baseWeights[i]!;
    totalImports += importCounts[i]!;
  }
  const importWeight = totalImports > 0 ? Math.max(Math.floor(totalBaseWeight / totalImports), 1) : 0;
  const weights: number[] = [];
  for (let i = 0; i < baseWeights.length; i++) weights.push(baseWeights[i]! + importCounts[i]! * importWeight);
  return weights;
}

/**
 * The undirected import graph as file indices: an edge for each resolved import in the program, in
 * both directions (either file benefits from sharing the other's checker). Unresolved, external and
 * self imports have no edge, and several imports between the same pair of files add several edges.
 */
function importAdjacency(program: Program, files: readonly SourceFile[]): number[][] {
  const indices = new Map<string, number>();
  for (let i = 0; i < files.length; i++) indices.set(files[i]!.path, i);
  const adjacent: number[][] = [];
  for (let i = 0; i < files.length; i++) adjacent.push([]);
  for (let i = 0; i < files.length; i++) {
    for (const resolved of program.resolvedModulesOf(files[i]!)) {
      if (resolved.resolvedFileName === '') continue;
      const imported = program.getSourceFileForResolvedModule(resolved.resolvedFileName);
      if (imported === undefined) continue;
      const k = indices.get(imported.path);
      if (k === undefined || k === i) continue;
      adjacent[i]!.push(k);
      adjacent[k]!.push(i);
    }
  }
  return adjacent;
}

/**
 * The order files are placed in: source files before declarations, each group by descending weight
 * and then by program order, or `undefined` for program order itself.
 */
function associationOrder(
  fileWeights: readonly number[],
  isDeclaration: readonly boolean[],
  prioritizeSourceFiles: boolean,
): number[] | undefined {
  if (!prioritizeSourceFiles) return undefined;
  const order: number[] = [];
  for (let i = 0; i < fileWeights.length; i++) order.push(i);
  order.sort((left, right) => {
    if (isDeclaration[left] !== isDeclaration[right]) return isDeclaration[left]! ? 1 : -1;
    if (fileWeights[left] !== fileWeights[right]) return fileWeights[right]! - fileWeights[left]!;
    return left - right;
  });
  return order;
}

/**
 * Places each file, in `fileOrder`, on the checker where it has the most already-placed import
 * neighbors minus the increase of the checker's load penalty (its weight to the power of 3/2, scaled
 * by alpha), among the checkers that stay under `maxCheckerWeight`; when none can take it, the least
 * loaded checker takes it. Ties go to the lighter checker. The result is deterministic.
 */
function associateInOrder(
  fileWeights: readonly number[],
  adjacentFiles: readonly (readonly number[])[],
  fileOrder: readonly number[] | undefined,
  count: number,
  penaltyMultiplier: number,
): Int32Array {
  const n = fileWeights.length;
  const associations = new Int32Array(n).fill(-1);
  if (n === 0) return associations;
  let totalWeight = 0;
  let maxFileWeight = 0;
  let edgeCount = 0;
  for (let i = 0; i < n; i++) {
    totalWeight += fileWeights[i]!;
    maxFileWeight = Math.max(maxFileWeight, fileWeights[i]!);
    edgeCount += adjacentFiles[i]!.length;
  }
  const checkerWeights: number[] = [];
  for (let checker = 0; checker < count; checker++) checkerWeights.push(0);
  const averageCheckerWeight = Math.floor((totalWeight + count - 1) / count);
  const maxCheckerWeight = Math.max(maxFileWeight, averageCheckerWeight + Math.floor(averageCheckerWeight / 100));
  // alpha = m * sqrt(k) / W^(3/2): the penalty at which one more unit of work on a checker weighs
  // as much as one import edge, with m the number of edges and W the total weight.
  const alpha =
    (penaltyMultiplier * Math.floor(edgeCount / 2) * Math.sqrt(count)) / (totalWeight * Math.sqrt(totalWeight));
  const neighborCounts: number[] = [];
  for (let checker = 0; checker < count; checker++) neighborCounts.push(0);
  for (let position = 0; position < n; position++) {
    const fileIndex = fileOrder === undefined ? position : fileOrder[position]!;
    neighborCounts.fill(0);
    for (const adjacent of adjacentFiles[fileIndex]!) {
      const checker = associations[adjacent]!;
      if (checker >= 0) neighborCounts[checker]!++;
    }
    const fileWeight = fileWeights[fileIndex]!;
    let best = -1;
    let bestScore = -Infinity;
    for (let checker = 0; checker < count; checker++) {
      const weight = checkerWeights[checker]!;
      if (weight + fileWeight > maxCheckerWeight) continue;
      const newWeight = weight + fileWeight;
      const penalty = alpha * (newWeight * Math.sqrt(newWeight) - weight * Math.sqrt(weight));
      const score = neighborCounts[checker]! - penalty;
      if (score > bestScore || (score === bestScore && (best < 0 || weight < checkerWeights[best]!))) {
        best = checker;
        bestScore = score;
      }
    }
    if (best < 0) {
      best = 0;
      for (let checker = 1; checker < count; checker++)
        if (checkerWeights[checker]! < checkerWeights[best]!) best = checker;
    }
    associations[fileIndex] = best;
    checkerWeights[best]! += fileWeight;
  }
  return associations;
}
