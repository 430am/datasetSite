import { app } from "@azure/functions";
import { createHandlers } from "./handlers.js";
import { createStorage } from "./storage.js";

const publicSetting = process.env.PUBLIC_ACCESS_ENABLED ?? "false";
if (!["true", "false"].includes(publicSetting)) {
  throw new Error("PUBLIC_ACCESS_ENABLED must be true or false.");
}
const handlers = createHandlers({
  storage: createStorage(),
  publicEnabled: publicSetting === "true"
});

app.http("files", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "files",
  handler: handlers.list
});
app.http("download", {
  methods: ["POST"],
  authLevel: "anonymous",
  route: "download",
  handler: handlers.download
});
