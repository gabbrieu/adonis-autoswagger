import string from "@poppinss/string";
import type ts from "typescript";
import type { Project } from "./project.js";
import { literal } from "./values.js";

type Modifier = { name: string; call: ts.CallExpression };

function actions(p: Project, input: ts.Expression) {
  const value = literal(p, input);
  const list = Array.isArray(value) ? value : [value];
  if (list.some((item) => typeof item !== "string"))
    p.fail("RESOURCE", "Expected static resource action names", input);
  return list as string[];
}

// Expand the resource before applying HTTP filters. Keep the original controller
// expression so that lazy imports, aliases and source diagnostics still work.
export function resourceRoutes(
  p: Project,
  call: ts.CallExpression,
  modifiers: Modifier[],
  shallow: boolean
) {
  const [path, handler] = call.arguments;
  const resource = literal(p, path);
  if (typeof resource !== "string" || !resource.replaceAll("/", ""))
    p.fail("RESOURCE", "Expected a static resource name", call);
  const parts = resource.replace(/^\/+|\/+$/g, "").split(".");
  const main = parts.pop();
  if (!main || parts.some((part) => !part) || !handler)
    p.fail("RESOURCE", "Expected a resource name and controller", call);
  const params = new Map<string, string>();
  const selected = new Set([
    "index",
    "create",
    "store",
    "show",
    "edit",
    "update",
    "destroy",
  ]);
  const guards: { actions: string[]; middleware: ts.Expression }[] = [];
  for (const { name, call: mod } of modifiers) {
    const [argument, middleware] = mod.arguments;
    if (name === "apiOnly") {
      selected.delete("create");
      selected.delete("edit");
    } else if (name === "only" || name === "except") {
      const list = actions(p, argument);
      for (const action of selected)
        if (list.includes(action) !== (name === "only"))
          selected.delete(action);
    } else if (name === "params") {
      const mapping = literal(p, argument);
      if (!mapping || typeof mapping !== "object" || Array.isArray(mapping))
        p.fail("RESOURCE", "Expected a static resource parameter map", mod);
      for (const [key, value] of Object.entries(mapping)) {
        if (typeof value !== "string" || !value)
          p.fail("RESOURCE", "Expected a resource parameter name", mod);
        params.set(key, value);
      }
    } else if (name === "use" || name === "middleware") {
      if (!middleware)
        p.fail("RESOURCE", "Expected resource actions and middleware", mod);
      guards.push({ actions: actions(p, argument), middleware });
    } else if (name !== "as" && name !== "where" && name !== "prefix") {
      p.warn("RESOURCE", "Unsupported resource modifier " + name, mod);
    }
  }

  const parents = parts.map(
    (part) =>
      part +
      "/:" +
      (params.get(part) ?? string.snakeCase(string.singular(part)) + "_id")
  );
  const collection = [...parents, main].join("/");
  const member =
    (shallow ? main : collection) + "/:" + (params.get(main) ?? "id");
  const routes: [string, string[], string][] = [
    ["index", ["GET"], collection],
    ["create", ["GET"], collection + "/create"],
    ["store", ["POST"], collection],
    ["show", ["GET"], member],
    ["edit", ["GET"], member + "/edit"],
    ["update", ["PUT", "PATCH"], member],
    ["destroy", ["DELETE"], member],
  ];
  return routes
    .filter(([action]) => selected.has(action))
    .map(([resourceAction, methods, pattern]) => ({
      resourceAction,
      methods,
      pattern,
      handler,
      middleware: guards
        .filter(
          ({ actions }) =>
            actions.includes("*") || actions.includes(resourceAction)
        )
        .map(({ middleware }) => middleware),
    }));
}
