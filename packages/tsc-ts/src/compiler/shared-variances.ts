/**
 * An optional part of a fast schedule shared by checkers of the same published
 * program. From the end of the Int32Array backwards, after the blockEmit flag:
 *   - the last shared symbol id (negative on a conflict),
 *   - one word per shared symbol, indexed by id,
 *   - a bounded append-only area for signatures with many type parameters.
 * Only immutable numbers cross threads. There are no locks and a miss never
 * waits for a different checker, including when two measurements recurse.
 */
import { VarianceFlags } from './checker-types.js';

// A parameter can measure as invariant at top level and independent
// inside another measurement. Reuse such answers only between top-level
// requests. Keep nested results and mixed cycles for conflict detection.
const rootOnly = 1 << 29;
const compareOnly = 1 << 30;
const scopeMask = rootOnly | compareOnly;
const wideWords = 4096;
export const maxSharedVarianceId = (1 << 20) - wideWords - 1;

export function varianceWords(limit: number): number {
  return limit === 0 ? 1 : 1 + limit + wideWords;
}

export function readVariances(
  table: Int32Array,
  limit: number,
  id: number,
  arity: number,
  nested: boolean,
): VarianceFlags[] | undefined {
  const entry = Atomics.load(table, table.length - 2 - id);
  if (entry === 0) return undefined;
  const excluded = nested ? scopeMask : compareOnly;
  if (entry > 0) {
    // Five flag bits for each of up to five parameters, then the arity.
    if ((entry & excluded) !== 0 || ((entry & ~scopeMask) >>> 25) !== arity) return undefined;
    const flags = new Array<VarianceFlags>(arity);
    for (let i = 0; i < arity; i++) flags[i] = (entry >>> (i * 5)) & 31;
    return flags;
  }
  const start = table.length - 3 - limit + entry;
  const header = Atomics.load(table, start);
  if ((header & excluded) !== 0 || (header & ~scopeMask) !== arity) return undefined;
  const flags = new Array<VarianceFlags>(arity);
  for (let i = 0; i < arity; i++) flags[i] = Atomics.load(table, start - 1 - i);
  return flags;
}

export function publishVariances(
  table: Int32Array,
  limit: number,
  id: number,
  flags: VarianceFlags[],
  mixed: boolean,
  nested: boolean,
): void {
  const slot = table.length - 2 - id;
  const arity = flags.length;
  let scope = mixed ? compareOnly : 0;
  for (let i = 0; scope === 0 && i < arity; i++) {
    const variance = flags[i]! & VarianceFlags.VarianceMask;
    if (variance === VarianceFlags.Invariant || variance === VarianceFlags.Independent) scope = nested ? compareOnly : rootOnly;
  }
  let entry: number;
  if (arity <= 5) {
    entry = (arity << 25) | scope;
    for (let i = 0; i < arity; i++) entry |= flags[i]! << (i * 5);
  } else {
    // Reserve the data first and publish its negative offset last. A full
    // table only loses sharing. A racing writer never reuses a reservation.
    const head = table.length - 3 - limit;
    if (arity + 1 >= wideWords || Atomics.load(table, head) >= wideWords) return;
    const offset = 1 + Atomics.add(table, head, arity + 1);
    if (offset + arity >= wideWords) return;
    const start = head - offset;
    Atomics.store(table, start, arity | scope);
    for (let i = 0; i < arity; i++) Atomics.store(table, start - 1 - i, flags[i]!);
    entry = -offset;
  }
  const prior = Atomics.compareExchange(table, slot, 0, entry);
  if (prior === 0 || ((prior ^ entry) & ~scopeMask) === 0) return;
  if (prior < 0) {
    const start = table.length - 3 - limit + prior;
    if ((Atomics.load(table, start) & ~scopeMask) === arity) {
      let i = 0;
      while (i < arity && Atomics.load(table, start - 1 - i) === flags[i]) i++;
      if (i === arity) return;
    }
  }
  // Two independent completed measurements disagree. Retry the round with
  // independent checkers, including any thread which already took a hit.
  Atomics.store(table, table.length - 2, -1);
}
