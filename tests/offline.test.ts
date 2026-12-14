import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import swagger, {
  SwaggerError,
  type Diagnostic,
  type SwaggerOptions,
} from "../dist/index.js";

const root = path.resolve("tests/fixtures/offline");
const config = path.join(root, "options.json");
const options: SwaggerOptions = {
  ...JSON.parse(fs.readFileSync(config, "utf8")),
  path: root,
};
const single = (route: string): SwaggerOptions => ({
  path: root,
  include: [route],
  strict: true,
});
const inline = [{ pattern: "/custom", methods: ["POST"], handler: () => {} }];

function verifyReferences(doc: any, node = doc) {
  if (!node || typeof node !== "object") return;
  if (node.$ref) {
    const parts = node.$ref.split("/").slice(1);
    assert.ok(
      parts.reduce((value, key) => value?.[key], doc),
      node.$ref
    );
  }
  for (const value of Object.values(node)) verifyReferences(doc, value);
}

test("offline routes, decorator factory, aliases, metadata, OAuth2 and a closed dependency graph", async () => {
  const doc = await swagger.generate(options);
  verifyReferences(doc);
  assert.deepEqual(Object.keys(doc.paths), [
    "/v1/partners/token/{clientId}",
    "/v1/partners/alive",
  ]);
  const op = doc.paths["/v1/partners/token/{clientId}"].post;
  assert.equal(op.summary, "Issue token");
  assert.equal(op.description, "Session for partner");
  assert.equal(op.operationId, "issueToken");
  assert.equal(doc.info.title, "Partners");
  assert.deepEqual(op.tags, ["SESSIONS"]);
  assert.deepEqual(op.security, [{ Partners: ["issue"] }]);
  assert.equal(
    doc.components.securitySchemes.Partners.flows.clientCredentials.tokenUrl,
    "/auth"
  );
  assert.equal(op.parameters.length, 3);
  assert.equal(op.parameters[0].schema.type, "integer");
  assert.equal(op.responses[201].headers["X-Trace"].schema.type, "string");
  assert.deepEqual(op.responses[201].content["application/json"].example, {
    token: "abc",
  });
  assert.equal(
    op.requestBody.content["application/json"].schema.$ref,
    "#/components/schemas/loginValidator"
  );
  assert.deepEqual(Object.keys(doc.components.responses), ["Failure"]);
  const schemas = doc.components.schemas;
  assert.deepEqual(
    Object.keys(schemas)
      .filter((k) => !k.startsWith("Envelope_"))
      .sort(),
    [
      "Child",
      "Detail",
      "PageNumber",
      "PaginationMeta",
      "People",
      "Person",
      "Problem",
      "loginValidator",
    ]
  );
  assert.equal(
    schemas.Person.properties.friends.items.$ref,
    "#/components/schemas/Person"
  );
  assert.equal(
    schemas.Detail.properties.parent.$ref,
    "#/components/schemas/Person"
  );
  assert.deepEqual(schemas.Person.required, ["public_id"]);
  assert.deepEqual(schemas.Person.properties.public_id, {
    type: "string",
    format: "uuid",
    example: "abc",
    minLength: 3,
  });
  assert.deepEqual(schemas.Person.properties.status.enum, ["new", "active"]);
  assert.ok(
    !schemas.Person.properties.password &&
      !schemas.Person.properties.secret &&
      !schemas.Person.properties.session_key
  );
  assert.deepEqual(schemas.Detail.properties.state.enum, ["a", "b"]);
  assert.deepEqual(await swagger.generate(options), doc);
});

test("automatic inference follows macro receivers, constructors, super, factories, branches and input types", async () => {
  const { properties: fields, required } = (await swagger.generate(options))
    .components.schemas.loginValidator;
  assert.deepEqual(fields.doc, {
    type: "string",
    description: "CPF ou CNPJ",
  });
  assert.equal(fields.personal.description, "CPF");
  assert.equal(fields.business.description, "CNPJ");
  assert.equal(fields.personal.nullable, true);
  assert.ok(
    !required.includes("personal") &&
      !required.includes("email") &&
      required.includes("doc")
  );
  assert.equal(fields.date.oneOf[0].format, "date");
  assert.deepEqual(
    fields.date.oneOf.map((x) => x.type),
    ["string", "number"]
  );
  assert.equal(
    fields.date.description,
    "Data no formato yyyy-MM-dd ou timestamp Unix em milissegundos."
  );
  assert.equal(fields.date.example, "2026-01-15");
  assert.equal(fields.date.oneOf[0].example, fields.date.example);
  assert.equal(fields.date.oneOf[1].example, Date.UTC(2026, 0, 15));
  assert.match(fields.date.oneOf[1].description, /milissegundos/);
  assert.equal(fields.day.type, "string");
  assert.equal(fields.day.format, "date");
  assert.equal(fields.day.oneOf, undefined);
  assert.equal(fields.day.description, "Data no formato yyyy-MM-dd.");
  assert.ok(!required.includes("day"));
  assert.equal(fields.day.example, "2026-01-16");
  assert.deepEqual(fields.textDate, {
    ...fields.day,
    example: "2026-01-17",
    nullable: true,
  });
  assert.equal(fields.epoch.type, "number");
  assert.equal(fields.epoch.oneOf, undefined);
  assert.equal(fields.epoch.example, Date.UTC(2026, 0, 18));
  assert.doesNotMatch(
    JSON.stringify(fields.epoch),
    /yyyy-MM-dd|parseToDateTime/
  );
  assert.match(fields.otherDate.oneOf[0].description, /dd\/MM\/yyyy/);
  assert.ok(!fields.otherDate.oneOf[0].format);
  assert.equal(fields.otherDate.example, "19/01/2026");
  assert.match(fields.iso.oneOf[0].description, /ISO 8601/);
  assert.equal(fields.iso.oneOf[0].format, undefined);
  assert.equal(fields.iso.nullable, true);
  assert.ok(!required.includes("iso"));
  assert.deepEqual(fields.code, {
    type: "string",
    minLength: 3,
    pattern: "^[A-Z]+$",
  });
  assert.equal(fields.other.minLength, 8);
  assert.deepEqual(fields.count, { type: "integer", minimum: 0, maximum: 10 });
  assert.equal(fields.email.format, "email");
  assert.equal(fields.addresses.minItems, 1);
  assert.equal(fields.addresses.items.properties.zip.maxLength, 5);
  assert.deepEqual(fields.states.items.enum, ["pending", "ready"]);
  assert.equal(fields.db.description, "Record must exist");
});

test("symbolic inputs preserve diagnostics for shadowed builtins, nested callbacks and runtime dependencies", async () => {
  const warnings: Diagnostic[] = [];
  const opts = single("/runtime");
  const doc = await swagger.generate({
    ...opts,
    strict: false,
    onDiagnostic: (d) => warnings.push(d),
  });
  for (const dependency of [
    "checkRemote",
    "inCallback",
    "service.mutate",
    "field.parent",
    "DateTime.local",
  ]) {
    assert.ok(
      warnings.some(
        (d) =>
          d.code === "MACRO" &&
          d.message.includes(dependency) &&
          d.file?.endsWith("input.ts") &&
          d.line &&
          d.column &&
          d.route === "GET /runtime"
      ),
      dependency
    );
  }
  assert.equal(
    doc.components.schemas.runtimeInput.properties.label.type,
    "string"
  );
  await assert.rejects(swagger.generate(opts), /MACRO.*checkRemote/);
  const mapped = await swagger.generate({
    ...opts,
    vine: {
      rules: {
        runtimeCheck: { schema: { description: "Checked by the server" } },
      },
    },
  });
  assert.deepEqual(mapped.components.schemas.runtimeInput.properties.label, {
    type: "string",
    description: "Checked by the server",
  });
});

test("typed macro mappings use argument matches before defaults, then field overrides", async () => {
  const vine: SwaggerOptions["vine"] = {
    ...options.vine,
    macros: {
      document: [
        { schema: { description: "Registration" } },
        { args: [{ type: "both" }], schema: { description: "CPF or CNPJ" } },
        { args: [{ type: "cnpj" }], schema: { description: "CNPJ" } },
      ],
      datetime: {
        args: [{ format: "yyyy-MM-dd" }],
        replace: true,
        schema: { type: "string", format: "date", example: "2026-01-15" },
      },
    },
    fields: {
      "loginValidator.personal": { schema: { description: "CPF do titular" } },
    },
  };
  const props = (await swagger.generate({ ...options, vine })).components
    .schemas.loginValidator.properties;
  assert.deepEqual(props.doc, { type: "string", description: "CPF or CNPJ" });
  assert.deepEqual(props.personal, {
    type: "string",
    nullable: true,
    description: "CPF do titular",
  });
  assert.equal(props.business.description, "CNPJ");
  assert.deepEqual(props.date, {
    type: "string",
    format: "date",
    example: "2026-01-15",
  });
  assert.equal(props.otherDate.oneOf.length, 2);
  const manual = await swagger.generate({
    ...single("/unknown"),
    vine: {
      macros: { mystery: { schema: { type: "string" } } },
      rules: { after: { schema: { description: "After current date" } } },
    },
  });
  assert.equal(
    manual.components.schemas.bad.properties.relative.description,
    "After current date"
  );
  assert.equal(manual.components.schemas.bad.properties.value.nullable, true);
});

test("source allowlists, exclusions, @no-swagger, name collisions and independent specs", async () => {
  const [internal, external] = await Promise.all([
    swagger.generate(single("/internal")),
    swagger.generate(options),
  ]);
  assert.deepEqual(Object.keys(internal.components.schemas), ["PrivateModel"]);
  assert.ok(!external.components.schemas.PrivateModel);
  await assert.rejects(
    swagger.generate({
      ...options,
      models: { include: ["#models"], exclude: ["#models/person"] },
    }),
    /EXCLUDED.*Person/
  );
  await assert.rejects(
    swagger.generate({
      ...options,
      validators: { include: ["contracts/input.ts"] },
    }),
    /EXCLUDED.*identity/
  );
  await assert.rejects(
    swagger.generate({
      ...single("/private"),
      validators: { exclude: ["contracts/private/**"] },
    }),
    /EXCLUDED.*blocked/
  );
  for (const name of ["HiddenModel", "secret", "Duplicate", "Missing"]) {
    await assert.rejects(
      swagger.generate(
        {
          path: root,
          overrides: { "POST /custom": { requestBody: "<" + name + ">" } },
        },
        inline
      ),
      /SCHEMA/
    );
  }
  const empty = await swagger.generate({
    ...options,
    include: [],
    models: { include: [] },
    validators: { include: [] },
  });
  assert.deepEqual(empty.paths, {});
  assert.deepEqual(empty.components.schemas, {});
});

test("inline, serialized lazy handlers and filtered missing controllers", async () => {
  const routes = {
    root: [
      { pattern: "/ok", methods: ["GET", "HEAD"], handler: () => {} },
      {
        pattern: "/update/:id",
        methods: ["PUT", "PATCH"],
        handler: {
          // @ts-expect-error Alias from the fixture, inspected as syntax only.
          reference: [() => import("#controllers/internal"), "index"],
        },
      },
      {
        pattern: "/broken",
        methods: ["GET"],
        handler: { reference: "#controllers/not_present.show" },
      },
    ],
  };
  const doc = await swagger.json(routes, {
    path: root,
    mode: "ast",
    ignore: ["/broken"],
    preferredPutPatch: "PATCH",
  });
  assert.deepEqual(Object.keys(doc.paths["/update/{id}"]), ["patch"]);
  assert.deepEqual(Object.keys(doc.components.schemas), ["PrivateModel"]);
  assert.deepEqual(Object.keys(doc.paths["/ok"]), ["get"]);
  await assert.rejects(
    swagger.generate({ path: root }, [
      {
        pattern: "/bad",
        methods: ["GET"],
        handler: { reference: "#controllers/missing_export" },
      },
    ]),
    /default controller/
  );
});

test("controller, module and legacy import errors retain actionable diagnostics", async () => {
  for (const [url, code] of [
    ["/missing", "CONTROLLER"],
    ["/invalid", "ACTION"],
  ]) {
    await assert.rejects(
      swagger.generate(single(url)),
      (error: SwaggerError) => {
        assert.ok(error instanceof SwaggerError);
        assert.equal(error.diagnostic.code, code);
        assert.equal(error.diagnostic.route, "GET " + url);
        assert.ok(
          error.diagnostic.action &&
            error.diagnostic.line &&
            error.diagnostic.column &&
            error.diagnostic.file
        );
        return true;
      }
    );
  }
  await assert.rejects(
    swagger.generate({ path: root, entrypoints: ["start/broken.ts"] }),
    /ROUTE_MODULE.*absent/
  );
  await assert.rejects(
    swagger.generate({ path: root, entrypoints: ["start/malformed.ts"] }),
    /CONTROLLER.*DoesNotExist/
  );
  await assert.rejects(
    swagger.generate({ path: root, mode: "legacy" }, [
      {
        methods: ["GET"],
        pattern: "/fail",
        handler: { reference: "#controllers/failure" },
      },
    ]),
    /LEGACY_IMPORT.*GET \/fail.*Intentional import failure/
  );
});

test("dynamic expressions, database rules and macro cycles diagnose, preserve safe inputs and fail strict CI", async () => {
  for (const url of ["/dynamic", "/cycle", "/unknown"]) {
    const warnings: Diagnostic[] = [];
    const doc = await swagger.generate({
      ...single(url),
      strict: false,
      onDiagnostic: (d) => warnings.push(d),
    });
    assert.ok(
      warnings.length &&
        warnings.every((w) => w.file && w.line && w.route === "GET " + url)
    );
    if (url === "/cycle") assert.match(warnings[0].message, /Recursive/);
    if (url === "/unknown") {
      assert.ok(warnings.some((d) => d.code === "MACRO"));
      assert.equal(
        doc.components.schemas.bad.properties.relative.oneOf.length,
        2
      );
    }
    await assert.rejects(swagger.generate(single(url)), SwaggerError);
  }
  await assert.rejects(
    swagger.generate({ ...options, vine: {} }),
    /VINE_RULE.*exists/
  );
  const doc = await swagger.generate({
    ...single("/dynamic"),
    overrides: { "GET /dynamic": { summary: "Explicit" } },
  });
  assert.equal(doc.paths["/dynamic"].get.summary, "Explicit");
});

test("CLI and API preserve valid outputs on failure, write deterministic JSON/YAML and read them without sources", async (t) => {
  const out = fs.mkdtempSync(path.resolve("dist/offline-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const json = path.join(out, "result.json"),
    yaml = path.join(out, "result.yml");
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        "dist/cli.js",
        "--root",
        root,
        "-c",
        config,
        "--json",
        json,
        "--yaml",
        yaml,
        ...args,
      ],
      { encoding: "utf8" }
    );
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const before = fs.readFileSync(json, "utf8");
  const yamlBefore = fs.readFileSync(yaml, "utf8");
  assert.deepEqual(JSON.parse(before), parse(yamlBefore));
  const failed = run("--include", "/missing");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /CONTROLLER.*GET \/missing/);
  await assert.rejects(
    swagger.writeFile(undefined, { ...options, output: { json, yaml: out } }),
    /regular file/
  );
  assert.equal(fs.readFileSync(json, "utf8"), before);
  assert.equal(fs.readFileSync(yaml, "utf8"), yamlBefore);
  assert.deepEqual(fs.readdirSync(out).sort(), ["result.json", "result.yml"]);
  const artifact: SwaggerOptions = {
    mode: "artifact",
    path: out,
    output: { json: "result.json", yaml: "result.yml" },
  };
  assert.deepEqual(await swagger.json(undefined, artifact), JSON.parse(before));
  assert.equal(await swagger.docs(undefined, artifact), yamlBefore);
  const reader = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "import api,{AutoSwagger} from './dist/index.js'",
        "import {createRequire} from 'node:module'",
        "AutoSwagger({summary:'hi'})(class {},{kind:'method'})",
        "await api.json(undefined," + JSON.stringify(artifact) + ")",
        "if(Object.keys(createRequire(import.meta.url).cache).some(f=>f.includes('/typescript/'))) throw Error('Loaded compiler')",
      ].join("\n"),
    ],
    { encoding: "utf8" }
  );
  assert.equal(reader.status, 0, reader.stderr);
});

test("VineString registration, static createRule guard and declaration merging", async () => {
  const warnings: Diagnostic[] = [];
  const doc = await swagger.generate({
    ...single("/more"),
    strict: false,
    onDiagnostic: (d) => warnings.push(d),
  });
  assert.deepEqual(doc.components.schemas.extra.properties.keyed, {
    type: "string",
    minLength: 4,
    pattern: "^[a-z]+$",
  });
  assert.deepEqual(doc.components.schemas.extra.properties.augmented, {
    type: "string",
  });
  const { either, both, independent } = doc.components.schemas.extra.properties;
  assert.deepEqual(either, { type: "string", description: "PDF ou XML" });
  assert.doesNotMatch(both.description, / ou /);
  assert.doesNotMatch(independent.description, / ou /);
  assert.ok(warnings.some((w) => w.message.includes("declaration")));
  await assert.rejects(swagger.generate(single("/more")), /declaration/);
});

test("eleven selected operations keep only the transitive public components, even through default and value keys", async () => {
  const list = Array.from({ length: 11 }, (_, i) => ({
    methods: ["POST"],
    pattern: "/b2b/" + i,
    handler: { type: "closure" },
    middleware: ["auth"],
  }));
  const routes = {
    root: [
      ...list,
      {
        methods: ["POST"],
        pattern: "/private",
        handler: { reference: "#controllers/private.hidden" },
      },
    ],
  };
  const params: SwaggerOptions = {
    path: root,
    mode: "ast",
    include: ["POST /b2b/*"],
    overrides: Object.fromEntries(
      list.map((route) => [
        "POST " + route.pattern,
        {
          requestFormDataBody: {
            picture: { type: "string", format: "binary", required: true },
          },
          responseBody: { default: { $ref: "#/components/responses/Result" } },
        },
      ])
    ),
    components: {
      responses: {
        Result: {
          description: "Result",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  value: {
                    type: "array",
                    items: {
                      allOf: [{ $ref: "#/components/schemas/Payload" }],
                    },
                  },
                },
              },
            },
          },
        },
      },
      schemas: { Payload: { type: "boolean" }, Internal: { type: "object" } },
    },
  };
  const doc = await swagger.generate(params, routes);
  verifyReferences(doc);
  assert.equal(Object.keys(doc.paths).length, 11);
  assert.deepEqual(Object.keys(doc.components.schemas), ["Payload"]);
  const op = doc.paths["/b2b/0"].post;
  assert.deepEqual(op.security, [{ BearerAuth: [] }]);
  assert.deepEqual(
    op.requestBody.content["multipart/form-data"].schema.required,
    ["picture"]
  );
  await assert.rejects(
    swagger.generate(
      { ...params, components: { responses: params.components.responses } },
      routes
    ),
    /POST \/b2b\/.*Payload/
  );
});

test("legacy metadata adapter reads Vine descriptors without trying payloads", async () => {
  const { ValidatorParser } = await import("../dist/parsers.js");
  const validator = {
    toJSON() {
      return {
        schema: {
          schema: {
            type: "object",
            properties: [
              {
                fieldName: "email",
                type: "literal",
                subtype: "string",
                allowNull: true,
                validations: [{ ruleFnId: "db" }],
              },
              {
                fieldName: "count",
                type: "literal",
                subtype: "number",
                isOptional: true,
              },
            ],
          },
        },
        refs: {
          db: {
            validator() {
              throw Error("must not call a database rule");
            },
          },
        },
      };
    },
    async tryValidate(): Promise<never> {
      throw Error("must not validate");
    },
    async validate(): Promise<never> {
      throw Error("must not validate");
    },
  };
  const schema = await new ValidatorParser().validatorToObject(validator);
  assert.deepEqual(schema.required, ["email"]);
  assert.deepEqual(schema.properties.email, { type: "string", nullable: true });
});

test("AST never calls middleware collections and permits explicit security on serialized routes", async () => {
  const routes = [
    {
      ...inline[0],
      middleware: {
        all() {
          throw Error("must not execute middleware");
        },
      },
    },
  ];
  await assert.rejects(
    swagger.generate({ path: root, strict: true }, routes),
    /MIDDLEWARE/
  );
  const result = await swagger.generate(
    {
      path: root,
      strict: true,
      overrides: { "POST /custom": { security: [{ BearerAuth: [] }] } },
    },
    routes
  );
  assert.deepEqual(result.paths["/custom"].post.security, [{ BearerAuth: [] }]);
});
