import router from "@adonisjs/core/services/router";
router.get("/invalid-handler", [DoesNotExist, "something"]);
