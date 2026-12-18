// Side tables of checker links, indexed by node or symbol id.
//
// The checker caches values per node and per symbol. A cached value that many nodes or symbols
// have lives in a table of its own (a column) instead of a field of a links object, so a node or
// symbol costs a slot in each column it uses rather than a whole object, and a lookup is two
// array reads. Columns are stored in pages of `LinkPaging.Size` ids created on first write: a
// checker that touches part of a program (as each of several parallel checkers does) stores only
// the pages it touches.

/** Links are stored in pages of 256 ids. */
export const enum LinkPaging {
  Bits = 8,
  Size = 1 << Bits,
  Mask = Size - 1,
}

/** A page of values, indexed by the low bits of an id; undefined until a value in it is stored. */
export type LinkPage<T> = (T | undefined)[] | undefined;

/** Values by id; undefined where none is stored. */
export class LinkTable<T> {
  readonly pages: LinkPage<T>[] = [];

  get(id: number): T | undefined {
    const page = this.pages[id >> LinkPaging.Bits];
    return page !== undefined ? page[id & LinkPaging.Mask] : undefined;
  }

  set(id: number, value: T | undefined): void {
    const index = id >> LinkPaging.Bits;
    const page = this.pages[index];
    if (page !== undefined) page[id & LinkPaging.Mask] = value;
    else if (value !== undefined) newLinkPage(this.pages, index)[id & LinkPaging.Mask] = value;
  }

  clear(): void {
    this.pages.length = 0;
  }
}

/** Creates the page at `index`, filling the gap below it so the page list stays dense. */
export function newLinkPage<T>(pages: LinkPage<T>[], index: number): (T | undefined)[] {
  while (pages.length <= index) pages.push(undefined);
  const page = new Array<T | undefined>(LinkPaging.Size).fill(undefined);
  pages[index] = page;
  return page;
}

/** Int32 values by id, zero where none is stored: flags and small counters. */
export class IntLinkTable {
  readonly pages: (Int32Array | undefined)[] = [];

  get(id: number): number {
    const page = this.pages[id >> LinkPaging.Bits];
    return page !== undefined ? page[id & LinkPaging.Mask]! : 0;
  }

  set(id: number, value: number): void {
    const index = id >> LinkPaging.Bits;
    const page = this.pages[index];
    if (page !== undefined) page[id & LinkPaging.Mask] = value;
    else if (value !== 0) this.newPage(index)[id & LinkPaging.Mask] = value;
  }

  private newPage(index: number): Int32Array {
    while (this.pages.length <= index) this.pages.push(undefined);
    const page = new Int32Array(LinkPaging.Size);
    this.pages[index] = page;
    return page;
  }

  clear(): void {
    this.pages.length = 0;
  }
}

/**
 * Values by id in a map, for ids that are sparse: a checker caches values for a small part of the
 * nodes of a program, spread over the declaration files it reads, where a page would mostly hold
 * empty slots.
 */
export class SparseLinkTable<T> {
  readonly values = new Map<number, T>();

  get(id: number): T | undefined {
    return this.values.get(id);
  }

  set(id: number, value: T | undefined): void {
    if (value !== undefined) this.values.set(id, value);
    else this.values.delete(id);
  }

  clear(): void {
    this.values.clear();
  }
}

/**
 * Values by id for ids in a few clusters, as one file's emit uses them: the file's nodes and the
 * nodes the emit synthesizes, far above them. Pages of `LinkPaging.Size` ids are found through a
 * map from the page index, so the ids between clusters cost nothing, and the page of the last
 * lookup is kept, since lookups come in runs of nearby ids.
 */
export class ClusteredLinkTable<T> {
  private readonly pages = new Map<number, (T | undefined)[]>();
  private lastIndex = -1;
  private lastPage: (T | undefined)[] | undefined = undefined;
  private prevIndex = -1;
  private prevPage: (T | undefined)[] | undefined = undefined;

  get(id: number): T | undefined {
    const page = this.pageOf(id >> LinkPaging.Bits);
    return page !== undefined ? page[id & LinkPaging.Mask] : undefined;
  }

  set(id: number, value: T | undefined): void {
    const index = id >> LinkPaging.Bits;
    const page = this.pageOf(index);
    if (page !== undefined) page[id & LinkPaging.Mask] = value;
    else if (value !== undefined) {
      const created = new Array<T | undefined>(LinkPaging.Size).fill(undefined);
      created[id & LinkPaging.Mask] = value;
      this.pages.set(index, created);
      this.lastPage = created;
    }
  }

  private pageOf(index: number): (T | undefined)[] | undefined {
    if (index !== this.lastIndex) {
      // the two pages of the last lookups: an emit's lookups alternate between the file's ids and the synthesized ones
      const page = index === this.prevIndex ? this.prevPage : this.pages.get(index);
      this.prevIndex = this.lastIndex;
      this.prevPage = this.lastPage;
      this.lastIndex = index;
      this.lastPage = page;
    }
    return this.lastPage;
  }
}

/** Int32 values by id, zero where none is stored, for ids in a few clusters (`ClusteredLinkTable`). */
export class ClusteredIntLinkTable {
  private readonly pages = new Map<number, Int32Array>();
  private lastIndex = -1;
  private lastPage: Int32Array | undefined = undefined;
  private prevIndex = -1;
  private prevPage: Int32Array | undefined = undefined;

  get(id: number): number {
    const page = this.pageOf(id >> LinkPaging.Bits);
    return page !== undefined ? page[id & LinkPaging.Mask]! : 0;
  }

  set(id: number, value: number): void {
    const index = id >> LinkPaging.Bits;
    const page = this.pageOf(index);
    if (page !== undefined) page[id & LinkPaging.Mask] = value;
    else if (value !== 0) {
      const created = new Int32Array(LinkPaging.Size);
      created[id & LinkPaging.Mask] = value;
      this.pages.set(index, created);
      this.lastPage = created;
    }
  }

  private pageOf(index: number): Int32Array | undefined {
    if (index !== this.lastIndex) {
      const page = index === this.prevIndex ? this.prevPage : this.pages.get(index);
      this.prevIndex = this.lastIndex;
      this.prevPage = this.lastPage;
      this.lastIndex = index;
      this.lastPage = page;
    }
    return this.lastPage;
  }
}

/** Ids in pages of `IdSetPaging.Ids` ids, one bit each; a page is created by the first id added to it. */
export class PagedIdSet {
  readonly pages: (Int32Array | undefined)[] = [];

  has(id: number): boolean {
    const page = this.pages[id >> IdSetPaging.Bits];
    return page !== undefined && (page[(id >> 5) & IdSetPaging.WordMask]! & (1 << (id & 31))) !== 0;
  }

  add(id: number): void {
    const index = id >> IdSetPaging.Bits;
    let page = this.pages[index];
    if (page === undefined) {
      while (this.pages.length <= index) this.pages.push(undefined);
      page = new Int32Array(IdSetPaging.Words);
      this.pages[index] = page;
    }
    page[(id >> 5) & IdSetPaging.WordMask] |= 1 << (id & 31);
  }

  clear(): void {
    this.pages.length = 0;
  }
}

/** `PagedIdSet` pages: 8192 ids in 256 words. */
const enum IdSetPaging {
  Bits = 13,
  Words = 1 << (Bits - 5),
  WordMask = Words - 1,
}

/**
 * Values are private to the checker. Only get, set and clear observe them,
 * so a page can store only the values it holds and keep a byte per slot to
 * find them. Each byte stores the one-based position of the slot's value.
 * A zero byte decodes to 255, outside the array until all 256 slots have
 * values. Once full, the only zero byte belongs to the last value.
 */
class CompactLinkPage<T> {
  readonly positions = new Uint8Array(LinkPaging.Size);
  readonly values: T[] = [];
}

/** A sparse column with one byte per slot of each page it touches and only the stored values. */
export class CompactLinkTable<T> {
  private readonly pages: (CompactLinkPage<T> | undefined)[] = [];
  size = 0;

  get(id: number): T | undefined {
    const page = this.pages[id >> LinkPaging.Bits];
    if (page === undefined) return undefined;
    const at = ((page.positions[id & LinkPaging.Mask]! | 0) - 1) & LinkPaging.Mask;
    const values = page.values;
    return at < values.length ? values[at] : undefined;
  }

  set(id: number, value: T | undefined): void {
    if (value === undefined) {
      this.delete(id);
      return;
    }
    const index = id >> LinkPaging.Bits;
    let page = this.pages[index];
    if (page === undefined) {
      while (this.pages.length <= index) this.pages.push(undefined);
      page = new CompactLinkPage<T>();
      this.pages[index] = page;
    }
    const slot = id & LinkPaging.Mask;
    const at = ((page.positions[slot]! | 0) - 1) & LinkPaging.Mask;
    const values = page.values;
    const length = values.length;
    if (at >= length) {
      values.push(value);
      page.positions[slot] = length + 1;
      this.size++;
    } else {
      values[at] = value;
    }
  }

  private delete(id: number): void {
    const page = this.pages[id >> LinkPaging.Bits];
    if (page === undefined) return;
    const slot = id & LinkPaging.Mask;
    const at = ((page.positions[slot]! | 0) - 1) & LinkPaging.Mask;
    const values = page.values;
    const length = values.length;
    if (at >= length) return;
    if (at !== length - 1) {
      // Locate the last entry before clearing the deleted slot. This also
      // finds the unique zero on a full page. Deletion is infrequent.
      const last = page.positions.indexOf(length & LinkPaging.Mask);
      values[at] = values[length - 1]!;
      page.positions[last] = at + 1;
    }
    page.positions[slot] = 0;
    values.pop();
    this.size--;
  }

  clear(): void {
    this.pages.length = 0;
    this.size = 0;
  }
}

/**
 * Int32 values by id, zero where none is stored, in a `CompactLinkTable`: pages of
 * `LinkPaging.Size` ids keep one position byte per id and only the nonzero values. For columns where a
 * checker stores a value for fewer than about one in three of the ids of the pages it touches, such
 * as the reference kinds of the symbols its files reference: an `IntLinkTable` page costs four bytes
 * for every id.
 */
export class CompactIntLinkTable {
  private readonly table = new CompactLinkTable<number>();

  get(id: number): number {
    return (this.table.get(id) ?? 0) | 0;
  }

  set(id: number, value: number): void {
    value = value | 0;
    this.table.set(id, value === 0 ? undefined : value);
  }

  clear(): void {
    this.table.clear();
  }
}
