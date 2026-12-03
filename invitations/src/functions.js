import { readFileSync } from "node:fs";
import { EmailClient } from "@azure/communication-email";
import { app } from "@azure/functions";
import { ManagedIdentityCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";
import { createHandlers, validEmail } from "./handlers.js";
import { createEmailSender, createInvitationLink, reserveInvitation } from "./services.js";

function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}.`);
  return value;
}

const domain = setting("INVITATION_SENDER_DOMAIN").toLowerCase();
const sender = `${setting("INVITATION_SENDER_LOCAL_PART")}@${domain}`;
if (!validEmail(sender)) throw new Error("Invalid invitation sender address.");

const credential = new ManagedIdentityCredential({ clientId: setting("INVITATION_IDENTITY_CLIENT_ID") });
const storage = new BlobServiceClient(setting("INVITATION_BLOB_ENDPOINT"), credential);
const counter = storage.getContainerClient("invitation-limits").getBlockBlobClient("daily");
const email = new EmailClient(setting("INVITATION_EMAIL_ENDPOINT"), credential, { retryOptions: { maxRetries: 0 } });
const handlers = createHandlers({
  tenant: setting("INVITATION_TENANT_ID"),
  origin: `https://${setting("WEBSITE_HOSTNAME")}`,
  reserve: () => reserveInvitation(counter),
  createLink: createInvitationLink({
    arm: setting("INVITATION_ARM_ENDPOINT"),
    resourceId: setting("INVITATION_SWA_RESOURCE_ID"),
    domain: setting("INVITATION_SWA_DOMAIN"),
    credential
  }),
  sendEmail: createEmailSender(email, sender)
});

for (const [name, route, file, contentType] of [
  ["invitationPage", "invitations", "index.html", "text/html; charset=utf-8"],
  ["invitationScript", "invitations/admin.js", "admin.js", "text/javascript; charset=utf-8"]
]) {
  const body = readFileSync(new URL(file, import.meta.url), "utf8");
  app.http(name, {
    route,
    methods: ["GET"],
    authLevel: "anonymous",
    handler: (request, context) => handlers.asset(request, context, body, contentType)
  });
}

app.http("sendInvitation", {
  route: "invitations",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: handlers.invite
});
