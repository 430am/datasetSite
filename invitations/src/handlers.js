import { randomUUID } from "node:crypto";

export const MAX_BODY_BYTES = 4096;
const roles = new Map([
  ["internal", "internal_reader"],
  ["external-preview", "preview_reader"]
]);
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff"
};
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function validEmail(value) {
  if (typeof value !== "string" || value.length > 254) return false;
  const [local, domain, extra] = value.split("@");
  return extra === undefined &&
    local.length <= 64 &&
    /^[a-z0-9_+'%=-]+(?:\.[a-z0-9_+'%=-]+)*$/i.test(local) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain ?? "");
}

// Only the separate app's mandatory Easy Auth layer may supply this header.
function administrator(request, tenant) {
  const header = request.headers.get("x-ms-client-principal");
  if (!header || header.length > 16384) return null;
  let principal;
  try {
    principal = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  if (principal?.auth_typ !== "aad" || !Array.isArray(principal.claims)) return null;
  const claim = (...types) => principal.claims.find((entry) => types.includes(entry?.typ))?.val;
  const oid = claim("oid", "http://schemas.microsoft.com/identity/claims/objectidentifier");
  const tid = claim("tid", "http://schemas.microsoft.com/identity/claims/tenantid");
  const hasRole = principal.claims.some((entry) =>
    ["roles", "http://schemas.microsoft.com/ws/2008/06/identity/claims/role"].includes(entry?.typ) &&
    entry.val === "Dataset.Invite");
  return typeof oid === "string" && guid.test(oid) && tid === tenant && hasRole ? oid : null;
}

export function createHandlers({ tenant, origin, reserve, createLink, sendEmail }) {
  return {
    asset(request, context, body, contentType) {
      if (administrator(request, tenant)) {
        return { body, headers: { ...headers, "Content-Type": contentType } };
      }
      context.warn("Invitation admin page denied: missing authorized Entra identity.");
      return { status: 403, body: "Invitation administrator access required.", headers };
    },
    async invite(request, context) {
      const requestId = randomUUID();
      const actor = administrator(request, tenant);
      let stage;
      function result(status, outcome, message, extraHeaders) {
        context.log(JSON.stringify({ event: "dataset_invitation", requestId, actor, stage, status, outcome }));
        return { status, headers: { ...headers, ...extraHeaders }, jsonBody: { message, requestId } };
      }

      if (!actor) return result(403, "denied", "Invitation administrator access required.");
      if (request.headers.get("origin") !== origin ||
          request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return result(403, "invalid_origin_or_type", "Submit invitations from the administrator page.");
      }

      let body;
      try {
        body = await request.text();
      } catch {
        return result(400, "body_unreadable", "Could not read the invitation request.");
      }
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        return result(413, "body_too_large", "Invitation request is too large.");
      }
      let input;
      try {
        input = JSON.parse(body);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return result(400, "invalid_json", "Expected a JSON request.");
      }
      const role = roles.get(input?.stage);
      if (!role || !validEmail(input.email) || Object.keys(input).length !== 2) {
        return result(400, "invalid_input", "Enter one valid email address and select Internal or External preview.");
      }
      stage = input.stage;

      let retryAfter;
      try {
        retryAfter = await reserve();
      } catch {
        return result(503, "limit_unavailable", "Could not check the invitation limit. No email was sent.");
      }
      if (retryAfter) {
        return result(429, "rate_limited", "The daily invitation limit has been reached.", { "Retry-After": String(retryAfter) });
      }

      let link;
      try {
        link = await createLink(input.email, role, requestId);
      } catch {
        return result(502, "link_failed", "Could not obtain an invitation link. No email was sent.");
      }

      let accepted;
      try {
        accepted = await sendEmail({ email: input.email, stage, link, requestId });
      } catch {
        return result(502, "email_unknown", "A link was generated, but email acceptance is unknown. Check the email operation status before resending.");
      }
      if (!accepted) {
        return result(502, "email_rejected", "A link was generated, but the email service rejected the message.");
      }
      return result(202, "email_accepted", "Invitation email accepted for sending. Delivery is not confirmed.");
    }
  };
}
