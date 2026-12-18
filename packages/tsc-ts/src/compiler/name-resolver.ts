// Name resolution: finds the symbol a name refers to by walking up the scopes from a location.
//
// The checker subclasses `NameResolver` to resolve aliases and merged symbols, report errors
// and record uses; the defaults here only read the binder's tables.
import {
  ArrowFunction,
  BindingElement,
  Block,
  ConditionalTypeNode,
  ExportSpecifier,
  ExpressionWithTypeArguments,
  FunctionDeclaration,
  FunctionExpression,
  HeritageClause,
  InferTypeNode,
  MethodDeclaration,
  ModifierFlags,
  ModuleDeclaration,
  type Node,
  NodeFlags,
  NodeVisitor,
  ParameterDeclaration,
  type SourceFile,
  Tristate,
  getAsteriskToken,
  getBody,
  getLocalSymbol,
  getLocals,
  getModuleSpecifier,
  getName,
  getParameters,
  getSymbol,
  getText,
  getType,
} from './ast.js';
import { isFunctionLike, isFunctionLikeDeclarationKind, isInJSFile, isRequireCall } from './ast-utilities.js';
import {
  findConstructorDeclaration,
  getDeclarationOfKind,
  getImmediatelyInvokedFunctionExpression,
  getSourceFileOfNode,
  hasSyntacticModifier,
  hasStaticModifier,
  isClassElement,
  isClassLike,
  isConstAssertion,
  isExternalOrCommonJSModule,
  isGlobalSourceFile,
  isNullishCoalesce,
  isOptionalChain,
  isPartOfParameterDeclaration,
  isStatic,
  isTypeNodeKind,
} from './binder-utilities.js';
import { type DiagnosticMessage, Diagnostics } from './diagnostics.js';
import {
  type CompilerOptions,
  getEmitScriptTarget,
  getIsolatedModules,
  getUseDefineForClassFields,
} from './options.js';
import { SyntaxKind } from './syntax-kind.js';
import { ScriptTarget } from './types.js';
import { declarationAt, declarationCount, getDeclarations, InternalSymbolName, Symbol, SymbolFlags, type SymbolTable } from './symbol.js';

export class NameResolver {
  readonly compilerOptions: CompilerOptions;
  /** The global symbol table; empty unless the checker sets it. */
  globals: SymbolTable;
  argumentsSymbol: Symbol | undefined;
  requireSymbol: Symbol | undefined;
  /** True for subclasses whose `lookup` produces fallback results (e.g. spelling suggestions) on table misses. */
  protected interceptsMisses: boolean;
  /** True when unmerged symbols matching `meaning` can bypass virtual `lookupFound` (CheckerNameResolver). */
  protected fastUnmergedLookup: boolean;
  /** Upper bound of merged symbol ids; symbols with id === 0 or id > maxMergedSymbolId are unmerged. */
  maxMergedSymbolId: number;
  /** Bounded 16 KiB bitset filter for merged symbols (shared with `Checker.mergedSymbolBits`). */
  mergedSymbolBits: Uint32Array | undefined;
  /** When true, `resolve` defers `symbolReferenced`/`onSuccessfullyResolvedSymbol` to direct calls in `resolveName`. */
  protected deferResolvedHook: boolean;
  /** Bit 0: `symbolReferenced` pending; Bit 1: `onSuccessfullyResolvedSymbol` pending. */
  resolvedPendingFlags: number;
  resolvedLastLocation: Node | undefined;
  resolvedAssociatedDecl: Node | undefined;
  resolvedWithinDeferred: boolean;

  constructor(compilerOptions: CompilerOptions) {
    this.compilerOptions = compilerOptions;
    this.globals = new Map<string, Symbol>();
    this.argumentsSymbol = undefined;
    this.requireSymbol = undefined;
    this.interceptsMisses = false;
    this.fastUnmergedLookup = false;
    this.maxMergedSymbolId = 0x7fffffff | 0;
    this.mergedSymbolBits = undefined;
    this.deferResolvedHook = false;
    this.resolvedPendingFlags = 0 | 0;
    this.resolvedLastLocation = undefined;
    this.resolvedAssociatedDecl = undefined;
    this.resolvedWithinDeferred = false;
  }

  // Hooks

  /** The symbol of `name` in `symbols` with a `meaning`. Ignores aliases and merging by default. */
  lookup(symbols: SymbolTable, name: string, meaning: SymbolFlags): Symbol | undefined {
    if (meaning === SymbolFlags.None || symbols.size === 0) return undefined;
    const symbol = symbols.get(name);
    return symbol !== undefined ? this.lookupFound(symbol, meaning) : undefined;
  }

  /** Checks a raw symbol already found in a table against `meaning`, avoiding virtual calls on misses. */
  lookupFound(symbol: Symbol, meaning: SymbolFlags): Symbol | undefined {
    return (symbol.flags & meaning) !== 0 ? symbol : undefined;
  }

  /** The (merged) symbol of a declaration. */
  getSymbolOfDeclaration(node: Node): Symbol | undefined {
    return symbolOfNode(node);
  }

  /** Reports an error; the default reports nothing. */
  error(_location: Node, _message: DiagnosticMessage, _args: readonly string[]): void {}

  symbolReferenced(_symbol: Symbol, _meaning: SymbolFlags): void {}

  /** Whether a function's parameters need their own scope, cached per function; Unknown if not cached. */
  getRequiresScopeChangeCache(_node: Node): Tristate {
    return Tristate.Unknown;
  }

  setRequiresScopeChangeCache(_node: Node, _value: Tristate): void {}

  /** Handles a reference from a property initializer to a constructor local; true to resolve to nothing. */
  onPropertyWithInvalidInitializer(
    _location: Node,
    _name: string,
    _declaration: Node,
    _result: Symbol | undefined,
  ): boolean {
    return false;
  }

  /** Reports a failed lookup; `location` is undefined for global lookups. */
  onFailedToResolveSymbol(
    _location: Node | undefined,
    _name: string,
    _meaning: SymbolFlags,
    _message: DiagnosticMessage,
  ): void {}

  /** Checks a successful lookup; `location` is undefined for global lookups. */
  onSuccessfullyResolvedSymbol(
    _location: Node | undefined,
    _result: Symbol,
    _meaning: SymbolFlags,
    _lastLocation: Node | undefined,
    _associatedDeclarationForContainingInitializerOrBindingName: Node | undefined,
    _withinDeferredContext: boolean,
  ): void {}

  /** The symbol for `arguments`; the default is a transient property symbol. */
  getArgumentsSymbol(): Symbol {
    let symbol = this.argumentsSymbol;
    if (symbol === undefined) {
      symbol = new Symbol(SymbolFlags.Property | SymbolFlags.Transient, 'arguments');
      this.argumentsSymbol = symbol;
    }
    return symbol;
  }

  /**
   * Resolves `name` with `meaning` from `location`. With a `nameNotFoundMessage`, reports
   * through the hooks; `isUse` counts it as a reference.
   */
  resolve(
    location: Node | undefined,
    name: string,
    meaning: SymbolFlags,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    isUse: boolean,
    excludeGlobals: boolean,
  ): Symbol | undefined {
    meaning = meaning | 0;
    let result: Symbol | undefined;
    let lastLocation: Node | undefined;
    let lastSelfReferenceLocation: Node | undefined;
    let propertyWithInvalidInitializer: Node | undefined;
    let associatedDeclarationForContainingInitializerOrBindingName: Node | undefined;
    let withinDeferredContext = false;
    // For did-you-mean suggestions, which start at the original location.
    const originalLocation = location;
    const interceptsMisses = this.interceptsMisses;
    const mergedBits = this.mergedSymbolBits;
    const trackDeferred = nameNotFoundMessage !== undefined && (meaning & SymbolFlags.Value) === SymbolFlags.Value;
    const stops = resolveStopsAt;
    let current = location;
    loop: while (current !== undefined) {
      // An ancestor of a kind nothing below reads (an expression, or a block with no locals) is only stepped over.
      let kind = current.kind | 0;
      let stop = stops[kind]! | 0;
      while (stop === 0 || (kind === SyntaxKind.Block && (current as Block).locals === undefined)) {
        lastLocation = current;
        current = current.parent;
        if (current === undefined) break loop;
        kind = current.kind | 0;
        stop = stops[kind]! | 0;
      }
      // `const` in `as const` is the expression's constant type, not a lookup.
      if ((stop & StopFlags.ConstAssert) !== 0 && name === 'const' && isConstAssertion(current)) return undefined;
      // From the name of a namespace or enum, skip its own scope: its locals could conflict.
      if (
        (stop & StopFlags.SkipOwnName) !== 0 &&
        lastLocation !== undefined &&
        getName(current) === lastLocation
      ) {
        lastLocation = current;
        current = current.parent;
        if (current === undefined) break;
        kind = current.kind | 0;
        stop = stops[kind]! | 0;
        if (stop === 0) continue;
      }
      if ((stop & StopFlags.HasLocals) !== 0) {
        const locals =
          kind === SyntaxKind.Block
            ? (current as Block).locals
            : kind === SyntaxKind.SourceFile
              ? (current as SourceFile).locals
              : kind === SyntaxKind.FunctionDeclaration
                ? (current as FunctionDeclaration).locals
                : kind === SyntaxKind.ArrowFunction
                  ? (current as ArrowFunction).locals
                  : kind === SyntaxKind.MethodDeclaration
                    ? (current as MethodDeclaration).locals
                    : getLocalsOf(current);
        // Locals of a global source file are merged into the globals.
        if (locals !== undefined && (kind !== SyntaxKind.SourceFile || !isGlobalSourceFile(current))) {
          if (interceptsMisses) {
            result = this.lookup(locals, name, meaning);
          } else if (locals.size !== 0 && meaning !== SymbolFlags.None) {
            const raw = locals.get(name);
            if (raw === undefined) {
              result = undefined;
            } else if (
              this.fastUnmergedLookup &&
              (raw.id === 0 ||
                raw.id > this.maxMergedSymbolId ||
                (mergedBits !== undefined && (mergedBits[(raw.id >>> 5) & 4095]! & (1 << (raw.id & 31))) === 0))
            ) {
              if ((meaning & SymbolFlags.All) === 0) {
                result = undefined;
              } else if ((raw.flags & meaning) !== 0) {
                result = raw;
              } else if ((raw.flags & SymbolFlags.Alias) === 0) {
                result = undefined;
              } else {
                result = this.lookupFound(raw, meaning);
              }
            } else {
              result = this.lookupFound(raw, meaning);
            }
          }
          if (result !== undefined) {
            if (
              kind === SyntaxKind.Block ||
              kind === SyntaxKind.SourceFile ||
              this.shouldUseLocalResult(current, kind, lastLocation, result, meaning)
            )
              break loop;
            result = undefined;
          }
        }
        // A Block only carries locals; after probing it, no other stop flag applies.
        if (kind === SyntaxKind.Block) {
          lastLocation = current;
          current = current.parent;
          continue;
        }
      }
      if (trackDeferred && !withinDeferredContext && (stop & StopFlags.Deferred) !== 0) {
        withinDeferredContext = isDeferredContext(current, lastLocation);
      }
      if ((stop & StopFlags.Arguments) !== 0 && (meaning & SymbolFlags.Variable) !== 0 && name === 'arguments') {
        result = this.getArgumentsSymbol();
        break loop;
      }
      if ((stop & StopFlags.SwitchCase) !== 0) switch (kind) {
        case SyntaxKind.SourceFile:
        case SyntaxKind.ModuleDeclaration: {
          if (kind === SyntaxKind.SourceFile && !isExternalOrCommonJSModule(current as SourceFile)) break;
          if (
            kind === SyntaxKind.ModuleDeclaration &&
            (current as ModuleDeclaration).attributes !== undefined &&
            lastLocation === (current as ModuleDeclaration).attributes
          )
            break;
          result = this.resolveModuleExports(current, name, meaning, interceptsMisses);
          if (result !== undefined) break loop;
          break;
        }
        case SyntaxKind.EnumDeclaration: {
          result = this.resolveEnumMember(current, name, meaning, nameNotFoundMessage, originalLocation);
          if (result !== undefined) break loop;
          break;
        }
        case SyntaxKind.PropertyDeclaration:
          if (this.hasInvalidPropertyInitializerRef(current, name, meaning)) propertyWithInvalidInitializer = current;
          break;
        case SyntaxKind.ClassDeclaration:
        case SyntaxKind.ClassExpression:
        case SyntaxKind.InterfaceDeclaration: {
          result = this.resolveClassOrInterface(
            current,
            lastLocation,
            name,
            meaning,
            interceptsMisses,
            nameNotFoundMessage,
            originalLocation,
          );
          if (result !== undefined) {
            if (result === staticTypeParamError) return undefined;
            break loop;
          }
          break;
        }
        case SyntaxKind.ExpressionWithTypeArguments:
          if (this.checkExtendsTypeParamConflict(current, lastLocation, name, meaning, nameNotFoundMessage, originalLocation))
            return undefined;
          break;
        case SyntaxKind.ComputedPropertyName:
          if (this.checkComputedPropTypeParamConflict(current, name, meaning, nameNotFoundMessage, originalLocation))
            return undefined;
          break;
        case SyntaxKind.FunctionExpression: {
          const functionName = (current as FunctionExpression).name;
          if ((meaning & SymbolFlags.Function) !== 0 && functionName !== undefined && name === functionName.text) {
            result = symbolOfNode(current);
            break loop;
          }
          break;
        }
        case SyntaxKind.Decorator: {
          // Decorators resolve at the class: a parameter's at its class member, a member's at the class.
          let parent = current.parent;
          if (parent !== undefined && parent.kind === SyntaxKind.Parameter) {
            current = parent;
            parent = current.parent;
          }
          if (parent !== undefined && (isClassElement(parent) || parent.kind === SyntaxKind.ClassDeclaration))
            current = parent;
          break;
        }
        case SyntaxKind.Parameter: {
          const parameter = current as ParameterDeclaration;
          if (
            lastLocation !== undefined &&
            (lastLocation === parameter.initializer ||
              (lastLocation === parameter.name && isBindingPattern(lastLocation))) &&
            associatedDeclarationForContainingInitializerOrBindingName === undefined
          )
            associatedDeclarationForContainingInitializerOrBindingName = current;
          break;
        }
        case SyntaxKind.BindingElement: {
          const element = current as BindingElement;
          if (
            lastLocation !== undefined &&
            (lastLocation === element.initializer ||
              (lastLocation === element.name && isBindingPattern(lastLocation))) &&
            isPartOfParameterDeclaration(current) &&
            associatedDeclarationForContainingInitializerOrBindingName === undefined
          )
            associatedDeclarationForContainingInitializerOrBindingName = current;
          break;
        }
        case SyntaxKind.InferType:
          if ((meaning & SymbolFlags.TypeParameter) !== 0) {
            const typeParameter = (current as InferTypeNode).typeParameter;
            if (name === typeParameter.name.text) {
              result = symbolOfNode(typeParameter);
              break loop;
            }
          }
          break;
        case SyntaxKind.ExportSpecifier: {
          // `export { a as b } from "m"`: `a` resolves outside this module.
          const specifier = current as ExportSpecifier;
          const exportDeclaration = current.parent!.parent!;
          if (
            lastLocation !== undefined &&
            lastLocation === specifier.propertyName &&
            getModuleSpecifier(exportDeclaration) !== undefined
          )
            current = exportDeclaration.parent!;
          break;
        }
      }
      if (
        isUse &&
        (stop & StopFlags.SelfRef) !== 0 &&
        (current.kind !== SyntaxKind.Parameter || (lastLocation !== undefined && lastLocation === getName(current)))
      )
        lastSelfReferenceLocation = current;
      lastLocation = current;
      current = current.parent;
    }
    // A use from inside the declaration it resolves to is a self-reference, not a use.
    let pendingFlags = 0;
    if (
      isUse &&
      result !== undefined &&
      (lastSelfReferenceLocation === undefined || result !== symbolOfNode(lastSelfReferenceLocation))
    ) {
      if (this.deferResolvedHook && propertyWithInvalidInitializer === undefined) pendingFlags = 1;
      else this.symbolReferenced(result, meaning);
    }
    if (result === undefined && !excludeGlobals) {
      const globalMeaning = meaning | SymbolFlags.GlobalLookup;
      if (interceptsMisses) {
        result = this.lookup(this.globals, name, globalMeaning);
      } else if (this.globals.size !== 0) {
        const rawGlobal = this.globals.get(name);
        if (rawGlobal === undefined) {
          result = undefined;
        } else if (
          this.fastUnmergedLookup &&
          (rawGlobal.id === 0 ||
            rawGlobal.id > this.maxMergedSymbolId ||
            (mergedBits !== undefined && (mergedBits[(rawGlobal.id >>> 5) & 4095]! & (1 << (rawGlobal.id & 31))) === 0))
        ) {
          if ((globalMeaning & SymbolFlags.All) === 0) {
            result = undefined;
          } else if ((rawGlobal.flags & globalMeaning) !== 0) {
            result = rawGlobal;
          } else if ((rawGlobal.flags & SymbolFlags.Alias) === 0) {
            result = undefined;
          } else {
            result = this.lookupFound(rawGlobal, globalMeaning);
          }
        } else {
          result = this.lookupFound(rawGlobal, globalMeaning);
        }
      }
    }
    if (result !== undefined) {
      if (nameNotFoundMessage !== undefined) {
        if (this.deferResolvedHook && propertyWithInvalidInitializer === undefined) {
          this.resolvedLastLocation = lastLocation;
          this.resolvedAssociatedDecl = associatedDeclarationForContainingInitializerOrBindingName;
          this.resolvedWithinDeferred = withinDeferredContext;
          this.resolvedPendingFlags = (pendingFlags | 2) | 0;
          return result;
        }
        return this.finishResolvePostLoop(
          result,
          originalLocation,
          name,
          meaning,
          nameNotFoundMessage,
          propertyWithInvalidInitializer,
          lastLocation,
          associatedDeclarationForContainingInitializerOrBindingName,
          withinDeferredContext,
          pendingFlags,
        );
      }
      if (pendingFlags !== 0) this.resolvedPendingFlags = pendingFlags | 0;
      return result;
    }
    return this.finishResolvePostLoop(
      result,
      originalLocation,
      name,
      meaning,
      nameNotFoundMessage,
      propertyWithInvalidInitializer,
      lastLocation,
      associatedDeclarationForContainingInitializerOrBindingName,
      withinDeferredContext,
      pendingFlags,
    );
  }

  private shouldUseLocalResult(
    current: Node,
    kind: number,
    lastLocation: Node | undefined,
    result: Symbol,
    meaning: SymbolFlags,
  ): boolean {
    if (
      kind === SyntaxKind.ModuleDeclaration &&
      (current as ModuleDeclaration).attributes !== undefined &&
      lastLocation === (current as ModuleDeclaration).attributes
    ) {
      return false;
    }
    if (isFunctionLike(current) && lastLocation !== undefined && lastLocation !== getBody(current)) {
      let useResult = true;
      if ((meaning & result.flags & SymbolFlags.Type) !== 0 && lastLocation.kind !== SyntaxKind.JSDoc) {
        useResult =
          (result.flags & SymbolFlags.TypeParameter) !== 0 &&
          ((lastLocation.flags & NodeFlags.Synthesized) !== 0 ||
            lastLocation === getType(current) ||
            lastLocation.kind === SyntaxKind.Parameter ||
            lastLocation.kind === SyntaxKind.JSDocParameterTag ||
            lastLocation.kind === SyntaxKind.JSDocReturnTag ||
            lastLocation.kind === SyntaxKind.TypeParameter);
      }
      if ((meaning & result.flags & (SymbolFlags.Variable | SymbolFlags.Function)) !== 0) {
        if (this.useOuterVariableScopeInParameter(result, current, lastLocation)) useResult = false;
        else if ((result.flags & SymbolFlags.FunctionScopedVariable) !== 0) {
          useResult =
            lastLocation.kind === SyntaxKind.Parameter ||
            (lastLocation.flags & NodeFlags.Synthesized) !== 0 ||
            (lastLocation === getType(current) && isInParameter(result.valueDeclaration));
        }
      }
      return useResult;
    }
    if (current instanceof ConditionalTypeNode) {
      return lastLocation === (current as ConditionalTypeNode).trueType;
    }
    return true;
  }

  private hasInvalidPropertyInitializerRef(current: Node, name: string, meaning: SymbolFlags): boolean {
    if (!isStatic(current)) {
      const ctor = findConstructorDeclaration(current.parent!);
      if (ctor !== undefined) {
        const ctorLocals = getLocalsOf(ctor);
        if (ctorLocals !== undefined && this.lookup(ctorLocals, name, meaning & SymbolFlags.Value) !== undefined)
          return true;
      }
    }
    return false;
  }

  private checkExtendsTypeParamConflict(
    current: Node,
    lastLocation: Node | undefined,
    name: string,
    meaning: SymbolFlags,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    originalLocation: Node | undefined,
  ): boolean {
    const heritage = current.parent!;
    if (
      lastLocation === (current as ExpressionWithTypeArguments).expression &&
      heritage instanceof HeritageClause &&
      (heritage as HeritageClause).token === SyntaxKind.ExtendsKeyword
    ) {
      const container = (heritage as HeritageClause).parent!;
      if (isClassLike(container)) {
        const classSymbol = this.getSymbolOfDeclaration(container);
        const found =
          classSymbol === undefined
            ? undefined
            : this.lookup(classSymbol.members ?? emptyTable, name, meaning & SymbolFlags.Type);
        if (found !== undefined) {
          if (nameNotFoundMessage !== undefined)
            this.error(
              originalLocation!,
              Diagnostics.Base_class_expressions_cannot_reference_class_type_parameters,
              noArgs,
            );
          return true;
        }
      }
    }
    return false;
  }

  private checkComputedPropTypeParamConflict(
    current: Node,
    name: string,
    meaning: SymbolFlags,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    originalLocation: Node | undefined,
  ): boolean {
    const grandparent = current.parent!.parent!;
    if (isClassLike(grandparent) || grandparent.kind === SyntaxKind.InterfaceDeclaration) {
      const containerSymbol = this.getSymbolOfDeclaration(grandparent);
      const found =
        containerSymbol === undefined
          ? undefined
          : this.lookup(containerSymbol.members ?? emptyTable, name, meaning & SymbolFlags.Type);
      if (found !== undefined) {
        if (nameNotFoundMessage !== undefined)
          this.error(
            originalLocation!,
            Diagnostics.A_computed_property_name_cannot_reference_a_type_parameter_from_its_containing_type,
            noArgs,
          );
        return true;
      }
    }
    return false;
  }

  private finishResolvePostLoop(
    result: Symbol | undefined,
    originalLocation: Node | undefined,
    name: string,
    meaning: SymbolFlags,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    propertyWithInvalidInitializer: Node | undefined,
    lastLocation: Node | undefined,
    associatedDeclarationForContainingInitializerOrBindingName: Node | undefined,
    withinDeferredContext: boolean,
    pendingFlags: number,
  ): Symbol | undefined {
    if (
      result === undefined &&
      originalLocation !== undefined &&
      isInJSFile(originalLocation) &&
      originalLocation.parent !== undefined &&
      isRequireCall(originalLocation.parent, false)
    )
      return this.requireSymbol;
    if (nameNotFoundMessage !== undefined) {
      if (
        propertyWithInvalidInitializer !== undefined &&
        this.onPropertyWithInvalidInitializer(originalLocation!, name, propertyWithInvalidInitializer, result)
      )
        return undefined;
      if (result === undefined) this.onFailedToResolveSymbol(originalLocation, name, meaning, nameNotFoundMessage);
      else if (this.deferResolvedHook) {
        this.resolvedLastLocation = lastLocation;
        this.resolvedAssociatedDecl = associatedDeclarationForContainingInitializerOrBindingName;
        this.resolvedWithinDeferred = withinDeferredContext;
        this.resolvedPendingFlags = (pendingFlags | 2) | 0;
        return result;
      } else
        this.onSuccessfullyResolvedSymbol(
          originalLocation,
          result,
          meaning,
          lastLocation,
          associatedDeclarationForContainingInitializerOrBindingName,
          withinDeferredContext,
        );
    }
    if (pendingFlags !== 0) this.resolvedPendingFlags = pendingFlags | 0;
    return result;
  }

  private resolveModuleExports(
    current: Node,
    name: string,
    meaning: SymbolFlags,
    interceptsMisses: boolean,
  ): Symbol | undefined {
    const moduleSymbol = this.getSymbolOfDeclaration(current);
    if (moduleSymbol === undefined) return undefined;
    const rawExports = moduleSymbol.exports;
    if ((rawExports === undefined || rawExports.size === 0) && !interceptsMisses) return undefined;
    const moduleExports = rawExports ?? emptyTable;
    let lookedUpExport = false;
    let moduleExport: Symbol | undefined;
    if (
      current.kind === SyntaxKind.SourceFile ||
      ((current.flags & NodeFlags.Ambient) !== 0 && !isGlobalScopeAugmentationNode(current))
    ) {
      if (moduleExports.size !== 0) {
        // An external module: the local name of its default export is in scope.
        const def = moduleExports.get(InternalSymbolName.Default);
        if (def !== undefined) {
          const localSymbol = getLocalSymbolForExportDefault(def);
          if (localSymbol !== undefined && (def.flags & meaning) !== 0 && localSymbol.name === name) return def;
        }
        // A name exported only by an export specifier isn't in scope. This checks the
        // flags without resolving the alias, which could be circular.
        moduleExport = moduleExports.get(name);
        lookedUpExport = true;
        if (
          moduleExport !== undefined &&
          moduleExport.flags === SymbolFlags.Alias &&
          (getDeclarationOfKind(moduleExport, SyntaxKind.ExportSpecifier) !== undefined ||
            getDeclarationOfKind(moduleExport, SyntaxKind.NamespaceExport) !== undefined)
        )
          return undefined;
      }
    }
    if (name !== InternalSymbolName.Default) {
      const modMeaning = meaning & SymbolFlags.ModuleMember;
      let result: Symbol | undefined;
      if (interceptsMisses) {
        result = this.lookup(moduleExports, name, modMeaning);
      } else if (modMeaning !== SymbolFlags.None) {
        const rawMod = lookedUpExport ? moduleExport : moduleExports.get(name);
        result = rawMod !== undefined ? this.lookupFound(rawMod, modMeaning) : undefined;
      }
      if (result !== undefined) {
        if (
          current.kind === SyntaxKind.SourceFile &&
          (current as SourceFile).commonJSModuleIndicator !== undefined &&
          (result.flags & SymbolFlags.Type) === 0
        )
          return undefined;
        return result;
      }
    }
    return undefined;
  }

  private resolveEnumMember(
    current: Node,
    name: string,
    meaning: SymbolFlags,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    originalLocation: Node | undefined,
  ): Symbol | undefined {
    const enumSymbol = this.getSymbolOfDeclaration(current);
    if (enumSymbol === undefined) return undefined;
    const result = this.lookup(enumSymbol.exports ?? emptyTable, name, meaning & SymbolFlags.EnumMember);
    if (result !== undefined) {
      if (
        nameNotFoundMessage !== undefined &&
        getIsolatedModules(this.compilerOptions) &&
        (current.flags & NodeFlags.Ambient) === 0 &&
        result.valueDeclaration !== undefined &&
        getSourceFileOfNode(current) !== getSourceFileOfNode(result.valueDeclaration)
      ) {
        const flagName =
          this.compilerOptions.verbatimModuleSyntax === true ? 'verbatimModuleSyntax' : 'isolatedModules';
        this.error(
          originalLocation!,
          Diagnostics.Cannot_access_0_from_another_file_without_qualification_when_1_is_enabled_Use_2_instead,
          [name, flagName, enumSymbol.name + '.' + name],
        );
      }
      return result;
    }
    return undefined;
  }

  private resolveClassOrInterface(
    current: Node,
    lastLocation: Node | undefined,
    name: string,
    meaning: SymbolFlags,
    interceptsMisses: boolean,
    nameNotFoundMessage: DiagnosticMessage | undefined,
    originalLocation: Node | undefined,
  ): Symbol | undefined {
    const classSymbol = this.getSymbolOfDeclaration(current);
    const typeMeaning = meaning & SymbolFlags.Type;
    let result: Symbol | undefined;
    if (interceptsMisses) {
      result =
        classSymbol === undefined ? undefined : this.lookup(classSymbol.members ?? emptyTable, name, typeMeaning);
    } else {
      const classMembers = classSymbol !== undefined ? classSymbol.members : undefined;
      const rawClass =
        classMembers !== undefined && classMembers.size !== 0 && typeMeaning !== SymbolFlags.None
          ? classMembers.get(name)
          : undefined;
      result = rawClass !== undefined ? this.lookupFound(rawClass, typeMeaning) : undefined;
    }
    if (result !== undefined) {
      // Ignore type parameters declared elsewhere.
      if (!isTypeParameterSymbolDeclaredInContainer(result, current)) return undefined;
      // Type parameters aren't in scope in static members.
      if (lastLocation !== undefined && isStatic(lastLocation)) {
        if (nameNotFoundMessage !== undefined)
          this.error(originalLocation!, Diagnostics.Static_members_cannot_reference_class_type_parameters, noArgs);
        return staticTypeParamError;
      }
      return result;
    }
    if (current.kind === SyntaxKind.ClassExpression && (meaning & SymbolFlags.Class) !== 0) {
      const className = getName(current);
      if (className !== undefined && name === getText(className)) return symbolOfNode(current);
    }
    return undefined;
  }

  /**
   * Whether a parameter default refers outside the function: names declared in the body
   * aren't in scope there unless emit moves the parameter into the body.
   */
  useOuterVariableScopeInParameter(result: Symbol, location: Node, lastLocation: Node): boolean {
    if (lastLocation.kind !== SyntaxKind.Parameter) return false;
    const body = getBody(location);
    const declaration = result.valueDeclaration;
    if (body === undefined || declaration === undefined || declaration.pos < body.pos || declaration.end > body.end)
      return false;
    // Static fields in class expressions, optional chains and `??` before ES2020, and object
    // rest in binding patterns before ES2017 move parameters into the body.
    let requiresScopeChange = this.getRequiresScopeChangeCache(location);
    if (requiresScopeChange === Tristate.Unknown) {
      requiresScopeChange = Tristate.False;
      for (
        let childIndex = 0, childList = getParameters(location)!, childEnd = childList.length | 0;
        childIndex < childEnd;
        childIndex++
      ) {
        const parameter = childList.slots[childList.start + childIndex]!;
        if (this.requiresScopeChange(parameter as ParameterDeclaration)) requiresScopeChange = Tristate.True;
      }
      this.setRequiresScopeChangeCache(location, requiresScopeChange);
    }
    return requiresScopeChange !== Tristate.True;
  }

  requiresScopeChange(node: ParameterDeclaration): boolean {
    const visitor = new ScopeChangeFinder(this.compilerOptions);
    return (
      visitor.requiresScopeChange(node.name) ||
      (node.initializer !== undefined && visitor.requiresScopeChange(node.initializer))
    );
  }
}

/** Finds syntax that makes emit move a parameter into the function body. */
class ScopeChangeFinder extends NodeVisitor {
  readonly options: CompilerOptions;

  constructor(options: CompilerOptions) {
    super();
    this.options = options;
  }

  visitNode(node: Node): boolean {
    return this.requiresScopeChange(node);
  }

  requiresScopeChange(node: Node): boolean {
    switch (node.kind) {
      case SyntaxKind.ArrowFunction:
      case SyntaxKind.FunctionExpression:
      case SyntaxKind.FunctionDeclaration:
      case SyntaxKind.Constructor:
        return false;
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
      case SyntaxKind.PropertyAssignment:
        return this.requiresScopeChange(getName(node)!);
      case SyntaxKind.PropertyDeclaration:
        if (hasStaticModifier(node)) return !getEmitStandardClassFields(this.options);
        return this.requiresScopeChange(getName(node)!);
    }
    if (isNullishCoalesce(node) || isOptionalChain(node))
      return getEmitScriptTarget(this.options) < ScriptTarget.ES2020;
    if (
      node instanceof BindingElement &&
      (node as BindingElement).dotDotDotToken !== undefined &&
      (node as BindingElement).parent!.kind === SyntaxKind.ObjectBindingPattern
    )
      return getEmitScriptTarget(this.options) < ScriptTarget.ES2017;
    if (isTypeNodeKind(node.kind)) return false;
    return node.forEachChild(this);
  }
}

const noArgs: readonly string[] = [];
const emptyTable: SymbolTable = new Map<string, Symbol>();
const staticTypeParamError = new Symbol(SymbolFlags.None, '');

const enum StopFlags {
  HasLocals = 1 << 0,
  SwitchCase = 1 << 1,
  Deferred = 1 << 2,
  SelfRef = 1 << 3,
  ConstAssert = 1 << 4,
  SkipOwnName = 1 << 5,
  Arguments = 1 << 6,
}

/**
 * The kinds at which a step of `NameResolver.resolve` does something, encoded as `StopFlags`
 * bitflags so the hot loop skips `getLocals`, the `switch`, `isDeferredContext`, and
 * `isSelfReferenceLocation` on kinds that do not need them.
 */
function resolveStops(): Uint8Array {
  const table = new Uint8Array(SyntaxKind.Count);
  const localsKinds: SyntaxKind[] = [
    SyntaxKind.ForStatement,
    SyntaxKind.ForInStatement,
    SyntaxKind.ForOfStatement,
    SyntaxKind.CaseBlock,
    SyntaxKind.CatchClause,
    SyntaxKind.Block,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.ClassDeclaration,
    SyntaxKind.ClassExpression,
    SyntaxKind.TypeAliasDeclaration,
    SyntaxKind.JSTypeAliasDeclaration,
    SyntaxKind.CallSignature,
    SyntaxKind.ConstructSignature,
    SyntaxKind.Constructor,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
    SyntaxKind.IndexSignature,
    SyntaxKind.MethodSignature,
    SyntaxKind.MethodDeclaration,
    SyntaxKind.ClassStaticBlockDeclaration,
    SyntaxKind.ArrowFunction,
    SyntaxKind.FunctionExpression,
    SyntaxKind.ConditionalType,
    SyntaxKind.MappedType,
    SyntaxKind.FunctionType,
    SyntaxKind.ConstructorType,
    SyntaxKind.SourceFile,
    SyntaxKind.ModuleDeclaration,
  ];
  for (const kind of localsKinds) table[kind]! |= StopFlags.HasLocals;
  const switchKinds: SyntaxKind[] = [
    SyntaxKind.SourceFile,
    SyntaxKind.ModuleDeclaration,
    SyntaxKind.EnumDeclaration,
    SyntaxKind.PropertyDeclaration,
    SyntaxKind.ClassDeclaration,
    SyntaxKind.ClassExpression,
    SyntaxKind.InterfaceDeclaration,
    SyntaxKind.ExpressionWithTypeArguments,
    SyntaxKind.ComputedPropertyName,
    SyntaxKind.FunctionExpression,
    SyntaxKind.Decorator,
    SyntaxKind.Parameter,
    SyntaxKind.BindingElement,
    SyntaxKind.InferType,
    SyntaxKind.ExportSpecifier,
  ];
  for (const kind of switchKinds) table[kind]! |= StopFlags.SwitchCase;
  const argumentsKinds: SyntaxKind[] = [
    SyntaxKind.MethodDeclaration,
    SyntaxKind.Constructor,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.FunctionExpression,
  ];
  for (const kind of argumentsKinds) table[kind]! |= StopFlags.Arguments;
  const deferredKinds: SyntaxKind[] = [
    SyntaxKind.ArrowFunction,
    SyntaxKind.FunctionExpression,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.MethodDeclaration,
    SyntaxKind.Constructor,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
    SyntaxKind.TypeQuery,
    SyntaxKind.PropertyDeclaration,
  ];
  for (const kind of deferredKinds) table[kind]! |= StopFlags.Deferred;
  const selfRefKinds: SyntaxKind[] = [
    SyntaxKind.Parameter,
    SyntaxKind.FunctionDeclaration,
    SyntaxKind.ClassDeclaration,
    SyntaxKind.InterfaceDeclaration,
    SyntaxKind.EnumDeclaration,
    SyntaxKind.TypeAliasDeclaration,
    SyntaxKind.JSTypeAliasDeclaration,
    SyntaxKind.ModuleDeclaration,
  ];
  for (const kind of selfRefKinds) table[kind]! |= StopFlags.SelfRef;
  table[SyntaxKind.AsExpression]! |= StopFlags.ConstAssert;
  table[SyntaxKind.TypeAssertionExpression]! |= StopFlags.ConstAssert;
  table[SyntaxKind.ModuleDeclaration]! |= StopFlags.SkipOwnName;
  table[SyntaxKind.EnumDeclaration]! |= StopFlags.SkipOwnName;
  return table;
}

const resolveStopsAt: Uint8Array = resolveStops();

/** Whether class fields are emitted as standard `[[Define]]` fields. */
function getEmitStandardClassFields(options: CompilerOptions): boolean {
  return getUseDefineForClassFields(options) && getEmitScriptTarget(options) >= ScriptTarget.ES2022;
}

function symbolOfNode(node: Node): Symbol | undefined {
  return getSymbol(node);
}

function getLocalsOf(node: Node): SymbolTable | undefined {
  return getLocals(node);
}

function isBindingPattern(node: Node): boolean {
  return node.kind === SyntaxKind.ObjectBindingPattern || node.kind === SyntaxKind.ArrayBindingPattern;
}

function isGlobalScopeAugmentationNode(node: Node): boolean {
  return node instanceof ModuleDeclaration && (node as ModuleDeclaration).keyword === SyntaxKind.GlobalKeyword;
}

function isInParameter(declaration: Node | undefined): boolean {
  for (let current = declaration; current !== undefined; current = current.parent)
    if (current.kind === SyntaxKind.Parameter) return true;
  return false;
}

/** The local symbol of an `export default` declaration. */
export function getLocalSymbolForExportDefault(symbol: Symbol): Symbol | undefined {
  const count = declarationCount(symbol);
  if (count === 0 || !hasSyntacticModifier(declarationAt(symbol, 0), ModifierFlags.Default)) return undefined;
  for (let i = 0; i < count; i++) {
    const localSymbol = getLocalSymbol(declarationAt(symbol, i));
    if (localSymbol !== undefined) return localSymbol;
  }
  return undefined;
}

/** Whether a reference at `location` runs later than its scope's own code, like in a function body. */
function isDeferredContext(location: Node, lastLocation: Node | undefined): boolean {
  if (location.kind !== SyntaxKind.ArrowFunction && location.kind !== SyntaxKind.FunctionExpression) {
    // Instance property initializers run in the constructor; a declaration's name runs in its scope.
    return (
      location.kind === SyntaxKind.TypeQuery ||
      ((isFunctionLikeDeclarationKind(location.kind) ||
        (location.kind === SyntaxKind.PropertyDeclaration && !isStatic(location))) &&
        (lastLocation === undefined || lastLocation !== getName(location)))
    );
  }
  if (lastLocation !== undefined && lastLocation === getName(location)) return false;
  // Immediately invoked generators and async functions aren't part of the containing flow.
  if (getAsteriskToken(location) !== undefined || hasSyntacticModifier(location, ModifierFlags.Async)) return true;
  return getImmediatelyInvokedFunctionExpression(location) === undefined;
}

function isTypeParameterSymbolDeclaredInContainer(symbol: Symbol, container: Node): boolean {
  const count = declarationCount(symbol);
  for (let i = 0; i < count; i++) {
    const declaration = declarationAt(symbol, i);
    if (declaration.kind === SyntaxKind.TypeParameter && declaration.parent === container) return true;
  }
  return false;
}

function isSelfReferenceLocation(node: Node, lastLocation: Node | undefined): boolean {
  switch (node.kind) {
    case SyntaxKind.Parameter:
      return lastLocation !== undefined && lastLocation === getName(node);
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.ClassDeclaration:
    case SyntaxKind.InterfaceDeclaration:
    case SyntaxKind.EnumDeclaration:
    case SyntaxKind.TypeAliasDeclaration:
    case SyntaxKind.JSTypeAliasDeclaration:
    case SyntaxKind.ModuleDeclaration:
      // `namespace N { N; }`
      return true;
  }
  return false;
}
