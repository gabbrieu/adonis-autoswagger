import path from "node:path";
import { createHash } from "node:crypto";
import lodash from "lodash";
import ts from "typescript";
import { ExampleInterfaces } from "../example.js";
import { comments, hidden, unwrap, Project, type Json } from "./project.js";
import {
  Binding,
  enumValues,
  follow,
  hasModifier,
  initializer,
  literal,
  propertyName,
  vineCall,
} from "./values.js";
import { choices, VineReader } from "./vine.js";

type Model =
  | ts.ClassDeclaration
  | ts.InterfaceDeclaration
  | ts.TypeAliasDeclaration
  | ts.EnumDeclaration;
type Entity =
  | Model
  | ts.VariableDeclaration
  | ts.PropertyDeclaration
  | ts.ExportAssignment;
type Params = Map<string, Json>;
const isModel = (node: ts.Node): node is Model =>
  ts.isClassDeclaration(node) ||
  ts.isInterfaceDeclaration(node) ||
  ts.isTypeAliasDeclaration(node) ||
  ts.isEnumDeclaration(node);
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const array = (items: Json) => ({ type: "array", items });

function named(node: Entity) {
  return (
    (!ts.isExportAssignment(node) && node.name?.getText()) ||
    path.parse(node.getSourceFile().fileName).name
  );
}

function decorate(schema: Json, extra: Json) {
  if (!Object.keys(extra).length) return schema;
  return { ...(schema.$ref ? { allOf: [schema] } : schema), ...extra };
}

function annotation(text: string, key: string) {
  return text.match(new RegExp("@" + key + "\\((.*?)\\)(?=\\s|$|\\*/)"))?.[1];
}

export class Schemas {
  private readonly vine: VineReader;
  private readonly candidates = new Map<string, Set<Entity>>();
  private readonly owners = new Map<string, Entity>();
  private readonly definitions = new Map<string, Json>();
  private readonly building = new Set<string>();

  constructor(private p: Project) {
    this.vine = new VineReader(p);
    for (const file of p.program.getSourceFiles()) {
      if (file.isDeclarationFile || file.fileName.includes("/node_modules/"))
        continue;
      const models = p.allowed(file.fileName, "models");
      const validators = p.allowed(file.fileName, "validators");
      if (!models && !validators) continue;
      const add = (node: Entity) => {
        if (hidden(node)) return;
        const name = named(node);
        if (!this.candidates.has(name)) this.candidates.set(name, new Set());
        this.candidates.get(name).add(node);
      };
      for (const s of file.statements) {
        if (models && isModel(s)) add(s);
        if (validators && ts.isVariableStatement(s)) {
          for (const d of s.declarationList.declarations) {
            if (d.initializer && ts.isCallExpression(unwrap(d.initializer)))
              add(d);
          }
        }
        if (validators && ts.isExportAssignment(s) && vineCall(p, s.expression))
          add(s);
      }
    }
  }

  binding(binding: Binding) {
    const node = binding.node;
    if (ts.isCallExpression(node)) {
      this.p.check(node, "validators");
      return this.vine.read(node, "inline").schema;
    }
    return this.reference(node as Entity);
  }

  resolve(name: string): Json {
    if (this.definitions.has(name)) return this.definitions.get(name);
    const configured = this.p.options.components?.schemas;
    if (configured && Object.hasOwn(configured, name))
      return configured[name] as Json;
    if (name === "PaginationMeta")
      return ExampleInterfaces.paginationInterface().PaginationMeta;
    if (name === "Any") return {};
    const candidates = [...(this.candidates.get(name) ?? [])].filter(
      (d) => !ts.isVariableDeclaration(d) || vineCall(this.p, d.initializer)
    );
    if (candidates.length !== 1)
      this.p.fail(
        "SCHEMA",
        candidates.length
          ? "Ambiguous schema " +
              name +
              ". Use a symbol or narrower source filters."
          : "Unknown or excluded schema " +
              name +
              ". Check source filters, @no-swagger and components.schemas."
      );
    this.reference(candidates[0]);
    return this.definitions.get(name);
  }

  private reference(node: Entity, args: Json[] = []): Json {
    this.p.check(node, isModel(node) ? "models" : "validators");
    const name =
      named(node) +
      (args.length
        ? "_" +
          createHash("sha256")
            .update(JSON.stringify(args))
            .digest("hex")
            .slice(0, 12)
        : "");
    const owner = this.owners.get(name);
    if (
      (owner && owner !== node) ||
      Object.hasOwn(this.p.options.components?.schemas ?? {}, name)
    )
      this.p.fail(
        "COLLISION",
        "Multiple definitions of " + name + ". Rename one or narrow filters.",
        node
      );
    if (this.definitions.has(name) || this.building.has(name)) return ref(name);
    if (this.building.size > 100)
      this.p.fail("SCHEMA_DEPTH", "Unbounded schema expansion", node);
    this.owners.set(name, node);
    this.building.add(name);
    const params: Params = new Map();
    if ("typeParameters" in node) {
      node.typeParameters?.forEach((t, i) => {
        const value = args[i] ?? (t.default && this.type(t.default, params));
        if (!value)
          this.p.warn("GENERIC", "Missing type argument " + t.name.text, t);
        params.set(t.name.text, value ?? {});
      });
    }
    let schema: Json;
    if (ts.isEnumDeclaration(node))
      schema = choices(Object.values(enumValues(this.p, node)));
    else if (ts.isTypeAliasDeclaration(node))
      schema = this.type(node.type, params);
    else if (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node))
      schema = this.object(node, params);
    else schema = this.vine.read(initializer(node), name).schema;
    this.definitions.set(name, schema);
    this.building.delete(name);
    return ref(name);
  }

  private type(node: ts.TypeNode, params: Params): Json {
    if (!node) return {};
    switch (node.kind) {
      case ts.SyntaxKind.StringKeyword:
        return { type: "string" };
      case ts.SyntaxKind.NumberKeyword:
        return { type: "number" };
      case ts.SyntaxKind.BooleanKeyword:
        return { type: "boolean" };
      case ts.SyntaxKind.ObjectKeyword:
        return { type: "object" };
      case ts.SyntaxKind.UnknownKeyword:
      case ts.SyntaxKind.AnyKeyword:
        return {};
    }
    if (ts.isArrayTypeNode(node))
      return array(this.type(node.elementType, params));
    if (
      ts.isParenthesizedTypeNode(node) ||
      (ts.isTypeOperatorNode(node) &&
        node.operator === ts.SyntaxKind.ReadonlyKeyword)
    )
      return this.type(node.type, params);
    if (ts.isTypeLiteralNode(node)) return this.object(node, params);
    if (ts.isTypeQueryNode(node))
      return this.namedType(node.exprName, [], params);
    if (ts.isTypeReferenceNode(node))
      return this.namedType(node.typeName, node.typeArguments ?? [], params);
    if (ts.isLiteralTypeNode(node))
      return choices([literal(this.p, node.literal as ts.Expression)]);
    if (ts.isIntersectionTypeNode(node))
      return { allOf: node.types.map((t) => this.type(t, params)) };
    if (ts.isUnionTypeNode(node)) {
      const isNull = (t: ts.TypeNode) =>
        ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;
      const members = node.types.filter(
        (t) => !isNull(t) && t.kind !== ts.SyntaxKind.UndefinedKeyword
      );
      const nullable = node.types.some(isNull);
      const variants = members.map((t) => this.type(t, params));
      const result =
        variants.length === 1
          ? variants[0]
          : variants.every((t) => t.enum)
            ? choices(variants.flatMap((t) => t.enum))
            : { anyOf: variants };
      return decorate(result, nullable ? { nullable: true } : {});
    }
    this.p.warn("TYPE", "Unsupported type " + node.getText(), node);
    return {};
  }

  private namedType(
    name: ts.EntityName | ts.Expression,
    types: readonly ts.TypeNode[],
    params: Params
  ): Json {
    const key = name.getText();
    if (params.has(key)) return params.get(key);
    const decl = this.p.declaration(name);
    const symbol = this.p.symbol(name)?.name;
    const local = this.p.checker.getSymbolAtLocation(name)?.declarations?.[0];
    const imported =
      local && ts.isImportSpecifier(local) && local.propertyName?.text;
    const id =
      symbol && !["default", "unknown"].includes(symbol)
        ? symbol
        : imported || key;
    const args = types.map((t) => this.type(t, params));
    if (
      [
        "Array",
        "ReadonlyArray",
        "HasMany",
        "ManyToMany",
        "HasManyThrough",
      ].includes(id)
    )
      return array(args[0] ?? {});
    if (
      [
        "BelongsTo",
        "HasOne",
        "ModelQueryBuilderContract",
        "Promise",
        "Readonly",
      ].includes(id)
    )
      return args[0] ?? {};
    if (id === "Record")
      return { type: "object", additionalProperties: args[1] ?? {} };
    if (id === "DateTime" || id === "Date")
      return { type: "string", format: "date-time" };
    if (id === "Buffer") return { type: "string", format: "binary" };
    if (decl && isModel(decl) && !decl.getSourceFile().isDeclarationFile)
      return this.reference(decl, args);
    if (Object.hasOwn(this.p.options.components?.schemas ?? {}, key))
      return ref(key);
    this.p.warn("TYPE", "Unresolved model type " + key, name);
    return {};
  }

  private object(
    node: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeLiteralNode,
    params: Params
  ) {
    const properties: Json = Object.create(null);
    const required: string[] = [];
    for (const member of node.members) {
      if (
        !(
          ts.isPropertyDeclaration(member) ||
          ts.isPropertySignature(member) ||
          ts.isGetAccessorDeclaration(member)
        ) ||
        ts.isPrivateIdentifier(member.name) ||
        hidden(member) ||
        [
          ts.SyntaxKind.StaticKeyword,
          ts.SyntaxKind.PrivateKeyword,
          ts.SyntaxKind.ProtectedKeyword,
        ].some((k) => hasModifier(member, k))
      )
        continue;
      const text = comments(member);
      const raw = propertyName(this.p, member.name);
      let key =
        this.p.options.snakeCase === false ? raw : lodash.snakeCase(raw);
      let serialized: string | null;
      const active = new Set<ts.Expression>();
      const options = (arg: ts.Expression) => {
        const object = follow(this.p, arg);
        if (!ts.isObjectLiteralExpression(object)) return;
        if (active.has(object))
          this.p.fail("CYCLE", "Circular column options", object);
        active.add(object);
        for (const prop of object.properties) {
          if (ts.isSpreadAssignment(prop)) {
            options(prop.expression);
            continue;
          }
          if (
            !(
              ts.isPropertyAssignment(prop) ||
              ts.isShorthandPropertyAssignment(prop)
            ) ||
            propertyName(this.p, prop.name) !== "serializeAs"
          )
            continue;
          const value = literal(
            this.p,
            ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
          );
          // Never expose a field under an assumed name when serialization is dynamic.
          serialized = typeof value === "string" ? value : null;
        }
        active.delete(object);
      };
      for (const decorator of ts.getDecorators(
        member as ts.PropertyDeclaration
      ) ?? []) {
        const call = decorator.expression;
        if (ts.isCallExpression(call)) call.arguments.forEach(options);
      }
      if (serialized === null) continue;
      key = serialized ?? key;
      const schema = this.type(member.type, params);
      const extra: Json = {};
      const format = annotation(text, "format"),
        example = annotation(text, "example");
      const values = annotation(text, "enum"),
        props = annotation(text, "props");
      if (format) extra.format = format;
      if (example !== undefined) {
        try {
          extra.example = JSON.parse(example);
        } catch {
          extra.example = example;
        }
      }
      if (values) extra.enum = values.split(",").map((v) => v.trim());
      if (props) {
        try {
          Object.assign(extra, JSON.parse(props));
        } catch {
          this.p.warn("PROPS", "Invalid JSON in @props", member);
        }
      }
      if (Object.hasOwn(properties, key))
        this.p.fail("COLLISION", "Duplicate property " + key, member);
      properties[key] = decorate(schema, extra);
      const undef =
        member.type &&
        ts.isUnionTypeNode(member.type) &&
        member.type.types.some(
          (t) => t.kind === ts.SyntaxKind.UndefinedKeyword
        );
      if (
        /@required\b/.test(text) ||
        (!ts.isClassDeclaration(node) && !member.questionToken && !undef)
      )
        required.push(key);
    }
    const parents: Json[] = [];
    if (!ts.isTypeLiteralNode(node)) {
      for (const clause of node.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const base of clause.types) {
          if (
            ts.isCallExpression(base.expression) ||
            base.expression.getText() === "BaseModel"
          )
            continue;
          parents.push(
            this.namedType(base.expression, base.typeArguments ?? [], params)
          );
        }
      }
      if (
        /@swagger-softdelete/.test(comments(node)) ||
        node.heritageClauses?.some((c) => c.getText().includes("SoftDeletes"))
      )
        properties[
          this.p.options.snakeCase === false ? "deletedAt" : "deleted_at"
        ] ??= { type: "string", format: "date-time" };
    }
    const result = {
      type: "object",
      properties,
      ...(required.length && { required }),
    };
    return parents.length ? { allOf: [...parents, result] } : result;
  }
}
