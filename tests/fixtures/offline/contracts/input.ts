import v from "@vinejs/vine";
import { DateTime } from "luxon";
import { Status as State, identity, address } from "./common.js";
const options = { type: "both" } as const;
const custom = v.createRule(async () => {
  throw new Error("MUST NOT QUERY");
});
export const loginValidator = v.compile(
  v.object({
    ...identity,
    addresses: v.array(address.clone()).minLength(1),
    states: v.array(v.enum(Object.values(State))),
    count: v.number().range([0, 10]).withoutDecimals(),
    doc: v.document(options).transform((value) => onlyNumbers(value)),
    personal: v.document({ type: "cpf" }).nullable().optional(),
    business: v.document({ type: "cnpj" }),
    date: v.datetime({ format: "yyyy-MM-dd" }),
    day: v.calendarDay().optional(),
    textDate: v.datetime().asText().nullable(),
    epoch: v.datetime().asMillis(),
    otherDate: v.datetime().format("dd/MM/yyyy"),
    iso: v.datetime({ format: "iso" }).nullable().optional(),
    code: v.shortCode({ long: false }),
    other: v.shortCode().optional(),
    db: v
      .string()
      .exists(async () => {
        throw new Error("MUST NOT QUERY");
      })
      .unique()
      .use(custom()),
  })
);
export const bad = v.compile(
  v.object({
    value: v.mystery().nullable().optional(),
    relative: v.datetime().after(() => Date.now()),
  })
);
export const cycle = v.compile(v.object({ recursive: v.loop() }));
// @no-swagger
export const secret = v.compile(v.object({ secret: v.string() }));
throw new Error("MUST NOT INITIALIZE VALIDATORS");

const regex = /^[a-z]+$/;
const lower = v.createRule((value, _, field) => {
  if (!regex.test(value)) field.report("Lowercase", "letters", field);
});
function validatePDF(value: string) {
  return /^p/.test(value);
}
function validateXML(value: string) {
  return /^x/.test(value);
}
const either = v.createRule((value: string, _, field) => {
  if (!(validatePDF(value) || validateXML(value)))
    field.report("Invalid", "format", field);
});
const both = v.createRule((value: string, _, field) => {
  if (!(validatePDF(value) && validateXML(value)))
    field.report("Invalid", "format", field);
});
const independent = v.createRule((value: string, _, field) => {
  if (!validatePDF(value)) field.report("Invalid", "first", field);
  if (!validateXML(value)) field.report("Invalid", "second", field);
});
export const extra = v.compile(
  v.object({
    keyed: v.string().ticket(4).use(lower()),
    either: v.string().use(either()),
    both: v.string().use(both()),
    independent: v.string().use(independent()),
    augmented: v.onlySignature(),
  })
);

declare const checkRemote: (value: string) => boolean;
declare const inCallback: (value: string) => boolean;
declare const service: { mutate(value: string): boolean };
const runtimeCheck = v.createRule((value: string, _, field) => {
  // A project-defined function with the same name as a global.
  const encodeURI = (text: string) => checkRemote(text);
  const allowed = encodeURI(value.trim());
  const matches = [0, 1].every((i) => inCallback(value[i]));
  const stored = service.mutate(value);
  const other = field.parent.other;
  const now = DateTime.local();
  if (!allowed || !matches || !stored || other === value || now === value)
    field.report("Invalid", "runtimeCheck", field);
});
export const runtimeInput = v.compile(
  v.object({ label: v.string().use(runtimeCheck()) })
);
