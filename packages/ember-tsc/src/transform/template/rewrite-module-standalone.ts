import { toTree, VisitorPath } from 'ember-estree';
import * as path from 'node:path';
import { GlintEnvironment } from '../../config/index.js';
import type { PreprocessData } from '../../environment-ember-template-imports/-private/environment/common.js';
import {
  EmbeddedTemplate,
  ImportedBindings,
  PartialCorrelatedSpan,
  TemplateThisBinding,
  ThisBindingAncestor,
  thisBindingFromAncestors,
} from './inlining/index.js';
import { calculateTemplateSpans } from './inlining/tagged-strings.js';
import {
  buildTransformedModule,
  parseError,
  RewriteInput,
  toTransformError,
} from './rewrite-module.js';
import TransformedModule, { Directive, TransformError } from './transformed-module.js';

/**
 * What the transform needs to know about a script beyond its text: which
 * names it imports, and where each `<template>` sits. `rewriteModule` reads
 * this off the TypeScript AST; this entry reads it off ember-estree's.
 */
type ScriptAnalysis = {
  /** oxc's diagnostics for the script; see `rewriteModuleStandalone`. */
  errors: Array<ScriptError>;
  imports: ImportedBindings;
  /**
   * Keyed by the offset of each template's `<template>` tag. A template with
   * no entry is emitted as a context-bound expression (`{{this}}` is the
   * template context) with no `export default`.
   */
  placements: Map<number, TemplatePlacement>;
};

type ScriptError = { message: string; labels?: Array<{ start: number; end: number }> };

type TemplatePlacement = {
  thisBinding: TemplateThisBinding;
  /** See `lexicalBindingsOf`, which reads the same off the TypeScript AST. */
  lexicalBindings: Set<string>;
  /**
   * Whether the template is the whole of an expression statement: the RFC 931
   * implicit `export default` form.
   */
  isExpressionStatement: boolean;
};

/**
 * Like `rewriteModule`, but without a TypeScript compiler API.
 *
 * The script is analyzed with ember-estree (content-tag + oxc-parser), so
 * embedders that pair the transform with a compiler that has no JS API
 * (TypeScript 7, build plugins, content mappers) do not need a second
 * TypeScript install just to run the transform. The output is identical to
 * `rewriteModule`'s for the same input.
 *
 * oxc does not recover from script syntax errors the way TypeScript's parser
 * does. When it reports any, this entry does what `rewriteModule` does when
 * content-tag fails to parse the file: the raw source is kept as the
 * transformed text with verification disabled, the error is recorded on
 * `errors`, and the type-checker's own (recovering) parser powers completions
 * in the script until it parses again. Templates in such a file are not
 * checked until then, exactly as on the content-tag path.
 *
 * Exposed only as `@glint/ember-tsc/transform/standalone` so that the
 * language server, tsserver plugin and `ember-tsc` never load ember-estree
 * (and oxc-parser's native binary).
 */
export function rewriteModuleStandalone(
  { script }: RewriteInput,
  environment: GlintEnvironment,
): TransformedModule | null {
  let { filename, contents } = script;
  let { preprocess } = environment.getConfigForExtension(path.extname(filename)) ?? {};

  if (!preprocess) {
    return null;
  }

  let errors: Array<TransformError> = [];
  let directives: Array<Directive> = [];
  let partialSpans: Array<PartialCorrelatedSpan> = [];

  let data: PreprocessData;
  try {
    data = preprocess(contents, filename).data;
  } catch (e) {
    errors.push(toTransformError(parseError(e, filename), script));
    return buildTransformedModule(script, { errors, directives, partialSpans });
  }

  if (!data.templateLocations.length) {
    return null;
  }

  let {
    errors: scriptErrors,
    imports,
    placements,
  } = analyzeScript(blankTemplateBodies(contents, data), filename);

  if (scriptErrors.length) {
    let [{ message, labels }] = scriptErrors;
    let start = Math.min(labels?.[0]?.start ?? 0, Math.max(0, contents.length - 1));
    errors.push({
      // Recorded as a content-tag error because that is the flag the
      // consumers key on to keep the raw source and disable verification;
      // see `TransformedModule#toVolarMappings`.
      isContentTagError: true,
      message,
      source: script,
      location: { start, end: Math.min(start + 1, contents.length) },
    });
    return buildTransformedModule(script, { errors, directives, partialSpans });
  }

  for (let location of data.templateLocations) {
    let start = location.startTagOffset;
    let end = location.endTagOffset + location.endTagLength;
    let contentStart = location.startTagOffset + location.startTagLength;
    let contentEnd = location.endTagOffset;
    let placement = placements.get(start);

    let embedded: EmbeddedTemplate = {
      template: contents.slice(contentStart, contentEnd),
      templateLocation: { start, end, contentStart, contentEnd },
      thisBinding: placement?.thisBinding ?? 'context',
      lexicalBindings: placement?.lexicalBindings,
    };

    if (location.type === 'class-member') {
      // The class's own template. `rewriteModule` rewrites the preprocessed
      // `;[___T`...`]` member into a static block and emits the template
      // inside it; see `isETITemplateProperty` in the environment transform.
      embedded.thisBinding = 'backing-class';
      embedded.prepend = 'static { ';
      embedded.append = ' }';
    } else if (placement?.isExpressionStatement) {
      // A template that is the whole of an expression statement is the
      // implicit default export (RFC 931); see `isETIDefaultTemplate` and
      // `isETIDefaultSatisfiesTemplate` in the environment transform.
      embedded.prepend = 'export default ';
    }

    let result = calculateTemplateSpans(embedded, imports, script, environment);
    errors.push(...result.errors);
    directives.push(...result.directives);
    partialSpans.push(...result.partialSpans);
  }

  return buildTransformedModule(script, { errors, directives, partialSpans });
}

type Node = { type: string; start?: number; end?: number };

type ImportDeclaration = Node & {
  source: { value: string };
  specifiers: Array<
    Node & { local: { name: string }; imported?: { name?: string; value?: string } }
  >;
};

type ClassNode = Node & { superClass?: Node | null; implements?: Array<Node> };

// ember-estree splices a `GlimmerTemplate` in place of the whole expression
// statement when the two span the same range, so the template's parent is
// then the statement list itself rather than the `ExpressionStatement`.
const STATEMENT_LISTS = new Set(['Program', 'BlockStatement', 'StaticBlock', 'SwitchCase']);

/**
 * Replaces the body of every `<template>` with spaces of the same length.
 * Only the script is analyzed here; the templates are parsed by
 * `calculateTemplateSpans`, which also reports their errors. Blanking them
 * keeps every offset the same, spares ember-estree a second handlebars parse
 * of each one, and means a template that does not parse cannot abort the
 * script analysis.
 */
function blankTemplateBodies(contents: string, data: PreprocessData): string {
  let out = '';
  let cursor = 0;
  for (let location of data.templateLocations) {
    let contentStart = location.startTagOffset + location.startTagLength;
    let contentEnd = location.endTagOffset;
    out += contents.slice(cursor, contentStart);
    out += contents.slice(contentStart, contentEnd).replace(/[^\n]/g, ' ');
    cursor = contentEnd;
  }
  return out + contents.slice(cursor);
}

/**
 * Reads import bindings and the syntactic placement of every template off
 * ember-estree's traversal of the module. See `rewriteModuleStandalone` for
 * what happens when the script does not parse.
 */
function analyzeScript(contents: string, filename: string): ScriptAnalysis {
  let imports: ImportedBindings = {};
  let placements = new Map<number, TemplatePlacement>();
  let errors: Array<ScriptError> = [];

  let file = toTree(contents, {
    filePath: filename,
    visitors: {
      ImportDeclaration(node) {
        collectImportedBindings(node as ImportDeclaration, imports);
      },
      GlimmerTemplate(node, path) {
        placements.set(node.start as number, {
          thisBinding: thisBindingFromAncestors(ancestorsOf(path)),
          lexicalBindings: lexicalBindingsOf(path),
          isExpressionStatement: isExpressionStatement(path),
        });
      },
    },
  });

  if ('errors' in file) errors = file.errors as Array<ScriptError>;

  return { errors, imports, placements };
}

function* ancestorsOf(path: VisitorPath): Generator<ThisBindingAncestor> {
  for (
    let child = path, parent = path.parentPath;
    parent;
    child = parent, parent = parent.parentPath
  ) {
    let node = parent.node;
    switch (node.type) {
      case 'StaticBlock':
        yield 'static-block';
        break;
      case 'ClassDeclaration':
      case 'ClassExpression': {
        let { superClass, implements: implemented } = node as ClassNode;
        if (superClass === child.node || implemented?.includes(child.node)) yield 'heritage-clause';
        break;
      }
      case 'ClassBody':
        yield 'class';
        break;
    }
  }
}

type Pattern = Node & {
  name?: string;
  properties?: Array<Pattern>;
  elements?: Array<Pattern | null>;
  value?: Pattern;
  argument?: Pattern;
  left?: Pattern;
  parameter?: Pattern;
};

type Declaring = Node & {
  id?: Pattern | null;
  body?: Array<Declaring>;
  cases?: Array<{ consequent: Array<Declaring> }>;
  declarations?: Array<{ id: Pattern }>;
  declaration?: Declaring | null;
  declare?: boolean;
  importKind?: string;
  specifiers?: Array<Node & { local: Pattern; importKind?: string }>;
  params?: Array<Pattern>;
  param?: Pattern | null;
  init?: Declaring | null;
  left?: Declaring | null;
};

function lexicalBindingsOf(path: VisitorPath): Set<string> {
  let names = new Set<string>();

  let bind = (pattern: Pattern | null | undefined): void => {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier':
        if (pattern.name) names.add(pattern.name);
        break;
      case 'ObjectPattern':
        pattern.properties?.forEach((property) => bind(property.value ?? property));
        break;
      case 'ArrayPattern':
        pattern.elements?.forEach(bind);
        break;
      case 'RestElement':
        bind(pattern.argument);
        break;
      case 'AssignmentPattern':
        bind(pattern.left);
        break;
      case 'TSParameterProperty':
        bind(pattern.parameter);
        break;
    }
  };

  let declare = (statement: Declaring | null | undefined): void => {
    if (statement?.declare) return;
    switch (statement?.type) {
      case 'VariableDeclaration':
        statement.declarations?.forEach((declaration) => bind(declaration.id));
        break;
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
      case 'ClassDeclaration':
      case 'TSEnumDeclaration':
        bind(statement.id);
        break;
      case 'TSImportEqualsDeclaration':
        if (statement.importKind !== 'type') bind(statement.id);
        break;
      case 'ImportDeclaration':
        if (statement.importKind === 'type') break;
        statement.specifiers?.forEach(
          (specifier) => specifier.importKind === 'type' || bind(specifier.local),
        );
        break;
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        declare(statement.declaration);
        break;
    }
  };

  for (let parent = path.parentPath; parent; parent = parent.parentPath) {
    let node = parent.node as Declaring;
    switch (node.type) {
      case 'Program':
      case 'BlockStatement':
      case 'StaticBlock':
      case 'TSModuleBlock':
        node.body?.forEach(declare);
        break;
      case 'SwitchStatement':
        node.cases?.forEach((clause) => clause.consequent.forEach(declare));
        break;
      case 'FunctionExpression':
      case 'ClassExpression':
        bind(node.id);
      // falls through
      case 'FunctionDeclaration':
      case 'ArrowFunctionExpression':
        node.params?.forEach(bind);
        break;
      case 'CatchClause':
        bind(node.param);
        break;
      case 'ForStatement':
        declare(node.init);
        break;
      case 'ForInStatement':
      case 'ForOfStatement':
        declare(node.left);
        break;
    }
  }

  return names;
}

function isExpressionStatement(path: VisitorPath): boolean {
  let parent = path.parent;
  if (parent?.type === 'TSSatisfiesExpression') {
    return path.parentPath?.parent?.type === 'ExpressionStatement';
  }
  return (
    parent !== null && (parent.type === 'ExpressionStatement' || STATEMENT_LISTS.has(parent.type))
  );
}

function collectImportedBindings(statement: ImportDeclaration, result: ImportedBindings): void {
  let { source, specifiers } = statement;
  for (let specifier of specifiers) {
    if (specifier.type === 'ImportDefaultSpecifier') {
      result[specifier.local.name] = {
        specifier: 'default',
        source: source.value,
        synthetic: false,
      };
    } else if (specifier.type === 'ImportSpecifier' && specifier.imported) {
      result[specifier.local.name] = {
        specifier: specifier.imported.name ?? specifier.imported.value ?? specifier.local.name,
        source: source.value,
        synthetic: false,
      };
    }
  }
}
