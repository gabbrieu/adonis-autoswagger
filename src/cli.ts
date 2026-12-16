#!/usr/bin/env node
import { parseArgs } from "node:util";
import swagger from "./index.js";

try {
  const { values } = parseArgs({
    options: {
      "config": { type: "string", short: "c" },
      "no-config": { type: "boolean" },
      "root": { type: "string" },
      "tsconfig": { type: "string" },
      "entry": { type: "string", multiple: true },
      "include": { type: "string", multiple: true },
      "exclude": { type: "string", multiple: true },
      "only-documented": { type: "boolean" },
      "strict": { type: "boolean" },
      "json": { type: "string" },
      "yaml": { type: "string" },
      "help": { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "adonis-autoswagger [--config file.ts|file.json | --no-config] [--root dir] [--tsconfig file] [--entry file] [--include glob] [--exclude glob] [--only-documented] [--strict] [--json file] [--yaml file]\nDefaults to config/swagger.ts under the project root, when present."
    );
  } else {
    if (values.config && values["no-config"])
      throw new Error("Choose either --config or --no-config");
    await swagger.writeFile(undefined, {
      configFile: values["no-config"] ? false : values.config,
      path: values.root,
      tsconfig: values.tsconfig,
      onlyDocumented: values["only-documented"],
      strict: values.strict,
      entrypoints: values.entry,
      include: values.include,
      exclude: values.exclude,
      output:
        values.json || values.yaml
          ? { json: values.json, yaml: values.yaml }
          : undefined,
    });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
