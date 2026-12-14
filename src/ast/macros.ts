import ts from "typescript";
import { Project, unwrap, type Json } from "./project.js";
import { enumValues, initializer, origin } from "./values.js";

type Scope = Map<ts.Node, any>;
const unknown = Symbol("unresolved");
const input = Symbol("HTTP input");
// Normalized text, booleans and parsed values still depend on the request.
// Only the original input can prove a wire format or an unconditional pattern.
const derived = Symbol("derived from HTTP input");
// Keep the labels separate from constraints. A boolean predicate can supply
// display text, but never an enum, pattern or format.
class Predicate {
  constructor(
    readonly labels: ReadonlySet<string>,
    readonly negated = false
  ) {}

  or(other: Predicate) {
    return new Predicate(new Set([...this.labels, ...other.labels]));
  }
}
function dependsOnInput(value: unknown) {
  return value === input || value === derived || value instanceof Predicate;
}
const instance = Symbol("schema instance");
const field = Symbol("field context");

function dateText(day: Date, format?: string): Json {
  const iso = day.toISOString().slice(0, 10);
  if (format === undefined)
    return {
      description: "Texto em ISO 8601",
      example: iso + "T00:00:00Z",
    };
  if (format === "yyyy-MM-dd")
    return {
      description: "Data no formato yyyy-MM-dd",
      format: "date",
      example: iso,
    };
  if (format === "dd/MM/yyyy")
    return {
      description: "Data no formato dd/MM/yyyy",
      example: iso.split("-").reverse().join("/"),
    };
  return { description: "Texto no formato " + format };
}

class Closure {
  constructor(
    readonly fn: ts.FunctionLikeDeclaration,
    readonly scope: Scope
  ) {}
}
class Rule {
  constructor(readonly callback: Closure) {}
}
class Result {
  constructor(readonly value: any) {}
}

export class MacroIndex {
  private registrations = new Map<string, ts.CallExpression[]>();
  constructor(private p: Project) {
    for (const file of p.program.getSourceFiles()) {
      if (file.isDeclarationFile || file.fileName.includes("/node_modules/"))
        continue;
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "macro" &&
          node.arguments.length >= 2 &&
          p.support(node)
        ) {
          const receiver = origin(p, node.expression.expression);
          if (receiver?.startsWith("@vinejs/vine:")) {
            const key = new Trace(this, p, true).value(
              node.arguments[0],
              new Map()
            );
            if (typeof key === "string") {
              const id = receiver + "." + key;
              this.registrations.set(id, [
                ...(this.registrations.get(id) ?? []),
                node,
              ]);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
  }

  lookup(receiver: string, name: string) {
    const candidates = this.registrations.get(
      "@vinejs/vine:" + receiver + "." + name
    );
    if (candidates?.length > 1)
      this.p.fail("MACRO", "Ambiguous macro " + name, candidates[1]);
    return candidates?.[0]?.arguments[1];
  }

  infer(name: string, call: ts.CallExpression, covered: boolean) {
    const factory = this.lookup("Vine", name);
    if (!factory) {
      // Module augmentation may expose the input class without its factory.
      const signature = this.p.checker.getResolvedSignature(call)?.declaration;
      if (
        !signature ||
        !ts.isMethodSignature(signature) ||
        !signature.type ||
        !ts.isTypeReferenceNode(signature.type) ||
        !ts.isInterfaceDeclaration(signature.parent) ||
        signature.parent.name.text !== "Vine"
      )
        return;
      const cls = this.p.declaration(signature.type.typeName);
      if (!cls || !ts.isClassDeclaration(cls) || !this.p.support(cls)) return;
      const trace = new Trace(this, this.p, covered);
      trace.signature(cls, call);
      return trace;
    }
    const trace = new Trace(this, this.p, covered);
    trace.factory(factory, call.arguments, new Map());
    return trace;
  }
}

// A bounded walk of syntax, never calling a user function. Each field gets its
// own bindings, class state and evidence. Unknown input is distinct from options.
export class Trace {
  schema: Json = {};
  optional = false;
  private readonly state: Json = Object.create(null);
  private readonly methods = new Map<string, ts.MethodDeclaration>();
  private readonly active = new Set<ts.Node>();
  private readonly checks = new Set<string>();
  private accepted?: ReadonlySet<string>;
  private readonly inputs = new Map<string, Json>();
  // A shared parser may understand more types than this validator accepts.
  private readonly dateInputs = new Map<string, (day: Date) => Json>();
  private readonly typeGuards: { type: string; only: boolean }[] = [];
  private readonly modifiedArrays = new WeakSet<unknown[]>();
  private helperDepth = 0;
  private literalBase?: { options: Json; validations: unknown[] };
  private steps = 0;
  private stopped = false;
  private parent?: (args: any[]) => void;

  constructor(
    private index: MacroIndex,
    private p: Project,
    private covered: boolean
  ) {}

  signature(cls: ts.ClassDeclaration, call: ts.CallExpression) {
    this.gap(call, "Only the declaration of this Vine macro is available");
    this.construct(cls, [], new Map(), true);
  }

  private gap(node: ts.Node, reason: string) {
    if (!this.covered)
      this.p.warn(
        "MACRO",
        reason + ". Supply vine.macros, vine.rules or vine.fields metadata.",
        node
      );
    return unknown;
  }

  private descend(node: ts.Node, read: () => any) {
    if (this.stopped) return unknown;
    if (
      this.active.has(node) ||
      this.active.size >= 48 ||
      ++this.steps > 1500
    ) {
      this.stopped = true;
      return this.gap(node, "Recursive macro or static analysis limit reached");
    }
    this.active.add(node);
    try {
      return read();
    } finally {
      this.active.delete(node);
    }
  }

  private bind(name: ts.BindingName, value: any, scope: Scope) {
    if (ts.isIdentifier(name))
      scope.set(this.p.declaration(name) ?? name, value);
    else
      for (const [i, item] of name.elements.entries()) {
        if (ts.isOmittedExpression(item)) continue;
        const key = ts.isArrayBindingPattern(name)
          ? i
          : (item.propertyName ?? item.name).getText();
        const v =
          item.dotDotDotToken &&
          Array.isArray(value) &&
          !this.modifiedArrays.has(value)
            ? value.slice(i)
            : this.member(value, key, item);
        this.bind(
          item.name,
          v === undefined ? this.value(item.initializer, scope) : v,
          scope
        );
      }
  }

  private body(closure: Closure, args: any[], rule = false) {
    const { fn } = closure;
    if (!fn?.body || !this.p.support(fn))
      return this.gap(fn, "Unavailable function body");
    return this.descend(fn, () => {
      const scope = new Map(closure.scope);
      fn.parameters.forEach((param, i) => {
        const value =
          args[i] === undefined
            ? this.value(param.initializer, scope)
            : args[i];
        this.bind(param.name, value, scope);
        if (ts.isConstructorDeclaration(fn) && param.modifiers?.length)
          this.state[param.name.getText()] = value;
      });
      if (!ts.isBlock(fn.body)) return this.value(fn.body, scope);
      if (rule) this.inputGuard(fn.body.statements[0], scope);
      return this.statements(fn.body.statements, scope)?.value;
    });
  }

  private statements(
    statements: readonly ts.Statement[],
    scope: Scope
  ): Result {
    for (const s of statements) {
      if (this.stopped) break;
      if (ts.isReturnStatement(s))
        return new Result(this.value(s.expression, scope));
      if (ts.isBreakStatement(s)) break;
      if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations)
          this.bind(d.name, this.value(d.initializer, scope), scope);
      } else if (ts.isExpressionStatement(s)) this.value(s.expression, scope);
      else if (ts.isSwitchStatement(s)) {
        const v = this.value(s.expression, scope);
        if (v === unknown || dependsOnInput(v)) {
          this.gap(s, "Dynamic switch condition");
          continue;
        }
        const clauses = s.caseBlock.clauses;
        let start = clauses.findIndex(
          (c) => ts.isCaseClause(c) && this.value(c.expression, scope) === v
        );
        if (start < 0) start = clauses.findIndex(ts.isDefaultClause);
        if (start >= 0) {
          const ret = this.statements(
            clauses.slice(start).flatMap((c) => [...c.statements]),
            scope
          );
          if (ret) return ret;
        }
      } else if (ts.isIfStatement(s)) {
        if (this.patternGuard(s, scope)) continue;
        const condition = this.value(s.expression, scope);
        const branch = (stmt: ts.Statement, env: Scope) =>
          stmt &&
          this.statements(ts.isBlock(stmt) ? stmt.statements : [stmt], env);
        if (dependsOnInput(condition)) {
          const thenScope = new Map(scope);
          branch(s.thenStatement, thenScope);
          branch(s.elseStatement, new Map(scope));
          if (
            condition instanceof Predicate &&
            condition.negated &&
            !s.elseStatement
          )
            this.rejection(s, condition, scope, thenScope);
        } else if (condition === unknown) this.gap(s, "Unresolved conditional");
        else {
          const ret = branch(
            condition ? s.thenStatement : s.elseStatement,
            scope
          );
          if (ret) return ret;
        }
      } else if (!ts.isFunctionDeclaration(s) && !ts.isThrowStatement(s))
        this.gap(s, "Unsupported control flow");
    }
  }

  // Only a leading rejection in createRule constrains the whole field.
  // A typeof test inside a parsing helper may simply select a conversion.
  private inputGuard(first: ts.Statement | undefined, env: Scope) {
    if (!first || !ts.isIfStatement(first) || !this.reports(first, env)) return;
    const test = unwrap(first.expression);
    if (!ts.isBinaryExpression(test)) return;
    const op = test.operatorToken.kind;
    if (
      op !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
      op !== ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
      return;
    const left = unwrap(test.left);
    const right = unwrap(test.right);
    const [check, type] = ts.isTypeOfExpression(left)
      ? [left, right]
      : [right, left];
    if (
      !ts.isTypeOfExpression(check) ||
      !ts.isStringLiteralLike(type) ||
      !["string", "number", "boolean"].includes(type.text)
    )
      return;
    const value = unwrap(check.expression);
    if (ts.isIdentifier(value) && env.get(this.p.declaration(value)) === input)
      this.typeGuards.push({
        type: type.text,
        only: op === ts.SyntaxKind.ExclamationEqualsEqualsToken,
      });
  }

  private reports(s: ts.IfStatement, env: Scope) {
    const branch = ts.isBlock(s.thenStatement)
      ? s.thenStatement.statements[0]
      : s.thenStatement;
    if (
      !branch ||
      !ts.isExpressionStatement(branch) ||
      !ts.isCallExpression(branch.expression)
    )
      return false;
    const report = branch.expression.expression;
    return (
      ts.isPropertyAccessExpression(report) &&
      report.name.text === "report" &&
      ts.isIdentifier(report.expression) &&
      env.get(this.p.declaration(report.expression)) === field
    );
  }

  private rejection(
    s: ts.IfStatement,
    failed: Predicate,
    env: Scope,
    thenEnv: Scope
  ) {
    if (this.reports(s, env)) {
      this.accepted = failed.labels;
      return;
    }
    // "if (!ok) ok = next(value)" is equivalent to "ok || next(value)".
    // Independent checks and conditional assignments to other variables aren't.
    const condition = unwrap(s.expression);
    if (
      !ts.isPrefixUnaryExpression(condition) ||
      condition.operator !== ts.SyntaxKind.ExclamationToken
    )
      return;
    const target = unwrap(condition.operand);
    if (!ts.isIdentifier(target)) return;
    const branch = s.thenStatement;
    const stmt =
      ts.isBlock(branch) && branch.statements.length === 1
        ? branch.statements[0]
        : branch;
    if (!ts.isExpressionStatement(stmt)) return;
    const assignment = unwrap(stmt.expression);
    const binding = this.p.declaration(target);
    if (
      !ts.isBinaryExpression(assignment) ||
      assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
      !ts.isIdentifier(assignment.left) ||
      this.p.declaration(assignment.left) !== binding
    )
      return;
    const next = thenEnv.get(binding);
    if (next instanceof Predicate && !next.negated)
      env.set(binding, failed.or(next));
  }

  // Only the unconditional rejection of a failed test proves a pattern.
  // Never run the expression or apply it to a sample.
  private patternGuard(s: ts.IfStatement, env: Scope) {
    const cond = unwrap(s.expression);
    if (
      s.elseStatement ||
      !ts.isPrefixUnaryExpression(cond) ||
      cond.operator !== ts.SyntaxKind.ExclamationToken
    )
      return false;
    const call = unwrap(cond.operand);
    if (
      !ts.isCallExpression(call) ||
      !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.name.text !== "test" ||
      !call.arguments[0] ||
      !ts.isIdentifier(call.arguments[0]) ||
      env.get(this.p.declaration(call.arguments[0])) !== input ||
      !this.reports(s, env)
    )
      return false;
    const re = this.value(call.expression.expression, env);
    if (!re || !ts.isRegularExpressionLiteral(re) || !re.text.endsWith("/"))
      return false;
    this.schema.pattern = re.text.slice(1, -1);
    return true;
  }

  value(expr: ts.Expression, env: Scope): any {
    if (!expr) return;
    const n = unwrap(expr);
    return this.descend(n, () => {
      const read = (x: ts.Expression) => this.value(x, env);
      if (ts.isStringLiteralLike(n)) return n.text;
      if (ts.isNumericLiteral(n)) return Number(n.text);
      if (n.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (n.kind === ts.SyntaxKind.FalseKeyword) return false;
      if (n.kind === ts.SyntaxKind.NullKeyword) return null;
      if (n.kind === ts.SyntaxKind.ThisKeyword) return instance;
      if (ts.isArrowFunction(n) || ts.isFunctionExpression(n))
        return new Closure(n, env);
      if (ts.isIdentifier(n)) {
        if (n.text === "undefined") return;
        const d = this.p.declaration(n);
        if (env.has(d)) return env.get(d);
        if (!d || !this.p.support(d)) return unknown;
        if (ts.isFunctionDeclaration(d)) return new Closure(d, env);
        if (ts.isEnumDeclaration(d)) return enumValues(this.p, d);
        const init = initializer(d);
        return init ? read(init) : unknown;
      }
      if (ts.isObjectLiteralExpression(n)) {
        const obj = Object.create(null);
        for (const prop of n.properties) {
          if (ts.isSpreadAssignment(prop)) {
            const other = read(prop.expression);
            if (other === unknown) return unknown;
            Object.assign(obj, other);
          } else if (
            ts.isPropertyAssignment(prop) ||
            ts.isShorthandPropertyAssignment(prop)
          ) {
            const key = ts.isStringLiteralLike(prop.name)
              ? prop.name.text
              : prop.name.getText();
            obj[key] = read(
              ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
            );
          }
        }
        return obj;
      }
      if (ts.isArrayLiteralExpression(n)) {
        const items = [];
        for (const element of n.elements) {
          if (!ts.isSpreadElement(element)) items.push(read(element));
          else {
            const members = read(element.expression);
            if (!Array.isArray(members))
              return this.gap(element, "Dynamic array spread");
            items.push(...members);
          }
        }
        return items;
      }
      if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        const object = read(n.expression);
        const key = ts.isPropertyAccessExpression(n)
          ? n.name.text
          : read(n.argumentExpression);
        return this.member(object, key, n);
      }
      if (ts.isConditionalExpression(n)) {
        const condition = read(n.condition);
        if (dependsOnInput(condition)) {
          read(n.whenTrue);
          read(n.whenFalse);
          return derived;
        }
        return condition === unknown
          ? this.gap(n, "Unresolved conditional")
          : read(condition ? n.whenTrue : n.whenFalse);
      }
      if (ts.isTypeOfExpression(n)) {
        const v = read(n.expression);
        return dependsOnInput(v) ? derived : v === unknown ? unknown : typeof v;
      }
      if (ts.isPrefixUnaryExpression(n)) {
        const v = read(n.operand);
        if (
          v instanceof Predicate &&
          n.operator === ts.SyntaxKind.ExclamationToken
        )
          return new Predicate(v.labels, !v.negated);
        if (dependsOnInput(v)) return derived;
        if (v === unknown) return unknown;
        if (n.operator === ts.SyntaxKind.ExclamationToken) return !v;
        if (n.operator === ts.SyntaxKind.MinusToken && typeof v === "number")
          return -v;
      }
      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (op === ts.SyntaxKind.EqualsToken) {
          const v = read(n.right);
          if (ts.isIdentifier(n.left)) env.set(this.p.declaration(n.left), v);
          else if (ts.isPropertyAccessExpression(n.left)) {
            const obj = read(n.left.expression);
            if (obj === instance) this.state[n.left.name.text] = v;
            else if (
              obj &&
              typeof obj === "object" &&
              Object.getPrototypeOf(obj) === null
            )
              obj[n.left.name.text] = v;
          }
          return v;
        }
        const a = read(n.left);
        if (a === unknown) return unknown;
        if (
          op === ts.SyntaxKind.InstanceOfKeyword &&
          a === input &&
          ts.isIdentifier(n.right) &&
          n.right.text === "Date" &&
          this.builtin(this.p.declaration(n.right))
        )
          return false;
        if (!dependsOnInput(a)) {
          if (op === ts.SyntaxKind.QuestionQuestionToken)
            return a ?? read(n.right);
          if (op === ts.SyntaxKind.BarBarToken) return a || read(n.right);
          if (op === ts.SyntaxKind.AmpersandAmpersandToken)
            return a && read(n.right);
        }
        const b = read(n.right);
        if (b === unknown) return unknown;
        if (
          op === ts.SyntaxKind.BarBarToken &&
          a instanceof Predicate &&
          !a.negated &&
          b instanceof Predicate &&
          !b.negated
        )
          return a.or(b);
        if (dependsOnInput(a) || dependsOnInput(b)) return derived;
        if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) return a === b;
        if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return a !== b;
        if (
          op === ts.SyntaxKind.MinusToken &&
          typeof a === "number" &&
          typeof b === "number"
        )
          return a - b;
        if (
          op === ts.SyntaxKind.PlusToken &&
          [a, b].every((v) => ["string", "number"].includes(typeof v))
        )
          return a + b;
      }
      if (ts.isNewExpression(n)) {
        const cls = this.p.declaration(n.expression);
        if (cls && ts.isClassDeclaration(cls)) {
          this.construct(cls, n.arguments?.map(read) ?? [], new Map());
          return instance;
        }
      }
      if (ts.isCallExpression(n)) return this.call(n, env);
      if (ts.isRegularExpressionLiteral(n)) return n;
      return this.gap(n, "Unsupported expression in macro");
    });
  }

  private member(object: unknown, key: unknown, node: ts.Node) {
    if (object === unknown || key === unknown) return unknown;
    if (dependsOnInput(object) || dependsOnInput(key)) return derived;
    if (typeof key !== "string" && typeof key !== "number") return unknown;
    if (Array.isArray(object) && this.modifiedArrays.has(object))
      return derived;
    if (object === instance) return this.state[key];
    if (object === field)
      return this.gap(node, "Runtime field context " + node.getText());
    return object != null && Object.hasOwn(Object(object), key)
      ? object[key]
      : undefined;
  }

  private builtin(declaration?: ts.Declaration) {
    return (
      !!declaration &&
      this.p.program.isSourceFileDefaultLibrary(declaration.getSourceFile())
    );
  }

  // Model data flow through selected standard-library operations. No sample
  // value, RegExp, array iteration or user callback is executed. A same-named
  // method on a project object must still go through normal symbol resolution.
  private standardCall(
    n: ts.CallExpression,
    receiver: unknown,
    args: unknown[]
  ) {
    const callee = n.expression;
    const flows = dependsOnInput(receiver) || args.some(dependsOnInput);
    if (!flows && !Array.isArray(receiver)) return;
    const signature = this.p.checker.getResolvedSignature(n)?.declaration;
    if (!this.builtin(signature)) return;
    if (ts.isIdentifier(callee)) {
      if (
        flows &&
        this.builtin(this.p.declaration(callee)) &&
        [
          "String",
          "Number",
          "Array",
          "encodeURI",
          "encodeURIComponent",
        ].includes(callee.text)
      )
        return derived;
      return;
    }
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !ts.isInterfaceDeclaration(signature.parent)
    )
      return;
    const owner = signature.parent.name.text;
    const key = callee.name.text;
    if (
      owner === "RegExp" &&
      key === "test" &&
      receiver &&
      ts.isRegularExpressionLiteral(receiver as ts.Node) &&
      flows
    )
      return derived;
    if (owner === "NumberConstructor" && key === "parseInt" && flows)
      return derived;
    if (owner === "String" && flows) {
      if (
        [
          "trim",
          "trimStart",
          "trimEnd",
          "toUpperCase",
          "toLowerCase",
          "slice",
          "split",
          "charCodeAt",
        ].includes(key)
      )
        return derived;
      if (
        key === "replace" &&
        typeof args[1] === "string" &&
        (typeof args[0] === "string" ||
          (args[0] && ts.isRegularExpressionLiteral(args[0] as ts.Node)))
      )
        return derived;
    }
    if (owner === "Array" || owner === "ReadonlyArray") {
      if (flows && ["indexOf", "includes"].includes(key)) return derived;
      // A predicate can update a local working array. Invalidate its contents
      // for every alias instead of treating the original indices as constants.
      if (
        (flows || this.helperDepth) &&
        ["fill", "push", "pop", "shift", "unshift"].includes(key)
      ) {
        if (Array.isArray(receiver)) this.modifiedArrays.add(receiver);
        return derived;
      }
      const callback = args[0];
      if (
        callback instanceof Closure &&
        ["some", "every", "map", "reduce"].includes(key) &&
        (flows || [...callback.scope.values()].some(dependsOnInput))
      ) {
        // Inspect the callback once with symbolic arguments. Opaque calls
        // inside it are still diagnostics, even in a nested predicate.
        this.body(
          callback,
          callback.fn.parameters.map(() => derived)
        );
        return derived;
      }
    }
  }

  factory(factory: ts.Expression, args: readonly ts.Expression[], env: Scope) {
    const fn = this.value(factory, env);
    if (!(fn instanceof Closure))
      return this.gap(factory, "Unresolved macro factory");
    return this.body(
      fn,
      args.map((arg) => this.value(arg, env))
    );
  }

  private call(n: ts.CallExpression, env: Scope): any {
    const callee = n.expression;
    const read = (x: ts.Expression) => this.value(x, env);
    let receiver: unknown;
    let fn: unknown;
    if (callee.kind === ts.SyntaxKind.SuperKeyword) {
      this.parent?.(n.arguments.map(read));
      return instance;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const key = callee.name.text;
      const base = callee.expression;
      const id = origin(this.p, base);
      if (id === "@vinejs/vine:default" || id === "@vinejs/vine:vine") {
        if (key === "createRule") return new Rule(read(n.arguments[0]));
        if (["string", "number", "boolean"].includes(key)) {
          this.schema.type = key;
          return instance;
        }
        const factory = this.index.lookup("Vine", key);
        if (factory) return this.factory(factory, n.arguments, env);
      }
      if (id === "luxon:DateTime" && key === "invalid") return derived;
      if (
        id === "luxon:DateTime" &&
        ["isDateTime", "fromFormat", "fromMillis", "fromISO"].includes(key) &&
        read(n.arguments[0]) === input
      ) {
        if (key === "isDateTime") return false;
        if (key === "fromMillis")
          this.dateInputs.set("number", (day) => ({
            description: "Timestamp Unix em milissegundos",
            example: day.getTime(),
          }));
        else if (key === "fromISO") this.dateInputs.set("string", dateText);
        else {
          const format = read(n.arguments[1]);
          if (typeof format !== "string")
            return this.gap(n, "Unresolved input date format");
          this.dateInputs.set("string", (day) => dateText(day, format));
        }
        return derived;
      }
      if (base.getText() === "Object" && key === "values") {
        const obj = read(n.arguments[0]);
        return obj && typeof obj === "object" ? Object.values(obj) : unknown;
      }
      receiver = read(base);
      if (receiver === field && (key === "report" || key === "mutate")) return;
      if (receiver === instance) {
        if (key === "transform" || key === "clone") return instance;
        if (this.literalBase && !this.methods.has(key)) {
          if (key === "cloneOptions") return this.literalBase.options;
          if (key === "cloneValidations") return this.literalBase.validations;
        }
        if (key === "use") {
          const rule = read(n.arguments[0]);
          if (rule !== instance && rule !== unknown)
            this.gap(n, "Unresolved custom validation");
          return instance;
        }
        if (this.chain(key, n.arguments, env)) return instance;
      }
      fn = this.member(receiver, key, callee);
    } else fn = read(callee);
    const args = n.arguments.map(read);
    if (fn instanceof Rule && fn.callback instanceof Closure) {
      this.body(fn.callback, [input, args[0], field], true);
      return instance;
    }
    if (!(fn instanceof Closure)) {
      const standard = this.standardCall(n, receiver, args);
      if (standard !== undefined) return standard;
    }
    if (args.some(dependsOnInput) || dependsOnInput(receiver)) {
      const name = ts.isIdentifier(callee) ? callee.text : callee.getText();
      if (!(fn instanceof Closure))
        return this.gap(n, "Opaque input check " + name);
      let label: string;
      if (!this.helperDepth && ts.isIdentifier(callee)) {
        this.checks.add(name);
        const symbol = this.p.symbol(callee)?.name ?? name;
        const acronym = /^(?:validate|isValid)([A-Z][A-Z0-9]+)$/.exec(symbol);
        if (
          acronym &&
          this.p.checker.getTypeAtLocation(n).flags & ts.TypeFlags.BooleanLike
        )
          label = acronym[1];
      }
      this.helperDepth++;
      try {
        this.body(fn, args);
      } finally {
        this.helperDepth--;
      }
      return label ? new Predicate(new Set([label])) : derived;
    }
    if (fn instanceof Closure) return this.body(fn, args);
    return this.gap(n, "Dynamic rule or helper " + callee.getText());
  }

  rule(expr: ts.Expression) {
    const before = this.checks.size;
    const dates = this.dateInputs.size;
    const previous = JSON.stringify(this.schema);
    const value = this.value(expr, new Map());
    return (
      value === instance &&
      (this.checks.size > before ||
        this.dateInputs.size > dates ||
        previous !== JSON.stringify(this.schema))
    );
  }

  chain(key: string, args: readonly ts.Expression[], env = new Map() as Scope) {
    const method = this.methods.get(key);
    if (method) {
      const values = args.map((a) => {
        const value = this.value(a, env);
        return value instanceof Closure
          ? this.gap(a, "Runtime callback argument")
          : value;
      });
      this.body(new Closure(method, env), values);
      return true;
    }
    const factory = this.index.lookup(
      "Vine" +
        { string: "String", number: "Number", boolean: "Boolean" }[
          this.schema.type
        ],
      key
    );
    if (factory) {
      this.factory(factory, args, env);
      return true;
    }
    if (key === "optional") this.optional = true;
    else if (key === "nullable") this.schema.nullable = true;
    else if (["email", "uuid"].includes(key)) this.schema.format = key;
    else if (["minLength", "maxLength", "min", "max"].includes(key)) {
      const value = this.value(args[0], env);
      if (typeof value !== "number") return false;
      this.schema[key === "min" || key === "max" ? key + "imum" : key] = value;
    } else if (key === "regex") {
      const re = this.value(args[0], env);
      if (!re || !ts.isRegularExpressionLiteral(re) || !re.text.endsWith("/"))
        return false;
      this.schema.pattern = re.text.slice(1, -1);
    } else return false;
    return true;
  }

  private construct(
    cls: ts.ClassDeclaration,
    args: any[],
    params: Map<string, ts.TypeNode>,
    typeOnly = false
  ) {
    if (!this.p.support(cls))
      return this.gap(cls, "Excluded or external macro class");
    this.descend(cls, () => {
      const base = cls.heritageClauses?.find(
        (h) => h.token === ts.SyntaxKind.ExtendsKeyword
      )?.types[0];
      const parent = base && this.p.declaration(base.expression);
      const types =
        base?.typeArguments?.map((t) => params.get(t.getText()) ?? t) ?? [];
      const previous = this.parent;
      this.parent = (values) => {
        if (
          origin(this.p, base?.expression) === "@vinejs/vine:BaseLiteralType"
        ) {
          this.literalBase = {
            options: values[0] ?? {},
            validations: values[1] ?? [],
          };
          this.inputType(types[0], params);
          if (values[0]?.isOptional === true) this.optional = true;
          if (values[0]?.allowNull === true) this.schema.nullable = true;
        } else if (parent && ts.isClassDeclaration(parent)) {
          const next = new Map(params);
          parent.typeParameters?.forEach((t, i) =>
            next.set(t.name.text, types[i] ?? t.default)
          );
          this.construct(parent, values, next, typeOnly);
        }
      };
      for (const m of cls.members) {
        if (
          ts.isMethodDeclaration(m) &&
          m.body &&
          !this.methods.has(m.name.getText())
        )
          this.methods.set(m.name.getText(), m);
        if (!typeOnly && ts.isPropertyDeclaration(m) && m.initializer) {
          const key = m.name.getText();
          if (
            ["schemaName", "dataTypeValidator", "validations"].includes(key) ||
            key.endsWith(".SUBTYPE]")
          ) {
            const value = this.value(m.initializer, new Map());
            if (["string", "number", "boolean"].includes(value))
              this.schema.type ??= value;
          }
        }
      }
      const ctor = cls.members.find(
        (m) => ts.isConstructorDeclaration(m) && m.body
      ) as ts.ConstructorDeclaration;
      if (ctor && !typeOnly) this.body(new Closure(ctor, new Map()), args);
      else this.parent(args);
      this.parent = previous;
    });
  }

  private inputType(node: ts.TypeNode, params: Map<string, ts.TypeNode>) {
    if (!node) return;
    this.descend(node, () => {
      if (ts.isUnionTypeNode(node))
        return node.types.forEach((t) => this.inputType(t, params));
      if (ts.isParenthesizedTypeNode(node))
        return this.inputType(node.type, params);
      if (ts.isTypeReferenceNode(node)) {
        const inner = params.get(node.typeName.getText());
        if (inner) return this.inputType(inner, params);
        const d = this.p.declaration(node.typeName);
        if (d && ts.isTypeAliasDeclaration(d) && this.p.support(d)) {
          const next = new Map(params);
          d.typeParameters?.forEach((param, i) =>
            next.set(param.name.text, node.typeArguments?.[i] ?? param.default)
          );
          return this.inputType(d.type, next);
        }
        if (d && ts.isEnumDeclaration(d)) {
          for (const value of Object.values(enumValues(this.p, d))) {
            const key = typeof value;
            this.inputs.set(key, {
              enum: [...(this.inputs.get(key)?.enum ?? []), value],
            });
          }
        }
        return; // A class instance cannot be sent over JSON.
      }
      if (node.kind === ts.SyntaxKind.UndefinedKeyword) this.optional = true;
      if (ts.isLiteralTypeNode(node)) {
        const value = this.value(node.literal as ts.Expression, new Map());
        if (value === null) this.schema.nullable = true;
        else if (["string", "number", "boolean"].includes(typeof value)) {
          const key = typeof value;
          this.inputs.set(key, {
            enum: [...(this.inputs.get(key)?.enum ?? []), value],
          });
        }
      }
      const type = node.getText();
      if (
        ["string", "number", "boolean"].includes(type) &&
        !this.inputs.has(type)
      )
        this.inputs.set(type, {});
    });
  }

  finish(at: ts.Node, nextDay = () => 0) {
    const inputs = new Map(this.inputs);
    if (!inputs.size && (this.dateInputs.size || this.typeGuards.length)) {
      if (this.schema.type) inputs.set(this.schema.type, {});
      else for (const type of this.dateInputs.keys()) inputs.set(type, {});
    }
    const declared = inputs.size;
    for (const guard of this.typeGuards) {
      for (const type of inputs.keys()) {
        const matches = (type === "integer" ? "number" : type) === guard.type;
        if (guard.only ? !matches : matches) inputs.delete(type);
      }
    }
    if (declared && !inputs.size) {
      this.gap(at, "Type guards reject all declared HTTP input types");
      return { schema: this.schema, optional: this.optional };
    }
    const day = this.dateInputs.size
      ? new Date(Date.UTC(2026, 0, 15 + nextDay()))
      : undefined;
    const alternatives: Json[] = [];
    let textDescription: string;
    for (const [type, meta] of inputs) {
      const date = this.dateInputs.get(type)?.(day);
      const option: Json = { type, ...date, ...meta };
      if (date) {
        if (type === "string") textDescription = date.description;
        if (meta.enum && !meta.enum.includes(option.example))
          delete option.example;
        option.description += ".";
        if (inputs.size > 1)
          option.title = type === "string" ? "Data em texto" : "Timestamp Unix";
      }
      alternatives.push(option);
    }
    if (
      alternatives.length === 2 &&
      this.dateInputs.size === 2 &&
      inputs.has("string") &&
      inputs.has("number")
    ) {
      if (alternatives[0].type !== "string") alternatives.reverse();
      this.schema.description ??=
        textDescription + " ou timestamp Unix em milissegundos.";
      if (alternatives[0].example !== undefined)
        this.schema.example ??= alternatives[0].example;
    }
    if (alternatives.length) {
      delete this.schema.type;
      Object.assign(
        this.schema,
        alternatives.length === 1 ? alternatives[0] : { oneOf: alternatives }
      );
    }
    if (!this.schema.type && !this.schema.oneOf && !this.stopped)
      this.gap(at, "No static HTTP input type");
    if (this.checks.size)
      this.schema.description ??=
        this.accepted?.size === this.checks.size
          ? [...this.accepted].join(" ou ")
          : "Input checks: " + [...this.checks].join(", ");
    return { schema: this.schema, optional: this.optional };
  }
}
