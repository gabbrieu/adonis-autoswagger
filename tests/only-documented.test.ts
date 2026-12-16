import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import swagger from "../dist/index.js";

function fixture(t: TestContext, routes: string) {
  const root = fs.mkdtempSync(path.resolve("dist/selection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, code: string) =>
    fs.writeFileSync(path.join(root, file), code);
  for (const dir of ["api", "start", "config"])
    fs.mkdirSync(path.join(root, dir));
  for (const file of ["tsconfig.json", "package.json"])
    fs.copyFileSync("tests/fixtures/offline/" + file, path.join(root, file));
  write(
    "api/docs.ts",
    `
    throw new Error("must not import docs")
    export class Docs { static list() { return {summary:"List things",tag:"Things"} } }
  `
  );
  write(
    "api/things.ts",
    `
    import { AutoSwagger as Doc } from '@gabbrieu/adonis-autoswagger'
    import { Docs } from '@docs/docs'
    export default class Things {
      @Doc(Docs.list()) index() {}
      store() {}
      @Doc({description:"Detail"}) show() {}
      @Doc({summary:"Form"}) create() {}
      @Doc({summary:"Update"}) update() {}
      @Doc({}) empty() {}
      /** @no-swagger */
      @Doc({summary:"Private"}) hidden() {}
      @Doc(makeRuntimeDocs()) dynamic() {}
    }
  `
  );
  write(
    "start/routes.ts",
    `
    import router from "@adonisjs/core/services/router"
    import Things from "#controllers/things"
    const Lazy = () => import("#controllers/things")
    throw new Error("must not boot")
    ${routes}
  `
  );
  return { write, options: { path: root, strict: true, onlyDocumented: true } };
}

test("onlyDocumented selects authored operations per verb, before fallbacks and component traversal", async (t) => {
  const { options } = fixture(
    t,
    `
    router.get('/things', [Lazy,'index'])
    router.post('/things',[Lazy,'store'])
    router.get('/hidden',[Lazy,'hidden'])
    router.get('/empty',[Lazy,'empty'])
    router.get('/inline',()=>{})
    router.get('/other',()=>{})
    router.get('/partners/broken',[()=>import('./missing.js'),'index'])
  `
  );
  const base = {
    ...options,
    exclude: ["/partners/*"],
    components: { schemas: { Private: { type: "string" } } },
  };
  const doc = await swagger.generate({
    ...base,
    overrides: {
      "GET /inline": { summary: "Inline" },
      "GET /hidden": { summary: "Still hidden" },
      "GET /other": {},
    },
  });
  assert.deepEqual(Object.keys(doc.paths), ["/things", "/inline"]);
  assert.deepEqual(Object.keys(doc.paths["/things"]), ["get"]);
  assert.equal(doc.paths["/things"].get.summary, "List things");
  assert.equal(doc.paths["/inline"].get.summary, "Inline");
  assert.ok(!doc.components.schemas?.Private);
  const all = await swagger.generate({ ...base, onlyDocumented: false });
  assert.equal(all.paths["/things"].post.summary, "store");
  assert.ok(all.paths["/other"].get);
  const serialized = await swagger.generate(
    { ...base, overrides: { "POST /things": { summary: "Create" } } },
    [
      {
        pattern: "/things",
        methods: ["GET", "HEAD"],
        handler: "#controllers/things.index",
      },
      {
        pattern: "/things",
        methods: ["POST"],
        handler: "#controllers/things.store",
      },
      {
        pattern: "/blank",
        methods: ["GET"],
        handler: () => {},
        middleware: {},
      },
    ]
  );
  assert.deepEqual(Object.keys(serialized.paths), ["/things"]);
  assert.equal(serialized.paths["/things"].post.summary, "Create");
  assert.equal(serialized.paths["/things"].get.summary, "List things");
});

test("resource actions respect scopes, partial controllers, params and conditional registration", async (t) => {
  const { options } = fixture(
    t,
    `
    router.group(()=>{
      router.resource("people.things",Lazy).apiOnly().params({things:"key"}).use(["show"],middleware.auth())
      router.shallowResource("teams.notes",Things).only(["index","show","update"]).except(["update"]).middleware("*",middleware.auth())
    }).prefix("/api")
    if (readAppFlag()) router.get('/conditional',[Lazy,'index'])
    else router.get('/fallback',[Lazy,'store'])
    const disabled = false
    if (disabled) router.get('/bad',[Lazy,'bad'])
    readAppFlag() && router.get('/extra',[Lazy,'show'])
    readAppFlag() ? router.get('/maybe',[Lazy,'show']) : router.get('/empty',[Lazy,'empty'])
  `
  );
  const { paths } = await swagger.generate({
    ...options,
    preferredPutPatch: "PATCH",
  });
  assert.deepEqual(
    Object.keys(paths).sort(),
    [
      "/api/people/{person_id}/things",
      "/api/people/{person_id}/things/{key}",
      "/api/teams/{team_id}/notes",
      "/api/notes/{id}",
      "/conditional",
      "/extra",
      "/maybe",
    ].sort()
  );
  assert.equal(paths["/api/people/{person_id}/things"].get.security, undefined);
  const item = paths["/api/people/{person_id}/things/{key}"];
  assert.deepEqual(Object.keys(item), ["get", "patch"]);
  assert.deepEqual(item.get.security, [{ BearerAuth: [] }]);
  assert.equal(item.patch.security, undefined);
  assert.deepEqual(paths["/api/notes/{id}"].get.security, [{ BearerAuth: [] }]);
});

test("onlyDocumented never hides invalid explicit targets, strict metadata errors or invalid selection", async (t) => {
  const { write, options } = fixture(
    t,
    `
    router.get('/bad',[Lazy,'missing'])
    router.get('/dynamic',[Lazy,'dynamic'])
    router.resource('things',Lazy)
    router.resource('absent',()=>import('./not-found.js'))
  `
  );
  await assert.rejects(
    swagger.generate({ ...options, include: ["/bad"] }),
    /ACTION.*GET \/bad.*missing/
  );
  await assert.rejects(
    swagger.generate({ ...options, include: ["/dynamic"] }),
    /GET \/dynamic/
  );
  await assert.rejects(
    swagger.generate({
      ...options,
      include: ["/things/*"],
      overrides: { "DELETE /things/:id": { summary: "Delete" } },
    }),
    /ACTION.*DELETE.*destroy/
  );
  await assert.rejects(
    swagger.generate({ ...options, include: ["/absent"] }),
    /CONTROLLER.*GET \/absent/
  );
  write(
    "config/swagger.ts",
    "export default {onlyDocumented:checkAtRuntime()}"
  );
  await assert.rejects(
    swagger.generate({ path: options.path }),
    /CONFIG_DYNAMIC.*onlyDocumented/
  );
  write("config/swagger.ts", "export default {onlyDocumented:'false'}");
  await assert.rejects(
    swagger.generate({ path: options.path }),
    /CONFIG.*boolean.*onlyDocumented/
  );
});

test("CLI and auto-discovered config select the same operations without a route list", async (t) => {
  const { write, options } = fixture(
    t,
    `
    router.get("/first",[Lazy,"index"])
    router.post("/first",[Lazy,"store"])
  `
  );
  const result = spawnSync(
    process.execPath,
    [path.resolve("dist/cli.js"), "--only-documented", "--json", "spec.json"],
    { cwd: options.path, encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
  const cli = JSON.parse(
    fs.readFileSync(path.join(options.path, "spec.json"), "utf8")
  );
  assert.deepEqual(Object.keys(cli.paths["/first"]), ["get"]);
  write("config/swagger.ts", "export default {onlyDocumented:true}");
  assert.deepEqual(await swagger.generate({ path: options.path }), cli);
});
