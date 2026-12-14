import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import type { SwaggerOptions } from "./options.js";

export function writeArtifacts(options: SwaggerOptions, document: unknown) {
  const formats = options.output ?? {
    json: "swagger.json",
    yaml: "swagger.yml",
  };
  const files = (["json", "yaml"] as const).flatMap((format) => {
    const file = formats[format];
    if (!file) return [];
    const target = path.resolve(options.path ?? ".", file);
    const temp = target + "." + randomUUID();
    return [
      {
        target,
        temp,
        backup: temp + ".bak",
        exists: fs.existsSync(target),
        contents:
          format === "json"
            ? JSON.stringify(document, null, 2) + "\n"
            : stringify(document),
      },
    ];
  });
  if (
    !files.length ||
    new Set(files.map((f) => f.target)).size !== files.length
  )
    throw new Error(
      "Configure at least one output and distinct JSON/YAML paths"
    );
  const committed: typeof files = [];
  const keep = new Set<string>();
  try {
    // Stage every format on its destination filesystem before replacing any file.
    for (const f of files) {
      fs.mkdirSync(path.dirname(f.target), { recursive: true });
      if (f.exists) {
        if (!fs.lstatSync(f.target).isFile())
          throw new Error("Not a regular file: " + f.target);
        fs.copyFileSync(f.target, f.backup, fs.constants.COPYFILE_EXCL);
      }
      fs.writeFileSync(f.temp, f.contents, { flag: "wx" });
    }
    for (const f of files) {
      fs.renameSync(f.temp, f.target);
      committed.push(f);
    }
  } catch (error) {
    for (const f of committed.reverse()) {
      try {
        if (f.exists) fs.renameSync(f.backup, f.target);
        else fs.unlinkSync(f.target);
      } catch {
        keep.add(f.backup);
      }
    }
    if (keep.size)
      throw new Error("Rollback failed. Check " + [...keep].join(", "), {
        cause: error,
      });
    throw error;
  } finally {
    for (const f of files) {
      fs.rmSync(f.temp, { force: true });
      if (!keep.has(f.backup)) fs.rmSync(f.backup, { force: true });
    }
  }
}
