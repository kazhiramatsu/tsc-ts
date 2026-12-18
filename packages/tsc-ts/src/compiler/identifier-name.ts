import type { ProgramLifetime } from '@scriptc/types';

/** Bit flags cached on `IdentifierName` once per unique identifier text in a file. */
export const enum IdentifierNameFlags {
  None = 0,
  /** `text === 'await'` */
  Await = 1 << 0,
  /** Strict-mode contextual reserved word (`interface`, `implements`, `let`, `public`, `private`, `package`, `protected`, `static`, `yield`). */
  StrictReserved = 1 << 1,
  /** `text === 'eval' || text === 'arguments'` */
  EvalOrArguments = 1 << 2,
}

function computeIdentifierNameFlags(text: string): number {
  const len = text.length;
  if (len < 3 || len > 10) return 0;
  switch (text.charCodeAt(0)) {
    case 97: // 'a'
      if (len === 5 && text === 'await') return IdentifierNameFlags.Await;
      if (len === 9 && text === 'arguments') return IdentifierNameFlags.EvalOrArguments;
      return 0;
    case 101: // 'e'
      return len === 4 && text === 'eval' ? IdentifierNameFlags.EvalOrArguments : 0;
    case 105: // 'i'
      return (len === 9 && text === 'interface') || (len === 10 && text === 'implements')
        ? IdentifierNameFlags.StrictReserved
        : 0;
    case 108: // 'l'
      return len === 3 && text === 'let' ? IdentifierNameFlags.StrictReserved : 0;
    case 112: // 'p'
      if (len === 6) return text === 'public' ? IdentifierNameFlags.StrictReserved : 0;
      if (len === 7) return text === 'private' || text === 'package' ? IdentifierNameFlags.StrictReserved : 0;
      if (len === 9) return text === 'protected' ? IdentifierNameFlags.StrictReserved : 0;
      return 0;
    case 115: // 's'
      return len === 6 && text === 'static' ? IdentifierNameFlags.StrictReserved : 0;
    case 121: // 'y'
      return len === 5 && text === 'yield' ? IdentifierNameFlags.StrictReserved : 0;
    default:
      return 0;
  }
}

/**
 * The text of an identifier. The identifiers a parser's scanner interns with the same text share one
 * (scanner.ts `IdentifierTable`), and natively an identifier refers to it in 4 bytes.
 */
export class IdentifierName implements ProgramLifetime {
  readonly text: string;
  readonly flags: number;

  constructor(text: string) {
    this.text = text;
    this.flags = computeIdentifierNameFlags(text) | 0;
  }
}
