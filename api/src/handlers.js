import { randomUUID } from "node:crypto";
import access from "../access.json" with { type: "json" };

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function principalFrom(request) {
  const header = request.headers.get("x-ms-client-principal");
  if (!header) return null;
  try {
    if (header.length > 16384) throw new Error("Identity too large");
    const principal = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    if (
      principal.identityProvider !== "aad" ||
      typeof principal.userId !== "string" ||
      !principal.userId ||
      !Array.isArray(principal.userRoles) ||
      !principal.userRoles.every((role) => typeof role === "string") ||
      !principal.userRoles.includes("authenticated")
    ) throw new Error("Invalid identity");
    return principal;
  } catch {
    throw new HttpError(401, "Invalid identity. Sign in with Microsoft again.");
  }
}

function authorize(stage, principal, publicEnabled) {
  if (!["internal", "external-preview", "public"].includes(stage)) {
    throw new HttpError(400, "stage must be internal, external-preview, or public.");
  }
  if (stage === "public") {
    if (!publicEnabled) throw new HttpError(403, "Public access is disabled.");
    return;
  }
  if (!principal) throw new HttpError(401, "Sign in with Microsoft to access this stage.");
  if (!access[stage].some((role) => principal.userRoles.includes(role))) {
    throw new HttpError(403, "You are not approved for this stage.");
  }
}

// Trust this header only behind the linked backend's Azure Static Web Apps authentication.
export function createHandlers({ storage, publicEnabled }) {
  function endpoint(action, operation) {
    return async (request, context) => {
      const requestId = randomUUID();
      const audit = {
        event: "dataset_access",
        time: new Date().toISOString(),
        requestId,
        action,
        userId: "anonymous"
      };
      let response;
      try {
        const principal = principalFrom(request);
        if (principal) audit.userId = principal.userId;
        const input = action === "list"
          ? Object.fromEntries(new URL(request.url).searchParams)
          : await request.json().catch(() => { throw new HttpError(400, "Expected a JSON body."); });
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new HttpError(400, "Expected a JSON object.");
        }
        audit.stage = typeof input.stage === "string" ? input.stage.slice(0, 100) : null;
        audit.file = typeof input.name === "string" ? input.name.slice(0, 1024) : null;
        authorize(input.stage, principal, publicEnabled);
        response = await operation(input);
      } catch (error) {
        if (error instanceof HttpError) {
          response = { status: error.status, jsonBody: { error: error.message } };
        } else if (error.statusCode === 404) {
          response = { status: 404, jsonBody: { error: "File or container not found." } };
        } else {
          context.error(JSON.stringify({ event: "dataset_error", requestId, code: error.code ?? error.name }));
          response = { status: 503, jsonBody: { error: "Storage is unavailable. Try again later.", requestId } };
        }
      }
      audit.status = response.status ?? 200;
      context.log(JSON.stringify(audit));
      return {
        ...response,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
      };
    };
  }

  return {
    list: endpoint("list", async ({ stage, cursor }) => {
      if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 8192)) {
        throw new HttpError(400, "Invalid pagination cursor.");
      }
      return { jsonBody: await storage.list(stage, cursor) };
    }),
    download: endpoint("download", async ({ stage, name }) => {
      if (typeof name !== "string" || !name.trim() || [...name].length > 1024 || /[\u0000-\u001f\u007f]/u.test(name)) {
        throw new HttpError(400, "name must be a non-empty blob name of at most 1024 characters, without control characters.");
      }
      return { jsonBody: await storage.download(stage, name) };
    })
  };
}
