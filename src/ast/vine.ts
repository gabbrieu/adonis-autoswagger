import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import type { VineMapping } from "../options.js";
import { Project, hidden, unwrap, type Json } from "./project.js";
import { initializer, isVine, literal, propertyName } from "./values.js";

import { MacroIndex, Trace } from "./macros.js";

interface Field {
  trace?: Trace;
  mapping?: VineMapping;
  schema: Json;
  optional?: boolean;
}

export function choices(values: unknown[]): Json {
  const unique = [...new Set(values)];
  const type = typeof unique[0];
  if (
    !unique.length ||
    unique.some((x) => !["number", "string", "boolean"].includes(typeof x))
  )
    return {};
  return {
    ...(unique.every((v) => typeof v === type) && {
      type: unique.every(Number.isInteger) ? "integer" : type,
    }),
    enum: unique,
  };
}

function apply(field: Field, mapping: VineMapping): Field {
  const schema = { ...(!mapping.replace && field.schema), ...mapping.schema };
  const nullable =
    mapping.nullable ?? mapping.schema.nullable ?? field.schema.nullable;
  if (nullable !== undefined) schema.nullable = nullable;
  const optional = mapping.optional ?? field.optional ?? field.trace?.optional;
  return mapping.replace
    ? { schema, optional }
    : { ...field, schema, optional };
}

export class VineReader {
  private macros: MacroIndex;
  private active = new Set<ts.Node>();
  constructor(private p: Project) {}

  private mapping(
    kind: "macros" | "rules",
    name: string,
    args: readonly ts.Expression[]
  ) {
    const mappings = this.p.options.vine?.[kind];
    if (!mappings || !Object.hasOwn(mappings, name)) return;
    const entry = mappings[name];
    const list = Array.isArray(entry) ? entry : [entry];
    const candidates = list.filter((m) => m.args?.length === args.length);
    if (candidates.length) {
      const values = args.map((arg) => literal(this.p, arg));
      const match = candidates.find((m) => isDeepStrictEqual(m.args, values));
      if (match) return match;
    }
    return list.find((m) => !m.args);
  }

  private enter<T>(node: ts.Node, read: () => T) {
    if (this.active.has(node))
      this.p.fail("VINE_CYCLE", "Recursive validator or spread", node);
    this.active.add(node);
    try {
      return read();
    } finally {
      this.active.delete(node);
    }
  }

  private resolve(expr: ts.Expression): ts.Expression {
    const seen = new Set<ts.Node>();
    while (expr) {
      expr = unwrap(expr);
      if (seen.has(expr))
        this.p.fail("VINE_CYCLE", "Recursive validator alias", expr);
      seen.add(expr);
      if (!ts.isIdentifier(expr) && !ts.isPropertyAccessExpression(expr)) break;
      const decl = this.p.declaration(expr);
      const value = initializer(decl);
      if (!value) break;
      this.p.check(decl, "validators");
      expr = value;
    }
    return expr;
  }

  private fields(expr: ts.Expression): Map<string, ts.Expression> {
    const input = this.resolve(expr);
    const fields = new Map<string, ts.Expression>();
    if (!input)
      this.p.fail("VINE_OBJECT", "Missing validator properties", expr);
    return this.enter(input, () => {
      if (
        ts.isCallExpression(input) &&
        ts.isPropertyAccessExpression(input.expression)
      ) {
        const method = input.expression.name.text;
        if (method === "getProperties" || method === "clone")
          return this.fields(input.expression.expression);
        if (method === "object" && isVine(this.p, input.expression.expression))
          return this.fields(input.arguments[0]);
      }
      if (!ts.isObjectLiteralExpression(input)) {
        this.p.warn(
          "VINE_OBJECT",
          "Expected static validator fields or spread",
          input
        );
        return fields;
      }
      for (const prop of input.properties) {
        if (ts.isSpreadAssignment(prop)) {
          for (const [name, value] of this.fields(prop.expression))
            fields.set(name, value);
        } else if (
          ts.isShorthandPropertyAssignment(prop) ||
          ts.isPropertyAssignment(prop)
        ) {
          const name = propertyName(this.p, prop.name);
          if (hidden(prop)) fields.delete(name);
          else
            fields.set(
              name,
              ts.isShorthandPropertyAssignment(prop)
                ? prop.name
                : prop.initializer
            );
        } else this.p.warn("VINE_FIELD", "Unknown validator property", prop);
      }
      return fields;
    });
  }

  private object(expr: ts.Expression, path: string): Field {
    const properties: Json = Object.create(null);
    const required: string[] = [];
    // Distinct, deterministic dates for sibling fields, including ranges.
    let day = 0;
    const nextDay = () => day++;
    for (const [name, value] of this.fields(expr)) {
      const field = this.read(value, path + "." + name, nextDay);
      properties[name] = field.schema;
      if (!field.optional) required.push(name);
    }
    return {
      schema: {
        type: "object",
        properties,
        ...(required.length && { required }),
      },
    };
  }

  read(expr: ts.Expression, path: string, nextDay?: () => number): Field {
    const override = this.p.options.vine?.fields?.[path];
    const field = this.parse(expr, path, !!override);
    if (field.trace) {
      const inferred = field.trace.finish(expr, nextDay);
      field.schema = { ...inferred.schema, ...field.schema };
      field.optional ??= inferred.optional;
    }
    const mapped = field.mapping ? apply(field, field.mapping) : field;
    return override ? apply(mapped, override) : mapped;
  }

  private parse(expr: ts.Expression, path: string, covered: boolean): Field {
    const node = this.resolve(expr);
    if (!node) this.p.fail("VINE", "Missing validator argument for " + path);
    return this.enter(node, () => {
      if (
        !ts.isCallExpression(node) ||
        !ts.isPropertyAccessExpression(node.expression)
      ) {
        if (!covered)
          this.p.warn("VINE", "Cannot infer input for " + path, node);
        return { schema: {} };
      }
      const name = node.expression.name.text;
      const base = node.expression.expression;
      const args = node.arguments;
      const withMeta =
        ts.isCallExpression(base) &&
        ts.isPropertyAccessExpression(base.expression) &&
        base.expression.name.text === "withMeta" &&
        isVine(this.p, base.expression.expression);
      if (isVine(this.p, base) || withMeta) {
        if (name === "compile") return this.parse(args[0], path, covered);
        if (name === "create") return this.object(args[0], path);
        if (name === "object") return this.object(args[0], path);
        if (name === "array" || name === "record") {
          const item = this.read(args[0], path + "[]").schema;
          return {
            schema:
              name === "array"
                ? { type: "array", items: item }
                : { type: "object", additionalProperties: item },
          };
        }
        const custom = this.mapping("macros", name, args);
        if (custom?.replace) return apply({ schema: {} }, custom);
        this.macros ??= new MacroIndex(this.p);
        const trace = this.macros.infer(name, node, !!custom || covered);
        if (trace) return { schema: {}, trace, mapping: custom || undefined };
        if (custom) return apply({ schema: {} }, custom);
        if (["string", "number", "boolean"].includes(name))
          return { schema: { type: name } };
        if (name === "any") return { schema: {} };
        if (name === "date" && !args.length)
          return { schema: { type: "string", format: "date" } };
        if (name === "file")
          return { schema: { type: "string", format: "binary" } };
        if (name === "enum" || name === "literal") {
          const value = literal(this.p, args[0]);
          const values =
            name === "literal"
              ? [value]
              : Array.isArray(value)
                ? value
                : Object.values(value ?? {});
          const schema = choices(values);
          if (!schema.enum && !covered)
            this.p.warn("VINE_ENUM", "Unresolved choices for " + path, node);
          return { schema };
        }
        if (!covered)
          this.p.warn(
            "VINE_MACRO",
            "Map vine." +
              name +
              " for " +
              path +
              " in vine.macros or vine.fields",
            node
          );
        return { schema: {} };
      }

      const field = this.parse(base, path, covered);
      const schema = field.schema;
      if (name === "optional") return { ...field, optional: true };
      if (name === "nullable")
        return { ...field, schema: { ...schema, nullable: true } };

      let rule = name;
      let params: readonly ts.Expression[] = args;
      if (name === "use" && args[0]) {
        const call = unwrap(args[0]);
        const fn = ts.isCallExpression(call) ? call.expression : call;
        const decl = this.p.declaration(fn);
        rule =
          decl && ts.isVariableDeclaration(decl)
            ? decl.name.getText()
            : fn.getText();
        params = ts.isCallExpression(call) ? call.arguments : [];
      }
      const mapping = this.mapping("rules", rule, params);
      if (mapping) return apply(field, mapping);
      if (
        [
          "transform",
          "trim",
          "normalizeEmail",
          "toUpperCase",
          "toLowerCase",
          "escape",
          "clone",
          "allowUnknownProperties",
          "bail",
        ].includes(name)
      )
        return field;
      if (field.trace?.chain(name, args)) return field;
      if (
        covered &&
        ![
          "min",
          "max",
          "minLength",
          "maxLength",
          "fixedLength",
          "range",
          "email",
          "uuid",
          "url",
          "regex",
        ].includes(name)
      )
        return field;
      if (!field.trace && this.macros) {
        const receiver = {
          string: "VineString",
          number: "VineNumber",
          boolean: "VineBoolean",
        }[schema.type];
        const factory = receiver && this.macros.lookup(receiver, name);
        if (factory || (name === "use" && args[0])) {
          const trace = new Trace(this.macros, this.p, false);
          trace.schema = { ...schema };
          if (factory) trace.factory(factory, args, new Map());
          else if (!trace.rule(args[0])) {
            this.p.warn(
              "VINE_RULE",
              "Untranslated rule " + rule + " for " + path,
              node
            );
            return field;
          }
          return {
            ...field,
            ...trace.finish(node),
            optional: field.optional || trace.optional,
          };
        }
      }
      const formats = { email: "email", url: "uri", uuid: "uuid" };
      if (Object.hasOwn(formats, name)) schema.format = formats[name];
      else if (name === "withoutDecimals") schema.type = "integer";
      else if (name === "distinct" && !args.length) schema.uniqueItems = true;
      else if (["positive", "negative"].includes(name)) {
        schema[name === "positive" ? "minimum" : "maximum"] = 0;
        schema[name === "positive" ? "exclusiveMinimum" : "exclusiveMaximum"] =
          true;
      } else if (
        [
          "min",
          "max",
          "minLength",
          "maxLength",
          "fixedLength",
          "range",
        ].includes(name)
      ) {
        const values = args.map((arg) => literal(this.p, arg));
        const bounds = Array.isArray(values[0]) ? values[0] : values;
        if (
          typeof bounds[0] !== "number" ||
          (name === "range" && typeof bounds[1] !== "number")
        ) {
          this.p.warn(
            "VINE_BOUND",
            "Unresolved " + name + " for " + path,
            node
          );
          return field;
        }
        const suffix =
          schema.type === "array"
            ? "Items"
            : schema.type === "number" || schema.type === "integer"
              ? "imum"
              : "Length";
        if (!name.startsWith("max")) schema["min" + suffix] = bounds[0];
        if (!name.startsWith("min"))
          schema["max" + suffix] = name === "range" ? bounds[1] : bounds[0];
      } else if (
        name === "regex" &&
        args[0] &&
        ts.isRegularExpressionLiteral(args[0]) &&
        args[0].text.endsWith("/")
      ) {
        schema.pattern = args[0].text.slice(1, -1);
      } else
        this.p.warn(
          "VINE_RULE",
          "Untranslated rule " +
            rule +
            " for " +
            path +
            ". Map it in vine.rules or vine.fields.",
          node
        );
      return field;
    });
  }
}
