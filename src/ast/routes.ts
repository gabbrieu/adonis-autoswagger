import path from "node:path";
import ts from "typescript";
import { resourceRoutes } from "./resources.js";
import { glob, position, Project, unwrap, type Json } from "./project.js";
import {
  follow,
  hasModifier,
  importedName,
  literal,
  returned,
} from "./values.js";

interface Route {
  pattern: string;
  methods: string[];
  middleware: string[];
  node?: ts.Node;
  handler?: ts.Expression;
  serialized?: Json;
  resourceAction?: string;
}

export interface Operation extends Route {
  method: string;
}

const verbs = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
];
const join = (...parts: string[]) =>
  "/" +
  parts
    .flatMap((s) => s.split("/"))
    .filter(Boolean)
    .join("/");

function names(p: Project, input: ts.Expression): string[] {
  const node = follow(p, input);
  if (ts.isArrayLiteralExpression(node))
    return node.elements.flatMap((n) => names(p, n));
  if (ts.isStringLiteralLike(node)) return [node.text];
  const value = ts.isCallExpression(node) ? node.expression : node;
  if (ts.isPropertyAccessExpression(value)) return [value.name.text];
  if (ts.isIdentifier(value)) return [value.text];
  p.warn("MIDDLEWARE", "Unresolved middleware name", input);
  return [];
}

// Never execute guards or read the application environment. A non-literal
// condition can describe a route that is enabled only in some deployments.
function guard(
  p: Project,
  input: ts.Expression,
  depth = 0
): boolean | undefined {
  if (depth >= 32) return;
  const expr = follow(p, input);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword
  )
    return false;
  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const value = guard(p, expr.operand, depth + 1);
    return value === undefined ? undefined : !value;
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken
    ) {
      const first = guard(p, expr.left, depth + 1);
      if (first === undefined) return;
      return first === (op === ts.SyntaxKind.AmpersandAmpersandToken)
        ? guard(p, expr.right, depth + 1)
        : first;
    }
  }
}

function routeFiles(p: Project) {
  const seen = new Set<ts.SourceFile>();
  const activeGroups = new Set<ts.Node>();
  const routes: Route[] = [];
  function source(name: string, at?: ts.Node) {
    const file = p.source(name, at?.getSourceFile().fileName);
    if (!file)
      p.fail("ROUTE_MODULE", "Cannot resolve route module " + name, at);
    if (seen.has(file)) return;
    seen.add(file);
    for (const statement of file.statements) {
      if (
        ts.isImportDeclaration(statement) &&
        !statement.importClause &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const id = statement.moduleSpecifier.text;
        if (
          id.startsWith(".") ||
          id.startsWith("#") ||
          [...p.aliases.keys()].some((k) => id.startsWith(k.split("*")[0]))
        )
          source(id, statement);
      }
    }
    visit(file, "", []);
  }

  function visit(node: ts.Node, prefix: string, middleware: string[]) {
    if (ts.isSourceFile(node) || ts.isBlock(node)) {
      for (const s of node.statements) visit(s, prefix, middleware);
      return;
    }
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations)
        if (decl.initializer) visit(decl.initializer, prefix, middleware);
      return;
    }
    if (
      ts.isExpressionStatement(node) ||
      ts.isReturnStatement(node) ||
      ts.isExportAssignment(node)
    ) {
      if (node.expression) visit(unwrap(node.expression), prefix, middleware);
      return;
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const condition = ts.isIfStatement(node)
        ? node.expression
        : node.condition;
      const yes = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
      const no = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
      const value = guard(p, condition);
      if (value === undefined && !p.options.onlyDocumented) {
        if (ts.isIfStatement(node))
          p.warn(
            "ROUTES",
            "Dynamic route registration. Supply static entrypoints or serialized routes.",
            node
          );
        return;
      }
      if (value !== false) visit(yes, prefix, middleware);
      if (no && value !== true) visit(no, prefix, middleware);
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      p.options.onlyDocumented &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      const value = guard(p, node.left);
      if (
        value === undefined ||
        value ===
          (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      )
        visit(node.right, prefix, middleware);
      return;
    }
    if (ts.isIterationStatement(node, false) || ts.isSwitchStatement(node)) {
      p.warn(
        "ROUTES",
        "Dynamic route registration. Supply static entrypoints or serialized routes.",
        node
      );
      return;
    }
    if (!ts.isCallExpression(node)) return;
    let current: ts.Expression = node;
    const chain: { name: string; call: ts.CallExpression }[] = [];
    while (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression)
    ) {
      chain.unshift({ name: current.expression.name.text, call: current });
      current = unwrap(current.expression.expression);
    }
    if (!chain.length || !ts.isIdentifier(current)) return;
    const binding = p.checker.getSymbolAtLocation(current)?.declarations?.[0];
    const imported =
      binding && ts.findAncestor(binding, ts.isImportDeclaration);
    if (
      !["router", "Route"].includes(current.text) &&
      !(
        imported &&
        ts.isStringLiteral(imported.moduleSpecifier) &&
        imported.moduleSpecifier.text === "@adonisjs/core/services/router"
      )
    )
      return;
    const [{ name, call }, ...modifiers] = chain;
    const resource = name === "resource" || name === "shallowResource";
    const inherited = [...middleware];
    for (const mod of modifiers) {
      if (mod.name === "prefix") {
        const part = literal(p, mod.call.arguments[0]);
        if (typeof part !== "string")
          p.fail("PREFIX", "Unresolved route prefix", mod.call);
        prefix = join(prefix, part);
      }
      if (!resource && (mod.name === "use" || mod.name === "middleware"))
        for (const arg of mod.call.arguments) inherited.push(...names(p, arg));
    }
    const args = call.arguments;
    if (name === "group") {
      const fn = follow(p, args[0]);
      const group = fn && ts.isIdentifier(fn) ? p.declaration(fn) : fn;
      if (
        !group ||
        !(
          ts.isArrowFunction(group) ||
          ts.isFunctionExpression(group) ||
          ts.isFunctionDeclaration(group)
        ) ||
        !group.body ||
        activeGroups.has(group)
      )
        p.fail("GROUP", "Expected a static, non-recursive route group", call);
      activeGroups.add(group);
      visit(group.body, prefix, inherited);
      activeGroups.delete(group);
      return;
    }
    if (resource) {
      for (const route of resourceRoutes(
        p,
        call,
        modifiers,
        name === "shallowResource"
      )) {
        routes.push({
          ...route,
          pattern: join(prefix, route.pattern),
          node: call,
          middleware: [
            ...inherited,
            ...route.middleware.flatMap((arg) => names(p, arg)),
          ],
        });
      }
      return;
    }
    if (!verbs.includes(name) && !["any", "route", "match"].includes(name)) {
      if (
        ![
          "on",
          "where",
          "named",
          "use",
          "middleware",
          "toJSON",
          "commit",
        ].includes(name)
      )
        p.warn(
          "ROUTES",
          "Unsupported router." + name + ". Supply serialized routes.",
          call
        );
      return;
    }
    const part = literal(p, args[0]);
    if (typeof part !== "string")
      p.fail("PATH", "Expected a static route pattern", call);
    const multi = name === "route" || name === "match";
    const methods = multi
      ? literal(p, args[1])
      : name === "any"
        ? verbs
        : [name];
    if (!Array.isArray(methods) || methods.some((m) => typeof m !== "string"))
      p.fail("METHODS", "Expected a list of HTTP methods", call);
    routes.push({
      methods,
      pattern: join(prefix, part),
      middleware: inherited,
      node: call,
      handler: args[multi ? 2 : 1],
    });
  }
  for (const entry of p.entries) source(entry);
  return routes;
}

function serializedRoutes(input: any): Route[] {
  const list = Array.isArray(input) ? input : Object.values(input).flat();
  return list.map((route: any) => {
    const entries = Array.isArray(route.middleware)
      ? route.middleware
      : (route.meta?.resolvedMiddleware ?? []);
    return {
      pattern: join(route.pattern),
      methods: route.methods,
      serialized: route,
      middleware: entries.map((e: any) =>
        typeof e === "string" ? e : (e.name ?? e.type)
      ),
    };
  });
}

export function* operations(p: Project, input?: unknown): Generator<Operation> {
  const {
    include,
    exclude = [],
    ignore = [],
    preferredPutPatch = "PUT",
  } = p.options;
  const routes = input ? serializedRoutes(input) : routeFiles(p);
  for (const route of routes) {
    const methods = route.methods.map((m) => m.toUpperCase());
    for (const method of methods) {
      if (method === "HEAD" && methods.includes("GET")) continue;
      if (
        ["PUT", "PATCH"].includes(method) &&
        methods.includes("PUT") &&
        methods.includes("PATCH") &&
        method !== preferredPutPatch.toUpperCase()
      )
        continue;
      const label = method + " " + route.pattern;
      const matches = (s: string) => glob(s, route.pattern) || glob(s, label);
      if (
        (include && !include.some(matches)) ||
        [...ignore, ...exclude].some(matches)
      )
        continue;
      p.context = { route: label, ...position(route.node) };
      if (!verbs.includes(method.toLowerCase()))
        p.fail("METHOD", "Unsupported method");
      yield { ...route, method };
    }
  }
}

function splitReference(reference: string) {
  const match = reference.match(/^(.+)\.([$\w]+)$/);
  return match && !/^[cm]?[jt]s$/.test(match[2])
    ? { module: match[1], action: match[2] }
    : { module: reference, action: "handle" };
}

function lazy(p: Project, fn: ts.FunctionLikeDeclaration) {
  const result = returned(fn);
  const node = result && unwrap(result);
  if (
    !node ||
    !ts.isCallExpression(node) ||
    node.expression.kind !== ts.SyntaxKind.ImportKeyword
  )
    p.fail("CONTROLLER", "Expected a lazy import returning import('...')", fn);
  const value = literal(p, node.arguments[0]);
  if (typeof value !== "string")
    p.fail("CONTROLLER", "Dynamic controller module", node);
  return value;
}

function serialized(p: Project, route: Json) {
  const handler = route.handler;
  const resolved = route.meta?.resolvedHandler;
  if (resolved?.namespace)
    return { module: resolved.namespace, action: resolved.method || "handle" };
  if (handler?.moduleNameOrPath)
    return {
      module: handler.moduleNameOrPath,
      action: handler.method || "handle",
    };
  const reference =
    typeof handler === "string" || Array.isArray(handler)
      ? handler
      : handler?.reference;
  if (typeof reference === "string" && reference)
    return splitReference(reference);
  if (Array.isArray(reference)) {
    const [target, action = "handle"] = reference;
    if (typeof target === "string") return { module: target, action };
    if (typeof target === "function") {
      const file = ts.createSourceFile(
        "handler.ts",
        "(" + Function.prototype.toString.call(target) + ")",
        ts.ScriptTarget.Latest,
        true
      );
      const expr = file.statements[0];
      if (expr && ts.isExpressionStatement(expr)) {
        const fn = unwrap(expr.expression);
        if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
          return { module: lazy(p, fn), action };
        if (ts.isClassExpression(fn) && fn.name)
          return { module: fn.name.text, action };
      }
    }
  }
  if (
    typeof handler === "function" ||
    handler?.type === "closure" ||
    resolved?.type === "closure" ||
    (handler?.name && reference == null && handler.type !== "controller")
  )
    return;
  p.fail("CONTROLLER", "Missing or invalid serialized controller reference");
}

function target(
  p: Project,
  route: Operation
): {
  module?: string;
  action: string;
  cls?: ts.ClassDeclaration;
  from?: string;
} {
  if (route.serialized) return serialized(p, route.serialized);
  const node = follow(p, route.handler);
  if (!node) p.fail("HANDLER", "Missing route handler");
  const from = node.getSourceFile().fileName;
  if (route.resourceAction)
    return controllerTarget(p, node, route.resourceAction, from);
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
  if (ts.isIdentifier(node)) {
    const decl = p.declaration(node);
    if (decl && ts.isFunctionDeclaration(decl) && decl.body) return;
  }
  if (ts.isStringLiteralLike(node))
    return { ...splitReference(node.text), from };
  if (!ts.isArrayLiteralExpression(node) || !node.elements.length)
    p.fail(
      "HANDLER",
      "Expected an inline function, controller string or tuple",
      node
    );
  const [first, second] = node.elements;
  const action = second ? literal(p, second) : "handle";
  if (!action || typeof action !== "string")
    p.fail("ACTION", "Unresolved controller method", second);
  return controllerTarget(p, first, action, from);
}

function controllerTarget(
  p: Project,
  first: ts.Expression,
  action: string,
  from: string
) {
  p.context.action = action;
  const ref = follow(p, first);
  if (ts.isArrowFunction(ref) || ts.isFunctionExpression(ref))
    return { module: lazy(p, ref), from: ref.getSourceFile().fileName, action };
  if (ts.isStringLiteralLike(ref)) return { module: ref.text, from, action };
  const cls = p.declaration(ref);
  if (cls && ts.isClassDeclaration(cls)) return { cls, action };
  p.fail("CONTROLLER", "Cannot resolve controller " + first.getText(), first);
}

export function controller(p: Project, route: Operation) {
  const ref = target(p, route);
  if (!ref) return;
  const { action } = ref;
  p.context.action = (ref.module ?? ref.cls.name?.text) + "." + action;
  let cls = ref.cls;
  let moduleFile: string;
  if (!cls) {
    const file = p.source(ref.module, ref.from);
    if (!file)
      p.fail("CONTROLLER", "Cannot resolve controller module " + ref.module);
    moduleFile = file.fileName;
    const module = p.symbol(file);
    const symbol =
      module &&
      p.checker.getExportsOfModule(module).find((s) => s.name === "default");
    const exported =
      symbol &&
      (symbol.flags & ts.SymbolFlags.Alias
        ? p.checker.getAliasedSymbol(symbol)
        : symbol);
    const decl = exported?.valueDeclaration;
    if (!decl || !ts.isClassDeclaration(decl))
      p.fail(
        "CONTROLLER",
        "Expected an exported default controller class in " + file.fileName,
        file
      );
    cls = decl;
  }
  const file = cls.getSourceFile();
  p.syntax(file);
  const type = p.checker.getTypeAtLocation(cls);
  const method = type.getProperty(action)?.valueDeclaration;
  // Resources declare conventional actions even on partial controllers.
  // Explicit handlers and overrides must still resolve or fail the build.
  if (
    !method &&
    route.resourceAction &&
    p.options.onlyDocumented &&
    !p.options.overrides?.[p.context.route]
  )
    return;
  if (
    !method ||
    !(
      (ts.isMethodDeclaration(method) && method.body) ||
      (ts.isPropertyDeclaration(method) &&
        method.initializer &&
        (ts.isArrowFunction(method.initializer) ||
          ts.isFunctionExpression(method.initializer)))
    ) ||
    hasModifier(method, ts.SyntaxKind.PrivateKeyword) ||
    hasModifier(method, ts.SyntaxKind.ProtectedKeyword)
  )
    p.fail(
      "ACTION",
      "Missing public controller method " + action + " in " + file.fileName,
      cls
    );
  return {
    action,
    method,
    file: moduleFile ?? file.fileName,
    relative: path.relative(p.root, file.fileName),
    cls,
  };
}

export function decorator(p: Project, method: ts.Node) {
  if (!ts.canHaveDecorators(method)) return;
  for (const { expression } of ts.getDecorators(method) ?? []) {
    if (!ts.isCallExpression(expression)) continue;
    const symbol = p.symbol(expression.expression);
    if (
      importedName(p, expression.expression) !== "AutoSwagger" &&
      symbol?.name !== "AutoSwagger"
    )
      continue;
    const data = literal(p, expression.arguments[0], true);
    if (!data || typeof data !== "object" || Array.isArray(data))
      return p.warn(
        "METADATA",
        "Expected a static @AutoSwagger object",
        expression
      );
    return data;
  }
}
