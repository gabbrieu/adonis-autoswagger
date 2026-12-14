import { AutoSwagger as Doc } from "@gabbrieu/adonis-autoswagger";
import { B2BAuthControllerDocumentation as Docs } from "@docs/docs";
import { bad, cycle, extra, runtimeInput } from "#validators/input";
import { blocked } from "#validators/private/hidden";
throw new Error("MUST NOT IMPORT CONTROLLER");
export default class Auth {
  @Doc(Docs.token())
  async token() {
    throw new Error("MUST NOT CALL METHOD");
  }
  @Doc({ summary: process.env.DYNAMIC })
  dynamic() {}
  @Doc({ requestBody: bad })
  unknown() {}
  @Doc({ requestBody: cycle })
  cycle() {}
  @Doc({ requestBody: blocked })
  blocked() {}
  @Doc({ requestBody: extra })
  more() {}
  @Doc({ requestBody: runtimeInput })
  runtime() {}
}
