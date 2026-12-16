import type { AutoSwaggerConfigOptions } from "./types.js";
import type {
  AutoSwaggerDecoratorOptions,
  AutoSwaggerJsonValue,
  AutoSwaggerSchema,
} from "./decorators.js";

export interface SourceFilter {
  include?: string[];
  exclude?: string[];
}

export interface VineMapping {
  /** Exact positional arguments. Omit to match even non-static arguments. */
  args?: AutoSwaggerJsonValue[];
  /** Merge with the input schema. Use replace for alternatives such as oneOf. */
  schema: AutoSwaggerSchema;
  replace?: boolean;
  optional?: boolean;
  nullable?: boolean;
}

export interface VineOptions {
  macros?: Record<string, VineMapping | VineMapping[]>;
  rules?: Record<string, VineMapping | VineMapping[]>;
  /** Paths such as createValidator.customer.id or createValidator.items[].price */
  fields?: Record<string, VineMapping>;
}

/** Runtime mode by NODE_ENV. Unlisted environments use default or "artifact". */
export type EnvironmentModes = Readonly<Record<string, "ast" | "artifact">>;

export interface GenerationOptions {
  /** A map selects how json() and docs() serve requests. Builds still use AST. */
  mode?: "ast" | "legacy" | "artifact" | EnvironmentModes;
  /** Discover config/swagger.ts by default. An explicit file is relative to cwd. */
  configFile?: string | false;
  tsconfig?: string;
  entrypoints?: string[];
  /** Include only operations with explicit decorator metadata or a route override. */
  onlyDocumented?: boolean;
  include?: string[];
  exclude?: string[];
  models?: SourceFilter;
  validators?: SourceFilter;
  vine?: VineOptions;
  strict?: boolean;
  /** Replace the complete decorator for a verb and Adonis path. */
  overrides?: Record<string, AutoSwaggerDecoratorOptions>;
  components?: Record<string, Record<string, unknown>>;
  tags?: Array<{ name: string; description?: string; [key: string]: unknown }>;
  servers?: unknown[];
  security?: Record<string, string[]>[];
  defaultSecurityScopes?: string[];
  output?: { json?: string | false; yaml?: string | false };
  onDiagnostic?: (diagnostic: Diagnostic) => void;
}

export type SwaggerOptions = Partial<AutoSwaggerConfigOptions>;

export interface Diagnostic {
  code: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  route?: string;
  action?: string;
}

export function formatDiagnostic(d: Diagnostic) {
  const position = [d.file, d.line, d.column].filter(Boolean).join(":");
  return [d.code, position, d.route, d.action, d.message]
    .filter(Boolean)
    .join(" ");
}

export class SwaggerError extends Error {
  constructor(
    public readonly diagnostic: Diagnostic,
    cause?: unknown
  ) {
    super(formatDiagnostic(diagnostic), { cause });
    this.name = "SwaggerError";
  }
}

export function assertEnvironmentModes(
  mode: unknown,
  file?: string
): asserts mode is EnvironmentModes {
  if (
    !mode ||
    typeof mode !== "object" ||
    Array.isArray(mode) ||
    !Object.keys(mode).length
  )
    throw new SwaggerError({
      code: "CONFIG",
      file,
      message:
        'Expected AST generation (mode "ast") or a nonempty environment map.',
    });
  for (const [env, value] of Object.entries(mode)) {
    if (!env.trim() || (value !== "ast" && value !== "artifact"))
      throw new SwaggerError({
        code: "CONFIG",
        file,
        message: 'Expected "ast" or "artifact" for mode.' + env,
      });
  }
}
