import { STATUS_CODES } from "node:http";
import { Project, hidden, type Json } from "./project.js";
import { controller, decorator, operations, type Operation } from "./routes.js";
import { Schemas } from "./schemas.js";
import { Binding } from "./values.js";
import type { Diagnostic, SwaggerOptions } from "../options.js";
import { getBetweenBrackets } from "../helpers.js";

// Keep components reached through paths, security schemes and other components.
// Mark before walking to permit recursive schemas and shared dependencies.
function components(
  p: Project,
  schemas: Schemas,
  roots: Map<Json, Partial<Diagnostic>>
) {
  const result: Json = {
    schemas: Object.create(null),
    securitySchemes: {
      BearerAuth: { type: "http", scheme: "bearer" },
      BasicAuth: { type: "http", scheme: "basic" },
      ApiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
      ...p.options.components?.securitySchemes,
      ...p.options.securitySchemes,
    },
  };
  const pending = [
    ...roots,
    [result.securitySchemes, {}] as [Json, Partial<Diagnostic>],
  ];
  const enqueue = (item: unknown) => {
    if (item && typeof item === "object") pending.push([item, p.context]);
  };
  const seen = new Set<object>();
  function follow(reference: string) {
    if (!reference.startsWith("#")) return;
    const [, prefix, group, key, ...tail] = reference
      .split("/")
      .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
    if (
      prefix !== "components" ||
      !key ||
      !/^[\w.-]+$/.test(key) ||
      !/^[a-zA-Z]+$/.test(group) ||
      Object.hasOwn(Object.prototype, group)
    )
      p.fail("REF", "Invalid local reference " + reference);
    const section = (result[group] ??= Object.create(null));
    if (!Object.hasOwn(section, key)) {
      const source = p.options.components?.[group];
      const value =
        group === "schemas"
          ? schemas.resolve(key)
          : source && Object.hasOwn(source, key) && source[key];
      if (!value) p.fail("REF", "Missing component " + reference);
      section[key] = value;
      enqueue(value);
    }
    let target = section[key];
    for (const part of tail) {
      if (!target || !Object.hasOwn(target, part))
        p.fail("REF", "Invalid pointer " + reference);
      target = target[part];
    }
  }
  while (pending.length) {
    const [item, context] = pending.pop();
    p.context = context;
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (typeof item.$ref === "string") follow(item.$ref);
    for (const [key, value] of Object.entries(item)) {
      if (key === "discriminator" && (value as Json)?.mapping)
        for (const ref of Object.values((value as Json).mapping)) {
          if (typeof ref === "string")
            follow(/^[\w.-]+$/.test(ref) ? "#/components/schemas/" + ref : ref);
        }
      // Schema properties and response maps may themselves have keys like
      // "example", "default" or "value". Only omit literal sample payloads.
      if (
        key === "example" &&
        (item.schema ||
          typeof item.type === "string" ||
          item.content ||
          (item.properties && item.required))
      )
        continue;
      if (key === "value" && (item.summary || item.description)) continue;
      if (key === "enum" && Array.isArray(value)) continue;
      if (key === "examples" && item.schema) {
        for (const entry of Object.values(value ?? {}))
          if ((entry as Json)?.$ref) enqueue(entry);
        continue;
      }
      enqueue(value);
    }
  }
  return result;
}

const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });

function bodySchema(p: Project, schemas: Schemas, body: any): Json {
  if (body instanceof Binding) return schemas.binding(body);
  if (typeof body === "function") return ref(body.name);
  if (typeof body === "string") {
    const match = body.match(/^<([\w.-]+)(\[\])?>/);
    if (match) {
      const item = ref(match[1]);
      if (!match[2]) return item;
      const data = { type: "array", items: item };
      if (!body.includes(".paginated(")) return data;
      const [key, meta] =
        body
          .match(/\.paginated\(([^)]*)\)/)?.[1]
          .split(",")
          .map((v) => v.trim()) ?? [];
      return {
        type: "object",
        properties: {
          [key || "data"]: data,
          [meta || "meta"]: ref("PaginationMeta"),
        },
      };
    }
    if (body === "any") return {};
    if (body === "datetime" || body === "date")
      return { type: "string", format: body === "date" ? "date" : "date-time" };
    if (["string", "integer", "number", "object", "boolean"].includes(body))
      return { type: body };
    if (body === "array") return { type: "array", items: {} };
    return { type: "string", example: body };
  }
  if (Array.isArray(body))
    return {
      type: "array",
      items: body.length ? bodySchema(p, schemas, body[0]) : {},
    };
  if (!body || typeof body !== "object")
    return body == null ? {} : { type: typeof body, example: body };
  if (
    [
      "$ref",
      "properties",
      "items",
      "oneOf",
      "allOf",
      "anyOf",
      "additionalProperties",
    ].some((k) => Object.hasOwn(body, k)) ||
    typeof body.type === "string"
  )
    return embedded(schemas, body);
  const required: string[] = [];
  const properties: Json = Object.create(null);
  for (const [name, value] of Object.entries(body)) {
    const schema = bodySchema(p, schemas, value);
    if (typeof schema.required === "boolean") {
      if (schema.required) required.push(name);
      delete schema.required;
    }
    properties[name] = schema;
  }
  return { type: "object", properties, ...(required.length && { required }) };
}

function embedded(schemas: Schemas, value: any): any {
  if (value instanceof Binding) return schemas.binding(value);
  if (Array.isArray(value)) return value.map((v) => embedded(schemas, v));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, embedded(schemas, v)])
    );
  return value;
}

function example(
  schemas: Schemas,
  schema: Json,
  modifiers: string,
  seen = new Set<string>(),
  prefix = ""
): any {
  if (!schema || seen.size > 10) return;
  if (schema.example !== undefined) return schema.example;
  if (schema.enum) return schema.enum[0];
  if (schema.$ref?.startsWith("#/components/schemas/")) {
    if (seen.has(schema.$ref)) return;
    return example(
      schemas,
      schemas.resolve(schema.$ref.split("/")[3]),
      modifiers,
      new Set([...seen, schema.$ref]),
      prefix
    );
  }
  if (schema.items) {
    const item = example(schemas, schema.items, modifiers, seen, prefix);
    return item === undefined ? [] : [item];
  }
  if (schema.properties) {
    const fields = (name: string) =>
      getBetweenBrackets(modifiers, name).split(",").filter(Boolean);
    const only = fields("only"),
      exclude = fields("exclude"),
      include = fields("with");
    const result: Json = Object.create(null);
    for (const [name, prop] of Object.entries<Json>(schema.properties)) {
      const key = prefix + name;
      if (
        (only.length &&
          !only.some((s) => s === key || s.startsWith(key + "."))) ||
        exclude.includes(key) ||
        (exclude.includes("timestamps") &&
          /^(created|updated|deleted)_at$/.test(name)) ||
        (["password", "password_confirmation"].includes(name) &&
          !include.includes(key) &&
          !only.includes(key))
      )
        continue;
      if (
        (prop.$ref || prop.items?.$ref) &&
        !include.includes(prefix + "relations") &&
        !include.includes(key) &&
        !only.includes(key) &&
        modifiers.includes(".with(")
      )
        continue;
      const value = example(schemas, prop, modifiers, seen, key + ".");
      if (value !== undefined) result[name] = value;
    }
    const append = getBetweenBrackets(modifiers, "append");
    if (!prefix && append) {
      try {
        Object.assign(result, JSON.parse("{" + append + "}"));
      } catch {
        /* legacy non-JSON example */
      }
    }
    return result;
  }
  return { string: "string", number: 1, integer: 1, boolean: true }[
    schema.type
  ];
}

function operation(
  p: Project,
  schemas: Schemas,
  route: Operation,
  data: Json,
  action?: string,
  source?: string
) {
  const { pattern, method } = route;
  const options = p.options;
  const parameters = new Map<string, Json>();
  const path = pattern.replace(/:([\w]+)\??/g, (_, name) => {
    parameters.set("path:" + name, {
      name,
      in: "path",
      required: true,
      schema: { type: "string" },
    });
    return "{" + name + "}";
  });
  for (const key of data.paramUse ?? []) {
    for (const param of options.common?.parameters?.[key] ?? [])
      parameters.set(param.$ref ?? param.in + ":" + param.name, param);
  }
  for (const location of ["Path", "Query", "Header", "Cookie"]) {
    const place = location.toLowerCase();
    for (const [name, param] of Object.entries<Json>(
      data["param" + location] ?? {}
    )) {
      const { type = "string", example, description, required, schema } = param;
      parameters.set(place + ":" + name, {
        name,
        in: place,
        description,
        required: place === "path" || !!required,
        schema: schema ?? { type, example, enum: param.enum },
      });
    }
  }
  const auth = ["auth", "auth:api", ...(options.authMiddlewares ?? [])];
  const protectedRoute = route.middleware.some((name) => auth.includes(name));
  const scheme = options.defaultSecurityScheme ?? "BearerAuth";
  const security =
    data.security ??
    (protectedRoute
      ? [{ [scheme]: options.defaultSecurityScopes ?? [] }]
      : undefined);
  const responses: Json = {};
  function content(body: any, type: string, wrapper: Json = {}) {
    const schema = bodySchema(p, schemas, body);
    const sample =
      wrapper.example ??
      (wrapper.examples || type !== "application/json"
        ? undefined
        : example(schemas, schema, typeof body === "string" ? body : ""));
    return { [type]: { schema, example: sample, examples: wrapper.examples } };
  }
  for (const [code, value] of Object.entries<Json>(data.responseBody ?? {})) {
    if (value?.$ref?.startsWith("#/components/responses/") || value?.content) {
      responses[code] = value;
      continue;
    }
    const wrapped =
      value &&
      typeof value === "object" &&
      !(value instanceof Binding) &&
      ["body", "headers", "description", "examples"].some((k) =>
        Object.hasOwn(value, k)
      ) &&
      !value.type &&
      !value.properties &&
      !value.oneOf &&
      !value.allOf &&
      !value.anyOf;
    const response = wrapped ? value : { body: value };
    responses[code] = {
      description: response.description ?? STATUS_CODES[code] ?? code,
      headers: response.headers,
      ...(response.body !== undefined && {
        content: content(response.body, "application/json", response),
      }),
    };
  }
  if (!Object.keys(responses).length) {
    const code = { POST: 201, PUT: 204, DELETE: 202 }[method] ?? 200;
    responses[code] = { description: STATUS_CODES[code] };
  }
  if (security?.length)
    for (const code of [401, 403])
      responses[code] ??= { description: STATUS_CODES[code] };
  for (const [code, uses] of Object.entries<string[]>(
    data.responseHeaderUse ?? {}
  )) {
    const response = (responses[code] ??= {
      description: STATUS_CODES[code] ?? code,
    });
    for (const key of uses)
      response.headers = {
        ...response.headers,
        ...options.common?.headers?.[key],
      };
  }
  const form = data.requestFormDataBody;
  const body = form ?? data.requestBody;
  const tag = (
    data.tag ||
    pattern.split("/")[options.tagIndex ?? 1] ||
    "default"
  ).toUpperCase();
  const show =
    source &&
    (data.hideControllerPath === false ||
      (data.hideControllerPath !== true && options.showFullPath));
  return {
    path,
    value: embedded(schemas, {
      operationId: data.operationId,
      summary: data.summary ?? action ?? "route",
      description:
        (data.description ?? "") +
        (show ? "\n\n _" + source + "_ - **" + action + "**" : ""),
      tags: [tag],
      parameters: [...parameters.values()],
      responses,
      security,
      ...(body !== undefined && {
        requestBody: {
          content: content(
            body,
            form ? "multipart/form-data" : "application/json"
          ),
        },
      }),
    }),
  };
}

export async function generate(options: SwaggerOptions, routes?: unknown) {
  const p = new Project(options, !!routes);
  if (
    options.onlyDocumented !== undefined &&
    typeof options.onlyDocumented !== "boolean"
  )
    p.fail("CONFIG", "Expected a boolean for onlyDocumented");
  const schemas = new Schemas(p);
  const paths: Json = Object.create(null);
  const tags = new Map<string, Json>();
  const ids = new Set<string>();
  const roots = new Map<Json, Partial<Diagnostic>>();
  for (const route of operations(p, routes)) {
    const resolved = controller(p, route);
    if (resolved && (hidden(resolved.cls) || hidden(resolved.method))) continue;
    const override = options.overrides?.[p.context.route];
    const metadata =
      override ??
      (resolved &&
        (options.mode === "legacy"
          ? await (await import("../legacy.js")).metadata(p, resolved)
          : decorator(p, resolved.method)));
    // Filter before supplying fallback summaries/responses or walking any schemas.
    if (
      options.onlyDocumented &&
      (!metadata ||
        !Object.values(metadata).some((value) => value !== undefined))
    )
      continue;
    const data = metadata ?? {};
    const collection = route.serialized?.middleware;
    if (
      collection &&
      !Array.isArray(collection) &&
      !route.middleware.length &&
      !data.security
    ) {
      if (options.mode === "legacy" && typeof collection.all === "function") {
        const { serializeV6Middleware } = await import("../adonishelpers.js");
        route.middleware = serializeV6Middleware(collection);
      } else
        p.warn(
          "MIDDLEWARE",
          "Opaque middleware collection. Provide serialized names, source routes or a security override."
        );
    }
    const { path, value } = operation(
      p,
      schemas,
      route,
      data,
      resolved?.action,
      resolved?.relative
    );
    const item = (paths[path] ??= {});
    const key = route.method.toLowerCase();
    if (item[key])
      p.fail("DUPLICATE", "Duplicate operation " + key + " " + path);
    if (value.operationId && ids.has(value.operationId))
      p.fail("DUPLICATE", "Duplicate operationId " + value.operationId);
    ids.add(value.operationId);
    item[key] = value;
    roots.set(value, p.context);
    for (const name of value.tags) {
      const configured = options.tags?.find(
        (t) => t.name.toUpperCase() === name
      );
      tags.set(name, {
        description: "Everything related to " + name,
        ...configured,
        name,
      });
    }
  }
  p.context = {};
  const result = {
    openapi: "3.0.3",
    info: options.info ?? {
      title: options.title ?? "API",
      version: options.version ?? "1.0.0",
      description: options.description,
    },
    servers: options.servers,
    security: options.security,
    paths,
    tags: [...tags.values()],
    components: components(p, schemas, roots),
  };
  if (options.debug)
    console.log(
      "OpenAPI",
      Object.keys(paths).length,
      "paths,",
      Object.keys(result.components.schemas).length,
      "schemas"
    );
  // Detach the returned object from user configuration and omit undefined metadata.
  return JSON.parse(JSON.stringify(result));
}
