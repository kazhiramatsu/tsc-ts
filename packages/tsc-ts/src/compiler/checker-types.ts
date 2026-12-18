// The checker's type model: types, signatures, index infos, mappers and the links the checker
// caches per symbol and node. Flag values match tsgo, because union ordering depends on them.
import type { ProgramLifetime } from '@scriptc/types';
import type { Node } from './ast.js';
import { getSymbolId, type Symbol, type SymbolTable } from './symbol.js';

export const enum TypeFlags {
  None = 0,
  Any = 1 << 0,
  Unknown = 1 << 1,
  Undefined = 1 << 2,
  Null = 1 << 3,
  Void = 1 << 4,
  String = 1 << 5,
  Number = 1 << 6,
  BigInt = 1 << 7,
  Boolean = 1 << 8,
  ESSymbol = 1 << 9,
  StringLiteral = 1 << 10,
  NumberLiteral = 1 << 11,
  BigIntLiteral = 1 << 12,
  BooleanLiteral = 1 << 13,
  UniqueESSymbol = 1 << 14,
  /** Always combined with StringLiteral, NumberLiteral, or Union. */
  EnumLiteral = 1 << 15,
  /** A numeric enum member with a computed value. */
  Enum = 1 << 16,
  NonPrimitive = 1 << 17,
  Never = 1 << 18,
  TypeParameter = 1 << 19,
  Object = 1 << 20,
  Index = 1 << 21,
  TemplateLiteral = 1 << 22,
  StringMapping = 1 << 23,
  Substitution = 1 << 24,
  IndexedAccess = 1 << 25,
  Conditional = 1 << 26,
  Union = 1 << 27,
  Intersection = 1 << 28,
  Reserved1 = 1 << 29,
  Reserved2 = 1 << 30,

  AnyOrUnknown = Any | Unknown,
  Nullable = Undefined | Null,
  Literal = StringLiteral | NumberLiteral | BigIntLiteral | BooleanLiteral,
  Unit = Enum | Literal | UniqueESSymbol | Nullable,
  Freshable = Enum | Literal,
  StringOrNumberLiteral = StringLiteral | NumberLiteral,
  StringOrNumberLiteralOrUnique = StringLiteral | NumberLiteral | UniqueESSymbol,
  DefinitelyFalsy = StringLiteral | NumberLiteral | BigIntLiteral | BooleanLiteral | Void | Undefined | Null,
  PossiblyFalsy = DefinitelyFalsy | String | Number | BigInt | Boolean,
  Intrinsic = Any | Unknown | String | Number | BigInt | ESSymbol | Void | Undefined | Null | Never | NonPrimitive,
  StringLike = String | StringLiteral | TemplateLiteral | StringMapping,
  NumberLike = Number | NumberLiteral | Enum,
  BigIntLike = BigInt | BigIntLiteral,
  BooleanLike = Boolean | BooleanLiteral,
  EnumLike = Enum | EnumLiteral,
  ESSymbolLike = ESSymbol | UniqueESSymbol,
  VoidLike = Void | Undefined,
  Primitive = StringLike | NumberLike | BigIntLike | BooleanLike | EnumLike | ESSymbolLike | VoidLike | Null,
  DefinitelyNonNullable = StringLike |
    NumberLike |
    BigIntLike |
    BooleanLike |
    EnumLike |
    ESSymbolLike |
    Object |
    NonPrimitive,
  DisjointDomains = NonPrimitive | StringLike | NumberLike | BigIntLike | BooleanLike | ESSymbolLike | VoidLike | Null,
  UnionOrIntersection = Union | Intersection,
  StructuredType = Object | Union | Intersection,
  TypeVariable = TypeParameter | IndexedAccess,
  InstantiableNonPrimitive = TypeVariable | Conditional | Substitution,
  InstantiablePrimitive = Index | TemplateLiteral | StringMapping,
  Instantiable = InstantiableNonPrimitive | InstantiablePrimitive,
  StructuredOrInstantiable = StructuredType | Instantiable,
  ObjectFlagsType = Any | Nullable | Never | Object | Union | Intersection,
  Simplifiable = IndexedAccess | Conditional | Index,
  Singleton = Any |
    Unknown |
    String |
    Number |
    Boolean |
    BigInt |
    ESSymbol |
    Void |
    Undefined |
    Null |
    Never |
    NonPrimitive,
  /** Types where narrowing actually narrows. */
  Narrowable = Any |
    Unknown |
    StructuredOrInstantiable |
    StringLike |
    NumberLike |
    BigIntLike |
    BooleanLike |
    ESSymbol |
    UniqueESSymbol |
    NonPrimitive,
  /** Aggregated during union and intersection construction. */
  IncludesMask = Any |
    Unknown |
    Primitive |
    Never |
    Object |
    Union |
    Intersection |
    NonPrimitive |
    TemplateLiteral |
    StringMapping,
  // Reused during union and intersection construction.
  IncludesMissingType = TypeParameter,
  IncludesNonWideningType = Index,
  IncludesWildcard = IndexedAccess,
  IncludesEmptyObject = Conditional,
  IncludesInstantiable = Substitution,
  IncludesConstrainedTypeVariable = Reserved1,
  IncludesError = Reserved2,
  NotPrimitiveUnion = Any | Unknown | Void | Never | Object | Intersection | IncludesInstantiable,
}

/** The sign bit, which TypeScript enums can't hold as a positive flag. */
export const typeFlagsReserved3 = -2147483648;

export const enum ObjectFlags {
  None = 0,
  Class = 1 << 0,
  Interface = 1 << 1,
  /** A generic type reference. */
  Reference = 1 << 2,
  Tuple = 1 << 3,
  Anonymous = 1 << 4,
  Mapped = 1 << 5,
  /** An instantiated anonymous or mapped type. */
  Instantiated = 1 << 6,
  ObjectLiteral = 1 << 7,
  EvolvingArray = 1 << 8,
  ObjectLiteralPatternWithComputedProperties = 1 << 9,
  ReverseMapped = 1 << 10,
  JsxAttributes = 1 << 11,
  /** Declared in JS: reads and writes of missing members are allowed. */
  JSLiteral = 1 << 12,
  FreshLiteral = 1 << 13,
  ArrayLiteral = 1 << 14,
  PrimitiveUnion = 1 << 15,
  ContainsWideningType = 1 << 16,
  ContainsObjectOrArrayLiteral = 1 << 17,
  /** Is or contains anyFunctionType or silentNeverType. */
  NonInferrableType = 1 << 18,
  CouldContainTypeVariablesComputed = 1 << 19,
  CouldContainTypeVariables = 1 << 20,
  MembersResolved = 1 << 21,

  ClassOrInterface = Class | Interface,
  RequiresWidening = ContainsWideningType | ContainsObjectOrArrayLiteral,
  PropagatingFlags = ContainsWideningType | ContainsObjectOrArrayLiteral | NonInferrableType,
  InstantiatedMapped = Mapped | Instantiated,

  // Object types only.
  ContainsSpread = 1 << 22,
  ObjectRestType = 1 << 23,
  InstantiationExpressionType = 1 << 24,
  SingleSignatureType = 1 << 25,
  IsClassInstanceClone = 1 << 26,
  // Type references only.
  IdenticalBaseTypeCalculated = 1 << 27,
  IdenticalBaseTypeExists = 1 << 28,
  FromTypeNode = 1 << 29,
  /** Non-deferred type reference known not to have generic type arguments (`isTypeReferenceWithGenericArguments`). */
  NoGenericArguments = 1 << 30,
  /** Non-reference object type known to have zero outer type parameters (`getObjectTypeInstantiation`). */
  WithoutOuterTypeParameters = 1 << 30,
  /**
   * The type keeps the state that is computed lazily in the checker's side tables instead of its
   * own fields, which stay unset (`sideOf`). Every type with `TSC_TS_SIDE_STATE=1`.
   */
  SideState = 1 << 31,
  // Unions, intersections and substitutions only.
  IsGenericTypeComputed = 1 << 22,
  IsGenericObjectType = 1 << 23,
  IsGenericIndexType = 1 << 24,
  IsGenericType = IsGenericObjectType | IsGenericIndexType,
  // Unions only.
  ContainsIntersections = 1 << 25,
  IsUnknownLikeUnionComputed = 1 << 26,
  IsUnknownLikeUnion = 1 << 27,
  IsUniformEnumComputed = 1 << 28,
  /** A primitive union in which no two literal constituents are comparable (`isUniformUnionType`). */
  IsUniformEnum = 1 << 29,
  // Type parameters only.
  IsThisType = 1 << 22,
  IsDistributed = 1 << 23,
  /** Every constituent is a non-instantiable definitely non-nullable kind (skips getTypeFactsWorker walk). */
  NonNullableUnion = 1 << 30,
  // Intersections only.
  IsNeverIntersectionComputed = 1 << 25,
  IsNeverIntersection = 1 << 26,
  IsConstrainedTypeVariable = 1 << 27,
  ShouldNormalizeIntersectionComputed = 1 << 28,
  ShouldNormalizeIntersection = 1 << 29,

  ObjectTypeKindMask = ClassOrInterface |
    Reference |
    Tuple |
    Anonymous |
    Mapped |
    ReverseMapped |
    EvolvingArray |
    InstantiationExpressionType |
    SingleSignatureType,
}

export const enum ElementFlags {
  None = 0,
  Required = 1 << 0,
  Optional = 1 << 1,
  Rest = 1 << 2,
  Variadic = 1 << 3,
  Fixed = Required | Optional,
  Variable = Rest | Variadic,
  NonRequired = Optional | Rest | Variadic,
  NonRest = Required | Optional | Variadic,
}

export const enum SignatureFlags {
  None = 0,
  HasRestParameter = 1 << 0,
  HasLiteralTypes = 1 << 1,
  Construct = 1 << 2,
  Abstract = 1 << 3,
  IsInnerCallChain = 1 << 4,
  IsOuterCallChain = 1 << 5,
  IsUntypedSignatureInJSFile = 1 << 6,
  IsNonInferrable = 1 << 7,
  IsSignatureCandidateForOverloadFailure = 1 << 8,
  /** The signature keeps its lazily computed state in the checker's side tables (`signatureSideOf`). */
  SideState = 1 << 9,
  PropagatingFlags = HasRestParameter |
    HasLiteralTypes |
    Construct |
    Abstract |
    IsUntypedSignatureInJSFile |
    IsSignatureCandidateForOverloadFailure,
  CallChainFlags = IsInnerCallChain | IsOuterCallChain,
}

export const enum SignatureKind {
  Call = 0,
  Construct = 1,
}

export const enum IndexFlags {
  None = 0,
  StringsOnly = 1 << 0,
  NoIndexSignatures = 1 << 1,
  NoReducibleCheck = 1 << 2,
}

export const enum AccessFlags {
  None = 0,
  IncludeUndefined = 1 << 0,
  NoIndexSignatures = 1 << 1,
  Writing = 1 << 2,
  CacheSymbol = 1 << 3,
  AllowMissing = 1 << 4,
  ExpressionPosition = 1 << 5,
  ReportDeprecated = 1 << 6,
  SuppressNoImplicitAnyError = 1 << 7,
  Contextual = 1 << 8,
  Persistent = IncludeUndefined,
}

export const enum VarianceFlags {
  Invariant = 0,
  Covariant = 1 << 0,
  Contravariant = 1 << 1,
  Bivariant = Covariant | Contravariant,
  /** An unwitnessed type parameter. */
  Independent = 1 << 2,
  VarianceMask = Invariant | Covariant | Contravariant | Independent,
  /** Relies on structural comparisons not reflected in generic relationships. */
  Unmeasurable = 1 << 3,
  /** May produce false negatives, never false positives. */
  Unreliable = 1 << 4,
  AllowsStructuralFallback = Unmeasurable | Unreliable,
}

/** `x & y` picks the lesser in False < Unknown < Maybe < True; `x | y` the greater. */
export const enum Ternary {
  False = 0,
  Unknown = 1,
  Maybe = 3,
  True = -1,
}

export const enum TypePredicateKind {
  This = 0,
  Identifier = 1,
  AssertsThis = 2,
  AssertsIdentifier = 3,
}

export const enum NodeCheckFlags {
  None = 0,
  TypeChecked = 1 << 0,
  UnusedChecked = 1 << 1,
  ContextChecked = 1 << 6,
  EnumValuesComputed = 1 << 10,
  AssignmentsMarked = 1 << 17,
  ContainsClassWithPrivateIdentifiers = 1 << 20,
  ContainsSuperPropertyInStaticInitializer = 1 << 21,
  InCheckIdentifier = 1 << 22,
  InitializerIsUndefined = 1 << 24,
  InitializerIsUndefinedComputed = 1 << 25,
}

export const enum CheckMode {
  Normal = 0,
  Contextual = 1 << 0,
  Inferential = 1 << 1,
  SkipContextSensitive = 1 << 2,
  SkipGenericFunctions = 1 << 3,
  IsForSignatureHelp = 1 << 4,
  RestBindingElement = 1 << 5,
  TypeOnly = 1 << 6,
  ForceTuple = 1 << 7,
}

export const enum TypeFormatFlags {
  None = 0,
  NoTruncation = 1 << 0,
  WriteArrayAsGenericType = 1 << 1,
  UseStructuralFallback = 1 << 3,
  WriteTypeArgumentsOfSignature = 1 << 5,
  UseFullyQualifiedType = 1 << 6,
  SuppressAnyReturnType = 1 << 8,
  MultilineObjectLiterals = 1 << 10,
  WriteClassExpressionAsTypeLiteral = 1 << 11,
  UseTypeOfFunction = 1 << 12,
  OmitParameterModifiers = 1 << 13,
  UseAliasDefinedOutsideCurrentScope = 1 << 14,
  AllowUniqueESSymbolType = 1 << 20,
  AddUndefined = 1 << 17,
  WriteArrowStyleSignature = 1 << 18,
  InArrayType = 1 << 19,
  InElementType = 1 << 21,
  InFirstTypeArgument = 1 << 22,
  InTypeAlias = 1 << 23,
  OmitThisParameter = 1 << 25,
  WriteCallStyleSignature = 1 << 27,
  UseSingleQuotesForStringLiteralType = 1 << 28,
  NoTypeReduction = 1 << 29,
}

/** Kinds of the checker's `cachedTypesById` entries, which are keyed by kind and type id (tsgo's CachedTypeKey). */
export const enum CachedTypeKind {
  LiteralUnionBaseType,
  IndexType,
  StringIndexType,
  EquivalentBaseType,
  Apparent,
  Awaited,
  EvolvingArray,
  ArrayLiteral,
  PermissiveInstantiation,
  RestrictiveInstantiation,
  RestrictiveTypeParameter,
  IndexedAccessForReading,
  IndexedAccessForWriting,
  Widened,
  RegularObjectLiteral,
  PromisedTypeOfPromise,
  Optional,
  OptionalProperty,
  NonDistributedConditionalType,
  SimplifiedConditionalForReading,
  SimplifiedConditionalForWriting,
  LiteralFromPropertiesAll,
  LiteralFromPropertiesAllOrigin,
  LiteralFromPropertiesStr,
  LiteralFromPropertiesStrOrigin,
}

export function cachedTypeKey(kind: CachedTypeKind, id: number): number {
  return id * 32 + kind;
}

/** Type ids below this bound pack in pairs into a `cachedTypesByPair` key. */
const CachedTypePairIdLimit = 1 << 24;

/** The `cachedTypesByPair` key of two type ids and four bits, or -1 when an id is too large to pack. */
export function cachedTypePairKey(a: number, b: number, bits: number): number {
  return a < CachedTypePairIdLimit && b < CachedTypePairIdLimit ? (a * CachedTypePairIdLimit + b) * 16 + bits : -1;
}

// ---- Types

/** An alias symbol and its type arguments, for types written through a type alias. */
export class TypeAlias {
  readonly symbol: Symbol;
  readonly typeArguments: Type[];
  /** `aliasKey`'s string for this alias, built once: it is on the instantiation hot path. */
  key: string | undefined;

  constructor(symbol: Symbol, typeArguments: Type[]) {
    this.symbol = symbol;
    this.typeArguments = typeArguments;
    this.key = undefined;
  }
}

function sameTypeListParts(a: readonly Type[], b: readonly Type[]): boolean {
  if (a === b) return true;
  const len = a.length;
  if (len !== b.length) return false;
  if (len === 1) return a[0]! === b[0]!;
  if (len === 2) return a[0]! === b[0]! && a[1]! === b[1]!;
  for (let i = 0; i < len; i++) if (a[i]! !== b[i]!) return false;
  return true;
}

function sameAliasParts(a: TypeAlias | undefined, b: TypeAlias | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.symbol === b.symbol && sameTypeListParts(a.typeArguments, b.typeArguments);
}

/**
 * Values keyed by a list of types, an optional alias and a small tag: the keys `typeListKey(types) +
 * aliasKey(alias)` plus a suffix spelled, without building them. A lookup takes a number hashing the
 * parts (`typeListHash`); entries keep their parts, so a match is exact and keys sharing a hash chain.
 * Like tsgo's hashed type list keys. A list must not change after it keys an entry.
 *
 * Entries are numbered in the order they are added: `heads` maps a hash to its first entry, and the
 * lists and values of the entries are kept in arrays by number. Aliases, tags and the chains of
 * entries that share a hash get arrays once an entry needs them.
 */
/** Int32 hash matching `typeListHash([a, b], undefined, 0) | 0` without array or float ops. */
export function typeListHash2(id0: number, id1: number): number {
  let h = Math.imul(0x811c9dc5 ^ (id0 | 0), 0x01000193);
  h = Math.imul(h ^ (id1 | 0), 0x01000193);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  return (h ^ (h >>> 15) ^ 2) | 0;
}

export class TypeListCache<V> {
  // Fast path for single-type-argument lookups with no alias or tag (the 80% common case).
  private firstOneArg: Type | undefined;
  private firstOneVal: V | undefined;
  private secondOneArg: Type | undefined;
  private secondOneVal: V | undefined;
  private oneArg: Map<Type, V> | undefined;
  // Fast inline slot + direct (a.id, b.id) open-addressed table for 2-type-argument entries with no alias or tag.
  private firstTwoA: Type | undefined;
  private firstTwoB: Type | undefined;
  private firstTwoVal: V | undefined;
  private twoKeys: Int32Array | undefined;
  private twoVals: (V | undefined)[] | undefined;
  private twoCount: number;
  // Open-addressed Int32Array hash table: pairs of (hash, entry + 1) per slot (0 = empty).
  // Single-entry caches keep the hash inline without allocating a slot table.
  private slots: Int32Array | undefined;
  private mask: number;
  private growAt: number;
  private firstHash: number;
  private lists: (readonly Type[])[] | undefined;
  private values: V[] | undefined;
  private aliases: (TypeAlias | undefined)[] | undefined;
  private tags: number[] | undefined;

  constructor() {
    this.firstOneArg = undefined;
    this.firstOneVal = undefined;
    this.secondOneArg = undefined;
    this.secondOneVal = undefined;
    this.oneArg = undefined;
    this.firstTwoA = undefined;
    this.firstTwoB = undefined;
    this.firstTwoVal = undefined;
    this.twoKeys = undefined;
    this.twoVals = undefined;
    this.twoCount = 0;
    this.slots = undefined;
    this.mask = 0;
    this.growAt = 0;
    this.firstHash = 0;
    this.lists = undefined;
    this.values = undefined;
    this.aliases = undefined;
    this.tags = undefined;
  }

  /** Fast lookup for a single-type-argument entry with no alias and tag 0. */
  get1(arg: Type): V | undefined {
    if (this.firstOneArg === arg) return this.firstOneVal;
    if (this.secondOneArg === arg) return this.secondOneVal;
    const map = this.oneArg;
    return map !== undefined ? map.get(arg) : undefined;
  }

  /** Fast insert for a single-type-argument entry with no alias and tag 0. */
  set1(arg: Type, value: V): void {
    if (this.firstOneArg === undefined || this.firstOneArg === arg) {
      this.firstOneArg = arg;
      this.firstOneVal = value;
      return;
    }
    if (this.secondOneArg === undefined || this.secondOneArg === arg) {
      this.secondOneArg = arg;
      this.secondOneVal = value;
      return;
    }
    let map = this.oneArg;
    if (map === undefined) this.oneArg = map = new Map<Type, V>();
    map.set(arg, value);
  }

  /** Fast lookup for a 2-type-argument entry with no alias and tag 0 (no array allocation). */
  get2(a: Type, b: Type): V | undefined {
    if (this.firstTwoA === a && this.firstTwoB === b) return this.firstTwoVal;
    const keys = this.twoKeys;
    if (keys === undefined) return undefined;
    return this.get2Table(a.id | 0, b.id | 0, keys);
  }

  private get2Table(aId: number, bId: number, keys: Int32Array): V | undefined {
    const vals = this.twoVals!;
    const mask = (vals.length - 1) | 0;
    let i = (Math.imul(aId, 0x9e3779b1) ^ Math.imul(bId, 0x85ebca6b)) | 0;
    i = (i ^ (i >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const k0 = keys[p]! | 0;
      if (k0 === aId && (keys[p + 1]! | 0) === bId) return vals[i];
      if (k0 === 0) return undefined;
      i = (i + 1) & mask;
    }
  }

  /** Fast insert for a 2-type-argument entry with no alias and tag 0. */
  set2(a: Type, b: Type, _hash: number, _types: readonly Type[], value: V): void {
    if (this.firstTwoA === undefined || (this.firstTwoA === a && this.firstTwoB === b)) {
      this.firstTwoA = a;
      this.firstTwoB = b;
      this.firstTwoVal = value;
      return;
    }
    this.set2Table(a.id | 0, b.id | 0, value);
  }

  private set2Table(aId: number, bId: number, value: V): void {
    let keys = this.twoKeys;
    let vals = this.twoVals;
    if (keys === undefined) {
      keys = new Int32Array(16);
      vals = new Array<V | undefined>(8).fill(undefined);
      this.twoKeys = keys;
      this.twoVals = vals;
      this.twoCount = 0;
    } else if (this.twoCount >= (vals!.length >> 1)) {
      const oldCap = vals!.length;
      const newCap = oldCap << 1;
      const nKeys = new Int32Array(newCap << 1);
      const nVals = new Array<V | undefined>(newCap).fill(undefined);
      const nMask = (newCap - 1) | 0;
      for (let j = 0; j < oldCap; j = (j + 1) | 0) {
        const jp = j << 1;
        const oa = keys[jp]! | 0;
        if (oa === 0) continue;
        const ob = keys[jp + 1]! | 0;
        let ni = (Math.imul(oa, 0x9e3779b1) ^ Math.imul(ob, 0x85ebca6b)) | 0;
        ni = (ni ^ (ni >>> 15)) & nMask;
        while ((nKeys[ni << 1]! | 0) !== 0) ni = (ni + 1) & nMask;
        const np = ni << 1;
        nKeys[np] = oa;
        nKeys[np + 1] = ob;
        nVals[ni] = vals![j];
      }
      this.twoKeys = keys = nKeys;
      this.twoVals = vals = nVals;
    }
    const mask = (vals!.length - 1) | 0;
    let i = (Math.imul(aId, 0x9e3779b1) ^ Math.imul(bId, 0x85ebca6b)) | 0;
    i = (i ^ (i >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const k0 = keys[p]! | 0;
      if (k0 === 0) {
        keys[p] = aId;
        keys[p + 1] = bId;
        vals![i] = value;
        this.twoCount = (this.twoCount + 1) | 0;
        return;
      }
      if (k0 === aId && (keys[p + 1]! | 0) === bId) {
        vals![i] = value;
        return;
      }
      i = (i + 1) & mask;
    }
  }

  get(hash: number, types: readonly Type[], alias: TypeAlias | undefined, tag: number): V | undefined {
    const wantTag = tag | 0;
    const len = types.length;
    if (len === 1 && alias === undefined && wantTag === 0) {
      const arg = types[0]!;
      if (this.firstOneArg === arg) return this.firstOneVal;
      if (this.secondOneArg === arg) return this.secondOneVal;
      const map = this.oneArg;
      return map !== undefined ? map.get(arg) : undefined;
    }
    if (len === 2 && alias === undefined && wantTag === 0) {
      const a = types[0]!;
      const b = types[1]!;
      if (this.firstTwoA === a && this.firstTwoB === b) return this.firstTwoVal;
      const keys = this.twoKeys;
      return keys !== undefined ? this.get2Table(a.id | 0, b.id | 0, keys) : undefined;
    }
    const lists = this.lists;
    if (lists === undefined) return undefined;
    const h = hash | 0;
    const slots = this.slots;
    if (slots === undefined) return this.getSingle(h, types, alias, wantTag, lists);
    const mask = this.mask;
    const i0 = (h ^ (h >>> 15)) & mask;
    const p0 = i0 << 1;
    const e1 = slots[p0 + 1]! | 0;
    if (e1 === 0) return undefined;
    if ((slots[p0]! | 0) === h) {
      const entry = (e1 - 1) | 0;
      const tags = this.tags;
      const aliases = this.aliases;
      if ((tags === undefined ? wantTag === 0 : (tags[entry]! | 0) === wantTag) && aliases === undefined && alias === undefined) {
        const existing = lists[entry]!;
        if (
          existing === types ||
          (existing.length === len &&
            (len === 0 ||
              (len === 3
                ? existing[0] === types[0] && existing[1] === types[1] && existing[2] === types[2]
                : len === 2
                  ? existing[0] === types[0] && existing[1] === types[1]
                  : len === 1
                    ? existing[0] === types[0]
                    : false)))
        )
          return this.values![entry];
      }
    }
    return this.getProbe(h, types, alias, wantTag, i0);
  }

  private getSingle(
    h: number,
    types: readonly Type[],
    alias: TypeAlias | undefined,
    wantTag: number,
    lists: (readonly Type[])[],
  ): V | undefined {
    h = h | 0;
    wantTag = wantTag | 0;
    if (lists.length === 0 || this.firstHash !== h) return undefined;
    const tags = this.tags;
    if (tags !== undefined && (tags[0]! | 0) !== wantTag) return undefined;
    if (tags === undefined && wantTag !== 0) return undefined;
    const aliases = this.aliases;
    const existing = lists[0]!;
    if (
      (existing === types || sameTypeListParts(existing, types)) &&
      (aliases === undefined ? alias === undefined : sameAliasParts(aliases[0], alias))
    )
      return this.values![0];
    return undefined;
  }

  private getProbe(
    h: number,
    types: readonly Type[],
    alias: TypeAlias | undefined,
    wantTag: number,
    i: number,
  ): V | undefined {
    h = h | 0;
    wantTag = wantTag | 0;
    i = i | 0;
    const mask = this.mask | 0;
    const lists = this.lists!;
    const slots = this.slots!;
    const len = types.length;
    const tags = this.tags;
    const aliases = this.aliases;
    const t0 = len === 1 || len === 2 ? types[0] : undefined;
    const t1 = len === 2 ? types[1] : undefined;
    for (;;) {
      const p = i << 1;
      const e1 = slots[p + 1]! | 0;
      if (e1 === 0) return undefined;
      if ((slots[p]! | 0) === h) {
        const entry = (e1 - 1) | 0;
        const existing = lists[entry]!;
        if (
          (tags === undefined ? wantTag === 0 : (tags[entry]! | 0) === wantTag) &&
          (existing === types ||
            (len === 1
              ? existing.length === 1 && existing[0] === t0
              : len === 2
                ? existing.length === 2 && existing[0] === t0 && existing[1] === t1
                : sameTypeListParts(existing, types))) &&
          (aliases === undefined ? alias === undefined : sameAliasParts(aliases[entry], alias))
        )
          return this.values![entry];
      }
      i = (i + 1) & mask;
    }
  }

  set(hash: number, types: readonly Type[], alias: TypeAlias | undefined, tag: number, value: V): void {
    const wantTag = tag | 0;
    const len = types.length;
    if (len === 1 && alias === undefined && wantTag === 0) {
      this.set1(types[0]!, value);
      return;
    }
    if (len === 2 && alias === undefined && wantTag === 0) {
      this.set2(types[0]!, types[1]!, hash, types, value);
      return;
    }
    this.setTable(hash | 0, types, alias, wantTag, value);
  }

  private setTable(h: number, types: readonly Type[], alias: TypeAlias | undefined, wantTag: number, value: V): void {
    let lists = this.lists;
    let values = this.values;
    if (lists === undefined) {
      this.lists = lists = [types];
      this.values = values = [value];
      this.firstHash = h;
      if (alias !== undefined) this.aliases = [alias];
      if (wantTag !== 0) this.tags = [wantTag];
      return;
    }
    let slots = this.slots;
    if (slots === undefined) {
      const len = lists.length;
      if (len === 0) {
        this.firstHash = h;
        lists.push(types);
        values!.push(value);
        if (alias !== undefined) this.aliases = [alias];
        if (wantTag !== 0) this.tags = [wantTag];
        return;
      }
      const tags = this.tags;
      const aliases = this.aliases;
      if (
        this.firstHash === h &&
        (tags === undefined ? wantTag === 0 : (tags[0]! | 0) === wantTag) &&
        sameTypeListParts(lists[0]!, types) &&
        (aliases === undefined ? alias === undefined : sameAliasParts(aliases[0], alias))
      ) {
        values![0] = value;
        return;
      }
      slots = new Int32Array(16);
      this.slots = slots;
      this.mask = 7;
      this.growAt = 4;
      const fh = this.firstHash;
      const fp = ((fh ^ (fh >>> 15)) & 7) << 1;
      slots[fp] = fh;
      slots[fp + 1] = 1;
    }
    const mask = this.mask;
    const tags = this.tags;
    const aliases = this.aliases;
    let i = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const e1 = slots[p + 1]! | 0;
      if (e1 === 0) break;
      if ((slots[p]! | 0) === h) {
        const entry = (e1 - 1) | 0;
        if (
          (tags === undefined ? wantTag === 0 : (tags[entry]! | 0) === wantTag) &&
          sameTypeListParts(lists[entry]!, types) &&
          (aliases === undefined ? alias === undefined : sameAliasParts(aliases[entry], alias))
        ) {
          values![entry] = value;
          return;
        }
      }
      i = (i + 1) & mask;
    }
    const entry = lists.length;
    lists.push(types);
    values!.push(value);
    if (aliases !== undefined) aliases.push(alias);
    else if (alias !== undefined) {
      const created: (TypeAlias | undefined)[] = [];
      for (let k = 0; k < entry; k++) created.push(undefined);
      created.push(alias);
      this.aliases = created;
    }
    if (tags !== undefined) tags.push(wantTag);
    else if (wantTag !== 0) {
      const created: number[] = [];
      for (let k = 0; k < entry; k++) created.push(0);
      created.push(wantTag);
      this.tags = created;
    }
    const p = i << 1;
    slots[p] = h;
    slots[p + 1] = (entry + 1) | 0;
    if (lists.length > this.growAt) this.grow();
  }

  private grow(): void {
    const oldSlots = this.slots!;
    const oldLen = oldSlots.length;
    const newCap = oldLen;
    const slots = new Int32Array(newCap << 1);
    const mask = (newCap - 1) | 0;
    for (let j = 0; j < oldLen; j = (j + 2) | 0) {
      const e1 = oldSlots[j + 1]! | 0;
      if (e1 === 0) continue;
      const h = oldSlots[j]! | 0;
      let i = (h ^ (h >>> 15)) & mask;
      while ((slots[(i << 1) + 1]! | 0) !== 0) i = (i + 1) & mask;
      const p = i << 1;
      slots[p] = h;
      slots[p + 1] = e1;
    }
    this.slots = slots;
    this.mask = mask;
    this.growAt = newCap >> 1;
  }

  clear(): void {
    this.firstOneArg = undefined;
    this.firstOneVal = undefined;
    this.secondOneArg = undefined;
    this.secondOneVal = undefined;
    this.oneArg = undefined;
    this.firstTwoA = undefined;
    this.firstTwoB = undefined;
    this.firstTwoVal = undefined;
    this.twoKeys = undefined;
    this.twoVals = undefined;
    this.twoCount = 0;
    this.slots = undefined;
    this.mask = 0;
    this.growAt = 0;
    this.firstHash = 0;
    this.lists = undefined;
    this.values = undefined;
    this.aliases = undefined;
    this.tags = undefined;
  }
}

/**
 * One list for each sequence of types that a checker keeps (`Checker.typeLists`): references and
 * instantiation caches hold the same type arguments in many places, mostly lists of one or two types,
 * and share one list for them. A list must not change once it is in the table.
 */
export class TypeListTable {
  // Fast O(1) 2-level dense paged table indexed by Type.id (512 entries/page = 4KiB) for single-type lists.
  private readonly oneArgPages: ((Type[] | undefined)[] | undefined)[] = [];
  private oneArgOverflow: Map<Type, Type[]> | undefined = undefined;
  // Open-addressed Int32Array hash table: pairs of (hash, index + 1) per slot (0 = empty).
  private slots = new Int32Array(256);
  private mask = 127;
  private growAt = 64;
  private readonly lists: Type[][] = [];

  /** Fast intern for a 1-element list without computing a hash. */
  intern1(arg: Type, types: Type[], borrowed = false): Type[] {
    const id = arg.id | 0;
    if ((id >>> 0) < 1048576) {
      const pageIdx = id >>> 9;
      const slot = id & 511;
      const pages = this.oneArgPages;
      let page = pages[pageIdx];
      if (page !== undefined) {
        const existing = page[slot];
        if (existing !== undefined) return existing;
      } else {
        while (pages.length <= pageIdx) pages.push(undefined);
        page = new Array<Type[] | undefined>(512);
        pages[pageIdx] = page;
      }
      const owned = borrowed ? [arg] : types;
      page[slot] = owned;
      return owned;
    }
    let map = this.oneArgOverflow;
    if (map !== undefined) {
      const existing = map.get(arg);
      if (existing !== undefined) return existing;
    } else {
      this.oneArgOverflow = map = new Map<Type, Type[]>();
    }
    const owned = borrowed ? [arg] : types;
    map.set(arg, owned);
    return owned;
  }

  /** Fast intern for a 2-element list without scratch array allocation on hits. */
  intern2(hash: number, t0: Type, t1: Type): Type[] {
    const h = hash | 0;
    const slots = this.slots;
    const mask = this.mask;
    const i = (h ^ (h >>> 15)) & mask;
    const p = i << 1;
    const e1 = slots[p + 1]! | 0;
    if (e1 !== 0 && (slots[p]! | 0) === h) {
      const existing = this.lists[(e1 - 1) | 0]!;
      if (existing.length === 2 && existing[0] === t0 && existing[1] === t1) return existing;
    }
    return this.intern2Slow(h, t0, t1);
  }

  private intern2Slow(h: number, t0: Type, t1: Type): Type[] {
    const slots = this.slots;
    const mask = this.mask;
    const lists = this.lists;
    let i = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const e1 = slots[p + 1]! | 0;
      if (e1 === 0) break;
      if ((slots[p]! | 0) === h) {
        const existing = lists[(e1 - 1) | 0]!;
        if (existing.length === 2 && existing[0] === t0 && existing[1] === t1) return existing;
      }
      i = (i + 1) & mask;
    }
    const owned: Type[] = [t0, t1];
    const entry = lists.length;
    lists.push(owned);
    const p = i << 1;
    slots[p] = h;
    slots[p + 1] = (entry + 1) | 0;
    if (lists.length > this.growAt) this.grow();
    return owned;
  }

  /** A borrowed list is scratch space the caller will clear, even when it is empty. */
  intern(hash: number, types: Type[], borrowed = false): Type[] {
    const len = types.length;
    if (len === 0) return borrowed ? emptyTypes : types;
    if (len === 1) return this.intern1(types[0]!, types, borrowed);
    const h = hash | 0;
    const slots = this.slots;
    const mask = this.mask;
    const i = (h ^ (h >>> 15)) & mask;
    const p = i << 1;
    const e1 = slots[p + 1]! | 0;
    if (e1 !== 0 && (slots[p]! | 0) === h) {
      const existing = this.lists[(e1 - 1) | 0]!;
      if (
        existing === types ||
        (len === 2 && existing.length === 2 && existing[0] === types[0] && existing[1] === types[1]) ||
        (len === 3 &&
          existing.length === 3 &&
          existing[0] === types[0] &&
          existing[1] === types[1] &&
          existing[2] === types[2])
      )
        return existing;
    }
    return this.internSlow(h, types, borrowed);
  }

  private internSlow(h: number, types: Type[], borrowed: boolean): Type[] {
    const len = types.length;
    const slots = this.slots;
    const mask = this.mask;
    const lists = this.lists;
    const t0 = len === 2 ? types[0] : undefined;
    const t1 = len === 2 ? types[1] : undefined;
    let i = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const e1 = slots[p + 1]! | 0;
      if (e1 === 0) break;
      if ((slots[p]! | 0) === h) {
        const existing = lists[(e1 - 1) | 0]!;
        if (
          existing === types ||
          (len === 2
            ? existing.length === 2 && existing[0] === t0 && existing[1] === t1
            : sameTypeListParts(existing, types))
        )
          return existing;
      }
      i = (i + 1) & mask;
    }
    const owned = !borrowed
      ? types
      : len === 2
        ? [types[0]!, types[1]!]
        : types.slice();
    const entry = lists.length;
    lists.push(owned);
    const p = i << 1;
    slots[p] = h;
    slots[p + 1] = (entry + 1) | 0;
    if (lists.length > this.growAt) this.grow();
    return owned;
  }

  private grow(): void {
    const oldSlots = this.slots;
    const oldLen = oldSlots.length;
    const newCap = oldLen;
    const slots = new Int32Array(newCap << 1);
    const mask = (newCap - 1) | 0;
    for (let j = 0; j < oldLen; j = (j + 2) | 0) {
      const e1 = oldSlots[j + 1]! | 0;
      if (e1 === 0) continue;
      const h = oldSlots[j]! | 0;
      let i = (h ^ (h >>> 15)) & mask;
      while ((slots[(i << 1) + 1]! | 0) !== 0) i = (i + 1) & mask;
      const p = i << 1;
      slots[p] = h;
      slots[p + 1] = e1;
    }
    this.slots = slots;
    this.mask = mask;
    this.growAt = newCap >> 1;
  }
}

/**
 * The references to a generic class, interface or tuple type, by the hash of their type arguments
 * (`createTypeReference`). A single-entry cache keeps the reference inline; larger caches use an
 * open-addressed Int32Array hash table over dense `refs`.
 */
export class ReferenceCache {
  // Fast path for single-argument generic references (Array<T>, Promise<T>, Ref<T>, ...).
  private firstOneArg: Type | undefined = undefined;
  private firstOneRef: TypeReference | undefined = undefined;
  private secondOneArg: Type | undefined = undefined;
  private secondOneRef: TypeReference | undefined = undefined;
  private oneArg: Map<Type, TypeReference> | undefined = undefined;
  // Fast inline slot + direct (a.id, b.id) open-addressed table for 2-argument generic references.
  private firstTwoA: Type | undefined = undefined;
  private firstTwoB: Type | undefined = undefined;
  private firstTwoRef: TypeReference | undefined = undefined;
  private twoKeys: Int32Array | undefined = undefined;
  private twoVals: (TypeReference | undefined)[] | undefined = undefined;
  private twoCount = 0;
  private firstHash = 0;
  private first: TypeReference | undefined = undefined;
  private slots: Int32Array | undefined = undefined;
  private mask = 0;
  private growAt = 0;
  private refs: TypeReference[] | undefined = undefined;

  get1(arg: Type): TypeReference | undefined {
    if (this.firstOneArg === arg) return this.firstOneRef;
    if (this.secondOneArg === arg) return this.secondOneRef;
    const map = this.oneArg;
    return map !== undefined ? map.get(arg) : undefined;
  }

  add1(arg: Type, reference: TypeReference): void {
    if (this.firstOneArg === undefined) {
      this.firstOneArg = arg;
      this.firstOneRef = reference;
      return;
    }
    if (this.secondOneArg === undefined) {
      this.secondOneArg = arg;
      this.secondOneRef = reference;
      return;
    }
    let map = this.oneArg;
    if (map === undefined) this.oneArg = map = new Map<Type, TypeReference>();
    map.set(arg, reference);
  }

  get2(a: Type, b: Type): TypeReference | undefined {
    if (this.firstTwoA === a && this.firstTwoB === b) return this.firstTwoRef;
    const keys = this.twoKeys;
    return keys !== undefined ? this.get2Table(a.id | 0, b.id | 0, keys) : undefined;
  }

  private get2Table(aId: number, bId: number, keys: Int32Array): TypeReference | undefined {
    const vals = this.twoVals!;
    const mask = (vals.length - 1) | 0;
    let i = (Math.imul(aId, 0x9e3779b1) ^ Math.imul(bId, 0x85ebca6b)) | 0;
    i = (i ^ (i >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const k0 = keys[p]! | 0;
      if (k0 === aId && (keys[p + 1]! | 0) === bId) return vals[i];
      if (k0 === 0) return undefined;
      i = (i + 1) & mask;
    }
  }

  add2(_hash: number, a: Type, b: Type, reference: TypeReference): void {
    if (this.firstTwoA === undefined) {
      this.firstTwoA = a;
      this.firstTwoB = b;
      this.firstTwoRef = reference;
      return;
    }
    this.add2Table(a.id | 0, b.id | 0, reference);
  }

  private add2Table(aId: number, bId: number, reference: TypeReference): void {
    let keys = this.twoKeys;
    let vals = this.twoVals;
    if (keys === undefined) {
      keys = new Int32Array(16);
      vals = new Array<TypeReference | undefined>(8).fill(undefined);
      this.twoKeys = keys;
      this.twoVals = vals;
      this.twoCount = 0;
    } else if (this.twoCount >= (vals!.length >> 1)) {
      const oldCap = vals!.length;
      const newCap = oldCap << 1;
      const nKeys = new Int32Array(newCap << 1);
      const nVals = new Array<TypeReference | undefined>(newCap).fill(undefined);
      const nMask = (newCap - 1) | 0;
      for (let j = 0; j < oldCap; j = (j + 1) | 0) {
        const jp = j << 1;
        const oa = keys[jp]! | 0;
        if (oa === 0) continue;
        const ob = keys[jp + 1]! | 0;
        let ni = (Math.imul(oa, 0x9e3779b1) ^ Math.imul(ob, 0x85ebca6b)) | 0;
        ni = (ni ^ (ni >>> 15)) & nMask;
        while ((nKeys[ni << 1]! | 0) !== 0) ni = (ni + 1) & nMask;
        const np = ni << 1;
        nKeys[np] = oa;
        nKeys[np + 1] = ob;
        nVals[ni] = vals![j];
      }
      this.twoKeys = keys = nKeys;
      this.twoVals = vals = nVals;
    }
    const mask = (vals!.length - 1) | 0;
    let i = (Math.imul(aId, 0x9e3779b1) ^ Math.imul(bId, 0x85ebca6b)) | 0;
    i = (i ^ (i >>> 15)) & mask;
    while ((keys[i << 1]! | 0) !== 0) i = (i + 1) & mask;
    const p = i << 1;
    keys[p] = aId;
    keys[p + 1] = bId;
    vals![i] = reference;
    this.twoCount = (this.twoCount + 1) | 0;
  }

  get(hash: number, typeArguments: readonly Type[]): TypeReference | undefined {
    const len = typeArguments.length;
    if (len === 1) {
      const arg = typeArguments[0]!;
      if (this.firstOneArg === arg) return this.firstOneRef;
      if (this.secondOneArg === arg) return this.secondOneRef;
      const map = this.oneArg;
      return map !== undefined ? map.get(arg) : undefined;
    }
    if (len === 2) {
      const a = typeArguments[0]!;
      const b = typeArguments[1]!;
      if (this.firstTwoA === a && this.firstTwoB === b) return this.firstTwoRef;
      const keys = this.twoKeys;
      return keys !== undefined ? this.get2Table(a.id | 0, b.id | 0, keys) : undefined;
    }
    const h = hash | 0;
    const slots = this.slots;
    if (slots === undefined) {
      const first = this.first;
      if (first === undefined || this.firstHash !== h) return undefined;
      const args = first.resolvedTypeArguments!;
      if (args === typeArguments) return first;
      return this.getFirstSlow(typeArguments, first);
    }
    return this.getTable(h, typeArguments, slots);
  }

  private getFirstSlow(typeArguments: readonly Type[], first: TypeReference): TypeReference | undefined {
    return sameTypeListParts(first.resolvedTypeArguments!, typeArguments) ? first : undefined;
  }

  private getTable(h: number, typeArguments: readonly Type[], slots: Int32Array): TypeReference | undefined {
    h = h | 0;
    const refs = this.refs!;
    const mask = this.mask;
    let i = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      const e1 = slots[p + 1]! | 0;
      if (e1 === 0) return undefined;
      if ((slots[p]! | 0) === h) {
        const ref = refs[(e1 - 1) | 0]!;
        const args = ref.resolvedTypeArguments!;
        if (args === typeArguments || sameTypeListParts(args, typeArguments)) return ref;
      }
      i = (i + 1) & mask;
    }
  }

  /** Adds `reference`, whose type arguments `get` did not find. */
  add(hash: number, reference: TypeReference): void {
    const args = reference.resolvedTypeArguments!;
    if (args.length === 1) {
      this.add1(args[0]!, reference);
      return;
    }
    if (args.length === 2) {
      this.add2(hash, args[0]!, args[1]!, reference);
      return;
    }
    this.addTable(hash | 0, reference);
  }

  private addTable(h: number, reference: TypeReference): void {
    let slots = this.slots;
    if (slots === undefined) {
      const first = this.first;
      if (first === undefined) {
        this.firstHash = h;
        this.first = reference;
        return;
      }
      slots = new Int32Array(16);
      this.slots = slots;
      this.mask = 7;
      this.growAt = 4;
      this.refs = [first];
      const fh = this.firstHash;
      const fp = ((fh ^ (fh >>> 15)) & 7) << 1;
      slots[fp] = fh;
      slots[fp + 1] = 1;
      this.first = undefined;
    }
    const refs = this.refs!;
    const mask = this.mask;
    let i = (h ^ (h >>> 15)) & mask;
    while ((slots[(i << 1) + 1]! | 0) !== 0) i = (i + 1) & mask;
    const entry = refs.length;
    refs.push(reference);
    const p = i << 1;
    slots[p] = h;
    slots[p + 1] = (entry + 1) | 0;
    if (refs.length > this.growAt) this.grow();
  }

  private grow(): void {
    const oldSlots = this.slots!;
    const oldLen = oldSlots.length;
    const newCap = oldLen;
    const slots = new Int32Array(newCap << 1);
    const mask = (newCap - 1) | 0;
    for (let j = 0; j < oldLen; j = (j + 2) | 0) {
      const e1 = oldSlots[j + 1]! | 0;
      if (e1 === 0) continue;
      const h = oldSlots[j]! | 0;
      let i = (h ^ (h >>> 15)) & mask;
      while ((slots[(i << 1) + 1]! | 0) !== 0) i = (i + 1) & mask;
      const p = i << 1;
      slots[p] = h;
      slots[p + 1] = e1;
    }
    this.slots = slots;
    this.mask = mask;
    this.growAt = newCap >> 1;
  }
}

/**
 * Per-depth instantiation cache keyed by `type.id` with O(1) generation-stamped clearing.
 */
export class ActiveMapperCache {
  // Interleaved Int32Array: pairs of (gen, key) per slot -> single TypedArray load & single cache line.
  slots = new Int32Array(64);
  values: (Type | undefined)[] = [];
  mask = 31;
  private growAt = 16;
  gen = 1;
  size = 0;

  constructor() {
    const values = this.values;
    for (let i = 0; i < 32; i = (i + 1) | 0) values.push(undefined);
  }

  getCachedType(id: number): Type | undefined {
    const k = id | 0;
    const slots = this.slots;
    const mask = this.mask;
    const gen = this.gen;
    let i = (k ^ (k >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      if ((slots[p]! | 0) !== gen) return undefined;
      if ((slots[p + 1]! | 0) === k) return this.values[i];
      i = (i + 1) & mask;
    }
  }

  setCachedType(id: number, value: Type): void {
    const k = id | 0;
    if (this.size >= this.growAt) this.grow();
    const slots = this.slots;
    const mask = this.mask;
    const gen = this.gen;
    let i = (k ^ (k >>> 15)) & mask;
    for (;;) {
      const p = i << 1;
      if ((slots[p]! | 0) !== gen) {
        slots[p] = gen;
        slots[p + 1] = k;
        this.values[i] = value;
        this.size = (this.size + 1) | 0;
        return;
      }
      if ((slots[p + 1]! | 0) === k) {
        this.values[i] = value;
        return;
      }
      i = (i + 1) & mask;
    }
  }

  clearCachedTypes(): void {
    if (this.size === 0) return;
    this.size = 0;
    const next = (this.gen + 1) | 0;
    if (next <= 0) {
      this.slots.fill(0);
      this.gen = 1;
    } else {
      this.gen = next;
    }
  }

  private grow(): void {
    const oldSlots = this.slots;
    const oldVals = this.values;
    const oldCap = oldVals.length;
    const newCap = oldCap << 1;
    const slots = new Int32Array(newCap << 1);
    const values: (Type | undefined)[] = [];
    for (let j = 0; j < newCap; j = (j + 1) | 0) values.push(undefined);
    const mask = (newCap - 1) | 0;
    const gen = this.gen;
    for (let j = 0; j < oldCap; j = (j + 1) | 0) {
      const op = j << 1;
      if ((oldSlots[op]! | 0) !== gen) continue;
      const k = oldSlots[op + 1]! | 0;
      let i = (k ^ (k >>> 15)) & mask;
      while ((slots[i << 1]! | 0) === gen) i = (i + 1) & mask;
      const p = i << 1;
      slots[p] = gen;
      slots[p + 1] = k;
      values[i] = oldVals[j];
    }
    this.slots = slots;
    this.values = values;
    this.mask = mask;
    this.growAt = newCap >> 1;
  }
}

/**
 * Fields that few types set, kept out of line in `Type.extra`, which is created on the first write
 * of a value other than the field's default. A type then costs one slot for all of them. Each field
 * is read and written through an accessor of the type class it belongs to, which returns the
 * default while the type has no extra fields. Rare fields that hot paths read stay inline (the
 * alias, construct signatures): a native accessor returns an owned reference, which costs reference
 * counting on every read of a counted value.
 */
export class TypeExtra implements ProgramLifetime {
  // Type
  resolvedBaseConstraint: Type | undefined;
  // StructuredType
  objectTypeWithoutAbstractConstructSignatures: Type | undefined;
  constructSignatures: Signature[] | undefined;
  indexInfos: IndexInfo[] | undefined;
  // ObjectType
  instantiations: TypeListCache<Type> | undefined;
  // TypeReference
  node: Node | undefined;

  constructor() {
    this.resolvedBaseConstraint = undefined;
    this.objectTypeWithoutAbstractConstructSignatures = undefined;
    this.constructSignatures = undefined;
    this.indexInfos = undefined;
    this.instantiations = undefined;
    this.node = undefined;
  }
}

/** Rarely set fields of `UnionType`, kept separate so `TypeExtra` stays 64B (half of 128B). */
export class UnionExtra implements ProgramLifetime {
  resolvedReducedType: Type | undefined;
  regularType: Type | undefined;
  origin: Type | undefined;
  keyPropertyName: string;
  constituentMap: Map<Type, Type> | undefined;
  constituentIds: Int32Array | undefined;
  membershipTests: number;

  constructor() {
    this.resolvedReducedType = undefined;
    this.regularType = undefined;
    this.origin = undefined;
    this.keyPropertyName = '';
    this.constituentMap = undefined;
    this.constituentIds = undefined;
    this.membershipTests = 0;
  }
}

function unionExtra(t: UnionType): UnionExtra {
  let extra = t.unionExtra;
  if (extra === undefined) {
    extra = new UnionExtra();
    t.unionExtra = extra;
  }
  return extra;
}

/** The extra fields of `t`, created if it has none yet. */
export function typeExtra(t: Type): TypeExtra {
  let extra = t.extra;
  if (extra === undefined) {
    extra = new TypeExtra();
    t.extra = extra;
  }
  return extra;
}

/**
 * The base of every type. Narrow by `flags` (and `objectFlags` for object types), then cast to
 * the subclass, as tsgo does with `AsUnionType()` etc.
 */
/**
 * `TSC_TS_SIDE_STATE=1` (a test of the side tables): every type and signature keeps its lazily
 * computed state in the checker's side tables (`ObjectFlags.SideState`, `SignatureFlags.SideState`).
 */
export const sideStateForAll: boolean = process.env.TSC_TS_SIDE_STATE === '1';

/** `symbol`, with its id assigned (`getSymbolId`): every symbol tsc-ts's public API hands out has one. */
function withId(symbol: Symbol | undefined): Symbol | undefined {
  if (symbol !== undefined) getSymbolId(symbol);
  return symbol;
}

/**
 * What the methods of types that tsc-ts's public API calls need from the checker that created the type
 * (`InterfaceType.checking`, `ConditionalType.checking`); the Checker implements it.
 */
export interface TypeChecking {
  baseTypesOf(t: InterfaceType): readonly Type[];
  trueTypeOf(t: ConditionalType): Type;
  falseTypeOf(t: ConditionalType): Type;
}

export const enum TypeExtraFlags {
  None = 0,
  IsWeakTypeComputed = 1 << 0,
  IsWeakType = 1 << 1,
}

export class Type implements ProgramLifetime {
  flags: TypeFlags;
  objectFlags: ObjectFlags;
  readonly id: number;
  /** Extra memoized flags (packs into the 4-byte padding after `id` on 64-bit targets). */
  extraFlags: number;
  symbol: Symbol | undefined;
  alias: TypeAlias | undefined;
  /** Rarely set fields; undefined while all of them have their defaults. */
  extra: TypeExtra | undefined;

  constructor(flags: TypeFlags, objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    this.flags = flags;
    this.objectFlags = sideStateForAll ? objectFlags | ObjectFlags.SideState : objectFlags;
    this.id = id | 0;
    this.extraFlags = 0;
    this.symbol = symbol;
    this.alias = undefined;
    this.extra = undefined;
  }

  /** For types with a computed base constraint (type variables, structured types, …). */
  get resolvedBaseConstraint(): Type | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.resolvedBaseConstraint : undefined;
  }

  set resolvedBaseConstraint(t: Type | undefined) {
    if (t !== undefined || this.extra !== undefined) typeExtra(this).resolvedBaseConstraint = t;
  }

  // TypeScript 7's API (tsc-ts/api): the parts of a type, undefined or empty where its kind has none.

  getSymbol(): Symbol | undefined {
    return withId(this.symbol);
  }

  getAliasSymbol(): Symbol | undefined {
    return withId(this.alias?.symbol);
  }

  getAliasTypeArguments(): readonly Type[] {
    const alias = this.alias;
    return alias === undefined ? emptyTypes : alias.typeArguments.slice();
  }

  /** The target of a type reference, index type or string mapping type. */
  getTarget(): Type | undefined {
    if ((this.flags & TypeFlags.Index) !== 0) return (this as unknown as IndexType).target;
    if ((this.flags & TypeFlags.StringMapping) !== 0) return (this as unknown as StringMappingType).target;
    if (this.isTypeReference()) return (this as unknown as TypeReference).target;
    return undefined;
  }

  /** The members of a union or intersection type, or the types of a template literal type. */
  getTypes(): readonly Type[] {
    if ((this.flags & TypeFlags.TemplateLiteral) !== 0) return (this as unknown as TemplateLiteralType).types.slice();
    if ((this.flags & TypeFlags.UnionOrIntersection) !== 0)
      return (this as unknown as UnionOrIntersectionType).types.slice();
    return emptyTypes;
  }

  getFreshType(): Type | undefined {
    return this instanceof LiteralType ? this.freshType : undefined;
  }

  getRegularType(): Type | undefined {
    return this instanceof LiteralType ? this.regularType : undefined;
  }

  getObjectType(): Type | undefined {
    return (this.flags & TypeFlags.IndexedAccess) !== 0 ? (this as unknown as IndexedAccessType).objectType : undefined;
  }

  getIndexType(): Type | undefined {
    return (this.flags & TypeFlags.IndexedAccess) !== 0 ? (this as unknown as IndexedAccessType).indexType : undefined;
  }

  getCheckType(): Type | undefined {
    return (this.flags & TypeFlags.Conditional) !== 0 ? (this as unknown as ConditionalType).checkType : undefined;
  }

  getExtendsType(): Type | undefined {
    return (this.flags & TypeFlags.Conditional) !== 0 ? (this as unknown as ConditionalType).extendsType : undefined;
  }

  getTrueType(): Type | undefined {
    if ((this.flags & TypeFlags.Conditional) === 0) return undefined;
    const conditional = this as unknown as ConditionalType;
    return conditional.checking?.trueTypeOf(conditional);
  }

  getFalseType(): Type | undefined {
    if ((this.flags & TypeFlags.Conditional) === 0) return undefined;
    const conditional = this as unknown as ConditionalType;
    return conditional.checking?.falseTypeOf(conditional);
  }

  /** The base type of a substitution type. */
  getBaseType(): Type | undefined {
    return (this.flags & TypeFlags.Substitution) !== 0 ? (this as unknown as SubstitutionType).baseType : undefined;
  }

  /** The constraint of a substitution type. */
  getConstraint(): Type | undefined {
    return (this.flags & TypeFlags.Substitution) !== 0 ? (this as unknown as SubstitutionType).constraint : undefined;
  }

  /** The type parameters of a class or interface type, outer and local, without its `this` type. */
  getTypeParameters(): readonly Type[] {
    return this.isClassOrInterface() ? (this as unknown as InterfaceType).typeParameters() : emptyTypes;
  }

  getOuterTypeParameters(): readonly Type[] {
    return this.isClassOrInterface() ? (this as unknown as InterfaceType).outerTypeParameters() : emptyTypes;
  }

  getLocalTypeParameters(): readonly Type[] {
    return this.isClassOrInterface() ? (this as unknown as InterfaceType).localTypeParameters() : emptyTypes;
  }

  /** The base types of a class or interface type, or undefined for any other type. */
  getBaseTypes(): readonly Type[] | undefined {
    if (!this.isClassOrInterface()) return undefined;
    const declared = this as unknown as InterfaceType;
    return declared.checking === undefined ? emptyTypes : declared.checking.baseTypesOf(declared).slice();
  }

  isClassOrInterface(): boolean {
    return (this.flags & TypeFlags.Object) !== 0 && (this.objectFlags & ObjectFlags.ClassOrInterface) !== 0;
  }

  isUnionType(): boolean {
    return (this.flags & TypeFlags.Union) !== 0;
  }

  isIntersectionType(): boolean {
    return (this.flags & TypeFlags.Intersection) !== 0;
  }

  isObjectType(): boolean {
    return (this.flags & TypeFlags.Object) !== 0;
  }

  isIntrinsicType(): boolean {
    return (this.flags & TypeFlags.Intrinsic) !== 0;
  }

  /** Whether this is the error type: an intrinsic type named `error`. */
  isErrorType(): boolean {
    return this instanceof IntrinsicType && this.intrinsicName === 'error';
  }

  isLiteralType(): boolean {
    return (this.flags & TypeFlags.Literal) !== 0;
  }

  isStringLiteralType(): boolean {
    return (this.flags & TypeFlags.StringLiteral) !== 0;
  }

  isNumberLiteralType(): boolean {
    return (this.flags & TypeFlags.NumberLiteral) !== 0;
  }

  isBigIntLiteralType(): boolean {
    return (this.flags & TypeFlags.BigIntLiteral) !== 0;
  }

  isBooleanLiteralType(): boolean {
    return (this.flags & TypeFlags.BooleanLiteral) !== 0;
  }

  isTypeReference(): boolean {
    return (this.flags & TypeFlags.Object) !== 0 && (this.objectFlags & ObjectFlags.Reference) !== 0;
  }

  isTupleType(): boolean {
    return (this.flags & TypeFlags.Object) !== 0 && (this.objectFlags & ObjectFlags.Tuple) !== 0;
  }

  isIndexType(): boolean {
    return (this.flags & TypeFlags.Index) !== 0;
  }

  isIndexedAccessType(): boolean {
    return (this.flags & TypeFlags.IndexedAccess) !== 0;
  }

  isConditionalType(): boolean {
    return (this.flags & TypeFlags.Conditional) !== 0;
  }

  isSubstitutionType(): boolean {
    return (this.flags & TypeFlags.Substitution) !== 0;
  }

  isTemplateLiteralType(): boolean {
    return (this.flags & TypeFlags.TemplateLiteral) !== 0;
  }

  isStringMappingType(): boolean {
    return (this.flags & TypeFlags.StringMapping) !== 0;
  }

  isTypeParameter(): boolean {
    return (this.flags & TypeFlags.TypeParameter) !== 0;
  }
}

export class IntrinsicType extends Type {
  readonly intrinsicName: string;

  constructor(flags: TypeFlags, objectFlags: ObjectFlags, id: number, intrinsicName: string) {
    super(flags, objectFlags, id, undefined);
    this.intrinsicName = intrinsicName;
  }
}

/**
 * A literal or enum member type. `value` is the string of string literals, the number of number
 * literals, `true`/`false` for booleans, the decimal digits (with a leading `-`) of bigints, and
 * unset for computed enum members.
 */
export class LiteralType extends Type {
  readonly stringValue: string;
  readonly numberValue: number;
  /** Created on first use, except for `true` and `false`. */
  freshType: LiteralType | undefined;
  regularType: LiteralType;

  constructor(flags: TypeFlags, id: number, symbol: Symbol | undefined, stringValue: string, numberValue: number) {
    super(flags, ObjectFlags.None, id, symbol);
    this.stringValue = stringValue;
    this.numberValue = numberValue;
    this.freshType = undefined;
    this.regularType = this;
  }

  /** The value, as TypeScript 7's API gives it: a string, number, bigint or boolean. */
  get value(): string | number | bigint | boolean {
    if ((this.flags & TypeFlags.StringLiteral) !== 0) return this.stringValue;
    if ((this.flags & TypeFlags.BigIntLiteral) !== 0) return BigInt(this.stringValue);
    if ((this.flags & TypeFlags.BooleanLiteral) !== 0) return this.stringValue === 'true';
    return this.numberValue;
  }
}

export class UniqueESSymbolType extends Type {
  readonly name: string;

  constructor(id: number, symbol: Symbol, name: string) {
    super(TypeFlags.UniqueESSymbol, ObjectFlags.None, id, symbol);
    this.name = name;
  }
}

/**
 * The members table of a type, built when `members` is read (checker-members.ts): of an instantiated
 * type whose member symbols are instantiated on demand (`PendingInstantiatedMembers`), where reading
 * `properties` builds the properties too, as tsgo builds them when it resolves the members, and
 * lookups by name instantiate only the member asked for; or of a type whose members are all
 * properties (`PropertyMembers`), where lookups by name read the properties.
 */
export abstract class PendingMembers {
  /**
   * Set when `properties` is built and the members table is not (`PropertyMembers`): the type's
   * properties, which lookups by name then read.
   */
  materializedProperties: Symbol[] | undefined = undefined;

  /**
   * Sets `t.propertiesValue`. Where lookups can read the properties, it replaces `t.pendingMembers`
   * with a `PropertyMembers`; otherwise it sets `t.membersValue` too and clears `t.pendingMembers`.
   */
  abstract materialize(t: StructuredType): void;

  /** Sets `t.membersValue` and `t.propertiesValue` and clears `t.pendingMembers`. */
  abstract materializeTable(t: StructuredType): void;

  /** `members.get(name)` of the table tsgo would have built by now. */
  abstract get(name: string): Symbol | undefined;

  /**
   * Existence test without instantiating a member (`1` value member exists, `0` absent, `-1` unknown).
   * Only used in `--fast` mode where skipping member symbol creation is allowed.
   */
  has(_name: string): number {
    return -1;
  }

  /** Whether this pending table has any properties (`1` yes, `0` no, `-1` unknown without materializing). */
  hasOwnProperties(): number {
    return -1;
  }

  /** Whether all properties of this pending table are optional (`1` yes, `0` no, `-1` unknown without materializing). */
  ownPropertiesAreOptional(): number {
    return -1;
  }
}

/**
 * The property names of instantiated types whose members tables are built on demand, shared by the
 * instantiations of one source that have the same names in the same order: most instantiations of
 * a class or interface have the members of their source and of the same bases.
 */
export class MemberNames {
  /** The names of the properties, in order. */
  readonly names: string[];
  /** The index of each name in `names`. */
  readonly positions: Map<string, number>;
  /** The indexes in `names` of the members table's names, in table order. */
  readonly tableOrder: number[];

  constructor(names: string[], positions: Map<string, number>, tableOrder: number[]) {
    this.names = names;
    this.positions = positions;
    this.tableOrder = tableOrder;
  }
}

/**
 * The properties of the instantiations of one source without base types, as `getNamedMembers` orders them
 * for `container`: the source positions of the named members in that order, and their names
 * (`PropertyMembers`). The other members are skipped, so the named members are all of an instantiation's table.
 */
export class NamedMemberOrder {
  readonly container: Symbol | undefined;
  readonly positions: number[];
  readonly names: MemberNames;
  /** The source symbols in `positions` order, shared by all lazy instantiations. */
  readonly declaredProperties: Symbol[];

  constructor(container: Symbol | undefined, positions: number[], names: MemberNames, declaredProperties: Symbol[]) {
    this.container = container;
    this.positions = positions;
    this.names = names;
    this.declaredProperties = declaredProperties;
  }
}

/**
 * What the pending instantiations of a declared members table share whatever their mapper: the members in
 * table order, which of them are named (the others are skipped), and the members whose resolved type keeps
 * them under any instantiation (`keepsSymbolTypeUnderInstantiation`), found so far.
 */
export class DeclaredMemberPlan {
  readonly table: SymbolTable;
  /**
   * Whether instantiations build the table eagerly: tsgo's table wouldn't be keyed by symbol names, or an
   * own member could be replaced by an inherited one. The other fields are then incomplete.
   */
  readonly eager: boolean;
  readonly members: Symbol[];
  /** 1 for a named member, 0 for a skipped one, by position. */
  readonly named: number[];
  /** Bits by position: the member's type keeps it under instantiation. Set when found, never cleared. */
  readonly keptByType: number[];
  readonly hasOwnMembers: boolean;
  readonly hasRequiredOwnMembers: boolean;
  /** Packed 2-bit MemberState words for `!mapsThisOnly` mappers; never mutated once shared with a pending table. */
  normalStates: Int32Array | undefined = undefined;
  /** Member positions whose `keepsSymbolTypeUnderInstantiation` is not yet settled for `!mapsThisOnly`. */
  normalPending: number[] | undefined = undefined;
  /** Packed 2-bit MemberState words for `mapsThisOnly` mappers; never mutated once shared with a pending table. */
  thisOnlyStates: Int32Array | undefined = undefined;
  /** Member positions whose `keepsSymbolTypeUnderInstantiation` is not yet settled for `mapsThisOnly`. */
  thisOnlyPending: number[] | undefined = undefined;

  constructor(
    table: SymbolTable,
    eager: boolean,
    members: Symbol[],
    named: number[],
    hasOwnMembers: boolean,
    hasRequiredOwnMembers: boolean,
  ) {
    this.table = table;
    this.eager = eager;
    this.members = members;
    this.named = named;
    this.keptByType = [];
    for (let i = 0; i < members.length; i += 32) this.keptByType.push(0);
    this.hasOwnMembers = hasOwnMembers;
    this.hasRequiredOwnMembers = hasRequiredOwnMembers;
  }
}

/** A type with members: object types, unions and intersections. */
export class StructuredType extends Type {
  membersValue: SymbolTable | undefined;
  propertiesValue: Symbol[];
  /** Set while the member symbols of an instantiated type are not instantiated yet. */
  pendingMembers: PendingMembers | undefined;
  callSignatures: Signature[];

  constructor(flags: TypeFlags, objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(flags, objectFlags, id, symbol);
    this.membersValue = undefined;
    this.propertiesValue = emptySymbols;
    this.pendingMembers = undefined;
    this.callSignatures = emptySignatures;
  }

  get constructSignatures(): Signature[] {
    const extra = this.extra;
    return extra !== undefined && extra.constructSignatures !== undefined ? extra.constructSignatures : emptySignatures;
  }

  set constructSignatures(sigs: Signature[]) {
    if (sigs.length !== 0) typeExtra(this).constructSignatures = sigs;
    else if (this.extra !== undefined) this.extra.constructSignatures = undefined;
  }

  get indexInfos(): IndexInfo[] {
    const extra = this.extra;
    return extra !== undefined && extra.indexInfos !== undefined ? extra.indexInfos : emptyIndexInfos;
  }

  set indexInfos(infos: IndexInfo[]) {
    if (infos.length !== 0) typeExtra(this).indexInfos = infos;
    else if (this.extra !== undefined) this.extra.indexInfos = undefined;
  }

  get objectTypeWithoutAbstractConstructSignatures(): Type | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.objectTypeWithoutAbstractConstructSignatures : undefined;
  }

  set objectTypeWithoutAbstractConstructSignatures(t: Type | undefined) {
    if (t !== undefined || this.extra !== undefined) typeExtra(this).objectTypeWithoutAbstractConstructSignatures = t;
  }

  get members(): SymbolTable | undefined {
    const pending = this.pendingMembers;
    if (pending !== undefined) pending.materializeTable(this);
    return this.membersValue;
  }

  set members(members: SymbolTable | undefined) {
    this.membersValue = members;
  }

  get properties(): Symbol[] {
    const pending = this.pendingMembers;
    if (pending !== undefined && pending.materializedProperties === undefined) pending.materialize(this);
    return this.propertiesValue;
  }

  set properties(properties: Symbol[]) {
    this.propertiesValue = properties;
  }
}

export class ObjectType extends StructuredType {
  /** The generic type this one instantiates. */
  target: Type | undefined;
  mapper: TypeMapper | undefined;

  constructor(objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(TypeFlags.Object, objectFlags, id, symbol);
    this.target = undefined;
    this.mapper = undefined;
  }

  get instantiations(): TypeListCache<Type> | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.instantiations : undefined;
  }

  set instantiations(instantiations: TypeListCache<Type> | undefined) {
    if (instantiations !== undefined || this.extra !== undefined) typeExtra(this).instantiations = instantiations;
  }
}

/** An instantiation of a generic class, interface or tuple type. */
export class TypeReference extends ObjectType {
  resolvedTypeArguments: Type[] | undefined;

  constructor(objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(objectFlags, id, symbol);
    this.resolvedTypeArguments = undefined;
  }

  /** The type node of a deferred reference, else undefined. */
  get node(): Node | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.node : undefined;
  }

  set node(node: Node | undefined) {
    if (node !== undefined || this.extra !== undefined) typeExtra(this).node = node;
  }
}

/** A class or interface; when generic, also the reference to itself instantiated with its own type parameters. */
export class InterfaceType extends TypeReference {
  /** Outer, then local type parameters, then the `this` type. */
  allTypeParameters: Type[];
  outerTypeParameterCount: number;
  thisType: Type | undefined;
  baseTypesResolved: boolean;
  declaredMembersResolved: boolean;
  resolvedBaseConstructorType: Type | undefined;
  resolvedBaseTypes: Type[];
  declaredMembers: SymbolTable | undefined;
  declaredCallSignatures: Signature[];
  declaredConstructSignatures: Signature[];
  declaredIndexInfos: IndexInfo[];
  /** Positions of the declared members by name, for lazily instantiated members of instantiations. */
  declaredMemberPositions: Map<string, number> | undefined;
  /** The property order of instantiations (`NamedMemberOrder`); null where it can't be cached. */
  namedMemberOrder: NamedMemberOrder | null | undefined;
  /** What pending instantiations of the declared members share (`DeclaredMemberPlan`). */
  declaredMemberPlan: DeclaredMemberPlan | undefined;
  /** `--fast` L10: cached single-base `lazyPropertiesInOrder` result shared across instantiations. */
  lastLazyBaseProps: Symbol[] | undefined;
  lastLazyContainer: Symbol | undefined;
  lastLazyOrderedProps: Symbol[] | undefined;
  /** The property names of the last instantiation whose members table is built on demand. */
  lastMemberNames: MemberNames | undefined;
  /** The references to a generic class, interface or tuple type, by their type arguments. */
  references: ReferenceCache | undefined;
  /** The checker that created the type, for `getBaseTypes()`. */
  checking: TypeChecking | undefined;

  constructor(objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(objectFlags, id, symbol);
    this.references = undefined;
    this.checking = undefined;
    this.declaredMemberPositions = undefined;
    this.namedMemberOrder = undefined;
    this.declaredMemberPlan = undefined;
    this.lastLazyBaseProps = undefined;
    this.lastLazyContainer = undefined;
    this.lastLazyOrderedProps = undefined;
    this.lastMemberNames = undefined;
    this.allTypeParameters = emptyTypes;
    this.outerTypeParameterCount = 0;
    this.thisType = undefined;
    this.baseTypesResolved = false;
    this.declaredMembersResolved = false;
    this.resolvedBaseConstructorType = undefined;
    this.resolvedBaseTypes = emptyTypes;
    this.declaredMembers = undefined;
    this.declaredCallSignatures = emptySignatures;
    this.declaredConstructSignatures = emptySignatures;
    this.declaredIndexInfos = emptyIndexInfos;
  }

  outerTypeParameters(): Type[] {
    return this.allTypeParameters.length === 0
      ? emptyTypes
      : this.allTypeParameters.slice(0, this.outerTypeParameterCount);
  }

  localTypeParameters(): Type[] {
    const all = this.allTypeParameters;
    return all.length === 0 ? emptyTypes : all.slice(this.outerTypeParameterCount, all.length - 1);
  }

  typeParameters(): Type[] {
    const all = this.allTypeParameters;
    return all.length === 0 ? emptyTypes : all.slice(0, all.length - 1);
  }

  /** `typeParameters().length`, without copying them. */
  typeParameterCount(): number {
    const count = this.allTypeParameters.length;
    return count === 0 ? 0 : count - 1;
  }
}

export class TupleElementInfo {
  readonly flags: ElementFlags;
  /** A NamedTupleMember or ParameterDeclaration, if labeled. */
  readonly labeledDeclaration: Node | undefined;

  constructor(flags: ElementFlags, labeledDeclaration: Node | undefined) {
    this.flags = flags;
    this.labeledDeclaration = labeledDeclaration;
  }
}

export class TupleType extends InterfaceType {
  elementInfos: TupleElementInfo[];
  /** Required or variadic elements. */
  minLength: number;
  /** Leading required or optional elements. */
  fixedLength: number;
  combinedFlags: ElementFlags;
  readonly: boolean;

  constructor(objectFlags: ObjectFlags, id: number) {
    super(objectFlags, id, undefined);
    this.elementInfos = [];
    this.minLength = 0;
    this.fixedLength = 0;
    this.combinedFlags = ElementFlags.None;
    this.readonly = false;
  }

  /** The flags of each element (TypeScript 7's API). */
  get elementFlags(): ElementFlags[] {
    return this.elementInfos.map((info) => info.flags);
  }
}

export class InstantiationExpressionType extends ObjectType {
  node: Node | undefined;

  constructor(objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(objectFlags, id, symbol);
    this.node = undefined;
  }
}

export class MappedType extends ObjectType {
  declaration: Node | undefined;
  typeParameter: Type | undefined;
  constraintType: Type | undefined;
  nameType: Type | undefined;
  templateType: Type | undefined;
  modifiersType: Type | undefined;
  resolvedApparentType: Type | undefined;
  containsError: boolean;

  constructor(objectFlags: ObjectFlags, id: number, symbol: Symbol | undefined) {
    super(objectFlags, id, symbol);
    this.declaration = undefined;
    this.typeParameter = undefined;
    this.constraintType = undefined;
    this.nameType = undefined;
    this.templateType = undefined;
    this.modifiersType = undefined;
    this.resolvedApparentType = undefined;
    this.containsError = false;
  }
}

export class ReverseMappedType extends ObjectType {
  source: Type | undefined;
  mappedType: Type | undefined;
  constraintType: Type | undefined;

  constructor(objectFlags: ObjectFlags, id: number) {
    super(objectFlags, id, undefined);
    this.source = undefined;
    this.mappedType = undefined;
    this.constraintType = undefined;
  }
}

export class EvolvingArrayType extends ObjectType {
  elementType: Type | undefined;
  finalArrayType: Type | undefined;

  constructor(objectFlags: ObjectFlags, id: number) {
    super(objectFlags, id, undefined);
    this.elementType = undefined;
    this.finalArrayType = undefined;
  }
}

/**
 * A union or intersection. Few have their members resolved or their properties cached, so those
 * live in `membersOf` (`UnionOrIntersectionMembers`), which is created when they are first written.
 */
export class UnionOrIntersectionType extends Type {
  readonly types: Type[];
  membersOf: UnionOrIntersectionMembers | undefined;

  constructor(flags: TypeFlags, objectFlags: ObjectFlags, id: number, types: Type[]) {
    super(flags, objectFlags, id, undefined);
    this.types = types;
    this.membersOf = undefined;
  }
}

/**
 * The resolved members of a union or intersection (`membersHolder`) and the caches of its
 * properties, created on first use.
 */
export class UnionOrIntersectionMembers extends StructuredType {
  propertyCache: SymbolTable | undefined;
  propertyCacheWithoutFunctionPropertyAugment: SymbolTable | undefined;
  resolvedProperties: Symbol[] | undefined;

  constructor(flags: TypeFlags, id: number) {
    super(flags, ObjectFlags.None, id, undefined);
    this.propertyCache = undefined;
    this.propertyCacheWithoutFunctionPropertyAugment = undefined;
    this.resolvedProperties = undefined;
  }
}

/** The members holder of a union or intersection, created if it has none yet. */
export function unionOrIntersectionMembers(t: UnionOrIntersectionType): UnionOrIntersectionMembers {
  let members = t.membersOf;
  if (members === undefined) {
    members = new UnionOrIntersectionMembers(t.flags, t.id);
    t.membersOf = members;
  }
  return members;
}

/** A union; all of its own fields are rarely set and live in `unionExtra`. */
export class UnionType extends UnionOrIntersectionType {
  unionExtra: UnionExtra | undefined;

  constructor(objectFlags: ObjectFlags, id: number, types: Type[]) {
    super(TypeFlags.Union, objectFlags, id, types);
    this.unionExtra = undefined;
  }

  get resolvedReducedType(): Type | undefined {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.resolvedReducedType : undefined;
  }

  set resolvedReducedType(t: Type | undefined) {
    if (t !== undefined || this.unionExtra !== undefined) unionExtra(this).resolvedReducedType = t;
  }

  get regularType(): Type | undefined {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.regularType : undefined;
  }

  set regularType(t: Type | undefined) {
    if (t !== undefined || this.unionExtra !== undefined) unionExtra(this).regularType = t;
  }

  /** The denormalized union, intersection or index type the union came from. */
  get origin(): Type | undefined {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.origin : undefined;
  }

  set origin(t: Type | undefined) {
    if (t !== undefined || this.unionExtra !== undefined) unionExtra(this).origin = t;
  }

  /** A property with a unique unit type in every object of the union; '' if not computed, '\0' if none. */
  get keyPropertyName(): string {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.keyPropertyName : '';
  }

  set keyPropertyName(name: string) {
    if (name !== '' || this.unionExtra !== undefined) unionExtra(this).keyPropertyName = name;
  }

  get constituentMap(): Map<Type, Type> | undefined {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.constituentMap : undefined;
  }

  set constituentMap(map: Map<Type, Type> | undefined) {
    if (map !== undefined || this.unionExtra !== undefined) unionExtra(this).constituentMap = map;
  }

  /**
   * A hash table of the ids of a large union's constituents, for membership tests; created on the
   * second test (`constituentTable`). About eight bytes a constituent, where a set of them took
   * about five times that.
   */
  get constituentIds(): Int32Array | undefined {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.constituentIds : undefined;
  }

  set constituentIds(ids: Int32Array | undefined) {
    if (ids !== undefined || this.unionExtra !== undefined) unionExtra(this).constituentIds = ids;
  }

  get membershipTests(): number {
    const extra = this.unionExtra;
    return extra !== undefined ? extra.membershipTests : 0;
  }

  set membershipTests(tests: number) {
    if (tests !== 0 || this.unionExtra !== undefined) unionExtra(this).membershipTests = tests;
  }
}

export class IntersectionType extends UnionOrIntersectionType {
  resolvedApparentType: Type | undefined;
  uniqueLiteralFilledInstantiation: Type | undefined;

  constructor(objectFlags: ObjectFlags, id: number, types: Type[]) {
    super(TypeFlags.Intersection, objectFlags, id, types);
    this.resolvedApparentType = undefined;
    this.uniqueLiteralFilledInstantiation = undefined;
  }
}

export class TypeParameter extends Type {
  constraint: Type | undefined;
  target: Type | undefined;
  mapper: TypeMapper | undefined;
  resolvedDefaultType: Type | undefined;
  /** The distributed form of this type parameter, made on first use. */
  distributedType: TypeParameter | undefined;

  constructor(id: number, symbol: Symbol | undefined) {
    super(TypeFlags.TypeParameter, ObjectFlags.None, id, symbol);
    this.constraint = undefined;
    this.target = undefined;
    this.mapper = undefined;
    this.resolvedDefaultType = undefined;
    this.distributedType = undefined;
  }

  get isThisType(): boolean {
    return (this.objectFlags & ObjectFlags.IsThisType) !== 0;
  }

  set isThisType(v: boolean) {
    if (v) this.objectFlags |= ObjectFlags.IsThisType;
    else this.objectFlags &= ~ObjectFlags.IsThisType;
  }

  /**
   * A type parameter as referenced inside a distributive conditional type on it, which stands for each
   * constituent in turn; its constraint is the type parameter it was made from (`getDistributedTypeParameter`).
   */
  get isDistributed(): boolean {
    return (this.objectFlags & ObjectFlags.IsDistributed) !== 0;
  }

  set isDistributed(v: boolean) {
    if (v) this.objectFlags |= ObjectFlags.IsDistributed;
    else this.objectFlags &= ~ObjectFlags.IsDistributed;
  }
}

/** Whether `t` is the distributed form of a type parameter. */
export function isDistributedTypeParameter(t: Type): boolean {
  return (t.flags & TypeFlags.TypeParameter) !== 0 && (t.objectFlags & ObjectFlags.IsDistributed) !== 0;
}

/** The type parameter a distributed type parameter was made from; other types as they are. */
export function getNonDistributedTypeParameter(t: Type): Type {
  return (t.flags & TypeFlags.TypeParameter) !== 0 && (t.objectFlags & ObjectFlags.IsDistributed) !== 0
    ? (t as TypeParameter).constraint!
    : t;
}

/** What `mapper` maps `t` to, a distributed type parameter as the type parameter it was made from. */
export function getMappedType(t: Type, mapper: TypeMapper): Type {
  const k =
    (t.flags & TypeFlags.TypeParameter) !== 0 && (t.objectFlags & ObjectFlags.IsDistributed) !== 0
      ? (t as TypeParameter).constraint!
      : t;
  const mk = mapper.mapperKind | 0;
  if (mk === TypeMapperKind.Simple) {
    const sm = mapper as SimpleTypeMapper;
    return k === sm.source ? sm.target : k;
  }
  if (mk === TypeMapperKind.Prepend || mk === TypeMapperKind.ImpurePrepend) {
    const pm = mapper as PrependTypeMapper;
    if (k === pm.source) {
      const target = pm.target;
      if ((target.flags & TypeFlags.TypeParameter) === 0) return target;
      return getMappedTypeSlow(target, pm.next, pm.next.mapperKind);
    }
    const next = pm.next;
    const nmk = next.mapperKind | 0;
    if (nmk === TypeMapperKind.Simple) {
      const sm = next as SimpleTypeMapper;
      return k === sm.source ? sm.target : k;
    }
    return getMappedTypeSlow(k, next, nmk);
  }
  if (mk === TypeMapperKind.Array) {
    const am = mapper as ArrayTypeMapper;
    const sources = am.sources;
    const len = sources.length;
    if (len === 2) return k === sources[0] ? am.targets[0]! : k === sources[1] ? am.targets[1]! : k;
    if (len === 3)
      return k === sources[0] ? am.targets[0]! : k === sources[1] ? am.targets[1]! : k === sources[2] ? am.targets[2]! : k;
    return getMappedTypeSlow(k, mapper, mk);
  }
  if (mk === TypeMapperKind.ThisArgument) {
    const tm = mapper as ThisArgumentTypeMapper;
    const sources = tm.sources;
    const len = sources.length;
    if (len === 2) return k === sources[0] ? tm.targets[0]! : k === sources[1] ? tm.thisTarget : k;
    if (len === 3)
      return k === sources[0]
        ? tm.targets[0]!
        : k === sources[1]
          ? tm.targets[1]!
          : k === sources[2]
            ? tm.thisTarget
            : k;
    return tm.map(k);
  }
  return getMappedTypeSlow(k, mapper, mk);
}

/** Devirtualized equivalent of `mapper.mapsThisOnly()`. */
export function mapperMapsThisOnly(mapper: TypeMapper): boolean {
  const mk = mapper.mapperKind | 0;
  if (mk === TypeMapperKind.Simple) return isThisTypeParameter((mapper as SimpleTypeMapper).source);
  if (mk === TypeMapperKind.Array || mk === TypeMapperKind.ThisArgument || mk === TypeMapperKind.IndexedArray) {
    const sources = (mapper as ArrayTypeMapper).sources;
    return sources.length === 1 && isThisTypeParameter(sources[0]!);
  }
  if (mk === TypeMapperKind.ArrayToSingle) {
    const sources = (mapper as ArrayToSingleTypeMapper).sources;
    return sources.length === 1 && isThisTypeParameter(sources[0]!);
  }
  return false;
}

export function getMappedTypeSlow(k: Type, mapper: TypeMapper, mk: number): Type {
  mk = mk | 0;
  for (;;) {
    if (mk === TypeMapperKind.Prepend || mk === TypeMapperKind.ImpurePrepend) {
      const pm = mapper as PrependTypeMapper;
      if (k === pm.source) {
        k = pm.target;
        if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
      }
      mapper = pm.next;
      mk = mapper.mapperKind | 0;
      continue;
    }
    if (mk === TypeMapperKind.Merged || mk === TypeMapperKind.ImpureMerged) {
      const mm = mapper as MergedTypeMapper;
      const m1 = mm.m1;
      const mk1 = m1.mapperKind | 0;
      if (mk1 === TypeMapperKind.Simple) {
        const sm = m1 as SimpleTypeMapper;
        if (k === sm.source) {
          k = sm.target;
          if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
        }
      } else if (mk1 === TypeMapperKind.Prepend || mk1 === TypeMapperKind.ImpurePrepend) {
        const pm = m1 as PrependTypeMapper;
        if (k === pm.source) {
          k = pm.target;
          if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
        }
        k = getMappedTypeSlow(k, pm.next, pm.next.mapperKind);
        if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
      } else if (mk1 === TypeMapperKind.Array) {
        const am = m1 as ArrayTypeMapper;
        const sources = am.sources;
        const len = sources.length;
        for (let i = 0; i < len; i = (i + 1) | 0) {
          if (k === sources[i]) {
            k = am.targets[i]!;
            if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
            break;
          }
        }
      } else if (mk1 === TypeMapperKind.ThisArgument) {
        const tm = m1 as ThisArgumentTypeMapper;
        const sources = tm.sources;
        const last = (sources.length - 1) | 0;
        let matched = false;
        for (let i = 0; i < last; i = (i + 1) | 0) {
          if (k === sources[i]) {
            k = tm.targets[i]!;
            if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
            matched = true;
            break;
          }
        }
        if (!matched && k === sources[last]) {
          k = tm.thisTarget;
          if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
        }
      } else {
        k = getMappedTypeSlow(k, m1, mk1);
        if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
      }
      mapper = mm.m2;
      mk = mapper.mapperKind | 0;
      continue;
    }
    if (mk === TypeMapperKind.Simple) {
      const sm = mapper as SimpleTypeMapper;
      return k === sm.source ? sm.target : k;
    }
    if (mk === TypeMapperKind.Array) {
      const am = mapper as ArrayTypeMapper;
      const sources = am.sources;
      const len = sources.length;
      for (let i = 0; i < len; i = (i + 1) | 0) if (k === sources[i]) return am.targets[i]!;
      return k;
    }
    if (mk === TypeMapperKind.ThisArgument) {
      const tm = mapper as ThisArgumentTypeMapper;
      const sources = tm.sources;
      const last = (sources.length - 1) | 0;
      for (let i = 0; i < last; i = (i + 1) | 0) if (k === sources[i]) return tm.targets[i]!;
      return k === sources[last] ? tm.thisTarget : k;
    }
    if (mk === TypeMapperKind.ArrayToSingle) {
      const am = mapper as ArrayToSingleTypeMapper;
      const sources = am.sources;
      const len = sources.length;
      for (let i = 0; i < len; i = (i + 1) | 0) if (k === sources[i]) return am.target;
      return k;
    }
    if (mk === TypeMapperKind.IndexedArray) {
      const im = mapper as IndexedArrayTypeMapper;
      const index = im.index;
      if (index !== undefined && im.indexedLength === im.sources.length) {
        const idx = index.get(k);
        return idx !== undefined ? im.targets[idx]! : k;
      }
      return im.map(k);
    }
    return mapper.map(k);
  }
}

/** `keyof T`. */
export class IndexType extends Type {
  readonly target: Type;
  readonly indexFlags: IndexFlags;

  constructor(id: number, target: Type, indexFlags: IndexFlags) {
    super(TypeFlags.Index, ObjectFlags.None, id, undefined);
    this.target = target;
    this.indexFlags = indexFlags;
  }
}

/** `T[K]`. */
export class IndexedAccessType extends Type {
  readonly objectType: Type;
  readonly indexType: Type;
  /** Only AccessFlags.Persistent. */
  readonly accessFlags: AccessFlags;

  constructor(id: number, objectType: Type, indexType: Type, accessFlags: AccessFlags) {
    super(TypeFlags.IndexedAccess, ObjectFlags.None, id, undefined);
    this.objectType = objectType;
    this.indexType = indexType;
    this.accessFlags = accessFlags;
  }
}

export class TemplateLiteralType extends Type {
  /** One longer than `types`. */
  readonly texts: string[];
  readonly types: Type[];

  constructor(id: number, texts: string[], types: Type[]) {
    super(TypeFlags.TemplateLiteral, ObjectFlags.None, id, undefined);
    this.texts = texts;
    this.types = types;
  }
}

/** `Uppercase<T>` and friends. */
export class StringMappingType extends Type {
  readonly target: Type;

  constructor(id: number, symbol: Symbol, target: Type) {
    super(TypeFlags.StringMapping, ObjectFlags.None, id, symbol);
    this.target = target;
  }
}

export class SubstitutionType extends Type {
  readonly baseType: Type;
  /** What the base type is known to satisfy. */
  readonly constraint: Type;

  constructor(id: number, baseType: Type, constraint: Type) {
    super(TypeFlags.Substitution, ObjectFlags.None, id, undefined);
    this.baseType = baseType;
    this.constraint = constraint;
  }
}

export class ConditionalRoot {
  readonly node: Node;
  readonly checkType: Type;
  readonly extendsType: Type;
  readonly isDistributive: boolean;
  readonly inferTypeParameters: Type[];
  readonly outerTypeParameters: Type[];
  readonly instantiations: TypeListCache<Type>;
  readonly alias: TypeAlias | undefined;
  /**
   * The type arguments of an extends type that is a reference to a class or interface; null for
   * other extends types, undefined until computed.
   */
  referenceArgs: ReferenceArgs | null | undefined;

  constructor(
    node: Node,
    checkType: Type,
    extendsType: Type,
    isDistributive: boolean,
    inferTypeParameters: Type[],
    outerTypeParameters: Type[],
    alias: TypeAlias | undefined,
  ) {
    this.node = node;
    this.checkType = checkType;
    this.extendsType = extendsType;
    this.isDistributive = isDistributive;
    this.inferTypeParameters = inferTypeParameters;
    this.outerTypeParameters = outerTypeParameters;
    this.instantiations = new TypeListCache<Type>();
    this.alias = alias;
    this.referenceArgs = undefined;
  }
}

/** What each type argument of a conditional type's extends type is, for `isFalseForEveryInference`. */
export class ReferenceArgs {
  readonly kinds: ReferenceArgKind[];
  /** The `infer` type parameter of each `ReferenceArgKind.Infer` type argument. */
  readonly inferTypeParameters: (Type | undefined)[];

  constructor(kinds: ReferenceArgKind[], inferTypeParameters: (Type | undefined)[]) {
    this.kinds = kinds;
    this.inferTypeParameters = inferTypeParameters;
  }
}

export const enum ReferenceArgKind {
  /** Has no `infer` type parameters, so inference doesn't change it. */
  Fixed,
  /** Just an `infer` type parameter that occurs nowhere else in the extends type. */
  Infer,
  /** An object type with `infer` type parameters: an instantiation of it is an object type. */
  Object,
  Other,
}

export class ConditionalType extends Type {
  readonly root: ConditionalRoot;
  readonly checkType: Type;
  readonly extendsType: Type;
  resolvedTrueType: Type | undefined;
  resolvedFalseType: Type | undefined;
  /** The true and false types, as one list (getBranchTypesFromConditionalType). */
  resolvedBranchTypes: Type[] | undefined;
  resolvedInferredTrueType: Type | undefined;
  resolvedDefaultConstraint: Type | undefined;
  resolvedConstraintOfDistributive: Type | undefined;
  readonly mapper: TypeMapper | undefined;
  readonly combinedMapper: TypeMapper | undefined;
  /** The checker that created the type, for `getTrueType()` and `getFalseType()`. */
  checking: TypeChecking | undefined;

  constructor(
    id: number,
    root: ConditionalRoot,
    checkType: Type,
    extendsType: Type,
    mapper: TypeMapper | undefined,
    combinedMapper: TypeMapper | undefined,
  ) {
    super(TypeFlags.Conditional, ObjectFlags.None, id, undefined);
    this.root = root;
    this.checkType = checkType;
    this.extendsType = extendsType;
    this.resolvedTrueType = undefined;
    this.resolvedFalseType = undefined;
    this.resolvedBranchTypes = undefined;
    this.resolvedInferredTrueType = undefined;
    this.resolvedDefaultConstraint = undefined;
    this.resolvedConstraintOfDistributive = undefined;
    this.mapper = mapper;
    this.combinedMapper = combinedMapper;
    this.checking = undefined;
  }
}

// ---- Signatures and index infos

export class TypePredicate {
  readonly kind: TypePredicateKind;
  readonly parameterIndex: number;
  readonly parameterName: string;
  readonly type: Type | undefined;

  constructor(kind: TypePredicateKind, parameterName: string, parameterIndex: number, type: Type | undefined) {
    this.kind = kind;
    this.parameterIndex = parameterIndex;
    this.parameterName = parameterName;
    this.type = type;
  }
}

export class CompositeSignature {
  /** False for an intersection. */
  readonly isUnion: boolean;
  readonly signatures: Signature[];

  constructor(isUnion: boolean, signatures: Signature[]) {
    this.isUnion = isUnion;
    this.signatures = signatures;
  }
}

/**
 * Fields that few signatures set, kept out of line in `Signature.extra` (see TypeExtra): the `this`
 * parameter, composite signatures and the caches of derived signatures.
 */
export class SignatureExtra implements ProgramLifetime {
  thisParameter: Symbol | undefined;
  isolatedSignatureType: Type | undefined;
  composite: CompositeSignature | undefined;
  erasedSignatureCache: Signature | undefined;
  canonicalSignatureCache: Signature | undefined;
  baseSignatureCache: Signature | undefined;
  optionalCallSignatureCache: Signature | undefined;
  instantiations: TypeListCache<Signature> | undefined;

  constructor() {
    this.thisParameter = undefined;
    this.isolatedSignatureType = undefined;
    this.composite = undefined;
    this.erasedSignatureCache = undefined;
    this.canonicalSignatureCache = undefined;
    this.baseSignatureCache = undefined;
    this.optionalCallSignatureCache = undefined;
    this.instantiations = undefined;
  }
}

/** The extra fields of `s`, created if it has none yet. */
export function signatureExtra(s: Signature): SignatureExtra {
  let extra = s.extra;
  if (extra === undefined) {
    extra = new SignatureExtra();
    s.extra = extra;
  }
  return extra;
}

export class Signature implements ProgramLifetime {
  readonly id: number;
  flags: SignatureFlags;
  minArgumentCount: number;
  /** -1 until computed. */
  resolvedMinArgumentCount: number;
  declaration: Node | undefined;
  typeParameters: Type[];
  parameters: Symbol[];
  resolvedReturnType: Type | undefined;
  resolvedTypePredicate: TypePredicate | undefined;
  target: Signature | undefined;
  mapper: TypeMapper | undefined;
  /** Rarely set fields; undefined while all of them have their defaults. */
  extra: SignatureExtra | undefined;

  constructor(
    id: number,
    flags: SignatureFlags,
    declaration: Node | undefined,
    typeParameters: Type[],
    thisParameter: Symbol | undefined,
    parameters: Symbol[],
    resolvedReturnType: Type | undefined,
    resolvedTypePredicate: TypePredicate | undefined,
    minArgumentCount: number,
  ) {
    this.id = id | 0;
    this.flags = sideStateForAll ? flags | SignatureFlags.SideState : flags;
    this.minArgumentCount = minArgumentCount | 0;
    this.resolvedMinArgumentCount = -1;
    this.declaration = declaration;
    this.typeParameters = typeParameters;
    this.parameters = parameters;
    this.resolvedReturnType = resolvedReturnType;
    this.resolvedTypePredicate = resolvedTypePredicate;
    this.target = undefined;
    this.mapper = undefined;
    this.extra = undefined;
    if (thisParameter !== undefined) signatureExtra(this).thisParameter = thisParameter;
  }

  get thisParameter(): Symbol | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.thisParameter : undefined;
  }

  set thisParameter(symbol: Symbol | undefined) {
    if (symbol !== undefined || this.extra !== undefined) signatureExtra(this).thisParameter = symbol;
  }

  // TypeScript 7's API (tsc-ts/api).

  getTypeParameters(): readonly Type[] {
    return this.typeParameters.slice();
  }

  getParameters(): readonly Symbol[] {
    for (const parameter of this.parameters) getSymbolId(parameter);
    return this.parameters.slice();
  }

  getThisParameter(): Symbol | undefined {
    return withId(this.thisParameter);
  }

  /** The signature this one was instantiated from. */
  getTarget(): Signature | undefined {
    return this.target;
  }

  get isolatedSignatureType(): Type | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.isolatedSignatureType : undefined;
  }

  set isolatedSignatureType(t: Type | undefined) {
    if (t !== undefined || this.extra !== undefined) signatureExtra(this).isolatedSignatureType = t;
  }

  get composite(): CompositeSignature | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.composite : undefined;
  }

  set composite(composite: CompositeSignature | undefined) {
    if (composite !== undefined || this.extra !== undefined) signatureExtra(this).composite = composite;
  }

  /** Caches of derived signatures. */
  get erasedSignatureCache(): Signature | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.erasedSignatureCache : undefined;
  }

  set erasedSignatureCache(s: Signature | undefined) {
    if (s !== undefined || this.extra !== undefined) signatureExtra(this).erasedSignatureCache = s;
  }

  get canonicalSignatureCache(): Signature | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.canonicalSignatureCache : undefined;
  }

  set canonicalSignatureCache(s: Signature | undefined) {
    if (s !== undefined || this.extra !== undefined) signatureExtra(this).canonicalSignatureCache = s;
  }

  get baseSignatureCache(): Signature | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.baseSignatureCache : undefined;
  }

  set baseSignatureCache(s: Signature | undefined) {
    if (s !== undefined || this.extra !== undefined) signatureExtra(this).baseSignatureCache = s;
  }

  get optionalCallSignatureCache(): Signature | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.optionalCallSignatureCache : undefined;
  }

  set optionalCallSignatureCache(s: Signature | undefined) {
    if (s !== undefined || this.extra !== undefined) signatureExtra(this).optionalCallSignatureCache = s;
  }

  get instantiations(): TypeListCache<Signature> | undefined {
    const extra = this.extra;
    return extra !== undefined ? extra.instantiations : undefined;
  }

  set instantiations(instantiations: TypeListCache<Signature> | undefined) {
    if (instantiations !== undefined || this.extra !== undefined) signatureExtra(this).instantiations = instantiations;
  }

  hasRestParameter(): boolean {
    return (this.flags & SignatureFlags.HasRestParameter) !== 0;
  }
}

export class IndexInfo implements ProgramLifetime {
  readonly keyType: Type;
  readonly valueType: Type;
  readonly isReadonly: boolean;
  /** The IndexSignatureDeclaration. */
  readonly declaration: Node | undefined;
  /** Elements with computed property names that make up the index signature. */
  readonly components: Node[];
  indexSymbol: Symbol | undefined;

  constructor(keyType: Type, valueType: Type, isReadonly: boolean, declaration: Node | undefined, components: Node[]) {
    this.keyType = keyType;
    this.valueType = valueType;
    this.isReadonly = isReadonly;
    this.declaration = declaration;
    this.components = components;
    this.indexSymbol = undefined;
  }

  /** The value type (TypeScript 7's API). */
  get type(): Type {
    return this.valueType;
  }
}

// Shared empty lists; never mutated.
export const emptyTypes: Type[] = [];
export const emptySymbols: Symbol[] = [];
export const emptySignatures: Signature[] = [];
export const emptyIndexInfos: IndexInfo[] = [];

// ---- Mappers

export const enum TypeMapperKind {
  Unknown = 0,
  /** Pure leaf / pure-combinator kinds occupy 1..7 so `((mk - 1) >>> 0) < 7` tests purity in one compare. */
  Simple = 1,
  Array = 2,
  Merged = 3,
  ArrayToSingle = 4,
  ThisArgument = 5,
  IndexedArray = 6,
  Prepend = 7,
  Composite = 8,
  ImpureMerged = 9,
  ImpurePrepend = 10,
}

/** Maps type parameters to types. Subclasses replace tsgo's function mappers. */
export abstract class TypeMapper {
  /** Active stack slot index in `Checker.activeMapperCaches` while instantiating, or -1 when inactive. */
  activeSlot: number = -1;
  mapperKind: TypeMapperKind = TypeMapperKind.Unknown;

  abstract map(type: Type): Type;

  kind(): TypeMapperKind {
    return this.mapperKind;
  }

  /** Whether the mapper only maps a `this` type parameter. */
  mapsThisOnly(): boolean {
    return false;
  }
}

function isThisTypeParameter(type: Type): boolean {
  return (type.flags & TypeFlags.TypeParameter) !== 0 && (type as TypeParameter).isThisType;
}

export class SimpleTypeMapper extends TypeMapper {
  readonly source: Type;
  readonly target: Type;

  constructor(source: Type, target: Type) {
    super();
    this.mapperKind = TypeMapperKind.Simple;
    this.source = source;
    this.target = target;
  }

  map(type: Type): Type {
    return type === this.source ? this.target : type;
  }

  mapsThisOnly(): boolean {
    return isThisTypeParameter(this.source);
  }
}

export class ArrayTypeMapper extends TypeMapper {
  readonly sources: Type[];
  readonly targets: Type[];

  constructor(sources: Type[], targets: Type[]) {
    super();
    this.mapperKind = TypeMapperKind.Array;
    this.sources = sources;
    this.targets = targets;
  }

  map(type: Type): Type {
    const sources = this.sources;
    const len = sources.length;
    if (len === 2) return type === sources[0] ? this.targets[0]! : type === sources[1] ? this.targets[1]! : type;
    if (len === 3)
      return type === sources[0]
        ? this.targets[0]!
        : type === sources[1]
          ? this.targets[1]!
          : type === sources[2]
            ? this.targets[2]!
            : type;
    for (let i = 0; i < len; i++) if (type === sources[i]!) return this.targets[i]!;
    return type;
  }

  mapsThisOnly(): boolean {
    return this.sources.length === 1 && isThisTypeParameter(this.sources[0]!);
  }

  /** The number of targets, one per source. */
  targetCount(): number {
    return this.targets.length;
  }

  /** The target of the source at `index`. */
  targetAt(index: number): Type {
    return this.targets[index]!;
  }
}

/**
 * The mapper of a type reference's members: its type arguments, then the reference itself for the
 * last source, the class or interface's `this` type. `targets` holds the type arguments only, so the
 * reference's own list serves without a copy that adds the reference.
 */
export class ThisArgumentTypeMapper extends ArrayTypeMapper {
  readonly thisTarget: Type;

  constructor(sources: Type[], typeArguments: Type[], thisTarget: Type) {
    super(sources, typeArguments);
    this.mapperKind = TypeMapperKind.ThisArgument;
    this.thisTarget = thisTarget;
  }

  map(type: Type): Type {
    const sources = this.sources;
    const last = sources.length - 1;
    for (let i = 0; i < last; i++) if (type === sources[i]!) return this.targets[i]!;
    return type === sources[last]! ? this.thisTarget : type;
  }

  kind(): TypeMapperKind {
    return TypeMapperKind.Array;
  }

  targetCount(): number {
    return this.targets.length + 1;
  }

  targetAt(index: number): Type {
    return index < this.targets.length ? this.targets[index]! : this.thisTarget;
  }
}

/**
 * The number of sources from which a mapper looks types up in an index. A tuple reference with thousands of
 * elements maps one type parameter per element, and searching them all for each element was quadratic in the
 * tuple's length.
 */
const indexedTypeMapperThreshold = 16;

/** An ArrayTypeMapper that looks its sources up in an index, built on its first lookup. */
export class IndexedArrayTypeMapper extends ArrayTypeMapper {
  /** The index of each source's first occurrence. */
  index: Map<Type, number> | undefined = undefined;
  /** The number of sources `index` was built from. */
  indexedLength = 0;

  constructor(sources: Type[], targets: Type[]) {
    super(sources, targets);
    this.mapperKind = TypeMapperKind.IndexedArray;
  }

  map(type: Type): Type {
    const sources = this.sources;
    let index = this.index;
    if (index === undefined || this.indexedLength !== sources.length) {
      index = new Map<Type, number>();
      for (let i = 0; i < sources.length; i++) if (!index.has(sources[i]!)) index.set(sources[i]!, i);
      this.index = index;
      this.indexedLength = sources.length;
    }
    const i = index.get(type);
    return i !== undefined ? this.targets[i]! : type;
  }

  kind(): TypeMapperKind {
    return TypeMapperKind.Array;
  }
}

/** Maps each of `sources` to one target. */
export class ArrayToSingleTypeMapper extends TypeMapper {
  readonly sources: Type[];
  readonly target: Type;

  constructor(sources: Type[], target: Type) {
    super();
    this.mapperKind = TypeMapperKind.ArrayToSingle;
    this.sources = sources;
    this.target = target;
  }

  map(type: Type): Type {
    const sources = this.sources;
    const len = sources.length;
    for (let i = 0; i < len; i = (i + 1) | 0) if (sources[i] === type) return this.target;
    return type;
  }

  kind(): TypeMapperKind {
    return TypeMapperKind.Unknown;
  }

  mapsThisOnly(): boolean {
    return this.sources.length === 1 && isThisTypeParameter(this.sources[0]!);
  }
}

/** Applies `m1`, then `m2`. */
export class MergedTypeMapper extends TypeMapper {
  readonly m1: TypeMapper;
  readonly m2: TypeMapper;

  constructor(m1: TypeMapper, m2: TypeMapper) {
    super();
    this.mapperKind =
      ((m1.mapperKind - 1) >>> 0) < 7 && ((m2.mapperKind - 1) >>> 0) < 7
        ? TypeMapperKind.Merged
        : TypeMapperKind.ImpureMerged;
    this.m1 = m1;
    this.m2 = m2;
  }

  kind(): TypeMapperKind {
    return TypeMapperKind.Merged;
  }

  map(type: Type): Type {
    return this.m2.map(this.m1.map(type));
  }
}

/** Applies `source -> target`, then `next` (fused `MergedTypeMapper(SimpleTypeMapper(source, target), next)`). */
export class PrependTypeMapper extends TypeMapper {
  readonly source: Type;
  readonly target: Type;
  readonly next: TypeMapper;

  constructor(source: Type, target: Type, next: TypeMapper) {
    super();
    this.mapperKind =
      ((next.mapperKind - 1) >>> 0) < 7 ? TypeMapperKind.Prepend : TypeMapperKind.ImpurePrepend;
    this.source = source;
    this.target = target;
    this.next = next;
  }

  kind(): TypeMapperKind {
    return TypeMapperKind.Merged;
  }

  map(type: Type): Type {
    const k = type === this.source ? this.target : type;
    if ((k.flags & TypeFlags.TypeParameter) === 0) return k;
    return getMappedTypeSlow(k, this.next, this.next.mapperKind);
  }
}

export function newTypeMapper(sources: Type[], targets: Type[]): TypeMapper {
  if (sources.length === 1) return new SimpleTypeMapper(sources[0]!, targets[0]!);
  return sources.length >= indexedTypeMapperThreshold
    ? new IndexedArrayTypeMapper(sources, targets)
    : new ArrayTypeMapper(sources, targets);
}

/** `newTypeMapper(sources, [...typeArguments, thisTarget])`, without building that list where it can. */
export function newThisArgumentTypeMapper(sources: Type[], typeArguments: Type[], thisTarget: Type): TypeMapper {
  if (sources.length === 1) return new SimpleTypeMapper(sources[0]!, thisTarget);
  if (sources.length >= indexedTypeMapperThreshold) {
    const targets: Type[] = [];
    for (const t of typeArguments) targets.push(t);
    targets.push(thisTarget);
    return new IndexedArrayTypeMapper(sources, targets);
  }
  return new ThisArgumentTypeMapper(sources, typeArguments, thisTarget);
}

export function mergeTypeMappers(m1: TypeMapper | undefined, m2: TypeMapper): TypeMapper {
  return m1 !== undefined ? new MergedTypeMapper(m1, m2) : m2;
}

export function prependTypeMapping(source: Type, target: Type, mapper: TypeMapper | undefined): TypeMapper {
  const k = getNonDistributedTypeParameter(source);
  return mapper === undefined ? new SimpleTypeMapper(k, target) : new PrependTypeMapper(k, target, mapper);
}

export function appendTypeMapping(mapper: TypeMapper | undefined, source: Type, target: Type): TypeMapper {
  const simple = new SimpleTypeMapper(getNonDistributedTypeParameter(source), target);
  return mapper === undefined ? simple : new MergedTypeMapper(mapper, simple);
}

// ---- Links

/**
 * What the checker caches per symbol and rarely sets. Common values (the type, target, mapper, name type
 * and others) are columns of `Checker` instead; see link-tables.ts. The fields most links objects have
 * are fields of this class; the others are in a RareSymbolLinks object, created on the first write of
 * one of them, behind accessors.
 */
const enum SymbolLinkFlags {
  None = 0,
  FunctionOrConstructorChecked = 1 << 0,
  AliasReferenced = 1 << 1,
  ExportsChecked = 1 << 2,
  InterfaceChecked = 1 << 3,
  IndexSignaturesChecked = 1 << 4,
  TypeParametersChecked = 1 << 5,
  EnumChecked = 1 << 6,
  MergedExportsChecked = 1 << 7,
  HasDefiniteAssignment = 1 << 8,
  IsConstructorDeclaredProperty = 1 << 9,
  ThisAssignmentKindShift = 10,
  ThisAssignmentKindMask = 7 << 10,
}

export class SymbolLinks implements ProgramLifetime {
  /** Constituents of a deferred union/intersection property type. */
  deferralParent: Type | undefined;
  deferralConstituents: Type[] | undefined;
  immediateTarget: Symbol | undefined;
  aliasTarget: Symbol | undefined;
  resolvedExports: SymbolTable | undefined;
  resolvedMembers: SymbolTable | undefined;
  declaredType: Type | undefined;
  /** The other links, created on first write. */
  private rareLinks: RareSymbolLinks | undefined;
  /** Packed boolean flags + `thisAssignmentKind` (3 bits), avoiding `RareSymbolLinks` allocation. */
  private flags: number;
  /** Last assignment position (int32), packed into the 4B padding inside the 96B cell. */
  lastAssignmentPos: number;

  constructor() {
    this.deferralParent = undefined;
    this.deferralConstituents = undefined;
    this.immediateTarget = undefined;
    this.aliasTarget = undefined;
    this.resolvedExports = undefined;
    this.resolvedMembers = undefined;
    this.declaredType = undefined;
    this.rareLinks = undefined;
    this.flags = 0 | 0;
    this.lastAssignmentPos = 0 | 0;
  }

  private rare(): RareSymbolLinks {
    let rare = this.rareLinks;
    if (rare === undefined) {
      rare = new RareSymbolLinks();
      this.rareLinks = rare;
    }
    return rare;
  }

  get functionOrConstructorChecked(): boolean {
    return (this.flags & SymbolLinkFlags.FunctionOrConstructorChecked) !== 0;
  }

  set functionOrConstructorChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.FunctionOrConstructorChecked;
    else this.flags &= ~SymbolLinkFlags.FunctionOrConstructorChecked;
  }

  get aliasReferenced(): boolean {
    return (this.flags & SymbolLinkFlags.AliasReferenced) !== 0;
  }

  set aliasReferenced(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.AliasReferenced;
    else this.flags &= ~SymbolLinkFlags.AliasReferenced;
  }

  get writeType(): Type | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.writeType;
  }

  set writeType(value: Type | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().writeType = value;
  }

  get deferralWriteConstituents(): Type[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.deferralWriteConstituents;
  }

  set deferralWriteConstituents(value: Type[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().deferralWriteConstituents = value;
  }

  get typeOnlyDeclaration(): Node | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.typeOnlyDeclaration;
  }

  set typeOnlyDeclaration(value: Node | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().typeOnlyDeclaration = value;
  }

  get typeOnlyExportStarMap(): Map<string, Node> | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.typeOnlyExportStarMap;
  }

  set typeOnlyExportStarMap(value: Map<string, Node> | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().typeOnlyExportStarMap = value;
  }

  get exportsChecked(): boolean {
    return (this.flags & SymbolLinkFlags.ExportsChecked) !== 0;
  }

  set exportsChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.ExportsChecked;
    else this.flags &= ~SymbolLinkFlags.ExportsChecked;
  }

  get lateSymbol(): Symbol | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.lateSymbol;
  }

  set lateSymbol(value: Symbol | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().lateSymbol = value;
  }

  get typeParameters(): Type[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.typeParameters;
  }

  set typeParameters(value: Type[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().typeParameters = value;
  }

  get localTypeParameters(): Type[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.localTypeParameters;
  }

  set localTypeParameters(value: Type[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().localTypeParameters = value;
  }

  get instantiations(): Map<string, Type> | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.instantiations;
  }

  set instantiations(value: Map<string, Type> | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().instantiations = value;
  }

  get interfaceChecked(): boolean {
    return (this.flags & SymbolLinkFlags.InterfaceChecked) !== 0;
  }

  set interfaceChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.InterfaceChecked;
    else this.flags &= ~SymbolLinkFlags.InterfaceChecked;
  }

  get indexSignaturesChecked(): boolean {
    return (this.flags & SymbolLinkFlags.IndexSignaturesChecked) !== 0;
  }

  set indexSignaturesChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.IndexSignaturesChecked;
    else this.flags &= ~SymbolLinkFlags.IndexSignaturesChecked;
  }

  get typeParametersChecked(): boolean {
    return (this.flags & SymbolLinkFlags.TypeParametersChecked) !== 0;
  }

  set typeParametersChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.TypeParametersChecked;
    else this.flags &= ~SymbolLinkFlags.TypeParametersChecked;
  }

  get enumChecked(): boolean {
    return (this.flags & SymbolLinkFlags.EnumChecked) !== 0;
  }

  set enumChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.EnumChecked;
    else this.flags &= ~SymbolLinkFlags.EnumChecked;
  }

  get mergedExportsChecked(): boolean {
    return (this.flags & SymbolLinkFlags.MergedExportsChecked) !== 0;
  }

  set mergedExportsChecked(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.MergedExportsChecked;
    else this.flags &= ~SymbolLinkFlags.MergedExportsChecked;
  }

  get variances(): VarianceFlags[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.variances;
  }

  set variances(value: VarianceFlags[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().variances = value;
  }

  get hasDefiniteAssignment(): boolean {
    return (this.flags & SymbolLinkFlags.HasDefiniteAssignment) !== 0;
  }

  set hasDefiniteAssignment(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.HasDefiniteAssignment;
    else this.flags &= ~SymbolLinkFlags.HasDefiniteAssignment;
  }

  get isConstructorDeclaredProperty(): boolean {
    return (this.flags & SymbolLinkFlags.IsConstructorDeclaredProperty) !== 0;
  }

  set isConstructorDeclaredProperty(value: boolean) {
    if (value) this.flags |= SymbolLinkFlags.IsConstructorDeclaredProperty;
    else this.flags &= ~SymbolLinkFlags.IsConstructorDeclaredProperty;
  }

  get thisAssignmentKind(): number {
    return (this.flags >>> SymbolLinkFlags.ThisAssignmentKindShift) & 7;
  }

  set thisAssignmentKind(value: number) {
    this.flags =
      (this.flags & ~SymbolLinkFlags.ThisAssignmentKindMask) | ((value & 7) << SymbolLinkFlags.ThisAssignmentKindShift);
  }

  get thisAssignmentLocation(): Node | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.thisAssignmentLocation;
  }

  set thisAssignmentLocation(value: Node | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().thisAssignmentLocation = value;
  }

  get reverseMappedPropertyType(): Type | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.reverseMappedPropertyType;
  }

  set reverseMappedPropertyType(value: Type | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().reverseMappedPropertyType = value;
  }

  get reverseMappedMappedType(): Type | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.reverseMappedMappedType;
  }

  set reverseMappedMappedType(value: Type | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().reverseMappedMappedType = value;
  }

  get reverseMappedConstraintType(): Type | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.reverseMappedConstraintType;
  }

  set reverseMappedConstraintType(value: Type | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().reverseMappedConstraintType = value;
  }
}

/** The links of a symbol that few symbols have (SymbolLinks). */
export class RareSymbolLinks implements ProgramLifetime {
  // Values
  writeType: Type | undefined;
  deferralWriteConstituents: Type[] | undefined;
  typeOnlyDeclaration: Node | undefined;
  /** Exports reached only through `export type *`, by name. */
  typeOnlyExportStarMap: Map<string, Node> | undefined;
  lateSymbol: Symbol | undefined;
  /** Type parameters of a type alias. */
  typeParameters: Type[] | undefined;
  /** Cached local type parameters for `getLocalTypeParametersOfClassOrInterfaceOrTypeAlias`. */
  localTypeParameters: Type[] | undefined;
  /** Instantiations of a generic type alias. */
  instantiations: Map<string, Type> | undefined;
  variances: VarianceFlags[] | undefined;
  // JavaScript `this.x` assignment declarations
  thisAssignmentLocation: Node | undefined;
  // Reverse mapped properties
  reverseMappedPropertyType: Type | undefined;
  reverseMappedMappedType: Type | undefined;
  reverseMappedConstraintType: Type | undefined;

  constructor() {
    this.writeType = undefined;
    this.deferralWriteConstituents = undefined;
    this.typeOnlyDeclaration = undefined;
    this.typeOnlyExportStarMap = undefined;
    this.lateSymbol = undefined;
    this.typeParameters = undefined;
    this.localTypeParameters = undefined;
    this.instantiations = undefined;
    this.variances = undefined;
    this.thisAssignmentLocation = undefined;
    this.reverseMappedPropertyType = undefined;
    this.reverseMappedMappedType = undefined;
    this.reverseMappedConstraintType = undefined;
  }
}

const enum NodeLinkRareFlags {
  None = 0,
  HasReportedStatementInAmbientContext = 1 << 0,
  TypeChecked = 1 << 1,
  SwitchWitnessesValid = 1 << 2,
  DeclRequiresScopeShift = 3,
  DeclRequiresScopeMask = 3 << 3,
  ExhaustiveStateShift = 5,
  ExhaustiveStateMask = 3 << 5,
  ContainsArgsShift = 7,
  ContainsArgsMask = 3 << 7,
  MentionsArgsShift = 9,
  MentionsArgsMask = 3 << 9,
}

/**
 * What the checker caches per node and rarely sets. The resolved symbol, type and signature are columns of
 * `Checker` instead; see link-tables.ts. As in SymbolLinks, the fields few links objects have are in a
 * RareNodeLinks object behind accessors.
 */
export class NodeLinks implements ProgramLifetime {
  /** Outer type parameters of an anonymous object type node. */
  outerTypeParameters: Type[] | undefined;
  effectsSignature: Signature | undefined;
  /** Type of an assertion's operand. */
  assertionExpressionType: Type | undefined;
  /** The other links, created on first write. */
  private rareLinks: RareNodeLinks | undefined;
  flags: NodeCheckFlags;
  /** Packed rare booleans and 2-bit tristates (fits in the 4B padding of the 64B cell). */
  private rareFlags: number;

  constructor() {
    this.flags = NodeCheckFlags.None;
    this.rareFlags = 0 | 0;
    this.outerTypeParameters = undefined;
    this.effectsSignature = undefined;
    this.assertionExpressionType = undefined;
    this.rareLinks = undefined;
  }

  private rare(): RareNodeLinks {
    let rare = this.rareLinks;
    if (rare === undefined) {
      rare = new RareNodeLinks();
      this.rareLinks = rare;
    }
    return rare;
  }

  get contextFreeType(): Type | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.contextFreeType;
  }

  set contextFreeType(value: Type | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().contextFreeType = value;
  }

  get enumStringValue(): string {
    const rare = this.rareLinks;
    return rare === undefined ? '' : rare.enumStringValue;
  }

  set enumStringValue(value: string) {
    if (value === '' && this.rareLinks === undefined) return;
    this.rare().enumStringValue = value;
  }

  get enumNumberValue(): number {
    const rare = this.rareLinks;
    return rare === undefined ? 0 : rare.enumNumberValue;
  }

  set enumNumberValue(value: number) {
    if (value === 0 && this.rareLinks === undefined) return;
    this.rare().enumNumberValue = value;
  }

  get enumValueKind(): number {
    const rare = this.rareLinks;
    return rare === undefined ? 0 : rare.enumValueKind;
  }

  set enumValueKind(value: number) {
    if (value === 0 && this.rareLinks === undefined) return;
    this.rare().enumValueKind = value | 0;
  }

  get enumValueFlags(): number {
    const rare = this.rareLinks;
    return rare === undefined ? 0 : rare.enumValueFlags;
  }

  set enumValueFlags(value: number) {
    if (value === 0 && this.rareLinks === undefined) return;
    this.rare().enumValueFlags = value | 0;
  }

  get hasReportedStatementInAmbientContext(): boolean {
    return (this.rareFlags & NodeLinkRareFlags.HasReportedStatementInAmbientContext) !== 0;
  }

  set hasReportedStatementInAmbientContext(value: boolean) {
    if (value) this.rareFlags |= NodeLinkRareFlags.HasReportedStatementInAmbientContext;
    else this.rareFlags &= ~NodeLinkRareFlags.HasReportedStatementInAmbientContext;
  }

  get declarationRequiresScopeChange(): number {
    return (this.rareFlags >>> NodeLinkRareFlags.DeclRequiresScopeShift) & 3;
  }

  set declarationRequiresScopeChange(value: number) {
    this.rareFlags =
      (this.rareFlags & ~NodeLinkRareFlags.DeclRequiresScopeMask) |
      ((value & 3) << NodeLinkRareFlags.DeclRequiresScopeShift);
  }

  get typeChecked(): boolean {
    return (this.rareFlags & NodeLinkRareFlags.TypeChecked) !== 0;
  }

  set typeChecked(value: boolean) {
    if (value) this.rareFlags |= NodeLinkRareFlags.TypeChecked;
    else this.rareFlags &= ~NodeLinkRareFlags.TypeChecked;
  }

  get deferredNodes(): Node[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.deferredNodes;
  }

  set deferredNodes(value: Node[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().deferredNodes = value;
  }

  get switchTypes(): Type[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.switchTypes;
  }

  set switchTypes(value: Type[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().switchTypes = value;
  }

  get switchWitnesses(): string[] | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.switchWitnesses;
  }

  set switchWitnesses(value: string[] | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().switchWitnesses = value;
  }

  get switchWitnessesValid(): boolean {
    return (this.rareFlags & NodeLinkRareFlags.SwitchWitnessesValid) !== 0;
  }

  set switchWitnessesValid(value: boolean) {
    if (value) this.rareFlags |= NodeLinkRareFlags.SwitchWitnessesValid;
    else this.rareFlags &= ~NodeLinkRareFlags.SwitchWitnessesValid;
  }

  get exhaustiveState(): number {
    return (this.rareFlags >>> NodeLinkRareFlags.ExhaustiveStateShift) & 3;
  }

  set exhaustiveState(value: number) {
    this.rareFlags =
      (this.rareFlags & ~NodeLinkRareFlags.ExhaustiveStateMask) |
      ((value & 3) << NodeLinkRareFlags.ExhaustiveStateShift);
  }

  get decoratorSignature(): Signature | undefined {
    const rare = this.rareLinks;
    return rare === undefined ? undefined : rare.decoratorSignature;
  }

  set decoratorSignature(value: Signature | undefined) {
    if (value === undefined && this.rareLinks === undefined) return;
    this.rare().decoratorSignature = value;
  }

  get containsArgumentsReference(): number {
    return (this.rareFlags >>> NodeLinkRareFlags.ContainsArgsShift) & 3;
  }

  set containsArgumentsReference(value: number) {
    this.rareFlags =
      (this.rareFlags & ~NodeLinkRareFlags.ContainsArgsMask) | ((value & 3) << NodeLinkRareFlags.ContainsArgsShift);
  }

  get mentionsArguments(): number {
    return (this.rareFlags >>> NodeLinkRareFlags.MentionsArgsShift) & 3;
  }

  set mentionsArguments(value: number) {
    this.rareFlags =
      (this.rareFlags & ~NodeLinkRareFlags.MentionsArgsMask) | ((value & 3) << NodeLinkRareFlags.MentionsArgsShift);
  }
}

/** The links of a node that few nodes have (NodeLinks). */
export class RareNodeLinks implements ProgramLifetime {
  /** Context-free type of an expression. */
  contextFreeType: Type | undefined;
  /** Enum member value: a string, or a number when `enumValueIsNumber`. */
  enumStringValue: string;
  enumNumberValue: number;
  enumValueKind: number;
  /** EvaluatedFlags of the enum member value. */
  enumValueFlags: number;
  /** For source files: nodes waiting for a deferred check. */
  deferredNodes: Node[] | undefined;
  /** Case clause types of a switch statement. */
  switchTypes: Type[] | undefined;
  /** `typeof` case texts of a switch statement; '' for default and duplicates. */
  switchWitnesses: string[] | undefined;
  /** The signature the runtime calls a decorator of this declaration with. */
  decoratorSignature: Signature | undefined;

  constructor() {
    this.contextFreeType = undefined;
    this.enumStringValue = '';
    this.enumNumberValue = 0;
    this.enumValueKind = 0 | 0;
    this.enumValueFlags = 0 | 0;
    this.deferredNodes = undefined;
    this.switchTypes = undefined;
    this.switchWitnesses = undefined;
    this.decoratorSignature = undefined;
  }
}

/** A conditional type made as a member of a distribution: the instantiation's key, and the constituent it is for. */
export class DistributedConditional {
  readonly typeArguments: Type[];
  readonly alias: TypeAlias | undefined;
  readonly tag: number;
  readonly constituent: Type;

  constructor(typeArguments: Type[], alias: TypeAlias | undefined, tag: number, constituent: Type) {
    this.typeArguments = typeArguments;
    this.alias = alias;
    this.tag = tag;
    this.constituent = constituent;
  }
}

/** The instantiation of a conditional type whose result is a conditional type: its root and key. */
export class ConditionalResultKey {
  readonly root: ConditionalRoot;
  readonly typeArguments: Type[];
  readonly alias: TypeAlias | undefined;
  readonly tag: number;

  constructor(root: ConditionalRoot, typeArguments: Type[], alias: TypeAlias | undefined, tag: number) {
    this.root = root;
    this.typeArguments = typeArguments;
    this.alias = alias;
    this.tag = tag;
  }
}
