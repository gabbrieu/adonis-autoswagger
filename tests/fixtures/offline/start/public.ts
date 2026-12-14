import http from "@adonisjs/core/services/router";
const Controller = () => import("#controllers/barrel");
const root = "/v1";
http
  .group(() => {
    http
      .group(() => {
        http.post("token/:clientId", [Controller, "token"]);
        http.get("/alive", async () => {
          throw new Error("MUST NOT RUN HANDLER");
        });
        http.get("/skip", [() => import("#controllers/missing"), "index"]);
      })
      .prefix("/partners")
      .middleware(["tenant"]);
  })
  .prefix(root)
  .use(middleware.oauth());
