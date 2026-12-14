import { Builder as Factory, code } from "../extensions/barrel.js";
import { VineDocument, Clock, CalendarDay } from "../extensions/classes.js";
declare module "@vinejs/vine" {
  interface Vine {
    document(opts: { type: string }): VineDocument;
  }
}
const name = "document";
Factory.macro(name, (options) => new VineDocument(options.type));
Factory.macro("datetime", (options = {}) => new Clock(options.format));
Factory.macro("calendarDay", () => new CalendarDay());
Factory.macro("shortCode", (options = {}) => code(options.long));
function again() {
  return again();
}
Factory.macro("loop", () => again());
class Other {
  static macro() {}
}
Other.macro("document", () => {
  throw new Error("WRONG RECEIVER");
});
throw new Error("MUST NOT REGISTER MACROS");

import { VineString } from "@vinejs/vine";
VineString.macro("ticket", function (length: number) {
  return this.minLength(length);
});
declare module "@vinejs/vine" {
  interface Vine {
    onlySignature(): VineDocument;
  }
}
