// The arrays of numbers hash tables grew out of, for the next tables that grow to their sizes.
//
// A table that doubles leaves the array it was in, and over its life leaves as much as it has. A compile collects
// little or nothing before it ends: over the instantiation caches of a large program these arrays were a
// twentieth of its memory. Each thread has its own pool. Lengths are powers of two.

/** The bytes of an array nothing reads any more, all zero. (The buffer and not the array: what `takeNumbers` answers is
 *  then an array it makes, as far as the native compiler can see, and a table's reads test nothing.) */
class SpareNumbers {
  buffer: ArrayBufferLike | undefined = undefined;
  next: SpareNumbers | undefined = undefined;
}

class TablePool {
  /** By the logarithm of the arrays' length. */
  readonly spare: (SpareNumbers | undefined)[] = [];
  /** The list cells whose buffer is in use again. */
  unused: SpareNumbers | undefined = undefined;

  constructor() {
    for (let i = 0; i < 32; i++) this.spare.push(undefined);
  }
}
const pool = new TablePool();

/** An array of `length` zeros. */
export function takeNumbers(length: number): Int32Array {
  const size = 31 - Math.clz32(length);
  const cell = pool.spare[size];
  if (cell === undefined) return new Int32Array(length);
  const buffer = cell.buffer!;
  pool.spare[size] = cell.next;
  cell.buffer = undefined;
  cell.next = pool.unused;
  pool.unused = cell;
  return new Int32Array(buffer);
}

/** Takes an array nothing reads or writes after this. */
export function giveNumbers(array: Int32Array): void {
  array.fill(0);
  const size = 31 - Math.clz32(array.length);
  const cell = pool.unused ?? new SpareNumbers();
  pool.unused = cell.next;
  cell.buffer = array.buffer;
  cell.next = pool.spare[size];
  pool.spare[size] = cell;
}
