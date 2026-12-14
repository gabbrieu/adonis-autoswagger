import { AutoSwagger } from "@gabbrieu/adonis-autoswagger";
import PrivateModel from "#models/private";
export default class Internal {
  @AutoSwagger({ responseBody: { 200: PrivateModel } })
  index() {}
}
