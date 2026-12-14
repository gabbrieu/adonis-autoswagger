import { DateTime } from "luxon";
import vine from "@vinejs/vine";
import { validateCPF, validateCNPJ } from "./predicates.js";

export function parseToDateTime(value: unknown, format: string) {
  if (DateTime.isDateTime(value)) return value;
  if (value instanceof Date) return DateTime.fromJSDate(value);
  if (typeof value === "number") return DateTime.fromMillis(value);
  if (typeof value === "string")
    return !format || format === "iso"
      ? DateTime.fromISO(value)
      : DateTime.fromFormat(value, format);
  return DateTime.invalid("invalid input");
}
export const textOnly = vine.createRule((value, _, field) => {
  if (typeof value !== "string") field.report("Expected text", "text", field);
});
export const noText = vine.createRule((value, _, field) => {
  if (typeof value === "string")
    field.report("Unexpected text", "noText", field);
});
export const fromDate = vine.createRule((value, options, field) => {
  const parsed = parseToDateTime(value, options.format);
  if (!parsed.isValid) field.report("Invalid", "date", field);
  field.mutate(parsed, field);
});
export function makeIsDocumentRule(type: string) {
  return vine.createRule((value: unknown, _, field) => {
    if (typeof value !== "string") {
      field.report("String required", "document", field);
      return;
    }
    const trimmed = value.trim();
    if (!/^./.test(trimmed)) field.report("Empty", "document", field);
    let valid = false;
    switch (type) {
      case "cpf":
        valid = validateCPF(encodeURI(value.trim()));
        break;
      case "cnpj":
        valid = validateCNPJ(encodeURI(value.trim()));
        break;
      case "both":
        valid = validateCPF(encodeURI(value.trim()));
        if (!valid) valid = validateCNPJ(encodeURI(value.trim()));
        break;
    }
    if (!valid) field.report("Invalid", "document", field);
    field.mutate(value, field);
  })();
}
export function buildCode(long = true) {
  return vine
    .string()
    .minLength(long ? 8 : 3)
    .regex(/^[A-Z]+$/);
}
