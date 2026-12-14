import vine from "@vinejs/vine";
export enum Status {
  PENDING = "pending",
  READY = "ready",
}
export const identity = { email: vine.string().email().optional() };
export const address = vine.object({ zip: vine.string().fixedLength(5) });
