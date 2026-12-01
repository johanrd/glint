import { GlintEmitMetadata } from '@glint/ember-tsc/config-types';
import type ts from 'typescript';
import { CorrelatedSpan, Directive, TransformError } from '../transformed-module.js';
import { TSLib } from '../../util.js';

export type PartialCorrelatedSpan = Omit<CorrelatedSpan, 'transformedStart' | 'transformedLength'>;

export type CorrelatedSpansResult = {
  errors: Array<TransformError>;
  directives: Array<Directive>;
  partialSpans: Array<PartialCorrelatedSpan>;
};

export type ImportedBinding = { specifier: string; source: string; synthetic: boolean };
export type ImportedBindings = Record<string, ImportedBinding>;

/**
 * Everything the template transform needs to know about one embedded
 * `<template>`, independent of how the surrounding script was analyzed.
 * `rewriteModule` derives this from the TypeScript AST; the standalone entry
 * point derives it from content-tag's parse output and a lightweight scan of
 * the script (see `script-scanner.ts`).
 */
export type EmbeddedTemplate = {
  /** The template's text, as authored between the tags. */
  template: string;
  /** Offsets into the original script, in the same shape as `GlintEmitMetadata['templateLocation']`. */
  templateLocation: NonNullable<GlintEmitMetadata['templateLocation']>;
  thisBinding: TemplateThisBinding;
  /** See {@link lexicalBindingsOf}. */
  lexicalBindings?: ReadonlySet<string> | undefined;
  /** Text emitted before / after the template's transformed output (e.g. `export default `). */
  prepend?: string | undefined;
  append?: string | undefined;
};

/**
 * How the `{{this}}` of an embedded template should be bound, based on where
 * the template sits in the surrounding module:
 *
 * - `'backing-class'`: a class-member `<template>` (the class's own template).
 *   The environment transform rewrites that form into a static block, so we
 *   look for one on the way up. Emitted as `templateForBackingValue(this, ...)`;
 *   `{{this}}` is the class instance, reached through the template context.
 *
 * - `'lexical'`: an expression template (RFC 931 implicit form) inside a class
 *   member — a field initializer or method body. Its `this` is the *lexical*
 *   `this` of its position, captured like an arrow function's, so `{{this}}`
 *   in a field initializer sees the enclosing instance. Treating these as
 *   class-backed emitted `templateForBackingValue(this, ...)` into positions
 *   where `this` is not the class constructor, which broke `Context` inference
 *   and silently typed the template's `{{this}}` as `any` (#1182).
 *
 * - `'context'`: an expression template anywhere else — module scope, a call
 *   argument, a heritage clause. `{{this}}` stays on the template context
 *   (`__glintRef__.this`) so that consumers which assign a context type to a
 *   template-only value keep working: `typeTest(context, <template>...)` from
 *   `@glint/type-test` contextually types `Context['this']` through the
 *   expected type of the `templateExpression(...)` expression, and emitting
 *   the module's lexical `this` (type `undefined`) instead severed that and
 *   broke every such type test (#1186).
 */
export type TemplateThisBinding = 'backing-class' | 'lexical' | 'context';

/**
 * The ancestor kinds that decide a template's `this` binding, in the order
 * met walking outward from the template. See {@link TemplateThisBinding}.
 */
export type ThisBindingAncestor = 'static-block' | 'heritage-clause' | 'class' | 'other';

/**
 * Resolves a template's `this` binding from its ancestors, innermost first:
 * the first static block, heritage clause or class met decides.
 */
export function thisBindingFromAncestors(
  ancestors: Iterable<ThisBindingAncestor>,
): TemplateThisBinding {
  for (let ancestor of ancestors) {
    switch (ancestor) {
      case 'static-block':
        return 'backing-class';
      case 'heritage-clause':
        return 'context';
      case 'class':
        return 'lexical';
    }
  }
  return 'context';
}

/**
 * The value names bound in the JS scopes around an embedded template. The
 * template compiler resolves a tag against these before it falls back to an
 * HTML element, so `<code>` invokes `code` when that is one of them.
 *
 * Read off the syntax alone, since the transform runs before any binding or
 * checking. A `var` hoisted out of a nested block is not seen. Ambient
 * (`declare`) declarations and namespaces are left out: the first have no
 * binding in the emitted module, and whether the second has one depends on
 * what it contains.
 */
export function lexicalBindingsOf(ts: TSLib, node: ts.Node): Set<string> {
  let names = new Set<string>();

  let bind = (name: ts.BindingName | ts.PropertyName | undefined): void => {
    if (!name) return;
    if (ts.isIdentifier(name)) {
      names.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (let element of name.elements) {
        if (ts.isBindingElement(element)) bind(element.name);
      }
    }
  };

  let declare = (statement: ts.Statement): void => {
    let modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword)) return;

    if (ts.isVariableStatement(statement)) {
      statement.declarationList.declarations.forEach((declaration) => bind(declaration.name));
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      bind(statement.name);
    } else if (ts.isImportEqualsDeclaration(statement)) {
      if (!statement.isTypeOnly) bind(statement.name);
    } else if (ts.isImportDeclaration(statement)) {
      let { importClause } = statement;
      // A zero-width import is one the preprocessor synthesized.
      if (!importClause || importClause.isTypeOnly || statement.pos === statement.end) return;
      bind(importClause.name);
      let { namedBindings } = importClause;
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        bind(namedBindings.name);
      } else if (namedBindings) {
        namedBindings.elements.forEach((element) => element.isTypeOnly || bind(element.name));
      }
    }
  };

  for (let current = node.parent; current; current = current.parent) {
    if (ts.isSourceFile(current) || ts.isBlock(current) || ts.isModuleBlock(current)) {
      current.statements.forEach(declare);
    } else if (ts.isCaseBlock(current)) {
      current.clauses.forEach((clause) => clause.statements.forEach(declare));
    } else if (ts.isFunctionLike(current)) {
      current.parameters.forEach((parameter) => bind(parameter.name));
      if (ts.isFunctionExpression(current)) bind(current.name);
    } else if (ts.isClassExpression(current)) {
      bind(current.name);
    } else if (ts.isCatchClause(current)) {
      bind(current.variableDeclaration?.name);
    } else if (
      ts.isForStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isForOfStatement(current)
    ) {
      let { initializer } = current;
      if (initializer && ts.isVariableDeclarationList(initializer)) {
        initializer.declarations.forEach((declaration) => bind(declaration.name));
      }
    }
  }

  return names;
}

/**
 * Given a TS AST node for an embedded template, determines how the template's
 * `{{this}}` should be bound. See {@link TemplateThisBinding}.
 */
export function templateThisBinding(ts: TSLib, node: ts.Node): TemplateThisBinding {
  return thisBindingFromAncestors(
    (function* () {
      for (let current = node.parent; current; current = current.parent) {
        if (ts.isClassStaticBlockDeclaration(current)) yield 'static-block';
        else if (ts.isHeritageClause(current)) yield 'heritage-clause';
        else if (ts.isClassLike(current)) yield 'class';
      }
    })(),
  );
}
