import path from "node:path";
import ts from "typescript";
import {
  SwaggerError,
  formatDiagnostic,
  type Diagnostic,
  type SwaggerOptions,
} from "../options.js";

export type SchemaKind = "models" | "validators";
export type Json = Record<string, any>;
export const slash = (s: string) => s.replaceAll("\\", "/");

export function glob(pattern: string, value: string, file = false) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const source = escaped.replace(/\*\*\/|\*\*|\*|\?/g, (token) => {
    if (!file) return token === "?" ? "." : token === "**/" ? ".*/" : ".*";
    return { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" }[token];
  });
  return new RegExp("^" + source + "$").test(value);
}

export function unwrap(node: ts.Expression): ts.Expression {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

export function comments(node: ts.Node) {
  if (ts.isVariableDeclaration(node)) node = node.parent.parent;
  const file = node.getSourceFile();
  const end =
    (node as ts.NamedDeclaration).name?.getStart(file) ?? node.getStart(file);
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    file.text.slice(node.getFullStart(), end)
  );
  let result = "";
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    )
      result += scanner.getTokenText() + "\n";
  }
  return result;
}

export const hidden = (node: ts.Node) => /@no-swagger\b/.test(comments(node));

export function position(node?: ts.Node) {
  if (!node) return {};
  const file = node.getSourceFile();
  const loc = file.getLineAndCharacterOfPosition(node.getStart(file));
  return { file: file.fileName, line: loc.line + 1, column: loc.character + 1 };
}

function compilerError(
  error: ts.Diagnostic,
  context: Partial<Diagnostic> = {}
) {
  const loc = error.file?.getLineAndCharacterOfPosition(error.start ?? 0);
  throw new SwaggerError({
    ...context,
    code: "TS" + error.code,
    file: error.file?.fileName,
    ...(loc && { line: loc.line + 1, column: loc.character + 1 }),
    message: ts.flattenDiagnosticMessageText(error.messageText, "\n"),
  });
}

export class Project {
  readonly root: string;
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly diagnostics: Diagnostic[] = [];
  readonly entries: string[];
  readonly aliases = new Map<string, string>();
  private readonly checked = new Set<ts.SourceFile>();
  context: Partial<Diagnostic> = {};

  constructor(
    readonly options: SwaggerOptions,
    hasRoutes: boolean,
    configSource?: string
  ) {
    this.root = path.resolve(options.path ?? ".");
    const config = path.resolve(this.root, options.tsconfig ?? "tsconfig.json");
    let compiler: ts.CompilerOptions = {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.Latest,
    };
    let files: string[];
    if (options.tsconfig || ts.sys.fileExists(config)) {
      const raw = ts.readConfigFile(config, ts.sys.readFile);
      if (raw.error) compilerError(raw.error);
      const parsed = ts.parseJsonConfigFileContent(
        raw.config,
        ts.sys,
        path.dirname(config),
        {},
        config
      );
      const error = parsed.errors.find((d) => d.code !== 18003);
      if (error) compilerError(error);
      compiler = parsed.options;
      files = configSource ? [configSource] : parsed.fileNames;
    } else if (configSource) {
      files = [configSource];
    } else {
      files = ts.sys.readDirectory(
        this.root,
        [".ts", ".mts", ".cts", ...(options.mode === "legacy" ? [".js"] : [])],
        ["node_modules", "build", "dist"]
      );
    }

    const pkg = ts.sys.readFile(path.join(this.root, "package.json"));
    const imports = pkg ? JSON.parse(pkg).imports : {};
    for (const [key, value] of Object.entries({
      ...imports,
      ...compiler.paths,
    })) {
      const target = Array.isArray(value) ? value[0] : value;
      if (typeof target !== "string") continue;
      const base = compiler.paths?.[key]
        ? (compiler.baseUrl ?? path.dirname(config))
        : this.root;
      this.aliases.set(key, path.resolve(base, target));
    }

    this.entries = (
      hasRoutes ? [] : (options.entrypoints ?? ["start/routes.ts"])
    ).map((file) => this.expand(file));
    // Resolve only the config import graph until filters and entrypoints are
    // known. The final project can add source roots outside tsconfig.include.
    const kinds: SchemaKind[] = configSource ? [] : ["models", "validators"];
    for (const kind of kinds) {
      for (const pattern of this.includes(kind)) {
        const absolute = this.expand(pattern);
        const wildcard = absolute.search(/[?*]/);
        const dir =
          wildcard < 0
            ? absolute
            : path.dirname(absolute.slice(0, wildcard) + "_");
        if (ts.sys.fileExists(dir)) files.push(dir);
        else if (ts.sys.directoryExists(dir))
          files.push(
            ...ts.sys.readDirectory(
              dir,
              [
                ".ts",
                ".mts",
                ".cts",
                ...(options.mode === "legacy" ? [".js"] : []),
              ],
              ["node_modules", "build", "dist"]
            )
          );
      }
    }
    compiler = {
      ...compiler,
      allowJs: compiler.allowJs || options.mode === "legacy",
      noEmit: true,
      skipLibCheck: true,
      types: compiler.types ?? [],
    };
    const host = ts.createCompilerHost(compiler, true);
    const cache = ts.createModuleResolutionCache(
      this.root,
      host.getCanonicalFileName,
      compiler
    );
    host.resolveModuleNameLiterals = (
      literals,
      from,
      redirected,
      opts,
      source
    ) =>
      literals.map((literal) => {
        const result = ts.resolveModuleName(
          literal.text,
          from,
          opts,
          host,
          cache,
          redirected,
          ts.getModeForUsageLocation(source, literal, opts)
        );
        if (result.resolvedModule) return result;
        const file = this.localFile(literal.text, from);
        return file
          ? {
              resolvedModule: {
                resolvedFileName: file,
                extension: path.extname(file),
              },
            }
          : result;
      });
    this.program = ts.createProgram(
      [...new Set([...files, ...this.entries])].sort(),
      compiler,
      host
    );
    this.checker = this.program.getTypeChecker();
  }

  expand(name: string) {
    for (const [pattern, target] of this.aliases) {
      const [prefix, suffix] = pattern.split("*");
      if (pattern === name && suffix === undefined)
        return target.replace(/\.js$/, ".ts");
      if (
        suffix !== undefined &&
        name.startsWith(prefix) &&
        name.endsWith(suffix)
      ) {
        const tail = name.slice(prefix.length, name.length - suffix.length);
        const mapped = target.replace("*", tail);
        if (ts.sys.directoryExists(target.split("*")[0] + tail))
          return target.split("*")[0] + tail;
        return mapped.replace(/\.m?js$/, (match) =>
          tail.endsWith(".ts") ? "" : match === ".mjs" ? ".mts" : ".ts"
        );
      }
      if (prefix === name + "/") return target.split("*")[0];
    }
    return path.resolve(this.root, name);
  }

  private includes(kind: SchemaKind) {
    if (this.options[kind]?.include) return this.options[kind].include;
    const defaults = [
      "app/" + kind,
      "app/" + kind[0].toUpperCase() + kind.slice(1),
    ];
    if (this.aliases.has("#" + kind + "/*")) defaults.push("#" + kind);
    if (kind === "models")
      defaults.push(
        "app/interfaces",
        "app/Interfaces",
        "app/types",
        "app/Types",
        "#interfaces",
        "#types"
      );
    return defaults;
  }

  private matches(file: string, patterns: string[]) {
    const absolute = slash(path.resolve(file));
    const match = (item: string) => {
      const pattern = slash(this.expand(item)).replace(/\/$/, "");
      return (
        absolute.startsWith(pattern + "/") || glob(pattern, absolute, true)
      );
    };
    return patterns.some(match);
  }

  allowed(file: string, kind: SchemaKind) {
    return (
      this.matches(file, this.includes(kind)) &&
      !this.matches(file, this.options[kind]?.exclude ?? [])
    );
  }

  support(node: ts.Node) {
    const file = node.getSourceFile();
    if (file.isDeclarationFile || file.fileName.includes("/node_modules/"))
      return false;
    return (
      !hidden(node) &&
      !this.matches(file.fileName, [
        ...(this.options.validators?.exclude ?? []),
        ...(this.options.models?.exclude ?? []),
      ])
    );
  }

  check(node: ts.Node, kind: SchemaKind) {
    this.syntax(node.getSourceFile());
    if (hidden(node) || !this.allowed(node.getSourceFile().fileName, kind))
      this.fail(
        "EXCLUDED",
        "Reference blocked by " +
          kind +
          " filters or @no-swagger: " +
          ((node as ts.NamedDeclaration).name?.getText() ?? "default"),
        node
      );
  }

  syntax(file: ts.SourceFile) {
    if (this.checked.has(file)) return;
    this.checked.add(file);
    const [error] = this.program.getSyntacticDiagnostics(file);
    if (error) compilerError(error, this.context);
  }

  private localFile(name: string, from: string) {
    if (
      !name.startsWith(".") &&
      !path.isAbsolute(name) &&
      ![...this.aliases].some(
        ([k]) =>
          k === name || (k.includes("*") && name.startsWith(k.split("*")[0]))
      )
    )
      return;
    const absolute = name.startsWith(".")
      ? path.resolve(path.dirname(from), name)
      : this.expand(name);
    const base = absolute.replace(/\.[cm]?[jt]s$/, "");
    return [
      base + ".ts",
      base + ".mts",
      base + ".cts",
      path.join(base, "index.ts"),
      absolute,
      base + ".js",
    ].find(ts.sys.fileExists);
  }

  source(name: string, from = path.join(this.root, "start/routes.ts")) {
    const resolved = ts.resolveModuleName(
      name,
      from,
      this.program.getCompilerOptions(),
      ts.sys
    ).resolvedModule;
    const file =
      this.localFile(name, from) ??
      resolved?.resolvedFileName ??
      this.localFile(this.expand(name.replace(/^App\//, "app/")), from) ??
      this.localFile(path.resolve(this.root, "app/controllers", name), from);
    const source = file && this.program.getSourceFile(file);
    if (source && !source.isDeclarationFile) {
      this.syntax(source);
      return source;
    }
  }

  symbol(node: ts.Node) {
    let symbol =
      ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent)
        ? this.checker.getShorthandAssignmentValueSymbol(node.parent)
        : this.checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias)
      symbol = this.checker.getAliasedSymbol(symbol);
    return symbol;
  }

  declaration(node: ts.Node) {
    const symbol = this.symbol(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  fail(code: string, message: string, node?: ts.Node, cause?: unknown): never {
    throw new SwaggerError(
      { ...this.context, ...position(node), code, message },
      cause
    );
  }

  warn(code: string, message: string, node?: ts.Node): undefined {
    if (this.options.strict) this.fail(code, message, node);
    const diagnostic = { ...this.context, ...position(node), code, message };
    this.diagnostics.push(diagnostic);
    if (this.options.onDiagnostic) this.options.onDiagnostic(diagnostic);
    else console.warn(formatDiagnostic(diagnostic));
    return undefined;
  }
}
