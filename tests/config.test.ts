import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import swagger, {
  SwaggerError,
  type Diagnostic,
  type SwaggerOptions,
} from "../dist/index.js";

const cli = path.resolve("dist/cli.js");

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.resolve("dist/config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync("tests/fixtures/offline", root, { recursive: true });
  const file = (name: string) => path.join(root, name);
  const write = (name: string, source: string) =>
    fs.writeFileSync(file(name), source);
  const read = (name: string) =>
    JSON.parse(fs.readFileSync(file(name), "utf8"));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { NODE_ENV: "production" },
    });
  fs.mkdirSync(file("config"));
  const config = (source: string) => write("config/swagger.ts", source);
  return { root, file, write, read, run, config };
}

test("CLI discovers the typed config and imported options without executing either module", (t) => {
  const { config, write, read, run, file } = fixture(t);
  write(
    "tsconfig.json",
    JSON.stringify({ ...read("tsconfig.json"), exclude: ["config"] })
  );
  write(
    "api/shared.ts",
    `
    throw new Error("MUST NOT IMPORT HELPERS")
    export const oauth = "PartnerOAuth"
    export const settings = {
      authMiddlewares: ["oauth"],
      defaultSecurityScheme: oauth,
      securitySchemes: {
        [oauth]: {type:"oauth2", flows:{clientCredentials:{tokenUrl:"/auth", scopes:{}}}}
      },
      common: {
        parameters: {paging:[{name:"page", in:"query", schema:{type:"integer"}}]},
        headers: {tracing:{"X-Test":{schema:{type:"string"}}}}
      }
    }
  `
  );
  config(`
    import path from 'node:path'
    import url from 'node:url'
    import {settings as shared} from '@docs/shared'
    import type { SwaggerOptions } from '@gabbrieu/adonis-autoswagger'
    throw new Error("MUST NOT IMPORT CONFIG")
    const version = "2"
    const settings = {
      ...shared,
      path: path.dirname(url.fileURLToPath(import.meta.url)) + "/../",
      strict: true,
      info: {title: "Partner API", version},
      include: ["/v1/*"], ignore: ["*/skip"],
      components: {responses:{Failure:{description:"Invalid request"}}},
      vine: {rules:{exists:{schema:{}},unique:{schema:{}},custom:{schema:{}}}},
      output: {json:"out/partner.json"}
    } as const satisfies SwaggerOptions
    export default settings
  `);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const doc = read("out/partner.json");
  assert.deepEqual(doc.info, { title: "Partner API", version: "2" });
  assert.equal(doc.components.securitySchemes.PartnerOAuth.type, "oauth2");
  assert.equal(Object.keys(doc.paths).length, 2);
  const operation = doc.paths["/v1/partners/token/{clientId}"].post;
  assert.deepEqual(operation.security, [{ PartnerOAuth: [] }]);
  assert.equal(
    operation.responses["201"].headers["X-Test"].schema.type,
    "string"
  );
  assert.ok(operation.parameters.some((p) => p.name === "page"));
  assert.ok(!fs.existsSync(file("swagger.yml")));
});

test("root, CLI overrides, explicit TS/JSON and opt-out use independent configurations", async (t) => {
  const { root, config, write, read, run, file } = fixture(t);
  config(
    `export default { title:'Auto', include: readAtRuntime(), output:{yaml:'ignored.yml'} }`
  );
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--root",
      root,
      "--include",
      "/internal",
      "--json",
      "cli.json",
      "--strict",
    ],
    { encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read("cli.json").info.title, "Auto");
  assert.deepEqual(Object.keys(read("cli.json").paths), ["/internal"]);
  assert.ok(!fs.existsSync(file("ignored.yml")));
  write("config/private.ts", "export { default } from './other.js'");
  write(
    "config/other.ts",
    "export default {title:'TS', include:['/internal'], output:{json:'private.json'}}"
  );
  const ts = run("--config", "config/private.ts");
  assert.equal(ts.status, 0, ts.stderr);
  assert.equal(read("private.json").info.title, "TS");
  const json = run("-c", "options.json", "--json", "explicit.json");
  assert.equal(json.status, 0, json.stderr);
  assert.equal(read("explicit.json").info.title, "Partners");
  const disabled = run(
    "--no-config",
    "--include",
    "/internal",
    "--json",
    "disabled.json"
  );
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(read("disabled.json").info.title, "API");
  assert.equal(
    (
      await swagger.generate({
        path: root,
        configFile: false,
        include: ["/internal"],
      })
    ).info.title,
    "API"
  );
});

test("AST API uses file defaults, accepts overrides and respects strict diagnostics from the file", async (t) => {
  const { root, config, read } = fixture(t);
  config(`
    const title = "Defaults"
    export default {
      title, description: process.env.SENSITIVE, include:["/internal"], strict:true,
      output: {json:"from-api.json"}
    }
  `);
  await assert.rejects(swagger.generate({ path: root }), (e: SwaggerError) => {
    assert.ok(e instanceof SwaggerError);
    assert.equal(e.diagnostic.code, "CONFIG_DYNAMIC");
    assert.match(e.diagnostic.file, /config\/swagger\.ts$/);
    assert.ok(e.diagnostic.line && e.diagnostic.column);
    return true;
  });
  const warnings: Diagnostic[] = [];
  const options = {
    path: root,
    strict: false,
    onDiagnostic: (d: Diagnostic) => warnings.push(d),
  };
  const doc = await swagger.generate(options);
  assert.equal(doc.info.title, "Defaults");
  assert.equal(doc.info.description, undefined);
  assert.match(warnings[0].message, /description/);
  await swagger.writeFile(undefined, {
    path: root,
    title: "Overridden",
    description: "Static",
  });
  assert.equal(read("from-api.json").info.title, "Overridden");
  assert.equal(read("from-api.json").info.description, "Static");
  const artifact = await swagger.json(undefined, {
    mode: "artifact",
    path: root,
    output: { json: "from-api.json" },
  });
  assert.deepEqual(artifact, read("from-api.json"));
});

test("unresolved filters, invalid exports, unsafe modes and syntax errors do not replace valid artifacts", (t) => {
  const { config, run, write, read } = fixture(t);
  write("swagger.json", '{"preserved":true}');
  for (const [source, expected] of [
    ["export default { ignore: getPrivateRoutes() }", /CONFIG_DYNAMIC.*ignore/],
    ["export default { ...getFilters() }", /CONFIG_DYNAMIC/],
    ["export default { mode:'legacy' }", /CONFIG.*AST/],
    [
      "export default { mode:{ development:'ast', staging:'legacy' } }",
      /CONFIG.*mode.staging/,
    ],
    [
      "export default { mode:{ production: getMode() } }",
      /CONFIG_DYNAMIC.*mode/,
    ],
    ["export const named = {}", /CONFIG.*default export/],
    ["export default { title: }", /TS\d+.*swagger.ts/],
  ] as const) {
    config(source);
    const result = run();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.deepEqual(read("swagger.json"), { preserved: true });
  }
});

test("one environment map builds in production, serves files without TypeScript and generates live in development", (t) => {
  const { root, config, run, read, file, write } = fixture(t);
  const options = {
    mode: { development: "ast", staging: "artifact", production: "artifact" },
    productionEnv: "development",
    info: { title: "Live", version: "1" },
    include: ["/internal"],
    output: { json: "openapi/api.json", yaml: "openapi/api.yml" },
  } satisfies SwaggerOptions;
  config("export default " + JSON.stringify(options));
  const built = run("--strict");
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(read(options.output.json).info, options.info);
  assert.ok(fs.existsSync(file(options.output.yaml)));

  // Distinguish a fresh generation from a read, with the same default export.
  write(options.output.json, '{"info":{"title":"Stored"}}');
  write(options.output.yaml, "info:\n  title: Stored\n");
  const runner = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import swagger from "${new URL("../dist/index.js", import.meta.url).href}";
      import config from "./config/swagger.ts";
      Object.freeze(config.mode);
      Object.freeze(config);
      for (const env of ["staging", "production", "preview", undefined]) {
        if (env) process.env.NODE_ENV = env;
        else delete process.env.NODE_ENV;
        assert.equal((await swagger.json(undefined, config)).info.title, "Stored");
        assert.match(await swagger.docs(undefined, config), /title: Stored/);
      }
      process.env.NODE_ENV = "staging";
      await assert.rejects(swagger.json(undefined, {...config, output:{json:"absent.json"}}), /ENOENT/);
      assert.ok(!Object.keys(createRequire(import.meta.url).cache).some(f => f.includes("/typescript/")));

      process.env.NODE_ENV = "development";
      assert.equal((await swagger.json(undefined, config)).info.title, "Live");
      assert.match(await swagger.docs(undefined, config), /title: Live/);
      assert.equal((await swagger.json(undefined, {...config, mode:undefined})).info.title, "Stored");

      process.env.NODE_ENV = "qa";
      const custom = {...config, mode:{default:"ast", production:"artifact"}};
      assert.equal((await swagger.json(undefined, custom)).info.title, "Live");
      process.env.NODE_ENV = "production";
      assert.equal((await swagger.json(undefined, custom)).info.title, "Stored");
      assert.equal((await swagger.generate(config)).info.title, "Live");
      await swagger.writeFile(undefined, config);
    `,
    ],
    { cwd: root, encoding: "utf8" }
  );
  assert.equal(runner.status, 0, runner.stderr);
  assert.deepEqual(read(options.output.json).info, options.info);
});

test("map validation rejects invalid entries before reading artifacts or generating", async () => {
  for (const mode of [
    {},
    [],
    { production: "ast", staging: "other" },
    { production: "legacy" },
  ]) {
    const invalid = { mode } as SwaggerOptions;
    await assert.rejects(swagger.json(undefined, invalid), SwaggerError);
    await assert.rejects(swagger.docs(undefined, invalid), SwaggerError);
    await assert.rejects(swagger.generate(invalid), SwaggerError);
  }
});
