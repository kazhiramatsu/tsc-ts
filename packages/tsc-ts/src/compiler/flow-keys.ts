// Numbers for the references flow analysis caches types of.
//
// tsgo writes such a reference as a text: the ids of its root symbol, of its declared and initial types
// and of its flow container, then a '.' and a name for each property. A text for each lookup was as much
// garbage as the types found; a table of the texts' parts gives the same references the same number.
import type { ProgramLifetime } from '@scriptc/types';
import { giveNumbers, takeNumbers } from './table-pool.js';

const enum KeyKind {
  // A reference's fourth word is its flow container's node id, 0 or more, when it has no property.
  Property = -1,
  Pseudo = -2,
}

export class FlowKeyTable implements ProgramLifetime {
  /** Open addressing: a key (its entry's index + 1) per slot, 0 when empty. */
  private slots: Int32Array;
  /** Four words per key. */
  private words: Int32Array;
  private count: number;
  /** Numbers for property names, from 1; 0 for a name with a '.', which reads as several (`o["a.b"]` as `o.a.b`). */
  private readonly names: Map<string, number>;
  private nameCount: number;

  constructor() {
    this.slots = new Int32Array(1024);
    this.words = new Int32Array(4 * 512);
    this.count = 0 | 0;
    this.names = new Map<string, number>();
    this.nameCount = 0 | 0;
  }

  clear(): void {
    this.slots.fill(0);
    this.count = 0 | 0;
    this.names.clear();
    this.nameCount = 0 | 0;
  }

  /** The key of an identifier, or with symbol 0 of `this`; `container` is 0 for none. */
  ofRoot(symbol: number, declaredType: number, initialType: number, container: number): number {
    return this.keyOf(symbol, declaredType, initialType, container);
  }

  /** The key of a node that stands for a reference without being one. */
  ofPseudoReference(node: number, declaredType: number): number {
    return this.keyOf(node, declaredType, 0, KeyKind.Pseudo);
  }

  /** The key of the property `name` of `key`'s reference. */
  ofProperty(key: number, name: string): number {
    const id = this.names.get(name) ?? this.addName(name);
    if (id !== 0) return this.keyOf(key, id, 0, KeyKind.Property);
    let result = key | 0;
    for (const part of name.split('.')) result = this.ofProperty(result, part);
    return result;
  }

  /** The key of the element of `key`'s reference that the variable `symbol` names. */
  ofElement(key: number, symbol: number): number {
    return this.ofProperty(key, '@' + symbol);
  }

  private addName(name: string): number {
    let id = 0 | 0;
    if (!name.includes('.')) {
      id = (this.nameCount + 1) | 0;
      this.nameCount = id;
    }
    this.names.set(name, id);
    return id;
  }

  private keyOf(a: number, b: number, c: number, d: number): number {
    const slots = this.slots;
    const words = this.words;
    const mask = (slots.length - 1) | 0;
    let slot = hashWords(a, b, c, d) & mask;
    for (;;) {
      const key = slots[slot]! | 0;
      if (key === 0) break;
      const at = ((key - 1) << 2) | 0;
      if (words[at] === a && words[at + 1] === b && words[at + 2] === c && words[at + 3] === d) return key;
      slot = (slot + 1) & mask;
    }
    return this.addKey(slot, a, b, c, d);
  }

  private addKey(slot: number, a: number, b: number, c: number, d: number): number {
    const at = (this.count << 2) | 0;
    if (at === this.words.length) {
      const words = takeNumbers(at * 2);
      words.set(this.words);
      giveNumbers(this.words);
      this.words = words;
    }
    const words = this.words;
    words[at] = a;
    words[at + 1] = b;
    words[at + 2] = c;
    words[at + 3] = d;
    const key = (this.count + 1) | 0;
    this.count = key;
    this.slots[slot] = key;
    if (key * 2 > this.slots.length) this.growSlots();
    return key;
  }

  private growSlots(): void {
    const slots = takeNumbers(this.slots.length * 2);
    const words = this.words;
    const mask = (slots.length - 1) | 0;
    for (let key = 1 | 0; key <= this.count; key = (key + 1) | 0) {
      const at = ((key - 1) << 2) | 0;
      let slot = hashWords(words[at]!, words[at + 1]!, words[at + 2]!, words[at + 3]!) & mask;
      while (slots[slot] !== 0) slot = (slot + 1) & mask;
      slots[slot] = key;
    }
    giveNumbers(this.slots);
    this.slots = slots;
  }
}

function hashWords(a: number, b: number, c: number, d: number): number {
  let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ Math.imul(c, 0xc2b2ae35) ^ Math.imul(d, 0x27d4eb2f);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  return h ^ (h >>> 13);
}
