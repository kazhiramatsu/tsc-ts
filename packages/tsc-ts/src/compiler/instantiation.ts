// Instantiation: mappers that need the checker, and `instantiateType` for every kind of type.
import { lazyObjectFlags, sideOf, sideOfIfAny } from './side-state.js';
import {
  type Node,
  NodeFlags,
  NodeVisitor,
  getBody,
  getInitializer,
  getParameters,
  getType,
  getTypeArguments as getTypeArgumentNodes,
  getTypeParameters as getTypeParameterNodes,
  ArrayTypeNode,
  ConditionalTypeNode,
  TypeParameterDeclaration,
  TypeQueryNode,
} from './ast.js';
import { Diagnostics } from './diagnostics.js';
import { SyntaxKind } from './syntax-kind.js';
import type { Checker, VarianceReporting } from './checker.js';
import {
  AccessFlags,
  CachedTypeKind,
  cachedTypeKey,
  ElementFlags,
  type TupleType,
  IndexFlags,
  IndexInfo,
  type IndexType,
  type IndexedAccessType,
  type InstantiationExpressionType,
  type MappedType,
  ObjectFlags,
  type ObjectType,
  Signature,
  type StringMappingType,
  type SubstitutionType,
  type TemplateLiteralType,
  type Type,
  TypeAlias,
  TypeFlags,
  TypeMapper,
  TypeMapperKind,
  TypeParameter,
  type TypeReference,
  type UnionType,
  type ConditionalType,
  emptyTypes,
  newTypeMapper,
  SimpleTypeMapper,
  PrependTypeMapper,
  ArrayTypeMapper,
  ThisArgumentTypeMapper,
  IndexedArrayTypeMapper,
  ActiveMapperCache,
  TypeListCache,
  typeListHash2,
  getMappedType,
  getNonDistributedTypeParameter,
  mapperMapsThisOnly,
} from './checker-types.js';
import { isFastMode } from './fast-mode.js';
import {
  IntersectionFlags,
  UnionReduction,
  createDeferredTypeReference,
  createNormalizedTupleType,
  createNormalizedTypeReference,
  createTypeReference1,
  createTypeReference2,
  getIntersectionType,
  getIntersectionTypeEx,
  getPropagatingFlagsOfTypes,
  getTemplateLiteralType,
  getTypeArguments,
  getUnionTypeEx,
  isTupleType,
  newObjectType,
  aliasKey,
  tupleTargetOf,
  typesOf,
  typeListHash,
} from './checker-type-factory.js';
import { getOuterTypeParameters } from './checker-declared-types.js';
import {
  getSymbolFromTypeReference,
  getResolvedSymbolOfIdentifier,
  isInDistributiveContext,
} from './checker-type-nodes.js';
import {
  getConditionalTypeInstantiationCombined,
  getIndexType,
  getIndexedAccessTypeEx,
  getStringMappingType,
  getSubstitutionType,
  getTypeParameterFromMappedType,
  instantiateMappedType,
  instantiateReverseMappedType,
  isGenericType,
  isNoInferType,
  getNoInferType,
  tryFastTupleIndexedAccess,
} from './checker-type-operators.js';
import { getConstraintDeclaration } from './checker-declared-types.js';
import { isTypeAssignableTo } from './relations.js';
import { getFirstIdentifier } from './checker-symbols.js';
import {
  CheckFlags,
  InstantiatedSymbol,
  copyDeclarations,
  declarationAt,
  declarationCount,
  getDeclarations,
  getSymbolId,
  type Symbol,
  SymbolFlags,
} from './symbol.js';
import { symbolToString } from './type-printer.js';

// ---- Mappers that need the checker

/** Applies `m1`, then instantiates its result with `m2`, or applies `m2` when `m1` doesn't map. */
export class CompositeTypeMapper extends TypeMapper {
  readonly c: Checker;
  readonly m1: TypeMapper;
  readonly m2: TypeMapper;

  constructor(c: Checker, m1: TypeMapper, m2: TypeMapper) {
    super();
    this.mapperKind = TypeMapperKind.Composite;
    this.c = c;
    this.m1 = m1;
    this.m2 = m2;
  }

  map(type: Type): Type {
    const t1 = getMappedType(type, this.m1);
    return t1 !== type ? instantiateType(this.c, t1, this.m2) : getMappedType(type, this.m2);
  }
}

/** Records unreliable or unmeasurable variance when it sees a marker type. */
export class ReportingMapper extends TypeMapper {
  readonly c: Checker;
  readonly flag: VarianceReporting;

  constructor(c: Checker, flag: VarianceReporting) {
    super();
    this.c = c;
    this.flag = flag;
  }

  map(type: Type): Type {
    const c = this.c;
    if (type === c.markerSuperType || type === c.markerSubType || type === c.markerOtherType)
      c.reliabilityFlags |= this.flag;
    return type;
  }
}

/** Maps type parameters to copies without constraints. */
export class RestrictiveMapper extends TypeMapper {
  readonly c: Checker;

  constructor(c: Checker) {
    super();
    this.c = c;
  }

  map(type: Type): Type {
    return (type.flags & TypeFlags.TypeParameter) !== 0
      ? getRestrictiveTypeParameter(this.c, type as TypeParameter)
      : type;
  }
}

/** Maps type parameters to the wildcard type. */
export class PermissiveMapper extends TypeMapper {
  readonly c: Checker;

  constructor(c: Checker) {
    super();
    this.c = c;
  }

  map(type: Type): Type {
    return (type.flags & TypeFlags.TypeParameter) !== 0 ? this.c.wildcardType : type;
  }
}

/** Maps type parameters to the unique literal `never`, for reducibility checks. */
export class UniqueLiteralMapper extends TypeMapper {
  readonly c: Checker;

  constructor(c: Checker) {
    super();
    this.c = c;
  }

  map(type: Type): Type {
    return (type.flags & TypeFlags.TypeParameter) !== 0 ? this.c.uniqueLiteralType : type;
  }
}

export function combineTypeMappers(c: Checker, m1: TypeMapper | undefined, m2: TypeMapper): TypeMapper {
  return m1 !== undefined ? new CompositeTypeMapper(c, m1, m2) : m2;
}

// ---- instantiateType

export function instantiateType(c: Checker, type: Type, mapper: TypeMapper | undefined): Type {
  return instantiateTypeWithAlias(c, type, mapper, undefined);
}

export function instantiateTypeWithAlias(
  c: Checker,
  type: Type,
  mapper: TypeMapper | undefined,
  alias: TypeAlias | undefined,
): Type {
  if (mapper === undefined) return type;
  const typeFlags = type.flags;
  const isTypeParam = (typeFlags & TypeFlags.TypeParameter) !== 0;
  if (!isTypeParam) {
    // `couldContainTypeVariables`, answered here when the type's own flags decide it.
    if ((typeFlags & TypeFlags.StructuredOrInstantiable) !== 0) {
      const objectFlags = type.objectFlags;
      if ((objectFlags & ObjectFlags.CouldContainTypeVariablesComputed) === 0)
        return instantiateTypeWithAliasSlow(c, type, mapper, alias, false, false);
      if ((objectFlags & ObjectFlags.CouldContainTypeVariables) === 0) {
        if (type.alias === undefined) return type;
        return instantiateTypeWithAliasSlow(c, type, mapper, alias, false, true);
      }
    } else if (type.alias === undefined) {
      return type;
    } else {
      return instantiateTypeWithAliasSlow(c, type, mapper, alias, false, true);
    }
  }
  if (c.instantiationDepth === 100 || c.instantiationCount >= 5000000)
    return instantiateTypeWithAliasLimit(c);
  // In `--fast` mode, trivial leaf TypeParameter lookups on Simple/Array/ThisArgument mappers skip
  // the active mapper cache and instantiation stack completely (cannot recurse, never affect diagnostics).
  if (isTypeParam && c.fastMode) {
    const mk = mapper.mapperKind | 0;
    const tp = (type.objectFlags & ObjectFlags.IsDistributed) !== 0 ? (type as TypeParameter).constraint! : type;
    if (mk === TypeMapperKind.Simple) {
      const sm = mapper as SimpleTypeMapper;
      return tp === sm.source ? sm.target : tp;
    }
    if (mk === TypeMapperKind.Prepend) {
      const pm = mapper as PrependTypeMapper;
      if (tp === pm.source && (pm.target.flags & TypeFlags.TypeParameter) === 0) return pm.target;
    } else if (mk === TypeMapperKind.Array) {
      const am = mapper as ArrayTypeMapper;
      const sources = am.sources;
      const targets = am.targets;
      const slen = sources.length;
      if (slen === 2) return tp === sources[0] ? targets[0]! : tp === sources[1] ? targets[1]! : tp;
      if (slen === 1) return tp === sources[0] ? targets[0]! : tp;
    } else if (mk === TypeMapperKind.ThisArgument) {
      const tm = mapper as ThisArgumentTypeMapper;
      const sources = tm.sources;
      if (sources.length === 2) return tp === sources[0] ? tm.targets[0]! : tp === sources[1] ? tm.thisTarget : tp;
    }
  }
  const index = mapper.activeSlot | 0;
  if (index !== -1 && alias === undefined) {
    const cache = c.activeMapperCaches[index]!;
    const k = type.id | 0;
    const slots = cache.slots;
    const i0 = (k ^ (k >>> 15)) & cache.mask;
    const p0 = i0 << 1;
    if ((slots[p0]! | 0) === cache.gen) {
      if ((slots[p0 + 1]! | 0) === k) return cache.values[i0]!;
      return instantiateTypeWithAliasMiss(c, type, mapper, undefined, isTypeParam, index, true);
    }
    return instantiateTypeWithAliasMiss(c, type, mapper, undefined, isTypeParam, index, false);
  }
  return instantiateTypeWithAliasMiss(c, type, mapper, alias, isTypeParam, index, false);
}

function instantiateTypeWithAliasLimit(c: Checker): Type {
  // Probably infinitely expanding generic types; stop with the error type, naming the types whose
  // instantiations nest three or more times. The hit is recorded with every other limit hit, reported
  // or suppressed, because it primes this checker's caches.
  c.instantiationLimitHits++;
  if (c.onInstantiationLimit !== undefined) c.onInstantiationLimit();
  const circularTypeNames = getCircularTypeNames(c);
  if (circularTypeNames.length === 1)
    c.error(c.currentNode, Diagnostics.Instantiations_of_type_0_appear_infinitely_circular, circularTypeNames[0]!);
  else if (circularTypeNames.length > 1)
    c.error(
      c.currentNode,
      Diagnostics.Instantiations_of_the_following_types_appear_infinitely_circular_Colon_0,
      quotedAndCommaSeparated(circularTypeNames),
    );
  else c.error(c.currentNode, Diagnostics.Type_instantiation_is_excessively_deep_and_possibly_infinite);
  return c.errorType;
}

function instantiateTypeWithAliasSlow(
  c: Checker,
  type: Type,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
  isTypeParam: boolean,
  knownNoVars: boolean,
): Type {
  const could = knownNoVars ? false : couldContainTypeVariables(c, type);
  if (!could && (type.alias === undefined || !aliasCouldContainTypeVariables(c, type))) return type;
  if (c.instantiationDepth === 100 || c.instantiationCount >= 5000000)
    return instantiateTypeWithAliasLimit(c);
  const index = mapper.activeSlot | 0;
  if (index !== -1 && alias === undefined) {
    const cache = c.activeMapperCaches[index]!;
    const cached = cache.getCachedType(type.id);
    if (cached !== undefined) return cached;
    return instantiateTypeWithAliasMiss(c, type, mapper, undefined, isTypeParam, index, false);
  }
  return instantiateTypeWithAliasMiss(c, type, mapper, alias, isTypeParam, index, false);
}

function instantiateTypeWithAliasMiss(
  c: Checker,
  type: Type,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
  isTypeParam: boolean,
  index: number,
  checkProbe: boolean,
): Type {
  index = index | 0;
  if (isTypeParam && c.fastMode) {
    const mk = mapper.mapperKind | 0;
    if (
      mk === TypeMapperKind.Array ||
      mk === TypeMapperKind.ThisArgument ||
      mk === TypeMapperKind.IndexedArray ||
      mk === TypeMapperKind.ArrayToSingle
    )
      return getMappedType(type, mapper);
  }
  let depth = 0;
  let aliasCacheKey: string | undefined = undefined;
  if (index !== -1) {
    if (alias === undefined) {
      if (checkProbe) {
        const cached = c.activeMapperCaches[index]!.getCachedType(type.id);
        if (cached !== undefined) return cached;
      }
    } else {
      // The alias cache is keyed by the type and the alias; the key is built once, here, for the
      // lookup and the store below, since it is a string allocation on the hottest checker path.
      aliasCacheKey = type.id + aliasKey(alias);
      const cache = c.activeMapperAliasCaches[index];
      const cached = cache !== undefined ? cache.get(aliasCacheKey) : undefined;
      if (cached !== undefined) return cached;
    }
  } else {
    // Leaf TypeParameter lookup on a top-level Simple/Array/ArrayToSingle mapper cannot recurse or touch any cache.
    if (isTypeParam) {
      const mk = mapper.mapperKind | 0;
      if (mk === TypeMapperKind.Simple) {
        c.instantiationCount++;
        c.totalInstantiations++;
        const sm = mapper as SimpleTypeMapper;
        const tp = (type.objectFlags & ObjectFlags.IsDistributed) !== 0 ? (type as TypeParameter).constraint! : type;
        return tp === sm.source ? sm.target : tp;
      }
      if (mk === TypeMapperKind.Array) {
        c.instantiationCount++;
        c.totalInstantiations++;
        const am = mapper as ArrayTypeMapper;
        const sources = am.sources;
        const targets = am.targets;
        const tp = (type.objectFlags & ObjectFlags.IsDistributed) !== 0 ? (type as TypeParameter).constraint! : type;
        if (sources.length === 2)
          return tp === sources[0] ? targets[0]! : tp === sources[1] ? targets[1]! : tp;
        return am.map(tp);
      }
      if (mk === TypeMapperKind.ThisArgument) {
        c.instantiationCount++;
        c.totalInstantiations++;
        const tm = mapper as ThisArgumentTypeMapper;
        const sources = tm.sources;
        const tp = (type.objectFlags & ObjectFlags.IsDistributed) !== 0 ? (type as TypeParameter).constraint! : type;
        if (sources.length === 2)
          return tp === sources[0] ? tm.targets[0]! : tp === sources[1] ? tm.thisTarget : tp;
        return tm.map(tp);
      }
      if (mk === TypeMapperKind.IndexedArray) {
        c.instantiationCount++;
        c.totalInstantiations++;
        const tp = (type.objectFlags & ObjectFlags.IsDistributed) !== 0 ? (type as TypeParameter).constraint! : type;
        return (mapper as IndexedArrayTypeMapper).map(tp);
      }
      if (mk === TypeMapperKind.ArrayToSingle) {
        c.instantiationCount++;
        c.totalInstantiations++;
        return getMappedType(type, mapper);
      }
    }
    depth = c.activeMapperDepth | 0;
    mapper.activeSlot = depth;
    if (depth === c.activeMapperCaches.length) {
      c.activeMapperCaches.push(new ActiveMapperCache());
      c.activeMapperAliasCaches.push(undefined);
    }
    c.activeMapperDepth = depth + 1;
  }
  c.instantiationCount++;
  c.totalInstantiations++;
  const instantiationDepth = c.instantiationDepth;
  const instantiationStack = c.instantiationStack;
  if (instantiationDepth < instantiationStack.length) instantiationStack[instantiationDepth] = type;
  else instantiationStack.push(type);
  c.instantiationDepth = instantiationDepth + 1;
  const result = instantiateTypeWorker(c, type, mapper, alias);
  if (index === -1) {
    mapper.activeSlot = -1;
    c.activeMapperDepth = depth;
    const cache = c.activeMapperCaches[depth]!;
    if (cache.size !== 0) cache.clearCachedTypes();
    const aliases = c.activeMapperAliasCaches[depth];
    if (aliases !== undefined && aliases.size !== 0) aliases.clear();
  } else if (alias === undefined) {
    c.activeMapperCaches[index]!.setCachedType(type.id, result);
  } else {
    let cache = c.activeMapperAliasCaches[index];
    if (cache === undefined) {
      cache = new Map<string, Type>();
      c.activeMapperAliasCaches[index] = cache;
    }
    cache.set(aliasCacheKey!, result);
  }
  c.instantiationDepth--;
  return result;
}

/**
 * The names of the types that are instantiated three or more times on the current instantiation stack, by
 * their alias where they have one, in the order they reach the third, each once.
 */
function getCircularTypeNames(c: Checker): string[] {
  const counts = new Map<Type, number>();
  const names: string[] = [];
  const stack = c.instantiationStack;
  for (let i = 0; i < c.instantiationDepth; i++) {
    const t = stack[i]!;
    const count = (counts.get(t) ?? 0) + 1;
    counts.set(t, count);
    if (count !== 3) continue;
    const symbol = t.alias !== undefined ? t.alias.symbol : t.symbol;
    if (symbol === undefined || symbol.name.length === 0 || symbol.name.charCodeAt(0) === 0xfffe) continue;
    const name = symbolToString(c, symbol);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** `'a', 'b', 'c'`. */
export function quotedAndCommaSeparated(items: readonly string[]): string {
  return items.map((item) => "'" + item + "'").join(', ');
}

function aliasCouldContainTypeVariables(c: Checker, type: Type): boolean {
  const alias = type.alias;
  if (alias === undefined || alias.typeArguments.length === 0) return false;
  for (const t of alias.typeArguments) if (couldContainTypeVariables(c, t)) return true;
  return false;
}

/**
 * Whether `symbol` is the object type wrapping a module for a synthetic default import. Such a symbol
 * has the module's declarations, and a module is never within the scope of a type parameter.
 */
function isModuleWrapperSymbol(symbol: Symbol): boolean {
  const declaration = symbol.declaration;
  return (
    declaration !== undefined &&
    (declaration.kind === SyntaxKind.SourceFile || declaration.kind === SyntaxKind.ModuleDeclaration)
  );
}

/** Whether `type` could reference a type parameter we infer for. Cached on the type. */
export function couldContainTypeVariables(c: Checker, type: Type): boolean {
  if ((type.flags & TypeFlags.StructuredOrInstantiable) === 0) return false;
  const objectFlags = type.objectFlags;
  if ((objectFlags & ObjectFlags.CouldContainTypeVariablesComputed) !== 0)
    return (objectFlags & ObjectFlags.CouldContainTypeVariables) !== 0;
  const side = sideOf(c, type);
  if ((side.objectFlags & ObjectFlags.CouldContainTypeVariablesComputed) !== 0)
    return (side.objectFlags & ObjectFlags.CouldContainTypeVariables) !== 0;
  let result = false;
  if ((type.flags & TypeFlags.Instantiable) !== 0) result = true;
  else if ((type.flags & TypeFlags.Object) !== 0) {
    if (!isNonGenericTopLevelType(type)) {
      if ((objectFlags & ObjectFlags.Reference) !== 0) {
        if ((type as TypeReference).node !== undefined) result = true;
        else
          for (const t of getTypeArguments(c, type))
            if (couldContainTypeVariables(c, t)) {
              result = true;
              break;
            }
      } else if ((objectFlags & ObjectFlags.Anonymous) !== 0 && type.symbol !== undefined) {
        result =
          (type.symbol.flags &
            (SymbolFlags.Function |
              SymbolFlags.Method |
              SymbolFlags.Class |
              SymbolFlags.TypeLiteral |
              SymbolFlags.ObjectLiteral)) !==
            0 &&
          declarationCount(type.symbol) !== 0 &&
          !isModuleWrapperSymbol(type.symbol);
      }
      if (!result)
        result =
          (objectFlags &
            (ObjectFlags.Mapped |
              ObjectFlags.ReverseMapped |
              ObjectFlags.ObjectRestType |
              ObjectFlags.InstantiationExpressionType)) !==
          0;
    }
  } else if (
    (type.flags & TypeFlags.UnionOrIntersection) !== 0 &&
    (type.flags & TypeFlags.EnumLiteral) === 0 &&
    !isNonGenericTopLevelType(type)
  ) {
    for (const t of typesOf(type))
      if (couldContainTypeVariables(c, t)) {
        result = true;
        break;
      }
  }
  side.objectFlags |=
    ObjectFlags.CouldContainTypeVariablesComputed | (result ? ObjectFlags.CouldContainTypeVariables : 0);
  return result;
}

/** A type written through a non-generic alias declared at the top level of a file. */
function isNonGenericTopLevelType(type: Type): boolean {
  const alias = type.alias;
  if (alias === undefined || alias.typeArguments.length !== 0) return false;
  let declaration: Node | undefined;
  const sym = alias.symbol;
  const declCount = declarationCount(sym);
  for (let i = 0; i < declCount; i++) {
    const d = declarationAt(sym, i);
    if (d.kind === SyntaxKind.TypeAliasDeclaration || d.kind === SyntaxKind.JSTypeAliasDeclaration) {
      declaration = d;
      break;
    }
  }
  if (declaration === undefined) return false;
  for (let n = declaration.parent; n !== undefined; n = n.parent) {
    if (n.kind === SyntaxKind.SourceFile) return true;
    if (n.kind === SyntaxKind.ModuleDeclaration) return false;
    if (n.kind !== SyntaxKind.ModuleBlock) return false;
  }
  return false;
}

function instantiateTypeWorker(c: Checker, type: Type, mapper: TypeMapper, alias: TypeAlias | undefined): Type {
  const flags = type.flags;
  if ((flags & TypeFlags.TypeParameter) !== 0) return getMappedType(type, mapper);
  if ((flags & TypeFlags.Object) !== 0) {
    const objectFlags = type.objectFlags;
    if ((objectFlags & (ObjectFlags.Reference | ObjectFlags.Anonymous | ObjectFlags.Mapped)) === 0) return type;
    if ((objectFlags & ObjectFlags.Reference) !== 0 && (type as TypeReference).node === undefined) {
      const resolved = (type as TypeReference).resolvedTypeArguments ?? emptyTypes;
      const len = resolved.length;
      if (len === 1) {
        const t0 = resolved[0]!;
        const m0 = instantiateType(c, t0, mapper);
        if (m0 === t0) return type;
        const target = (type as TypeReference).target!;
        if ((target.objectFlags & ObjectFlags.Tuple) === 0 || ((target as TupleType).combinedFlags & ElementFlags.NonRequired) === 0)
          return createTypeReference1(c, target, m0);
        return createNormalizedTupleType(c, target as TupleType, [m0], ObjectFlags.None);
      }
      if (len === 2) {
        const t0 = resolved[0]!;
        const t1 = resolved[1]!;
        const m0 = instantiateType(c, t0, mapper);
        const m1 = instantiateType(c, t1, mapper);
        if (m0 === t0 && m1 === t1) return type;
        const target = (type as TypeReference).target!;
        if ((target.objectFlags & ObjectFlags.Tuple) === 0 || ((target as TupleType).combinedFlags & ElementFlags.NonRequired) === 0)
          return createTypeReference2(c, target, m0, m1);
        return createNormalizedTupleType(c, target as TupleType, [m0, m1], ObjectFlags.None);
      }
      const newTypeArguments = instantiateTypes(c, resolved, mapper);
      if (newTypeArguments === resolved) return type;
      return createNormalizedTypeReference(c, (type as TypeReference).target!, newTypeArguments);
    }
    if ((objectFlags & ObjectFlags.ReverseMapped) !== 0) return instantiateReverseMappedType(c, type, mapper);
    return getObjectTypeInstantiation(c, type as ObjectType, mapper, alias);
  }
  if ((flags & TypeFlags.UnionOrIntersection) !== 0) {
    let source = type;
    if ((flags & TypeFlags.Union) !== 0) {
      const origin = (type as UnionType).origin;
      if (origin !== undefined && (origin.flags & TypeFlags.UnionOrIntersection) !== 0) source = origin;
    }
    const types = typesOf(source);
    const newTypes = instantiateTypesPooled(c, types, mapper);
    const pooled = newTypes !== types;
    if (!pooled && alias?.symbol === type.alias?.symbol) return type;
    const newAlias = alias ?? instantiateTypeAlias(c, type.alias, mapper);
    const res =
      (source.flags & TypeFlags.Intersection) !== 0
        ? getIntersectionTypeEx(c, newTypes, IntersectionFlags.None, newAlias)
        : getUnionTypeEx(c, newTypes, UnionReduction.Literal, newAlias, undefined);
    if (pooled) {
      newTypes.length = 0;
      c.freeTypeLists.push(newTypes);
    }
    return res;
  }
  if ((flags & TypeFlags.Index) !== 0) return getIndexType(c, instantiateType(c, (type as IndexType).target, mapper));
  if ((flags & TypeFlags.IndexedAccess) !== 0) {
    const access = type as IndexedAccessType;
    const objectType = instantiateType(c, access.objectType, mapper);
    if (
      c.fastMode &&
      alias === undefined &&
      type.alias === undefined &&
      access.accessFlags === AccessFlags.None &&
      !c.noUncheckedIndexedAccess &&
      isTupleType(objectType) &&
      (tupleTargetOf(objectType).combinedFlags & (ElementFlags.Optional | ElementFlags.Variable)) === 0 &&
      (access.indexType.flags & TypeFlags.Intersection) !== 0
    ) {
      const idxTypes = typesOf(access.indexType);
      if (idxTypes.length === 2) {
        const t0 = idxTypes[0]!;
        const t1 = idxTypes[1]!;
        const key =
          (t0.flags & TypeFlags.Index) !== 0 &&
          (t0 as IndexType).target === access.objectType &&
          (t0 as IndexType).indexFlags === IndexFlags.None
            ? t1
            : (t1.flags & TypeFlags.Index) !== 0 &&
                (t1 as IndexType).target === access.objectType &&
                (t1 as IndexType).indexFlags === IndexFlags.None
              ? t0
              : undefined;
        if (key !== undefined) {
          const fast = tryFastTupleIndexedAccess(c, objectType, instantiateType(c, key, mapper));
          if (fast !== undefined) return fast;
        }
      }
    }
    return getIndexedAccessTypeEx(
      c,
      objectType,
      instantiateType(c, access.indexType, mapper),
      access.accessFlags,
      undefined,
      alias ?? instantiateTypeAlias(c, type.alias, mapper),
    );
  }
  if ((flags & TypeFlags.TemplateLiteral) !== 0) {
    const template = type as TemplateLiteralType;
    const srcTypes = template.types;
    const newTypes = instantiateTypesPooled(c, srcTypes, mapper);
    const pooled = newTypes !== srcTypes;
    // The result depends only on the template and the instantiated types; with union types it is
    // their cross product, so each list is expanded once.
    const hash = typeListHash(newTypes, undefined, template.id);
    let result = c.templateLiteralInstantiations.get(hash, newTypes, undefined, template.id);
    if (result !== undefined) {
      if (pooled) {
        newTypes.length = 0;
        c.freeTypeLists.push(newTypes);
      }
      return result;
    }
    result = getTemplateLiteralType(c, template.texts, newTypes);
    // A cross product that is too large reports an error at the current node each time.
    if (result !== c.errorType) c.templateLiteralInstantiations.set(hash, newTypes, undefined, template.id, result);
    else if (pooled) {
      newTypes.length = 0;
      c.freeTypeLists.push(newTypes);
    }
    return result;
  }
  if ((flags & TypeFlags.StringMapping) !== 0)
    return getStringMappingType(c, type.symbol!, instantiateType(c, (type as StringMappingType).target, mapper));
  if ((flags & TypeFlags.Conditional) !== 0)
    return getConditionalTypeInstantiationCombined(
      c,
      type as ConditionalType,
      (type as ConditionalType).mapper,
      mapper,
      false,
      alias,
    );
  if ((flags & TypeFlags.Substitution) !== 0) {
    const substitution = type as SubstitutionType;
    const newBaseType = instantiateType(c, substitution.baseType, mapper);
    if (isNoInferType(c, type)) return getNoInferType(c, newBaseType);
    const newConstraint = instantiateType(c, substitution.constraint, mapper);
    // Resolves to the base type where the conditional type resolves to its true branch.
    if ((newBaseType.flags & TypeFlags.TypeVariable) !== 0 && isGenericType(c, newConstraint))
      return getSubstitutionType(c, newBaseType, newConstraint);
    if (
      (newConstraint.flags & TypeFlags.AnyOrUnknown) !== 0 ||
      isTypeAssignableTo(c, getRestrictiveInstantiation(c, newBaseType), getRestrictiveInstantiation(c, newConstraint))
    )
      return newBaseType;
    if ((newBaseType.flags & TypeFlags.TypeVariable) !== 0) return getSubstitutionType(c, newBaseType, newConstraint);
    return getIntersectionType(c, [newConstraint, newBaseType]);
  }
  return type;
}

/** Instantiates anonymous types, deferred references, instantiation expressions and mapped types. */
function getObjectTypeInstantiation(
  c: Checker,
  type: ObjectType,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
): Type {
  const flags = type.objectFlags;
  if ((flags & ObjectFlags.WithoutOuterTypeParameters) !== 0) return type;
  if ((flags & (ObjectFlags.Reference | ObjectFlags.InstantiationExpressionType)) === 0) {
    const declaration = type.symbol!.declaration!;
    const links = c.existingNodeLinks(declaration);
    if (links !== undefined) {
      const typeParameters = links.outerTypeParameters;
      if (typeParameters !== undefined) {
        const tpLen = typeParameters.length;
        if (tpLen === 0) {
          type.objectFlags = flags | ObjectFlags.WithoutOuterTypeParameters;
          return type;
        }
        if (
          tpLen === 1 &&
          alias === undefined &&
          type.alias === undefined &&
          type.mapper === undefined &&
          (flags & ObjectFlags.SingleSignatureType) === 0
        ) {
          const target = (flags & ObjectFlags.Instantiated) !== 0 ? (type.target as ObjectType) : type;
          if ((target.objectFlags & ObjectFlags.SideState) === 0) {
            const extra = target.extra;
            const instantiations = extra !== undefined ? extra.instantiations : undefined;
            if (instantiations !== undefined) {
              const singleArg = getMappedType(typeParameters[0]!, mapper);
              const cached = instantiations.get1(singleArg);
              if (cached !== undefined) return cached;
              return getObjectTypeInstantiationMiss1(c, type, target, typeParameters, instantiations, mapper, singleArg);
            }
          }
        }
      }
    }
  }
  return getObjectTypeInstantiationFallback(c, type, mapper, alias);
}

function getObjectTypeInstantiationFallback(
  c: Checker,
  type: ObjectType,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
): Type {
  const flags = type.objectFlags;
  let declaration: Node;
  let target: ObjectType;
  if ((flags & ObjectFlags.Reference) !== 0) {
    const ex = type.extra;
    declaration = ex !== undefined ? ex.node! : undefined!;
    target = c.resolvedTypes.get(declaration.id) as ObjectType;
  } else if ((flags & ObjectFlags.InstantiationExpressionType) !== 0) {
    declaration = (type as InstantiationExpressionType).node!;
    target = (flags & ObjectFlags.Instantiated) !== 0 ? (type.target as ObjectType) : type;
  } else {
    declaration = type.symbol!.declaration!;
    target = (flags & ObjectFlags.Instantiated) !== 0 ? (type.target as ObjectType) : type;
  }
  const links = c.existingNodeLinks(declaration);
  if (links !== undefined) {
    const typeParameters = links.outerTypeParameters;
    if (typeParameters !== undefined) {
      const tpLen = typeParameters.length;
      if (tpLen === 0) {
        if ((flags & ObjectFlags.Reference) === 0) type.objectFlags = flags | ObjectFlags.WithoutOuterTypeParameters;
        return type;
      }
      if (
        alias === undefined &&
        type.alias === undefined &&
        (flags & ObjectFlags.SingleSignatureType) === 0 &&
        (target.objectFlags & ObjectFlags.SideState) === 0
      ) {
        const extra = target.extra;
        const instantiations = extra !== undefined ? extra.instantiations : undefined;
        if (instantiations !== undefined) {
          const typeMapper = type.mapper;
          if (tpLen === 1) {
            const tp = typeParameters[0]!;
            if (typeMapper !== undefined)
              return getObjectTypeInstantiationMapped1(c, type, target, typeParameters, instantiations, typeMapper, mapper, tp);
            const singleArg = getMappedType(tp, mapper);
            const cached = instantiations.get1(singleArg);
            if (cached !== undefined) return cached;
            return getObjectTypeInstantiationMiss1(c, type, target, typeParameters, instantiations, mapper, singleArg);
          }
          if (tpLen === 2) {
            const tp0 = typeParameters[0]!;
            const tp1 = typeParameters[1]!;
            if (typeMapper !== undefined)
              return getObjectTypeInstantiationMapped2(c, type, target, typeParameters, instantiations, typeMapper, mapper, tp0, tp1);
            const a0 = getMappedType(tp0, mapper);
            const a1 = getMappedType(tp1, mapper);
            const cached = instantiations.get2(a0, a1);
            if (cached !== undefined) return cached;
            return getObjectTypeInstantiationMiss2(c, type, target, typeParameters, instantiations, mapper, a0, a1);
          }
        }
      }
    }
  }
  return getObjectTypeInstantiationSlow(c, type, declaration, target, mapper, alias);
}

function getObjectTypeInstantiationMapped1(
  c: Checker,
  type: ObjectType,
  target: ObjectType,
  typeParameters: Type[],
  instantiations: TypeListCache<Type>,
  typeMapper: TypeMapper,
  mapper: TypeMapper,
  tp: Type,
): Type {
  const t1 = getMappedType(tp, typeMapper);
  const singleArg = t1 !== tp ? instantiateType(c, t1, mapper) : getMappedType(tp, mapper);
  const cached = instantiations.get1(singleArg);
  if (cached !== undefined) return cached;
  return getObjectTypeInstantiationMiss1(c, type, target, typeParameters, instantiations, mapper, singleArg);
}

function getObjectTypeInstantiationMapped2(
  c: Checker,
  type: ObjectType,
  target: ObjectType,
  typeParameters: Type[],
  instantiations: TypeListCache<Type>,
  typeMapper: TypeMapper,
  mapper: TypeMapper,
  tp0: Type,
  tp1: Type,
): Type {
  const t0 = getMappedType(tp0, typeMapper);
  const a0 = t0 !== tp0 ? instantiateType(c, t0, mapper) : getMappedType(tp0, mapper);
  const t1 = getMappedType(tp1, typeMapper);
  const a1 = t1 !== tp1 ? instantiateType(c, t1, mapper) : getMappedType(tp1, mapper);
  const cached = instantiations.get2(a0, a1);
  if (cached !== undefined) return cached;
  return getObjectTypeInstantiationMiss2(c, type, target, typeParameters, instantiations, mapper, a0, a1);
}

function finishObjectTypeInstantiation(
  c: Checker,
  type: ObjectType,
  target: ObjectType,
  typeParameters: Type[],
  instantiations: TypeListCache<Type>,
  mapper: TypeMapper,
  newAlias: TypeAlias | undefined,
  tag: number,
  hash: number,
  typeArguments: Type[],
  singleArg: Type | undefined,
  twoArg0: Type | undefined,
  twoArg1: Type | undefined,
): Type {
  let result: Type;
  let newMapper: TypeMapper =
    singleArg !== undefined ? c.getSimpleTypeMapper(typeParameters[0]!, singleArg) : newTypeMapper(typeParameters, typeArguments);
  if ((target.objectFlags & ObjectFlags.SingleSignatureType) !== 0)
    newMapper = combineTypeMappers(c, newMapper, mapper);
  if ((target.objectFlags & ObjectFlags.Reference) !== 0)
    result = createDeferredTypeReference(
      c,
      (type as TypeReference).target!,
      (type as TypeReference).node!,
      newMapper,
      newAlias,
    );
  else if ((target.objectFlags & ObjectFlags.Mapped) !== 0)
    result = instantiateMappedType(c, target as MappedType, typeParameters, newMapper, newAlias);
  else result = instantiateAnonymousType(c, target, newMapper, newAlias);
  if (singleArg !== undefined) instantiations.set1(singleArg, result);
  else if (twoArg0 !== undefined) instantiations.set2(twoArg0, twoArg1!, hash, typeArguments, result);
  else instantiations.set(hash, typeArguments, newAlias, tag, result);
  if (
    (result.flags & TypeFlags.ObjectFlagsType) !== 0 &&
    (lazyObjectFlags(c, result) & ObjectFlags.CouldContainTypeVariablesComputed) === 0
  ) {
    // Type variable containment follows from the type arguments.
    let couldContain = false;
    if (singleArg !== undefined) {
      couldContain = couldContainTypeVariables(c, singleArg);
    } else {
      for (const t of typeArguments)
        if (couldContainTypeVariables(c, t)) {
          couldContain = true;
          break;
        }
    }
    if ((result.objectFlags & (ObjectFlags.Mapped | ObjectFlags.Anonymous | ObjectFlags.Reference)) !== 0)
      sideOf(c, result).objectFlags |=
        ObjectFlags.CouldContainTypeVariablesComputed | (couldContain ? ObjectFlags.CouldContainTypeVariables : 0);
    else if (!couldContain) sideOf(c, result).objectFlags |= ObjectFlags.CouldContainTypeVariablesComputed;
  }
  return result;
}

function getObjectTypeInstantiationMiss1(
  c: Checker,
  type: ObjectType,
  target: ObjectType,
  typeParameters: Type[],
  instantiations: TypeListCache<Type>,
  mapper: TypeMapper,
  singleArg: Type,
): Type {
  return finishObjectTypeInstantiation(
    c,
    type,
    target,
    typeParameters,
    instantiations,
    mapper,
    undefined,
    0,
    0,
    emptyTypes,
    singleArg,
    undefined,
    undefined,
  );
}

function getObjectTypeInstantiationMiss2(
  c: Checker,
  type: ObjectType,
  target: ObjectType,
  typeParameters: Type[],
  instantiations: TypeListCache<Type>,
  mapper: TypeMapper,
  twoArg0: Type,
  twoArg1: Type,
): Type {
  const hash = typeListHash2(twoArg0.id | 0, twoArg1.id | 0);
  const typeArguments = c.typeLists.intern2(hash, twoArg0, twoArg1);
  return finishObjectTypeInstantiation(
    c,
    type,
    target,
    typeParameters,
    instantiations,
    mapper,
    undefined,
    0,
    hash,
    typeArguments,
    undefined,
    twoArg0,
    twoArg1,
  );
}

function getObjectTypeInstantiationSlow(
  c: Checker,
  type: ObjectType,
  declaration: Node,
  target: ObjectType,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
): Type {
  const links = c.nodeLinks(declaration);
  let typeParameters = links.outerTypeParameters;
  if (typeParameters === undefined) {
    // On first instantiation, record the type parameters in scope, reduced to those possibly referenced.
    typeParameters = getOuterTypeParameters(c, declaration, true);
    if (target.alias === undefined || target.alias.typeArguments.length === 0) {
      if ((type.objectFlags & (ObjectFlags.Reference | ObjectFlags.InstantiationExpressionType)) !== 0) {
        const referenced: Type[] = [];
        for (const tp of typeParameters) if (isTypeParameterPossiblyReferenced(c, tp, declaration)) referenced.push(tp);
        typeParameters = referenced;
      } else if ((target.symbol!.flags & (SymbolFlags.Method | SymbolFlags.TypeLiteral)) !== 0) {
        const referenced: Type[] = [];
        const sym = type.symbol!;
        const declCount = declarationCount(sym);
        for (const tp of typeParameters) {
          for (let i = 0; i < declCount; i++) {
            if (isTypeParameterPossiblyReferenced(c, tp, declarationAt(sym, i))) {
              referenced.push(tp);
              break;
            }
          }
        }
        typeParameters = referenced;
      }
    }
    links.outerTypeParameters = typeParameters;
  }
  if (typeParameters.length === 0) {
    if ((type.objectFlags & ObjectFlags.Reference) === 0) type.objectFlags |= ObjectFlags.WithoutOuterTypeParameters;
    return type;
  }
  const typeMapper = type.mapper;
  const newAlias =
    alias !== undefined ? alias : type.alias !== undefined ? instantiateTypeAlias(c, type.alias, mapper) : undefined;
  const singleSignature = (type.objectFlags & ObjectFlags.SingleSignatureType) !== 0;
  const generic = sideOf(c, target);
  let instantiations = generic.instantiations;
  if (instantiations === undefined) {
    instantiations = new TypeListCache<Type>();
    // The identity instantiation isn't the declared type itself when the type is declared in a distributive
    // context, as instantiation maps distributed type parameters back to their non-distributed form.
    if (!isInDistributiveContext(c, declaration, undefined)) {
      if (typeParameters.length === 1 && target.alias === undefined) instantiations.set1(typeParameters[0]!, target);
      else instantiations.set(typeListHash(typeParameters, target.alias, 0), typeParameters, target.alias, 0, target);
    }
    generic.instantiations = instantiations;
  }
  let typeArguments: Type[] = emptyTypes;
  let hash = 0;
  let singleArg: Type | undefined = undefined;
  let twoArg0: Type | undefined = undefined;
  let twoArg1: Type | undefined = undefined;
  const tag = singleSignature ? 1 : 0;
  const tpLen = typeParameters.length;
  if (tpLen === 1 && newAlias === undefined && !singleSignature) {
    const tp = typeParameters[0]!;
    if (typeMapper === undefined) singleArg = getMappedType(tp, mapper);
    else {
      const t1 = getMappedType(tp, typeMapper);
      singleArg = t1 !== tp ? instantiateType(c, t1, mapper) : getMappedType(tp, mapper);
    }
    const cached = instantiations.get1(singleArg);
    if (cached !== undefined) return cached;
  } else if (tpLen === 2 && newAlias === undefined && !singleSignature) {
    const tp0 = typeParameters[0]!;
    const tp1 = typeParameters[1]!;
    if (typeMapper === undefined) {
      twoArg0 = getMappedType(tp0, mapper);
      twoArg1 = getMappedType(tp1, mapper);
    } else {
      const t0 = getMappedType(tp0, typeMapper);
      twoArg0 = t0 !== tp0 ? instantiateType(c, t0, mapper) : getMappedType(tp0, mapper);
      const t1 = getMappedType(tp1, typeMapper);
      twoArg1 = t1 !== tp1 ? instantiateType(c, t1, mapper) : getMappedType(tp1, mapper);
    }
    const cached = instantiations.get2(twoArg0, twoArg1);
    if (cached !== undefined) return cached;
    hash = typeListHash2(twoArg0.id | 0, twoArg1.id | 0);
    typeArguments = c.typeLists.intern2(hash, twoArg0, twoArg1);
  } else {
    // The type arguments, mapped as `combineTypeMappers(c, type.mapper, mapper)` maps them, into a
    // list of the checker's that is copied only when the instantiation is new.
    const mapped = c.freeTypeLists.pop() ?? [];
    for (const tp of typeParameters) {
      if (typeMapper === undefined) mapped.push(getMappedType(tp, mapper));
      else {
        const t1 = getMappedType(tp, typeMapper);
        mapped.push(t1 !== tp ? instantiateType(c, t1, mapper) : getMappedType(tp, mapper));
      }
    }
    hash = typeListHash(mapped, newAlias, tag);
    const cached = instantiations.get(hash, mapped, newAlias, tag);
    if (cached !== undefined) {
      mapped.length = 0;
      c.freeTypeLists.push(mapped);
      return cached;
    }
    // The cache and the instantiation's mapper keep the type arguments.
    const listHash = newAlias === undefined && tag === 0 ? hash : typeListHash(mapped, undefined, 0);
    typeArguments = c.typeLists.intern(listHash, mapped, true);
    mapped.length = 0;
    c.freeTypeLists.push(mapped);
  }
  return finishObjectTypeInstantiation(
    c,
    type,
    target,
    typeParameters,
    instantiations,
    mapper,
    newAlias,
    tag,
    hash,
    typeArguments,
    singleArg,
    twoArg0,
    twoArg1,
  );
}

class ReferenceFinder extends NodeVisitor {
  readonly c: Checker;
  readonly tp: TypeParameter;

  constructor(c: Checker, tp: TypeParameter) {
    super();
    this.c = c;
    this.tp = tp;
  }

  visitNode(node: Node): boolean {
    return this.containsReference(node);
  }

  containsReference(node: Node): boolean {
    if ((node.flags & NodeFlags.DeferredMembers) !== 0) return true;
    const tp = this.tp;
    switch (node.kind) {
      case SyntaxKind.ThisType:
        return tp.isThisType;
      case SyntaxKind.TypeReference: {
        const args = getTypeArgumentNodes(node);
        if (
          !tp.isThisType &&
          (args === undefined || args.length === 0) &&
          getSymbolFromTypeReference(this.c, node) === tp.symbol
        )
          return true;
        break;
      }
      case SyntaxKind.TypeQuery: {
        const firstIdentifier = getFirstIdentifier((node as TypeQueryNode).exprName);
        if (
          firstIdentifier.kind !== SyntaxKind.ThisKeyword &&
          !(firstIdentifier.kind === SyntaxKind.Identifier && firstIdentifier.text === 'this')
        ) {
          const symbol = getResolvedSymbolOfIdentifier(this.c, firstIdentifier);
          const tpDeclaration = tp.symbol!.declaration!;
          let scope: Node | undefined;
          if (tpDeclaration.kind === SyntaxKind.TypeParameter) scope = tpDeclaration.parent;
          else if (tp.isThisType) scope = tpDeclaration;
          if (scope !== undefined) {
            for (let di = 0, dn = declarationCount(symbol); di < dn; di++)
              if (isNodeDescendantOf(declarationAt(symbol, di), scope)) return true;
            const args = getTypeArgumentNodes(node);
            if (args !== undefined)
              for (
                let childIndex = 0, childList = args, childEnd = childList.length | 0;
                childIndex < childEnd;
                childIndex++
              ) {
                const a = childList.slots[childList.start + childIndex]!;
                if (this.containsReference(a)) return true;
              }
            return false;
          }
        }
        return true;
      }
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.MethodSignature: {
        const returnType = getType(node);
        if (returnType === undefined && getBody(node) !== undefined) return true;
        const typeParameters = getTypeParameterNodes(node);
        if (typeParameters !== undefined)
          for (
            let childIndex = 0, childList = typeParameters, childEnd = childList.length | 0;
            childIndex < childEnd;
            childIndex++
          ) {
            const n = childList.slots[childList.start + childIndex]!;
            if (this.containsReference(n)) return true;
          }
        const parameters = getParameters(node);
        if (parameters !== undefined)
          for (
            let childIndex = 0, childList = parameters, childEnd = childList.length | 0;
            childIndex < childEnd;
            childIndex++
          ) {
            const n = childList.slots[childList.start + childIndex]!;
            if (this.containsReference(n)) return true;
          }
        return returnType !== undefined && this.containsReference(returnType);
      }
    }
    return node.forEachChild(this);
  }
}

/** Whether `node` has a reference to `tp` (or one that may be to it, such as a type query). */
export function containsTypeParameterReference(c: Checker, tp: Type, node: Node): boolean {
  return new ReferenceFinder(c, tp as TypeParameter).containsReference(node);
}

export function isNodeDescendantOf(node: Node, ancestor: Node): boolean {
  for (let n: Node | undefined = node; n !== undefined; n = n.parent) if (n === ancestor) return true;
  return false;
}

/**
 * Whether `tp` may be referenced in `node`: true without exactly one declaration, across
 * statement blocks, or for references and type queries we can't rule out.
 */
export function isTypeParameterPossiblyReferenced(c: Checker, tp: Type, node: Node): boolean {
  const typeParameter = tp as TypeParameter;
  if (tp.symbol === undefined || declarationCount(tp.symbol) !== 1) return true;
  const finder = new ReferenceFinder(c, typeParameter);
  const container = tp.symbol.declaration!.parent;
  for (let n: Node | undefined = node; n !== container; n = n.parent) {
    if (n === undefined || n.kind === SyntaxKind.Block) return true;
    if (n.kind === SyntaxKind.ConditionalType && finder.containsReference((n as ConditionalTypeNode).extendsType))
      return true;
  }
  return finder.containsReference(node);
}

export function instantiateAnonymousType(
  c: Checker,
  type: ObjectType,
  mapper: TypeMapper,
  alias: TypeAlias | undefined,
): ObjectType {
  const result = newObjectType(
    c,
    (type.objectFlags & ~(ObjectFlags.CouldContainTypeVariablesComputed | ObjectFlags.CouldContainTypeVariables)) |
      ObjectFlags.Instantiated,
    type.symbol,
  );
  if ((type.objectFlags & ObjectFlags.Mapped) !== 0) {
    const mapped = result as MappedType;
    mapped.declaration = (type as MappedType).declaration;
    // As in instantiateSignature, map the type parameter to a fresh copy.
    const original = getTypeParameterFromMappedType(c, type as MappedType);
    const fresh = cloneTypeParameter(c, original);
    mapped.typeParameter = fresh;
    mapper = combineTypeMappers(c, c.getSimpleTypeMapper(original, fresh), mapper);
    fresh.mapper = mapper;
  } else if ((type.objectFlags & ObjectFlags.InstantiationExpressionType) !== 0)
    (result as InstantiationExpressionType).node = (type as InstantiationExpressionType).node;
  const newAlias = alias ?? instantiateTypeAlias(c, type.alias, mapper);
  result.alias = newAlias;
  if (newAlias !== undefined && newAlias.typeArguments.length !== 0)
    result.objectFlags |= getPropagatingFlagsOfTypes(newAlias.typeArguments, TypeFlags.None);
  result.target = type;
  result.mapper = mapper;
  return result;
}

export function cloneTypeParameter(c: Checker, tp: Type): TypeParameter {
  const result = c.newTypeParameter(tp.symbol);
  result.target = tp;
  return result;
}

export function instantiateTypeAlias(
  c: Checker,
  alias: TypeAlias | undefined,
  mapper: TypeMapper,
): TypeAlias | undefined {
  if (alias === undefined) return undefined;
  const src = alias.typeArguments;
  const len = src.length;
  let typeArguments: Type[];
  if (len === 1) {
    const t0 = src[0]!;
    const m0 = instantiateType(c, t0, mapper);
    typeArguments = m0 === t0 ? src : c.typeLists.intern1(m0, emptyTypes, true);
  } else if (len === 2) {
    const t0 = src[0]!;
    const t1 = src[1]!;
    const m0 = instantiateType(c, t0, mapper);
    const m1 = instantiateType(c, t1, mapper);
    typeArguments =
      m0 === t0 && m1 === t1 ? src : c.typeLists.intern2(typeListHash2(m0.id | 0, m1.id | 0), m0, m1);
  } else {
    const instantiated = instantiateTypes(c, src, mapper);
    typeArguments =
      instantiated === src ? src : c.typeLists.intern(typeListHash(instantiated, undefined, 0), instantiated, false);
  }
  // The alias's type keeps its type arguments.
  return new TypeAlias(alias.symbol, typeArguments);
}

/** Like `instantiateTypes`, borrowing a scratch buffer from `c.freeTypeLists` when changed. */
function instantiateTypesPooled(c: Checker, types: Type[], mapper: TypeMapper): Type[] {
  const len = types.length;
  for (let i = 0; i < len; i++) {
    const mapped = instantiateType(c, types[i]!, mapper);
    if (mapped !== types[i]!) {
      const result = c.freeTypeLists.pop() ?? [];
      for (let j = 0; j < i; j++) result.push(types[j]!);
      result.push(mapped);
      for (let j = i + 1; j < len; j++) result.push(instantiateType(c, types[j]!, mapper));
      return result;
    }
  }
  return types;
}

/** Instantiates each type; returns `types` itself when nothing changed. */
export function instantiateTypes(c: Checker, types: Type[], mapper: TypeMapper | undefined): Type[] {
  if (mapper === undefined) return types;
  for (let i = 0; i < types.length; i++) {
    const mapped = instantiateType(c, types[i]!, mapper);
    if (mapped !== types[i]!) {
      if (types.length === 1) return [mapped];
      if (types.length === 2) return i === 0 ? [mapped, instantiateType(c, types[1]!, mapper)] : [types[0]!, mapped];
      const result: Type[] = [];
      for (let j = 0; j < i; j++) result.push(types[j]!);
      result.push(mapped);
      for (let j = i + 1; j < types.length; j++) result.push(instantiateType(c, types[j]!, mapper));
      return result;
    }
  }
  return types;
}

export function instantiateSymbols(c: Checker, symbols: Symbol[], mapper: TypeMapper): Symbol[] {
  const len = symbols.length;
  for (let i = 0; i < len; i++) {
    const mapped = instantiateSymbol(c, symbols[i]!, mapper);
    if (mapped !== symbols[i]!) {
      if (len === 1) return [mapped];
      if (len === 2) return i === 0 ? [mapped, instantiateSymbol(c, symbols[1]!, mapper)] : [symbols[0]!, mapped];
      const result: Symbol[] = [];
      for (let j = 0; j < i; j++) result.push(symbols[j]!);
      result.push(mapped);
      for (let j = i + 1; j < len; j++) result.push(instantiateSymbol(c, symbols[j]!, mapper));
      return result;
    }
  }
  return symbols;
}

export function instantiateSignatures(c: Checker, signatures: Signature[], mapper: TypeMapper): Signature[] {
  const len = signatures.length;
  for (let i = 0; i < len; i++) {
    const mapped = instantiateSignature(c, signatures[i]!, mapper);
    if (mapped !== signatures[i]!) {
      if (len === 1) return [mapped];
      if (len === 2)
        return i === 0 ? [mapped, instantiateSignature(c, signatures[1]!, mapper)] : [signatures[0]!, mapped];
      const result: Signature[] = [];
      for (let j = 0; j < i; j++) result.push(signatures[j]!);
      result.push(mapped);
      for (let j = i + 1; j < len; j++) result.push(instantiateSignature(c, signatures[j]!, mapper));
      return result;
    }
  }
  return signatures;
}

export function instantiateIndexInfos(c: Checker, infos: IndexInfo[], mapper: TypeMapper): IndexInfo[] {
  for (let i = 0; i < infos.length; i++) {
    const mapped = instantiateIndexInfo(c, infos[i]!, mapper);
    if (mapped !== infos[i]!) {
      const result = infos.slice(0, i);
      result.push(mapped);
      for (let j = i + 1; j < infos.length; j++) result.push(instantiateIndexInfo(c, infos[j]!, mapper));
      return result;
    }
  }
  return infos;
}

export function instantiateIndexInfo(c: Checker, info: IndexInfo, mapper: TypeMapper): IndexInfo {
  const valueType = instantiateType(c, info.valueType, mapper);
  if (valueType === info.valueType) return info;
  return new IndexInfo(info.keyType, valueType, info.isReadonly, info.declaration, info.components);
}

export function instantiateSignature(c: Checker, sig: Signature, mapper: TypeMapper): Signature {
  return instantiateSignatureEx(c, sig, mapper, mapper === c.permissiveMapper);
}

export function instantiateSignatureEx(
  c: Checker,
  sig: Signature,
  mapper: TypeMapper,
  eraseTypeParameters: boolean,
): Signature {
  let freshTypeParameters: Type[] = emptyTypes;
  if (sig.typeParameters.length !== 0 && !eraseTypeParameters) {
    // Map the type parameters to fresh copies, which keep the mapper for their constraints.
    freshTypeParameters = [];
    for (const tp of sig.typeParameters) freshTypeParameters.push(cloneTypeParameter(c, tp));
    const freshMapper =
      sig.typeParameters.length === 1
        ? c.getSimpleTypeMapper(sig.typeParameters[0]!, freshTypeParameters[0]!)
        : newTypeMapper(sig.typeParameters, freshTypeParameters);
    mapper = combineTypeMappers(c, freshMapper, mapper);
    for (const tp of freshTypeParameters) (tp as TypeParameter).mapper = mapper;
  }
  // The return type and predicate are computed lazily so inferences aren't fixed early.
  const result = c.newSignature(
    sig.flags & 0x14f,
    sig.declaration,
    freshTypeParameters,
    sig.thisParameter !== undefined ? instantiateSymbol(c, sig.thisParameter, mapper) : undefined,
    instantiateSymbols(c, sig.parameters, mapper),
    undefined,
    sig.minArgumentCount,
  );
  result.target = sig;
  result.mapper = mapper;
  return result;
}

export function instantiateSymbol(c: Checker, symbol: Symbol, mapper: TypeMapper): Symbol {
  return keepsSymbolUnderInstantiation(c, symbol, mapper) ? symbol : newInstantiatedSymbol(c, symbol, mapper);
}

/**
 * Whether `instantiateSymbol` returns `symbol` itself. This depends on whether the type of `symbol`
 * is resolved yet, so lazily instantiated members record it when tsgo would instantiate them.
 */
export function keepsSymbolUnderInstantiation(c: Checker, symbol: Symbol, mapper: TypeMapper): boolean {
  if (mapperMapsThisOnly(mapper) && isThisless(symbol)) {
    getSymbolId(symbol);
    return true;
  }
  return keepsSymbolTypeUnderInstantiation(c, symbol);
}

/**
 * Whether the resolved type of `symbol` (and its write type) can't change under instantiation, so that
 * `instantiateSymbol` keeps it whatever the mapper. Once true, it stays true: types are resolved once.
 */
export function keepsSymbolTypeUnderInstantiation(c: Checker, symbol: Symbol): boolean {
  if (symbol instanceof InstantiatedSymbol) {
    const type = symbol.instType;
    if (type !== undefined && !couldContainTypeVariables(c, type)) {
      if ((symbol.flags & SymbolFlags.SetAccessor) === 0) return true;
      const writeType = symbol.instWriteType;
      if (writeType !== undefined && !couldContainTypeVariables(c, writeType)) return true;
    }
    return false;
  }
  const sid = symbol.id | 0;
  if (sid === 0) return false;
  const type = c.symbolTypes.get(sid);
  if (type !== undefined && !couldContainTypeVariables(c, type)) {
    if ((symbol.flags & SymbolFlags.SetAccessor) === 0) return true;
    const writeType = c.existingSymbolLinks(symbol)?.writeType;
    if (writeType !== undefined && !couldContainTypeVariables(c, writeType)) return true;
  }
  return false;
}

/**
 * Tri-state version of `keepsSymbolTypeUnderInstantiation`:
 * `1` = permanently kept, `-1` = permanently instantiated (resolved type contains type variables),
 * `0` = pending (read or setter write type not yet resolved).
 */
export function settledKeepsSymbolType(c: Checker, symbol: Symbol): number {
  if (symbol instanceof InstantiatedSymbol) {
    const type = symbol.instType;
    if (type === undefined) return 0;
    if (couldContainTypeVariables(c, type)) return -1;
    if ((symbol.flags & SymbolFlags.SetAccessor) === 0) return 1;
    const writeType = symbol.instWriteType;
    if (writeType === undefined) return 0;
    return couldContainTypeVariables(c, writeType) ? -1 : 1;
  }
  const sid = symbol.id | 0;
  if (sid === 0) return 0;
  const type = c.symbolTypes.get(sid);
  if (type === undefined) return 0;
  if (couldContainTypeVariables(c, type)) return -1;
  if ((symbol.flags & SymbolFlags.SetAccessor) === 0) return 1;
  const writeType = c.existingSymbolLinks(symbol)?.writeType;
  if (writeType === undefined) return 0;
  return couldContainTypeVariables(c, writeType) ? -1 : 1;
}

/** The instantiated copy of `symbol` that `instantiateSymbol` creates when it doesn't keep it. */
export function newInstantiatedSymbol(c: Checker, symbol: Symbol, mapper: TypeMapper): Symbol {
  if (symbol instanceof InstantiatedSymbol) {
    // Instantiate the original with combined mappers, preserving identities.
    mapper = combineTypeMappers(c, symbol.instMapper, mapper);
    symbol = symbol.instTarget;
  } else if ((symbol.checkFlags & CheckFlags.Instantiated) !== 0) {
    const symbolId = getSymbolId(symbol);
    symbol = c.symbolTargets.get(symbolId)!;
    mapper = combineTypeMappers(c, c.symbolMappers.get(symbolId), mapper);
  }
  const result = c.newInstantiatedSymbol(symbol.flags, symbol.name, symbol, mapper);
  result.initInstantiatedFrom(symbol);
  if (c.symbolNameTypes.size !== 0) {
    const sid = symbol.id | 0;
    if (sid !== 0) {
      const nameType = c.symbolNameTypes.get(sid);
      if (nameType !== undefined) c.symbolNameTypes.set(getSymbolId(result), nameType);
    }
  }
  return result;
}

/** Conservatively, whether a parameter or member's type can't reference `this`. */
export function isThisless(symbol: Symbol): boolean {
  if (declarationCount(symbol) !== 1) return false;
  const declaration = symbol.declaration!;
  switch (declaration.kind) {
    case SyntaxKind.Parameter:
    case SyntaxKind.PropertyDeclaration:
    case SyntaxKind.PropertySignature:
      return isThislessVariableLikeDeclaration(declaration);
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.MethodSignature:
    case SyntaxKind.Constructor:
    case SyntaxKind.GetAccessor:
    case SyntaxKind.SetAccessor:
      return isThislessFunctionLikeDeclaration(declaration);
  }
  return false;
}

function isThislessVariableLikeDeclaration(node: Node): boolean {
  const typeNode = getType(node);
  return typeNode !== undefined ? isThislessType(typeNode) : getInitializer(node) === undefined;
}

function isThislessType(node: Node): boolean {
  switch (node.kind) {
    case SyntaxKind.AnyKeyword:
    case SyntaxKind.UnknownKeyword:
    case SyntaxKind.StringKeyword:
    case SyntaxKind.NumberKeyword:
    case SyntaxKind.BigIntKeyword:
    case SyntaxKind.BooleanKeyword:
    case SyntaxKind.SymbolKeyword:
    case SyntaxKind.ObjectKeyword:
    case SyntaxKind.VoidKeyword:
    case SyntaxKind.UndefinedKeyword:
    case SyntaxKind.NeverKeyword:
    case SyntaxKind.LiteralType:
      return true;
    case SyntaxKind.ArrayType:
      return isThislessType((node as ArrayTypeNode).elementType);
    case SyntaxKind.TypeReference: {
      const args = getTypeArgumentNodes(node);
      if (args !== undefined)
        for (
          let childIndex = 0, childList = args, childEnd = childList.length | 0;
          childIndex < childEnd;
          childIndex++
        ) {
          const a = childList.slots[childList.start + childIndex]!;
          if (!isThislessType(a)) return false;
        }
      return true;
    }
  }
  return false;
}

function isThislessFunctionLikeDeclaration(node: Node): boolean {
  const returnType = getType(node);
  if (node.kind !== SyntaxKind.Constructor && (returnType === undefined || !isThislessType(returnType))) return false;
  const parameters = getParameters(node);
  if (parameters !== undefined)
    for (
      let childIndex = 0, childList = parameters, childEnd = childList.length | 0;
      childIndex < childEnd;
      childIndex++
    ) {
      const p = childList.slots[childList.start + childIndex]!;
      if (!isThislessVariableLikeDeclaration(p)) return false;
    }
  const typeParameters = getTypeParameterNodes(node);
  if (typeParameters !== undefined)
    for (
      let childIndex = 0, childList = typeParameters, childEnd = childList.length | 0;
      childIndex < childEnd;
      childIndex++
    ) {
      const tp = childList.slots[childList.start + childIndex]!;
      const constraint = (tp as TypeParameterDeclaration).constraint;
      if (constraint !== undefined && !isThislessType(constraint)) return false;
    }
  return true;
}

// ---- Restrictive instantiation

export function getRestrictiveInstantiation(c: Checker, type: Type): Type {
  if ((type.flags & (TypeFlags.Primitive | TypeFlags.AnyOrUnknown | TypeFlags.Never)) !== 0) return type;
  const key = cachedTypeKey(CachedTypeKind.RestrictiveInstantiation, type.id);
  const cached = c.cachedTypesById.get(key);
  if (cached !== undefined) return cached;
  const result = instantiateType(c, type, c.restrictiveMapper);
  c.cachedTypesById.set(key, result);
  // A restrictive instance is its own restrictive instance.
  c.cachedTypesById.set(cachedTypeKey(CachedTypeKind.RestrictiveInstantiation, result.id), result);
  return result;
}

export function isRestrictiveInstance(c: Checker, type: Type): boolean {
  return c.cachedTypesById.get(cachedTypeKey(CachedTypeKind.RestrictiveInstantiation, type.id)) === type;
}

function getRestrictiveTypeParameter(c: Checker, tp: TypeParameter): Type {
  const constraint = tp.constraint ?? sideOfIfAny(c, tp)?.constraint;
  if ((constraint === undefined && getConstraintDeclaration(tp) === undefined) || constraint === c.noConstraintType)
    return tp;
  const key = cachedTypeKey(CachedTypeKind.RestrictiveTypeParameter, tp.id);
  const cached = c.cachedTypesById.get(key);
  if (cached !== undefined) return cached;
  const result = c.newTypeParameter(tp.symbol);
  result.constraint = c.noConstraintType;
  c.cachedTypesById.set(key, result);
  return result;
}

export { Signature };
