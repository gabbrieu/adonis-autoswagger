import { AutoSwaggerGenerator } from "./autoswagger.js";

export { AutoSwagger } from "./decorators.js";
export type {
  AutoSwaggerBody,
  AutoSwaggerDecoratorOptions,
  AutoSwaggerHeader,
  AutoSwaggerHeaderMap,
  AutoSwaggerParameter,
  AutoSwaggerParameterMap,
  AutoSwaggerResponse,
  AutoSwaggerResponseMap,
  AutoSwaggerVineValidator,
} from "./decorators.js";

export type {
  AdonisRoute,
  AdonisRouteMeta,
  AdonisRoutes,
  AutoSwaggerConfigOptions,
  Common,
  V6Handler,
} from "./types.js";

export default new AutoSwaggerGenerator();

export { SwaggerError, formatDiagnostic } from "./options.js";
export type {
  Diagnostic,
  EnvironmentModes,
  GenerationOptions,
  SourceFilter,
  SwaggerOptions,
  VineMapping,
  VineOptions,
} from "./options.js";
export type { AutoSwaggerSchema, AutoSwaggerJsonValue } from "./decorators.js";
