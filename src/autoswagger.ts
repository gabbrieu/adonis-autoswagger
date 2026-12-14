import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { scalarCustomCss } from "./scalarCustomCss.js";
import { writeArtifacts } from "./artifacts.js";
import { assertEnvironmentModes, type SwaggerOptions } from "./options.js";

function artifact(options: SwaggerOptions, format: "json" | "yaml") {
  const file =
    options.output?.[format] ??
    (format === "json" ? "swagger.json" : "swagger.yml");
  if (!file) throw new Error("No " + format + " artifact configured");
  return fs.readFileSync(path.resolve(options.path ?? ".", file), "utf8");
}

// Decide before importing any compiler code, including on source-free runners.
function useArtifact({ mode, productionEnv }: SwaggerOptions) {
  const env = process.env.NODE_ENV;
  if (mode === undefined) return env === (productionEnv || "production");
  if (mode === "artifact") return true;
  if (mode === "ast" || mode === "legacy") return false;
  assertEnvironmentModes(mode);
  const key = env && Object.hasOwn(mode, env) ? env : "default";
  return !Object.hasOwn(mode, key) || mode[key] === "artifact";
}

export class AutoSwaggerGenerator {
  ui(url: string, options?: SwaggerOptions) {
    const persistAuthString = options?.persistAuthorization
      ? "persistAuthorization: true,"
      : "";
    return `<!DOCTYPE html>
		<html lang="en">
		<head>
				<meta charset="UTF-8">
				<meta name="viewport" content="width=device-width, initial-scale=1.0">
				<meta http-equiv="X-UA-Compatible" content="ie=edge">
				<script src="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.1.3/swagger-ui-standalone-preset.js"></script>
				<script src="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.1.3/swagger-ui-bundle.js"></script>
				<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.1.3/swagger-ui.css" />
				<title>Documentation</title>
		</head>
		<body>
				<div id="swagger-ui"></div>
				<script>
						window.onload = function() {
							SwaggerUIBundle({
								url: "${url}",
								dom_id: '#swagger-ui',
								presets: [
									SwaggerUIBundle.presets.apis,
									SwaggerUIStandalonePreset
								],
								layout: "BaseLayout",
                ${persistAuthString}
							})
						}
				</script>
		</body>
		</html>`;
  }

  rapidoc(url: string, style = "view") {
    return (
      `
    <!doctype html> <!-- Important: must specify -->
    <html>
      <head>
        <meta charset="utf-8"> <!-- Important: rapi-doc uses utf8 characters -->
        <script type="module" src="https://unpkg.com/rapidoc/dist/rapidoc-min.js"></script>
        <title>Documentation</title>
      </head>
      <body>
        <rapi-doc
          spec-url = "` +
      url +
      `"
      theme = "dark"
      bg-color = "#24283b"
      schema-style="tree"
      schema-expand-level = "10"
      header-color = "#1a1b26"
      allow-try = "true"
      nav-hover-bg-color = "#1a1b26"
      nav-bg-color = "#24283b"
      text-color = "#c0caf5"
      nav-text-color = "#c0caf5"
      primary-color = "#9aa5ce"
      heading-text = "Documentation"
      sort-tags = "true"
      render-style = "` +
      style +
      `"
      default-schema-tab = "example"
      show-components = "true"
      allow-spec-url-load = "false"
      allow-spec-file-load = "false"
      sort-endpoints-by = "path"

        > </rapi-doc>
      </body>
    </html>
    `
    );
  }

  scalar(url: string, proxyUrl: string = "https://proxy.scalar.com") {
    return `
      <!doctype html>
      <html>
        <head>
          <title>API Reference</title>
          <meta charset="utf-8" />
          <meta
            name="viewport"
            content="width=device-width, initial-scale=1" />
          <style>
          ${scalarCustomCss}
          </style>
        </head>
        <body>
          <script
            id="api-reference"
            data-url="${url}"
            data-proxy-url="${proxyUrl}"></script>
          <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
        </body>
      </html>
    `;
  }

  stoplight(url: string, theme: "light" | "dark" = "dark") {
    return `
      <!doctype html>
      <html data-theme="${theme}">
        <head>
          <title>API Documentation - Stoplight</title>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
		  <script src="https://unpkg.com/@stoplight/elements/web-components.min.js"></script>
          <link rel="stylesheet" href="https://unpkg.com/@stoplight/elements/styles.min.css">
        </head>
        <body style="min-height:100vh">
	      <elements-api
		    style="display:block;height:100vh;width:100%;"
		    apiDescriptionUrl=${url}
		    router="hash"
		    layout="sidebar"
		  />
        </body>
      </html>
    `;
  }

  jsonToYaml(json: unknown): string {
    return stringifyYaml(json);
  }

  private async build(options: SwaggerOptions, routes?: unknown) {
    if (options.mode === "artifact")
      throw new Error("Use json() or docs() to read an artifact");
    const { resolveOptions } = await import("./ast/config.js");
    const { generate } = await import("./ast/document.js");
    const resolved = resolveOptions(options);
    return { document: await generate(resolved, routes), options: resolved };
  }

  async generate(options: SwaggerOptions = {}, routes?: unknown) {
    return (await this.build(options, routes)).document;
  }

  async json(routes?: unknown, options: SwaggerOptions = {}) {
    if (useArtifact(options)) return JSON.parse(artifact(options, "json"));
    return this.generate(options, routes);
  }

  async docs(routes?: unknown, options: SwaggerOptions = {}) {
    if (useArtifact(options)) return artifact(options, "yaml");
    return this.jsonToYaml(await this.generate(options, routes));
  }

  async writeFile(routes?: unknown, options: SwaggerOptions = {}) {
    const result = await this.build(options, routes);
    writeArtifacts(result.options, result.document);
  }
}
