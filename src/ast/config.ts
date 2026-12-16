import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  assertEnvironmentModes,
  formatDiagnostic,
  SwaggerError,
  type SwaggerOptions,
} from "../options.js";
import { Project } from "./project.js";
import { initializer, literal } from "./values.js";

// Dropping a filter could expose private routes. Dropping an output option
// could replace a different artifact. Require a definite value in both cases.
const critical = new Set([
  "include",
  "exclude",
  "ignore",
  "models",
  "validators",
  "entrypoints",
  "onlyDocumented",
  "output",
  "mode",
  "strict",
  "tsconfig",
]);

function readTypeScript(
  file: string,
  overrides: SwaggerOptions
): SwaggerOptions {
  // Buffer warnings until we know whether the file itself enables strict mode.
  const project = new Project(
    { ...overrides, onDiagnostic: () => {} },
    true,
    file
  );
  const source = project.program.getSourceFile(file);
  if (!source) project.fail("CONFIG", "Cannot read " + file);
  project.syntax(source);

  const module = project.symbol(source);
  const exported =
    module &&
    project.checker
      .getExportsOfModule(module)
      .find((symbol) => symbol.name === "default");
  const target =
    exported &&
    (exported.flags & ts.SymbolFlags.Alias
      ? project.checker.getAliasedSymbol(exported)
      : exported);
  const expression = initializer(target?.valueDeclaration);
  if (!expression)
    project.fail(
      "CONFIG",
      "Expected a default export containing a static options object",
      source
    );

  // The project root is already known. Old configs commonly compute path
  // using import.meta.url, app.makePath() or __dirname at runtime.
  const skip = new Set([
    "path",
    "configFile",
    "onDiagnostic",
    ...Object.keys(overrides),
  ]);
  const config = literal(project, expression, {
    skip,
    dynamic(node, option) {
      const message = option
        ? "Cannot resolve config option '" +
          option +
          "' statically. Supply a literal or an explicit override."
        : "Expected a static configuration object or spread.";
      if (!option || critical.has(option))
        project.fail("CONFIG_DYNAMIC", message, node);
      return project.warn("CONFIG_DYNAMIC", message, node);
    },
  });
  if (!config || typeof config !== "object" || Array.isArray(config))
    project.fail(
      "CONFIG",
      "Expected a default export containing a static options object",
      expression
    );

  for (const diagnostic of project.diagnostics) {
    if (overrides.strict ?? config.strict) throw new SwaggerError(diagnostic);
    if (overrides.onDiagnostic) overrides.onDiagnostic(diagnostic);
    else console.warn(formatDiagnostic(diagnostic));
  }
  return config;
}

// A build produces the files that the runtime map may later select.
// Never let the builder's NODE_ENV switch generation to artifact or legacy.
function forBuild(options: SwaggerOptions, file?: string): SwaggerOptions {
  if (options.mode === undefined || options.mode === "ast") return options;
  assertEnvironmentModes(options.mode, file);
  return { ...options, mode: "ast" };
}

export function resolveOptions(input: SwaggerOptions): SwaggerOptions {
  if (input.mode === "legacy") return input;
  input = forBuild(input);
  if (input.configFile === false) return input;
  const file =
    input.configFile !== undefined
      ? path.resolve(input.configFile)
      : path.resolve(input.path ?? ".", "config/swagger.ts");
  if (input.configFile === undefined && !fs.existsSync(file)) return input;

  const overrides = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined)
  );
  const config = /\.[cm]?ts$/i.test(file)
    ? readTypeScript(file, overrides)
    : JSON.parse(fs.readFileSync(file, "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new SwaggerError({
      code: "CONFIG",
      file,
      message: "Expected a configuration object",
    });
  return { ...forBuild(config, file), ...overrides };
}
