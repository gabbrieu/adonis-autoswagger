import ts from "typescript";
import { Project, unwrap, type Json } from "./project.js";

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind) {
  return (
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((m) => m.kind === kind)
  );
}

export function importedName(p: Project, expr: ts.Expression) {
  const name = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
  const local = p.checker.getSymbolAtLocation(name)?.declarations?.[0];
  if (local && ts.isImportSpecifier(local))
    return (local.propertyName ?? local.name).text;
  return name.getText();
}

// Resolve external identities even in a source-only checkout without dependency declarations.
export function origin(
  p: Project,
  expr: ts.Node,
  seen = new Set<ts.Node>()
): string {
  if (!expr || seen.has(expr)) return;
  seen.add(expr);
  if (ts.isPropertyAccessExpression(expr)) {
    const ns = origin(p, expr.expression, seen);
    if (ns?.endsWith(":*")) return ns.slice(0, -1) + expr.name.text;
  }
  const symbol = p.checker.getSymbolAtLocation(expr);
  const decl = symbol?.declarations?.[0];
  if (!decl) return;
  if (
    ts.isImportClause(decl) ||
    ts.isImportSpecifier(decl) ||
    ts.isNamespaceImport(decl) ||
    ts.isExportSpecifier(decl)
  ) {
    const parent = ts.findAncestor(
      decl,
      (n) => ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
    ) as ts.ImportDeclaration | ts.ExportDeclaration;
    const module = parent?.moduleSpecifier;
    const name = ts.isImportClause(decl)
      ? "default"
      : ts.isNamespaceImport(decl)
        ? "*"
        : (decl.propertyName ?? decl.name).text;
    if (module && ts.isStringLiteral(module)) {
      const id = module.text;
      if (id === "@vinejs/vine" || id === "luxon") return id + ":" + name;
      const file = p.source(id, module.getSourceFile().fileName);
      const mod = file && p.symbol(file);
      const entry =
        mod &&
        p.checker.getExportsOfModule(mod).find((s) => s.name === name)
          ?.declarations?.[0];
      if (entry && ts.isExportSpecifier(entry))
        return (
          origin(p, entry.name, seen) ?? origin(p, entry.propertyName, seen)
        );
      if (entry && ts.isVariableDeclaration(entry))
        return origin(p, entry.initializer, seen);
    }
    if (!module && ts.isExportSpecifier(decl)) {
      const target =
        p.checker.getExportSpecifierLocalTargetSymbol(decl)?.declarations?.[0];
      if (target && (ts.isImportSpecifier(target) || ts.isImportClause(target)))
        return origin(p, target.name, seen);
    }
  }
  if (ts.isVariableDeclaration(decl)) return origin(p, decl.initializer, seen);
  const resolved = p.symbol(expr);
  const file = resolved?.declarations?.[0]?.getSourceFile().fileName;
  if (file?.includes("/@vinejs/vine/")) return "@vinejs/vine:" + resolved.name;
}

export function isVine(p: Project, expr: ts.Expression) {
  const id = origin(p, expr);
  return id === "@vinejs/vine:default" || id === "@vinejs/vine:vine";
}

export function initializer(decl?: ts.Declaration) {
  if (!decl) return;
  if (
    (ts.isVariableDeclaration(decl) &&
      decl.parent.flags & ts.NodeFlags.Const) ||
    ts.isPropertyAssignment(decl) ||
    ts.isPropertyDeclaration(decl)
  )
    return decl.initializer;
  if (ts.isExportAssignment(decl)) return decl.expression;
}

export function follow(p: Project, expr: ts.Expression): ts.Expression {
  const seen = new Set<ts.Expression>();
  while (expr) {
    expr = unwrap(expr);
    if (seen.has(expr)) p.fail("CYCLE", "Circular constant", expr);
    seen.add(expr);
    if (!ts.isIdentifier(expr) && !ts.isPropertyAccessExpression(expr)) break;
    const next = initializer(p.declaration(expr));
    if (!next) break;
    expr = next;
  }
  return expr;
}

export function returned(fn: ts.FunctionLikeDeclaration) {
  if (!fn.body) return;
  if (!ts.isBlock(fn.body)) return fn.body;
  const statements = fn.body.statements;
  const last = statements.at(-1);
  if (
    last &&
    ts.isReturnStatement(last) &&
    statements
      .slice(0, -1)
      .every(
        (s) =>
          ts.isVariableStatement(s) &&
          s.declarationList.flags & ts.NodeFlags.Const
      )
  )
    return last.expression;
}

export function propertyName(p: Project, name: ts.PropertyName): string {
  if (ts.isComputedPropertyName(name)) {
    const value = literal(p, name.expression);
    if (typeof value === "string" || typeof value === "number")
      return String(value);
    p.fail("KEY", "Expected a static property name", name);
  }
  return name.text;
}

export function enumValues(p: Project, decl: ts.EnumDeclaration): Json {
  if (!p.support(decl))
    p.fail("EXCLUDED", "Excluded enum " + decl.name.text, decl);
  return Object.fromEntries(
    decl.members.map((member) => {
      const value = p.checker.getConstantValue(member);
      if (value === undefined) p.warn("ENUM", "Unresolved enum member", member);
      return [propertyName(p, member.name), value];
    })
  );
}

// Only JSON data and explicitly recognized references cross this boundary.
// A reference is resolved later, when the final metadata actually uses it.
export class Binding {
  constructor(readonly node: ts.Declaration | ts.CallExpression) {}
}

export function vineCall(p: Project, expr: ts.Expression) {
  let current = follow(p, expr);
  while (
    current &&
    ts.isCallExpression(current) &&
    ts.isPropertyAccessExpression(current.expression)
  ) {
    const base = current.expression.expression;
    if (isVine(p, base)) return true;
    current = unwrap(base);
  }
  return false;
}

interface ConfigLiteral {
  skip: Set<string>;
  dynamic: (node: ts.Node, option?: string) => undefined;
}

export function literal(
  p: Project,
  expr: ts.Expression,
  mode: boolean | ConfigLiteral = false
): any {
  const metadata = mode === true;
  const config = typeof mode === "object" ? mode : undefined;
  let option: string | undefined;
  const stack = new Set<ts.Expression>();
  const dynamic = (node: ts.Node) =>
    config
      ? config.dynamic(node, option)
      : p.warn(
          "DYNAMIC",
          "Expression is not static. Provide declarative metadata or an operation override.",
          node
        );
  function read(input: ts.Expression): any {
    if (!input) return undefined;
    const n = unwrap(input);
    if (config) p.syntax(n.getSourceFile());
    if (stack.has(n)) return dynamic(n);
    stack.add(n);
    try {
      if (ts.isStringLiteralLike(n)) return n.text;
      if (ts.isNumericLiteral(n)) return Number(n.text);
      if (n.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (n.kind === ts.SyntaxKind.FalseKeyword) return false;
      if (n.kind === ts.SyntaxKind.NullKeyword) return null;
      if (ts.isIdentifier(n) && n.text === "undefined") return undefined;
      if (ts.isPrefixUnaryExpression(n)) {
        const v = read(n.operand);
        if (typeof v === "number" && n.operator === ts.SyntaxKind.MinusToken)
          return -v;
        if (
          typeof v === "boolean" &&
          n.operator === ts.SyntaxKind.ExclamationToken
        )
          return !v;
      }
      if (ts.isTemplateExpression(n)) {
        let value = n.head.text;
        for (const { expression, literal } of n.templateSpans) {
          const part = read(expression);
          if (!["string", "number", "boolean"].includes(typeof part))
            return dynamic(n);
          value += String(part) + literal.text;
        }
        return value;
      }
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        const a = read(n.left),
          b = read(n.right);
        if ([a, b].every((x) => typeof x === "string" || typeof x === "number"))
          return a + b;
      }
      if (ts.isConditionalExpression(n)) {
        const cond = read(n.condition);
        if (typeof cond === "boolean")
          return read(cond ? n.whenTrue : n.whenFalse);
      }
      if (ts.isArrayLiteralExpression(n)) {
        const result = [];
        for (const element of n.elements) {
          if (ts.isSpreadElement(element)) {
            const array = read(element.expression);
            if (Array.isArray(array)) result.push(...array);
            else dynamic(element);
          } else result.push(read(element));
        }
        return result;
      }
      if (ts.isObjectLiteralExpression(n)) {
        const data: Json = Object.create(null);
        for (const prop of n.properties) {
          if (ts.isSpreadAssignment(prop)) {
            const spread = read(prop.expression);
            if (
              spread &&
              typeof spread === "object" &&
              !(spread instanceof Binding)
            )
              Object.assign(data, spread);
            else dynamic(prop);
          } else if (
            ts.isPropertyAssignment(prop) ||
            ts.isShorthandPropertyAssignment(prop)
          ) {
            const key = propertyName(p, prop.name);
            if (config && option === undefined && config.skip.has(key))
              continue;
            const parent = option;
            option ??= key;
            data[key] = read(
              ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
            );
            option = parent;
          } else dynamic(prop);
        }
        return { ...data };
      }
      if (
        ts.isIdentifier(n) ||
        ts.isPropertyAccessExpression(n) ||
        ts.isElementAccessExpression(n)
      ) {
        const decl = p.declaration(n);
        if (decl) {
          if (ts.isEnumDeclaration(decl)) return enumValues(p, decl);
          if (ts.isEnumMember(decl))
            return p.checker.getConstantValue(decl) ?? dynamic(n);
          if (
            metadata &&
            (ts.isClassDeclaration(decl) ||
              ts.isInterfaceDeclaration(decl) ||
              ts.isTypeAliasDeclaration(decl))
          )
            return new Binding(decl);
          const value = initializer(decl);
          if (value) {
            if (
              metadata &&
              (ts.isVariableDeclaration(decl) ||
                ts.isPropertyDeclaration(decl) ||
                ts.isExportAssignment(decl)) &&
              ts.isCallExpression(unwrap(value)) &&
              vineCall(p, value)
            )
              return new Binding(decl);
            return read(value);
          }
        }
        if (!ts.isIdentifier(n)) {
          const object = read(n.expression);
          const key = ts.isPropertyAccessExpression(n)
            ? n.name.text
            : read(n.argumentExpression);
          if (object === undefined) return;
          if (object && Object.hasOwn(object, key)) return object[key];
        }
      }
      if (ts.isCallExpression(n)) {
        if (
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.getText() === "Object" &&
          n.expression.name.text === "values"
        ) {
          const object = read(n.arguments[0]);
          if (object && typeof object === "object")
            return Object.values(object);
        }
        if (metadata && vineCall(p, n)) return new Binding(n);
        if (metadata && !n.arguments.length) {
          const method = p.declaration(n.expression);
          if (
            method &&
            ts.isMethodDeclaration(method) &&
            hasModifier(method, ts.SyntaxKind.StaticKeyword)
          ) {
            p.syntax(method.getSourceFile());
            const value = returned(method);
            if (value) return read(value);
          }
        }
      }
      return dynamic(n);
    } finally {
      stack.delete(n);
    }
  }
  return read(expr);
}
