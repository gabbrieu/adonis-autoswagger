import { token as input } from "#validators/barrel";
import Person from "#models/person";
const shared = {
  tag: "sessions",
  paramUse: ["paging"],
  responseHeaderUse: { 201: ["tracing"] },
};
export class B2BAuthControllerDocumentation {
  static token() {
    const title = "Issue";
    return {
      ...shared,
      summary: title + " token",
      operationId: "issueToken",
      description: "Session for partner",
      requestBody: input,
      paramPath: { clientId: { type: "integer" } },
      paramQuery: { clientId: { type: "string" } },
      responseBody: {
        201: {
          body: { person: Person, token: "string" },
          example: { token: "abc" },
          description: "Issued",
        },
        400: { $ref: "#/components/responses/Failure" },
        403: { body: "<People[]>.paginated(records,info)" },
      },
    } as const;
  }
}
