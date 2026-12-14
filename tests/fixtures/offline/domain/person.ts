import type { HasMany } from "@adonisjs/lucid/types/relations";
const internal = { serializeAs: null };
export default class Person extends BaseModel {
  @column()
  // @required @format(uuid) @example(abc) @props({"minLength":3})
  declare publicId: string;
  // @enum(new,active)
  declare status: string;
  @column({ serializeAs: null })
  declare password: string;
  @column({ ...internal })
  declare sessionKey: string;
  // @no-swagger
  declare secret: string;
  @hasMany(() => Person)
  declare friends: HasMany<typeof Person>;
  declare detail: Detail | null;
}
interface Detail {
  parent?: Person;
  state: "a" | "b";
}
interface Envelope<T> {
  data: T[];
  count?: number;
}
export type People = Envelope<Person> & { next?: string };
// @no-swagger
export class HiddenModel {
  declare privateData: number;
}
