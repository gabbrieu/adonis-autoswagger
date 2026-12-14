import { pathToFileURL } from "node:url";
import type { Project } from "./ast/project.js";
import type { controller } from "./ast/routes.js";
import { getAutoSwaggerOptions } from "./decorators.js";
import { ValidatorParser } from "./parsers.js";

export async function metadata(
  p: Project,
  target: ReturnType<typeof controller>
) {
  const { file, action, method, cls } = target;
  try {
    const module = await import(pathToFileURL(file).href);
    const ctor = module[cls.name?.text] ?? module.default;
    if (typeof ctor?.prototype?.[action] !== "function")
      throw new Error("Controller does not expose " + action);
    const data = getAutoSwaggerOptions(ctor, action);
    async function convert(value: any): Promise<any> {
      if (
        value?.constructor?.name === "VineValidator" &&
        typeof value.toJSON === "function"
      )
        return new ValidatorParser().validatorToObject(value);
      if (Array.isArray(value)) return Promise.all(value.map(convert));
      if (value && typeof value === "object")
        return Object.fromEntries(
          await Promise.all(
            Object.entries(value).map(async ([key, v]) => [
              key,
              await convert(v),
            ])
          )
        );
      return value;
    }
    return await convert(data);
  } catch (cause) {
    p.fail(
      "LEGACY_IMPORT",
      "Controller import or metadata failed: " + cause.message,
      method,
      cause
    );
  }
}
