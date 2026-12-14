import { BaseLiteralType as Base, symbols } from "@vinejs/vine";
import { makeIsDocumentRule, fromDate, textOnly, noText } from "./helpers.js";
export class VineDocument extends Base<string, string, string> {
  [symbols.SUBTYPE] = "document";
  constructor(type: string) {
    super({}, [makeIsDocumentRule(type)]);
  }
}
class Input<T> extends Base<T, DateTime, DateTime> {}
export class CalendarDay extends Input<string | Date | DateTime> {
  constructor() {
    super({}, [fromDate({ format: "yyyy-MM-dd" })]);
  }
}
export class Clock extends Input<string | number | Date | DateTime> {
  schemaName = "customClock";
  constructor(format = "yyyy-MM-dd", options = {}, rules?: unknown[]) {
    super(options, rules ?? [fromDate({ format })]);
  }
  format(pattern: string) {
    const [, ...rest] = this.cloneValidations();
    return new Clock(pattern, this.cloneOptions(), [
      fromDate({ format: pattern }),
      ...rest,
    ]);
  }
  after(callback: () => Date) {
    return this.use(callback());
  }
  asText() {
    return this.use(textOnly());
  }
  asMillis() {
    return this.use(noText());
  }
}
